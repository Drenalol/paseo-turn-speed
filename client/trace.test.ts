import assert from "node:assert/strict";
import test from "node:test";
import { type UsageEvent } from "./meter";
import { createAgentSpeedStore, type AgentSpeedStore } from "./store";
import {
  auditTurn,
  encodeTrace,
  exportTrace,
  formatTrace,
  formatUsageEvent,
  MAX_TRACE,
  pushTrace,
} from "./trace";

/**
 * The audit is the plugin's only instrument for doubting its own numbers, so
 * every red flag here has to fire on exactly the situation it names: a turn
 * that is merely odd must stay silent, and a turn that fabricates tokens must
 * say which payload did it.
 */

function makeStore(): { store: AgentSpeedStore; at: (ms: number) => void } {
  let clock = 10_000;
  const store = createAgentSpeedStore({
    agentId: "agent-1",
    charsPerToken: () => 4,
    learnedCharsPerToken: () => undefined,
    onCalibration: () => undefined,
    onThinkingExcluded: () => undefined,
    cacheCounting: () => "auto",
    now: () => clock,
  });
  return {
    store,
    at(ms: number) {
      clock = ms;
    },
  };
}

/** Attach-time seed: the provider's counters as they already stand, before any
 * turn is being followed. Accounted as counters only, so it never opens a step. */
function seed(store: AgentSpeedStore, at: number, usage: { output: number; input: number; cached: number }) {
  store.dispatch({ t: "usage", at, usage });
}

function auditOf(store: AgentSpeedStore, at: number, live: number | null = null) {
  return auditTurn(store.state, store.summary(at), store.usageTrace(), live);
}

test("the trace keeps the payload as the meter accounted for it", () => {
  const { store, at } = makeStore();
  at(9_500);
  // What an attach can honestly do before any turn work is observed: read the
  // counters. It is a payload like any other, and the trace shows it as one.
  store.dispatch({ t: "usage", at: 9_500, usage: { output: 0, input: 0, cached: 0 } });
  at(10_000);
  store.dispatch({ t: "turn_started", at: 10_000, turnId: "t1" });
  at(10_500);
  store.dispatch({ t: "text", at: 10_500, key: "m1", text: "x".repeat(200) });
  at(11_000);
  store.dispatch({ t: "usage", at: 11_000, usage: { output: 60, input: 900, cached: 4_000 } });
  at(12_000);
  store.dispatch({ t: "usage", at: 12_000, usage: { output: 160, input: 1_000, cached: 5_000 } });

  const trace = store.usageTrace();
  assert.equal(trace.length, 3);
  assert.deepEqual(
    trace.map((event) => [event.seq, event.dOut, event.baseOut, event.outcome]),
    [
      [1, 0, 0, "seeded"],
      [2, 60, 0, "step"],
      [3, 100, 60, "step"],
    ],
  );
  assert.equal(trace[2].dCached, 1_000);
  assert.equal(trace[2].windowMs, 1_000, "the second step ran from the first payload to the second");
  assert.equal(trace[2].chars, 0, "the characters of a closed step are charged once");
});

test("a payload that arrived without a baseline is named in the audit", () => {
  const { store, at } = makeStore();
  at(10_000);
  store.dispatch({ t: "turn_started", at: 10_000, turnId: "t1" });
  at(10_500);
  store.dispatch({ t: "text", at: 10_500, key: "m1", text: "x".repeat(400) });
  // The provider's session counters arriving as a difference against nothing:
  // this is what the first payload after an unseeded attach looks like.
  at(11_000);
  store.dispatch({
    t: "usage",
    at: 11_000,
    usage: { output: 900, input: 5_000, cached: 700_000, ctxMax: 262_144, ctxUsed: 60_000 },
  });

  const audit = auditOf(store, 11_000);
  assert.equal(store.state.lastUsageEvent?.outcome, "seeded");
  assert.equal(store.state.seededFrom, 11_000, "the turn's accounting starts at this payload");
  assert.ok(
    audit.notes.some(
      (note) => note.includes("No baseline") && note.includes("credited none of them"),
    ),
    audit.notes.join("; "),
  );
});

