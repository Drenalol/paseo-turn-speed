#!/usr/bin/env node
/**
 * Reconcile the plugin's numbers with the provider's own records.
 *
 * Every rate the pill shows is derived from what Paseo pushes to the plugin, so
 * the plugin cannot disprove itself: tokens entering a window twice, or one
 * payload carrying provider history, both look like arithmetic nobody can argue
 * with. This script argues with it from the other side — the rows OpenCode wrote
 * for the same turn:
 *
 *   session_message  one row per model call: tokens.{input,output,reasoning},
 *                    tokens.cache.{read,write}, time.{created,firstToken,completed}
 *   session_part     reasoning parts carry the window they streamed in, tools
 *                    and text mark the stretches the model was not generating
 *
 * What those rows prove is a band, not a number:
 *
 *   ceiling  all generated tokens / the seconds the model was *provably*
 *            streaming (reasoning parts). Every output token — visible text and
 *            tool arguments included — is credited to that time alone. No honest
 *            rate can exceed it.
 *   floor    all generated tokens / the calls' whole span, so prefill, queueing
 *            and tool runs all stay in the denominator.
 *
 * A pill reading above the ceiling is not a disagreement about method, it is
 * impossible. Measured on a real session of `local/1337`: ceiling 68 tok/s, floor
 * 58 tok/s, pill 135-201.
 *
 * Modes:
 *   --report                 what really happened (default)
 *   --trace <file|->         line the plugin's exported trace up against it
 *   --replay                 run the plugin's real meter over an event stream
 *                            rebuilt from the database and print what it shows
 *
 * `--replay` is the one that finds bugs: it feeds `reduceMeter` the payloads
 * Paseo sends — usage both as cumulative session counters and as per-call
 * counters — so an inflated rate becomes reproducible in seconds instead of
 * waiting for a live turn to go wrong.
 *
 * Usage:
 *   node scripts/verify-against-db.mjs [--latest | --session ses_x | --dir sub]
 *       [--minutes 30 | --from 2026-12-06T01:30Z --to 2026-12-06T01:50Z]
 *       [--calls 5] [--trace turn.json] [--replay] [--prompt-cap 200000] [--json]
 *       [--selftest]
 *
 * The database is opened read-only. `--replay` needs the compiled meter:
 * `npm test` builds it into `.tmp-test/`.
 */

import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);

// node:sqlite announces itself as experimental on every import; this script is a
// developer tool and its own output is the point.
process.removeAllListeners("warning");
process.on("warning", (warning) => {
  if (warning.name !== "ExperimentalWarning") console.warn(warning.message);
});

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const DEFAULT_DB = path.join(homedir(), ".local/share/opencode/opencode.db");
/** A reasoning block shorter than this streamed too little to measure a ratio. */
const MIN_RATIO_CHARS = 120;
/** `DEFAULT_MAX_PREFILL_TOK_PER_SEC` in client/meter.ts, which is also what the
 * plugin uses when nothing is configured. A literal because the compiled meter
 * is only loaded by the paths that need it. */
const DEFAULT_PROMPT_CAP = 200000;

// ---------------------------------------------------------------------------
// Arguments
// ---------------------------------------------------------------------------

/** A flag argument that has to be a number: `Number("")` is 0 and `Number()`
 * is NaN, and either would quietly change what this tool compares. */
const num = (flag, raw) => {
  const value = typeof raw === "string" && raw.trim() !== "" ? Number(raw) : Number.NaN;
  if (!Number.isFinite(value)) {
    throw new Error(`${flag} wants a number, got ${JSON.stringify(raw ?? "")}`);
  }
  return value;
};

/** A wall-clock bound: epoch milliseconds, or an ISO timestamp (`Z` for UTC, no
 * suffix for the machine's local zone). */
const wallclock = (flag, raw) => {
  const asText = typeof raw === "string" ? raw.trim() : "";
  const asNumber = Number(asText);
  if (asText !== "" && Number.isFinite(asNumber) && asNumber > 1e11) return asNumber;
  const parsed = Date.parse(asText);
  if (Number.isNaN(parsed)) {
    throw new Error(`${flag} wants epoch milliseconds or an ISO timestamp, got ${JSON.stringify(raw ?? "")}`);
  }
  return parsed;
};

function parseArgs(argv) {
  const args = {
    db: DEFAULT_DB,
    session: null,
    dir: null,
    minutes: 30,
    calls: 0,
    from: null,
    to: null,
    trace: null,
    promptCap: null,
    replay: false,
    json: false,
    selftest: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const key = argv[i];
    const next = () => argv[(i += 1)];
    if (key === "--db") args.db = path.resolve(next());
    else if (key === "--session") args.session = next();
    else if (key === "--dir") args.dir = next();
    else if (key === "--minutes") args.minutes = num("--minutes", next());
    else if (key === "--calls") args.calls = num("--calls", next());
    else if (key === "--from") args.from = wallclock("--from", next());
    else if (key === "--to") args.to = wallclock("--to", next());
    else if (key === "--trace") args.trace = next();
    else if (key === "--replay") args.replay = true;
    else if (key === "--prompt-cap") {
      // A NaN cap silently switches the plugin's over-cap refusal off instead of
      // tightening it, which is the one thing this tool must not do quietly.
      args.promptCap = num("--prompt-cap", next());
      if (args.promptCap < 1000 || args.promptCap > 2000000) {
        throw new Error(
          "--prompt-cap outside 1000..2000000 tok/s: the plugin clamps the setting to that range",
        );
      }
    }
    else if (key === "--json") args.json = true;
    else if (key === "--selftest") args.selftest = true;
    // The default already is the most recently active session of the database.
    else if (key === "--latest") continue;
    else if (!key.startsWith("-")) args.session = key;
    else {
      console.error(`unknown option ${key}`);
      process.exit(2);
    }
  }
  return args;
}

// ---------------------------------------------------------------------------
// Database access: node:sqlite, with the sqlite3 CLI as a fallback
// ---------------------------------------------------------------------------

function openDatabase(file) {
  if (!existsSync(file)) throw new Error(`no database at ${file} (pass --db)`);
  try {
    const { DatabaseSync } = require("node:sqlite");
    const db = new DatabaseSync(file, { readOnly: true });
    return { kind: "node:sqlite", all: (sql) => db.prepare(sql).all() };
  } catch (error) {
    const message = String(error?.message ?? error);
    if (!/sqlite/i.test(message)) throw error;
    const bin = process.env.SQLITE_BIN ?? "sqlite3";
    return {
      kind: `sqlite3 CLI (node:sqlite unusable: ${message.split("\n")[0]})`,
      all: (sql) => {
        const out = execFileSync(bin, ["-readonly", "-json", file, sql], {
          encoding: "utf8",
          maxBuffer: 64 * 1024 * 1024,
        });
        return out.trim() === "" ? [] : JSON.parse(out);
      },
    };
  }
}

const quote = (value) => `'${String(value).replaceAll("'", "''")}'`;

/** OpenCode renamed its storage (`message`/`part` before, `session_message`/
 * `session_part` now) while keeping the same JSON payloads, so both are read. */
function pickSchema(db) {
  const has = (table) =>
    db.all(`select count(*) c from sqlite_master where type='table' and name=${quote(table)}`)[0]
      .c > 0;
  if (has("session_message") && has("session_part")) {
    return {
      messages: "session_message",
      parts: "session_part",
      sessions: "session_v2",
      assistant: "m.type = 'assistant'",
    };
  }
  if (!has("message") || !has("part")) throw new Error("neither session_message nor message table");
  return {
    messages: "message",
    parts: "part",
    sessions: "session",
    assistant: "json_extract(m.data,'$.role') = 'assistant'",
  };
}

function listSessions(db, dir) {
  const schema = pickSchema(db);
  const where = dir ? `where s.directory like ${quote(`%${dir}%`)}` : "";
  return db.all(`
    select s.id, s.title, s.directory, s.agent,
           max(m.time_updated) last_seen,
           count(m.id) calls
    from ${schema.sessions} s
    join ${schema.messages} m on m.session_id = s.id
    ${where}
    group by s.id
    order by last_seen desc
    limit 12`);
}

