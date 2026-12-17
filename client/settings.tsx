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
      return <Text style={[muted, pad]}>Loading settings…</Text>;
    }
    if (settings.status === "error" || settings.status === "invalid") {
      return (
        <View style={{ gap: 12, ...pad }}>
          <Text style={error}>{settings.error}</Text>
          <SettingsAction
            label="Retry"
            actionLabel="Reload settings"
            onPress={() => void settings.reload()}
          />
        </View>
      );
    }

    const values = settings.values;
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
        <SettingsSection title="Pill">
          <SettingsCard>
            <SettingsSwitch
              label="Show pills for idle agents"
              hint="Off keeps the composer track clean: pills appear only while a turn runs or right after it."
              value={values.showIdlePills}
              onValueChange={(v) => save({ showIdlePills: v })}
            />
            <SettingsSelect
              label="Speed basis"
              hint="Live estimates the running call and falls back to decode windows; Decode averages decode windows only; Whole turn divides tokens by turn time (user waits excluded)."
              value={values.numerator}
              options={[
                { label: "Live decode (default)", value: "live" },
                { label: "Decode windows", value: "decode" },
                { label: "Whole turn", value: "turn" },
              ]}
              onValueChange={(v) => save({ numerator: v })}
            />
            <SettingsSwitch
              label="Show cache hit rate in the pill"
              hint="Appends the turn's prompt cache hit rate to the composer pill as `· 86%` — whole percents, because Paseo caps a plugin pill at 160px of text. The popover always shows the row; the pill drops the badge when the rate leaves no room."
              value={values.showCacheInPill}
              onValueChange={(v) => save({ showCacheInPill: v })}
            />
            <SettingsSelect
              label="Token format"
              value={values.tokenFormat}
              options={[
                { label: "Compact (1.2k)", value: "compact" },
                { label: "Grouped (1 240)", value: "plain" },
              ]}
              onValueChange={(v) => save({ tokenFormat: v })}
            />
          </SettingsCard>
        </SettingsSection>
        <SettingsSection title="Live estimate">
          <SettingsCard>
            <SettingsSelect
              label="Live smoothing window"
              hint="Tok/s is averaged over this window while a model call streams."
              value={String(values.liveWindowSec)}
              options={[
                { label: "1 second", value: "1" },
                { label: "2 seconds", value: "2" },
                { label: "5 seconds", value: "5" },
              ]}
              onValueChange={(v) => save({ liveWindowSec: Number(v) as 1 | 2 | 5 })}
            />
            <SettingsSwitch
              label="Manual chars per token"
              hint="Overrides auto-calibration for the live token estimate. Calibration keeps learning in the background."
              value={manualOn}
              onValueChange={(v) => save({ manualCharsPerToken: v ? (values.manualCharsPerToken ?? 3.6) : null })}
            />
            {manualOn ? (
              <SettingsInput
                label="Chars per token"
                hint="Typical values: 3–4 for English, 5–6 for Cyrillic text."
                initialValue={String(values.manualCharsPerToken ?? 3.6)}
                placeholder="3.6"
                onChangeText={setManualDraft}
              />
            ) : null}
            {manualOn ? (
              <SettingsAction
                label="Apply"
                actionLabel="Apply value"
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
        <SettingsSection title="Accuracy guard">
          <SettingsCard>
            <SettingsInput
              label="Implausible rate limit (tok/s)"
              hint="A step implying a faster decode than this is treated as late usage from a previous message and dropped from the turn instead of inflating the rate."
              initialValue={String(values.maxPlausibleTokPerSec)}
              placeholder="400"
              onChangeText={setRateDraft}
            />
            <SettingsAction
              label="Apply"
              actionLabel="Apply limit"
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
          title="Prompt cache"
          info="Hit rate = cache reads / (new input + cache writes + cache reads), summed over the turn's model calls. Paseo does not report cache writes, so that term is currently always 0."
        >
          <SettingsCard>
            <SettingsSelect
              label="How cache reads are reported"
              hint="Auto infers the shape from the turn: one call whose cache reads exceed its prompt can only mean separate counters, and it decides for every call. Claude and OpenCode report cache reads on top of the prompt; most OpenAI-compatible providers fold them in."
              value={values.cacheCounting}
              options={[
                { label: "Auto (default)", value: "auto" },
                { label: "Included in prompt (OpenAI-style)", value: "inclusive" },
                { label: "Separate from prompt (Anthropic-style)", value: "separate" },
              ]}
              onValueChange={(v) => save({ cacheCounting: v })}
            />
          </SettingsCard>
        </SettingsSection>
        <SettingsSection
          title="Prompt processing speed"
          info="Beta. Paseo reports no prefill timing of its own, so the windows are this plugin's own clock: the turn's TTFT for the first call, then from one call's usage to the next call's first token. On a local server that is a prompt being read; on a hosted one the same window also holds queueing and network, which is why every number in this group is a floor. Only a window that is one model call reading one prompt gets a rate — and a prompt the cache restored without computing it is reported as cache load, which is a memory figure rather than a model one."
        >
          <SettingsCard>
            <SettingsSwitch
              label="Show prompt processing speed (beta)"
              hint="Adds to the turn popover: tok/s over the prompt tokens the model had to compute, a cache-load row when the cache carried the prompt, and a rate pooled over the turn's later calls. Off prints no prompt rate anywhere, including the one this row used to guess from the whole prompt."
              value={values.promptSpeed}
              onValueChange={(v) => save({ promptSpeed: v })}
            />
            {values.promptSpeed ? (
              <>
                <SettingsInput
                  label="Implausible prompt rate (tok/s)"
                  hint="A prompt window implying a faster rate than this measures a queue or a misread prompt rather than a model computing, so it is refused a number. Prompt processing runs far above decode rates, and a cache read above that again."
                  initialValue={String(values.maxPlausiblePrefillTokPerSec)}
                  placeholder="200000"
                  onChangeText={setPrefillRateDraft}
                />
                <SettingsAction
                  label="Apply"
                  actionLabel="Apply limit"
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
          title="Diagnostics"
          info="Every number in the popover is derived. Diagnostics shows the inputs instead: the usage payloads as they arrived, the baselines each difference was taken against, and the red flags where the turn's own numbers cannot hold at once. Read by scripts/verify-against-db.mjs against the provider's records."
        >
          <SettingsCard>
            <SettingsSwitch
              label="Usage trace in the popover"
              hint="Adds the raw payload lines, the call count behind each step, and an export for the verification script. Costs nothing when off, and changes no measurement."
              value={values.diagnostics}
              onValueChange={(v) => save({ diagnostics: v })}
            />
          </SettingsCard>
        </SettingsSection>
        <SettingsSection title="Calibration" info="Learned per model from real usage: chars per output token, blended 0.7/0.3 and clamped to 2..8.">
          <SettingsCard>
            {calibration.length === 0 ? (
              <Text style={muted}>No measurements yet. Finish a turn with usage enabled.</Text>
            ) : (
              calibration.map(([model, cpt]) => (
                <View key={model} style={{ flexDirection: "row", justifyContent: "space-between", gap: 12 }}>
                  <Text style={muted} numberOfLines={1}>
                    {model}
                  </Text>
                  <Text style={label}>{cpt.toFixed(2)} chars/tok</Text>
                </View>
              ))
            )}
          </SettingsCard>
        </SettingsSection>
      </View>
    );
  };
}
