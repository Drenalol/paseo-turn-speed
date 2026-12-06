import assert from "node:assert/strict";
import test from "node:test";
import {
  createAgentSpeedStore,
  type AgentSpeedStore,
  type AgentSpeedStoreDeps,
} from "./store";

/**
 * The live number is a difference of two cumulative token readings, so it is
 * only a speed when both readings sit in one unparked stretch. These tests pin
 * that: the samples are pushed by the store itself, and the parked stretches
 * come from the reducer's intervals, exactly as the pill reads them.
 */

function makeStore(
  overrides: Partial<AgentSpeedStoreDeps> = {},
): { store: AgentSpeedStore; at: (ms: number) => void } {
  let clock = 10_000;
  const store = createAgentSpeedStore({
    agentId: "agent-1",
    charsPerToken: () => 4,
    learnedCharsPerToken: () => undefined,
    onCalibration: () => undefined,
    onThinkingExcluded: () => undefined,
    cacheCounting: () => "auto",
    now: () => clock,
    ...overrides,
  });
  return {
    store,
    at(ms: number) {
      clock = ms;
    },
  };
}

const text = (chars: number) => ({
  t: "text" as const,
  key: "m",
  text: "x".repeat(chars),
});

test("an unparked window measures the streamed growth", () => {
  const { store, at } = makeStore();
  at(10_000);
  store.dispatch({ t: "turn_started", at: 10_000, turnId: "t1" });
  at(10_300);
  store.dispatch({ ...text(120), at: 10_300 });
  at(10_600);
  store.dispatch({ ...text(240), at: 10_600 });
  // 120 characters over 300 ms at 4 char/token is exactly 100 tok/s.
  assert.equal(Math.round(store.liveTokPerSec(2, 400) ?? 0), 100);
});

test("nothing is live while the agent waits for the user", () => {
  const { store, at } = makeStore();
  at(10_000);
  store.dispatch({ t: "turn_started", at: 10_000, turnId: "t1" });
  at(10_300);
  store.dispatch({ ...text(120), at: 10_300 });
  at(10_600);
  store.dispatch({ ...text(240), at: 10_600 });
  assert.notEqual(store.liveTokPerSec(2, 400), null);
  at(10_700);
  store.dispatch({ t: "user_wait_started", at: 10_700 });
  assert.equal(store.liveTokPerSec(2, 400), null);
});

test("a step landing when a tool returns is not a burst", () => {
  const { store, at } = makeStore();
  at(10_000);
  store.dispatch({ t: "turn_started", at: 10_000, turnId: "t1" });
  at(11_000);
  store.dispatch({ t: "usage", at: 11_000, usage: { output: 100, input: 10 } });
  at(12_000);
  store.dispatch({ t: "tool_started", at: 12_000 });
  at(12_050);
  store.dispatch({ t: "tool_ended", at: 12_050 });
  // The provider reports the step's usage when the call it asked for returns:
  // 300 tokens appear in one instant, 10 ms after the parked stretch closed.
  at(12_060);
  store.dispatch({ t: "usage", at: 12_060, usage: { output: 400, input: 20 } });
  assert.equal(store.liveTokPerSec(2, 400), null);

  // Afterwards the window only ever holds what streamed after the call: 120
  // characters per 300 ms. Measured before the floor existed, this moment read
  // 211 tok/s, and the instant of the jump read 283.
  at(12_400);
  store.dispatch({ ...text(120), at: 12_400 });
  at(12_700);
  store.dispatch({ ...text(240), at: 12_700 });
  assert.equal(Math.round(store.liveTokPerSec(2, 400) ?? 0), 94);
});

test("a window never widens across a parked stretch", () => {
  const { store, at } = makeStore();
  at(10_000);
  store.dispatch({ t: "turn_started", at: 10_000, turnId: "t1" });
  at(10_300);
  store.dispatch({ ...text(120), at: 10_300 });
  at(10_600);
  store.dispatch({ ...text(240), at: 10_600 });
  at(10_700);
  store.dispatch({ t: "tool_started", at: 10_700 });
  at(10_750);
  store.dispatch({ t: "tool_ended", at: 10_750 });
  // One sample after the call, no new tokens: widening the window to the
  // history before the call is what used to print a crawl (17 tok/s here).
  at(12_000);
  store.dispatch({ t: "usage", at: 12_000, usage: { output: 0, input: 5 } });
  assert.equal(store.liveTokPerSec(5, 400), null);

  at(12_150);
  store.dispatch({ ...text(360), at: 12_150 });
  at(12_400);
  store.dispatch({ ...text(480), at: 12_400 });
  assert.equal(Math.round(store.liveTokPerSec(5, 400) ?? 0), 150);
});