/** Model calls with tokens, timings and the parts streamed inside them.
 * `fromMs`/`toMs` bound the calls' creation time; `toMs` matters because an
 * exported trace carries the turn's own start and end, and comparing it against
 * "whatever happened in the last N minutes" silently mixes in calls the pill
 * never saw (measured: a probe turn of one call compared against 12 payloads of
 * a different agent read 89x of nothing). */
function readCalls(db, sessionId, fromMs, toMs = Number.MAX_SAFE_INTEGER) {
  const schema = pickSchema(db);
  const json = (field) => `json_extract(m.data,'$.${field}')`;
  const rows = db.all(`
    select m.id,
           ${json("time.created")} created,
           ${json("time.completed")} completed,
           ${json("time.firstToken")} first_token,
           ${json("tokens.input")} input,
           ${json("tokens.output")} output,
           ${json("tokens.reasoning")} reasoning,
           ${json("tokens.cache.read")} cache_read,
           ${json("tokens.cache.write")} cache_write,
           ${json("model.id")} model,
           ${json("modelID")} model_id
    from ${schema.messages} m
    where m.session_id = ${quote(sessionId)}
      and ${schema.assistant}
      and ${json("time.completed")} is not null
      and ${json("time.created")} >= ${fromMs}
      and ${json("time.created")} <= ${toMs}
    order by m.time_created`);
  return rows.map((row) => {
    const parts = db
      .all(`
        select json_extract(p.data,'$.type') kind,
               json_extract(p.data,'$.time.created') started,
               json_extract(p.data,'$.time.completed') finished,
               p.time_created row_created,
               p.time_updated row_updated,
               length(json_extract(p.data,'$.text')) chars
        from ${schema.parts} p
        where p.message_id = ${quote(row.id)}`)
      .map((part) => ({
        kind: part.kind,
        // Reasoning parts carry their own streaming window; everything else is
        // bracketed by the row's write times, which only say when the row was
        // touched, so it is never used as a measurement.
        started: asNumber(part.started, asNumber(part.row_created, 0)),
        finished: asNumber(part.finished, asNumber(part.row_updated, 0)),
        chars: asNumber(part.chars, 0),
      }));
    const streamed = parts.filter(
      (part) => part.kind === "reasoning" && part.chars > 0 && part.finished > part.started,
    );
    const number = (value) => asNumber(value, 0);
    return {
      id: row.id,
      model: row.model ?? row.model_id ?? null,
      created: number(row.created),
      completed: number(row.completed),
      firstToken: number(row.first_token),
      input: number(row.input),
      output: number(row.output),
      reasoning: number(row.reasoning),
      cacheRead: number(row.cache_read),
      cacheWrite: number(row.cache_write),
      parts,
      streamedMs: streamed.reduce((ms, part) => ms + (part.finished - part.started), 0),
      reasoningChars: streamed.reduce((n, part) => n + part.chars, 0),
      visibleChars: parts.reduce(
        (n, part) => (part.kind === "text" && part.chars > 0 ? n + part.chars : n),
        0,
      ),
    };
  });
}

function asNumber(value, fallback) {
  if (value === null || value === undefined) return fallback;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : fallback;
}

// ---------------------------------------------------------------------------
// Truth: a band, from what the rows prove
// ---------------------------------------------------------------------------

/** What the plugin divides by a window's time, per cache-counter shape. */
const NUMERATOR_TEXT = {
  folded: "prompt − cache reads",
  disjoint: "input + cache writes",
  mixed: "one numerator per model",
};

function measure(calls, options = {}) {
  const turnFrom = options.turnFrom ?? null;
  const total = {
    calls: 0,
    generated: 0,
    output: 0,
    reasoning: 0,
    input: 0,
    cacheRead: 0,
    cacheWrite: 0,
    prompt: 0,
    spanMs: 0,
    streamedMs: 0,
    reasoningChars: 0,
    visibleChars: 0,
    // Longest idle gap between two consecutive calls: replay folds every call
    // of the window into one turn, and an hour of nobody talking to the agent
    // then sits inside that turn's decode and prompt windows.
    maxGapMs: 0,
    prefillMs: 0,
    prefillTokens: 0,
    prefillSamples: 0,
    prefillSlowest: null,
    prefillFastest: null,
    cacheLoadMs: 0,
    cacheLoadTokens: 0,
    cacheLoadSamples: 0,
    cacheShape: "folded",
    byModel: [],
    laterPrefillTokPerSec: null,
    first: null,
    last: null,
  };
  // Which numerator the plugin would divide by these windows' time, decided the
  // way the plugin decides it: a call whose cache reads exceed its own prompt
  // counter can only be reporting disjoint counters. Under folded counters the
  // prompt counter already contains those reads, and counting them again as
  // computation is exactly the bug this file exists to catch, so the verifier
  // mirrors the plugin instead of using the numerator that happens to be in the
  // database. The shape is a property of the provider rather than of a session:
  // one disjoint-shaped call would otherwise hand a local model's warm turns a
  // numerator with the cache in it twice, so the proof is made per model.
  const disjointModels = new Set(
    calls
      .filter((call) => call.cacheRead > call.input + call.cacheWrite)
      .map((call) => call.model),
  );
  let prevCompleted = null;
  const perCall = calls.map((call) => {
    const generated = call.output + call.reasoning;
    const spanMs = Math.max(0, call.completed - call.created);
    // The provider's own answer to the question the beta plugin estimates: when
    // the first token of this call arrived, and how many tokens it had to
    // compute to get there. Cache reads stay out of the numerator on purpose:
    // a restored prompt was not read, it was restored. `ttftMs` is 0 when the row
    // has no first-token time, and every rate built on it is then null: most
    // assistant rows in this database have no `time.firstToken` at all, and a
    // missing measurement must not become a measurement of zero.
    const ttftMs = call.firstToken > call.created ? call.firstToken - call.created : 0;
    const disjoint = disjointModels.has(call.model);
    const computed = disjoint
      ? call.input + call.cacheWrite
      : Math.max(0, call.input + call.cacheWrite - call.cacheRead);
    total.calls += 1;
    total.generated += generated;
    total.output += call.output;
    total.reasoning += call.reasoning;
    total.input += call.input;
    total.cacheRead += call.cacheRead;
    total.cacheWrite += call.cacheWrite;
    total.prompt += call.input + call.cacheRead + call.cacheWrite;
    total.spanMs += spanMs;
    total.streamedMs += call.streamedMs;
    total.reasoningChars += call.reasoningChars;
    total.visibleChars += call.visibleChars;
    if (prevCompleted !== null) {
      total.maxGapMs = Math.max(total.maxGapMs, Math.max(0, call.created - prevCompleted));
    }
    prevCompleted = call.completed;
    if (ttftMs > 0 && computed > 0) {
      const rate = computed / (ttftMs / 1000);
      total.prefillMs += ttftMs;
      total.prefillTokens += computed;
      total.prefillSamples += 1;
      total.prefillSlowest =
        total.prefillSlowest === null ? rate : Math.min(total.prefillSlowest, rate);
      total.prefillFastest =
        total.prefillFastest === null ? rate : Math.max(total.prefillFastest, rate);
      if (call.cacheRead >= computed) {
        total.cacheLoadMs += ttftMs;
        total.cacheLoadTokens += call.cacheRead;
        total.cacheLoadSamples += 1;
      }
    }
    total.first = total.first === null ? call.created : Math.min(total.first, call.created);
    total.last = total.last === null ? call.completed : Math.max(total.last, call.completed);
    return {
      id: call.id,
      created: call.created,
      model: call.model,
      shape: disjoint ? "disjoint" : "folded",
      generated,
      input: call.input,
      cacheWrite: call.cacheWrite,
      output: call.output,
      reasoning: call.reasoning,
      prompt: call.input + call.cacheRead + call.cacheWrite,
      spanMs,
      ttftMs,
      computed,
      cacheRead: call.cacheRead,
      prefillTokPerSec: perSecond(computed, ttftMs),
      cacheLoadTokPerSec: perSecond(call.cacheRead, ttftMs),
      streamedMs: call.streamedMs,
      ceiling: perSecond(generated, call.streamedMs),
      overSpan: perSecond(generated, spanMs),
      charsPerReasoningToken:
        call.reasoning > 50 && call.reasoningChars >= MIN_RATIO_CHARS
          ? call.reasoningChars / call.reasoning
          : null,
      reasoningCharsPerSec: perSecond(call.reasoningChars, call.streamedMs),
    };
  });
  total.prefillTokPerSec = perSecond(total.prefillTokens, total.prefillMs);
  total.cacheLoadTokPerSec = perSecond(total.cacheLoadTokens, total.cacheLoadMs);
  // One shape, or two because the window spans providers whose counters differ.
  const shapes = [...new Set(perCall.map((call) => call.shape))];
  total.cacheShape = shapes.length === 1 ? shapes[0] : "mixed";
  total.byModel = [...perCall
    .reduce((byModel, call) => {
      const row = byModel.get(call.model) ?? {
        model: call.model,
        shape: call.shape,
        tokens: 0,
        ms: 0,
        calls: 0,
      };
      if (call.ttftMs > 0 && call.computed > 0) {
        row.tokens += call.computed;
        row.ms += call.ttftMs;
        row.calls += 1;
      }
      byModel.set(call.model, row);
      return byModel;
    }, new Map())
    .values()]
    .map((row) => ({ ...row, tokPerSec: perSecond(row.tokens, row.ms) }))
    .sort((a, b) => b.tokens - a.tokens);
  // The plugin's TTFT and its first prompt rate both describe its first call, so
  // first-to-first is the comparison that means the same call on both sides.
  // "First" is the first call at or after where the traced turn began: the window
  // this file reads is padded with seconds of clock tolerance, and inside that
  // padding sits the previous turn's last call, whose prompt and TTFT would
  // otherwise be handed to this turn's first window.
  const inside =
    turnFrom === null
      ? perCall
      : perCall.filter((call) => call.created >= turnFrom);
  const head = inside.length > 0 ? inside[0] : perCall[0];
  total.firstTtftMs = head !== undefined && head.ttftMs > 0 ? head.ttftMs : null;
  total.firstPrefillTokPerSec = head !== undefined ? head.prefillTokPerSec : null;
  // The other reading of the same row: `folded` is never proved, only assumed, and
  // a cache-cold call of a disjoint provider looks exactly like it. Where the shape
  // is an assumption the honest figure is a pair, so keep what this call's rate
  // would be with counters that never held the cache reads.
  total.firstShape = head?.shape ?? null;
  total.firstComputed = head?.computed ?? 0;
  total.firstCacheRead = head?.cacheRead ?? 0;
  total.firstDisjointTokPerSec =
    head !== undefined && head.ttftMs > 0
      ? perSecond(head.input + head.cacheWrite, head.ttftMs)
      : null;
  // The pool the plugin's second rate is made of: every window but its first,
  // which is the TTFT row. Pooling every call instead compares two different
  // populations and prints the difference as a factor.
  let laterTokens = 0;
  let laterMs = 0;
  for (const call of perCall) {
    if (call === head || call.ttftMs <= 0 || call.computed <= 0) continue;
    laterTokens += call.computed;
    laterMs += call.ttftMs;
  }
  total.laterPrefillTokPerSec = perSecond(laterTokens, laterMs);
  total.tokPerSecCeiling = perSecond(total.generated, total.streamedMs);
  total.tokPerSecOverSpan = perSecond(total.generated, total.spanMs);
  total.outOnlyCeiling = perSecond(total.output, total.streamedMs);
  total.charsPerReasoningToken =
    total.reasoning > 0 && total.reasoningChars >= MIN_RATIO_CHARS
      ? total.reasoningChars / total.reasoning
      : null;
  total.charsPerOutputToken =
    total.output > 0 && total.visibleChars > 0 ? total.visibleChars / total.output : null;
  total.reasoningCharsPerSec = perSecond(total.reasoningChars, total.streamedMs);
  return { total, perCall };
}