test("a step whose prompt exceeds the context is not believed", () => {
  const { store, at } = makeStore();
  at(9_000);
  seed(store, 9_000, { output: 4_000, input: 20_000, cached: 300_000 });
  at(10_000);
  store.dispatch({ t: "turn_started", at: 10_000, turnId: "t1" });
  at(10_500);
  store.dispatch({ t: "text", at: 10_500, key: "m1", text: "x".repeat(400) });
  at(11_000);
  store.dispatch({
    t: "usage",
    at: 11_000,
    usage: { output: 4_100, input: 20_200, cached: 900_000, ctxMax: 262_144, ctxUsed: 60_000 },
  });

  const audit = auditOf(store, 11_000);
  assert.equal(audit.impossiblePrompt, 0, "the excess was refused before it became a step's prompt");
  assert.equal(audit.impossiblePromptEvents, 0);
  assert.equal(audit.clampedPromptEvents, 1);
  assert.equal(audit.maxStepPrompt, 60_000, "one context window, not 600.2k");
  assert.ok(
    audit.notes.some((note) => note.includes("context") && note.includes("refused")),
    audit.notes.join("; "),
  );
});

test("one payload closing two message ids is reported as a group", () => {
  const { store, at } = makeStore();
  at(9_500);
  store.dispatch({ t: "usage", at: 9_500, usage: { output: 0, input: 0, cached: 0 } });
  at(10_000);
  store.dispatch({ t: "turn_started", at: 10_000, turnId: "t1" });
  at(10_500);
  store.dispatch({ t: "text", at: 10_500, key: "m1", text: "x".repeat(200) });
  at(11_000);
  store.dispatch({ t: "text", at: 11_000, key: "m2", text: "y".repeat(200) });
  at(12_000);
  store.dispatch({ t: "usage", at: 12_000, usage: { output: 100, input: 10, cached: 10 } });

  const audit = auditOf(store, 12_000);
  assert.equal(audit.calls, 2);
  assert.equal(audit.aggregatedSteps, 1);
  assert.ok(
    audit.notes.some((note) => note.includes("model calls")),
    audit.notes.join("; "),
  );
});

test("a restarted provider counter is called out", () => {
  const { store, at } = makeStore();
  at(9_000);
  seed(store, 9_000, { output: 4_000, input: 20_000, cached: 300_000 });
  at(10_000);
  store.dispatch({ t: "turn_started", at: 10_000, turnId: "t1" });
  at(10_500);
  store.dispatch({ t: "text", at: 10_500, key: "m1", text: "x".repeat(400) });
  at(11_000);
  store.dispatch({ t: "usage", at: 11_000, usage: { output: 4_100, input: 20_100, cached: 300_500 } });
  // The counter goes down: a new assistant message, or the session's counters
  // arriving in a different shape than before.
  at(12_000);
  store.dispatch({ t: "text", at: 12_000, key: "m2", text: "y".repeat(400) });
  at(12_500);
  store.dispatch({ t: "usage", at: 12_500, usage: { output: 30, input: 400, cached: 60_000 } });

  const trace = store.usageTrace();
  assert.equal(trace.length, 3, "seed, one honest step, one restarted counter");
  assert.equal(trace[2].restarted, true);
  assert.equal(trace[2].dOut, 30, "the whole restarted value became this step's tokens");
  const audit = auditOf(store, 12_500);
  assert.equal(audit.restartedEvents, 1);
  assert.ok(
    audit.notes.some((note) => note.includes("restarted")),
    audit.notes.join("; "),
  );
});

