/**
 * Pure per-agent turn meter. No SDK, no timers, no I/O: every action carries
 * its own timestamp so the whole reducer is unit-testable with `node --test`.
 *
 * Usage counters arrive as snapshots of provider-reported totals that grow
 * within an assistant message (and may reset when a new message starts). The
 * meter therefore works in differences between consecutive events; a value
 * below the last seen one is treated as a reset and counts whole.
 *
 * Step model: one model call runs from its first streamed text to the usage
 * event that closes it. That window includes tool-argument generation, which
 * is decode time and output tokens even though no assistant text grows. The
 * gap between a step's usage and the next step's first text is wait time:
 * tool execution, queueing, and the next call's prefill.
 *
 * Whenever the provider reports the model is blocked on the user (a question
 * or permission request), that interval is tracked separately: it is removed
 * from step decode/wait windows and from the whole-turn rate, while the turn
 * clock itself keeps running in wall time. While the agent's work runs in
 * subagents (a delegated interval), that time is likewise removed from the
 * whole-turn rate — the subagents' own pills carry their speed — but it stays
 * inside decode/wait windows, because a delegated call is just another tool
 * run between the agent's model calls.
 *
 * Thinking tokens: some providers (measured on OpenCode + local reasoning
 * models) report `output` with the reasoning tokens subtracted while the
 * thinking itself streams as reasoning text and its decode time sits in the
 * step window. Counting only `output` then under-reports rates by the whole
 * thinking share. When a closed step shows far more reasoning characters
 * than its output tokens could pay for, the meter marks the turn as
 * `thinkingExcluded` and credits an estimate of the thinking tokens (reasoning
 * characters divided by the reasoning-specific chars/token ratio, measured
 * well above the visible-text one), marked approximate: reasoning that streamed
 * from the step start covers its own window time and enters the decode rate;
 * reasoning delivered as a late bulk (after the step's visible text began)
 * has no measured time, so it only enters turn totals and the whole-turn
 * rate. Providers that report thinking inside `output` never trigger this.
 *
 * Usage deltas the plausibility guard rejects are not dropped: they land in
 * `unattributedTokens`, counted in token totals and the whole-turn rate
 * without a decode window of their own.
 *
 * Diagnostics: every accounted usage payload is also kept verbatim
 * (`lastUsageEvent`: the provider's counters as they arrived, the baselines the
 * deltas were taken against, the window they bought), and each step records how
 * many distinct message ids streamed inside it (`StepRecord.messages`), because
 * one usage payload can close several model calls. Recording changes no number:
 * the same turn yields the same rates with the trace on or off.
 */

/** A live-window text gap longer than this is treated as a stall. */
export const MAX_TEXT_GAP_MS = 2000;
export const DEFAULT_CHARS_PER_TOKEN = 3.6;
/** Steps implying a faster decode than this are treated as misattributed
 * usage (e.g. a previous message's late step-finish landing in this turn)
 * and folded into the baseline instead of opening a step. */
export const DEFAULT_MAX_TOK_PER_SEC = 400;
/** Below this a usage window cannot resolve a rate: a trailing delta of a few
 * tokens that lands milliseconds after its own step would otherwise be
 * charged as a burst of hundreds of tok/s (measured: 3 tokens over 8 ms).
 * Real streamed steps decode over hundreds of milliseconds, so the floor only
 * ever catches deltas that never had a window of their own. */
export const MIN_MEASURABLE_WINDOW_MS = 100;
/** Prompt processing needs a longer window than decode to mean anything: the
 * stretch is measured between two events, so anything under ~150 ms is the
 * delivery gap, not a model reading a prompt. */
export const MIN_PREFILL_WINDOW_MS = 150;
/** A window with fewer prompt tokens than this computes nothing worth timing:
 * 200 new tokens over 400 ms prints 500 tok/s of network and scheduling, which
 * is a fact about the queue and not about the GPU. Below it the window is
 * refused a rate even though its numbers divide cleanly. */
export const MIN_PREFILL_TOKENS = 300;
/** Prompt rates above this measure a misread prompt or a warm cache being
 * charged as computation. Prompt processing is an order of magnitude faster
 * than decode, so this is deliberately far above DEFAULT_MAX_TOK_PER_SEC. */
export const DEFAULT_MAX_PREFILL_TOK_PER_SEC = 200000;
/** Message keys remembered across turns, so a snapshot of an older message
 * arriving late is recognised as "no growth" instead of a fresh text flood. */
const MAX_TEXT_KEYS = 32;
/** Distinct message ids one step can record. Only ever compared against a
 * handful, and capped so a provider that streams under a new id per fragment
 * cannot grow the meter state without bound. */
const MAX_STEP_MESSAGES = 12;
export const CAL_MIN = 2;
export const CAL_MAX = 8;
export const CAL_MIN_CHARS = 40;
/** A closed step whose reasoning characters exceed its output tokens by this
 * much cannot be reporting thinking inside `output`: mark the turn as one
 * where the provider excludes reasoning tokens from the reported numbers. */
export const EXCLUDED_EVIDENCE_RATIO = 8;
/** Below this many reasoning characters the evidence above is too noisy. */
export const EXCLUDED_MIN_CHARS = 200;
/** Reasoning prose encodes more characters per token than visible answers,
 * and the calibrated visible ratio is additionally biased low: usage
 * `output` counts tool-call arguments, which never stream as text. Measured
 * across ~41k reasoning tokens of real OpenCode + local reasoning sessions:
 * streamed reasoning text runs ~3.7 characters per reasoning token, so the
 * thinking estimate uses this dedicated ratio instead of the model's
 * visible-text calibration. */
export const REASONING_CHARS_PER_TOKEN = 3.7;
/** A closed step whose reported output tokens already pay for its streamed
 * reasoning characters — at most 1.4× the reasoning ratio, headroom for
 * token-dense prose — says thinking is inside `output`: excluded heavy
 * thinking could not be this cheap to report. Between this and
 * EXCLUDED_EVIDENCE_RATIO sits a neutral band that concludes nothing. A
 * single such step can also be a tool-heavy fluke on an excluding provider,
 * so a streak of them is needed to revoke the verdict — e.g. after the
 * provider config started including usage differently. One excluding-style
 * step re-arms it, so a wrong revocation costs at most a step of
 * undercounting; without revocation a wrong verdict double-counts forever. */
export const INCLUSION_EVIDENCE_RATIO = REASONING_CHARS_PER_TOKEN * 1.4;
export const INCLUSION_EVIDENCE_STEPS = 3;

export interface UsageSnapshot {
  input?: number | null;
  /** Prompt tokens served from the provider's cache (cache reads). */
  cached?: number | null;
  /**
   * Prompt tokens written into the provider's cache (Anthropic's
   * `cache_creation_input_tokens`). Part of the prompt the model had to
   * process, so it belongs in the cache-hit denominator.
   *
   * Paseo's AgentUsage carries no such field today (see the note on
   * `cacheStats`), so the client always sends 0; the slot exists so a
   * provider that starts reporting it changes one mapper, not the formula.
   */
  cacheWrite?: number | null;
  output?: number | null;
  ctxMax?: number | null;
  ctxUsed?: number | null;
}

export interface StepRecord {
  /** Output tokens produced by this model call. */
  outTokens: number;
  /** First text -> usage arrival: decode including tool arguments. */
  decodeMs: number;
  /** Previous step end -> this step's first text (tool run + prefill). */
  waitMs: number;
  /** Prompt tokens this call consumed. */
  inputTokens: number;
  /** Cached prompt tokens this call reported. */
  cachedTokens: number;
  /** Reasoning characters streamed during this step (thinking estimate). */
  thinkingChars: number;
  /** The subset that arrived late (after the step's visible text started):
   * a bulk delivery of the reasoning block, whose generation time the step
   * window never saw. Their tokens count in turn totals but not in the
   * decode-window rate. */
  thinkingLateChars: number;
  /** Prompt tokens this call wrote into the cache; 0 when unreported. */
  cacheWriteTokens: number;
  /**
   * Accounted usage payloads of this turn when the step closed, this one
   * included. A number above the step's position means a payload closed no
   * step: there was a call whose text this plugin never saw, so its prompt and
   * its wait belong to no window this meter can name.
   */
  payloads: number;
  /** Prefill/TTFT measured on the first step only, else 0. */
  prefillMs: number;
  /** Distinct assistant message ids whose text streamed inside this window.
   * Usage arrives once per provider-side flush, not once per model call, so a
   * value above 1 means this step averages several calls: its tokens are real
   * but its window is a group of calls, not one call's decode. */
  messages: number;
}

export type TurnPhase = "idle" | "running" | "completed" | "failed" | "canceled";

/**
 * One usage payload exactly as the meter accounted for it, kept for the
 * diagnostics view and for `scripts/verify-against-db.mjs`.
 *
 * This is the raw side of every number the plugin prints: what the provider's
 * counters said, what the meter had seen before them (the baselines), and what
 * the difference bought. A `cold`-looking turn — the first payload carrying
 * provider history because the baseline was still 0, or `restarted` counters
 * whose whole value was counted as one step's work — is visible here and
 * nowhere else.
 */
