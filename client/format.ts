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

export function fmtTokPerSec(rate: number | null, isApprox: boolean): string {
  const text = fmtRate(rate);
  return text === "—" ? text : `${approx("", isApprox)}${text} tok/s`;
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
): string {
  if (rate === null || !Number.isFinite(rate) || rate <= 0) return "—";
  if (tokenFormat === "plain") return `${fmtTokens(rate, "plain")} tok/s`;
  return rate < 10_000 ? `${fmtRate(rate)} tok/s` : `${fmtTokens(rate)} tok/s`;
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
): string {
  const dur = fmtDuration(window.windowMs);
  if (window.verdict === "ok") {
    return `${fmtPromptTokPerSec(window.tokPerSec, tokenFormat)} · ${dur}`;
  }
  if (window.verdict === "cache-only") return `${dur} · all cached`;
  if (window.verdict === "too-small") {
    return `${dur} · ${fmtTokens(window.computedTokens, tokenFormat)} tok: queue`;
  }
  return `${dur} · ${PREFILL_REFUSAL[window.verdict]}`;
}
