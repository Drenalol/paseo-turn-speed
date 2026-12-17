import assert from "node:assert/strict";
import test from "node:test";
import {
  approx,
  fmtDuration,
  fmtPercent,
  fmtPercentPill,
  fmtPromptTokPerSec,
  fmtRate,
  fmtRatePill,
  fmtTokPerSec,
  fmtTokens,
  PILL_LABEL_MAX_PX,
  pillLabelWidthPx,
  prefillVerdictText,
} from "./format";
import type { PrefillWindow } from "./meter";

test("fmtRate keeps three significant digits", () => {
  assert.equal(fmtRate(139.035), "139");
  assert.equal(fmtRate(12.36), "12.4");
  assert.equal(fmtRate(1.869), "1.87");
  assert.equal(fmtRate(0), "—");
  assert.equal(fmtRate(null), "—");
});

test("fmtTokens compact", () => {
  assert.equal(fmtTokens(823), "823");
  assert.equal(fmtTokens(1240), "1.2k");
  assert.equal(fmtTokens(12400), "12k");
  assert.equal(fmtTokens(128_500), "129k");
});

test("fmtTokens plain groups with thin spaces", () => {
  assert.equal(fmtTokens(1240, "plain"), "1\u2009240");
  assert.equal(fmtTokens(1_234_567, "plain"), "1\u2009234\u2009567");
});

test("fmtPercent keeps a useful precision at both ends", () => {
  assert.equal(fmtPercent(0.86), "86%");
  assert.equal(fmtPercent(0.0342), "3.4%");
  assert.equal(fmtPercent(0.0004), "0%");
  assert.equal(fmtPercent(1), "100%");
  assert.equal(fmtPercent(0.99999), "100%");
  assert.equal(fmtPercent(null), "—");
});

test("fmtPercent never rounds a near-miss up to 100%", () => {
  // A 99.86% hit rate (164 fresh tokens against 113k cache reads) is not 100%.
  assert.equal(fmtPercent(0.9986), "99.9%");
  assert.equal(fmtPercent(0.99), "99.0%");
  assert.equal(fmtPercent(0.989), "99%");
});

test("fmtDuration scales units", () => {
  assert.equal(fmtDuration(640), "640ms");
  assert.equal(fmtDuration(12_300), "12.3s");
  assert.equal(fmtDuration(125_000), "2m05s");
  assert.equal(fmtDuration(null), "—");
});

test("approx prefixes estimated numbers", () => {
  assert.equal(approx("130", true), "\u2248130");
  assert.equal(approx("130", false), "130");
  assert.equal(fmtTokPerSec(130, true), "\u2248130 tok/s");
  assert.equal(fmtTokPerSec(null, true), "—");
});

test("a prompt window prints its rate, or the reason it has none", () => {
  const window = (overrides: Partial<PrefillWindow>): PrefillWindow => ({
    windowMs: 1600,
    computedTokens: 2000,
    cachedTokens: 0,
    tokPerSec: null,
    cacheLoadTokPerSec: null,
    verdict: "ok",
    ...overrides,
  });
  assert.equal(prefillVerdictText(window({ tokPerSec: 1250 }), "compact"), "1250 tok/s · 1.6s");
  // A cache-served prompt is a memory figure, and this row is not where it
  // belongs: the cache-load row under it carries that number.
  assert.equal(
    prefillVerdictText(
      window({ windowMs: 1200, verdict: "cache-only", computedTokens: 0, cachedTokens: 120000 }),
      "compact",
    ),
    "1.2s · all cached",
  );
  // Every refusal keeps the duration and names what the window measured.
  assert.equal(
    prefillVerdictText(window({ verdict: "no-prompt-tokens", computedTokens: 0 }), "compact"),
    "1.6s · prompt unreported",
  );
  assert.equal(
    prefillVerdictText(window({ windowMs: 90, verdict: "too-short" }), "compact"),
    "90ms · no resolution",
  );
  assert.equal(
    prefillVerdictText(window({ windowMs: 400, verdict: "too-small", computedTokens: 200 }), "compact"),
    "400ms · 200 tok: queue",
  );
  assert.equal(
    prefillVerdictText(window({ verdict: "over-cap", computedTokens: 900000 }), "compact"),
    "1.6s · above prompt cap",
  );
  // The structural refusals: windows that are not one call reading one prompt.
  assert.equal(prefillVerdictText(window({ verdict: "several-calls" }), "compact"), "1.6s · several calls");
  assert.equal(
    prefillVerdictText(window({ verdict: "unmatched-payload" }), "compact"),
    "1.6s · unobserved call",
  );
  assert.equal(prefillVerdictText(window({ verdict: "cache-shape" }), "compact"), "1.6s · check cache shape");
});

