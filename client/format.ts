/** Pure display formatting, shared by the pill and the popover. */

import type { PrefillVerdict, PrefillWindow } from "./meter";

/** 139, 12.4, 1.87 — always 3 significant characters worth of precision. */
export function fmtRate(rate: number | null): string {
  if (rate === null || !Number.isFinite(rate) || rate <= 0) return "—";
  if (rate >= 100) return String(Math.round(rate));
  if (rate >= 10) return rate.toFixed(1);
  return rate.toFixed(2);
}

/** 823 / 1.2k / 12.4k / 128k, or plain grouped digits. */
export function fmtTokens(n: number, format: "compact" | "plain" = "compact"): string {
  if (!Number.isFinite(n) || n < 0) return "—";
  if (format === "plain") return fmtGrouped(Math.round(n));
  if (n < 1000) return String(Math.round(n));
  if (n < 10_000) return `${(n / 1000).toFixed(1)}k`;
  if (n < 100_000) return `${Math.round(n / 1000)}k`;
  return `${Math.round(n / 1000)}k`;
}

function fmtGrouped(n: number): string {
  return String(n).replace(/\B(?=(\d{3})+(?!\d))/g, "\u2009");
}

/** 0..1 ratio -> 0% / 3.4% / 86% / 100%. Never rounds up to 100% unless
 * the rate is genuinely that high: a 99.86% hit rate reads 99.9%. */
export function fmtPercent(ratio: number | null): string {
  if (ratio === null || !Number.isFinite(ratio) || ratio < 0) return "—";
  const pct = ratio * 100;
  if (pct >= 99.95) return "100%";
  if (pct >= 99) return `${pct.toFixed(1)}%`;
  if (pct >= 10) return `${Math.round(pct)}%`;
  if (pct < 0.05) return "0%";
  return `${pct.toFixed(1)}%`;
}

/** 640ms / 12.3s / 2m05s */
export function fmtDuration(ms: number | null): string {
  if (ms === null || !Number.isFinite(ms) || ms < 0) return "—";
  if (ms < 1000) return `${Math.round(ms)}ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)}s`;
  const m = Math.floor(ms / 60_000);
  const s = Math.round((ms % 60_000) / 1000);
  return `${m}m${String(s).padStart(2, "0")}s`;
}

/** Prefix an estimated number. */
export function approx(value: string, isApprox: boolean): string {
  return isApprox ? `\u2248${value}` : value;
}

export type DisplayLocale = "en" | "zh-CN";

export function fmtTokPerSec(
  rate: number | null,
  isApprox: boolean,
  locale: DisplayLocale = "en",
): string {
  const text = fmtRate(rate);
  if (text === "—") return text;
  return `${approx("", isApprox)}${text} ${locale === "zh-CN" ? "令牌/秒" : "tok/s"}`;
}

/**
 * What one character costs in the composer pill, in px at the host's
 * `fontSize.sm` = 12px with its `system-ui` stack. Read out of Chromium
 * (`canvas.measureText`) — the same text engine the desktop app lays out with,
 * which matters: digits are 6.5 px in the SF Pro file and 7.5 px here, and the
 * pill's whole budget is 89 px, so a 15% error is a segment.
 *
 * `· ` + `81%` = 3.38 + 3.56 + 3.38 + 7.66 + 5.57 + 11.1.
 */
const PILL_CHAR_WIDTH_PX: Record<string, number> = {
  "0": 7.56,
  "1": 5.57,
  "2": 7.24,
  "3": 7.52,
  "4": 7.72,
  "5": 7.42,
  "6": 7.64,
  "7": 6.83,
  "8": 7.66,
  "9": 7.64,
  " ": 3.38,
  "!": 3.73,
  "%": 11.1,
  "(": 4.58,
  ")": 4.58,
  "*": 5.66,
  "+": 7.56,
  ",": 3.56,
  "-": 5.66,
  ".": 3.56,
  "/": 3.66,
  ":": 3.56,
  "<": 7.56,
  "=": 7.56,
  ">": 7.56,
  _: 7,
  a: 6.62,
  b: 7.37,
  c: 6.71,
  d: 7.37,
  e: 6.86,
  f: 4.34,
  g: 7.31,
  h: 7.06,
  i: 2.96,
  j: 2.96,
  k: 6.52,
  l: 3.04,
  m: 10.44,
  n: 7,
  o: 7.09,
  p: 7.32,
  q: 7.31,
  r: 4.57,
  s: 6.28,
  t: 4.36,
  u: 7,
  v: 6.5,
  w: 9.29,
  x: 6.29,
  y: 6.52,
  z: 6.47,
  "·": 3.56,
  "≈": 7.56,
  "—": 10.49,
};