export interface UsageEvent {
  /** 1-based sequence of accounted payloads for this agent. */
  seq: number;
  /** When the payload arrived. */
  at: number;
  /** Turn phase on arrival: anything but `running` accounted counters only. */
  phase: TurnPhase;
  /** Provider counters as they arrived (null = not reported). */
  out: number | null;
  in: number | null;
  cached: number | null;
  cacheWrite: number | null;
  ctxUsed: number | null;
  ctxMax: number | null;
  /** The values the deltas above were taken against. */
  baseOut: number;
  baseIn: number;
  baseCached: number;
  baseCacheWrite: number;
  /** What this payload contributed. */
  dOut: number;
  dIn: number;
  dCached: number;
  dCacheWrite: number;
  /** A counter went down: the provider restarted it, so the meter counted the
   * whole value instead of a difference. */
  restarted: boolean;
  /** `step` opened a decode window, `rejected` was kept without one,
   * `absorbed` only moved the baselines, `seeded` was the first payload since
   * attach and could only be believed as a baseline, not as work. */
  outcome: "step" | "rejected" | "absorbed" | "seeded";
  /** Why a payload opened no window: `too-fast` is a burst no window could
   * decode — provider history, or another message's usage arriving late — and
   * is not this turn's work at all; `too-short` is this turn's work in a window
   * too small to have a rate. */
  rejectReason: "too-fast" | "too-short" | null;
  /** True when the claimed prompt was cut down to the context the payload
   * itself reported: more than one context window cannot be new prompt. */
  promptClamped: boolean;
  /** Decode window the tokens were charged to; 0 unless outcome is `step`. */
  windowMs: number;
  /** Distinct message ids streaming inside the window (see `StepRecord.messages`). */
  messages: number;
  /** Characters behind the window, split by kind. */
  chars: number;
  reasoningChars: number;
  /** Thinking verdict in force after this payload. */
  thinking: boolean;
}

/** One completed interval of the model being blocked on the user
 * (question, permission prompt, plan approval). */
export interface UserWaitInterval {
  start: number;
  end: number;
}

export interface MeterState {
  phase: TurnPhase;
  turnId: string | null;
  startedAt: number | null;
  /** The turn was discovered while it was already running (plugin reload, app
   * reopen, reconnect), so every event before this instant is unobserved while
   * the clock still starts at the turn's real boundary. Null when the turn was
   * seen from its first event. */
  seededFrom: number | null;
  /** First assistant/reasoning growth of the turn => end of prefill. */
  firstTextAt: number | null;
  lastTextAt: number | null;
  /** First text since the last step boundary (null = re-anchored). */
  stepFirstTextAt: number | null;
  /** First visible-text and first reasoning growth since the step boundary.
   * Their order tells streamed thinking (window-covering) from a late bulk
   * delivery of a reasoning block (whose generation time the window misses). */
  stepFirstVisibleAt: number | null;
  stepFirstReasoningAt: number | null;
  /** Usage arrival of the last completed step. */
  prevStepEndAt: number | null;
  /** Per-message observed text length (snapshot vs delta normalised). */
  textLens: Readonly<Record<string, number>>;
  /** Last text seen per key, to tell snapshots from deltas. */
  textTails: Readonly<Record<string, string>>;
  /** Last usage seen, for display. */
  usageOut: number | null;
  usageIn: number | null;
  usageCached: number | null;
  ctxMax: number | null;
  ctxUsed: number | null;
  /** Last seen cumulative counters; the baseline for the next delta. */
  prevUsageOut: number;
  prevUsageIn: number;
  prevUsageCached: number;
  prevUsageCacheWrite: number;
  /** True once a payload has been read as a baseline since attach. Before that
   * no difference may be credited at all: subtracting the provider's counters
   * from nothing yields everything the session ever produced, not this turn's
   * work (measured: 87 550 output tokens credited in one step). */
  usageSeen: boolean;
  steps: readonly StepRecord[];
  /** Characters streamed since the last step boundary (live estimate). */
  liveChars: number;
  /** All characters streamed this turn (fallback estimate). */
  totalChars: number;
  /** Reasoning-only characters since the last step boundary (⊆ liveChars). */
  liveReasoningChars: number;
  /** Reasoning-only characters streamed this turn (⊆ totalChars). */
  totalReasoningChars: number;
  /** Visible-text message ids streamed since the step boundary, deduplicated:
   * how many model calls the usage payload closing this step covered. */
  stepMessages: readonly string[];
  /** Accounted usage payloads since attach, absorbed ones included. */
  usageEvents: number;
  /**
   * A moving count of the payloads that were not one of this turn's model calls
   * — provider history learned as a baseline, duplicates, bursts no window could
   * decode — sitting just behind `usageEvents`. The difference between the two
   * tells a step how many calls of its turn had been accounted when it closed,
   * and one call per step is the only condition under which a prompt window may
   * be called one model call's.
   */
  turnUsageBase: number;
  /** The last payload accounted for, verbatim (see `UsageEvent`). */
  lastUsageEvent: UsageEvent | null;
  /** Real work whose window had no rate resolution (`too-short`): it stays in
   * the turn's totals, it just never buys a displayed speed. */
  unattributedTokens: number;
  /** Tokens refused as `too-fast`: the previous (interrupted) message's usage
   * landing late, or provider history in a payload with no baseline. They are
   * nobody's work in the observed turn, so they enter no total and no rate. */
  implausibleTokens: number;
  /** Set once a step showed reasoning characters no `output` figure could
   * pay for: this provider excludes thinking from its reported output, so
   * rates add an estimate from the streamed reasoning text. */
  thinkingExcluded: boolean;
  /** True once the plugin knows where this model's thinking tokens live: the
   * evidence arrived, or an earlier session recorded it. False means the turn
   * streams reasoning that no figure accounts for — the audit says so, because
   * the number it prints is short by exactly that. */
  thinkingVerdictKnown: boolean;
  /** Model id (`model_changed`) the verdict belongs to: an exclusion is a
   * provider-model property, so switching to a model that reports thinking
   * inside `output` must not double-count it. Null while the identity was
   * not yet known when the verdict was learned. */
  thinkingExcludedModel: string | null;
  /** Consecutive closed steps whose `output` already paid for the streamed
   * reasoning characters; enough of them revoke a stale verdict. */
  inclusionStreak: number;
  /** Completed user-wait intervals inside this turn. */
  userWaits: readonly UserWaitInterval[];
  /** Start of the open user-wait interval, null when the model is live. */
  pausedAt: number | null;
  /** Completed intervals where the agent's work ran in subagents. */
  delegatedWaits: readonly UserWaitInterval[];
  /** Start of the open delegation interval, null while the agent runs alone. */
  delegatedAt: number | null;
  /** Completed intervals where a tool (shell, edit, fetch, …) was running.
   * The model generates nothing while a call is open, whatever the provider's
   * usage deltas say about when the step ended. */
  toolWaits: readonly UserWaitInterval[];
  /** Start of the open tool interval, null while no call is in flight. */
  toolAt: number | null;
  /** True once any real usage step landed during this turn. */
  sawUsage: boolean;
  /** Set when a usage delta was dropped as physically impossible. */
  stepRejected: { tokens: number; windowMs: number; reason: "too-fast" | "too-short" } | null;
  /** Set on each usage step for the store to fold into calibration. */
  calibInput: { chars: number; tokens: number } | null;
  endedAt: number | null;
  endNote: string | null;
  /** Ended from an agent snapshot rather than a terminal event: the clock is
   * stopped, but the outcome (completed / failed / canceled) is still open and
   * the real terminal event for this turn may replace it. */
  provisional: boolean;
}

export type MeterAction =
  | {
      t: "turn_started";
      at: number;
      turnId: string | null;
      /** When watching began, for a turn discovered mid-flight. */
      observedFrom?: number;
    }
  | { t: "text"; at: number; key: string; text: string; kind?: "text" | "reasoning" }
  | { t: "usage"; at: number; usage: UsageSnapshot; maxTokPerSec?: number }
  | { t: "compaction"; at: number }
  /** The model blocked on the user (question asked, permission pending). */
  | { t: "user_wait_started"; at: number }
  /** The user answered: the model woke up. */
  | { t: "user_wait_ended"; at: number }
  /** Subagents of this agent started running: the model is delegated. */
  | { t: "delegated_started"; at: number }
  /** All subagents finished: the agent works alone again. */
  | { t: "delegated_ended"; at: number }
  /** A tool call is running (shell, edit, fetch, …): the model produces
   * nothing until it returns. The caller opens one interval for a batch of
   * concurrent calls, exactly like the user-wait and delegation pairs: the
   * end closes whatever is open, so the caller only transitions on empty↔full. */
  | { t: "tool_started"; at: number }
  /** The last open tool call returned. */
  | { t: "tool_ended"; at: number }
  | { t: "turn_ended"; at: number; kind: "completed" | "failed" | "canceled"; usage?: UsageSnapshot; maxTokPerSec?: number; note?: string | null; turnId?: string | null; provisional?: boolean }
  /** The agent switched model (or its identity just became known): a
   * thinking-exclusion verdict learned on another model must not carry, while
   * the one this model taught the plugin in an earlier session must. */
  | { t: "model_changed"; model: string | null; rememberedExcluded?: boolean | null }
  /** Drop the locally observed turn (epoch replacement, reconnect, reload). */
  | { t: "reset" };