test("prompt-scale rates read as thousands, decode-scale ones keep three digits", () => {
  assert.equal(fmtPromptTokPerSec(73750), "74k tok/s");
  assert.equal(fmtPromptTokPerSec(9999), "9999 tok/s");
  assert.equal(fmtPromptTokPerSec(1250), "1250 tok/s");
  assert.equal(fmtPromptTokPerSec(18.4), "18.4 tok/s");
  assert.equal(fmtPromptTokPerSec(0), "—");
  assert.equal(fmtPromptTokPerSec(null), "—");
});
test("prompt rates keep the token format the user chose", () => {
  assert.equal(fmtPromptTokPerSec(73750, "plain"), "73\u2009750 tok/s");
  assert.equal(fmtPromptTokPerSec(73750, "compact"), "74k tok/s");
  assert.equal(fmtPromptTokPerSec(1250, "plain"), "1\u2009250 tok/s");
  const warm: PrefillWindow = {
    windowMs: 1600,
    computedTokens: 118000,
    cachedTokens: 0,
    tokPerSec: 73750,
    cacheLoadTokPerSec: null,
    verdict: "ok",
  };
  assert.equal(prefillVerdictText(warm, "plain"), "73\u2009750 tok/s · 1.6s");
});test("fmtRatePill gives the pill whole tok/s and keeps the decimal only where it decides", () => {
  assert.equal(fmtRatePill(70.4), "70");
  assert.equal(fmtRatePill(9.86), "9.9");
  // Rounding must not smuggle a decimal back in at the boundary: 9.95 is a
  // whole number the moment the pill prints it.
  assert.equal(fmtRatePill(9.95), "10");
  assert.equal(fmtRatePill(9.96), "10");
  assert.equal(fmtRatePill(4.84), "4.8");
  assert.equal(fmtRatePill(700), "700");
  assert.equal(fmtRatePill(12_400), "12k");
  assert.equal(fmtRatePill(0), "—");
  assert.equal(fmtRatePill(null), "—");
});
test("fmtPercentPill floors, so the pill never claims a hit rate the turn did not have", () => {
  assert.equal(fmtPercentPill(0.875), "87%");
  // fmtPercent prints 99.9% here; that fifth character is 12px of the 89 the pill has.
  assert.equal(fmtPercentPill(0.9991), "99%");
  assert.equal(fmtPercentPill(0.004), "<1%"); // a sliver of cache reads is not "no cache"
  assert.equal(fmtPercentPill(0), "0%");
  assert.equal(fmtPercentPill(1), "100%");
  assert.equal(fmtPercentPill(null), "—");
});
test("the pill width table reproduces what Chromium lays out", () => {
  // Each expectation is `canvas.measureText` at the host's 12px `system-ui`, the
  // same engine the desktop app renders the pill with. The tolerance is 1px:
  // kerning is what it is, and the budget decisions below are not that close.
  const laidOut: [string, number][] = [
    ["≈70 tok/s", 52.96],
    ["10 tok/s", 44.31],
    ["≈9.9 tok/s", 56.65],
    ["≈400 tok/s", 61.59],
    ["≈70 tok/s · 81%", 87.61],
    ["≈70 tok/s·87%", 82.13],
    ["≈700 tok/s·81%", 88.42],
    ["≈400 tok/s·81%", 89.48],
    ["≈70 tok/s·tool", 78.01],
    ["≈70 tok/s·2 sub", 87.8],
    ["≈70 tok/s·failed", 87.54],
    ["≈70 tok/s·canceled", 107.7],
  ];
  for (const [text, px] of laidOut) {
    const measured = pillLabelWidthPx(text);
    assert.ok(
      Math.abs(measured - px) <= 1,
      `"${text}" budgets ${measured}px, Chromium laid out ${px}px`,
    );
  }
});
test("the word table measures words whole, because summing characters lies by a badge", () => {
  // `·` is 3.56px in either table, so subtracting it isolates the word.
  assert.ok(Math.abs(pillLabelWidthPx("·failed") - 3.56 - 31.01) < 0.6);
  assert.ok(Math.abs(pillLabelWidthPx("·tool") - 3.56 - 21.49) < 0.6);
  // Summing `failed`'s characters charges 38.05px, which pushes the word out of
  // a pill that has room for it at 87.54px.
  assert.ok(pillLabelWidthPx("≈70 tok/s·failed") <= PILL_LABEL_MAX_PX);
});
test("an unknown character is charged the widest known one, never nothing", () => {
  assert.equal(pillLabelWidthPx("\ue000"), pillLabelWidthPx("%"));
  assert.ok(pillLabelWidthPx("≈7 tok/s\ue000") > pillLabelWidthPx("≈7 tok/s"));
});
