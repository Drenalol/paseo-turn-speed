/**
 * Forensics for one agent: the raw usage payloads the meter accounted for, and
 * an audit that asks whether the turn's own numbers can be true at once.
 *
 * The plugin's headline numbers are all derived (windows, character estimates,
 * a thinking verdict), so a wrong one is invisible from inside the arithmetic
 * that produced it. This module keeps the inputs visible instead: what the
 * provider's counters said, what the meter had seen before them, and what each
 * difference bought. Nothing here feeds a rate — the audit only reads.
 *
 * The red flags come from invariants the provider cannot break, so they are
 * worth acting on:
 *
 * - A model call's prompt can never exceed the context window, so a step whose
 *   reported prompt does was fed provider history, not this call's work.
 * - A usage payload with no baseline (every baseline 0) cannot be a difference:
 *   everything in it is the counters' whole accumulated past.
 * - One usage payload closing several message ids means the step's window spans
 *   several model calls, so its rate is a group average, not a measurement.
 * - Live and decode reading differently by a wide margin means the decode
 *   windows hold tokens the character stream never showed.
 */

import {
  REASONING_CHARS_PER_TOKEN,
  type MeterState,
  type TurnSummary,
  type UsageEvent,
} from "./meter";

/** Usage payloads kept for the popover and the export. */
export const MAX_TRACE = 80;
/** Reasoning characters worth complaining about while the model's thinking
 * verdict is unknown. Below this the missing estimate cannot move a rate by
 * enough to explain anything; above it a turn is measurably short. */
export const UNCREDITED_THINKING_MIN_CHARS = 500;
/** Live and decode disagreeing by more than this is worth saying out loud. */
export const LIVE_DECODE_SPREAD = 1.8;

/** Append one payload, dropping the oldest beyond `MAX_TRACE`. */
export function pushTrace(
  trace: readonly UsageEvent[],
  event: UsageEvent,
): UsageEvent[] {
  const next = trace[trace.length - 1]?.seq === event.seq ? trace.slice(0, -1) : trace.slice();
  next.push(event);
  return next.length > MAX_TRACE ? next.slice(next.length - MAX_TRACE) : next;
}

export interface TraceAudit {
  /** Accounted payloads this turn (the trace may hold fewer). */
  events: number;
  /** Payloads that opened a decode window. */
  stepEvents: number;
  /** Payloads whose counters went down: their whole value became one step. */
  restartedEvents: number;
  /** Distinct message ids the closed steps covered. */
  calls: number;
  /** Message ids streaming inside the still-open step. */
  callsOpen: number;
  /** Closed steps that covered more than one call. */
  aggregatedSteps: number;
  /** Largest single-step prompt (new input + cache writes + cache reads). */
  maxStepPrompt: number;
  /** Closed steps whose prompt exceeded the context window. */
  impossiblePrompt: number;
  /** Payloads whose own counters exceeded that context, including the ones
   * that never opened a step and so are invisible to `impossiblePrompt`. */
  impossiblePromptEvents: number;
  /** Payloads the meter could only read as a baseline: the first one since the
   * plugin started watching this agent, or one that arrived while no turn was
   * running. Nothing they claimed entered a total or a rate. */
  seededEvents: number;
  /** Payloads that claimed more prompt than one context window can hold. The
   * meter refused the excess; this is the refusal, not the claim. */
  clampedPromptEvents: number;
  /** Largest single prompt claim among this turn's payloads, clamped or not. */
  maxEventPrompt: number;
  /** Reasoning characters the turn streamed. */
  reasoningChars: number;
  /** Output tokens the provider reported for the turn. */
  reportedOut: number;
  /** Estimated thinking tokens added to the totals. */
  thinkingTokens: number;
  /** What cannot be true together, one line each. Empty on a clean turn. */
  notes: string[];
}

function promptOf(step: {
  inputTokens: number;
  cachedTokens: number;
  cacheWriteTokens: number;
}): number {
  return step.inputTokens + step.cachedTokens + step.cacheWriteTokens;
}

/** What one payload claimed as prompt. Deliberately the larger of the two
 * counters rather than their sum: whether a provider reports cache reads inside
 * the input counter or on top of it is exactly what `cacheCounting` is for, and
 * an impossibility should not depend on that setting. Either counter on its own
 * cannot exceed one context window. */
function promptOfEvent(event: UsageEvent): number {
  return Math.max(event.dIn, event.dCached) + event.dCacheWrite;
}

/** `1.2k` for a diagnostic line: shorter than the popover's token formatter
 * and identical on every platform, which keeps the trace comparable across
 * desktop and mobile when the two are pasted side by side. */