export function initialMeterState(): MeterState {
  return {
    phase: "idle",
    turnId: null,
    startedAt: null,
    seededFrom: null,
    firstTextAt: null,
    lastTextAt: null,
    stepFirstTextAt: null,
    stepFirstVisibleAt: null,
    stepFirstReasoningAt: null,
    prevStepEndAt: null,
    textLens: {},
    textTails: {},
    usageOut: null,
    usageIn: null,
    usageCached: null,
    ctxMax: null,
    ctxUsed: null,
    prevUsageOut: 0,
    prevUsageIn: 0,
    prevUsageCached: 0,
    prevUsageCacheWrite: 0,
    usageSeen: false,
    steps: [],
    liveChars: 0,
    totalChars: 0,
    liveReasoningChars: 0,
    totalReasoningChars: 0,
    stepMessages: [],
    usageEvents: 0,
    turnUsageBase: 0,
    lastUsageEvent: null,
    unattributedTokens: 0,
    implausibleTokens: 0,
    thinkingExcluded: false,
    thinkingVerdictKnown: false,
    thinkingExcludedModel: null,
    inclusionStreak: 0,
    userWaits: [],
    pausedAt: null,
    delegatedWaits: [],
    delegatedAt: null,
    toolWaits: [],
    toolAt: null,
    sawUsage: false,
    stepRejected: null,
    calibInput: null,
    endedAt: null,
    endNote: null,
    provisional: false,
  };
}

function num(value: number | null | undefined): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

/** Count growth for one message key. Snapshot streams (full text each time)
 * and delta streams (fragments) both normalise to a growth amount. */
function growText(
  state: MeterState,
  key: string,
  text: string,
): { lens: Record<string, number>; tails: Record<string, string>; growth: number } {
  const prevLen = state.textLens[key] ?? 0;
  const prevText = state.textTails[key] ?? "";
  let growth: number;
  let nextLen: number;
  if (prevText !== "" && text.startsWith(prevText)) {
    // Snapshot: the item carries the whole accumulated text.
    growth = Math.max(0, text.length - prevLen);
    nextLen = text.length;
  } else if (prevText === "") {
    growth = text.length;
    nextLen = text.length;
  } else {
    // Delta fragment or a fresh part (e.g. a new reasoning block).
    growth = text.length;
    nextLen = prevLen + text.length;
  }
  const lens = { ...state.textLens, [key]: nextLen };
  const tails = { ...state.textTails, [key]: text };
  // Bound the map: keys survive turn boundaries (late snapshots of older
  // messages must not re-count), so evict the oldest ones.
  const keys = Object.keys(lens);
  for (const stale of keys.slice(0, keys.length - MAX_TEXT_KEYS)) {
    delete lens[stale];
    delete tails[stale];
  }
  return { lens, tails, growth };
}

function applyText(
  state: MeterState,
  at: number,
  key: string,
  text: string,
  isReasoning: boolean,
): MeterState {
  if (state.phase !== "running" || text.length === 0) return state;
  const { lens, tails, growth } = growText(state, key, text);
  if (growth <= 0) return state;
  // Visible text carries the model call it belongs to; reasoning is keyed per
  // turn, so only visible ids count towards "how many calls did this window
  // cover".
  const seen = isReasoning || state.stepMessages.includes(key);
  return {
    ...state,
    textLens: lens,
    textTails: tails,
    firstTextAt: state.firstTextAt === null ? at : state.firstTextAt,
    stepFirstTextAt: state.stepFirstTextAt === null ? at : state.stepFirstTextAt,
    stepFirstVisibleAt:
      !isReasoning && state.stepFirstVisibleAt === null ? at : state.stepFirstVisibleAt,
    stepFirstReasoningAt:
      isReasoning && state.stepFirstReasoningAt === null ? at : state.stepFirstReasoningAt,
    lastTextAt: at,
    liveChars: state.liveChars + growth,
    totalChars: state.totalChars + growth,
    stepMessages: seen
      ? state.stepMessages
      : [...state.stepMessages, key].slice(-MAX_STEP_MESSAGES),
    liveReasoningChars: isReasoning ? state.liveReasoningChars + growth : state.liveReasoningChars,
    totalReasoningChars: isReasoning ? state.totalReasoningChars + growth : state.totalReasoningChars,
  };
}

/** Difference against the last seen value; a decrease means the provider
 * restarted its counters (new assistant message or session), in which case the
 * whole value belongs to this step. `restarted` is kept so the diagnostics can
 * tell a real step apart from a counter that began from nowhere. */
function delta(
  value: number | null,
  previous: number,
): { amount: number; next: number; restarted: boolean } {
  if (value === null) return { amount: 0, next: previous, restarted: false };
  return value >= previous
    ? { amount: value - previous, next: value, restarted: false }
    : { amount: value, next: value, restarted: true };
}

/** Milliseconds inside [from, to] during which the model produced nothing
 * itself — blocked on the user, delegated to subagents, or waiting for a tool
 * to return; none of those may be charged to a decode window. Overlapping
 * stretches count once, and an open interval counts up to `to`. */
function waitOverlap(state: MeterState, from: number, to: number): number {
  if (to <= from) return 0;
  const asleep: UserWaitInterval[] = [
    ...state.userWaits,
    ...state.delegatedWaits,
    ...state.toolWaits,
  ];
  if (state.pausedAt !== null) asleep.push({ start: state.pausedAt, end: to });
  if (state.delegatedAt !== null) asleep.push({ start: state.delegatedAt, end: to });
  if (state.toolAt !== null) asleep.push({ start: state.toolAt, end: to });
  return unionOverlapMs(asleep, from, to);
}

/** Move the open user-wait interval into the completed list. */
function closeWait(state: MeterState, at: number): MeterState {
  return state.pausedAt === null
    ? state
    : {
        ...state,
        pausedAt: null,
        userWaits: [...state.userWaits, { start: state.pausedAt, end: Math.max(at, state.pausedAt) }],
      };
}

/** Move the open delegation interval into the completed list. */
function closeDelegated(state: MeterState, at: number): MeterState {
  return state.delegatedAt === null
    ? state
    : {
        ...state,
        delegatedAt: null,
        delegatedWaits: [
          ...state.delegatedWaits,
          { start: state.delegatedAt, end: Math.max(at, state.delegatedAt) },
        ],
      };
}

/** Move the open tool interval into the completed list. */
function closeTool(state: MeterState, at: number): MeterState {
  return state.toolAt === null
    ? state
    : {
        ...state,
        toolAt: null,
        toolWaits: [
          ...state.toolWaits,
          { start: state.toolAt, end: Math.max(at, state.toolAt) },
        ],
      };
}

/** Milliseconds inside [from, to] covered by at least one interval, counting
 * overlapping intervals once (a user wait during a delegation is one pause,
 * not two). */
function unionOverlapMs(intervals: readonly UserWaitInterval[], from: number, to: number): number {
  if (to <= from) return 0;
  const clipped = intervals
    .map((wait) => [Math.max(wait.start, from), Math.min(wait.end, to)] as const)
    .filter(([start, end]) => end > start)
    .sort((a, b) => a[0] - b[0]);
  let total = 0;
  let runStart = Number.NEGATIVE_INFINITY;
  let runEnd = Number.NEGATIVE_INFINITY;
  for (const [start, end] of clipped) {
    if (start > runEnd) {
      if (runEnd > runStart) total += runEnd - runStart;
      runStart = start;
      runEnd = end;
    } else if (end > runEnd) {
      runEnd = end;
    }
  }
  if (runEnd > runStart) total += runEnd - runStart;
  return total;
}

/**
 * Did a baseline arriving with no previous reading swallow work the plugin
 * had already been watching? The payload's own numbers answer this: output it
 * could not have decoded since the turn began, or a prompt larger than the
 * context the same payload reports, is not this turn's work — and everything
 * the turn produced before this instant is then gone from the totals.
 */
function baselineHidesHistory(
  state: MeterState,
  at: number,
  claimedOut: number,
  claimedPrompt: number,
  maxTokPerSec: number,
): boolean {
  if (claimedOut + claimedPrompt <= 0) return false;
  // The turn's real clock, not the observed stretch: a small denominator would
  // call an ordinary first payload a gap on every partly watched turn.
  const turnMs = state.startedAt === null ? 0 : Math.max(0, at - state.startedAt);
  if (claimedOut > maxTokPerSec * (turnMs / 1000)) return true;
  const context = state.ctxUsed ?? state.ctxMax;
  return context !== null && context > 0 && claimedPrompt > context;
}