test("delegation parks the live window like any other wait", () => {
  const { store, at } = makeStore();
  at(10_000);
  store.dispatch({ t: "turn_started", at: 10_000, turnId: "t1" });
  at(10_300);
  store.dispatch({ ...text(120), at: 10_300 });
  at(10_600);
  store.dispatch({ ...text(240), at: 10_600 });
  at(10_700);
  store.dispatch({ t: "delegated_started", at: 10_700 });
  assert.equal(store.liveTokPerSec(2, 400), null);
  at(11_200);
  store.dispatch({ t: "delegated_ended", at: 11_200 });
  assert.equal(store.liveTokPerSec(5, 400), null);
  at(11_400);
  store.dispatch({ ...text(360), at: 11_400 });
  at(11_700);
  store.dispatch({ ...text(480), at: 11_700 });
  assert.equal(Math.round(store.liveTokPerSec(5, 400) ?? 0), 100);
});

test("a turn that is not running has no live rate", () => {
  const { store, at } = makeStore();
  at(10_000);
  store.dispatch({ t: "turn_started", at: 10_000, turnId: "t1" });
  at(10_300);
  store.dispatch({ ...text(120), at: 10_300 });
  at(10_600);
  store.dispatch({ ...text(240), at: 10_600 });
  at(10_700);
  store.dispatch({ t: "turn_ended", at: 10_700, kind: "completed", turnId: "t1" });
  assert.equal(store.liveTokPerSec(2, 400), null);
});

/**
 * The trace has to be reachable without a thumb on the screen: the audit is
 * worth nothing if reading it needs the mobile app. Diagnostics therefore also
 * dumps the turn to the log in the exact shape
 * `scripts/verify-against-db.mjs --trace` parses.
 */
function logged(store: AgentSpeedStore, run: () => void): string[] {
  const lines: string[] = [];
  const log = console.log;
  console.log = (...args: unknown[]) => {
    lines.push(args.map(String).join(" "));
  };
  try {
    run();
  } finally {
    console.log = log;
  }
  return lines.filter((line) => line.startsWith("turn-speed:"));
}

function makeDiagnosingStore(): {
  store: AgentSpeedStore;
  at: (ms: number) => void;
} {
  let clock = 10_000;
  const store = createAgentSpeedStore({
    agentId: "agent-1",
    charsPerToken: () => 4,
    learnedCharsPerToken: () => undefined,
    onCalibration: () => undefined,
    onThinkingExcluded: () => undefined,
    cacheCounting: () => "auto",
    diagnostics: () => true,
    now: () => clock,
  });
  return {
    store,
    at(ms: number) {
      clock = ms;
    },
  };
}

test("diagnostics dumps the turn once, in the shape the script parses", () => {
  const { store, at } = makeDiagnosingStore();
  const lines = logged(store, () => {
    at(9_500);
    store.dispatch({ t: "usage", at: 9_500, usage: { output: 0, input: 0, cached: 0 } });
    at(10_000);
    store.dispatch({ t: "turn_started", at: 10_000, turnId: "t1" });
    at(10_500);
    store.dispatch({ t: "text", at: 10_500, key: "m1", text: "x".repeat(400) });
    at(11_000);
    store.dispatch({ t: "usage", at: 11_000, usage: { output: 100, input: 200, cached: 300 } });
    at(11_500);
    store.dispatch({ t: "turn_ended", at: 11_500, kind: "completed", turnId: "t1" });
  });
  const dumps = lines.filter((line) => line.startsWith("turn-speed: trace "));
  assert.equal(dumps.length, 1, "one dump per turn, at its end");
  const exported = JSON.parse(dumps[0].slice("turn-speed: trace ".length));
  assert.equal(exported.version, 1);
  assert.equal(exported.turn.id, "t1");
  assert.equal(exported.summary.calls, 1);
  assert.equal(exported.usageEvents.length, 2, "the baseline read and the payload that closed the step");
  assert.equal(exported.usageEvents[0].outcome, "seeded");
  assert.equal(exported.usageEvents[1].outcome, "step");
  assert.ok(exported.summary.tokPerSecDecode > 0);
});