const perSecond = (tokens, ms) => (ms > 0 ? tokens / (ms / 1000) : null);

// ---------------------------------------------------------------------------
// Comparison with the plugin
// ---------------------------------------------------------------------------

const ratio = (claimed, real) =>
  claimed !== null && real !== null && real > 0 && Number(claimed) > 0
    ? Number(claimed) / real
    : null;

function compare(summary, truth, plugin = null) {
  const rows = [
    ["generated tokens", summary.estTokens, truth.generated, "what the turn produced"],
    ["reported output", summary.outTokens ?? 0, truth.output, "the provider's own output counter"],
    ["thinking estimate", summary.thinkingTokens, truth.reasoning, "estimated vs actual reasoning"],
    ["prompt tokens", summary.promptTokens, truth.prompt, "summed over the turn's calls"],
    ["cache reads", summary.cachedTokens, truth.cacheRead, "cache reads attributed to the turn"],
    ["decode window ms", summary.decodeMs, truth.streamedMs, "time charged to decoding vs provably streamed"],
    ["turn time ms", summary.totalMs ?? 0, truth.spanMs, "wall clock of the same window"],
    ["model calls", summary.calls, truth.calls, "calls the windows covered"],
    ["usage payloads", summary.steps, truth.calls, "one payload per flush, not per call"],
  ].map(([label, claimed, real, note]) => ({
    label,
    claimed,
    real,
    factor: ratio(claimed, real),
    note,
  }));
  if (plugin !== null) {
    // The beta's own numbers. Each row names the numerator it divides: the
    // plugin and these rows reach the cache-shape decision independently, and a
    // folded-versus-disjoint disagreement is the difference between a matching
    // pair and a 1.7x factor about nothing. A `null` is a refusal, and a provider
    // row with no first-token time is a missing measurement; both print as a
    // dash, because both mean "no number here" rather than a rate of zero.
    const shapeNote =
      !plugin.cacheShape || truth.cacheShape === "mixed"
        ? ` · rows divide ${NUMERATOR_TEXT[truth.cacheShape]}`
        : plugin.cacheShape === truth.cacheShape
          ? ` · both divide ${NUMERATOR_TEXT[truth.cacheShape]}`
          : ` · plugin divides ${NUMERATOR_TEXT[plugin.cacheShape]}, rows ${NUMERATOR_TEXT[truth.cacheShape]}`;
    rows.push({
      label: "prefill / TTFT ms",
      claimed: plugin.prefillMs,
      real: truth.firstTtftMs,
      fmt: (value) => (typeof value === "number" && Number.isFinite(value) ? fmtMs(value) : "—"),
      factor: ratio(plugin.prefillMs, truth.firstTtftMs),
      note: "turn start → first token: plugin clock vs the provider's row",
    });
    rows.push({
      label: "prompt tok/s (β) 1st",
      claimed: plugin.tokPerSec,
      real: truth.firstPrefillTokPerSec,
      fmt: fmtRate,
      factor: ratio(plugin.tokPerSec, truth.firstPrefillTokPerSec),
      note: `one call both sides · β window verdict: ${plugin.verdict}${shapeNote}`,
    });
    rows.push({
      label: "prompt tok/s (β) pooled",
      claimed: plugin.pooled,
      real: truth.laterPrefillTokPerSec,
      fmt: fmtRate,
      factor: ratio(plugin.pooled, truth.laterPrefillTokPerSec),
      note:
        `over ${plugin.samples} later window${plugin.samples === 1 ? "" : "s"}` +
        (plugin.samples === 0
          ? ", none of which claimed a rate"
          : " · below the measured rate by design: these windows are whole gaps between" +
            " calls and hold every tool run in them, which is what the popover labels queue" +
            " included") +
        shapeNote,
    });
  }
  const rates = {
    claimedDecode: summary.tokPerSecDecode,
    claimedTurn: summary.tokPerSecTurn,
    claimedLive: summary.liveTokPerSec,
    ceiling: truth.tokPerSecCeiling,
    floor: truth.tokPerSecOverSpan,
    decodeVsCeiling: ratio(summary.tokPerSecDecode, truth.tokPerSecCeiling),
    liveVsCeiling: ratio(summary.liveTokPerSec, truth.tokPerSecCeiling),
    liveVsFloor: ratio(summary.liveTokPerSec, truth.tokPerSecOverSpan),
  };
  const flags = [];
  if (rates.decodeVsCeiling !== null && rates.decodeVsCeiling > 1.15) {
    flags.push(
      `impossible: the pill claims ${fmtRate(summary.tokPerSecDecode)} tok/s, and even crediting every generated token to the seconds the model was provably streaming caps this turn at ${
        fmtRate(truth.tokPerSecCeiling)
      } tok/s (${fmtX(rates.decodeVsCeiling)} over)`,
    );
  }
  if (
    rates.liveVsFloor !== null &&
    rates.liveVsCeiling !== null &&
    rates.liveVsFloor > 0.6 &&
    rates.liveVsCeiling < 1.4 &&
    rates.decodeVsCeiling !== null &&
    rates.decodeVsCeiling > 1.15
  ) {
    flags.push(
      `the live number (${fmtRate(
        summary.liveTokPerSec,
      )} tok/s) sits inside the measured band: the characters arrived at the rate the plugin estimated, so its chars/token calibration matched this turn's text, while the decode windows did not`,
    );
  }
  // A wrong exclusion verdict is the one error no window can show: the reasoning
  // tokens are either missing from the numerator or counted in it twice.
  if (truth.reasoning >= 50 && Number(summary.thinkingTokens ?? 0) === 0) {
    flags.push(
      `the provider counted ${fmtK(
        truth.reasoning,
      )} reasoning tokens and the plugin added no thinking at all: the exclusion verdict is off for this model, so every rate is short of those tokens (${fmtRate(
        truth.charsPerReasoningToken,
      )} reasoning chars per reasoning token measured here)`,
    );
  }
  if (truth.reasoning < 20 && Number(summary.thinkingTokens ?? 0) > 50) {
    flags.push(
      `the plugin added ${fmtK(
        summary.thinkingTokens,
      )} thinking tokens to calls that reported ${fmtK(
        truth.reasoning,
      )} reasoning tokens: the verdict claims the provider subtracts thinking, and this provider does not`,
    );
  }
  for (const [label, claimedKey, realKey, note] of [
    ["prompt tokens", "promptTokens", "prompt", "prompt"],
    ["cache reads", "cachedTokens", "cacheRead", "cache reads"],
    ["thinking estimate", "thinkingTokens", "reasoning", "thinking estimate"],
    ["generated tokens", "estTokens", "generated", "token total"],
  ]) {
    const factor = ratio(summary[claimedKey], truth[realKey]);
    if (factor !== null && (factor > 1.25 || factor < 0.8)) {
      flags.push(`${label} are off by ${fmtX(factor)} (${note}: ${fmtK(summary[claimedKey])} vs ${fmtK(truth[realKey])})`);
    }
  }
  // A turn that is never closed divides by every minute the user spent reading,
  // and no token was produced in any of them.
  if (Number(summary.totalMs ?? 0) > 10 * 60_000 && truth.spanMs > 0 &&
      Number(summary.totalMs) > 10 * truth.spanMs) {
    flags.push(
      `the turn's window is ${fmtMs(summary.totalMs)} while the calls inside it took ${fmtMs(
        truth.spanMs,
      )}: the turn stayed open across stretches nothing generated, so a whole-turn rate divides by time the model did not own`,
    );
  }
  const ttftFactor = plugin === null ? null : ratio(plugin.prefillMs, truth.firstTtftMs);
  if (ttftFactor !== null && ttftFactor > 1.25) {
    const floor =
      truth.firstPrefillTokPerSec === null
        ? ""
        : `, so its prompt rate is a floor under the ${fmtRate(
            truth.firstPrefillTokPerSec,
          )} tok/s the provider measured for that same first call`;
    flags.push(
      `the plugin's TTFT is ${fmtX(ttftFactor)} of the provider's own (${fmtMs(plugin.prefillMs)} against ${fmtMs(
        truth.firstTtftMs,
      )}): the extra is delivery and queueing this plugin cannot see${floor}`,
    );
  }
  if (ttftFactor !== null && ttftFactor < 0.8) {
    flags.push(
      `the plugin measured a shorter TTFT (${fmtMs(plugin.prefillMs)}) than the provider recorded (${fmtMs(
        truth.firstTtftMs,
      )}): the turn was anchored after the request started, so its prompt rate is too high by up to ${fmtX(1 / ttftFactor)}`,
    );
  }
  // First call against first call: the pooled rate is below the measured one for
  // a structural reason (tool runs inside its windows), so flagging that would be
  // flagging the label rather than a mistake.
  // The counter shape is a property of the provider, and a turn where the cache
  // reads do not exceed the prompt counter cannot tell the two apart. Both sides
  // then divide the smaller numerator, so print the cost of the assumption rather
  // than letting one rate stand as if it had been measured.
  if (
    plugin !== null &&
    plugin.tokPerSec !== null &&
    truth.firstShape === "folded" &&
    truth.firstCacheRead > 0 &&
    truth.firstDisjointTokPerSec !== null &&
    truth.firstDisjointTokPerSec > truth.firstPrefillTokPerSec
  ) {
    flags.push(
      `neither side can prove the cache-counter shape of this call: with disjoint counters its` +
        ` numerator would be ${fmtK(truth.firstComputed + truth.firstCacheRead)} rather than` +
        ` ${fmtK(truth.firstComputed)} tokens, and its rate ${fmtX(
          truth.firstDisjointTokPerSec / truth.firstPrefillTokPerSec,
        )} higher (${fmtRate(truth.firstDisjointTokPerSec)} tok/s)`,
    );
  }
  const promptFactor =
    plugin === null ? null : ratio(plugin.tokPerSec, truth.firstPrefillTokPerSec);
  if (promptFactor !== null && promptFactor > 1.25) {
    flags.push(
      `the β prompt rate claims ${fmtX(promptFactor)} of what the provider's rows measure (${fmtRate(
        plugin.tokPerSec,
      )} vs ${fmtRate(
        truth.firstPrefillTokPerSec,
      )} tok/s for that same first call): the numerator held tokens this window never computed, and a prompt counter read as the wrong cache shape is how that happens`,
    );
  }
  // The two sides decide the counter shape independently: the plugin from the
  // steps it watched, these rows from the calls it read. Disagreeing means the
  // steps do not cover the calls the way this file assumes, and comparing the two
  // rates would be comparing two different numerators.
  if (
    plugin !== null &&
    plugin.cacheShape &&
    truth.cacheShape &&
    truth.cacheShape !== "mixed" &&
    plugin.cacheShape !== truth.cacheShape
  ) {
    flags.push(
      `the plugin divided ${NUMERATOR_TEXT[plugin.cacheShape]} where these rows divide` +
        ` ${NUMERATOR_TEXT[truth.cacheShape]}: its steps group this window's calls differently` +
        " than the provider's rows do, so its rate is not comparable with these",
    );
  }
  if (plugin !== null && plugin.tokPerSec !== null && truth.firstPrefillTokPerSec === null) {
    flags.push(
      "the provider recorded no first-token time for the call this window begins with, so the" +
        " two prompt tok/s rows have nothing to divide: the β rate stands alone here rather" +
        " than agreeing with a measurement",
    );
  }
  const payloadRatio = ratio(summary.steps, truth.calls);
  if (payloadRatio !== null && payloadRatio < 0.9) {
    flags.push(
      `${truth.calls} model calls produced ${summary.steps} usage payloads: a window covers a group of calls, so its rate is a group average at best`,
    );
  }
  return { rows, rates, flags, plugin };
}