/** Charged for any character not in the tables: the widest one measured, so an
 * unexpected glyph can only make a segment look dearer than it is, never free. */
const PILL_UNKNOWN_CHAR_PX = Math.max(...Object.values(PILL_CHAR_WIDTH_PX));

/**
 * The words the pill prints, measured as whole strings — and they have to be
 * measured whole: `failed` lays out at 31.01 px where its characters sum to
 * 38.05, and `tool` at 21.49 against a sum of 21.58. Kerning moves a word by up
 * to 7 px in either direction, and at an 89 px budget 7 px is a badge, in both
 * the unsafe (claims a fit that truncates) and the over-cautious (retires a
 * badge that fits) directions. Numbers stay per-character: they are the part
 * that varies, and they kern with each other by less than a third of a pixel.
 *
 * Measured so that the pieces add up: `·failed` (34.58) is `·` (3.56) +
 * `failed` (31.01), and `·2 sub` is `·` + `2` + ` sub`.
 */
const PILL_WORD_WIDTH_PX: Record<string, number> = {
  " · ": 10.31,
  " sub": 24.03,
  "·": 3.56,
  "tool": 21.49,
  "sub": 20.65,
  "failed": 31.01,
  "canceled": 51.17,
  "tok/s": 27.81,
};

/** Longest first, so ` · ` wins over `·` and ` sub` over `sub`. */
const PILL_WORDS = Object.keys(PILL_WORD_WIDTH_PX).sort((a, b) => b.length - a.length);

/**
 * The room a plugin's composer pill has for its label text.
 *
 * Paseo caps the pill at `maxWidth: 160` and ellipsizes whatever asks for more,
 * and its chrome eats 70.4 px of that: a 1px border on each side, 12px of
 * horizontal padding, the 16px icon, the 12px popover chevron, and the 8px gap
 * the host puts between each of them (app bundle: `composerPill: { maxWidth:
 * 160 }`, `body: { gap: spacing[2], paddingHorizontal: spacing[3] }`,
 * `icon: { width: 16 }`, chevron `size: 12`). Measured the other way round in
 * the same layout: a label of 88.0 px draws a pill of 158.45 px.
 *
 * The cap is per pill, not per track (the track is a horizontal ScrollView, so
 * neighbours never squeeze it), which makes 89 px a stable budget rather than a
 * lucky one. It is why the pill drops a segment on purpose: a label that asks
 * for more does not get shortened, it gets `≈70.0 tok/s · …`.
 */
export const PILL_LABEL_MAX_PX = 89;

/** Lays a pill label out the way the host will: words from the measured word
 * table, everything else (digits, `≈`, `%`, `.`) per character. */
export function pillLabelWidthPx(text: string): number {
  let px = 0;
  let rest = text;
  outer: while (rest.length > 0) {
    for (const word of PILL_WORDS) {
      if (rest.startsWith(word)) {
        px += PILL_WORD_WIDTH_PX[word];
        rest = rest.slice(word.length);
        continue outer;
      }
    }
    const char = String.fromCodePoint(rest.codePointAt(0) as number);
    px += PILL_CHAR_WIDTH_PX[char] ?? PILL_UNKNOWN_CHAR_PX;
    rest = rest.slice(char.length);
  }
  return Math.round(px * 100) / 100;
}

/**
 * Rate as the pill prints it: whole tok/s from 10 up, one decimal below.
 *
 * The 3-significant-character `fmtRate` costs the pill 11 px (a decimal is
 * 3.56 + a digit), and the pill is not where a tenth of a tok/s is decided —
 * the popover, the tooltip and the diagnostics all keep the fuller number.
 * Under 10 tok/s the decimal is the difference between a stalled and a slow
 * local model, so it stays, and above 10 000 the compact form is both shorter
 * and the only one a 89px budget can hold.
 */