function short(n: number): string {
  const abs = Math.abs(n);
  if (abs >= 1_000_000) return `${(n / 1_000_000).toFixed(abs >= 10_000_000 ? 0 : 1)}M`;
  if (abs >= 1_000) return `${(n / 1_000).toFixed(abs >= 100_000 ? 0 : 1)}k`;
  return String(Math.round(n));
}

function duration(ms: number): string {
  if (ms < 1_000) return `${Math.round(ms)}ms`;
  if (ms < 60_000) return `${(ms / 1_000).toFixed(1)}s`;
  return `${Math.floor(ms / 60_000)}m${String(Math.round((ms % 60_000) / 1_000)).padStart(2, "0")}s`;
}

/** Payloads that credited nothing: they only moved baselines, so a big counter
 * in one is provider history being noted, not a number being believed. */
function creditsNothing(event: UsageEvent): boolean {
  return event.outcome === "absorbed" || event.outcome === "seeded";
}

/** Red flags for one turn, read only from what the meter was told. */
export function auditTurn(
  state: MeterState,
  summary: TurnSummary,
  trace: readonly UsageEvent[],
  liveTokPerSec: number | null,
): TraceAudit {
  const context = state.ctxUsed ?? state.ctxMax;
  let stepEvents = 0;
  let restartedEvents = 0;
  let aggregatedSteps = 0;
  let maxStepPrompt = 0;
  let impossiblePrompt = 0;
  let reasoningChars = 0;
  for (const step of state.steps) {
    reasoningChars += step.thinkingChars;
    const prompt = promptOf(step);
    if (prompt > maxStepPrompt) maxStepPrompt = prompt;
    if (context !== null && context > 0 && prompt > context) impossiblePrompt += 1;
    if (step.messages > 1) aggregatedSteps += 1;
  }
  const turnEvents = trace.filter((event) => event.seq > 0 && isOfThisTurn(state, event));
  // Payloads that never opened a step are invisible to the step-level check
  // below, so they are counted here and only here: the two notes stay disjoint.
  let seededEvents = 0;
  let impossiblePromptEvents = 0;
  let maxEventPrompt = 0;
  let clampedPromptEvents = 0;
  for (const event of turnEvents) {
    if (event.outcome === "step") stepEvents += 1;
    if (event.outcome === "seeded") seededEvents += 1;
    if (event.restarted) restartedEvents += 1;
    if (creditsNothing(event)) continue;
    if (event.promptClamped) clampedPromptEvents += 1;
    const claimed = promptOfEvent(event);
    if (claimed > maxEventPrompt) maxEventPrompt = claimed;
    if (event.outcome !== "step" && context !== null && context > 0 && claimed > context) {
      impossiblePromptEvents += 1;
    }
  }
  // A baseline read mid-turn is the moment the turn's accounting had to start.
  // The meter decides there whether anything before it was lost (`seededFrom`),
  // so the audit reports exactly that payload rather than re-deriving it.
  const seededEvent =
    state.seededFrom === null
      ? null
      : (turnEvents.find(
          (event) => event.outcome === "seeded" && event.at === state.seededFrom,
        ) ?? null);

  const reportedOut = state.steps.reduce((sum, step) => sum + step.outTokens, 0);
  const thinkingTokens = summary.thinkingTokens;
  const notes: string[] = [];
  if (seededEvent) {
    const claimed = seededEvent.dIn + seededEvent.dCached + seededEvent.dCacheWrite;
    const overContext = context !== null && context > 0 && claimed > context;
    notes.push(
      `No baseline on payload #${seededEvent.seq} when it arrived: ${short(
        seededEvent.dOut,
      )} out, ${short(seededEvent.dIn)} in and ${short(
        seededEvent.dCached,
      )} cache reads stood against nothing${
        overContext ? `, a prompt bigger than the ${short(context)} context it reported` : ""
      }. The meter read them as the baseline it had never had, credited none of them, and started the turn's totals here.`,
    );
  }
  if (restartedEvents > 0) {
    notes.push(
      `${restartedEvents} payload${restartedEvents > 1 ? "s" : ""} restarted a provider counter: the whole value was counted as one step's tokens, not a difference.`,
    );
  }
  if (impossiblePrompt > 0) {
    notes.push(
      `${impossiblePrompt} step${impossiblePrompt > 1 ? "s" : ""} reported a prompt of up to ${short(
        maxStepPrompt,
      )} against a ${short(context ?? 0)} context: that counter is not this call's prompt, so the cache hit rate and the prefill row describe something else.`,
    );
  } else if (
    state.ctxMax !== null &&
    state.ctxMax > 0 &&
    summary.promptTokens > state.ctxMax
  ) {
    notes.push(
      `Turn prompt ${short(summary.promptTokens)} exceeds the ${short(
        state.ctxMax,
      )} window: the counters behind it were summed more than once.`,
    );
  }
  if (impossiblePromptEvents > 0) {
    notes.push(
      `${impossiblePromptEvents} payload${
        impossiblePromptEvents > 1 ? "s" : ""
      } accounted a prompt larger than the ${short(
        context ?? 0,
      )} context it arrived with (up to ${short(
        maxEventPrompt,
      )} in one), without opening a step: those counters hold the session's history, and their tokens sit in the turn totals unmeasured.`,
    );
  }
  if (clampedPromptEvents > 0) {
    notes.push(
      `${clampedPromptEvents} payload${
        clampedPromptEvents > 1 ? "s" : ""
      } claimed a prompt larger than the ${short(
        context ?? 0,
      )} context it arrived with (up to ${short(
        maxEventPrompt,
      )} in one): the excess was refused, so the step's prompt and cache figures cover one context window rather than the claim.`,
    );
  }
  if (aggregatedSteps > 0) {
    notes.push(
      `${summary.steps} usage payloads closed ${summary.calls} model calls${
        state.stepMessages.length > 0 ? ` (+${state.stepMessages.length} still open)` : ""
      }: ${aggregatedSteps} step${aggregatedSteps > 1 ? "s are" : " is"} the average of a group, so its window is not one call's decode.`,
    );
  }
  if (thinkingTokens >= 10 && thinkingTokens > reportedOut) {
    notes.push(
      `Estimated thinking (${short(
        thinkingTokens,
      )} tok from ${short(reasoningChars)} reasoning chars) exceeds everything the provider reported as output (${short(
        reportedOut,
      )} tok): the rate is carried by the estimate, and it is wrong by the same factor if the provider already counts thinking in its output.`,
    );
  }
  if (!state.thinkingVerdictKnown && reasoningChars >= UNCREDITED_THINKING_MIN_CHARS) {
    notes.push(
      `${short(
        reasoningChars,
      )} reasoning characters streamed with no model on record for where its thinking tokens live: none of them are in the turn's totals. Measured cost of that gap on one turn: 473 output tokens reported, 67 of them thinking, and ` +
        "`≈ live`" +
        " reading 43% high because those characters stayed in the denominator.",
    );
  }
  if (liveTokPerSec !== null && summary.tokPerSecDecode !== null && summary.tokPerSecDecode > 0) {
    const spread = summary.tokPerSecDecode / liveTokPerSec;
    if (spread >= LIVE_DECODE_SPREAD || spread <= 1 / LIVE_DECODE_SPREAD) {
      const [high, low] = spread > 1 ? ["decode", "live"] : ["live", "decode"];
      notes.push(
        `${high} reads ${Math.max(spread, 1 / spread).toFixed(1)}x the ${low} number: what streamed and what the windows were charged do not match.`,
      );
    }
  }
  return {
    events: turnEvents.length,
    stepEvents,
    restartedEvents,
    calls: summary.calls,
    callsOpen: state.stepMessages.length,
    aggregatedSteps,
    maxStepPrompt,
    impossiblePrompt,
    impossiblePromptEvents,
    seededEvents,
    clampedPromptEvents,
    maxEventPrompt,
    reasoningChars,
    reportedOut,
    thinkingTokens,
    notes,
  };
}

