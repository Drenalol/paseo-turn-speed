import {
  cacheStats,
  calibrate,
  initialMeterState,
  reduceMeter,
  summarizeTurn,
  DEFAULT_CHARS_PER_TOKEN,
  REASONING_CHARS_PER_TOKEN,
  type CacheCountingMode,
  type MeterAction,
  type MeterState,
  type TurnSummary,
  type UsageEvent,
} from "./meter";
import { auditTurn, encodeTrace, exportTrace, pushTrace } from "./trace";

interface StoreSample {
  at: number;
  /** Estimated cumulative output tokens for the current turn. */
  est: number;
}

const MAX_SAMPLES_MS = 12_000;

/**
 * Earliest instant a live window may start measuring from, or null when the
 * agent is parked right now.
 *
 * A user wait, a delegation and a tool call all stop generation, and the
 * provider lands the step's usage when the wait ends — so a window that
 * reaches back across such an interval divides the tokens generated *before*
 * it by the milliseconds *after* it, which prints a burst (measured: a 20 s
 * tool wait followed by 300 tokens landing in one step gave 283 tok/s on a
 * model decoding near 100). Cutting the series at the last closed interval
 * keeps the window inside one unparked stretch and keeps the boundary's token
 * jump out of every delta, because the sample taken at the boundary is never
 * a baseline.
 */
function liveFloor(state: MeterState, at: number): number | null {
  if (state.phase !== "running") return null;
  if (state.pausedAt !== null || state.delegatedAt !== null || state.toolAt !== null) return null;
  let floor = state.startedAt ?? 0;
  for (const wait of [...state.userWaits, ...state.delegatedWaits, ...state.toolWaits]) {
    if (wait.end > floor && wait.end <= at) floor = wait.end;
  }
  return floor;
}

export interface AgentSpeedStoreDeps {
  agentId: string;
  /** Effective chars/token for the agent's model (manual or calibrated). */
  charsPerToken(model: string | null): number;
  /** Learned chars/token for a model, ignoring any manual override. */
  learnedCharsPerToken(model: string): number | undefined;
  /** Called when a step produced a new chars/token measurement to persist. */
  onCalibration(model: string, charsPerToken: number): void;
  /** Whether this model was on record as keeping thinking out of `output` in
   * an earlier session. Returning null means the plugin never learned it. */
  rememberedThinkingExcluded?(model: string): boolean | null;
  /** Called when the plugin learns (or revokes) a model's thinking verdict, so
   * the next reload does not have to observe the evidence all over again. */
  onThinkingExcluded(model: string, excluded: boolean): void;
  /** How the provider reports prompt cache reads (see `cacheStats`). */
  cacheCounting(): CacheCountingMode;
  /** Keep raw usage payloads and dump the turn's trace when it ends, so the
   * numbers can be reconciled against the provider's own records offline
   * (`scripts/verify-against-db.mjs`). Off by default. */
  diagnostics?(): boolean;
  now(): number;
}

/**
 * Per-agent holder of `MeterState`. Owns live-rate samples and folds usage
 * steps into the chars/token calibration; the reducer itself stays pure.
 *
 * Deliberately a closure factory, not a class: the Paseo client compiler
 * bundles classes as anonymous `class {` expressions, which Hermes (the
 * mobile app's JS engine) rejects with "Invalid expression encountered".
 */
export interface AgentSpeedStore {
  readonly agentId: string;
  readonly state: MeterState;
  readonly provider: string | null;
  readonly model: string | null;
  subscribe(listener: () => void): () => void;
  getSnapshot(): MeterState;
  /** True once any usage payload arrived since attach, even if absorbed. */
  readonly everSawUsage: boolean;
  setIdentity(provider: string | null | undefined, model: string | null | undefined): void;
  dispatch(action: MeterAction): void;
  liveTokPerSec(windowSec: number, maxTokPerSec?: number): number | null;
  summary(now?: number): TurnSummary;
  /** Raw usage payloads accounted for, oldest first (see `client/trace.ts`). */
  usageTrace(): readonly UsageEvent[];
  isRunning(): boolean;
}

