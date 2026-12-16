import type { ComponentType } from "react";
import { useEffect, useMemo, useReducer, useSyncExternalStore } from "react";
import { Pressable, Text, View } from "react-native";
import type { PluginButtonContentProps } from "@getpaseo/plugin/client";
import { useSettings } from "@getpaseo/plugin/client";
import { ScrollView } from "@getpaseo/plugin/client/ui";
import {
  approx,
  fmtDuration,
  fmtPercent,
  fmtPromptTokPerSec,
  fmtTokPerSec,
  fmtTokens,
  prefillVerdictText,
} from "./format";
import { popoverSurface } from "./layout";
import { prefillReport } from "./meter";
import type { AgentSpeedStore } from "./store";
import { EMPTY_TEAM, type TeamView } from "./team";
import {
  auditTurn,
  encodeTrace,
  exportTrace as buildTraceExport,
  formatTrace,
  MAX_TRACE,
} from "./trace";
import { preferences, type Preferences } from "../shared/preferences";

type Styles = ReturnType<typeof buildStyles>;

function buildStyles(theme: PluginButtonContentProps["theme"], compact: boolean) {
  const surface = popoverSurface(compact);
  return {
    // Paseo hands a popover a raw box: no inset, no gap, no scroll wrapper,
    // and a height it clips at (see client/layout.ts). So the root owns the
    // inset and owns the scroll, and only the header stays pinned above it:
    // the rate is what opening the pill was for, the rest is the breakdown.
    wrap: {
      flex: 1 as const,
      minHeight: 0,
      gap: surface.gap,
      padding: surface.padding,
      minWidth: surface.minWidth,
    },
    scroll: { flex: 1 as const },
    scrollBody: { gap: surface.gap },
    header: {
      flexDirection: "row" as const,
      justifyContent: "space-between" as const,
      alignItems: "center" as const,
      gap: 12,
    },
    title: { color: theme.colors.foreground, fontSize: 13, fontWeight: "600" as const },
    model: { color: theme.colors.foregroundMuted, fontSize: 11, flexShrink: 1 },
    row: { flexDirection: "row" as const, justifyContent: "space-between" as const, gap: 12 },
    label: { color: theme.colors.foregroundMuted, fontSize: 12 },
    // Rows are short by construction, but a refusal reason plus a duration can
    // still outgrow a 220-point popover: let the value wrap and keep it against
    // the right edge where every other number sits.
    value: {
      color: theme.colors.foreground,
      fontSize: 12,
      fontVariant: ["tabular-nums" as const],
      flexShrink: 1,
      textAlign: "right" as const,
    },
    hint: { color: theme.colors.statusWarning, fontSize: 11, marginTop: 2 },
    trace: {
      color: theme.colors.foregroundMuted,
      fontSize: 10,
      lineHeight: 13,
      fontVariant: ["tabular-nums" as const],
    },
    traceHead: { color: theme.colors.foreground, fontSize: 11, fontWeight: "600" as const },
    basis: { flexDirection: "row" as const, justifyContent: "space-between" as const, alignItems: "center" as const, gap: 8 },
    chips: { flexDirection: "row" as const, gap: 4 },
    chip: {
      borderRadius: 6,
      borderWidth: 1,
      borderColor: theme.colors.border,
      paddingHorizontal: 8,
      paddingVertical: 3,
    },
    chipOn: {
      borderRadius: 6,
      borderWidth: 1,
      borderColor: theme.colors.accent,
      backgroundColor: theme.colors.accent,
      paddingHorizontal: 8,
      paddingVertical: 3,
    },
    chipText: { color: theme.colors.foregroundMuted, fontSize: 11 },
    chipTextOn: { color: theme.colors.accentForeground, fontSize: 11, fontWeight: "600" as const },
  };
}

function Row({ styles, label, value }: { styles: Styles; label: string; value: string }) {
  return (
    <View style={styles.row}>
      <Text style={styles.label}>{label}</Text>
      <Text style={styles.value}>{value}</Text>
    </View>
  );
}

/**
 * Builds the popover body for one agent's pill. The returned component is a
 * stable identity so updating the pill never closes an open popover.
 */
