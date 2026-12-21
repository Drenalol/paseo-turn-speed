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
  type DisplayLocale,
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

function localizeAuditNote(note: string): string {
  const replacements: Array<[RegExp, string]> = [
    [/^No baseline on payload #(\d+) when it arrived: /, "载荷 #$1 到达时没有基线："],
    [/ stood against nothing/, " 没有可比较的基线"],
    [/\. The meter read them as the baseline it had never had, credited none of them, and started the turn's totals here\./, "。计量器将其作为缺失的基线，不计入任何令牌，并从这里开始统计本回合。"],
    [/^(\d+) payload(s?) restarted a provider counter: the whole value was counted as one step's tokens, not a difference\./, "$1 个载荷重置了服务商计数器：完整数值按一个步骤的令牌计入，而不是按差值计算。"],
    [/^(\d+) step(s?) reported a prompt of up to /, "$1 个步骤报告的提示词最多为 "],
    [/ against a (\S+) context: that counter is not this call's prompt, so the cache hit rate and the prefill row describe something else\./, "，而上下文为 $1：该计数器不是本次调用的提示词，因此缓存命中率和预填充行描述的是其他数据。"],
    [/^Turn prompt (\S+) exceeds the (\S+) window: the counters behind it were summed more than once\./, "回合提示词 $1 超过 $2 窗口：其背后的计数器被重复累加。"],
    [/^(\d+) payload(s?) accounted a prompt larger than the (\S+) context it arrived with (up to (\S+) in one), without opening a step: those counters hold the session's history, and their tokens sit in the turn totals unmeasured\./, "$1 个载荷记录的提示词超过到达时的 $2 上下文（单个最多 $3），但没有打开步骤：这些计数器包含会话历史，其令牌未测量地留在回合总数中。"],
    [/^(\d+) payload(s?) claimed a prompt larger than the (\S+) context it arrived with (up to (\S+) in one): the excess was refused, so the step's prompt and cache figures cover one context window rather than the claim\./, "$1 个载荷声称的提示词超过到达时的 $2 上下文（单个最多 $3）：超出部分已拒绝，因此步骤提示词和缓存数据只覆盖一个上下文窗口。"],
    [/^(\d+) usage payloads closed (\d+) model calls(.*): (\d+) step(s?) (?:is|are) the average of a group, so its window is not one call's decode\./, "$1 个用量载荷关闭了 $2 个模型调用$3：$4 个步骤是调用组的平均值，其窗口不是单次调用的解码。"],
    [/^Estimated thinking \((\S+) tok from (\S+) reasoning chars\) exceeds everything the provider reported as output \((\S+) tok\): /, "估算的思考（$1 个令牌，来自 $2 个推理字符）超过服务商报告的全部输出（$3 个令牌）："],
    [/^(\S+) reasoning characters streamed with no model on record for where its thinking tokens live: none of them are in the turn's totals\./, "流式传输了 $1 个推理字符，但没有记录模型如何计入思考令牌：这些令牌都不在回合总数中。"],
    [/^(\w+) reads ([\d.]+)x the (\w+) number: what streamed and what the windows were charged do not match\./, "$1 速率是 $3 的 $2 倍：流式数据与窗口计费不一致。"],
  ];
  return replacements.reduce((value, [pattern, replacement]) => value.replace(pattern, replacement), note);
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
    const locale: DisplayLocale = prefs.language ?? "en";
    const chinese = locale === "zh-CN";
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
          ? prefillVerdictText(firstWindow, prefs.tokenFormat, locale)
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
            {fmtTokPerSec(summary.tokPerSecDecode, summary.approx, locale)} {chinese ? "解码" : "decode"}
          </Text>
          {model ? (
            <Text style={styles.model} numberOfLines={1} ellipsizeMode="middle">
              {model}
            </Text>
          ) : null}
        </View>
        {basis !== null ? (
          <View style={styles.basis}>
            <Text style={styles.label}>{chinese ? "胶囊显示" : "pill shows"}</Text>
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
                    <Text style={on ? styles.chipTextOn : styles.chipText}>
                      {chinese ? ({ live: "实时", decode: "解码", whole: "整回合" }[label]) : label}
                    </Text>
                  </Pressable>
                );
              })}
            </View>
          </View>
        ) : null}
        <ScrollView style={styles.scroll}>
          <View style={styles.scrollBody}>
          {running && live !== null ? (
            <Row styles={styles} label={`${chinese ? "实时" : "live"} (${prefs.liveWindowSec}s)`} value={fmtTokPerSec(live, summary.approx, locale)} />
          ) : null}
          {summary.tokPerSecTurn !== null ? (
            <Row
              styles={styles}
              label={chinese ? "整回合" : "whole turn"}
              value={fmtTokPerSec(summary.tokPerSecTurn, summary.approx, locale)}
            />
          ) : null}
          {summary.prefillMs !== null ? (
            <Row
              styles={styles}
              label={prefs.promptSpeed ? (chinese ? "预填充 / 首字延迟 β" : "prefill / TTFT β") : (chinese ? "预填充 / 首字延迟" : "prefill / TTFT")}
              value={prefillValue ?? "\u2014"}
            />
          ) : null}
          {cacheLoad !== null ? (
            <Row
              styles={styles}
              label={chinese ? "缓存加载 β" : "cache load β"}
              value={`${fmtPromptTokPerSec(cacheLoad.cacheLoadTokPerSec, prefs.tokenFormat, locale)} \u00b7 ${fmtTokens(
                cacheLoad.cachedTokens,
                prefs.tokenFormat,
              )} ${chinese ? "令牌" : "tok"}`}
            />
          ) : null}
          {pooled !== null ? (
            <Row
              styles={styles}
              label={chinese ? "提示词令牌/秒 β" : "prompt tok/s β"}
              value={`${fmtPromptTokPerSec(pooled.pooledTokPerSec, prefs.tokenFormat, locale)} ${chinese ? "覆盖" : "over"} ${
                pooled.samples
              } ${chinese ? "个窗口" : `window${pooled.samples === 1 ? "" : "s"}`}`}
            />
          ) : null}
          {showPrefillHint ? (
            <Text style={styles.label}>
              {chinese ? "提示词和缓存速率的窗口包含排队时间：在托管服务商上两者都只是下限" : "prompt and cache rates share their window with queueing: on a hosted provider both are floors"}
            </Text>
          ) : null}
          {prefill?.shapeAssumed ? (
            // The one assumption the numerator rests on. A turn proves disjoint
            // counters and can never prove folded ones, so where the cache carried
            // the prompt this row divides the smaller of two possible numerators.
            <Text style={styles.label}>
              {chinese ? "提示词速率假定提示词计数已包含缓存读取；若计数分开，该速率只是下限" : "prompt rate assumes the prompt counter already holds the cache reads: separate counters would make it a floor"}
            </Text>
          ) : null}
          <Row
            styles={styles}
            label={chinese ? "令牌" : "tokens"}
            value={`${chinese ? "输入" : "in"} ${fmtTokens(summary.inputTokens, prefs.tokenFormat)} · ${chinese ? "输出" : "out"} ${approx(
              fmtTokens(summary.estTokens, prefs.tokenFormat),
              summary.approx,
            )}`}
          />
          {summary.thinkingTokens >= 10 ? (
            <Row
              styles={styles}
              label={chinese ? "思考 ≈" : "thinking ≈"}
              value={`${approx(fmtTokens(summary.thinkingTokens, prefs.tokenFormat), true)} ${chinese ? "令牌（未计入报告的输出）" : "tok (not in reported out)"}`}
            />
          ) : null}
          {summary.cacheHitRate !== null ? (
            <Row
              styles={styles}
              label={chinese ? "缓存命中" : "cache hit"}
              value={`${fmtPercent(summary.cacheHitRate)} · ${chinese ? "缓存" : "cached"} ${fmtTokens(
                summary.cachedTokens,
                prefs.tokenFormat,
              )} / ${fmtTokens(summary.promptTokens, prefs.tokenFormat)}`}
            />
          ) : null}
          {state.ctxUsed !== null && state.ctxMax !== null ? (
            <Row
              styles={styles}
              label={chinese ? "上下文" : "context"}
              value={`${fmtTokens(state.ctxUsed, prefs.tokenFormat)} / ${fmtTokens(state.ctxMax, prefs.tokenFormat)}`}
            />
          ) : null}
          <Row
            styles={styles}
            label={chinese ? "步骤" : "steps"}
            value={`${summary.steps}${summary.waitMs > 0 ? ` \u00b7 ${chinese ? "间隔" : "gaps"} ${fmtDuration(summary.waitMs)}` : ""}`}
          />
          {summary.toolMs > 0 || summary.tooling ? (
            <Row
              styles={styles}
              label={summary.tooling ? (chinese ? "工具运行中" : "in a tool") : (chinese ? "工具耗时" : "tool time")}
              value={fmtDuration(summary.toolMs)}
            />
          ) : null}
          {summary.userWaitMs > 0 || summary.waiting ? (
            <Row
              styles={styles}
              label={summary.waiting ? (chinese ? "等待你的操作" : "waiting for you") : (chinese ? "用户等待" : "user wait")}
              value={fmtDuration(summary.userWaitMs)}
            />
          ) : null}
          {team.members.length > 0 || summary.delegated || summary.delegatedMs > 0 ? (
            <Row
              styles={styles}
              label={summary.delegated ? (chinese ? "子代理" : "subagents") : (chinese ? "已委派" : "delegated")}
              value={
                team.running > 0
                  ? `${team.running} ${chinese ? "运行中" : "running"} \u00b7 ${fmtDuration(summary.delegatedMs)}`
                  : fmtDuration(summary.delegatedMs)
              }
            />
          ) : null}
          {team.members.slice(0, 5).map((member) => (
            <Row
              key={member.id}
              styles={styles}
              label={member.title ?? member.id.slice(0, 8)}
              value={`${member.running ? fmtTokPerSec(member.liveTokPerSec, member.approx, locale) : "\u2713"} \u00b7 ${approx(
                fmtTokens(member.estTokens, prefs.tokenFormat),
                member.approx,
              )} ${chinese ? "令牌" : "tok"}`}
            />
          ))}
          {team.running > 0 && (team.liveTokPerSec !== null || team.estTokens > 0) ? (
            <Row
              styles={styles}
              label={chinese ? "团队" : "team"}
              value={`${fmtTokPerSec(team.liveTokPerSec, team.approx, locale)} \u00b7 ${approx(
                fmtTokens(team.estTokens, prefs.tokenFormat),
                team.approx,
              )} ${chinese ? "令牌" : "tok"}`}
            />
          ) : null}
          {summary.totalMs !== null ? (
            <Row styles={styles} label={chinese ? "回合耗时" : "turn time"} value={fmtDuration(summary.totalMs)} />
          ) : null}
          {summary.partial && summary.observedMs !== null && summary.totalMs !== null ? (
            <Row
              styles={styles}
              label={chinese ? "已观测" : "observed"}
              value={`${fmtDuration(summary.observedMs)} ${chinese ? "/" : "of"} ${fmtDuration(summary.totalMs)}`}
            />
          ) : null}
          <Row styles={styles} label={chinese ? "校准" : "calibration"} value={`${cpt.toFixed(1)} ${chinese ? "字符/令牌" : "chars/tok"}`} />
          {summary.partial ? (
            <Text style={styles.hint}>
              {chinese ? "回合运行中发现：步骤、令牌和缓存仅覆盖已观测区间，因此不提供整回合速率。" : "Discovered while it was running: steps, tokens and cache cover the observed stretch only, so no whole-turn rate is claimed."}
            </Text>
          ) : null}
          {noUsage ? (
            <Text style={styles.hint}>
              {store.everSawUsage
                ? (chinese ? "≈ 根据字符估算：当前模型调用结束时才会报告用量。" : "≈ estimated from characters: the current model call reports its usage when it finishes.")
                : (chinese ? "≈ 根据字符估算：服务商未发送用量事件。如需精确令牌数，请为此模型启用 options.includeUsage: true。" : "≈ estimated from characters: no usage events from the provider. For exact tokens enable options.includeUsage: true for this model.")}
            </Text>
          ) : null}
          {audit ? (
            <View style={{ gap: 3 }}>
              <Row
                styles={styles}
                label={chinese ? "用量载荷" : "usage payloads"}
                value={`${audit.events} · ${audit.stepEvents} ${chinese ? "窗口" : "windows"}${
                  audit.seededEvents ? ` · ${audit.seededEvents} ${chinese ? "基线" : "baseline"}` : ""
                }${audit.restartedEvents ? ` · ${audit.restartedEvents} ${chinese ? "重置" : "reset"}` : ""}`}
              />
              <Row
                styles={styles}
                label={chinese ? "步骤背后的调用" : "calls behind steps"}
                value={`${audit.calls}${audit.callsOpen ? ` (+${audit.callsOpen} ${chinese ? "开放" : "open"})` : ""}${
                  audit.aggregatedSteps ? ` · ${audit.aggregatedSteps} ${chinese ? "已合并" : "grouped"}` : ""
                }`}
              />
              {audit.maxStepPrompt > 0 ? (
                <Row
                  styles={styles}
                  label={chinese ? "最大步骤提示词" : "largest step prompt"}
                  value={`${fmtTokens(audit.maxStepPrompt, prefs.tokenFormat)}${
                    audit.impossiblePrompt > 0 ? ` · ${chinese ? "超出上下文" : "over context"}` : ""
                  }${audit.clampedPromptEvents > 0 ? ` · ${chinese ? "已限制" : "claim clamped"}` : ""}`}
                />
              ) : null}
              {summary.unattributedTokens + summary.implausibleTokens > 0 ? (
                <Row
                  styles={styles}
                  label={chinese ? "无窗口令牌" : "tokens without a window"}
                  value={`${fmtTokens(summary.unattributedTokens, prefs.tokenFormat)} ${chinese ? "未测量" : "unmeasured"}${
                    summary.implausibleTokens > 0
                      ? ` · ${fmtTokens(summary.implausibleTokens, prefs.tokenFormat)} ${chinese ? "已拒绝" : "refused"}`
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
                  {chinese ? `↳ 将跟踪（${trace.length} 个载荷）导出到控制台` : `↳ export trace (${trace.length} payloads) to the console`}
                </Text>
              </Pressable>
              {audit.notes.map((note) => (
                <Text key={note} style={styles.hint}>
                  {`\u26a0 ${chinese ? localizeAuditNote(note) : note}`}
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