/** Events of the turn being shown. The trace survives turn boundaries (the
 * first payload of a turn is exactly the one worth reading), so the audit
 * counts only payloads that fall inside this turn's clock. */
function isOfThisTurn(state: MeterState, event: UsageEvent): boolean {
  const from = state.startedAt;
  if (from === null) return true;
  return event.at >= from - 1_000;
}

export interface UsageEventFormat {
  /** Clock rendering, so tests and the export do not depend on the device's zone. */
  clock?: (at: number) => string;
}

/** Local `hh:mm:ss`, no locale tables. */
export function hhmmss(at: number): string {
  const d = new Date(at);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

/** One payload as a single readable line, for the popover and the console. */
export function formatUsageEvent(event: UsageEvent, options: UsageEventFormat = {}): string {
  const clock = options.clock ?? hhmmss;
  const flags = [
    event.restarted ? "reset" : null,
    event.outcome === "rejected" ? `no-window:${event.rejectReason ?? "?"}` : null,
    event.outcome === "seeded" ? "baseline" : null,
    event.promptClamped ? "clamped" : null,
    event.messages > 1 ? `${event.messages} calls` : null,
    event.thinking ? "thinking" : null,
  ].filter((flag): flag is string => flag !== null);
  const parts = [
    `#${event.seq} ${clock(event.at)}`,
    `out +${short(event.dOut)}/${short(event.out ?? 0)}`,
    `in +${short(event.dIn)}`,
    `cch +${short(event.dCached)}`,
    event.outcome === "absorbed"
      ? "absorbed"
      : event.outcome === "seeded"
        ? "baseline only"
        : `w ${duration(event.windowMs)} · ${short(event.chars)}ch`,
  ];
  if (event.phase !== "running") parts.push(`phase ${event.phase}`);
  if (flags.length > 0) parts.push(`[${flags.join(" ")}]`);
  return parts.join(" · ");
}

/** The payloads as a pastable block, newest last. */
export function formatTrace(
  trace: readonly UsageEvent[],
  limit = MAX_TRACE,
  options: UsageEventFormat = {},
): string {
  return trace
    .slice(-limit)
    .map((event) => formatUsageEvent(event, options))
    .join("\n");
}

/** JSON for `scripts/verify-against-db.mjs`: everything the plugin believes
 * about one turn, in the shape the comparison script reads. */
export interface TraceExport {
  version: 1;
  exportedAt: string;
  agentId: string;
  provider: string | null;
  model: string | null;
  charsPerToken: number;
  turn: {
    id: string | null;
    phase: string;
    startedAt: number | null;
    firstTextAt: number | null;
    seededFrom: number | null;
    endedAt: number | null;
    provisional: boolean;
  };
  counters: { ctxUsed: number | null; ctxMax: number | null; usageOut: number | null };
  summary: {
    outTokens: number | null;
    estTokens: number;
    approx: boolean;
    decodeMs: number;
    waitMs: number;
    prefillMs: number | null;
    totalMs: number | null;
    userWaitMs: number;
    delegatedMs: number;
    toolMs: number;
    tokPerSecDecode: number | null;
    tokPerSecTurn: number | null;
    liveTokPerSec: number | null;
    steps: number;
    calls: number;
    inputTokens: number;
    cachedTokens: number;
    cacheWriteTokens: number;
    promptTokens: number;
    cacheHitRate: number | null;
    thinkingTokens: number;
    unattributedTokens: number;
  };
  steps: {
    outTokens: number;
    decodeMs: number;
    waitMs: number;
    inputTokens: number;
    cachedTokens: number;
    cacheWriteTokens: number;
    thinkingChars: number;
    thinkingLateChars: number;
    prefillMs: number;
    messages: number;
    /** Which of this turn's model calls closed this step, and therefore whether
     * the step's own prompt has a window of its own to be divided by. Written by
     * the `{ ...step }` spread, named here because the beta prompt rows read it
     * and a trace without it cannot answer that question at all. */
    payloads: number;
  }[];
  usageEvents: UsageEvent[];
  audit: string[];
}

export function exportTrace(args: {
  agentId: string;
  provider: string | null;
  model: string | null;
  charsPerToken: number;
  state: MeterState;
  summary: TurnSummary;
  liveTokPerSec: number | null;
  trace: readonly UsageEvent[];
  auditNotes: readonly string[];
  exportedAt?: number;
}): TraceExport {
  const { agentId, provider, model, charsPerToken, state, summary } = args;
  return {
    version: 1,
    exportedAt: new Date(args.exportedAt ?? Date.now()).toISOString(),
    agentId,
    provider,
    model,
    charsPerToken,
    turn: {
      id: state.turnId,
      phase: state.phase,
      startedAt: state.startedAt,
      firstTextAt: state.firstTextAt,
      seededFrom: state.seededFrom,
      endedAt: state.endedAt,
      provisional: state.provisional,
    },
    counters: { ctxUsed: state.ctxUsed, ctxMax: state.ctxMax, usageOut: state.usageOut },
    summary: {
      outTokens: summary.outTokens,
      estTokens: summary.estTokens,
      approx: summary.approx,
      decodeMs: summary.decodeMs,
      waitMs: summary.waitMs,
      prefillMs: summary.prefillMs,
      totalMs: summary.totalMs,
      userWaitMs: summary.userWaitMs,
      delegatedMs: summary.delegatedMs,
      toolMs: summary.toolMs,
      tokPerSecDecode: summary.tokPerSecDecode,
      tokPerSecTurn: summary.tokPerSecTurn,
      liveTokPerSec: args.liveTokPerSec,
      steps: summary.steps,
      calls: summary.calls,
      inputTokens: summary.inputTokens,
      cachedTokens: summary.cachedTokens,
      cacheWriteTokens: summary.cacheWriteTokens,
      promptTokens: summary.promptTokens,
      cacheHitRate: summary.cacheHitRate,
      thinkingTokens: summary.thinkingTokens,
      unattributedTokens: summary.unattributedTokens,
    },
    steps: state.steps.map((step) => ({ ...step })),
    usageEvents: args.trace.slice(),
    audit: [...args.auditNotes],
  };
}

export function encodeTrace(exported: TraceExport): string {
  return JSON.stringify(exported);
}
