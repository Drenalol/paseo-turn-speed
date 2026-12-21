# Turn speed

Turn speed adds a composer pill to each agent. It shows the current or final decode rate and opens a breakdown of prefill/TTFT, input and output tokens, prompt-cache hits, model-call steps, tool time, user waits, delegation, and context occupancy.

The plugin measures streamed decode windows separately from tool calls, user waits, delegation, and prompt processing. When a provider reports usage, the displayed token counts are exact. Otherwise the plugin estimates tokens from streamed characters, marks estimates with `≈`, and learns a chars-per-token ratio per model. Reasoning models that report thinking outside output are detected and shown separately.

The default interface language is Simplified Chinese. Settings > Plugins > Turn speed provides an English/Simplified Chinese selector, pill basis (live, decode-window, or whole-turn), smoothing window, token format, cache-hit badge, idle visibility, manual calibration, plausibility limits, prompt-processing beta, and diagnostics.

Prompt processing speed is optional. Paseo does not provide provider-side prefill timing, so the plugin's window also includes queueing and network time; the value is a lower bound on hosted providers. A rate is shown only when one window corresponds to one model call reading one prompt. Cache-served prompts are reported as cache load rather than model throughput.

The plugin observes turns live and does not reconstruct history from before activation or reload. Subagents keep their own pills. A parent excludes delegated time from its rates and shows running subagents; Paseo-native child agents also receive a per-agent and combined team breakdown. Subagent replies count as parent input tokens.

The plugin reads agent timeline events and usage snapshots supplied by Paseo. It does not send prompts or tool results to an external service, install software at runtime, or require accounts, tokens, or network access beyond the Paseo host.

Requires Paseo 0.21.0 or later.
