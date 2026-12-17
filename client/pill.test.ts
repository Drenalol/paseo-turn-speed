import assert from "node:assert/strict";
import test from "node:test";
import {
  bindPill,
  computePillView,
  fitPillLabel,
  PILL_REFRESH_MS,
  samePillView,
  type PillPreferences,
  type PillRegistration,
  type PillView,
} from "./pill";
import { PILL_LABEL_MAX_PX, pillLabelWidthPx } from "./format";
import { createAgentSpeedStore } from "./store";
import type { TeamView } from "./team";

function defaultPrefs(overrides: Partial<PillPreferences> = {}): PillPreferences {
  return {
    liveWindowSec: 2,
    numerator: "live",
    showIdlePills: false,
    tokenFormat: "compact",
    showCacheInPill: false,
    maxPlausibleTokPerSec: 400,
    ...overrides,
  };
}

function makeHarness(opts: {
  prefs?: PillPreferences;
  team?: () => TeamView | null;
} = {}) {
  let clock = 10_000;
  let prefs = opts.prefs ?? defaultPrefs();
  let teamCalls = 0;
  const registered: PillView[] = [];
  const updates: PillView[] = [];
  let removed = 0;

  const store = createAgentSpeedStore({
    agentId: "agent-1",
    charsPerToken: () => 4,
    learnedCharsPerToken: () => undefined,
    onCalibration: () => undefined,
    onThinkingExcluded: () => undefined,
    cacheCounting: () => "auto",
    now: () => clock,
  });

  const register = (initial: PillView): PillRegistration => {
    registered.push(initial);
    return {
      update(patch) {
        updates.push(patch);
      },
      remove() {
        removed += 1;
      },
    };
  };

  const getTeam = () => {
    teamCalls += 1;
    return opts.team ? opts.team() : null;
  };

  const bind = () => bindPill(register, store, () => prefs, () => clock, getTeam);

  return {
    store,
    registered,
    updates,
    get removed() {
      return removed;
    },
    get teamCalls() {
      return teamCalls;
    },
    get clock() {
      return clock;
    },
    setClock(at: number) {
      clock = at;
    },
    advanceClock(ms: number) {
      clock += ms;
    },
    setPrefs(next: PillPreferences) {
      prefs = next;
    },
    bind,
  };
}

test("samePillView compares all four presentation fields", () => {
  const base: PillView = { label: "40 tok/s", icon: "Zap", visible: true, title: "Turn speed 40 tok/s decode" };
  assert.equal(samePillView(base, { ...base }), true);
  assert.equal(samePillView(base, { ...base, label: "41 tok/s" }), false);
  assert.equal(samePillView(base, { ...base, icon: "Activity" }), false);
  assert.equal(samePillView(base, { ...base, visible: false }), false);
  assert.equal(samePillView(base, { ...base, title: "Turn speed" }), false);
});

test("idle pill registers once with zero updates, no heartbeat and no team lookup", (t) => {
  t.mock.timers.enable({ apis: ["setInterval", "setTimeout"] });
  const h = makeHarness();
  const handle = h.bind();

  assert.equal(h.registered.length, 1);
  assert.equal(h.registered[0].visible, false);
  assert.equal(h.updates.length, 0);
  assert.equal(h.teamCalls, 0);

  // Idle pills must stay completely silent across any number of heartbeat windows.
  for (let i = 0; i < 10; i += 1) {
    h.advanceClock(PILL_REFRESH_MS);
    t.mock.timers.tick(PILL_REFRESH_MS);
  }
  assert.equal(h.updates.length, 0);
  assert.equal(h.teamCalls, 0);

  handle.destroy();
  assert.equal(h.removed, 1);
});