export function fmtRatePill(rate: number | null): string {
  if (rate === null || !Number.isFinite(rate) || rate <= 0) return "—";
  if (rate >= 10_000) return fmtTokens(rate);
  if (rate >= 10) return String(Math.round(rate));
  // Rounding first and printing second keeps 9.96 from becoming "10.0": at the
  // boundary the pill must print the same whole number it prints at 10.1.
  const oneDecimal = Math.round(rate * 10) / 10;
  return oneDecimal >= 10 ? String(oneDecimal) : oneDecimal.toFixed(1);
}

/**
 * Cache hit rate as the pill prints it: whole percents, floored.
 *
 * `fmtPercent`'s fifth character (`99.9%` over `99%`) costs 12 px of the 89 the
 * pill has. Flooring rather than rounding keeps the pill from printing a hit
 * rate the turn did not have — the worst it can claim is one point low — and a
 * sliver of cache reads still shows as `<1%` instead of a `0%` that reads as
 * "no cache". The popover keeps `fmtPercent`'s precision.
 */
export function fmtPercentPill(ratio: number | null): string {
  if (ratio === null || !Number.isFinite(ratio) || ratio < 0) return "—";
  const whole = Math.floor(ratio * 100);
  if (whole >= 100) return "100%";
  if (whole === 0) return ratio > 0 ? "<1%" : "0%";
  return `${whole}%`;
}

/**
 * Prompt and cache rates in thousands, where the decode formatting reads like a
 * serial number: a warm cache is legitimately read at 74 000 tokens a second.
 * Below 10k the decode precision is already the right one, and rounding 3.4k
 * would hide a real difference.
 */
export function fmtPromptTokPerSec(
  rate: number | null,
  tokenFormat: "compact" | "plain" = "compact",
  locale: DisplayLocale = "en",
): string {
  if (rate === null || !Number.isFinite(rate) || rate <= 0) return "—";
  const unit = locale === "zh-CN" ? "令牌/秒" : "tok/s";
  if (tokenFormat === "plain") return `${fmtTokens(rate, "plain")} ${unit}`;
  return rate < 10_000 ? `${fmtRate(rate)} ${unit}` : `${fmtTokens(rate)} ${unit}`;
}

/**
 * Why a prompt window has no rate, in the few characters a narrow popover can
 * take. A refused number is the honest answer; the reason travels with it so
 * the row reads as a measurement that declined rather than a gap in the data.
 */
const PREFILL_REFUSAL: Record<
  Exclude<PrefillVerdict, "ok" | "cache-only" | "too-small">,
  string
> = {
  "no-prompt-tokens": "prompt unreported",
  "too-short": "no resolution",
  "over-cap": "above prompt cap",
  "several-calls": "several calls",
  "unmatched-payload": "unobserved call",
  "cache-shape": "check cache shape",
};

/**
 * One prompt-processing window as a row value: a rate when the window earned
 * one, and a plain statement of what it measured instead when it did not.
 * A cache-served prompt gets no rate on this row either: its number belongs to
 * the cache-load row under it, which is where a memory figure is labelled as
 * one.
 */
export function prefillVerdictText(
  window: PrefillWindow,
  tokenFormat: "compact" | "plain" = "compact",
  locale: DisplayLocale = "en",
): string {
  const dur = fmtDuration(window.windowMs);
  const unitLocale = locale === "zh-CN" ? "zh-CN" : "en";
  if (window.verdict === "ok") {
    return `${fmtPromptTokPerSec(window.tokPerSec, tokenFormat, unitLocale)} · ${dur}`;
  }
  if (window.verdict === "cache-only") return `${dur} · ${locale === "zh-CN" ? "全部来自缓存" : "all cached"}`;
  if (window.verdict === "too-small") {
    return `${dur} · ${fmtTokens(window.computedTokens, tokenFormat)} ${locale === "zh-CN" ? "令牌：队列" : "tok: queue"}`;
  }
  const reason = locale === "zh-CN"
    ? {
        "no-prompt-tokens": "未报告提示词",
        "too-short": "分辨率不足",
        "over-cap": "超过提示词上限",
        "several-calls": "多个调用",
        "unmatched-payload": "未观测到调用",
        "cache-shape": "请检查缓存计数方式",
      }[window.verdict]
    : PREFILL_REFUSAL[window.verdict];
  return `${dur} · ${reason}`;
}
