# turn-speed — live token-rate meter for Paseo agents

A composer pill per agent that shows how fast the model is actually decoding:
`⚡ 138 tok/s` while a turn runs, `⏸ 43 tok/s` while it waits for your answer or
for a tool to return, `12.4 tok/s · 2 sub` while subagents do the heavy lifting,
and the final rate once the turn ends — with a popover breakdown
(prefill/TTFT, prompt processing tok/s as a beta option, in/out tokens, prompt
cache hit rate, steps, tool time, user wait, per-subagent rates, context
occupancy). Numbers measured from real provider usage are exact; before
the first usage event they are character estimates marked with `≈`. For
reasoning models whose provider subtracts thinking from the reported output
(measured on OpenCode + local models via oMLX), the thinking tokens are
estimated from the streamed reasoning text and shown as a separate
`thinking ≈` line, so rates cover all generated tokens instead of only the
visible answer.

## Install

```bash
paseo plugin add github:Drenalol/paseo-turn-speed
# or, from npm:
paseo plugin add npm:paseo-turn-speed
```

Then open Settings → Plugins → Turn speed to tune it. See
[Requirements](#requirements) for the one provider setting that makes the
numbers exact.

## Screenshots

Desktop — the composer pill while a turn decodes, and the paused variant
(the model is waiting for your answer):

<img src="images/desktop-pill-live.png" alt="Live pill: 74.4 tok/s" width="200"> <img src="images/desktop-pill-waiting.png" alt="Waiting pill: 43.6 tok/s" width="200">

The popover behind the pill — decode and whole-turn rates, prefill/TTFT,
token totals, steps, tool time and context occupancy. A plugin popover gets a
box 440 points tall and no scrolling from the host, so everything under the
headline rate scrolls:

<img src="images/desktop-popover.png" alt="Turn breakdown popover" width="420">

The same popover on mobile, with the `pill shows` basis chips:

<img src="images/mobile-popover.png" alt="Mobile popover" width="300">

## How this differs from Paseo's own turn stats

Paseo [0.17.2](https://paseo.sh/changelog#release-0.17.2) added a stats icon to a
completed turn's footer ([#10496](https://github.com/getpaseo/paseo/pull/10496)):
the provider's own rows for that turn, plus session rows in the context-window
popover. It answers *what did that turn cost*; this plugin answers *what is it
doing right now*, so both can stay on and neither hides the other.

| | Paseo turn stats | turn-speed |
| --- | --- | --- |
| When | after the turn ends | while it runs, and after |
| Source | the daemon re-reading the provider's stored history | the events the client already receives |
| Rate | one `Response` number: the last reply's stream, prefill excluded, and no row at all when the final step ran a tool | every step of the turn pooled into `decode`, a `live` window over the last seconds, and a whole-turn basis to choose from |
| Thinking | exact where the provider reports reasoning separately | estimated from the streamed reasoning text and marked `≈`, for providers that subtract it from `output` |
| Pauses | not tracked | the pill turns ⏸ while a tool runs or the model waits for you; delegation and user waits leave both rates |
| Subagents | none | `· N sub` on the pill, per-subagent rates and a team total in the popover |
| Providers | Claude, OpenCode v2, Pi, Oh My Pi; Codex, ACP and plugin providers report a model row only | any provider that streams text, plugin providers included |

Where the two measure the same window they agree: on a measured OpenCode turn
Paseo printed `Whole turn ~33 tok/s` against the pill's `34.0` (theirs uses
measured tokens, ours character estimates until the first usage event lands, so
`≈`). Where they disagree they describe different windows, not a different
model: Paseo's `Response` is the fastest window of the turn (the final reply,
between its first token and the end of its stream), while our `decode` averages
every step including tool-argument generation and stalls, so the first is
usually the higher number.

## Requirements