function applyUsage(
  state: MeterState,
  at: number,
  usage: UsageSnapshot,
  maxTokPerSec?: number,
): MeterState {
  const out = num(usage.output);
  const inp = num(usage.input);
  const cached = num(usage.cached);
  const cacheWrite = num(usage.cacheWrite);
  const counters = {
    usageOut: out ?? state.usageOut,
    usageIn: inp ?? state.usageIn,
    usageCached: cached ?? state.usageCached,
    ctxMax: num(usage.ctxMax) ?? state.ctxMax,
    ctxUsed: num(usage.ctxUsed) ?? state.ctxUsed,
  };
  const outDelta = delta(out, state.prevUsageOut);
  const inDelta = delta(inp, state.prevUsageIn);
  const cachedDelta = delta(cached, state.prevUsageCached);
  const cacheWriteDelta = delta(cacheWrite, state.prevUsageCacheWrite);
  const withCounters: MeterState = {
    ...state,
    ...counters,
    prevUsageOut: outDelta.next,
    prevUsageIn: inDelta.next,
    prevUsageCached: cachedDelta.next,
    prevUsageCacheWrite: cacheWriteDelta.next,
  };
  // One payload, one record: stamped onto every path below, including the ones
  // that only move baselines, so the trace never has a silent event to explain.
  const seq = state.usageEvents + 1;
  const restarted =
    outDelta.restarted || inDelta.restarted || cachedDelta.restarted || cacheWriteDelta.restarted;
  const accounted = (
    next: MeterState,
    outcome: UsageEvent["outcome"],
    windowMs: number,
    extra: {
      rejectReason?: "too-fast" | "too-short";
      promptClamped?: boolean;
      /** Overrides the rule below. A payload the meter absorbed without opening a
       * step still cost a model call when it carried prompt counters or found
       * text already streaming: a thinking-only call whose provider keeps
       * reasoning out of `output` looks exactly like that, and its prompt is what
       * the next window would divide by the wrong stretch. */
      countsAsCall?: boolean;
    } = {},
  ): MeterState => ({
    ...next,
    usageEvents: seq,
    // Kept in step with `usageEvents` minus the payloads that were not one of
    // this turn's calls, so a step can ask how many calls had been accounted
    // when it closed. A payload the meter could only believe as a baseline —
    // the first since attach, a duplicate, a burst no window could decode — is
    // provider history rather than a call, and counting it would make every
    // window of the turn look like a payload that closed no step. `rejected`
    // for `too-short` is the opposite: that is this turn's work in a window too
    // small to measure, and it really does leave a call with no step — as does an
    // absorbed payload that carried a prompt, which `countsAsCall` below asserts.
    turnUsageBase:
      extra.countsAsCall ??
      (outcome === "step" || (outcome === "rejected" && extra.rejectReason === "too-short"))
        ? next.turnUsageBase
        : next.turnUsageBase + 1,
    lastUsageEvent: {
      seq,
      at,
      phase: state.phase,
      out,
      in: inp,
      cached,
      cacheWrite,
      ctxUsed: counters.ctxUsed,
      ctxMax: counters.ctxMax,
      baseOut: state.prevUsageOut,
      baseIn: state.prevUsageIn,
      baseCached: state.prevUsageCached,
      baseCacheWrite: state.prevUsageCacheWrite,
      dOut: outDelta.amount,
      dIn: inDelta.amount,
      dCached: cachedDelta.amount,
      dCacheWrite: cacheWriteDelta.amount,
      restarted,
      outcome,
      rejectReason: extra.rejectReason ?? null,
      promptClamped: extra.promptClamped ?? false,
      windowMs,
      messages: state.stepMessages.length,
      chars: state.liveChars,
      reasoningChars: state.liveReasoningChars,
      thinking: next.thinkingExcluded,
    },
  });
  const threshold = maxTokPerSec ?? DEFAULT_MAX_TOK_PER_SEC;
  if (!state.usageSeen) {
    // The first payload since attach. Every difference below would be taken
    // against nothing, which returns whatever the session had accumulated
    // before the plugin started watching — 87 550 output tokens in one measured
    // step, 31M cache reads against a 164k context. Read it as a baseline and
    // nothing else: the next payload's difference is real work, because
    // provider counters are cumulative and only move forward.
    //
    // Whether the turn also lost work before this instant is a separate
    // question, and answering it wrong is expensive: on a model that had never
    // reported usage before the plugin attached, this payload holds everything
    // the turn has produced so far, and calling that a gap would drop the
    // whole-turn rate from every healthy turn. So the gap is only claimed when
    // the payload's own numbers cannot describe the stretch that was watched.
    const claimedPrompt = inDelta.amount + cachedDelta.amount + cacheWriteDelta.amount;
    const hidHistory =
      state.phase === "running" &&
      baselineHidesHistory(state, at, outDelta.amount, claimedPrompt, threshold);
    return accounted(
      {
        ...withCounters,
        usageSeen: true,
        seededFrom: state.seededFrom ?? (hidHistory ? at : state.seededFrom),
        calibInput: null,
        stepRejected: null,
      },
      "seeded",
      0,
    );
  }
  if (state.phase !== "running") return accounted(withCounters, "absorbed", 0);
  if (outDelta.amount <= 0) {
    // No new answer tokens: refresh counters without opening a step. Whether
    // that was a call is a separate question, and answering "no" for every
    // absorbed payload would hide a gap: prompt counters that moved, or text
    // already streaming since the last step, mean a call did run and left no
    // window of its own, so the next step must not be handed its prompt.
    const carriedWork =
      inDelta.amount + cachedDelta.amount + cacheWriteDelta.amount > 0 || state.liveChars > 0;
    return accounted(
      { ...withCounters, calibInput: null, stepRejected: null },
      "absorbed",
      0,
      { countsAsCall: carriedWork },
    );
  }
  const stepStart = state.stepFirstTextAt ?? state.prevStepEndAt ?? state.startedAt ?? at;
  const stepDecodeMs = Math.max(0, at - stepStart - waitOverlap(state, stepStart, at));
  const stepWaitMs =
    state.steps.length === 0 || state.stepFirstTextAt === null || state.prevStepEndAt === null
      ? 0
      : Math.max(
          0,
          state.stepFirstTextAt -
            state.prevStepEndAt -
            waitOverlap(state, state.prevStepEndAt, state.stepFirstTextAt),
        );
  // A delta implying more tokens than the window could physically decode is
  // not this turn's work: typically the previous (interrupted) message's
  // step-finish landing late. Absorb it into the baseline, keep the window.
  // The other direction is just as unusable: a window of a few milliseconds
  // (a trailing delta of 2-3 tokens landing right behind its own step) has no
  // rate resolution at all, and prints hundreds of tok/s. Both kinds of token
  // stay in the turn totals, they just do not buy a window.
  const impliedRate =
    stepDecodeMs > 0 ? outDelta.amount / (stepDecodeMs / 1000) : Number.POSITIVE_INFINITY;
  const tooShort = stepDecodeMs < MIN_MEASURABLE_WINDOW_MS;
  if (tooShort || impliedRate > threshold) {
    // Two different refusals. A window too short to resolve a rate still holds
    // this turn's work, so its tokens stay in the totals. A delta implying more
    // tokens than the window could physically decode is not this turn's work at
    // all — the previous (interrupted) message's usage landing late, or history
    // in a payload nobody seeded — and creditng it is what reads as 632 tok/s.
    const reason: "too-fast" | "too-short" = tooShort ? "too-short" : "too-fast";
    return accounted(
      {
        ...withCounters,
        calibInput: null,
        unattributedTokens:
          reason === "too-short" ? state.unattributedTokens + outDelta.amount : state.unattributedTokens,
        implausibleTokens:
          reason === "too-fast" ? state.implausibleTokens + outDelta.amount : state.implausibleTokens,
        stepRejected: { tokens: outDelta.amount, windowMs: stepDecodeMs, reason },
      },
      "rejected",
      stepDecodeMs,
      { rejectReason: reason },
    );
  }
  const prefillMs =
    state.steps.length === 0 && state.firstTextAt !== null && state.startedAt !== null
      ? Math.max(0, state.firstTextAt - state.startedAt)
      : 0;
  // Reasoning that showed up only after this step's visible text was already
  // streaming is a bulk delivery of the finished block: the window missed
  // its generation. Reasoning that led (or carried) the window covered it.
  const reasoningLate =
    state.liveReasoningChars > 0 &&
    state.stepFirstVisibleAt !== null &&
    (state.stepFirstReasoningAt === null || state.stepFirstReasoningAt > state.stepFirstVisibleAt);
  // One call's prompt cannot exceed the context the payload itself reports.
  // A bigger difference is the session's history or the same counters summed
  // twice; either way it is not new prompt, and letting it through turns the
  // cache hit rate and the prefill row into arithmetic about something else.
  const prompt = clampPrompt(
    inDelta.amount,
    cachedDelta.amount,
    cacheWriteDelta.amount,
    counters.ctxUsed ?? counters.ctxMax,
  );
  const step: StepRecord = {
    outTokens: outDelta.amount,
    decodeMs: stepDecodeMs,
    waitMs: stepWaitMs,
    inputTokens: prompt.input,
    cachedTokens: prompt.cached,
    thinkingChars: state.liveReasoningChars,
    thinkingLateChars: reasoningLate ? state.liveReasoningChars : 0,
    cacheWriteTokens: prompt.cacheWrite,
    payloads: state.usageEvents + 1 - state.turnUsageBase,
    prefillMs,
    messages: state.stepMessages.length,
  };
  // More streamed reasoning characters than this step's output tokens could
  // possibly contain: the provider subtracts thinking from `output`.
  const thinkingEvidence =
    state.liveReasoningChars >= EXCLUDED_MIN_CHARS &&
    state.liveReasoningChars > outDelta.amount * EXCLUDED_EVIDENCE_RATIO;
  // The opposite signal: this step streamed meaningful reasoning yet its
  // reported output tokens alone already pay for those characters, meaning
  // the thinking is inside `output`. A single such step can also be a
  // tool-heavy step on an excluding provider, so a streak of them is needed
  // to revoke the verdict; one excluding-style step re-arms it.
  const inclusionEvidence =
    state.thinkingExcluded &&
    !thinkingEvidence &&
    state.liveReasoningChars >= EXCLUDED_MIN_CHARS &&
    state.liveReasoningChars <= outDelta.amount * INCLUSION_EVIDENCE_RATIO;
  const inclusionStreak = inclusionEvidence ? state.inclusionStreak + 1 : 0;
  const revoked = inclusionStreak >= INCLUSION_EVIDENCE_STEPS;
  return accounted(
    {
      ...withCounters,
      steps: [...state.steps, step],
      stepFirstTextAt: null,
      stepFirstVisibleAt: null,
      stepFirstReasoningAt: null,
      stepMessages: [],
      prevStepEndAt: at,
      liveChars: 0,
      liveReasoningChars: 0,
      sawUsage: true,
      thinkingExcluded: revoked ? false : state.thinkingExcluded || thinkingEvidence,
      // Either verdict is knowledge: from here the turn's thinking is either
      // credited or knowingly left out of `output`, never silently missing.
      thinkingVerdictKnown: state.thinkingVerdictKnown || thinkingEvidence || revoked,
      inclusionStreak: revoked ? 0 : inclusionStreak,
      stepRejected: null,
      // Calibration pairs visible characters with visible tokens: reasoning
      // text must not enter it, or the ratio saturates against excluded output.
      calibInput: {
        chars: state.liveChars - state.liveReasoningChars,
        tokens: outDelta.amount,
      },
    },
    "step",
    stepDecodeMs,
    { promptClamped: prompt.clamped },
  );
}