// ---------------------------------------------------------------------------
// Replay the plugin's own meter over a rebuilt event stream
// ---------------------------------------------------------------------------

/** Feed `reduceMeter` the payloads Paseo sends for these calls.
 *
 * `cumulative` sends session-summed counters (the shape that makes the plugin's
 * differences right), `perCall` sends each call's own numbers, and
 * `coldHistory` is `cumulative` after an attach that never learned a baseline:
 * the first payload then carries everything the session had accumulated before
 * the window, which is what an unseeded `agent.lastUsage` looks like. A rate
 * that appears in only one variant is a counter-shape bug, not a measurement. */
function replay(calls, options) {
  const meter = loadMeter();
  const history = options.history ?? { output: 0, input: 0, cached: 0 };
  const variants = [
    { name: "cumulative", cumulative: true, baseline: history, seed: "turn" },
    { name: "perCall", cumulative: false, baseline: history, seed: "turn" },
    // The two that show the leak: a window that began with no baseline at all
    // (`never`), and a baseline learned before the turn as it should be
    // (`before`, the control).
    { name: "no-baseline", cumulative: true, baseline: history, seed: "never" },
    { name: "pre-seeded", cumulative: true, baseline: history, seed: "before" },
  ];
  const results = {};
  for (const variant of variants) {
    let outSum = variant.baseline.output;
    let inSum = variant.baseline.input;
    let cachedSum = variant.baseline.cached;
    const seedEvent = {
      t: "usage",
      at: calls[0].created - (variant.seed === "before" ? 1_000 : 0),
      usage: { output: outSum, input: inSum, cached: cachedSum },
    };
    let state = meter.reduceMeter(meter.initialMeterState(), {
      t: "turn_started",
      at: calls[0].created,
      turnId: "replay",
    });
    if (variant.seed === "turn") {
      // The counters arrive once the turn is already being followed, and the
      // plugin has never seen them: the whole session history is this step's
      // difference.
      state = meter.reduceMeter(state, { ...seedEvent, at: calls[0].created });
    }
    if (variant.seed === "before") {
      state = meter.reduceMeter(meter.initialMeterState(), seedEvent);
      state = meter.reduceMeter(state, {
        t: "turn_started",
        at: calls[0].created,
        turnId: "replay",
      });
    }
    for (const call of calls) {
      for (const part of call.parts) {
        if (part.kind !== "reasoning" || part.chars <= 0 || part.finished <= part.started) continue;
        // A reasoning block arrives as a stream: one chunk per 250 ms, so the
        // meter sees characters arriving at the pace it would see them live.
        const chunks = Math.max(1, Math.round((part.finished - part.started) / 250));
        // The first chunk lands on the block's recorded start rather than one
        // step into it: text arriving 250 ms late would make the meter's TTFT
        // late by exactly that, and the first prompt window of every replayed
        // turn would read low for a reason that belongs to this file.
        for (let i = 1; i <= chunks; i += 1) {
          const from = Math.round((part.chars * (i - 1)) / chunks);
          const to = Math.round((part.chars * i) / chunks);
          state = meter.reduceMeter(state, {
            t: "text",
            at: part.started + ((part.finished - part.started) * (i - 1)) / chunks,
            key: `reasoning:${call.id}`,
            text: "x".repeat(Math.max(0, to - from)),
            kind: "reasoning",
          });
        }
      }
      if (call.visibleChars > 0) {
        state = meter.reduceMeter(state, {
          t: "text",
          at: call.completed - 1,
          key: call.id,
          text: "x".repeat(call.visibleChars),
        });
      }
      outSum += call.output;
      inSum += call.input;
      cachedSum += call.cacheRead;
      state = meter.reduceMeter(state, {
        t: "usage",
        at: call.completed,
        usage: {
          ...(variant.cumulative
            ? { output: outSum, input: inSum, cached: cachedSum }
            : { output: call.output, input: call.input, cached: call.cacheRead }),
          ctxMax: options.ctxMax ?? null,
          ctxUsed: call.input + call.cacheRead,
        },
      });
    }
    const endedAt = calls[calls.length - 1].completed;
    state = meter.reduceMeter(state, {
      t: "turn_ended",
      at: endedAt,
      kind: "completed",
      turnId: "replay",
    });
    const summary = meter.summarizeTurn(state, options.charsPerToken ?? 3.6, endedAt);
    // The beta prompt rate, from the same steps the plugin would show. Note what
    // replay can and cannot test: text is synthesized at the reasoning block's
    // recorded start, which is the provider's own first token, so the first
    // window's duration agrees with the database by construction. What replay
    // does test is the part that was arithmetic and not clock reading — the
    // numerator, the counter shape, and which windows refuse a rate — under all
    // four payload shapes. The delivery lag on top of a real TTFT only a trace
    // exported from the plugin itself can show, which is what `--trace` is for.
    const prompt = meter.prefillReport(
      state.steps,
      summary.prefillMs,
      "auto",
      options.promptCap ?? DEFAULT_PROMPT_CAP,
    );
    const firstRate = prompt.first?.tokPerSec ?? null;
    results[variant.name] = {
      ...summary,
      // Verdict plus its number when there is one: the shortest honest summary
      // of what the popover would have printed for this payload shape.
      promptVerdict:
        summary.prefillMs === null
          ? "no window"
          : `${prompt.first?.verdict ?? "no window"}` +
            (firstRate === null ? "" : ` ${fmtRate(firstRate)}`),
      pooledPromptTokPerSec: prompt.pooledTokPerSec,
    };
  }
  return results;
}