- Paseo **0.21.0+** (daemon and app). A 0.21 host hands a plugin popover a raw
  bounded canvas ([getpaseo/paseo#12088](https://github.com/getpaseo/paseo/pull/12088)),
  which is what this plugin's inset and its scrolling body are written against;
  on an older host both would double the inset the host still adds and nest
  inside its scroll wrapper, so 1.5.0 is the last release that installs below 0.21.
- Node.js with npm on the daemon host (for the one-time `npm install` here; Paseo itself
  needs no npm to run the plugin).

## Make it work

```bash
cd /path/to/paseo-turn-speed
npm install                  # dev dependencies for typechecking only
npm run typecheck
paseo plugin install "$(pwd)"
paseo plugin reload turn-speed   # after every source edit
paseo plugin logs turn-speed
```

Then open the Paseo app: every agent with a workspace gets a pill in the composer
track (next to Tasks/Subagents). Settings → Plugins → Turn speed holds the options.

### The one setting that decides accuracy: `includeUsage`

The plugin reads real token counts from the `usage` the provider reports. For
OpenCode-backed models (including local MLX servers) the provider only forwards
usage when it is enabled in the OpenCode config, e.g. in `opencode.json`:

```json
{
  "provider": {
    "mlx": {
      "options": { "includeUsage": true }
    }
  }
}
```

Without it the plugin still works: every number is estimated from streamed
characters (`≈`) and the popover shows a hint about this setting.

Also useful: a `limit.context` value for the model (the model catalog or the
provider config) — it feeds the `context 34k / 131k` line in the popover.

## How the numbers are computed

- **TTFT / prefill** — from turn start to the first streamed character. Always a
  duration; the only number derived from it is the beta prompt rate below.
- **prompt processing tok/s (beta)** — off by default, and off is the honest
  default: Paseo reports no prefill timing of its own (`AgentUsage` is six
  counters and its schema strips whatever a provider adds), so every window here
  is this plugin's own clock and its denominator also holds queueing and network
  — prompt throughput on a local server, a floor on a hosted one, which is what
  the popover says under the rows. The rate divides only the tokens the model had
  to compute, `prompt − cache reads`, and that numerator depends on the counter
  shape the plugin infers: a turn whose own numbers disprove the configured shape
  gets no rate at all, cache writes stay out of it because Paseo reports none,
  and a turn that can prove neither shape — cache reads small enough to have been
  inside the prompt counter, which is how a cache-cold call of a disjoint provider
  looks too — prints a line saying the rate is the smaller of the two readings. A window refuses the number rather than printing a divisible one: under
  150 ms has no rate resolution, under 300 computed tokens measures the queue,
  above the prompt cap the prompt was misread, and a window that is not exactly
  one model call reading one prompt — one usage payload closing several calls, or
  a payload that closed no step — measures no call. A prompt the cache carried is
  reported as `cache load` tok/s on its own row, because that is how fast memory
  or storage handed a prompt back rather than how fast a model reads one; a sliver
  of warm prefix inside a long wait is not a cache load either. Calls after the
  first use the meter's parked windows (tools and waits already removed), pooled
  by tokens rather than averaged. With the option off, the `prefill / TTFT` row
  is a duration plus what the cache served and prints no prompt rate at all: the
  rate it used to print divided the whole prompt by TTFT, which read 75k tok/s on
  a turn whose prompt the cache had already seen.
- **decode tok/s** — output tokens from usage deltas divided by decode windows
  only: the stretches in which the model was generating. Tool calls, user waits,
  delegation to subagents, thinking pauses longer than 2 s, and the prefill of
  the next model call are excluded. This is why the pill shows ~139 tok/s on
  short answers instead of 6. Parking tool calls matters because providers
  report a step's usage *after* the call the step asked for: measured on a real
  turn, a 20 s `sleep` inside a step window printed 2.3 tok/s for 2.2 s of
  actual decoding, and a parent waiting on a subagent printed 0.17 tok/s over a
  20 minute window.
  A window that is still open stops at the last streamed character plus one 2 s
  text gap rather than running to now: a step that generates nothing is not
  decoding, so a stretch the meter cannot see — a request whose event was lost,
  a call the host never reported — cannot drain the average (measured: 0.28
  tok/s on a turn left sitting on a prompt for a few minutes, 37 tok/s for the
  same turn with the window held at the last character). Both rates therefore
  step *up* at the moment a wait closes: the parked seconds leave the
  denominator while the tokens the model had already produced stay in it.
- **Whole-turn tok/s** — optional alternative basis in settings: tokens over
  turn time minus everything the agent was not generating for — blocked on you,
  delegated to subagents, or waiting on a tool. It stays at or below the decode
  rate because it still pays for what the meter cannot attribute (the tail of
  argument generation, an unobserved stall).
- **Tool calls** — while a call is open (shell, edit, fetch, …) the model
  produces nothing, so the interval is subtracted from both rates and shown as
  a `tool time` row; the pill switches to ⏸ with a `· tool` suffix, because the
  number on screen is the last decoded rate rather than a live one. Intervals
  come from the host's running → terminal item transitions, so concurrent calls
  share one stretch and a lost terminal item parks the turn until the turn ends
  (the same exposure a permission wait has). Subagent calls are deliberately not
  in this set: they park the parent as delegation, and parking them twice would
  subtract the same seconds from both rates.
- **Steps · gaps** — the `gaps` figure is the wall time between steps that no
  window claimed. With tool calls parked it holds only what is genuinely
  unattributed: the argument tail, a prefill the provider did not report.
  With Diagnostics on, the popover also separates the two token refusals: work
  whose window had no rate resolution (`unmeasured`) and bursts that no window
  could have decoded at the plausibility cap (`refused`, in no total and no rate).
- **Waiting for you** — when the model asks a question or waits for a permission
  or plan approval it is asleep until you answer. Those intervals are taken from
  the provider's permission/question requests (and restored from agent snapshots
  after reloads and reconnects), and are removed from decode windows and the
  whole-turn rate. `turn time` stays wall-clock; the popover shows a separate
  `waiting for you` row and the pill switches to a ⏸ icon meanwhile.
  While a request waits, the daemon sends no further agent update at all
  (measured: 13 minutes with `updatedAt` frozen), so the request the plugin
  happened to miss is not repeated: the pause is therefore derived from the set
  of open requests and re-derived from every agent snapshot, which is what
  brings it back after a plugin reload or a subscription gap. Every transition
  is logged as `turn-speed: wait on/off` and `turn-speed: snapshot … requests`.
- **Delegation to subagents** — while the agent's work runs in subagents, the
  parent's own model produces nothing, so that stretch is removed from both of
  its rates like a user wait. A subagent's reply reaching the parent is
  a tool result: it lands in the parent's *input* tokens (`in`/`cached`),
  never in its output. Delegation is detected from the parent's timeline
  (`sub_agent` tool details where the provider reports them, and the
  normalized `subagent` tool calls Paseo emits for provider subagents such as
  OpenCode's Task) and from linked Paseo child agents. The parent's pill grows
  a `· N sub` badge and its accessible title carries the team rate. For
  linked Paseo children the popover also lists each subagent with its own
  live rate and tokens plus a `team` total; for provider subagents only the
  running count and delegated time are knowable (see Known limitations).
  Each linked subagent still gets its own pill in its own composer.
- **Prompt cache hit rate** — `cacheRead / (newInput + cacheWrite + cacheRead)`
  per model call, summed over the turn. The numerator is the prompt the model
  did not have to recompute; the denominator is the whole prompt, so cache
  writes count against the rate — they are tokens the model had to process even
  though they missed the cache. Providers disagree on whether their prompt
  counter already contains the cache reads, and a single call cannot tell the
  two shapes apart (a large uncached prompt and a small cache read are the same
  pair of numbers), so the shape is inferred once per turn: a call whose cache
  reads exceed its prompt counter is only possible with disjoint counters, and
  it decides for every call of that turn. One shape per turn is also what keeps
  `in + cacheWrite + cached` equal to the reported prompt total; a cache-cold
  call judged on its own pulled its cache reads out of the denominator, which is
  the case `client/meter.test.ts` pins (61% printed as 86%). Settings can force
  either shape. Shown in the popover, and as `· 86%` in the pill label when
  enabled in settings (whole floored percents — see Known limitations).

  OpenAI-compatible providers fold cache reads into the prompt counter and
  Anthropic-style ones (Claude, OpenCode) report them on top of it; Settings →
  Turn speed → Prompt cache pins either shape when a provider confuses the
  inference.

  Paseo's `AgentUsage` exposes only `inputTokens` and `cachedInputTokens`, with
  no cache-write counter, so the `cacheWrite` term is always `0` today and the
  formula collapses to `cacheRead / (newInput + cacheRead)`. For an
  Anthropic-backed model whose TTL cache is being rebuilt mid-turn the reported
  rate will therefore read high by the size of the rebuild. The term is already
  plumbed through (`UsageSnapshot.cacheWrite` → `StepRecord.cacheWriteTokens`),
  so a protocol field is a one-line change to the client's usage mapper.
- **Live number inside a model call** — real tokens only arrive at the end of a
  call, so the live value estimates tokens from characters over a 1/2/5 s
  smoothing window and is marked `≈` until the call's usage lands. The window
  never reaches across a parked stretch: a user wait, a delegation and a tool
  call all end it, because the tokens a provider reports when the wait closes
  were generated before it, and dividing them by the milliseconds after it
  reads as a burst (measured: 300 tokens landing one instant after a tool
  return printed 283 tok/s while the model streamed near 100). So after a wait
  the live value goes quiet for one window and the pill shows the decode-window
  average until text is streaming again.
- **Implausible rates are dropped** — a step implying a decode faster than the
  configured limit (default 400 tok/s) cannot have happened on your hardware;
  it is almost always the previous (interrupted) message's usage arriving late.
  Such deltas are absorbed into the baseline instead of inflating the rate, and
  a note lands in the app log (`turn-speed: step dropped as implausible`).
- **Auto-calibration** — at every step end the observed `chars/token` ratio for
  the model is blended into a stored per-model calibration (EMA 0.7/0.3, clamped
  to 2..8, persisted in plugin settings). Samples dominated by tool-call arguments
  (far fewer visible chars than the step's output tokens) are rejected, so tool
  runs do not drag the ratio down. After 2–3 steps the live estimate tracks the
  real one closely. Settings → Turn speed shows and can override it.
- **Thinking estimate has its own ratio** — reasoning prose encodes ~3.7
  characters per token (measured against per-step reasoning-token ground truth),
  so `thinking ≈` divides streamed reasoning characters by that instead of the
  visible-text calibration.
- **The exclusion verdict belongs to its model — and is remembered** — detecting
  that a provider subtracts thinking from `output` is a property of the model
  behind the agent, so it is stored per model next to the chars/token
  calibration. Switching to another model swaps in that model's own verdict, or
  leaves it unknown if nothing was recorded for it; a provider config change
  under the same model (thinking suddenly inside `output`) is caught after
  three consecutive contradicting steps, and heavy-thinking evidence re-arms it
  the next step. Forgetting the verdict was measured: the first turn of a fresh
  session lost 67 of the 473 output tokens it reported, printed a rate 14% below
  the band's floor, and read `≈ live` 43% high because the reasoning characters
  stayed in the denominator.

  Caveats: providers that never send usage cannot be judged at all (there is
  nothing to compare the reasoning text against), and for them a reasoning
  block delivered in one bulk after the answer text started is deliberately
  left out of the character estimate — a bulk tells when it arrived, not how
  long it took to generate. Such turns can be undercounted, and the diagnostics
  say so rather than printing the low number quietly.
- **A usage payload with no baseline is read as a baseline** — every token number
  comes from subtracting the counters seen last time, so the first payload after
  an attach that never saw the counters subtracts them from zero. On a long
  OpenCode session that difference is the whole session: replaying a real 12-call
  window through this plugin's own meter put 54k tokens into a turn that
  generated 5.9k, and its whole-turn rate read 632 tok/s where the calls
  themselves measured 64–80 tok/s (see [Diagnostics](#diagnostics)). Such a
  payload now credits nothing: it becomes the baseline, the turn counts as partly
  observed (so no whole-turn rate is claimed), and the next payload's difference
  is real work because provider counters only move forward. `delta()` treats a
  counter that went down the same way, for the same reason: a restarted counter
  has no previous value to subtract.
- **A burst no window could decode is refused, not averaged** — an implied rate
  above the plausibility cap means the tokens cannot belong to the window the
  plugin watched: an interrupted message's usage landing inside the next turn, or
  session history in a payload nobody seeded. Those tokens go to a separate
  `refused` counter, out of every total and rate, including the live number that
  samples tokens as it goes. A window merely too short to resolve a rate
  (`< 100 ms`) holds this turn's real work, so its tokens stay in the totals as
  `unmeasured`. The two refusals are counted, logged and displayed apart: only
  one of them means the meter was handed someone else's tokens.
- **One call cannot prompt more than its context** — a payload claiming 31M cache
  reads against the 164k context it reports summed two calls' counters or carried
  history, so the excess is refused and the step's prompt and cache figures cover
  one context window. The claim itself stays in the trace: refusing part of a
  number is not a reason to hide it.

## Diagnostics

Settings → Plugins → Turn speed → **Diagnostics** keeps a trace of every raw
usage payload the plugin was given for the last 80 updates (counters as they
arrived, what was subtracted from them, the difference, and the window it was
charged against). The turn popover then shows, per turn: how many payloads
arrived and how they were accounted, the largest single step with its prompt
size, how many model calls hid behind each usage payload, and red flags for the
mistakes that were actually measured —

- a payload that arrived with no baseline and was read as one (the first since
  the plugin attached to this agent, or one that landed while no turn ran) —
  nothing it claimed is in the totals, and the turn's numbers start there;
- a step whose prompt exceeded the model's context, which no provider can report
  and only a sum of counters can produce, and the payloads whose claim was cut
  down to one context window;
- one payload closing several assistant messages, meaning its rate is a group
  average over calls rather than a decode speed;
- a thinking estimate larger than the output the provider counted for the turn,
  and reasoning characters the turn never received any tokens for because the
  model's thinking verdict is still unknown;
- decode and live disagreeing by more than 1.8× while the live number is the
  lower one — the character stream cannot lie about how fast it arrived.

The popover also exports the whole trace as one line of JSON (`↳ export trace`),
and with Diagnostics on every finished turn writes the same line to the plugin's
log — for the desktop client that is the app log, which is how you read the
numbers without a phone in hand:

```bash
npm run verify:db -- --latest --replay          # ground truth + replay of the meter
npm run verify:db -- --session ses_x --trace turn.json
# the script takes the log itself and uses its last turn
npm run verify:db -- --session ses_x --trace ~/Library/Logs/Paseo/main.log
grep -o 'turn-speed: \(trace\|audit\).*' ~/.paseo/daemon.log | tail   # server-side host
```

An exported trace names its own turn, so the script windows the database rows by
that turn rather than by a wall-clock guess, and clamps to `seededFrom` when the
plugin joined a turn in progress: calls the plugin never saw are not compared
against its totals.

The report states a band rather than a number, because that is what the rows
prove: `output + reasoning` tokens over the whole span of the model's calls is
the floor (prefill, queueing and tool runs all stay in the denominator), and the
same tokens over only the seconds its reasoning blocks provably streamed is the
ceiling. Any pill reading above the ceiling is not a difference of method.
`--replay` then feeds the plugin's real reducer the same payload shapes a host
can deliver (session-cumulative counters, per-call counters, and an attach with
no baseline) and prints what the pill would have shown for each, so a wrong rate
becomes reproducible in one command instead of waiting for a live turn.

For reference, one local Qwen-class model on Apple Silicon measured **53–95
tok/s** decode across turns (band per turn), with reasoning streaming at
105–180 chars/s and 3.8–4.1 reasoning characters per reasoning token. Three
separate things were found to move the pill's number, each measured against
these rows:

- a usage payload arriving before the plugin had seen the provider's counters
  subtracted them from zero, and the session's whole history entered the turn:
  9x the tokens, 89x the prompt and cache reads of a real 12-call window;
- a model identity the plugin had just attached to had no exclusion verdict, so
  the first turn of a fresh session lost its reasoning tokens outright (measured:
  67 of 473, the rate 14% short and below the floor of the band);
- the live number converts characters with the learned chars/token ratio, which
  tracks the kind of text being written: 5.0 characters per token on Russian
  prose against a stored 3.29 read the live rate 43% high. The streaming speed it
  measures is real; the token count it infers inherits the calibration.

The first two are what the accounting guards above close, and `--replay`'s
`no-baseline` variant is their regression test: it now undercounts the turn it
cannot see instead of printing the session's history as a speed. The third is a
property of character-based estimation and stays visible as `≈` — no guard makes
a token count out of characters more accurate than the text being written.

Once a turn is observed from its start, the same comparison puts the decode
window within 0.83–1.00x of the provable streaming time and the turn's token
total within 0.97x of what the provider recorded — the arithmetic is right, the
inputs it was handed are what lie.

## Settings (Settings → Plugins → Turn speed)

| Option | Default | Effect |
| --- | --- | --- |
| Show pills for idle agents | off | otherwise pills appear only around observed turns |
| Speed basis | Live decode | what the pill shows: live estimate, decode-window average, or whole-turn rate |
| Token format | 1.2k | compact or grouped digits |
| Cache hit rate in the pill | off | append `· 86%` to the pill (whole percents, floored); the popover always shows the row |
| Cache read accounting | Auto | whether the provider reports cache reads inside or on top of the prompt counter |
| Live smoothing window | 2 s | averaging window of the live tok/s |
| Manual chars per token | off (auto-calibrated) | override the live character estimate |
| Implausible rate limit | 400 tok/s | steps implying a faster decode are dropped as misattributed usage; no pill ever shows a rate above the limit |
| Prompt processing speed (beta) | off | prompt tok/s over the tokens the model had to compute, a `cache load` tok/s row when the cache carried the prompt, and a rate pooled over the turn's later calls — all floors where queueing is real; off prints no prompt rate anywhere |
| Implausible prompt rate limit | 200 000 tok/s | prompt windows implying a faster rate are refused a number — a warm cache is legitimately read far above any decode rate |
| Diagnostics | off | keep the raw usage payloads of the last 80 updates and audit the turn against them (see [Diagnostics](#diagnostics)) |

## Development

```bash
npm run verify      # typecheck + unit tests + client-bundle check
npm run verify:db -- --latest --replay   # what the pill said vs what the provider recorded
paseo plugin reload turn-speed
paseo plugin ls     # status of every installed plugin
```

Releasing a new version (npm + registry flow, with the gotchas): see
[RELEASE.md](RELEASE.md).

`npm run check:client` compiles the client entry with the same options Paseo's
compiler uses and rejects output the mobile app's JS engine (Hermes) cannot
parse — notably anonymous class expressions, which is exactly what a `class`
becomes after bundling. Client code therefore uses closure factories instead of
classes. With a `hermes` binary available, `HERMES_BIN=/path/to/hermes npm run
check:client` runs the real Hermes syntax check too.

## Known limitations

- **The pill has 89 px of text and chooses what to spend them on.** Paseo caps a
  plugin's composer pill at `maxWidth: 160`; the border, padding, icon and
  popover chevron take 70.4 px of that, and a label asking for more is not
  shortened but ellipsized — the old cache badge arrived as `≈70.0 tok/s · …`.
  So the pill prints the rate in whole tok/s and the cache hit rate in whole
  floored percents, and pays for at most one badge: it composes
  `rate → failed/canceled → cache → tool → N sub` in that order and drops (never
  truncates) whatever `client/format.ts` measures as too wide, tightening the
  separator first (`· 81%` at a two-digit rate, `·81%` at `≈9.9 tok/s`, nothing
  at `≈400 tok/s`). Widths are measured in Chromium at the host's 12px
  `system-ui`, not counted in characters: `failed` is 31 px whole and 38 px
  summed, and at this budget that difference is the badge. A state whose word
  does not fit is carried by the icon (`CircleAlert`, `CircleSlash`) — the word
  is what gets lost, never the state. The popover always carries everything, and
  so does the hover tooltip where the host enables one (mobile pills have none).
- Providers that subtract thinking from the reported `output` (OpenCode + local
  reasoning models) get thinking tokens only as an estimate (`thinking ≈`):
  real per-step reasoning counts never reach the plugin API. Upstream request
  — your upvote helps:
  [getpaseo/paseo#7863](https://github.com/getpaseo/paseo/discussions/7863).
- Usage arrives via agent snapshots, so step boundaries are as fine as the
  provider's per-call usage updates. Providers without usage at all stay `≈`.
- The plugin only counts what it watches live: after a reload or a reconnect the
  interrupted turn is not reconstructed (final `lastUsage` still gives totals).
  Such a turn is marked `partial`: its `turn time` stays the real one (the
  daemon's turn boundary), while `steps`, `tokens` and `cache hit` cover only
  the watched stretch, so the popover shows `observed 1m10s of 8m57s` and hides
  `whole turn` and `prefill / TTFT` rather than dividing a partial token count
  by the whole turn.
- Subagent turns get their own pills; the parent's numbers stay its own and
  subagent *tokens* are never added to them — delegation time is excluded and
  team rates are shown alongside, not merged. Paseo-native (delegated) agents
  are linked through their `paseo.parent-agent-id` label, so they get the full
  per-child breakdown. Provider subagents (e.g. OpenCode Task calls) do not
  appear as Paseo agents and their token stream is not reachable from the
  plugin API, so for them the badge, the `delegated` time and the rate
  correction work, but the per-child token breakdown stays empty
  (verified on Paseo 0.12 + OpenCode).
- The cache hit rate is only as good as the provider's cache counters: without
  `cachedInputTokens` the popover hides the row, and providers that report a
  `cached` counter with a different meaning (some sum cache writes into it)
  will read higher than the true hit rate.
- No provider reports a prefill duration and nothing of the sort reaches a
  plugin: `AgentUsage` is six counters whose schema drops unknown keys, so
  every prompt-processing number is inferred — exact tokens over a window this
  plugin timed, which also holds queueing and network. An upstream
  `promptEvalMs` or `firstTokenAt` would turn the beta into a measurement;
  until then the option ships off, and the popover says which of its numbers is
  a floor.
- Cache **writes** are not reported by Paseo's usage payload at all, so a turn
  that rebuilds an Anthropic TTL cache reads as a higher hit rate than it
  really was: the denominator is missing those tokens. See
  [Prompt cache hit rate](#how-the-numbers-are-computed) for the exact formula
  and the plumbing already in place for when the protocol gains the field.
- Usage that arrives late from a previous turn (typically after an interrupted
  message) is dropped by the plausibility guard, and a delta whose window is
  too short to resolve a rate (measured: 3 tokens over 8 ms, which would read
  as 375 tok/s) is kept in the totals without one — so a turn's token totals can
  be slightly low; rates stay honest.
- A tool call that was already running when the plugin attached is not parked:
  its `running` item predates the subscription, and timeline items carry no
  start timestamp to reconstruct it from. That stretch is charged to the turn
  rather than guessed away. A permission request in the same position is
  recoverable, because the agent snapshot carries the open requests — but only
  once a snapshot arrives: while a request waits, the daemon is silent.
- After any parked stretch the live number needs a fresh smoothing window before
  it appears again, so for up to 2 s after a tool call or an answer the pill
  leads with the decode-window average instead of a live rate. That is the
  deliberate cost of never dividing a wait's tokens by the milliseconds after it.
- Every closed and dropped step is logged to the app log
  (`~/Library/Logs/Paseo/main.log`, prefix `turn-speed:`) if you want to audit
  where a number came from.