test("heartbeat runs only while a turn is running and skips unchanged ticks", (t) => {
  t.mock.timers.enable({ apis: ["setInterval", "setTimeout"] });
  const h = makeHarness();
  const handle = h.bind();

  // Turn starts: immediate paint with Zap icon, heartbeat starts.
  h.store.dispatch({ t: "turn_started", at: h.clock, turnId: "t1" });
  assert.equal(h.updates.length, 1);
  assert.equal(h.updates[0].icon, "Zap");
  assert.equal(h.updates[0].visible, true);
  assert.ok(h.teamCalls >= 1);

  // Before any tokens arrive, repeated heartbeat ticks produce the same view
  // and must not call registration.update() again.
  h.advanceClock(PILL_REFRESH_MS);
  t.mock.timers.tick(PILL_REFRESH_MS);
  h.advanceClock(PILL_REFRESH_MS);
  t.mock.timers.tick(PILL_REFRESH_MS);
  assert.equal(h.updates.length, 1);

  // Streaming text changes the displayed estimate, triggering an update.
  h.store.dispatch({ t: "text", at: h.clock, key: "m1", text: "a".repeat(200) });
  h.advanceClock(PILL_REFRESH_MS);
  h.store.dispatch({ t: "text", at: h.clock, key: "m1", text: "a".repeat(400) });
  t.mock.timers.tick(PILL_REFRESH_MS);
  const updatesWhileRunning = h.updates.length;
  assert.ok(updatesWhileRunning >= 2);

  // Turn ends: immediate final paint with Activity icon, heartbeat stops.
  h.advanceClock(200);
  h.store.dispatch({ t: "turn_ended", at: h.clock, kind: "completed", turnId: "t1" });
  const updatesAfterEnd = h.updates.length;
  assert.equal(updatesAfterEnd, updatesWhileRunning + 1);
  assert.equal(h.updates[updatesAfterEnd - 1].icon, "Activity");

  const teamCallsAfterEnd = h.teamCalls;
  for (let i = 0; i < 10; i += 1) {
    h.advanceClock(PILL_REFRESH_MS);
    t.mock.timers.tick(PILL_REFRESH_MS);
  }
  assert.equal(h.updates.length, updatesAfterEnd);
  assert.equal(h.teamCalls, teamCallsAfterEnd);

  handle.destroy();
});

test("mid-turn bind starts heartbeat immediately without a redundant mount update", (t) => {
  t.mock.timers.enable({ apis: ["setInterval", "setTimeout"] });
  let subRunning = 1;
  const h = makeHarness({
    team: () => ({
      members: [],
      running: subRunning,
      liveTokPerSec: null,
      estTokens: 0,
      approx: true,
    }),
  });
  h.store.dispatch({ t: "turn_started", at: h.clock, turnId: "t1" });

  const handle = h.bind();
  assert.equal(h.registered.length, 1);
  assert.match(h.registered[0].label, /1 sub/);
  assert.equal(h.updates.length, 0);

  // Heartbeat picks up a change in subagent count without a store event.
  subRunning = 2;
  h.advanceClock(PILL_REFRESH_MS);
  t.mock.timers.tick(PILL_REFRESH_MS);
  assert.equal(h.updates.length, 1);
  assert.match(h.updates[0].label, /2 sub/);

  handle.destroy();
});

test("refresh repaints when preferences change the pill and skips no-op preference changes", (t) => {
  t.mock.timers.enable({ apis: ["setInterval", "setTimeout"] });
  const h = makeHarness({ prefs: defaultPrefs({ showIdlePills: false }) });
  const handle = h.bind();
  assert.equal(h.registered[0].visible, false);

  // Unrelated preference change on an idle pill produces no update.
  h.setPrefs(defaultPrefs({ showIdlePills: false, showCacheInPill: true }));
  handle.refresh();
  assert.equal(h.updates.length, 0);

  // Toggling showIdlePills updates the idle pill immediately.
  h.setPrefs(defaultPrefs({ showIdlePills: true, showCacheInPill: true }));
  handle.refresh();
  assert.equal(h.updates.length, 1);
  assert.equal(h.updates[0].visible, true);

  // Switching speed basis on a completed turn updates the pill immediately.
  h.store.dispatch({ t: "turn_started", at: h.clock, turnId: "t1" });
  h.advanceClock(1000);
  h.store.dispatch({ t: "text", at: h.clock, key: "m1", text: "a".repeat(400) });
  h.advanceClock(1000);
  // The counters as they already stand: without this reading the payload below
  // would only be a baseline, and the turn would report no tokens at all.
  h.store.dispatch({ t: "usage", at: h.clock, usage: { input: 0, output: 0 } });
  h.advanceClock(1000);
  h.store.dispatch({
    t: "usage",
    at: h.clock,
    usage: { input: 100, output: 100 },
  });
  h.advanceClock(3000);
  h.store.dispatch({ t: "turn_ended", at: h.clock, kind: "completed", turnId: "t1" });
  const beforeBasisSwitch = h.updates.length;
  const decodeLabel = h.updates[beforeBasisSwitch - 1].label;

  h.setPrefs(defaultPrefs({ showIdlePills: true, numerator: "turn" }));
  handle.refresh();
  assert.equal(h.updates.length, beforeBasisSwitch + 1);
  assert.notEqual(h.updates[h.updates.length - 1].label, decodeLabel);

  handle.destroy();
});