/** Cut a claimed prompt down to one context window. New input is kept first (it
 * is the part the plugin can actually account for), then cache writes, then
 * cache reads into whatever budget is left; the sum can never exceed the
 * context the same payload reported. */
function clampPrompt(
  input: number,
  cached: number,
  cacheWrite: number,
  context: number | null,
): { input: number; cached: number; cacheWrite: number; clamped: boolean } {
  if (context === null || context <= 0) return { input, cached, cacheWrite, clamped: false };
  const fresh = Math.min(Math.max(0, input), context);
  const written = Math.min(Math.max(0, cacheWrite), context - fresh);
  const read = Math.min(Math.max(0, cached), context - fresh - written);
  return {
    input: fresh,
    cached: read,
    cacheWrite: written,
    clamped: fresh !== input || written !== cacheWrite || read !== cached,
  };
}

/** A provisional end stopped the clock, but the step it froze still belongs
 * to this turn: usage that arrives afterwards must still close that step, or
 * the terminal payload's tokens never reach the turn's totals. */
function usageAccountingBase(state: MeterState): MeterState {
  return state.provisional ? { ...state, phase: "running" } : state;
}

/** Keep the stopped clock when only the accounting was updated. */
function keepProvisionalEnd(state: MeterState, next: MeterState): MeterState {
  if (!state.provisional) return next;
  return {
    ...next,
    phase: state.phase,
    endedAt: state.endedAt,
    endNote: state.endNote,
    provisional: true,
  };
}

function endTurn(
  state: MeterState,
  at: number,
  kind: "completed" | "failed" | "canceled",
  usage: UsageSnapshot | undefined,
  maxTokPerSec: number | undefined,
  note: string | null,
  turnId: string | null | undefined,
  provisional: boolean,
): MeterState {
  // A terminal event for another turn describes a turn this meter never
  // followed: it must not close this one, and it must not advance this turn's
  // usage baseline either. An empty id is no id, not another turn.
  const id = turnId || null;
  if (id !== null && state.turnId !== null && id !== state.turnId) return state;
  // A repeated cumulative payload contributes no delta and opens no step.
  const withUsage = usage
    ? applyUsage(usageAccountingBase(state), at, usage, maxTokPerSec)
    : state;
  if (withUsage.phase === "running") {
    // A turn that ends while a question is still open closes the wait there;
    // same for an ongoing delegation or an in-flight tool call.
    return {
      ...closeTool(closeDelegated(closeWait(withUsage, at), at), at),
      phase: kind,
      endedAt: at,
      endNote: note,
      provisional,
    };
  }
  // A provisional end only knows that the agent stopped working: an idle
  // snapshot cannot tell a completed turn from a failed or canceled one. The
  // real terminal event is authoritative for the same turn, so it replaces the
  // guess together with the outcome and the usage it carries.
  if (!withUsage.provisional) return state;
  return {
    ...withUsage,
    phase: kind,
    endedAt: at,
    endNote: note,
    provisional: false,
  };
}

export function reduceMeter(state: MeterState, action: MeterAction): MeterState {
  switch (action.t) {
    case "turn_started": {
      // Cumulative counters and their last-seen baseline survive the reset:
      // the baseline must come from what this plugin actually observed, not
      // from a snapshot that may already contain this turn's early usage.
      return {
        ...initialMeterState(),
        phase: "running",
        turnId: action.turnId || null,
        startedAt: action.at,
        // A seed marks the turn as only partly observed. A live `turn_started`
        // for the turn already being tracked (a re-announce after a
        // resubscribe) cannot undo that mark: the events before the seed are
        // still missing.
        seededFrom:
          action.observedFrom ??
          (action.turnId && state.phase === "running" && state.turnId === action.turnId
            ? state.seededFrom
            : null),
        ctxMax: state.ctxMax,
        ctxUsed: state.ctxUsed,
        textLens: state.textLens,
        textTails: state.textTails,
        usageEvents: state.usageEvents,
        turnUsageBase: state.usageEvents,
        usageSeen: state.usageSeen,
        prevUsageOut: state.prevUsageOut,
        prevUsageIn: state.prevUsageIn,
        prevUsageCached: state.prevUsageCached,
        prevUsageCacheWrite: state.prevUsageCacheWrite,
        // A provider-level property: survives turns like the usage baseline
        // — but only when it has a known owner. A verdict that never got a
        // model identity cannot tell an unchanged provider from an invisible
        // model switch, so each new turn re-derives it from fresh evidence.
        thinkingExcluded:
          state.thinkingExcludedModel === null ? false : state.thinkingExcluded,
        thinkingVerdictKnown:
          state.thinkingExcludedModel === null ? false : state.thinkingVerdictKnown,
        thinkingExcludedModel: state.thinkingExcludedModel,
        inclusionStreak: state.thinkingExcludedModel === null ? 0 : state.inclusionStreak,
      };
    }
    case "text":
      return applyText(
        state,
        action.at,
        action.key,
        action.text,
        action.kind === "reasoning" ||
          // Backwards compatibility with callers using the legacy key scheme.
          (action.kind === undefined && action.key.startsWith("reasoning")),
      );
    case "usage": {
      const next = applyUsage(
        usageAccountingBase(state),
        action.at,
        action.usage,
        action.maxTokPerSec,
      );
      return keepProvisionalEnd(state, next);
    }
    case "compaction":
      // Context was rewritten; streamed chars since the last step no longer
      // map to answer tokens. Drop the live window, keep step history.
      return state.phase === "running"
        ? { ...state, liveChars: 0, liveReasoningChars: 0 }
        : state;
    case "user_wait_started":
      return state.phase === "running" && state.pausedAt === null
        ? { ...state, pausedAt: action.at }
        : state;
    case "user_wait_ended":
      // An end for a wait we never saw (resolved before attach) is a no-op.
      return state.pausedAt === null ? state : closeWait(state, action.at);
    case "delegated_started":
      return state.phase === "running" && state.delegatedAt === null
        ? { ...state, delegatedAt: action.at }
        : state;
    case "delegated_ended":
      // An end for a delegation we never saw is a no-op.
      return state.delegatedAt === null ? state : closeDelegated(state, action.at);
    case "tool_started":
      return state.phase === "running" && state.toolAt === null
        ? { ...state, toolAt: action.at }
        : state;
    case "tool_ended":
      // An end for a call we never saw opened (started before attach) is a
      // no-op: there is no interval to close.
      return state.toolAt === null ? state : closeTool(state, action.at);
    case "turn_ended":
      return endTurn(
        state,
        action.at,
        action.kind,
        action.usage,
        action.maxTokPerSec,
        action.note ?? null,
        action.turnId,
        action.provisional === true,
      );
    case "reset":
      // Keep the observed usage baseline: the provider's counters outlive the
      // locally observed turn, so deltas must stay continuous.
      return {
        ...initialMeterState(),
        ctxMax: state.ctxMax,
        textLens: state.textLens,
        textTails: state.textTails,
        usageEvents: state.usageEvents,
        turnUsageBase: state.usageEvents,
        usageSeen: state.usageSeen,
        prevUsageOut: state.prevUsageOut,
        prevUsageIn: state.prevUsageIn,
        prevUsageCached: state.prevUsageCached,
        prevUsageCacheWrite: state.prevUsageCacheWrite,
        thinkingExcluded: state.thinkingExcluded,
        thinkingVerdictKnown: state.thinkingVerdictKnown,
        thinkingExcludedModel: state.thinkingExcludedModel,
        inclusionStreak: state.inclusionStreak,
      };
    case "model_changed": {
      const model = action.model;
      // An unknown identity must never clear a learned verdict: the model
      // simply is not on record yet.
      if (model === null || model === state.thinkingExcludedModel) return state;
      // A verdict learned before identity was known belongs to it: adopt
      // rather than revoke, the first concrete model is what we observed.
      if (state.thinkingExcluded && state.thinkingExcludedModel === null) {
        return { ...state, thinkingExcludedModel: model, thinkingVerdictKnown: true };
      }
      // Another model: the exclusion verdict was its property, not this
      // model's. But a verdict this very model taught the plugin earlier is
      // still its property — forgetting it cost the first turn after every
      // reload its whole reasoning estimate (measured 473 reported output
      // tokens against 67 credited: 14% short, and `≈ live` reading 43% high
      // because the denominator kept the thinking characters). Steps of the
      // current turn stay; only the verdict changes.
      const remembered = action.rememberedExcluded ?? null;
      return {
        ...state,
        thinkingExcluded: remembered === true,
        // `null` means the host never recorded this model: the verdict is
        // unknown, and a turn that streams thinking under it is short by that
        // thinking — which the audit reports rather than printing quietly.
        thinkingVerdictKnown: remembered !== null,
        thinkingExcludedModel: model,
        inclusionStreak: 0,
      };
    }
    default:
      return state;
  }
}

