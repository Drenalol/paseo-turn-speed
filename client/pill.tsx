import {
  approx,
  fmtDuration,
  fmtPercent,
  fmtPercentPill,
  fmtRate,
  fmtRatePill,
  fmtTokens,
  type DisplayLocale,
  PILL_LABEL_MAX_PX,
  pillLabelWidthPx,
} from "./format";
import type { AgentSpeedStore } from "./store";
import type { TurnPhase } from "./meter";
import type { TeamView } from "./team";

export const PILL_REFRESH_MS = 500;

/** Preference fields the pill reads, kept structural so pill logic stays
 * testable without pulling in the settings schema. */
export interface PillPreferences {
  liveWindowSec: number;
  numerator: "live" | "decode" | "turn";
  showIdlePills: boolean;
  tokenFormat: "compact" | "plain";
  showCacheInPill: boolean;
  maxPlausibleTokPerSec: number;
  language?: DisplayLocale;
}

/** Minimal button registration contract, satisfied by `PluginButtonRegistration`. */
export interface PillRegistration {
  update(patch: PillView): void;
  remove(): void;
}

export interface PillView {
  label: string;
  icon: string;
  visible: boolean;
  title: string;
}

export function samePillView(a: PillView, b: PillView): boolean {
  return (
    a.label === b.label &&
    a.icon === b.icon &&
    a.visible === b.visible &&
    a.title === b.title
  );
}

/** Number the pill leads with, per the speed-basis preference. Rates above
 * the plausibility limit are bookkeeping artifacts, not speed: show nothing
 * rather than a fabricated burst. */
function headlineTokPerSec(store: AgentSpeedStore, prefs: PillPreferences, now: number): number | null {
  const summary = store.summary(now);
  const plausible = (rate: number | null): number | null =>
    rate !== null && rate > prefs.maxPlausibleTokPerSec ? null : rate;
  if (store.isRunning() && prefs.numerator === "live") {
    const live = store.liveTokPerSec(prefs.liveWindowSec, prefs.maxPlausibleTokPerSec);
    if (live !== null) return live;
  }
  if (prefs.numerator === "turn")
    return plausible(summary.tokPerSecTurn ?? summary.tokPerSecDecode);
  return plausible(summary.tokPerSecDecode ?? summary.tokPerSecTurn);
}

export function computePillView(
  store: AgentSpeedStore,
  prefs: PillPreferences,
  now: number,
  team?: TeamView | null,
): PillView {
  const locale = prefs.language ?? "en";
  const chinese = locale === "zh-CN";
  const state = store.state;
  const phase = state.phase;
  if (phase === "idle") {
    return {
      label: chinese ? "\u2014 令牌/秒" : "\u2014 tok/s",
      icon: "Gauge",
      visible: prefs.showIdlePills,
      title: chinese ? "回合速度" : "Turn speed",
    };
  }
  const summary = store.summary(now);
  const rate = headlineTokPerSec(store, prefs, now);
  const isApprox = summary.approx;
  const unit = chinese ? "令牌/秒" : "tok/s";
  const rateText = rate === null ? "\u2014" : `${approx(fmtRatePill(rate), isApprox)} ${unit}`;
  const titleRateText = rate === null ? "\u2014" : `${approx(fmtRate(rate), isApprox)} ${unit}`;
  const running = phase === "running";
  const waiting = summary.waiting;
  // A tool call in flight is the other way a turn produces nothing: the rate
  // on screen is whatever was last decoded, not a live speed, so the pill says
  // so instead of looking like a model that slowed down.
  const tooling = summary.tooling;
  const teamRunning = team && phase === "running" && team.running > 0 ? team : null;
  // Paseo gives this label 89px and ellipsizes anything longer (PILL_LABEL_MAX_PX),
  // so the segments are offered in the order the pill gives them up, and one that
  // cannot be paid for is dropped rather than truncated. The rate always pays: it
  // is the only reason the pill exists. A state the user did not choose comes
  // next, then the cache hit rate they opted into, then the two counts Paseo's
  // own Tasks/Subagents tracks already show beside this pill.
  const extras: string[] = [];
  if (phase === "failed") extras.push(chinese ? "失败" : "failed");
  if (phase === "canceled") extras.push(chinese ? "已取消" : "canceled");
  if (prefs.showCacheInPill && summary.cacheHitRate !== null) {
    extras.push(fmtPercentPill(summary.cacheHitRate));
  }
  if (tooling) extras.push(chinese ? "工具" : "tool");
  if (teamRunning) extras.push(chinese ? `${teamRunning.running} 子代理` : `${teamRunning.running} sub`);
  // The accessible/hover title is not width-limited: it carries what the label
  // had to give up, at full precision (so its rate may read 70.0 where the pill
  // had to print 70).
  const titleParts = [chinese ? `回合速度 ${titleRateText} 解码` : `Turn speed ${titleRateText} decode`];
  if (waiting) titleParts.push(chinese ? "等待中" : "waiting");
  if (tooling) titleParts.push(chinese ? "工具运行中" : "tool running");
  if (teamRunning) {
    // Keep the sheet title on one phone line: the short `N sub` form matches
    // the pill label; the full breakdown is in the popover body.
    const teamLabel = chinese ? `${teamRunning.running} 子代理` : `${teamRunning.running} sub`;
    titleParts.push(
      teamRunning.liveTokPerSec === null
        ? teamLabel
        : `${teamLabel} @ ${approx(fmtRate(teamRunning.liveTokPerSec), teamRunning.approx)} ${unit}`,
    );
  }
  if (summary.estTokens > 0) {
    titleParts.push(`${approx(fmtTokens(summary.estTokens, prefs.tokenFormat), isApprox)} ${chinese ? "令牌" : "tok"}`);
  }
  if (summary.prefillMs !== null) titleParts.push(`${chinese ? "首字延迟" : "TTFT"} ${fmtDuration(summary.prefillMs)}`);
  if (summary.cacheHitRate !== null) titleParts.push(`${chinese ? "缓存" : "cache"} ${fmtPercent(summary.cacheHitRate)}`);
  return {
    label: fitPillLabel(rateText, extras),
    icon: pillIcon(phase, running, waiting, tooling),
    visible: true,
    title: titleParts.join(" \u00b7 "),
  };
}