test("destroy stops timers and ignores later refresh or store events", (t) => {
  t.mock.timers.enable({ apis: ["setInterval", "setTimeout"] });
  const h = makeHarness();
  const handle = h.bind();

  h.store.dispatch({ t: "turn_started", at: h.clock, turnId: "t1" });
  // Queue a throttled pendingTimer right after a paint.
  h.advanceClock(100);
  h.store.dispatch({ t: "text", at: h.clock, key: "m1", text: "hello world" });
  const beforeDestroy = h.updates.length;

  handle.destroy();
  handle.destroy(); // idempotent
  assert.equal(h.removed, 1);

  h.setPrefs(defaultPrefs({ showIdlePills: true }));
  handle.refresh();
  h.advanceClock(PILL_REFRESH_MS);
  t.mock.timers.tick(PILL_REFRESH_MS);
  h.store.dispatch({ t: "turn_ended", at: h.clock, kind: "completed", turnId: "t1" });
  assert.equal(h.updates.length, beforeDestroy);
});

test("a call in flight pauses the pill and says what it is waiting on", (t) => {
  t.mock.timers.enable({ apis: ["setInterval", "setTimeout"] });
  const h = makeHarness();
  const handle = h.bind();

  h.store.dispatch({ t: "turn_started", at: h.clock, turnId: "t1" });
  assert.equal(h.updates[h.updates.length - 1].icon, "Zap");

  // A tool run is not slow decoding: the pill switches to the paused icon and
  // names the reason, so a two-minute build does not read as a stalling model.
  h.advanceClock(PILL_REFRESH_MS);
  h.store.dispatch({ t: "tool_started", at: h.clock });
  const during = h.updates[h.updates.length - 1];
  assert.equal(during.icon, "Pause");
  assert.match(during.label, /· tool/);
  assert.match(during.title, /tool running/);

  h.advanceClock(PILL_REFRESH_MS);
  h.store.dispatch({ t: "tool_ended", at: h.clock });
  const after = h.updates[h.updates.length - 1];
  assert.equal(after.icon, "Zap");
  assert.doesNotMatch(after.label, /· tool/);
  assert.doesNotMatch(after.title, /tool running/);

  handle.destroy();
});

test("a user wait outranks a call in flight for the paused icon", (t) => {
  t.mock.timers.enable({ apis: ["setInterval", "setTimeout"] });
  const h = makeHarness();
  const handle = h.bind();
  h.store.dispatch({ t: "turn_started", at: h.clock, turnId: "t1" });
  h.advanceClock(PILL_REFRESH_MS);
  h.store.dispatch({ t: "tool_started", at: h.clock });
  h.advanceClock(PILL_REFRESH_MS);
  h.store.dispatch({ t: "user_wait_started", at: h.clock });
  const view = h.updates[h.updates.length - 1];
  assert.equal(view.icon, "Pause");
  // Still a live turn: the label keeps the rate it parked on.
  assert.equal(view.visible, true);
  handle.destroy();
});