export function makeSpeedDetails(
  store: AgentSpeedStore,
  getPrefs: () => Preferences,
  charsPerToken: () => number,
  onPrefsSaved: () => void,
  getTeamView: () => TeamView | null = () => null,
): ComponentType<PluginButtonContentProps> {
  return function SpeedDetails({ theme, layout }: PluginButtonContentProps) {
    useSyncExternalStore(store.subscribe, store.getSnapshot);
    const settings = useSettings(preferences);
    const styles = useMemo(() => buildStyles(theme, layout.compact), [theme, layout.compact]);
    const prefs = getPrefs();
    const now = Date.now();
    const state = store.state;
    const summary = store.summary(now);
    const team = getTeamView() ?? EMPTY_TEAM;
    // Children emit on their own stores; while any runs, a slow tick keeps
    // their numbers moving between the parent's own repaints.
    const [, tick] = useReducer((n: number) => n + 1, 0);
    const teamActive = team.running > 0;
    useEffect(() => {
      if (!teamActive) return undefined;
      const timer = setInterval(() => tick(), 500);
      return () => clearInterval(timer);
    }, [teamActive]);
    const cpt = charsPerToken();
    const running = state.phase === "running";
    const live = running ? store.liveTokPerSec(prefs.liveWindowSec, prefs.maxPlausibleTokPerSec) : null;
    const basis = settings.status === "ready" ? settings.values.numerator : null;
    const setBasis = (value: "live" | "decode" | "turn") => {
      if (settings.status !== "ready" || settings.values.numerator === value) return;
      void settings
        .save({ ...settings.values, numerator: value }, settings.revision)
        .then((ok) => {
          if (ok) onPrefsSaved();
        });
    };
    // Prompt processing is the beta measurement (`promptSpeed`). Paseo reports
    // no provider-side prefill timing, so every window here is this plugin's
    // own clock. Off, the row is a duration plus what the cache served — and
    // that is a change for users who never open the beta, because the rate this
    // row used to print divided the whole prompt by TTFT: 75k tok/s on a turn
    // whose prompt the cache had already seen. On, `prefillReport` gives a rate
    // only to a window that is one model call reading one prompt.
    const prefill = prefs.promptSpeed
      ? prefillReport(
          state.steps,
          summary.prefillMs,
          prefs.cacheCounting,
          prefs.maxPlausiblePrefillTokPerSec,
        )
      : null;
    const firstWindow = prefill?.first ?? null;
    const cacheLoad = firstWindow?.cacheLoadTokPerSec != null ? firstWindow : null;
    const pooled = prefill?.pooledTokPerSec != null ? prefill : null;
    // One caveat covers every number in this group, so it is said once rather
    // than appended to each row that can barely fit its own value.
    const showPrefillHint = firstWindow !== null || pooled !== null;
    // Without a rate to show there is nothing to qualify: name the two halves
    // of the prompt and let the duration speak. This is also what a live turn
    // shows before the first call's usage has landed.
    const cacheDominant =
      summary.firstStepCachedTokens !== null &&
      (summary.firstStepPromptTokens ?? 0) <= summary.firstStepCachedTokens;
    const prefillValue =
      summary.prefillMs === null
        ? null
        : firstWindow
          ? prefillVerdictText(firstWindow, prefs.tokenFormat)
          : cacheDominant
            ? `${fmtTokens(summary.firstStepPromptTokens ?? 0, prefs.tokenFormat)} new + ${fmtTokens(
                summary.firstStepCachedTokens ?? 0,
                prefs.tokenFormat,
              )} cached \u00b7 ${fmtDuration(summary.prefillMs)}`
            : fmtDuration(summary.prefillMs);
    const noUsage = !state.sawUsage && state.phase !== "idle";
    // Diagnostics reads the meter's inputs, never its rates: the audit is the
    // only place where the plugin is allowed to doubt its own numbers.
    const trace = prefs.diagnostics ? store.usageTrace() : [];
    const audit = prefs.diagnostics ? auditTurn(state, summary, trace, live) : null;
    const traceLines = prefs.diagnostics ? formatTrace(trace, 12) : "";
    const shareTrace = (): void => {
      console.log(
        `turn-speed: trace ${encodeTrace(
          buildTraceExport({
            agentId: store.agentId,
            provider: store.provider,
            model: store.model,
            charsPerToken: cpt,
            state,
            summary,
            liveTokPerSec: live,
            trace,
            auditNotes: audit ? audit.notes : [],
            exportedAt: now,
          }),
        )}`,
      );
    };

    const model = store.model ?? store.provider ?? "";
    return (
      <View style={styles.wrap}>
        <View style={styles.header}>
          <Text style={styles.title}>
            {running ? (state.pausedAt !== null ? "\u23f8 " : "\u26a1 ") : ""}
            {fmtTokPerSec(summary.tokPerSecDecode, summary.approx)} decode
          </Text>
          {model ? (
            <Text style={styles.model} numberOfLines={1} ellipsizeMode="middle">
              {model}
            </Text>
          ) : null}
        </View>
        {basis !== null ? (
          <View style={styles.basis}>
            <Text style={styles.label}>pill shows</Text>
            <View style={styles.chips}>
              {(["live", "decode", "whole"] as const).map((label) => {
                const value = label === "whole" ? "turn" : label;
                const on = basis === value;
                return (
                  <Pressable
                    key={label}
                    onPress={() => setBasis(value)}
                    style={on ? styles.chipOn : styles.chip}
                  >
                    <Text style={on ? styles.chipTextOn : styles.chipText}>{label}</Text>
                  </Pressable>
                );
              })}
            </View>
          </View>
        ) : null}
        <ScrollView style={styles.scroll}>
          <View style={styles.scrollBody}>
          {running && live !== null ? (
            <Row styles={styles} label={`live (${prefs.liveWindowSec}s)`} value={fmtTokPerSec(live, summary.approx)} />
          ) : null}
          {summary.tokPerSecTurn !== null ? (
            <Row
              styles={styles}
              label="whole turn"
              value={fmtTokPerSec(summary.tokPerSecTurn, summary.approx)}
            />
          ) : null}
          {summary.prefillMs !== null ? (
            <Row
              styles={styles}
              label={prefs.promptSpeed ? "prefill / TTFT \u03b2" : "prefill / TTFT"}
              value={prefillValue ?? "\u2014"}
            />
          ) : null}
          {cacheLoad !== null ? (
            <Row
              styles={styles}
              label={"cache load \u03b2"}
              value={`${fmtPromptTokPerSec(cacheLoad.cacheLoadTokPerSec, prefs.tokenFormat)} \u00b7 ${fmtTokens(
                cacheLoad.cachedTokens,
                prefs.tokenFormat,
              )} tok`}
            />
          ) : null}
          {pooled !== null ? (
            <Row
              styles={styles}
              label={"prompt tok/s \u03b2"}
              value={`${fmtPromptTokPerSec(pooled.pooledTokPerSec, prefs.tokenFormat)} over ${
                pooled.samples
              } window${pooled.samples === 1 ? "" : "s"}`}
            />
          ) : null}
          {showPrefillHint ? (
            <Text style={styles.label}>
              prompt and cache rates share their window with queueing: on a hosted provider both
              are floors
            </Text>
          ) : null}
          {prefill?.shapeAssumed ? (
            // The one assumption the numerator rests on. A turn proves disjoint
            // counters and can never prove folded ones, so where the cache carried
            // the prompt this row divides the smaller of two possible numerators.
            <Text style={styles.label}>
              prompt rate assumes the prompt counter already holds the cache reads: separate
              counters would make it a floor
            </Text>
          ) : null}
          <Row
            styles={styles}
            label="tokens"
            value={`in ${fmtTokens(summary.inputTokens, prefs.tokenFormat)} · out ${approx(
              fmtTokens(summary.estTokens, prefs.tokenFormat),
              summary.approx,
            )}`}
          />
          {summary.thinkingTokens >= 10 ? (
            <Row
              styles={styles}
              label={"thinking \u2248"}
              value={`${approx(fmtTokens(summary.thinkingTokens, prefs.tokenFormat), true)} tok (not in reported out)`}
            />
          ) : null}
          {summary.cacheHitRate !== null ? (
            <Row
              styles={styles}
              label="cache hit"
              value={`${fmtPercent(summary.cacheHitRate)} · cached ${fmtTokens(
                summary.cachedTokens,
                prefs.tokenFormat,
              )} / ${fmtTokens(summary.promptTokens, prefs.tokenFormat)}`}
            />
          ) : null}
          {state.ctxUsed !== null && state.ctxMax !== null ? (
            <Row
              styles={styles}
              label="context"
              value={`${fmtTokens(state.ctxUsed, prefs.tokenFormat)} / ${fmtTokens(state.ctxMax, prefs.tokenFormat)}`}
            />
          ) : null}
          <Row
            styles={styles}
            label="steps"
            value={`${summary.steps}${summary.waitMs > 0 ? ` \u00b7 gaps ${fmtDuration(summary.waitMs)}` : ""}`}
          />
          {summary.toolMs > 0 || summary.tooling ? (
            <Row
              styles={styles}
              label={summary.tooling ? "in a tool" : "tool time"}
              value={fmtDuration(summary.toolMs)}
            />
          ) : null}
          {summary.userWaitMs > 0 || summary.waiting ? (
            <Row
              styles={styles}
              label={summary.waiting ? "waiting for you" : "user wait"}
              value={fmtDuration(summary.userWaitMs)}
            />
          ) : null}
          {team.members.length > 0 || summary.delegated || summary.delegatedMs > 0 ? (
            <Row
              styles={styles}
              label={summary.delegated ? "subagents" : "delegated"}
              value={
                team.running > 0
                  ? `${team.running} running \u00b7 ${fmtDuration(summary.delegatedMs)}`
                  : fmtDuration(summary.delegatedMs)
              }
            />
          ) : null}
          {team.members.slice(0, 5).map((member) => (
            <Row
              key={member.id}
              styles={styles}
              label={member.title ?? member.id.slice(0, 8)}
              value={`${member.running ? fmtTokPerSec(member.liveTokPerSec, member.approx) : "\u2713"} \u00b7 ${approx(
                fmtTokens(member.estTokens, prefs.tokenFormat),
                member.approx,
              )} tok`}
            />
          ))}
          {team.running > 0 && (team.liveTokPerSec !== null || team.estTokens > 0) ? (
            <Row
              styles={styles}
              label="team"
              value={`${fmtTokPerSec(team.liveTokPerSec, team.approx)} \u00b7 ${approx(
                fmtTokens(team.estTokens, prefs.tokenFormat),
                team.approx,
              )} tok`}
            />
          ) : null}
          {summary.totalMs !== null ? (
            <Row styles={styles} label="turn time" value={fmtDuration(summary.totalMs)} />
          ) : null}
          {summary.partial && summary.observedMs !== null && summary.totalMs !== null ? (
            <Row
              styles={styles}
              label="observed"
              value={`${fmtDuration(summary.observedMs)} of ${fmtDuration(summary.totalMs)}`}
            />
          ) : null}
          <Row styles={styles} label="calibration" value={`${cpt.toFixed(1)} chars/tok`} />
          {summary.partial ? (
            <Text style={styles.hint}>
              Discovered while it was running: steps, tokens and cache cover the observed stretch
              only, so no whole-turn rate is claimed.
            </Text>
          ) : null}
          {noUsage ? (
            <Text style={styles.hint}>
              {store.everSawUsage
                ? "\u2248 estimated from characters: the current model call reports its usage when it finishes."
                : "\u2248 estimated from characters: no usage events from the provider. For exact tokens enable options.includeUsage: true for this model."}
            </Text>
          ) : null}
          {audit ? (
            <View style={{ gap: 3 }}>
              <Row
                styles={styles}
                label="usage payloads"
                value={`${audit.events} · ${audit.stepEvents} windows${
                  audit.seededEvents ? ` · ${audit.seededEvents} baseline` : ""
                }${audit.restartedEvents ? ` · ${audit.restartedEvents} reset` : ""}`}
              />
              <Row
                styles={styles}
                label="calls behind steps"
                value={`${audit.calls}${audit.callsOpen ? ` (+${audit.callsOpen} open)` : ""}${
                  audit.aggregatedSteps ? ` · ${audit.aggregatedSteps} grouped` : ""
                }`}
              />
              {audit.maxStepPrompt > 0 ? (
                <Row
                  styles={styles}
                  label="largest step prompt"
                  value={`${fmtTokens(audit.maxStepPrompt, prefs.tokenFormat)}${
                    audit.impossiblePrompt > 0 ? " · over context" : ""
                  }${audit.clampedPromptEvents > 0 ? " · claim clamped" : ""}`}
                />
              ) : null}
              {summary.unattributedTokens + summary.implausibleTokens > 0 ? (
                <Row
                  styles={styles}
                  label="tokens without a window"
                  value={`${fmtTokens(summary.unattributedTokens, prefs.tokenFormat)} unmeasured${
                    summary.implausibleTokens > 0
                      ? ` · ${fmtTokens(summary.implausibleTokens, prefs.tokenFormat)} refused`
                      : ""
                  }`}
                />
              ) : null}
              {traceLines ? (
                <Text style={styles.trace} selectable numberOfLines={10} ellipsizeMode="tail">
                  {traceLines}
                </Text>
              ) : null}
              <Pressable onPress={shareTrace}>
                <Text style={styles.traceHead}>
                  {`\u21b3 export trace (${trace.length} payloads) to the console`}
                </Text>
              </Pressable>
              {audit.notes.map((note) => (
                <Text key={note} style={styles.hint}>
                  {`\u26a0 ${note}`}
                </Text>
              ))}
            </View>
          ) : null}
          </View>
        </ScrollView>
      </View>
    );
  };
}