/** The separators an extra segment will settle for. The spaced one matches the
 * host's own 8px gap and reads best; the tight one buys back the 6.7px two
 * spaces cost, which is what makes `·81%` survive a rate like `≈9.9 tok/s`. */
const PILL_SEPARATORS = [" \u00b7 ", "\u00b7"];

/** Composes the label from the rate and as many extras, in the given priority
 * order, as fit PILL_LABEL_MAX_PX. Widths come from the pill's own font metrics
 * (client/format.ts), not from character counts, because at 89px the difference
 * between `70` and `70.0` is a whole segment. */
export function fitPillLabel(rateText: string, extras: readonly string[]): string {
  let label = rateText;
  let used = pillLabelWidthPx(rateText);
  for (const extra of extras) {
    for (const separator of PILL_SEPARATORS) {
      const segment = `${separator}${extra}`;
      const width = pillLabelWidthPx(segment);
      if (used + width > PILL_LABEL_MAX_PX) continue;
      label += segment;
      used += width;
      break;
    }
  }
  return label;
}

/** The pill's icon carries a state its label may have to give up: Paseo's 89px
 * holds `failed` only beside a whole two-digit rate — `≈9.9 tok/s` prints wider
 * than `≈70 tok/s` — and a state must not be lost to arithmetic, only its word. */
function pillIcon(
  phase: TurnPhase,
  running: boolean,
  waiting: boolean,
  tooling: boolean,
): string {
  if (phase === "failed") return "CircleAlert";
  if (phase === "canceled") return "CircleSlash";
  if (waiting || tooling) return "Pause";
  return running ? "Zap" : "Activity";
}

export interface PillRegistrationHandle {
  /** Re-evaluates the pill immediately (e.g. after a settings change) without
   * waiting for the next store event. Still a no-op when the view is unchanged. */
  refresh(): void;
  destroy(): void;
}

/**
 * Registers a composer pill for one agent and keeps its label fresh: redraws
 * on store changes (throttled), runs a slow heartbeat only while a turn is
 * running, and skips `registration.update()` whenever the rendered fields are
 * unchanged so idle agents do not churn the host button store.
 */
export function bindPill(
  register: (initial: PillView) => PillRegistration,
  store: AgentSpeedStore,
  getPrefs: () => PillPreferences,
  now: () => number,
  getTeam?: () => TeamView | null,
): PillRegistrationHandle {
  const view = (t: number) =>
    computePillView(store, getPrefs(), t, store.isRunning() && getTeam ? getTeam() : null);
  const first = view(now());
  const registration = register(first);
  let lastView: PillView = first;
  let lastPaint = Number.NEGATIVE_INFINITY;
  let pendingTimer: ReturnType<typeof setTimeout> | null = null;
  let heartbeat: ReturnType<typeof setInterval> | null = null;
  let wasRunning = store.isRunning();
  let destroyed = false;

  const stopHeartbeat = () => {
    if (heartbeat !== null) {
      clearInterval(heartbeat);
      heartbeat = null;
    }
  };

  const syncHeartbeat = () => {
    if (destroyed) return;
    if (store.isRunning()) {
      if (heartbeat === null) {
        heartbeat = setInterval(() => {
          if (destroyed || !store.isRunning()) {
            stopHeartbeat();
            return;
          }
          paint(false);
        }, PILL_REFRESH_MS);
      }
    } else {
      stopHeartbeat();
    }
  };

  const paint = (force: boolean) => {
    if (destroyed) return;
    const t = now();
    if (!force && t - lastPaint < PILL_REFRESH_MS) {
      if (pendingTimer === null) {
        pendingTimer = setTimeout(() => {
          pendingTimer = null;
          paint(true);
        }, PILL_REFRESH_MS);
      }
      return;
    }
    if (pendingTimer !== null) {
      clearTimeout(pendingTimer);
      pendingTimer = null;
    }
    lastPaint = t;
    const viewNow = view(t);
    if (samePillView(lastView, viewNow)) return;
    lastView = viewNow;
    registration.update({
      label: viewNow.label,
      icon: viewNow.icon,
      visible: viewNow.visible,
      title: viewNow.title,
    });
  };

  const unsubscribe = store.subscribe(() => {
    const running = store.isRunning();
    const phaseChanged = running !== wasRunning;
    wasRunning = running;
    syncHeartbeat();
    // Flush phase transitions (start/end) immediately so a finished turn never
    // lingers with a running icon or a dangling throttle timer.
    paint(phaseChanged);
  });
  syncHeartbeat();

  return {
    refresh() {
      if (destroyed) return;
      wasRunning = store.isRunning();
      syncHeartbeat();
      paint(true);
    },
    destroy() {
      if (destroyed) return;
      destroyed = true;
      unsubscribe();
      if (pendingTimer !== null) {
        clearTimeout(pendingTimer);
        pendingTimer = null;
      }
      stopHeartbeat();
      registration.remove();
    },
  };
}