// ---------------------------------------------------------------------------
// Derived numbers (pure selectors)
// ---------------------------------------------------------------------------

export interface TurnSummary {
  /** Real output tokens this turn, or null when nothing real was seen. */
  outTokens: number | null;
  /** Estimated output tokens: real where available, chars/cpt for the tail. */
  estTokens: number;
  /** True when any part of the numbers is character-estimated. */
  approx: boolean;
  decodeMs: number;
  /** Sum of wait windows between steps (tool runs + later prefills). */
  waitMs: number;
  prefillMs: number | null;
  /** Whole-turn wall time including tool waits; null before start. */
  totalMs: number | null;
  /** Wall milliseconds the model spent blocked on the user this turn. */
  userWaitMs: number;
  /** True while an open user-wait interval is running. */
  waiting: boolean;
  /** Wall milliseconds this turn's work ran inside subagents. */
  delegatedMs: number;
  /** True while at least one subagent is running right now. */
  delegated: boolean;
  /** Wall milliseconds spent inside tool calls (shell, edit, fetch, …). */
  toolMs: number;
  /** True while a tool call is in flight: the model generates nothing. */
  tooling: boolean;
  tokPerSecDecode: number | null;
  /** Tokens per second over turn time minus user waits and tool calls. */
  tokPerSecTurn: number | null;
  steps: number;
  /** Model calls the closed steps covered: distinct message ids per step,
   * summed. Above `steps` it means at least one usage payload closed a group of
   * calls, so those steps average several calls instead of measuring one. */
  calls: number;
  /** Prompt tokens consumed across the turn's calls. */
  inputTokens: number;
  /** Cached prompt tokens across the turn's calls. */
  cachedTokens: number;
  /** Prompt tokens written to the cache; 0 for providers that do not report it. */
  cacheWriteTokens: number;
  /** All prompt tokens across the turn's calls: input + writes + reads. */
  promptTokens: number;
  /** Cached share of `promptTokens` (0..1); null without prompt data. */
  cacheHitRate: number | null;
  /** Turn time and the token totals cover different stretches: the turn was
   * discovered mid-flight, so no rate over the whole turn is claimed (a partial
   * total is never shown), and `observedMs` says what was actually watched. */
  partial: boolean;
  /** Wall time watched by this plugin; null unless the turn is partial. */
  observedMs: number | null;
  /** Prompt tokens of the first step, for the prefill rate. */
  firstStepPromptTokens: number | null;
  /** Cached prompt tokens of the first step: with a warm cache the prompt
   * was restored, not prefilled, so the prefill rate is hidden then. */
  firstStepCachedTokens: number | null;
  /** Thinking tokens estimated from streamed reasoning characters (0 when
   * the provider reports thinking inside `output` or none was streamed). */
  thinkingTokens: number;
  /** Tokens from rejected usage bursts, counted in totals without a window. */
  unattributedTokens: number;
  /** Tokens refused as physically impossible (`too-fast`): another message's
   * usage landing late, or provider history in a payload nobody seeded. They
   * are in no total and no rate; the diagnostics show them as evidence. */
  implausibleTokens: number;
}

/**
 * How a provider reports prompt cache reads. The two common shapes cannot be
 * told apart from the numbers alone, hence the explicit override.
 *
 * - `inclusive` (OpenAI-style): the prompt counter already contains the cached
 *   tokens, so the prompt total is `inputTokens`.
 * - `separate` (Anthropic-style): `inputTokens` is only the uncached part and
 *   cache reads are reported on top, so the total is their sum.
 * - `auto`: infer from this call alone — cache reads larger than the prompt can
 *   only mean separate counters; otherwise assume the prompt includes them.
 *   Summarizing a turn, decide with `turnReportsSeparateCache` instead and pass
 *   an explicit mode, so one call cannot use a different shape from the rest.
 */
export type CacheCountingMode = "auto" | "inclusive" | "separate";

/**
 * Whether a turn's calls report cache reads outside the prompt counter.
 *
 * One call cannot tell the two shapes apart: a large uncached prompt and a
 * small cache read are the same pair of numbers whichever way the counters are
 * arranged. A whole turn can, because the shapes make different promises — an
 * inclusive provider can never report more cache reads than its prompt, so one
 * call that does proves disjoint counters for every call of the turn.
 *
 * Deciding per call instead lets a cache-cold call (a large prompt, a modest
 * cache read) fall back to the inclusive reading, and that call's cache reads
 * then stay out of the denominator while still counting in the numerator.
 * Measured on a real OpenCode turn: one such call moved 16k cache reads out of
 * the denominator and printed 86% where the prompt was 76% cache reads.
 */
export function turnReportsSeparateCache(
  steps: readonly { inputTokens: number; cachedTokens: number }[],
): boolean {
  return steps.some((step) => step.cachedTokens > 0 && step.cachedTokens > step.inputTokens);
}

/**
 * Prompt totals for one model call.
 *
 * The hit rate is the share of the prompt that was served without being
 * recomputed, so the denominator is the whole prompt:
 *
 *     hitRate = cacheRead / (newInput + cacheWrite + cacheRead)
 *
 * The `cacheWrite` term is Anthropic's `cache_creation_input_tokens`: those
 * tokens were part of the prompt even though they missed the cache, and
 * leaving them out inflates the rate whenever a TTL cache is being rebuilt.
 * Paseo's `AgentUsage` exposes only `inputTokens` and `cachedInputTokens`, so
 * the term is always 0 today and the formula collapses to
 * `cacheRead / (newInput + cacheRead)` — identical to the pre-cache-write
 * behaviour for every provider that does report 0.
 *
 * `hitRate` never exceeds 1: some providers fold cache writes into the same
 * counter they report as cache reads, and the clamp keeps that from printing
 * above 100%.
 */
export function cacheStats(
  inputTokens: number,
  cachedTokens: number,
  mode: CacheCountingMode = "auto",
  cacheWriteTokens = 0,
): { promptTokens: number; cachedTokens: number; hitRate: number | null } {
  const cached = Number.isFinite(cachedTokens) && cachedTokens > 0 ? cachedTokens : 0;
  const input = Number.isFinite(inputTokens) && inputTokens > 0 ? inputTokens : 0;
  const cacheWrite =
    Number.isFinite(cacheWriteTokens) && cacheWriteTokens > 0 ? cacheWriteTokens : 0;
  const separate = mode === "separate" || (mode === "auto" && cached > input);
  const promptTokens = separate ? input + cacheWrite + cached : input + cacheWrite;
  if (promptTokens <= 0) return { promptTokens: 0, cachedTokens: 0, hitRate: null };
  return {
    promptTokens,
    cachedTokens: cached,
    hitRate: Math.min(1, cached / promptTokens),
  };
}

/**
 * What one prompt-processing window can honestly claim as its rate.
 *
 * Everything but `ok` refuses a number rather than printing a divisible one:
 * the window is a gap between two events, so most of what it can measure is
 * queueing, cache loading or delivery latency, none of which is a model
 * computing a prompt. The structural refusals come first: when a window does
 * not belong to exactly one model call, its own tokens and its own duration
 * are not two descriptions of the same stretch, and dividing one by the other
 * produces a number about nothing.
 */