function loadMeter() {
  // `tsc -p tsconfig.test.json` emits relative to the inferred common root, so
  // the file is either directly in `.tmp-test` or under `client/`.
  const candidates = [
    path.join(ROOT, ".tmp-test", "meter.js"),
    path.join(ROOT, ".tmp-test", "client", "meter.js"),
  ];
  const file = candidates.find((candidate) => existsSync(candidate));
  if (!file) {
    throw new Error("the compiled meter is missing: run `npm test` once, then retry --replay");
  }
  return require(file);
}

// ---------------------------------------------------------------------------
// Rendering
// ---------------------------------------------------------------------------

const fmtK = (value) => {
  const n = Number(value ?? 0);
  if (!Number.isFinite(n)) return "—";
  return Math.abs(n) >= 1000
    ? `${(n / 1000).toFixed(Math.abs(n) >= 10_000 ? 0 : 1)}k`
    : String(Math.round(n));
};
/** A table cell: `fmtK` reads null as 0, and a dash is the truth. */
const fmtCell = (value) => (value === null || value === undefined ? "—" : fmtK(value));
const fmtMs = (ms) => {
  const value = Number(ms ?? 0);
  return value < 1000 ? `${Math.round(value)}ms` : `${(value / 1000).toFixed(1)}s`;
};
const fmtRate = (n) => (n === null || n === undefined || !Number.isFinite(n) ? "—" : Number(n).toFixed(1));
const fmtX = (n) => `${Number(n).toFixed(2)}x`;
const fmtClock = (ms) => new Date(Number(ms)).toISOString().slice(11, 19);

