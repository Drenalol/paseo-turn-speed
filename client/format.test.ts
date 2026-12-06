import assert from "node:assert/strict";
import test from "node:test";
import {
  approx,
  fmtDuration,
  fmtPercent,
  fmtPromptTokPerSec,
  fmtRate,
  fmtTokPerSec,
  fmtTokens,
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
});