export type PrefillVerdict =
  /** Prompt tokens were computed inside the window: the rate is prompt processing. */
  | "ok"
  /** The cache served the whole prompt: only its load speed is observable here. */
  | "cache-only"
  /** The call reported no prompt tokens: the window stays a duration. */
  | "no-prompt-tokens"
  /** Shorter than a rate can resolve. */
  | "too-short"
  /** Too few new tokens for the window to be about the model rather than the queue. */
  | "too-small"
  /** Faster than prompt processing on this hardware: a misread prompt, not a speed. */
  | "over-cap"
  /** Several model calls shared this stretch: the payload that closed it
   * reported the text of more than one, so most of its prompt was read after
   * the window's first token, not before it. Only visible text counts towards
   * this, because Paseo keys a turn's reasoning blocks by turn rather than by
   * message; a call that streamed no visible answer is caught by the payload
   * count instead, which it pays for as soon as it reports a prompt. */
  | "several-calls"
  /** A payload of this turn closed no step, so a call ran whose text this
   * plugin never saw: neither side of this window names a call. */
  | "unmatched-payload"
  /** The turn contradicts the configured cache-counter shape. Whether the
   * prompt counter already contains the cache reads decides the numerator, so
   * with a contradicted shape there is no numerator to divide. */
  | "cache-shape";

export interface PrefillWindow {
  /** The stretch this window measured, in wall milliseconds. */
  windowMs: number;
  /** Prompt tokens the model had to compute: prompt minus cache reads. These
   * are the only tokens a prompt rate may be divided by. */
  computedTokens: number;
  /** Prompt tokens the cache served during the same stretch. */
  cachedTokens: number;
  /** `computedTokens` over `windowMs`; set only for an `ok` verdict. */
  tokPerSec: number | null;
  /** `cachedTokens` over `windowMs`, and only when the cache genuinely carried
   * the prompt (`cachedTokens >= computedTokens`). Cache throughput is a
   * property of memory and storage rather than of the model, so it is reported
   * beside a prompt rate and never as one. */
  cacheLoadTokPerSec: number | null;
  verdict: PrefillVerdict;
}

/**
 * One prompt-processing window: the stretch in which a model call was working
 * through its prompt.
 *
 * Paseo reports no provider-side prefill timing — `AgentUsage` is six counters
 * and its schema strips anything else — so the window is measured here and its
 * denominator is TTFT: queueing, network and call setup are inside it. Honest
 * for a local server, where those are milliseconds; a floor on a hosted one,
 * which is what the popover says under the rows.
 *
 * `unusable` carries a structural reason found outside this function. It wins
 * over everything else and drops the cache figure too: a window that is not
 * one call's has no pairing of tokens and time to report either way.
 */
export function prefillWindow(
  windowMs: number,
  promptTokens: number,
  cachedTokens: number,
  cap: number = DEFAULT_MAX_PREFILL_TOK_PER_SEC,
  unusable: PrefillVerdict | null = null,
): PrefillWindow {
  const cached = Number.isFinite(cachedTokens) && cachedTokens > 0 ? cachedTokens : 0;
  const prompt = Number.isFinite(promptTokens) && promptTokens > 0 ? promptTokens : 0;
  const computed = Math.max(0, prompt - cached);
  const resolvable = windowMs >= MIN_PREFILL_WINDOW_MS;
  // Cache load is only worth a row when the cache carried the prompt: a 2%
  // warm prefix inside a 40 s wait is a fact about that wait's queue, not about
  // memory bandwidth, and printing it would invent a second rate to argue with.
  const cacheLoadTokPerSec =
    resolvable && cached > 0 && cached >= computed ? cached / (windowMs / 1000) : null;
  const refused = (verdict: PrefillVerdict, load: number | null): PrefillWindow => ({
    windowMs,
    computedTokens: computed,
    cachedTokens: cached,
    tokPerSec: null,
    cacheLoadTokPerSec: load,
    verdict,
  });
  if (unusable !== null) return refused(unusable, null);
  if (prompt <= 0) return refused("no-prompt-tokens", null);
  if (!resolvable) return refused("too-short", null);
  if (computed <= 0) return refused("cache-only", cacheLoadTokPerSec);
  if (computed < MIN_PREFILL_TOKENS) return refused("too-small", null);
  const rate = computed / (windowMs / 1000);
  if (rate > cap) return refused("over-cap", null);
  return {
    windowMs,
    computedTokens: computed,
    cachedTokens: cached,
    tokPerSec: rate,
    cacheLoadTokPerSec,
    verdict: "ok",
  };
}

export interface PrefillReport {
  /** The turn's first model call: the only window whose whole denominator is
   * prompt processing, since nothing ran before it. Null while no closed call
   * has a prompt to read yet, or the turn was not observed from its start
   * (`summarizeTurn` withholds `prefillMs` for those). */
  first: PrefillWindow | null;
  /** One window per closed step after the first, in turn order. Their
   * denominator also holds queueing: the meter took the tool and wait
   * intervals out, the network it cannot see stayed in. */
  calls: PrefillWindow[];
  /** Prompt tokens per second pooled over the call windows that claimed a
   * rate. Pooled rather than averaged, so a short call cannot outweigh a long
   * one the way a mean of rates would. */
  pooledTokPerSec: number | null;
  /** How many call windows fed `pooledTokPerSec`. */
  samples: number;
  /**
   * True when the numerator rests on an assumption rather than on evidence:
   * `cacheCounting: auto`, no step of the turn proved disjoint counters, and at
   * least one window had cache reads. With folded counters the prompt counter
   * already contains those reads and the numerator is `prompt − cache`; with
   * disjoint ones it never contained them and the numerator is the whole
   * `prompt`. A turn proves disjoint counters and never proves folded ones, so
   * where cache reads exist this turn cannot tell which of the two it divided.
   * The rate printed under this flag is the best number available and is marked
   * with the `≈` the plugin uses for everything it estimates.
   */
  shapeAssumed: boolean;
}

/**
 * The turn's prompt-processing windows, from the closed steps and the turn's
 * own TTFT.
 *
 * Reads only: nothing here can change a rate, and no stored state is touched,
 * so the beta numbers cost nothing while the option is off. What the two
 * structural checks look for is what a clock cannot see on its own: how many
 * calls the closing payload reported, and whether every call of the turn closed
 * a step of its own.
 */
export function prefillReport(
  steps: readonly StepRecord[],
  firstWindowMs: number | null,
  cacheCounting: CacheCountingMode = "auto",
  cap: number = DEFAULT_MAX_PREFILL_TOK_PER_SEC,
): PrefillReport {
  // The same decision the cache hit rate makes, and for the same reason: a
  // prompt counter that already contains the cache reads must not have those
  // reads counted as computation the model did.
  const provedSeparate = turnReportsSeparateCache(steps);
  const mode: CacheCountingMode =
    cacheCounting === "separate" || (cacheCounting === "auto" && provedSeparate)
      ? "separate"
      : "inclusive";
  // A turn proves disjoint counters but can never prove folded ones, so only
  // one direction can be contradicted — and that direction decides the
  // numerator, which is the whole number the rows are about.
  const shapeProved = cacheCounting === "inclusive" && provedSeparate;
  const windows = steps.map((step, index) => {
    const stats = cacheStats(step.inputTokens, step.cachedTokens, mode, step.cacheWriteTokens);
    const unusable: PrefillVerdict | null = shapeProved
      ? "cache-shape"
      : step.messages > 1
        ? "several-calls"
        : step.payloads !== index + 1
          ? "unmatched-payload"
          : null;
    // The first call's window is the turn's TTFT; every later call waits
    // between the previous call's usage and its own first text, which is the
    // window the meter already parked tools and waits out of.
    return prefillWindow(
      index === 0 ? (firstWindowMs ?? 0) : step.waitMs,
      stats.promptTokens,
      stats.cachedTokens,
      cap,
      unusable,
    );
  });
  const calls = windows.slice(1);
  let computed = 0;
  let ms = 0;
  let samples = 0;
  for (const window of calls) {
    if (window.tokPerSec === null) continue;
    computed += window.computedTokens;
    ms += window.windowMs;
    samples += 1;
  }
  return {
    first: windows.length > 0 && firstWindowMs !== null ? windows[0] : null,
    calls,
    pooledTokPerSec: samples > 0 && computed > 0 && ms > 0 ? computed / (ms / 1000) : null,
    samples,
    shapeAssumed:
      cacheCounting === "auto" &&
      !provedSeparate &&
      windows.some((window) => window.cachedTokens > 0),
  };
}

