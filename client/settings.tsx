import type { ComponentType } from "react";
import { useState } from "react";
import { Text, View } from "react-native";
import type { PluginSurfaceProps } from "@getpaseo/plugin/client";
import { useSettings } from "@getpaseo/plugin/client";
import {
  SettingsAction,
  SettingsCard,
  SettingsInput,
  SettingsSection,
  SettingsSelect,
  SettingsSwitch,
} from "@getpaseo/plugin/client/ui";
import { screenPadding } from "./layout";
import { preferences, meterState, type Preferences } from "../shared/preferences";

export function makeSettingsScreen(onSaved: () => void): ComponentType<PluginSurfaceProps> {
  return function SpeedSettings({ theme, layout }: PluginSurfaceProps) {
    const settings = useSettings(preferences);
    const stateDoc = useSettings(meterState);
    const [manualDraft, setManualDraft] = useState("");
    const [rateDraft, setRateDraft] = useState("");
    const [prefillRateDraft, setPrefillRateDraft] = useState("");

    const label = { color: theme.colors.foreground };
    const muted = { color: theme.colors.foregroundMuted, fontSize: 12 };
    const error = { color: theme.colors.statusDanger, fontSize: 12 };
    // Paseo paints a screen `flex: 1` and nothing else, so every branch of
    // this screen carries its own inset (client/layout.ts).
    const pad = { padding: screenPadding(layout.compact) };

    if (settings.status === "loading") {
      return <Text style={[muted, pad]}>正在加载设置…</Text>;
    }
    if (settings.status === "error" || settings.status === "invalid") {
      return (
        <View style={{ gap: 12, ...pad }}>
          <Text style={error}>{settings.error}</Text>
          <SettingsAction
            label="重试"
            actionLabel="重新加载设置"
            onPress={() => void settings.reload()}
          />
        </View>
      );
    }

    const values = settings.values;
    const chinese = values.language === "zh-CN";
    const t = (zh: string, en: string): string => (chinese ? zh : en);
    const save = (patch: Partial<Preferences>) => {
      void settings.save({ ...values, ...patch }, settings.revision).then((ok) => {
        if (ok) onSaved();
      });
    };

    const calibration =
      stateDoc.status === "ready" ? Object.entries(stateDoc.values.calibration) : [];
    const manualOn = values.manualCharsPerToken !== null;

    return (
      <View style={{ gap: layout.compact ? 16 : 24, ...pad }}>
        <SettingsSection title={t("界面语言", "Interface language")}>
          <SettingsCard>
            <SettingsSelect
              label={t("语言", "Language")}
              hint={t("选择插件界面语言；新安装默认使用简体中文。", "Choose the plugin interface language. New installations default to Simplified Chinese.")}
              value={values.language}
              options={[
                { label: t("简体中文（默认）", "Simplified Chinese (default)"), value: "zh-CN" },
                { label: "English", value: "en" },
              ]}
              onValueChange={(v) => save({ language: v as Preferences["language"] })}
            />
          </SettingsCard>
        </SettingsSection>
        <SettingsSection title={t("胶囊按钮", "Pill")}>
          <SettingsCard>
            <SettingsSwitch
              label={t("显示空闲代理的胶囊按钮", "Show pills for idle agents")}
              hint={t("关闭后，胶囊按钮只在回合运行中或刚结束时显示，让输入区保持整洁。", "Off keeps the composer track clean: pills appear only while a turn runs or right after it.")}
              value={values.showIdlePills}
              onValueChange={(v) => save({ showIdlePills: v })}
            />
            <SettingsSelect
              label={t("速率依据", "Speed basis")}
              hint={t("实时估算当前调用，并在不可用时回退到解码窗口；解码仅平均解码窗口；整回合用令牌数除以回合耗时（不含用户等待）。", "Live estimates the running call and falls back to decode windows; Decode averages decode windows only; Whole turn divides tokens by turn time (user waits excluded).")}
              value={values.numerator}
              options={[
                { label: t("实时解码（默认）", "Live decode (default)"), value: "live" },
                { label: t("解码窗口", "Decode windows"), value: "decode" },
                { label: t("整回合", "Whole turn"), value: "turn" },
              ]}
              onValueChange={(v) => save({ numerator: v })}
            />
            <SettingsSwitch
              label={t("在胶囊按钮中显示缓存命中率", "Show cache hit rate in the pill")}
              hint={t("将回合提示词缓存命中率以 `· 86%` 追加到输入区胶囊按钮；弹窗始终显示该行，空间不足时胶囊会隐藏徽标。", "Appends the turn's prompt cache hit rate to the composer pill as `· 86%`. The popover always shows the row; the pill drops the badge when the rate leaves no room.")}
              value={values.showCacheInPill}
              onValueChange={(v) => save({ showCacheInPill: v })}
            />
            <SettingsSelect
              label={t("令牌格式", "Token format")}
              value={values.tokenFormat}
              options={[
                { label: t("紧凑（1.2k）", "Compact (1.2k)"), value: "compact" },
                { label: t("分组（1 240）", "Grouped (1 240)"), value: "plain" },
              ]}
              onValueChange={(v) => save({ tokenFormat: v })}
            />
          </SettingsCard>
        </SettingsSection>
        <SettingsSection title={t("实时估算", "Live estimate")}>
          <SettingsCard>
            <SettingsSelect
              label={t("实时平滑窗口", "Live smoothing window")}
              hint={t("模型调用流式输出时，令牌/秒会在此窗口内取平均。", "Tok/s is averaged over this window while a model call streams.")}
              value={String(values.liveWindowSec)}
              options={[
                { label: t("1 秒", "1 second"), value: "1" },
                { label: t("2 秒", "2 seconds"), value: "2" },
                { label: t("5 秒", "5 seconds"), value: "5" },
              ]}
              onValueChange={(v) => save({ liveWindowSec: Number(v) as 1 | 2 | 5 })}
            />
            <SettingsSwitch
              label={t("手动设置每令牌字符数", "Manual chars per token")}
              hint={t("覆盖实时令牌估算的自动校准；校准仍会在后台学习。", "Overrides auto-calibration for the live token estimate. Calibration keeps learning in the background.")}
              value={manualOn}
              onValueChange={(v) => save({ manualCharsPerToken: v ? (values.manualCharsPerToken ?? 3.6) : null })}
            />
            {manualOn ? (
              <SettingsInput
                label={t("每令牌字符数", "Chars per token")}
                hint={t("常见值：英文为 3–4，西里尔文字为 5–6。", "Typical values: 3–4 for English, 5–6 for Cyrillic text.")}
                initialValue={String(values.manualCharsPerToken ?? 3.6)}
                placeholder="3.6"
                onChangeText={setManualDraft}
              />
            ) : null}
            {manualOn ? (
              <SettingsAction
                label={t("应用", "Apply")}
                actionLabel={t("应用数值", "Apply value")}
                onPress={() => {
                  const parsed = Number.parseFloat(manualDraft.replace(",", "."));
                  if (Number.isFinite(parsed) && parsed >= 1 && parsed <= 12) {
                    save({ manualCharsPerToken: parsed });
                  }
                }}
              />
            ) : null}
            {settings.saveError ? <Text style={error}>{settings.saveError}</Text> : null}
          </SettingsCard>
        </SettingsSection>
        <SettingsSection title={t("准确性保护", "Accuracy guard")}>
          <SettingsCard>
            <SettingsInput
              label={t("不合理速率上限（令牌/秒）", "Implausible rate limit (tok/s)")}
              hint={t("如果某步骤暗示的解码速度超过此值，会被视为上一条消息迟到的用量，并从回合中丢弃，以免虚高速率。", "A step implying a faster decode than this is treated as late usage from a previous message and dropped from the turn instead of inflating the rate.")}
              initialValue={String(values.maxPlausibleTokPerSec)}
              placeholder="400"
              onChangeText={setRateDraft}
            />
            <SettingsAction
              label={t("应用", "Apply")}
              actionLabel={t("应用上限", "Apply limit")}
              onPress={() => {
                const parsed = Number.parseInt(rateDraft, 10);
                if (Number.isFinite(parsed) && parsed >= 50 && parsed <= 100000) {
                  save({ maxPlausibleTokPerSec: parsed });
                }
              }}
            />
            {settings.saveError ? <Text style={error}>{settings.saveError}</Text> : null}
          </SettingsCard>
        </SettingsSection>
        <SettingsSection
          title={t("提示词缓存", "Prompt cache")}
          info={t("命中率 = 缓存读取 /（新输入 + 缓存写入 + 缓存读取），按回合内的模型调用汇总。Paseo 不报告缓存写入，因此该项目前始终为 0。", "Hit rate = cache reads / (new input + cache writes + cache reads), summed over the turn's model calls. Paseo does not report cache writes, so that term is currently always 0.")}
        >
          <SettingsCard>
            <SettingsSelect
              label={t("缓存读取的报告方式", "How cache reads are reported")}
              hint={t("自动从回合推断计数形态：若某次调用的缓存读取超过提示词，只能表示计数分开，并据此决定整个回合。Claude 和 OpenCode 将缓存读取叠加在提示词上；大多数 OpenAI 兼容服务商会将其合并。", "Auto infers the shape from the turn: one call whose cache reads exceed its prompt can only mean separate counters, and it decides for every call. Claude and OpenCode report cache reads on top of the prompt; most OpenAI-compatible providers fold them in.")}
              value={values.cacheCounting}
              options={[
                { label: t("自动（默认）", "Auto (default)"), value: "auto" },
                { label: t("包含在提示词中（OpenAI 风格）", "Included in prompt (OpenAI-style)"), value: "inclusive" },
                { label: t("与提示词分开（Anthropic 风格）", "Separate from prompt (Anthropic-style)"), value: "separate" },
              ]}
              onValueChange={(v) => save({ cacheCounting: v })}
            />
          </SettingsCard>
        </SettingsSection>
        <SettingsSection
          title={t("提示词处理速度", "Prompt processing speed")}
          info={t("测试版。Paseo 不提供自己的预填充计时，因此窗口使用本插件时钟：第一次调用用回合首字延迟，之后从一次调用的用量到下一次调用的首令牌。在本地服务器上这近似读取提示词；托管服务商的窗口还包含排队和网络，所以这里只能视为下限。只有一个模型调用读取一个提示词的窗口才会显示速率；缓存无需计算便恢复的提示词会显示为缓存加载，这是内存速度而非模型速度。", "Beta. Paseo reports no prefill timing of its own, so the windows are this plugin's own clock. Queueing and network mean every number in this group is a floor on hosted providers. Only a window that is one model call reading one prompt gets a rate; cache-restored prompts are reported as cache load.")}
        >
          <SettingsCard>
            <SettingsSwitch
              label={t("显示提示词处理速度（测试版）", "Show prompt processing speed (beta)")}
              hint={t("在回合弹窗中添加模型实际计算的提示词令牌速率、缓存承载提示词时的缓存加载行，以及后续调用的汇总速率。关闭后任何地方都不显示提示词速率。", "Adds prompt tok/s, cache-load details, and a pooled rate to the turn popover. Off prints no prompt rate anywhere.")}
              value={values.promptSpeed}
              onValueChange={(v) => save({ promptSpeed: v })}
            />
            {values.promptSpeed ? (
              <>
                <SettingsInput
                  label={t("不合理提示词速率（令牌/秒）", "Implausible prompt rate (tok/s)")}
                  hint={t("超过此值的提示词窗口通常表示排队或提示词误读，而不是模型计算，因此不显示数字。提示词处理远快于解码，缓存读取还会更快。", "A prompt window faster than this usually measures queueing or a misread prompt, so it is refused a number. Prompt processing runs far above decode rates, and cache reads can be faster still.")}
                  initialValue={String(values.maxPlausiblePrefillTokPerSec)}
                  placeholder="200000"
                  onChangeText={setPrefillRateDraft}
                />
                <SettingsAction
                  label={t("应用", "Apply")}
                  actionLabel={t("应用上限", "Apply limit")}
                  onPress={() => {
                    const parsed = Number.parseInt(prefillRateDraft, 10);
                    if (Number.isFinite(parsed) && parsed >= 1000 && parsed <= 2000000) {
                      save({ maxPlausiblePrefillTokPerSec: parsed });
                    }
                  }}
                />
              </>
            ) : null}
            {settings.saveError ? <Text style={error}>{settings.saveError}</Text> : null}
          </SettingsCard>
        </SettingsSection>
        <SettingsSection
          title={t("诊断", "Diagnostics")}
          info={t("弹窗中的每个数字都是推导值。诊断模式改为显示输入：收到的用量载荷、每个差值使用的基线，以及回合内部互相矛盾时的警告。scripts/verify-against-db.mjs 会将其与服务商记录比对。", "Every number in the popover is derived. Diagnostics shows the usage payloads, baselines, and red flags where the turn's own numbers cannot hold at once.")}
        >
          <SettingsCard>
            <SettingsSwitch
              label={t("在弹窗中显示用量跟踪", "Usage trace in the popover")}
              hint={t("添加原始载荷行、每个步骤背后的调用数，并提供验证脚本导出。关闭时不产生开销，也不会改变测量。", "Adds raw payload lines, the call count behind each step, and an export for the verification script.")}
              value={values.diagnostics}
              onValueChange={(v) => save({ diagnostics: v })}
            />
          </SettingsCard>
        </SettingsSection>
        <SettingsSection title={t("校准", "Calibration")} info={t("根据真实用量按模型学习：每个输出令牌的字符数，按 0.7/0.3 混合，并限制在 2..8。", "Learned per model from real usage: chars per output token, blended 0.7/0.3 and clamped to 2..8.")}>
          <SettingsCard>
            {calibration.length === 0 ? (
              <Text style={muted}>{t("尚无测量结果。请在启用用量报告后完成一个回合。", "No measurements yet. Finish a turn with usage enabled.")}</Text>
            ) : (
              calibration.map(([model, cpt]) => (
                <View key={model} style={{ flexDirection: "row", justifyContent: "space-between", gap: 12 }}>
                  <Text style={muted} numberOfLines={1}>
                    {model}
                  </Text>
                  <Text style={label}>{cpt.toFixed(2)} {t("字符/令牌", "chars/tok")}</Text>
                </View>
              ))
            )}
          </SettingsCard>
        </SettingsSection>
      </View>
    );
  };
}