export function createAgentSpeedStore(deps: AgentSpeedStoreDeps): AgentSpeedStore {
  let state = initialMeterState();
  let provider: string | null = null;
  let model: string | null = null;
  let samples: StoreSample[] = [];
  let trace: UsageEvent[] = [];
  let lastRejectionLog = "";
  let everSawUsage = false;
  const listeners = new Set<() => void>();

  const now = () => deps.now();

  const emit = () => {
    for (const listener of listeners) {
      try {
        listener();
      } catch {
        // A render failure must not break the event stream.
      }
    }
  };

  const summary = (at?: number): TurnSummary =>
    summarizeTurn(state, deps.charsPerToken(model), at ?? now(), deps.cacheCounting());

  const pushSample = () => {
    if (state.phase !== "running") {
      samples = [];
      return;
    }
    const at = now();
    // Backstop for a stall no interval explains (an unobserved tool, a stalled
    // provider): old samples would drag the live rate toward zero. Parked
    // stretches have their own rule, see `liveFloor`.
    const newest = samples[samples.length - 1];
    if (newest && at - newest.at > MAX_SAMPLES_MS) samples = [];
    const est = summary(at).estTokens;
    const last = samples[samples.length - 1];
    if (last && at - last.at < 120) {
      samples[samples.length - 1] = { at, est };
    } else {
      samples.push({ at, est });
    }
    const cutoff = at - MAX_SAMPLES_MS;
    while (samples.length > 2 && samples[0].at < cutoff) samples.shift();
  };

  const store: AgentSpeedStore = {
    agentId: deps.agentId,
    get state() {
      return state;
    },
    get provider() {
      return provider;
    },
    get everSawUsage() {
      return everSawUsage;
    },
    get model() {
      return model;
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    getSnapshot() {
      return state;
    },
    setIdentity(nextProvider, nextModel) {
      const resolvedProvider = nextProvider ?? provider;
      const resolvedModel = nextModel ?? model;
      if (resolvedProvider === provider && resolvedModel === model) return;
      const modelChanged = resolvedModel !== null && resolvedModel !== model;
      provider = resolvedProvider;
      model = resolvedModel;
      // The exclusion verdict is a property of the model behind the agent:
      // switching models clears it in the reducer. A not-yet-known identity
      // dispatches nothing, so the first `setIdentity(…, null)` cannot undo
      // a verdict learned earlier.
      if (modelChanged) {
        store.dispatch({
          t: "model_changed",
          model: resolvedModel,
          rememberedExcluded: deps.rememberedThinkingExcluded?.(resolvedModel) ?? null,
        });
      }
      emit();
    },
    dispatch(action) {
      const prev = state;
      // Captured while the turn is still running: the live window is cleared by
      // the turn ending, and the audit wants the very number the pill showed.
      const liveAtEnd =
        action.t === "turn_ended" && deps.diagnostics?.() ? store.liveTokPerSec(2) : null;
      const next = reduceMeter(state, action);
      if (action.t === "usage" && action.usage.output != null) everSawUsage = true;
      if (next === state) return;
      state = next;
      if (action.t === "model_changed") {
        console.log(
          `turn-speed: model [${deps.agentId.slice(0, 8)}] now=${action.model ?? "?"}` +
            ` thinking-verdict=${
              next.thinkingVerdictKnown ? (next.thinkingExcluded ? "excluded" : "included") : "unknown"
            }${
              next.thinkingVerdictKnown && action.rememberedExcluded != null ? " (remembered)" : ""
            }${next.thinkingExcludedModel ? ` on ${next.thinkingExcludedModel}` : ""}`,
        );
      }
      // A verdict the meter just reached is a property of the model it was
      // learned on: hand it to the host, or the next reload starts out having
      // never seen the evidence and measures its first turn without thinking.
      const verdictModel = next.thinkingExcludedModel;
      if (
        next.thinkingVerdictKnown &&
        verdictModel !== null &&
        (next.thinkingVerdictKnown !== prev.thinkingVerdictKnown ||
          next.thinkingExcluded !== prev.thinkingExcluded ||
          verdictModel !== prev.thinkingExcludedModel) &&
        next.thinkingExcluded !== (deps.rememberedThinkingExcluded?.(verdictModel) ?? null)
      ) {
        deps.onThinkingExcluded(verdictModel, next.thinkingExcluded);
      }
      if (next.steps.length > prev.steps.length) {
        const step = next.steps[next.steps.length - 1];
        const thinking = next.thinkingExcluded
          ? (step.thinkingChars - step.thinkingLateChars) / REASONING_CHARS_PER_TOKEN
          : 0;
        const rate =
          step.decodeMs > 0 ? ((step.outTokens + thinking) / (step.decodeMs / 1000)).toFixed(1) : "inf";
        const thinkPart =
          step.thinkingChars > 0 ? ` thinkChars=${step.thinkingChars} think~${Math.round(thinking)}` : "";
        // `calls` > 1 is worth reading next to the rate: one usage payload
        // closed several model calls, so this window averages a group.
        const callPart = step.messages > 1 ? ` calls=${step.messages}` : "";
        const stepCache = cacheStats(step.inputTokens, step.cachedTokens, deps.cacheCounting());
        const hit = stepCache.hitRate === null ? "n/a" : `${Math.round(stepCache.hitRate * 100)}%`;
        console.log(
          `turn-speed: step ok [${deps.agentId.slice(0, 8)}] out=${step.outTokens}${thinkPart} in=${step.inputTokens}` +
            ` cached=${step.cachedTokens} (${hit}) decodeMs=${Math.round(step.decodeMs)} waitMs=${Math.round(step.waitMs)}` +
            ` rate=${rate}${callPart} verdict=${next.thinkingExcluded ? "excluded" : "off"}`,
        );
      }
      const event = next.lastUsageEvent;
      if (event && event !== prev.lastUsageEvent) {
        trace = pushTrace(trace, event);
        if (event.outcome === "seeded" && event.phase === "running") {
          // The one payload that can invent a turn's worth of tokens, and the
          // moment the turn's accounting had to start. At most one line per
          // attach, which is what a missing baseline is worth in the log.
          console.log(
            `turn-speed: usage baseline seeded [${deps.agentId.slice(0, 8)}]` +
              ` out=${event.out ?? "?"} in=${event.in ?? "?"} cached=${event.cached ?? "?"}` +
              ` partial=${next.seededFrom === event.at}` +
              " (first payload since attach: read as the baseline, credited as nothing)",
          );
        }
        // The one event class that invents tokens outright: a provider counter
        // that went down, so the meter had no difference to take and counted
        // the whole value as one step's work.
        if (event.restarted && event.outcome !== "absorbed") {
          console.log(
            `turn-speed: provider counter restarted [${deps.agentId.slice(0, 8)}]` +
              ` out ${event.baseOut}->${event.out ?? "?"} (counted ${event.dOut})` +
              ` in ${event.baseIn}->${event.in ?? "?"} (counted ${event.dIn})` +
              ` cached ${event.baseCached}->${event.cached ?? "?"} (counted ${event.dCached})`,
          );
        }
      }
      if (action.t === "turn_ended" && deps.diagnostics?.()) {
        // One greppable, machine-readable dump per turn. The popover needs a
        // thumb on the screen; the daemon log works over SSH and feeds
        // `scripts/verify-against-db.mjs --trace` directly.
        const ended = summary(action.at);
        const audit = auditTurn(state, ended, trace, liveAtEnd);
        for (const note of audit.notes) {
          console.log(`turn-speed: audit [${deps.agentId.slice(0, 8)}] ⚠ ${note}`);
        }
        console.log(
          `turn-speed: trace ${encodeTrace(
            exportTrace({
              agentId: deps.agentId,
              provider,
              model,
              charsPerToken: deps.charsPerToken(model),
              state,
              summary: ended,
              liveTokPerSec: liveAtEnd,
              trace,
              auditNotes: audit.notes,
              exportedAt: action.at,
            }),
          )}`,
        );
      }
      if (next.stepRejected) {
        const line = `${next.stepRejected.tokens}|${Math.round(next.stepRejected.windowMs)}`;
        if (line !== lastRejectionLog) {
          lastRejectionLog = line;
          console.log(
            `turn-speed: step kept without a window [${deps.agentId.slice(0, 8)}]` +
              ` tokens=${next.stepRejected.tokens} windowMs=${Math.round(next.stepRejected.windowMs)}` +
              ` reason=${next.stepRejected.reason}` +
              (next.stepRejected.reason === "too-fast"
                ? " (no window could decode this much: provider history or another message's usage;" +
                  " refused outright, it is in no total and no rate)"
                : " (a window this short has no rate resolution; kept in the turn totals as unattributed tokens)"),
          );
        }
      }
      if (next.calibInput) {
        const { chars, tokens } = next.calibInput;
        // Calibration learning keeps running on real data even while a manual
        // override hides it from the estimate.
        if (model) {
          const measured = calibrate(deps.learnedCharsPerToken(model), chars, tokens);
          if (measured !== null) deps.onCalibration(model, measured);
        }
      }
      pushSample();
      emit();
    },
    liveTokPerSec(windowSec: number, maxTokPerSec?: number) {
      const windowMs = Math.max(0.5, windowSec) * 1000;
      const at = now();
      // Nothing is being decoded while the agent is parked, and the window
      // never reaches back across the stretch that just ended.
      const floor = liveFloor(state, at);
      if (floor === null) return null;
      const cutoff = at - windowMs;
      let first: StoreSample | null = null;
      let last: StoreSample | null = null;
      for (const sample of samples) {
        if (sample.at <= floor || sample.at < cutoff) continue;
        if (!first) first = sample;
        last = sample;
      }
      if (!first || !last || last === first) {
        // Not enough history inside the window: widen to whatever we have,
        // but never past the boundary that opened this unparked stretch.
        const usable = samples.filter((sample) => sample.at > floor);
        if (usable.length < 2) return null;
        first = usable[0];
        last = usable[usable.length - 1];
      }
      const spanMs = last.at - first.at;
      if (spanMs < 250) return null;
      const tokens = last.est - first.est;
      if (tokens <= 0) return null;
      const rate = tokens / (spanMs / 1000);
      // Beyond the plausibility cap the window holds a bookkeeping jump
      // (aggregated usage, reasoning bulk), not streaming speed: no number.
      if (maxTokPerSec !== undefined && rate > maxTokPerSec) return null;
      return rate;
    },
    summary,
    usageTrace() {
      return trace;
    },
    isRunning() {
      return state.phase === "running";
    },
  };
  return store;
}

export const DEFAULT_CPT = DEFAULT_CHARS_PER_TOKEN;
