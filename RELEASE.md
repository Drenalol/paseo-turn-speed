# Release process

How to ship a new version of this plugin and keep the three listings in sync.

## Listings

| Where | Source of truth | How it updates |
| --- | --- | --- |
| GitHub | `main` + version tags | push |
| npm [`paseo-turn-speed`](https://www.npmjs.com/package/paseo-turn-speed) | `npm publish` | manual |
| Official [paseo.sh/plugins](https://paseo.sh/plugins) | npm artifact ([submission #475](https://github.com/getpaseo/plugins/issues/475), merged via PR #476) | a bot opens a bump PR and Paseo's maintainers merge it upstream — measured: 1.4.2 published 2026-11-25 05:00Z, its bump PR #3328 merged 23 h later. Not an action for us; until that merge the listing keeps resolving the previous pin |

Local development stays on the directory source (`paseo plugin install "$(pwd)"`);
public installs use `npm:paseo-turn-speed`. The listing's display metadata (icon,
media, name, description, overview) is read from the pinned artifact, so a
metadata-only change still ships as a release and appears once the bump PR merges.

## Cutting a release

1. Bump `version` in `package.json` (semver; the npm version is the update
   identity both registries track).
2. `npm run verify` (typecheck + unit tests + client-bundle check), and confirm
   every declared manifest asset ships:
   `npm pack --dry-run --ignore-scripts | grep -E "paseo-plugin.json|assets/"`.
3. `git commit` then `git tag vX.Y.Z`.
4. `git push origin main --follow-tags` — tags are lightweight, so also run
   `git push origin vX.Y.Z` (`--follow-tags` only pushes annotated tags).
5. Publish (see npm gotchas below): `npm publish`.
6. Wait for the staged publish to finish: `npm view paseo-turn-speed@latest version`
   returns `0.0.0-stage` for a couple of minutes, then the new version.
7. Smoke-test both install sources and remove the temporary instances:
   ```bash
   paseo plugin add npm:paseo-turn-speed --id turn-speed-smoke   # expect: running
   paseo plugin remove turn-speed-smoke
   paseo plugin add github:Drenalol/paseo-turn-speed --id turn-speed-smoke-git
   paseo plugin remove turn-speed-smoke-git
   ```
8. Once the bump PR merges, confirm the listing resolved the metadata from the
   new pin (`[None]` means the manifest field or the file inside the tarball is
   missing):
   ```bash
   curl -s https://plugins.paseo.sh/index.json | python3 -c 'import json,sys;print([p.get("icon") for p in json.load(sys.stdin)["plugins"] if p["id"]=="drenalol/turn-speed"])'
   ```

## npm gotchas (learned the hard way)

- **Publishing requires 2FA.** The account uses a passkey. The passkey CLI flow
  only exists in npm 11+; the npm first in `PATH` (`~/.local/bin/npm`, hermes
  bundle) is 10.9.8 and fails with `EOTP`. Use `/usr/local/bin/npm publish`.
- The web session in `~/.npmrc` expires; then `npm publish` fails with a
  misleading `404 PUT` (not 401) before any prompt appears. Check with
  `npm whoami` and refresh via `npm login --auth-type=web` first. Both login
  and publish print their own one-time URL (`/login/cli/…`, `/auth/cli/…`)
  that needs a browser passkey confirmation within minutes — in a
  non-interactive shell, drive each via `expect` and scrape the URL from the
  expect `log_file`.
- npm is deprecating 2FA-bypassing automation tokens for direct publishing
  (banner: "npm tokens that bypass 2FA are being restricted"), so per-release
  web confirmation is the expected future flow, not a regression.
- The publish command prints `https://www.npmjs.com/auth/cli/<id>` and waits for
  the browser passkey confirmation. The CLI session expires in minutes — open
  the link promptly. Without a TTY, wrap it in a PTY (`expect`) so the
  "Press ENTER to open in the browser..." prompt gets answered.

## Registry conventions

`paseo-plugin.json` carries `id`, `description`, `icon`, `requirements`. These
are official listing-metadata fields
([icons and screenshots](https://paseo.sh/docs/plugins/publishing#icons-and-screenshots))
and a manifest declaring them needs Paseo 0.11.0 or later — the manifest asks
for 0.21.0 since v1.5.1, for a different reason (the raw popover canvas).
History: paseo.cafe — the community registry this plugin was
listed on until it shut down — had a scanner that only allowed the keys `id`,
`description`, `requirements`, `build`, so the manifest was trimmed to that
allow-list; nothing trims it now.

`name` and `media` stay out of the manifest deliberately:

- The listing title comes from the humanized plugin id (`Turn Speed`), and a
  manifest `name` would replace that string literally.
- The record `plugins/drenalol/turn-speed.json` already carries `listing.media`
  with the three screenshots, and a `listing` override wins over the manifest
  **per field** — so manifest `media` would change nothing on the listing while
  forcing `images/` into the published package (+370 kB per install).

What `icon` requires:

- A package-relative PNG path, forward slashes, inside the plugin directory.
  SVG is not accepted.
- The file must be inside the published tarball. The registry turns the path
  into a URL pointing at the pinned version
  (`https://cdn.jsdelivr.net/npm/paseo-turn-speed@<version>/assets/icon.png`),
  so an icon missing from `files` becomes a broken listing image, not a
  missing one. `assets/` is in `files`, and the icon is already published with
  every release — declaring the field is all the listing was waiting for.
- A manifest change only reaches the listing through a new npm release: the
  registry reads metadata from the pinned tarball, and the bot's bump PR is
  what re-pins it.

Validation rules the registries enforce (worth keeping either way):

- `OVERVIEW.md` must not contain the strings `paseo plugin add`,
  `npm install`, `npm i` (registry docs belong in the README).
- The README keeps an `## Install` section and a `## Known limitations`
  section — the registries detect those headings and pull them into the
  listing — plus an `images/` folder for screenshots.

## History

- 2026-10-15 — v1.0.0 published; approved and merged in the official registry
  (PR getpaseo/plugins#476) the same day.
- v1.0.1 — manifest trimmed to the scanner allow-list; cafe admission passed
  after re-submission (paseo-cafe#380/#381 merged).
- 2026-10-23 — v1.1.0 published: subagent awareness (delegated-time exclusion,
  team badge, per-child popover via `paseo.parent-agent-id` labels). npm web
  session had expired — republished after `npm login --auth-type=web` plus a
  separate `/auth/cli/` confirmation for the publish itself (see gotchas).
  Registry bump PR is opened by the bot after the staged publish resolves;
  cafe re-scans automatically.
- 2026-10-25 — v1.2.0 published: thinking-token accounting (exclusion
  detection, reasoning-specific 3.7 chars/token estimate, per-model verdict
  with revocation rules), unattributed-token retention, open-step decode
  windows, plausibility-capped displayed rates. Same expired-session login
  flow as v1.1.0; both smoke installs passed.
- 2026-10-25 — v1.2.1 published (docs-only): README links the upstream
  `AgentUsage.reasoningTokens` request (getpaseo/paseo discussion #7863) from
  Known limitations, so registry listings carry the upvote target. Session
  still warm from v1.2.0; publish still required its own `/auth/cli/` passkey.
- 2026-11-02 — paseo.cafe shut down: community listing dropped from the
  release process and from the listings table; its scanner-specific manifest
  restrictions are kept only as history (see Registry conventions).
- 2026-11-02 — v1.3.0 published: prompt cache hit rate in the pill and
  popover (PR #1: `showCacheInPill` and `cacheCounting` preferences,
  auto/inclusive/separate detection), and turn-window reconciliation
  (PR #2: the clock anchors to the `turn_started` event timestamp, mid-turn
  attach seeds only after the subscription is ready, and a snapshot closes a
  turn whose terminal event was lost provisionally). Both PRs were external
  contributions; the combined tree verified at 98 tests.
- 2026-11-21 — v1.4.0 published: idle pills go silent (PR #3, external
  contribution: the 500 ms heartbeat runs only while a turn runs and
  `registration.update()` is skipped when nothing in the pill changed — measured
  ~68% → ~2.6% Renderer CPU with ~330 loaded agents), waits are parked (PR #6:
  tool calls and subagent delegation now leave the decode windows as well as the
  whole-turn rate; a parent's step whose window had grown to 1 185 159 ms and
  read 0.17 tok/s went back to the seconds the model actually generated), and a
  usage window under 100 ms no longer buys a denominator (measured junk: 3
  tokens over 8 ms printed 375 tok/s, under the 400 cap). `samePreferences()`
  derives its compared keys from the settings schema (#4). Verified at 115
  tests; publish needed the usual `/login/cli/` plus `/auth/cli/` passkey pair,
  and both smoke installs came back `running` (npm at 1.4.0, git at the tag).
- 2026-11-22 — v1.4.1 published (listing metadata only, no behavior change):
  `paseo-plugin.json` declares `icon: assets/icon.png`, so the store card gets
  an icon. `assets/icon.png` had shipped in every tarball since v1.0.0 — the
  listing was missing only because the manifest never pointed at it, a leftover
  of the paseo.cafe scanner allow-list. The registry resolves the path against
  the pinned version
  (`https://cdn.jsdelivr.net/npm/paseo-turn-speed@<version>/assets/icon.png`),
  so the field only reaches the listing through this release and its bump PR;
  `plugins/drenalol/turn-speed.json` is expected to gain `icon` while its
  `listing.media` screenshots keep winning that field. Verified: `npm pack`
  ships `assets/icon.png` (18 files, 82 kB), the local daemon 0.17.1 reloads the
  manifest with the new key (`Plugin ready`), and both smoke installs came back
  `running` with the declared icon in the installed manifest (npm at 1.4.1, git
  at 9e1d013). Publish again needed `/login/cli/` plus `/auth/cli/`: the web
  session had expired (`npm whoami` → 401), and the browser tab reports `Token
  expired` on a CLI code that is already spent, which is harmless once
  `npm whoami` answers.
- 2026-11-25 — v1.4.2 published, recorded late (the version commit `9604c57`
  carries its own notes): two correctness releases found by comparing the pill
  against Paseo 0.17.2's turn stats on the same turn — the cache hit rate infers
  the counter shape once per turn rather than per model call (one cache-cold call
  in a separate-counter turn dropped its cache reads from the denominator while
  keeping them in the numerator: 86% printed for a 76% turn), and a partly
  observed turn claims neither a whole-turn rate nor a prefill (after a reload or
  reconnect the clock keeps the turn's real boundary while the tokens cover only
  what is watched: 4.87 tok/s printed on a 36 tok/s turn, `prefill` reporting the
  attach). No smoke test was recorded at the time; the v1.5.0 cycle's installs
  both resolved this line of code `running`.
- 2026-12-06 — v1.5.0 published: prompt processing tok/s behind an opt-in `β`
  switch (issue #7), plus the instruments that measured it. `prefill / TTFT` no
  longer divides the whole prompt by TTFT — that read 75k tok/s on a turn whose
  prompt the cache had already served — and `prompt tok/s β` / `cache load β`
  appear only with `promptSpeed` on, refusing any window that is not one model
  call reading one prompt (see the 1.5.0 section below for the rules and the
  measurements). Under it: a `Diagnostics` setting keeping the last 80 raw usage
  payloads with a per-turn audit against them, and
  `scripts/verify-against-db.mjs` reconciling an exported turn with OpenCode's own
  rows — including `time.firstToken`, which measures prompt throughput without an
  estimate. Measured after the review round: replayed first windows within
  0.02–0.25% of the provider's rows over five windows of two models, the pooled
  row 0.5% low over a dense 96-call window and 3.4x low over an hour with idle
  stretches in it, and a 50–126x ratio between the prompt and cache-load rows
  across four sessions of 719–2725 calls. It stays a beta on purpose: live traces
  are unobtainable (Paseo 0.18.2 cannot start an OpenCode agent since opencode
  2.4.4 moved its API under `/api/*` behind the server password), so delivery
  latency on top of a real TTFT is unmeasured, and a turn whose cache-counter
  shape cannot be proved prints that instead of a bare rate. Verified at 163
  tests; `npm whoami` was 401 again, and the publish needed a second `/auth/cli/`
  link after the first CLI code went stale in the browser tab. Both smoke installs
  came back `running` (npm at 1.5.0, git at `db816ac`), the published tarball
  carries the `β` rows and `assets/icon.png`, and the listing stays pinned at 1.4.2
  until the bot's bump PR merges.
- 2026-12-16 — v1.5.1 (fix, issue #8): on Paseo 0.21 the popover's rows sat on
  the panel's edge and its right-aligned values clipped. Upstream
  [#12088](https://github.com/getpaseo/paseo/pull/12088), released in Paseo
  0.21.0, hands a plugin popover a raw bounded canvas: through 0.20.3 the host
  wrapped the body in `{ padding: 12, gap: 8 }` and scrolled it, so
  `padding: 2` was all the inset that survived, and `maxHeight: 440` with no
  scroll wrapper had already been cutting everything from `calibration` down on
  any turn with diagnostics or subagents. New `client/layout.ts` owns the inset
  (12, compact 16), the 8-point row gap the host used to supply, and the
  settings screen's padding — which no host ever supplied — and the breakdown
  scrolls under its headline rate. The suggested `backgroundColor` was left
  out: the host paints the panel and its corners, and a square background of our
  own would cover them. `requirements.paseo` moves to `>=0.21.0`, because the
  documented `flex: 1` plus own-scroller pattern is only correct on the raw
  canvas and an older host would nest it inside another scroller; 1.5.0 is
  therefore the last release installing below 0.21. Dev SDK 0.11.2 → 0.21.5,
  typecheck clean with no call site moved. Verified at 167 tests, and
  `check:client` now fails when a bundle stops rendering the host's
  `ScrollView`. Published 2026-12-16 07:00Z; the staged publish resolved 85 s
  later (`latest` 1.5.0 → 1.5.1, shasum `e956aed7`, 278 kB unpacked). Both npm
  prompts were required again — `/login/cli/` for the expired session, then a
  separate `/auth/cli/` for the publish — driven through `expect` with
  `/usr/local/bin/npm` (11.12.1; the 10.9.8 first in `PATH` still cannot do the
  passkey flow). The smoke installs are this release's own gate doing its job:
  on this machine's 0.18.2 daemon both sources now answer `Plugin "turn-speed"
  requires Paseo >=0.21.0. Your daemon is 0.18.2.`, so the visual check on the
  raw canvas and fresh `images/desktop-popover.png` / `images/mobile-popover.png`
  wait for a 0.21.5 host — and the local directory-source install sits at
  `failed` on 0.18.2 for the same reason, which is the intended answer rather
  than a broken build. The listing keeps resolving the 1.5.0 icon until the
  bot's bump PR merges upstream.
- 2026-12-17 — v1.5.2 (fix): the pill stopped asking Paseo for width Paseo does
  not give. The composer pill is capped at `maxWidth: 160` and the host
  ellipsizes anything longer, and its chrome — 1px border each side, 12px
  horizontal padding, 16px icon, 12px popover chevron, two 8px gaps — takes
  70.4px of that, so the label has **89px** (verified end to end: an 88.0px label
  draws a 158.45px pill; the cap is per pill, not per track, because the track is
  a horizontal ScrollView and never squeezes a pill). The cache badge asked for
  143px and arrived as `≈70.0 tok/s · …`, and `· 1 sub · tool` (121px) had the
  same defect with the option off. So: the rate prints whole tok/s from 10 up
  (the decimal is 11px — a whole badge here), the cache hit rate prints whole
  percents **floored** (`99.9%` is a fifth character the pill cannot pay, and
  flooring cannot claim a rate the turn did not have; a sliver stays `<1%` rather
  than becoming `0%`), and `· 81% cached` lost the word that could never fit
  (`cache ` alone is 36px of the 89). Widths are measured in Chromium at the
  host's `fontSize.sm` 12px `system-ui`, the engine the desktop app lays out
  with — per character for numbers, whole words for `tool`/`sub`/`failed`/
  `canceled`, because summing characters mislays `failed` by 7px (38.05 vs 31.01)
  and `tool` in the *unsafe* direction (21.58 vs 21.49), i.e. it would have
  promised fits that truncate. `fitPillLabel` then pays for segments in the order
  the pill gives them up — rate, state, cache, `tool`, `N sub` — trying the spaced
  separator (`· 81%`, 87.8px at `≈70 tok/s`), then the tight one (`·81%`, 84.6px
  at `≈9.9 tok/s`), then dropping the segment: the host does not shorten a label,
  it ellipsizes it. At `≈400 tok/s` even the tight badge (89.5px) is over budget,
  so it is gone and the popover carries it. A state whose word cannot fit is
  carried by the icon instead (`CircleAlert` for failed, `CircleSlash` for
  `canceled`, whose word never fit at any rate): only the word is ever lost. The
  tooltip keeps the full sentence at full precision, so it can read `70.0` beside
  a pill that had to print `70`; on mobile there is no tooltip (`enabledOnMobile:
  false`), so the popover is the full statement there. Verified at 176 tests (+9):
  the width table pinned against 12 Chromium-measured labels, the two new
  formatters including the `9.95 → 10` boundary that must not print `10.0`, every
  fit/drop decision above, and an invariant that no combination of state, badge
  and rate asks for more than 89px. The 1.3.0 cache-in-pill feature had **no**
  test at all, which is how a 143px label sat in a 160px box through three
  releases. Published 2026-12-17 04:46Z as shasum `26a2273c` (20 files, 287 kB
  unpacked), and the staged publish had already resolved to `latest: 1.5.2` by
  the first `npm view` — the first release of this plugin with no staging wait to
  measure. Both passkeys were required again (`npm whoami` answered 401, so a
  `/login/cli/` confirmation and then a separate `/auth/cli/` for the publish,
  both driven through `expect` with `/usr/local/bin/npm`). Both smoke installs
  came back `running` — npm at 1.5.2, git at `1bb4886` — which on this machine's
  0.21.5 daemon is the first time the `>=0.21.0` gate let them through at all.
  Unchanged: the listing keeps resolving 1.5.1 until the bot's bump PR merges,
  `images/` still shows the decimal-rate pill from 15.10, and the fresh
  0.21-canvas screenshots are still owed (a metadata-only release, its own bump
  PR, and the visual pass of the 1.5.1 popover that 0.18.2 never let anyone make).

## 1.5.0 — prompt processing tok/s (β), and the instruments that measured it

Published 2026-12-06. Kept as a section rather than only a history line because
the caveats are the feature: what each row divides, and what it refuses.

- Diagnostics for a rate that cannot be true (issue: the pill showed
  `≈135 tok/s`, and 201 tok/s, on a local model that measures 56–70). Nothing
  about the pill's headline number or its display rules changed: this is the
  instrument that catches the accounting lying, not a new measurement.
  A setting (`Diagnostics`, off by default) keeps the last 80 raw usage payloads
  with what was subtracted from them; the turn popover audits each turn against
  them and prints red flags; `scripts/verify-against-db.mjs` reconciles the
  exported trace with OpenCode's own rows, read read-only out of
  `~/.local/share/opencode/opencode.db` (`node:sqlite`, `sqlite3` CLI as
  fallback). It reports a band — tokens over the whole call span (floor) and
  over the seconds reasoning provably streamed (ceiling) — because that is what
  the rows prove; a pill above the ceiling is impossible rather than arguable.
  `--replay` runs the real `reduceMeter` over events rebuilt from those rows in
  each payload shape a host can deliver.
  Measured on the reported session: band 56–70 tok/s, the popover's own `≈ live`
  number agreed, its decode-window average did not. Replaying a 12-call window
  reproduced the mechanism: a usage payload that arrives before the plugin has
  seen the counters subtracts them from zero, so the session's accumulated
  history enters the turn — 54k tokens charged where 5.9k were generated, a
  whole-turn rate of 632 tok/s where the calls measured 64–80. A live turn
  captured with the setting on then separated three causes rather than one: that
  history payload (9x tokens, 89x prompt and cache reads), a fresh model identity
  with no exclusion verdict (67 reasoning tokens of 473 dropped, rate 14% short),
  and the learned chars/token ratio mis-reading the text kind (5.0 characters per
  token on Russian prose against a stored 3.29, live 43% high). Observed from the
  start of a turn, the same comparison scores the meter 0.83–1.00x on decode time
  and 0.97x on tokens: the windows are honest about the time they were given.
  With the setting on, every finished turn also dumps its trace to the plugin's
  stdout (`turn-speed: trace {…}`, in the desktop app's log), so the
  reconciliation needs no screen, and `--trace` windows the provider's rows by
  the turn the export names — clamped to `seededFrom`, because calls the plugin
  never saw are not its doing.
- Accounting fixed for the two causes the instruments found (the pill's headline
  number and its display rules are untouched; this is what feeds it).
  1. A usage payload with no baseline credits nothing. It was read as
     `out − 0`, i.e. the session's whole history: measured 87 550 output tokens
     and 31M cache reads arriving as one step's work, `estTokens` 90 697 where
     the turn generated ~1.9k, and the live number — which samples `estTokens` —
     jumping to the plausibility cap and falling back when a new message was sent
     into a running turn. The payload now sets the baseline, says so in the log
     (`usage baseline seeded … partial=`), and marks the turn partly observed only
     when its own numbers cannot describe the stretch the plugin watched (more
     output than the turn's clock could decode, more prompt than its context):
     a healthy session that simply had no usage before the attach keeps its
     whole-turn rate.
  2. Rejected bursts are separated by why. `too-short` is this turn's work in a
     window with no rate resolution and stays in the totals; `too-fast` is a burst
     no window could decode — an interrupted message's usage landing in the next
     turn, history nobody seeded — and now goes to `refused`, out of `estTokens`,
     the whole-turn rate and the live samples. `reason=` appears in the log line,
     `unmeasured`/`refused` in the popover.
  3. A step cannot prompt more than the context the same payload reports; the
     excess is refused and `promptClamped` is recorded so the audit reports the
     claim it refused (`claim clamped`) instead of a step that looks possible.
  4. A model's thinking-exclusion verdict is remembered per model in
     `meter-state.json` beside the chars/token calibration and handed back with
     the model identity, so the first turn after a reload keeps crediting its
     reasoning; an unknown verdict is now a state of its own
     (`thinkingVerdictKnown`) and the audit reports the reasoning characters a
     turn streamed without ever receiving tokens for them.
  Verified at 147 tests: the two tests that pinned the defect now pin the guard
  ("a payload with no baseline is a baseline, not work"), plus coverage for both
  refusal reasons, the prompt clamp, and the verdict round trip through the host.
  `verify-against-db --replay` reports `unmeasured` and `refused` per variant,
  and fails a variant that credits more than the window generated.
- Prompt processing speed (beta), answering issue #7 asking for prompt t/s
  rather than a TTFT duration. Off by default and marked β wherever it appears:
  Paseo reports no prefill timing (`AgentUsage` is six counters whose schema
  strips extra fields), so the window is this plugin's own clock and its
  denominator also holds queueing and network. A window shows only what it can
  pay for — tok/s over `prompt − cache reads`, `cache load` tok/s when the cache
  served the prompt (a property of memory and storage, never printed as a model
  speed), and refusals with reasons for windows under 150 ms, under 300 computed
  tokens, above the prompt-rate cap, or with no prompt counters at all. Calls
  after the first use the parked windows the meter already built, pooled by
  tokens rather than averaged, labelled *queue included*: prompt throughput on a
  local server, a floor on a hosted one. This also takes back the inflated
  number the old row printed wherever cache reads are folded into the prompt
  counter — a 120k prompt 98% served from cache over 1.6 s used to read
  75k tok/s, where the model had 2000 tokens to compute.
  Structural refusals come before the arithmetic: a window is a rate only when
  it is exactly one model call reading one prompt, so a step whose usage payload
  streamed several calls, a turn with a payload that closed no step, and a turn
  whose own numbers disprove the configured cache-counter shape all keep their
  duration and print why they print no number. A cache-load row appears only
  when the cache carried the prompt rather than a sliver of it. Off, the
  `prefill / TTFT` row prints no prompt rate anywhere — the rate it used to
  print is what this entry calls back, so removing it for users who never enable
  the beta is the fix, not a regression beside it.
  Two of those guards count visible text, because Paseo keys a turn's reasoning
  blocks by turn rather than by message: two calls whose only output was reasoning
  arrive here as one block of text. What can tell them apart is the payload count,
  so a payload absorbed without opening a step still costs a model call as soon as
  it reports a prompt — otherwise the window after it is handed a prompt that is
  not its own, which is what every thinking turn of a provider that keeps reasoning
  out of `output` produces. A payload that is provider history rather than a call —
  the first since attach, a duplicate with every counter unmoved, a burst no window
  could decode — is what stays excluded from that count: an agent attached mid-turn
  used to have every window of its turn refused as a payload that closed no step,
  which was a refusal about the plugin's own attach and never about the turn.
  Verified at 163 tests: prompt windows are covered both through the reducer
  (cold, warm, cache-only, unreported, grouped calls, a call whose usage arrived
  too fast to measure, a baseline learned inside the turn, disproved counter
  shape) and as refusals, and the row text for every verdict is pinned, including
  that a refused window keeps the duration and names what it measured instead of
  a rate.
- The beta measured against the provider's own rows, which is the only way its
  accuracy is knowable. OpenCode writes `time.firstToken` per call, so prompt
  throughput needs no estimate there, and `scripts/verify-against-db.mjs` prints it
  beside the plugin's number in the same column. Over four whole sessions of this
  machine (719 to 2725 calls) the provider measured 721, 840, 839 and 1269 tok/s of
  computed prompt tokens against 63k–106k tok/s of cache reads: that 50–126x ratio
  between the two rows is what made the single old number unreadable, and the
  477–1487 tok/s those same rows give call by call inside one dense 20-minute
  window is why a window rather than a turn is the unit. `--replay` runs the
  plugin's real `prefillReport` over events rebuilt from those rows: replayed first
  windows read 669.1, 760.7, 85.3, 1846.7 and 1978.2 tok/s against the 669.5,
  762.6, 85.3, 1846.8 and 1978.3 tok/s recorded for those same first calls
  (0.02–0.25% apart), and a sixth window holding 260 computed tokens refused the
  rate where the provider still divided. The replayed pair checks arithmetic rather
  than clocks — replay puts text at the recorded block start — so delivery latency
  only appears against a trace exported by the running plugin (`--trace`), which the
  script prints as its own caveat now. The pooled row is the one number that is
  knowingly low: its denominator is the whole gap since the previous call, so it
  reads 1063.6 where the rows measure 1069.4 tok/s over a dense window and 322 where
  they measure 1107 over an hour with idle stretches in it — the floor the popover
  labels, quantified rather than asserted. Replay warns when the calls it folds into
  one turn sit more than 5 minutes apart, and its first synthetic chunk lands on a
  reasoning block's recorded start instead of 250 ms into it, which had been making
  every replayed turn's TTFT late by exactly that much.
- What measuring the verifier against the plugin then found. `measure()` divided
  `input + cache writes` while the plugin divides `prompt − cache reads` under folded
  counters, so on a call whose cache reads fit inside its prompt the two sides
  printed rates 1.69x apart under a note claiming they divided the same quantity. It
  now mirrors the plugin's decision, proving the counter shape per model rather than
  per session because the shape is a property of the provider, and every row names
  the numerator it divided. Where neither side can prove the shape — cache reads
  small enough to have been inside the prompt counter, which is also what a
  cache-cold call of a disjoint provider looks like — the script prints the price of
  the assumption (`with disjoint counters its rate would be 1.69x higher, 2234.4
  tok/s`) and the popover prints the matching line, since `auto` proves disjoint
  counters and can never prove folded ones. Two rows compared the wrong pairs: the
  traced turn's first call is now taken by the turn's own clock, where seconds of
  clock tolerance had been handing the previous turn's last call to the next turn's
  TTFT, and the pooled row is measured against the population it pools, not against
  every call of the window. A provider row with no `time.firstToken` — most
  assistant rows of this database — printed as a measurement of zero above "nothing
  contradicted the measurement"; it prints as a dash, with a line saying the beta
  rate stands alone. `--prompt-cap` outside a number silently switched the plugin's
  over-cap refusal off, so flag arguments are validated, and `--from`/`--to` select
  the window to reconcile. One guard was wrong in the meter rather than in the
  script: an absorbed payload — a call whose reasoning never reached `output` —
  stopped costing a call, which is every thinking turn of such a provider, leaving
  the next window to divide a prompt that was not its own and print `ok`. It costs a
  call as soon as it reports a prompt; the 163rd test is that case and no other.