function renderReport(session, truth, beforeCalls = 0, history = null, windowNote = null) {
  const { total, perCall } = truth;
  console.log(`session ${session.id}${session.title ? ` — ${session.title}` : ""}`);
  if (session.directory) {
    console.log(`  ${session.directory}${session.agent ? ` · agent ${session.agent}` : ""}`);
  }
  if (windowNote) {
    console.log(
      `  window: ${windowNote} · ${total.calls} model call${total.calls === 1 ? "" : "s"} inside`,
    );
  }
  if (history && beforeCalls > 0) {
    console.log(
      `  ${beforeCalls} earlier calls: the provider's counters already stand at ${fmtK(
        history.output,
      )} out / ${fmtK(history.input)} in / ${fmtK(
        history.cached,
      )} cached before this window starts`,
    );
  }
  console.log(
    `  ${total.calls} model calls · ${fmtMs(total.spanMs)} of call time · of which ${fmtMs(
      total.streamedMs,
    )} provably streaming reasoning`,
  );
  console.log(
    `  generated ${fmtK(total.generated)} tok = ${fmtK(total.output)} out + ${fmtK(
      total.reasoning,
    )} reasoning · prompt ${fmtK(total.input)} new + ${fmtK(total.cacheRead)} cached + ${fmtK(
      total.cacheWrite,
    )} written`,
  );
  console.log(
    `  decode speed must lie between ${fmtRate(total.tokPerSecOverSpan)} tok/s (whole call span, prefill and tool runs included)` +
      ` and ${fmtRate(total.tokPerSecCeiling)} tok/s (every token over streaming seconds only)`,
  );
  console.log(
    `  reasoning streamed at ${fmtRate(total.reasoningCharsPerSec)} chars/s = ${fmtRate(
      total.reasoningCharsPerSec !== null ? total.reasoningCharsPerSec / 3.7 : null,
    )} tok/s at the plugin's 3.7 chars/tok`,
  );
  console.log(
    `  measured ratios: ${fmtRate(total.charsPerReasoningToken)} reasoning chars per reasoning token (plugin assumes 3.7)` +
      ` · ${fmtRate(total.charsPerOutputToken)} visible chars per reported output token`,
  );
  // What the beta plugin estimates, measured instead: the provider wrote when
  // each call's first token arrived, so prompt throughput needs no guess here.
  console.log(
    `  prompt processing: ${fmtRate(total.prefillTokPerSec)} tok/s over ${fmtK(total.prefillTokens)}` +
      // Which of the two cache-counter readings these are: the same counters
      // divided the other way differ by the cache reads, which is most of a
      // warm agent turn, so the numerator is part of the number.
      ` tok (${NUMERATOR_TEXT[total.cacheShape]}) in ${fmtMs(total.prefillMs)}` +
      ` (${total.prefillSamples} call${total.prefillSamples === 1 ? "" : "s"},` +
      ` per call ${fmtRate(total.prefillSlowest)}..${fmtRate(total.prefillFastest)} tok/s` +
      // The population the plugin's pooled row is measured against: every call but
      // the first, which is the TTFT row.
      (total.laterPrefillTokPerSec === null
        ? ""
        : ` · after the first call ${fmtRate(total.laterPrefillTokPerSec)} tok/s)`),
  );
  // A window over two providers whose counters differ has no single numerator, so
  // the aggregate above is two rates wearing one number: say what each model was
  // divided by rather than let the total stand for both.
  if (total.cacheShape === "mixed") {
    for (const model of total.byModel.slice(0, 4)) {
      console.log(
        `    ${String(model.model ?? "?").padEnd(24)} ${fmtRate(model.tokPerSec)} tok/s over` +
          ` ${fmtK(model.tokens)} tok (${NUMERATOR_TEXT[model.shape]}) in ${fmtMs(model.ms)}` +
          ` (${model.calls} calls)`,
      );
    }
  }
  console.log(
    `  cache load: ${fmtRate(total.cacheLoadTokPerSec)} tok/s over ${fmtK(total.cacheLoadTokens)}` +
      ` cached tok in ${fmtMs(total.cacheLoadMs)} (${total.cacheLoadSamples} call${
        total.cacheLoadSamples === 1 ? "" : "s"
      } where the cache carried the prompt — the rows the plugin shows)`,
  );
  console.log("");
  console.log(
    "  ceiling  over span   gen tok  streamed  span     c/tok  chars/s    prompt     ttft  prompt/s",
  );
  for (const call of perCall.slice(-20)) {
    console.log(
      `  ${fmtRate(call.ceiling).padStart(7)}  ${fmtRate(call.overSpan).padStart(9)}` +
        `  ${String(call.generated).padStart(7)}  ${fmtMs(call.streamedMs).padStart(8)}` +
        `  ${fmtMs(call.spanMs).padStart(6)}  ${fmtRate(call.charsPerReasoningToken).padStart(6)}` +
        `  ${fmtRate(call.reasoningCharsPerSec).padStart(7)}  ${fmtK(call.prompt).padStart(8)}` +
        `  ${(call.ttftMs > 0 ? fmtMs(call.ttftMs) : "—").padStart(8)}` +
        `  ${fmtRate(call.prefillTokPerSec).padStart(8)}`,
    );
  }
}

function renderComparison(comparison) {
  console.log("");
  console.log("plugin vs provider");
  console.log("                      claimed         real   factor   note");
  for (const line of comparison.rows) {
    console.log(
      `  ${String(line.label).padEnd(20)} ${String((line.fmt ?? fmtCell)(line.claimed)).padStart(10)}` +
        ` ${String((line.fmt ?? fmtCell)(line.real)).padStart(12)} ${String(
          line.factor === null ? "—" : fmtX(line.factor),
        ).padStart(8)}   ${line.note}`,
    );
  }
  const rate = comparison.rates;
  console.log("");
  console.log(
    `  rate   claimed: decode ${fmtRate(rate.claimedDecode)} · whole ${fmtRate(
      rate.claimedTurn,
    )} · live ${fmtRate(rate.claimedLive)} tok/s`,
  );
  console.log(
    `         measured band: ${fmtRate(rate.floor)} .. ${fmtRate(rate.ceiling)} tok/s` +
      (rate.decodeVsCeiling === null ? "" : `   (pill is ${fmtX(rate.decodeVsCeiling)} of the ceiling)`),
  );
  if (comparison.plugin) {
    console.log(
      `         β prompt windows: first ${comparison.plugin.verdict}` +
        (comparison.plugin.pooled === null
          ? ""
          : ` · pooled ${fmtRate(comparison.plugin.pooled)} tok/s over ${comparison.plugin.samples} window${
              comparison.plugin.samples === 1 ? "" : "s"
            }`),
    );
  }
  console.log("");
  if (comparison.flags.length === 0) {
    console.log("  ✓ nothing contradicted the measurement");
    return;
  }
  for (const flag of comparison.flags) console.log(`  ⚠ ${flag}`);
}

function renderReplay(replayed, truth) {
  console.log("");
  console.log("replayed through the plugin's own meter");
  console.log(
    "  variant       decode  whole tok/s      est tok   unmeasured    refused   thinking   prompt  prompt tok/s  steps  vs ceiling",
  );
  const rows = [["measured", null, truth.total]];
  for (const [variant, summary] of Object.entries(replayed)) rows.push([variant, summary, null]);
  for (const [variant, summary, measured] of rows) {
    if (measured) {
      console.log(
        `  ${variant.padEnd(13)} ${fmtRate(truth.total.tokPerSecOverSpan).padStart(6)}-${fmtRate(
          truth.total.tokPerSecCeiling,
        ).padStart(8)} ${"—".padStart(10)} ${String(
          fmtK(truth.total.generated),
        ).padStart(12)} ${"—".padStart(11)} ${"—".padStart(10)}` +
          ` ${String(fmtK(truth.total.reasoning)).padStart(10)} ${String(
            fmtK(truth.total.prompt),
          ).padStart(10)}` +
          // The provider's own prompt throughput: the number the plugin's β
          // estimate is measured against, in the column beside its own.
          ` ${fmtRate(truth.total.prefillTokPerSec).padStart(12)}` +
          ` ${String(truth.total.calls).padStart(6)} calls`,
      );
      continue;
    }
    const band =
      truth.total.tokPerSecCeiling !== null && summary.tokPerSecDecode !== null
        ? fmtX(summary.tokPerSecDecode / truth.total.tokPerSecCeiling)
        : "—";
    const leak =
      summary.unattributedTokens > 0 && truth.total.generated > 0
        ? ` ${fmtX(summary.unattributedTokens / Math.max(1, truth.total.generated))} of the turn's tokens had no window`
        : "";
    console.log(
      `  ${variant.padEnd(13)} ${fmtRate(summary.tokPerSecDecode).padStart(6)}` +
        ` ${fmtRate(summary.tokPerSecTurn).padStart(9)}` +
        ` ${String(fmtK(summary.estTokens)).padStart(12)}` +
        ` ${String(fmtK(summary.unattributedTokens)).padStart(11)}` +
        ` ${String(fmtK(summary.implausibleTokens)).padStart(10)}` +
        ` ${String(fmtK(summary.thinkingTokens)).padStart(10)}` +
        ` ${String(fmtK(summary.promptTokens)).padStart(10)}` +
        ` ${fmtRate(summary.pooledPromptTokPerSec).padStart(12)}` +
        ` ${String(summary.steps).padStart(6)}  ${band.padStart(9)}${leak}`,
    );
  }
  // The first window is the one the popover prints a rate for, so its verdict —
  // a number or the reason there is none — earns a line of its own.
  const firsts = Object.entries(replayed)
    .map(([variant, summary]) => `${variant} ${summary.promptVerdict ?? "—"}`)
    .join(" · ");
  console.log(
    `\n  β first window: ${firsts}` +
      ` (the provider measured ${fmtRate(truth.total.firstPrefillTokPerSec)} tok/s for that` +
      " same first call; the window this was replayed on is built from those same recorded" +
      " first tokens, so the pair tests the arithmetic and not the clock)",
  );
  if (truth.total.maxGapMs > 300_000) {
    console.log(
      `\n  ⚠ the replayed calls sit ${
        truth.total.maxGapMs >= 3_600_000
          ? `${(truth.total.maxGapMs / 3_600_000).toFixed(1)}h`
          : fmtMs(truth.total.maxGapMs)
      } apart at their widest: replay` +
        " folds every call of the window into one turn, so each idle minute lands inside that" +
        " turn's decode and prompt windows. Read those columns as a floor for the session, not" +
        " for a turn, or replay a shorter --minutes against the provider.",
    );
  }
  console.log(
    "  the pooled column is a floor and reads far below the measured rate on purpose: a" +
      " later call's window is the whole gap since the previous call's usage, replay synthesizes" +
      " no tool runs, and every tool run of the real session sits inside those windows.",
  );
  console.log(
    "\n  `unmeasured` is real work whose window had no rate resolution; `refused` is what the" +
      "\n  plausibility guard kept out of every total — provider history in a payload nobody had" +
      "\n  seeded, or an interrupted message's usage arriving late. Refused tokens appear in no" +
      "\n  total and no rate, and no variant may credit more than the window actually generated."
  );
  const leaked = Object.entries(replayed).filter(
    ([, summary]) =>
      summary.unattributedTokens + summary.implausibleTokens > truth.total.generated ||
      summary.estTokens > truth.total.generated * 2,
  );
  if (leaked.length > 0) {
    const worst = Math.max(...leaked.map(([, summary]) => summary.estTokens));
    console.log(
      `\n  ⚠ ${leaked.map(([name]) => name).join(", ")} claims ${fmtK(
        worst,
      )} tokens this window did not generate: a payload arrived with no baseline and its counters` +
        " were credited as this turn's work. That is the accounting Stage 1 guards against — see" +
        ' `client/meter.test.ts`: "a payload with no baseline is a baseline, not work".'
    );
  }
}