test("the dump names the payload that accounted provider history", () => {
  const { store, at } = makeDiagnosingStore();
  const lines = logged(store, () => {
    at(10_000);
    store.dispatch({ t: "turn_started", at: 10_000, turnId: "t1" });
    at(10_500);
    store.dispatch({ t: "text", at: 10_500, key: "m1", text: "x".repeat(400) });
    // Session counters arriving with nothing subtracted from them.
    at(11_000);
    store.dispatch({
      t: "usage",
      at: 11_000,
      usage: { output: 51_000, input: 203_000, cached: 16_744_000, ctxMax: 262_144, ctxUsed: 60_000 },
    });
    at(11_500);
    store.dispatch({ t: "turn_ended", at: 11_500, kind: "completed", turnId: "t1" });
  });
  const audits = lines.filter((line) => line.startsWith("turn-speed: audit "));
  assert.ok(audits.length > 0);
  assert.ok(
    audits.some((line) => line.includes("No baseline")),
    audits.join(" | "),
  );
  assert.ok(
    audits.some((line) => line.includes("context")),
    audits.join(" | "),
  );
});

test("a turn without diagnostics stays out of the log", () => {
  const { store, at } = makeStore();
  const lines = logged(store, () => {
    at(9_500);
    store.dispatch({ t: "usage", at: 9_500, usage: { output: 0, input: 0, cached: 0 } });
    at(10_000);
    store.dispatch({ t: "turn_started", at: 10_000, turnId: "t1" });
    at(10_500);
    store.dispatch({ t: "text", at: 10_500, key: "m1", text: "x".repeat(400) });
    at(11_000);
    store.dispatch({ t: "usage", at: 11_000, usage: { output: 100, input: 200, cached: 300 } });
    at(11_500);
    store.dispatch({ t: "turn_ended", at: 11_500, kind: "completed", turnId: "t1" });
  });
  assert.deepEqual(
    lines.filter((line) => line.startsWith("turn-speed: trace ")),
    [],
  );
  // Steps are still worth one line each: the trace is opt-in, the log is not.
  assert.ok(lines.some((line) => line.startsWith("turn-speed: step ok")));
});

test("a learned thinking verdict goes to the host, a remembered one comes back", () => {
  const remembered = new Map<string, boolean>();
  const written: Array<[string, boolean]> = [];
  const { store, at } = makeStore({
    rememberedThinkingExcluded: () => null,
    onThinkingExcluded: (model, excluded) => {
      written.push([model, excluded]);
    },
  });
  at(9_500);
  store.setIdentity("opencode", "local/1337");
  store.dispatch({ t: "usage", at: 9_500, usage: { output: 0, input: 0, cached: 0 } });
  at(10_000);
  store.dispatch({ t: "turn_started", at: 10_000, turnId: "t1" });
  at(10_500);
  store.dispatch({ t: "text", at: 10_500, key: "r1", text: "t".repeat(2400), kind: "reasoning" });
  at(12_000);
  store.dispatch({ t: "usage", at: 12_000, usage: { output: 47 } });
  assert.deepEqual(written, [["local/1337", true]], "the evidence the meter just saw is handed over");

  // The next session starts knowing it and does not write the value back.
  remembered.set("local/1337", true);
  const again: Array<[string, boolean]> = [];
  const second = makeStore({
    rememberedThinkingExcluded: (model) => remembered.get(model) ?? null,
    onThinkingExcluded: (model, excluded) => {
      again.push([model, excluded]);
    },
  });
  second.store.setIdentity("opencode", "local/1337");
  assert.equal(second.store.state.thinkingExcluded, true, "no relearning turn is needed");
  assert.deepEqual(again, [], "remembering it back to the host would be a write for nothing");
});