test("live and decode disagreeing is said out loud", () => {
  const { store, at } = makeStore();
  at(9_000);
  seed(store, 9_000, { output: 1_000, input: 2_000, cached: 10_000 });
  at(10_000);
  store.dispatch({ t: "turn_started", at: 10_000, turnId: "t1" });
  at(10_500);
  store.dispatch({ t: "text", at: 10_500, key: "m1", text: "x".repeat(400) });
  at(11_000);
  store.dispatch({ t: "usage", at: 11_000, usage: { output: 1_100, input: 2_100, cached: 11_000 } });

  const summary = store.summary(11_000);
  assert.ok(summary.tokPerSecDecode !== null && summary.tokPerSecDecode > 0);
  const audit = auditOf(store, 11_000, summary.tokPerSecDecode! / 5);
  assert.ok(
    audit.notes.some((note) => note.includes("5.0x the live number")),
    audit.notes.join("; "),
  );
});

test("a turn that agrees with itself raises nothing", () => {
  const { store, at } = makeStore();
  at(9_000);
  seed(store, 9_000, { output: 1_000, input: 2_000, cached: 10_000 });
  at(9_500);
  // Baseline read before the turn: what an attach does, so the payload below
  // is a difference the meter is allowed to believe.
  store.dispatch({
    t: "usage",
    at: 9_500,
    usage: { output: 1_000, input: 2_000, cached: 10_000, ctxMax: 262_144, ctxUsed: 11_000 },
  });
  at(10_000);
  store.dispatch({ t: "turn_started", at: 10_000, turnId: "t1" });
  at(10_500);
  store.dispatch({ t: "text", at: 10_500, key: "m1", text: "x".repeat(400) });
  at(11_000);
  store.dispatch({
    t: "usage",
    at: 11_000,
    usage: { output: 1_100, input: 2_100, cached: 11_000, ctxMax: 262_144, ctxUsed: 12_000 },
  });

  const summary = store.summary(11_000);
  const audit = auditOf(store, 11_000, summary.tokPerSecDecode);
  assert.deepEqual(audit.notes, [], audit.notes.join("; "));
  assert.equal(audit.calls, 1);
});

test("payloads of an earlier turn are not audited as this turn's", () => {
  const { store, at } = makeStore();
  at(1_000);
  store.dispatch({ t: "turn_started", at: 1_000, turnId: "t0" });
  at(1_500);
  store.dispatch({ t: "text", at: 1_500, key: "m0", text: "x".repeat(400) });
  at(2_000);
  store.dispatch({ t: "usage", at: 2_000, usage: { output: 900, input: 5_000, cached: 700_000 } });
  at(3_000);
  store.dispatch({ t: "turn_ended", at: 3_000, kind: "completed", turnId: "t0" });
  at(4_000);
  store.dispatch({ t: "turn_started", at: 4_000, turnId: "t1" });
  at(4_500);
  store.dispatch({ t: "text", at: 4_500, key: "m1", text: "y".repeat(400) });
  at(5_000);
  store.dispatch({ t: "usage", at: 5_000, usage: { output: 950, input: 5_100, cached: 700_500 } });

  const audit = auditOf(store, 5_000);
  assert.equal(audit.events, 1, "only this turn's payload counts");
  assert.equal(
    audit.notes.filter((note) => note.includes("No baseline")).length,
    0,
    "the previous turn's unseeded payload stays in the trace only",
  );
});

test("a payload line names the difference, the window and the flags", () => {
  const event: UsageEvent = {
    seq: 7,
    at: 1_000,
    phase: "running",
    out: 1_555,
    in: 61_000,
    cached: 651_392,
    cacheWrite: 0,
    ctxUsed: 61_000,
    ctxMax: 262_144,
    baseOut: 1_446,
    baseIn: 59_000,
    baseCached: 590_976,
    baseCacheWrite: 0,
    dOut: 109,
    dIn: 2_000,
    dCached: 60_416,
    dCacheWrite: 0,
    restarted: false,
    outcome: "step",
    rejectReason: null,
    promptClamped: false,
    windowMs: 12_000,
    messages: 2,
    chars: 4_000,
    reasoningChars: 3_600,
    thinking: true,
  };
  assert.equal(
    formatUsageEvent(event, { clock: (at) => `${at / 1000}s` }),
    "#7 1s · out +109/1.6k · in +2.0k · cch +60.4k · w 12.0s · 4.0kch · [2 calls thinking]",
  );
  assert.equal(formatTrace([], 5), "");
});

