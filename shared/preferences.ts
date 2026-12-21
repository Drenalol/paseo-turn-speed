import { defineSettings } from "@getpaseo/plugin";
import { z } from "zod";

/** User-facing options for the turn-speed plugin. */
export const preferences = defineSettings({
  id: "preferences",
  scope: "host",
  version: 1,
  schema: z.object({
    /** Interface language. Chinese is the default for new installations. */
    language: z.enum(["zh-CN", "en"]).default("zh-CN"),
    /** Smoothing window for the live tok/s number, in seconds. */
    liveWindowSec: z.union([z.literal(1), z.literal(2), z.literal(5)]).default(2),
    /** What the pill leads with, while running and after the turn. */
    numerator: z.enum(["live", "decode", "turn"]).default("live"),
    /** Keep pills visible for agents with no locally observed turn. */
    showIdlePills: z.boolean().default(false),
    /** Manual chars/token override for the live estimate; null means auto. */
    manualCharsPerToken: z.number().min(1).max(12).nullable().default(null),
    /** Token count rendering: 1.2k or 1 240. */
    tokenFormat: z.enum(["compact", "plain"]).default("compact"),
    /** Append the turn's prompt cache hit rate to the pill label. */
    showCacheInPill: z.boolean().default(false),
    /** How the provider reports cache reads relative to the prompt counter. */
    cacheCounting: z.enum(["auto", "inclusive", "separate"]).default("auto"),
    /** Prompt processing speed (beta): tok/s over the prompt tokens a model
     * call had to compute, cache-load tok/s beside it, and a pooled rate over
     * the turn's later calls. Off by default, because Paseo reports no
     * provider-side prefill timing: the window is this plugin's own clock, and
     * its denominator also holds queueing and network, so on a hosted provider
     * the number is a floor rather than a measurement. */
    promptSpeed: z.boolean().default(false),
    /** Show the raw usage payloads and the red-flag audit in the popover: what
     * the provider reported, what each difference bought, and which of the
     * turn's numbers cannot be true at the same time. */
    diagnostics: z.boolean().default(false),
    /** Usage steps implying a faster decode than this are misattributed
     * (late usage from a previous message) and get dropped from the turn. */
    maxPlausibleTokPerSec: z.number().int().min(50).max(100000).default(400),
    /** Prompt-processing windows implying a faster prompt rate than this
     * measure a queue or a misattributed prompt rather than a model computing,
     * so the window is refused a rate. Deliberately far above
     * `maxPlausibleTokPerSec`: a warm cache is legitimately read at tens of
     * thousands of tokens per second. */
    maxPlausiblePrefillTokPerSec: z.number().int().min(1000).max(2000000).default(200000),
  }),
});

export type Preferences = z.output<typeof preferences.schema>;

export const DEFAULT_PREFERENCES: Preferences = preferences.schema.parse({});

/** Machine-written document: what the plugin learned per model. */
export const meterState = defineSettings({
  id: "meter-state",
  scope: "host",
  version: 1,
  schema: z.object({
    /** model id -> chars per output token, clamped to 2..8. */
    calibration: z.record(z.string(), z.number().min(1).max(12)).default({}),
    /** model id -> whether that model keeps thinking out of `output`.
     * Without this the first turn after every reload measured the same model
     * as if its verdict had never been learned. */
    thinkingExcluded: z.record(z.string(), z.boolean()).default({}),
  }),
});

export type MeterStateDoc = z.output<typeof meterState.schema>;

export const DEFAULT_METER_STATE: MeterStateDoc = meterState.schema.parse({});