// ---------------------------------------------------------------------------
// Self-test: the measurement and the verdicts, without a database
// ---------------------------------------------------------------------------

function selftest() {
  const assert = require("node:assert/strict");
  const calls = [
    {
      id: "a",
      created: 1_000,
      completed: 21_000,
      firstToken: 2_000,
      input: 1_000,
      output: 100,
      reasoning: 800,
      cacheRead: 60_000,
      cacheWrite: 0,
      visibleChars: 0,
      streamedMs: 18_000,
      reasoningChars: 2_800,
      parts: [{ kind: "reasoning", started: 2_000, finished: 20_000, chars: 2_800 }],
    },
    {
      id: "b",
      created: 22_000,
      completed: 42_000,
      firstToken: 23_000,
      input: 500,
      output: 200,
      reasoning: 0,
      cacheRead: 61_000,
      cacheWrite: 0,
      visibleChars: 300,
      streamedMs: 0,
      reasoningChars: 0,
      parts: [{ kind: "tool", started: 23_000, finished: 33_000, chars: 0 }],
    },
  ];
  const truth = measure(calls).total;
  assert.equal(truth.calls, 2);
  assert.equal(truth.generated, 1_100);
  assert.equal(truth.streamedMs, 18_000, "only the reasoning window counts as provable decode time");
  assert.equal(truth.tokPerSecCeiling, 1_100 / 18);
  assert.equal(truth.tokPerSecOverSpan, 1_100 / 40);
  assert.equal(truth.charsPerReasoningToken, 3.5);
  const invented = compare(
    {
      estTokens: 3_300,
      outTokens: 300,
      thinkingTokens: 756,
      promptTokens: 480_000,
      cachedTokens: 240_000,
      decodeMs: 10_000,
      totalMs: 41_000,
      calls: 2,
      steps: 1,
      tokPerSecDecode: 330,
      tokPerSecTurn: 80,
      liveTokPerSec: 55,
    },
    truth,
  );
  assert.ok(invented.flags.some((flag) => flag.startsWith("impossible")), "a made-up rate is called impossible");
  assert.ok(invented.flags.some((flag) => flag.startsWith("the live number")));
  assert.ok(invented.flags.some((flag) => flag.startsWith("prompt tokens")));
  assert.ok(invented.flags.some((flag) => flag.startsWith("cache reads")));
  assert.ok(invented.flags.some((flag) => flag.includes("usage payloads")));
  const honest = compare(
    {
      estTokens: 1_100,
      outTokens: 300,
      thinkingTokens: 800,
      promptTokens: 122_500,
      cachedTokens: 121_000,
      decodeMs: 20_000,
      totalMs: 41_000,
      calls: 2,
      steps: 2,
      tokPerSecDecode: 50,
      tokPerSecTurn: 27,
      liveTokPerSec: 55,
    },
    truth,
  );
  assert.deepEqual(honest.flags, [], `a rate inside the band raises nothing: ${honest.flags.join("; ")}`);
  // The beta prompt rows. The fixture's first call: 1000 ms to its first token,
  // 1000 computed tokens, so 1000 tok/s; both calls together measure 750 tok/s.
  const promptTruth = { ...truth, firstTtftMs: 1000, firstPrefillTokPerSec: 1000 };
  assert.equal(truth.firstTtftMs, 1000, "the provider wrote when the first token arrived");
  assert.equal(truth.prefillTokPerSec, 750, "1500 computed tokens over 2 s of first tokens");
  assert.equal(truth.cacheLoadTokPerSec, 60_500, "both calls were served from cache");
  const beta = (over) => ({
    prefillMs: 1000,
    tokPerSec: 950,
    pooled: 240,
    samples: 2,
    verdict: "ok",
    ...over,
  });
  const betaSummary = { ...honest, flags: undefined };
  assert.deepEqual(
    compare(betaSummary, promptTruth, beta({})).flags.filter((flag) => /β|prompt rate/.test(flag)),
    [],
    "a rate within a fifth of the measured one, over a TTFT within a quarter, is the" +
      " accuracy the β label promises: " +
      compare(betaSummary, promptTruth, beta({})).flags.join("; "),
  );
  assert.equal(
    compare(betaSummary, promptTruth, beta({ tokPerSec: 2500 })).flags.some((flag) =>
      flag.includes("the β prompt rate claims"),
    ),
    true,
    "a prompt rate 2.5x the provider's own rows is a numerator read wrong",
  );
  assert.equal(
    compare(betaSummary, promptTruth, beta({ prefillMs: 3000 })).flags.some((flag) =>
      flag.includes("is a floor under"),
    ),
    true,
    "a TTFT three times the provider's row is delivery and queueing, and the rate is a floor",
  );
  assert.equal(
    compare(betaSummary, promptTruth, beta({ prefillMs: 400 })).flags.some((flag) =>
      flag.includes("too high"),
    ),
    true,
    "a TTFT shorter than the provider recorded means the turn was anchored after its request",
  );
  // The verifier divides what the plugin divides. These fixtures prove disjoint
  // counters (61k reads over a 500 tok prompt), so the numerator is
  // `input + cache writes`; a plugin that assumed folded counters divided a
  // different quantity, and that is not the same thing as a slower model.
  assert.equal(truth.cacheShape, "disjoint");
  assert.equal(truth.prefillTokens, 1_500, "1000 + 500 input, the reads not counted twice");
  assert.equal(
    compare(betaSummary, promptTruth, beta({ cacheShape: "folded" })).flags.some((flag) =>
      flag.includes("the plugin divided"),
    ),
    true,
    "two numerators are not two measurements of one thing",
  );
  const folded = measure([
    {
      id: "c",
      created: 0,
      completed: 3_000,
      firstToken: 1_000,
      input: 40_000,
      output: 100,
      reasoning: 0,
      cacheRead: 39_000,
      cacheWrite: 0,
      visibleChars: 10,
      streamedMs: 2_000,
      reasoningChars: 0,
      parts: [],
    },
  ]).total;
  assert.equal(folded.cacheShape, "folded", "39k reads inside a 40k prompt is a folded counter");
  assert.equal(folded.prefillTokens, 1_000, "the prompt counter already contains those reads");
  assert.equal(folded.prefillTokPerSec, 1_000, "1000 computed tokens over 1 s, not 40000");
  // The previous turn's last call, sitting inside the clock tolerance of this
  // turn's start, is not this turn's first call: its prompt divided by this
  // turn's TTFT would be the 1.7x factor this file exists to catch.
  const padded = measure(calls, { turnFrom: 22_000 }).total;
  assert.equal(padded.firstPrefillTokPerSec, 500, "the call at 22000 is this turn's first");
  assert.equal(padded.firstTtftMs, 1_000);
  assert.notEqual(
    measure(calls).total.firstPrefillTokPerSec,
    padded.firstPrefillTokPerSec,
    "without the boundary the earlier call is the one compared",
  );
  // A provider row with no first-token time is a missing measurement: the β rate
  // then stands alone rather than agreeing with something.
  const unmeasured = { ...promptTruth, firstTtftMs: null, firstPrefillTokPerSec: null };
  assert.ok(
    compare(betaSummary, unmeasured, beta({})).flags.some((flag) => flag.includes("stands alone")),
    "no first-token row is named, not read as a rate of zero",
  );
  assert.equal(
    compare(betaSummary, promptTruth, beta({ tokPerSec: null })).flags.some((flag) =>
      flag.includes("stands alone"),
    ),
    false,
    "a refusal needs no company",
  );
  console.log("selftest OK");
}