test("the trace keeps a bounded history and never repeats a payload", () => {
  let trace: UsageEvent[] = [];
  const make = (seq: number): UsageEvent => ({
    seq,
    at: seq,
    phase: "running",
    out: seq,
    in: 0,
    cached: 0,
    cacheWrite: 0,
    ctxUsed: null,
    ctxMax: null,
    baseOut: 0,
    baseIn: 0,
    baseCached: 0,
    baseCacheWrite: 0,
    dOut: 0,
    dIn: 0,
    dCached: 0,
    dCacheWrite: 0,
    restarted: false,
    outcome: "absorbed",
    rejectReason: null,
    promptClamped: false,
    windowMs: 0,
    messages: 0,
    chars: 0,
    reasoningChars: 0,
    thinking: false,
  });
  for (let seq = 1; seq <= MAX_TRACE + 10; seq += 1) trace = pushTrace(trace, make(seq));
  assert.equal(trace.length, MAX_TRACE);
  assert.equal(trace[trace.length - 1].seq, MAX_TRACE + 10);
  // The same payload re-delivered (an agent snapshot arriving twice) replaces
  // instead of stacking.
  trace = pushTrace(trace, make(MAX_TRACE + 10));
  assert.equal(trace.length, MAX_TRACE);
});

test("the export carries everything the verification script compares", () => {
  const { store, at } = makeStore();
  at(9_000);
  seed(store, 9_000, { output: 1_000, input: 2_000, cached: 10_000 });
  at(10_000);
  store.dispatch({ t: "turn_started", at: 10_000, turnId: "t1" });
  at(10_500);
  store.dispatch({ t: "text", at: 10_500, key: "m1", text: "x".repeat(400) });
  at(11_000);
  store.dispatch({ t: "usage", at: 11_000, usage: { output: 1_100, input: 2_100, cached: 11_000 } });

  const summary = store.summary(11_000);
  const exported = exportTrace({
    agentId: "agent-1",
    provider: "local",
    model: "local/1337",
    charsPerToken: 4,
    state: store.state,
    summary,
    liveTokPerSec: null,
    trace: store.usageTrace(),
    auditNotes: ["one flag"],
    exportedAt: 11_000,
  });
  assert.equal(exported.version, 1);
  assert.equal(exported.model, "local/1337");
  assert.equal(exported.turn.id, "t1");
  assert.equal(exported.summary.estTokens, summary.estTokens);
  assert.equal(exported.summary.calls, 1);
  assert.equal(exported.steps.length, 1);
  assert.equal(exported.steps[0].messages, 1);
  // A window is only one model call's when its step says it closed the next
  // payload of the turn, so the export has to carry that count.
  assert.equal(exported.steps[0].payloads, 1);
  assert.equal(exported.usageEvents.length, 2);
  assert.equal(exported.audit.length, 1);
  assert.equal(JSON.parse(encodeTrace(exported)).turn.phase, "running");
});

test("reasoning the totals never received is reported while no verdict is on record", () => {
  const { store, at } = makeStore();
  at(9_500);
  store.dispatch({ t: "usage", at: 9_500, usage: { output: 0, input: 0, cached: 0 } });
  at(10_000);
  store.dispatch({ t: "turn_started", at: 10_000, turnId: "t1" });
  at(10_500);
  // Reasoning characters a step of 400 reported output tokens could pay for:
  // no evidence either way, so the meter credits no thinking and knows nothing.
  store.dispatch({ t: "text", at: 10_500, key: "r1", text: "t".repeat(1200), kind: "reasoning" });
  at(14_500);
  store.dispatch({ t: "usage", at: 14_500, usage: { output: 400 } });

  const audit = auditOf(store, 14_500);
  assert.equal(audit.thinkingTokens, 0, "none of it became tokens");
  assert.ok(
    audit.notes.some((note) => note.includes("no model on record")),
    audit.notes.join("; "),
  );
});