export function summarizeTurn(
  state: MeterState,
  charsPerToken: number,
  now: number,
  cacheCounting: CacheCountingMode = "auto",
): TurnSummary {
  const realOut = state.steps.reduce((sum, s) => sum + s.outTokens, 0);
  const inputTokens = state.steps.reduce((sum, s) => sum + s.inputTokens, 0);
  const cachedTokens = state.steps.reduce((sum, s) => sum + s.cachedTokens, 0);
  const cacheWriteTokens = state.steps.reduce((sum, s) => sum + s.cacheWriteTokens, 0);
  const waitMs = state.steps.reduce((sum, s) => sum + s.waitMs, 0);
  const calls = state.steps.reduce((sum, s) => sum + s.messages, 0);
  const hasReal = state.sawUsage && realOut > 0;
  // Without any usage step there is no anchored window; the span of streamed
  // text stands in for it so estimate-only providers still get a decode rate.
  // While a step is open, its streamed characters already sit in `estTokens`
  // (as the tail estimate), so the running window from its first text counts
  // in the decode denominator too: freezing it at the closed steps would
  // divide a growing token count by stale windows and print a burst rate.
  // The open window stops at the last streamed character plus one text gap:
  // a step that generates nothing is not decoding, whatever the clock says.
  // Without that cap an untracked stretch (a permission request whose event
  // was lost, a tool the host never reported) drains the average toward zero —
  // measured: 0.28 tok/s after a few minutes away from a prompt.
  const openEnd =
    state.lastTextAt !== null ? Math.min(now, state.lastTextAt + MAX_TEXT_GAP_MS) : now;
  const openWindowMs =
    state.phase === "running" && state.stepFirstTextAt !== null && state.liveChars > 0
      ? Math.max(
          0,
          openEnd -
            state.stepFirstTextAt -
            waitOverlap(state, state.stepFirstTextAt, openEnd),
        )
      : 0;
  const decodeMs =
    state.steps.length > 0
      ? state.steps.reduce((sum, s) => sum + s.decodeMs, 0) + openWindowMs
      : state.firstTextAt !== null && state.lastTextAt !== null
        ? Math.max(0, state.lastTextAt - state.firstTextAt)
        : 0;
  // Thinking estimate for providers detected as excluding reasoning from
  // `output`: reasoning characters converted with the reasoning-specific
  // chars/token ratio (visible-text calibration is biased by tool args).
  // Early thinking (reasoning led the step window) both adds tokens and was
  // paid for by window time; late bulks add tokens only, so they may count
  // in turn totals but never in the decode-window rate.
  const stepThinkingChars = state.steps.reduce((sum, s) => sum + s.thinkingChars, 0);
  const earlyThinking = state.thinkingExcluded
    ? state.steps.reduce((sum, s) => sum + (s.thinkingChars - s.thinkingLateChars), 0) /
      REASONING_CHARS_PER_TOKEN
    : 0;
  const lateThinking = state.thinkingExcluded
    ? state.steps.reduce((sum, s) => sum + s.thinkingLateChars, 0) / REASONING_CHARS_PER_TOKEN
    : 0;
  // Live reasoning characters enter the tail estimate only while reasoning
  // leads the open step (its arrival was paced with generation). A trailing
  // bulk of a finished reasoning block would fake a token burst.
  const liveReasoningEarly =
    state.stepFirstReasoningAt !== null &&
    (state.stepFirstVisibleAt === null || state.stepFirstReasoningAt <= state.stepFirstVisibleAt);
  const thinkingTokens = state.thinkingExcluded && hasReal
    ? (stepThinkingChars + (liveReasoningEarly ? state.liveReasoningChars : 0)) /
      REASONING_CHARS_PER_TOKEN
    : 0;
  const tailEst =
    (state.liveChars - state.liveReasoningChars) / charsPerToken +
    (liveReasoningEarly ? state.liveReasoningChars / REASONING_CHARS_PER_TOKEN : 0);
  const wholeEst =
    (state.totalChars - state.totalReasoningChars) / charsPerToken +
    (state.totalReasoningChars - (liveReasoningEarly ? 0 : state.liveReasoningChars)) /
      REASONING_CHARS_PER_TOKEN;
  let outTokens: number | null = null;
  let estTokens: number;
  let approx: boolean;
  if (hasReal) {
    outTokens = realOut;
    estTokens = realOut + earlyThinking + lateThinking + tailEst + state.unattributedTokens;
    approx = state.liveChars > 0 || earlyThinking + lateThinking > 0 || state.unattributedTokens > 0;
  } else {
    estTokens = wholeEst;
    approx = true;
  }
  // A turn discovered mid-flight has no observed prefill: the first text we
  // saw arrived long after the real one, so the gap measures the attach, not
  // the model.
  const prefillMs =
    state.seededFrom === null && state.firstTextAt !== null && state.startedAt !== null
      ? Math.max(0, state.firstTextAt - state.startedAt)
      : null;
  const end = state.endedAt ?? (state.phase === "running" ? now : null);
  const totalMs = state.startedAt !== null && end !== null ? Math.max(0, end - state.startedAt) : null;
  // What this plugin actually watched of a partly observed turn, for the row
  // that explains why its totals are smaller than the provider's.
  const observedMs =
    state.seededFrom !== null && end !== null ? Math.max(0, end - state.seededFrom) : null;
  let userWaitMs = 0;
  for (const wait of state.userWaits) userWaitMs += Math.max(0, wait.end - wait.start);
  if (state.pausedAt !== null && end !== null) userWaitMs += Math.max(0, end - state.pausedAt);
  let delegatedMs = 0;
  for (const wait of state.delegatedWaits) delegatedMs += Math.max(0, wait.end - wait.start);
  if (state.delegatedAt !== null && end !== null) delegatedMs += Math.max(0, end - state.delegatedAt);
  let toolMs = 0;
  for (const wait of state.toolWaits) toolMs += Math.max(0, wait.end - wait.start);
  if (state.toolAt !== null && end !== null) toolMs += Math.max(0, end - state.toolAt);
  // The turn's productive time: wall clock minus the stretches where the
  // agent produced nothing itself — blocked on the user, delegated to
  // subagents, or waiting for a tool to return. Overlapping stretches count
  // once.
  const asleep: UserWaitInterval[] = [
    ...state.userWaits,
    ...state.delegatedWaits,
    ...state.toolWaits,
  ];
  if (state.pausedAt !== null && end !== null) asleep.push({ start: state.pausedAt, end });
  if (state.delegatedAt !== null && end !== null) asleep.push({ start: state.delegatedAt, end });
  if (state.toolAt !== null && end !== null) asleep.push({ start: state.toolAt, end });
  const activeMs =
    totalMs !== null && state.startedAt !== null && end !== null
      ? Math.max(0, totalMs - unionOverlapMs(asleep, state.startedAt, end))
      : null;
  // Rejected bursts and late thinking bulks have no decode window of their
  // own, so they count in the whole-turn totals but never inflate the
  // decode-window rate.
  const decodeTokens = hasReal ? estTokens - state.unattributedTokens - lateThinking : estTokens;
  const tokPerSecDecode =
    decodeMs > 0 && decodeTokens > 0 ? decodeTokens / (decodeMs / 1000) : null;
  const tokPerSecTurn =
    state.seededFrom === null && activeMs !== null && activeMs > 0 && estTokens > 0
      ? estTokens / (activeMs / 1000)
      : null;
  // The counter shape is one property of the turn, not of a call: one cache-cold
  // call must not have its cache reads read back into the prompt it missed.
  const cacheMode: CacheCountingMode =
    cacheCounting === "separate" ||
    (cacheCounting === "auto" && turnReportsSeparateCache(state.steps))
      ? "separate"
      : "inclusive";
  let promptTokens = 0;
  let hitTokens = 0;
  for (const step of state.steps) {
    const stepCache = cacheStats(step.inputTokens, step.cachedTokens, cacheMode, step.cacheWriteTokens);
    promptTokens += stepCache.promptTokens;
    hitTokens += stepCache.cachedTokens;
  }
  const cacheHitRate = promptTokens > 0 ? Math.min(1, hitTokens / promptTokens) : null;
  return {
    outTokens,
    estTokens,
    approx,
    partial: state.seededFrom !== null,
    observedMs,
    decodeMs,
    waitMs,
    prefillMs,
    totalMs,
    userWaitMs,
    waiting: state.pausedAt !== null && state.phase === "running",
    delegatedMs,
    delegated: state.delegatedAt !== null && state.phase === "running",
    toolMs,
    tooling: state.toolAt !== null && state.phase === "running",
    tokPerSecDecode,
    tokPerSecTurn,
    steps: state.steps.length,
    calls,
    inputTokens,
    cachedTokens,
    cacheWriteTokens,
    promptTokens,
    cacheHitRate,
    firstStepPromptTokens: state.steps.length > 0 && state.steps[0].inputTokens > 0 ? state.steps[0].inputTokens : null,
    firstStepCachedTokens: state.steps.length > 0 && state.steps[0].cachedTokens > 0 ? state.steps[0].cachedTokens : null,
    thinkingTokens,
    unattributedTokens: state.unattributedTokens,
    implausibleTokens: state.implausibleTokens,
  };
}

/** Blend a new chars/token measurement: EMA 0.7/0.3, clamped to CAL..CAL.
 * Small or nonsensical samples (mostly tool arguments, no visible text) are
 * rejected instead of poisoning the model's calibration. */
export function calibrate(
  prev: number | undefined,
  chars: number,
  tokens: number,
  minChars = CAL_MIN_CHARS,
): number | null {
  if (!(tokens > 0) || !(chars >= minChars)) return null;
  const observed = chars / tokens;
  // Below 1.5 char/token the sample is dominated by tool-call arguments
  // (counted in `output` but never streamed as text), not this model's text
  // ratio; above 12 it is usage bookkeeping noise (misattributed deltas).
  // Either end poisons the EMA toward the clamps (a single 20+ sample used to
  // pin the blend at CAL_MAX).
  if (!Number.isFinite(observed) || observed < 1.5 || observed > 12) return null;
  const base = typeof prev === "number" && Number.isFinite(prev) ? prev : DEFAULT_CHARS_PER_TOKEN;
  const next = 0.7 * base + 0.3 * observed;
  return Math.min(CAL_MAX, Math.max(CAL_MIN, next));
}