// ---------------------------------------------------------------------------

function readTrace(source) {
  const raw = source === "-" ? readFileSync(0, "utf8") : readFileSync(source, "utf8");
  const marker = "turn-speed: trace ";
  const lines = raw.split("\n").filter((line) => line.includes(marker));
  if (lines.length === 0) throw new Error(`${source} holds no turn-speed trace line`);
  const line = lines[lines.length - 1];
  const body = line.slice(line.indexOf(marker) + marker.length).trim();
  return JSON.parse(body.endsWith("}") ? body.slice(0, body.lastIndexOf("}") + 1) : body);
}

/**
 * The beta prompt windows, recomputed from the trace's own steps.
 *
 * The comparison has to divide what the plugin divided, so this calls the
 * plugin's real `prefillReport` over the exported steps rather than repeating
 * its arithmetic here. That needs the compiled meter (`npm test` builds it);
 * without it the TTFT row is still compared, and the rate row says so.
 */
function pluginPromptReport(trace, promptCap) {
  const steps = trace?.steps;
  if (!Array.isArray(steps) || steps.length === 0) return null;
  const prefillMs = trace.summary?.prefillMs ?? null;
  // A step's payload count is what lets a window be called one model call's.
  // Traces exported before the beta rows do not carry it, and a window of those
  // would be refused for a reason that belongs to the export rather than to the
  // turn, so this names the export instead.
  if (steps.some((step) => typeof step.payloads !== "number")) {
    return {
      prefillMs,
      tokPerSec: null,
      pooled: null,
      samples: 0,
      cacheShape: null,
      verdict: "steps have no payload counts — export the trace from the β build",
    };
  }
  let meter;
  try {
    meter = loadMeter();
  } catch {
    return {
      prefillMs,
      tokPerSec: null,
      pooled: null,
      samples: 0,
      cacheShape: null,
      verdict: "meter not built — run `npm test` to compare the β rate",
    };
  }
  const report = meter.prefillReport(steps, prefillMs, "auto", promptCap ?? DEFAULT_PROMPT_CAP);
  return {
    prefillMs,
    tokPerSec: report.first?.tokPerSec ?? null,
    pooled: report.pooledTokPerSec,
    samples: report.samples,
    // Which numerator `prefillReport` just divided, read off the same proof the
    // report used. Under `auto` a turn proves disjoint counters or assumes folded
    // ones, and the assumption moves the rate by the cache reads.
    cacheShape: meter.turnReportsSeparateCache(steps) ? "disjoint" : "folded",
    verdict:
      report.first?.verdict ?? "no first window (the turn was not observed from its start)",
  };
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.selftest) return selftest();
  const trace = args.trace ? readTrace(args.trace) : null;
  const db = openDatabase(args.db);
  const sessionId = args.session ?? listSessions(db, args.dir)[0]?.id;
  if (!sessionId) throw new Error("no session found (pass --session or --dir)");
  const session = listSessions(db).find((row) => row.id === sessionId) ?? { id: sessionId };
  // Everything the session ever did is read, because the counters the plugin
  // differences against are cumulative: what happened before the window is part
  // of what the first payload of the window contains.
  const all = readCalls(db, sessionId, 0);
  if (all.length === 0) throw new Error("no model calls in this session");
  // An exported trace names the turn it measured, and that beats any
  // wall-clock guess: `--minutes` cannot know when the turn ran.
  const observedFrom = trace?.turn?.seededFrom ?? null;
  const window = trace?.turn?.startedAt
    ? {
        // A turn discovered mid-flight: the plugin never saw the calls before
        // it attached, so comparing them against its totals invents a defect it
        // cannot have made.
        from: Math.max(trace.turn.startedAt, observedFrom ?? 0) - 5_000,
        to: (trace.turn.endedAt ?? trace.turn.startedAt) + 5_000,
        note: `the trace's own turn (${fmtClock(trace.turn.startedAt)} .. ${fmtClock(
          trace.turn.endedAt ?? trace.turn.startedAt,
        )}, agent ${String(trace.agentId).slice(0, 8)}, model ${trace.model ?? "?"})` +
          (observedFrom === null
            ? ""
            : `\n  partly observed: the plugin attached at ${fmtClock(
                observedFrom,
              )}, so calls before that are not this turn's doing`),
      }
    : args.from !== null || args.to !== null
      ? {
          from: args.from ?? 0,
          to: args.to ?? Number.MAX_SAFE_INTEGER,
          // UTC, because that is what an ISO timestamp without `Z` was read as on
          // some machines and as local time on others: printing the epoch this tool
          // actually used is the only unambiguous label.
          note:
            `--from ${new Date(args.from ?? 0).toISOString().slice(0, 16)}Z` +
            (args.to === null ? "" : ` .. ${new Date(args.to).toISOString().slice(0, 16)}Z`),
        }
      : {
          from: Date.now() - Math.max(1, args.minutes) * 60_000,
          to: Number.MAX_SAFE_INTEGER,
          note: `the last ${args.minutes} min (--minutes)`,
        };
  let picked = all.filter((call) => call.created >= window.from && call.created <= window.to);
  if (args.calls > 0 && !trace) picked = picked.slice(-args.calls);
  // A trace names the turn it measured, and keeping only the last N calls of it
  // would drop that turn's first call — the one both β rows are about.
  const callNote =
    args.calls > 0 && trace
      ? `  note: --calls ${args.calls} ignored: the trace selects the calls it measured`
      : null;
  if (picked.length === 0) {
    throw new Error(
      `no model calls in ${window.note} — the trace and the session do not overlap,` +
        " or the turn belongs to another session",
    );
  }
  const before = all.slice(0, all.length - picked.length);
  const history = before.reduce(
    (sum, call) => ({
      output: sum.output + call.output,
      input: sum.input + call.input,
      cached: sum.cached + call.cacheRead,
    }),
    { output: 0, input: 0, cached: 0 },
  );
  const truth = measure(picked, {
    // Where the traced turn began, with no clock tolerance: this only decides
    // which call counts as "first" for the β rows.
    turnFrom: trace?.turn?.startedAt ? Math.max(trace.turn.startedAt, observedFrom ?? 0) : null,
  });
  if (args.json) {
    console.log(JSON.stringify({ db: args.db, backend: db.kind, session, history, ...truth }, null, 2));
    return;
  }
  console.log(`database ${args.db} [${db.kind}]`);
  renderReport(session, truth, before.length, history, window.note);
  if (callNote) console.log(callNote);
  if (trace) {
    if (trace.turn?.startedAt && truth.total.last > 0 && trace.agentId) {
      // Nothing links a Paseo agent id to a provider session id, but a turn
      // ending minutes before the last recorded call is the wrong session.
      const drift = Math.abs(truth.total.last - (trace.turn.endedAt ?? truth.total.last));
      if (drift > 120_000) {
        console.log(
          `  note: the trace's turn ends ${fmtMs(drift)} from the last recorded call of this` +
            " session — check the session belongs to this agent",
        );
      }
    }
    renderComparison(
      compare(trace.summary, truth.total, pluginPromptReport(trace, args.promptCap)),
    );
    if (args.replay) {
      renderReplay(
        replay(picked, {
          ctxMax: trace.counters?.ctxMax ?? null,
          charsPerToken: trace.charsPerToken,
          promptCap: args.promptCap,
          history,
        }),
        truth,
      );
    }
  } else if (args.replay) {
    renderReplay(replay(picked, { history, promptCap: args.promptCap }), truth);
  }
}

try {
  main();
} catch (error) {
  console.error(`verify-against-db: ${error?.message ?? error}`);
  process.exit(1);
}