test("the pill spends its 89px on the segments it can pay for, in order", () => {
  // Widths come from the pill's own font metrics, so these are the decisions the
  // host would make with an ellipsis: `81%` and `87%` differ by one digit's
  // width, and that digit is what moves the badge from spaced to tight.
  assert.equal(fitPillLabel("≈70 tok/s", ["81%"]), "≈70 tok/s · 81%");
  assert.equal(fitPillLabel("≈70 tok/s", ["87%"]), "≈70 tok/s·87%");
  // A rate that kept its decimal still gets the badge, just without the spaces.
  assert.equal(fitPillLabel("≈9.9 tok/s", ["81%"]), "≈9.9 tok/s·81%");
  // A three-digit rate leaves no room at all: the badge is dropped rather than
  // truncated, because the host does not shorten a label, it ellipsizes it.
  assert.equal(fitPillLabel("≈400 tok/s", ["81%"]), "≈400 tok/s");
  assert.equal(fitPillLabel("≈700 tok/s", ["81%"]), "≈700 tok/s·81%");
  // Order: a state the user did not choose, then the opt-in number, then the two
  // counts Paseo's own tracks show beside this pill.
  assert.equal(
    fitPillLabel("≈70 tok/s", ["failed", "81%", "tool", "2 sub"]),
    "≈70 tok/s·failed",
  );
  assert.equal(fitPillLabel("≈70 tok/s", ["81%", "tool"]), "≈70 tok/s · 81%");
  assert.equal(fitPillLabel("≈70 tok/s", ["tool", "2 sub"]), "≈70 tok/s · tool");
  // `12 sub` and `canceled` are too wide for any rate the pill prints: the icon
  // carries them instead (pillIcon), and the popover keeps the words.
  assert.equal(fitPillLabel("≈70 tok/s", ["12 sub"]), "≈70 tok/s");
  assert.equal(fitPillLabel("≈70 tok/s", ["canceled"]), "≈70 tok/s");
});

test("no combination of turn state, badge and rate asks the host to truncate", () => {
  const rates = ["—", "≈9.9 tok/s", "≈70 tok/s", "≈700 tok/s", "≈400 tok/s", "≈1.2k tok/s"];
  const extras = ["failed", "canceled", "81%", "99.9%", "tool", "12 sub", "2 sub"];
  for (const rate of rates) {
    const label = fitPillLabel(rate, extras);
    assert.ok(
      pillLabelWidthPx(label) <= PILL_LABEL_MAX_PX || pillLabelWidthPx(rate) > PILL_LABEL_MAX_PX,
      `"${label}" asks for ${pillLabelWidthPx(label)}px`,
    );
  }
});

test("the cache badge reaches the pill as a percent and never as a word", (t) => {
  t.mock.timers.enable({ apis: ["setInterval", "setTimeout"] });
  const h = makeHarness({ prefs: defaultPrefs({ showCacheInPill: true }) });
  h.store.dispatch({ t: "turn_started", at: h.clock, turnId: "t1" });
  h.advanceClock(1000);
  h.store.dispatch({ t: "usage", at: h.clock, usage: { input: 0, output: 0 } });
  h.advanceClock(1000);
  // Cache reads larger than the prompt counter proves disjoint counters, so the
  // hit rate is 700 / (100 + 700) = 87.5%.
  h.store.dispatch({ t: "usage", at: h.clock, usage: { input: 100, output: 100, cached: 700 } });
  const view = computePillView(h.store, defaultPrefs({ showCacheInPill: true }), h.clock);
  assert.ok(view.label.endsWith("87%"), view.label);
  assert.doesNotMatch(view.label, /cached/);
  assert.ok(pillLabelWidthPx(view.label) <= PILL_LABEL_MAX_PX, view.label);
  // The tooltip and the popover keep the fuller statement.
  assert.match(view.title, /cache 88%/);
  // Off is still off: no percent anywhere in the label.
  const off = computePillView(h.store, defaultPrefs(), h.clock);
  assert.doesNotMatch(off.label, /%/);
});

test("a state the label had to give up is carried by the pill's icon", (t) => {
  t.mock.timers.enable({ apis: ["setInterval", "setTimeout"] });
  const h = makeHarness();
  h.store.dispatch({ t: "turn_started", at: h.clock, turnId: "t1" });
  h.advanceClock(1000);
  h.store.dispatch({ t: "usage", at: h.clock, usage: { input: 0, output: 0 } });
  h.advanceClock(1000);
  h.store.dispatch({ t: "usage", at: h.clock, usage: { input: 100, output: 400, cached: 3_900 } });
  h.advanceClock(50);
  h.store.dispatch({ t: "turn_ended", at: h.clock, kind: "failed", turnId: "t1" });
  const failed = computePillView(h.store, defaultPrefs(), h.clock);
  assert.equal(failed.icon, "CircleAlert");
  h.store.dispatch({ t: "reset" });
  h.store.dispatch({ t: "turn_started", at: h.clock, turnId: "t2" });
  h.advanceClock(1000);
  h.store.dispatch({ t: "turn_ended", at: h.clock, kind: "canceled", turnId: "t2" });
  const canceled = computePillView(h.store, defaultPrefs(), h.clock);
  assert.equal(canceled.icon, "CircleSlash");
});
