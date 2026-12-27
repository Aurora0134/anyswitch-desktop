import { mkdirSync, readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { dayKey } from "../../shared/usage-journal.mjs";
import { ACTIVITY_TTL, digest } from "./events.mjs";
import { readSource, sources, usageRoots } from "./sources.mjs";

function shift(day, delta) {
  const [y, m, d] = day.split("-").map(Number);
  return new Date(y, m - 1, d + delta).getTime();
}

function relayFiles(dir, first) {
  const files = new Map();
  for (const name of readdirSync(dir)) {
    const day = /^requests-(\d{4}-\d{2}-\d{2})\.jsonl$/.exec(name)?.[1];
    if (!day || day < first) continue;
    const path = join(dir, name);
    const stat = statSync(path, { throwIfNoEntry: false });
    if (stat) files.set(day, { path, revision: [stat.size, stat.mtimeMs, stat.ino].join(":") });
  }
  return files;
}

const WINDOW = 90_000;
const MCODE_ANCHOR_VERSION = 1;

function validMcodeRequest(r) {
  return r.ok === true && Number.isSafeInteger(r.prompt) && r.prompt >= 0
    && Number.isSafeInteger(r.completion) && r.completion >= 0 && r.prompt + r.completion > 0
    && (r.cached == null || (Number.isSafeInteger(r.cached) && r.cached >= 0));
}

function relayIndex(start, end, files, output) {
  const buckets = new Map();
  for (let time = shift(dayKey(start), -1); time <= end; time = shift(dayKey(time), 1)) {
    const date = dayKey(time);
    const file = files.get(date);
    if (!file) continue;
    for (const line of readFileSync(file.path, "utf8").split("\n")) {
      let r;
      try { r = JSON.parse(line); } catch { continue; }
      if (typeof r?.agentId !== "string" || !Number.isFinite(r.ts)) continue;
      // MCode records request starts. A slow response may finish in the next
      // journal file well beyond midnight, even when its start is in range.
      const durationMs = Number.isFinite(r.durationMs) && r.durationMs > 0 ? r.durationMs : null;
      const matchAt = r.agentId === "mcode" ? r.ts - (durationMs ?? 0) : r.ts;
      if (matchAt < start - WINDOW || matchAt >= end + WINDOW) continue;
      if (r.agentId === "mcode") {
        // Failed or unattributed requests also occupy the relay's wall clock.
        if (durationMs) output.get(dayKey(matchAt))?.relayWork.push([matchAt, r.ts]);
        if (!validMcodeRequest(r)) continue;
      }
      const key = r.agentId + ":" + (r.agentId === "grok" ? "*" : r.completion);
      if (!buckets.has(key)) buckets.set(key, []);
      const prefix = r.agentId + "-sess-";
      const session = typeof r.instanceId === "string" && r.instanceId.startsWith(prefix)
        ? digest(r.instanceId.slice(prefix.length)) : null;
      const { ts, prompt, completion, cached, model, ttftMs, stream } = r;
      buckets.get(key).push({ ts, matchAt, prompt, completion, cached, model, session, ttftMs, durationMs, stream });
    }
  }
  return buckets;
}

// Match individual events, never an entire thread or the current takeover
// setting. Consume one relay observation per match, including parallel calls.
// MCode anchors carry a client alias, not the resolved wire model.
function* relayCandidates(row, buckets) {
  const key = row.agentId + ":" + (row.group ? "*" : row.completion);
  for (const r of buckets.get(key) ?? []) {
    if (r.used) continue;
    const dt = Math.abs(row.ts - r.matchAt);
    if (dt > WINDOW) continue;
    const sameSession = row.session && row.session === r.session;
    if (r.session && row.session && !sameSession && row.agentId !== "workbuddy") continue;
    if (row.group) {
      // Grok writes a per-model total for the turn, not one row per call.
      if (row.model && r.model && !row.model.endsWith(r.model)) continue;
    } else {
      if (r.prompt !== row.prompt && r.prompt !== row.prompt - row.cached
        && r.prompt !== row.prompt + (r.cached || 0)) continue;
      if (!sameSession && !row.relayAnchor && row.model && r.model && row.model !== r.model
        && !row.model.endsWith("/" + r.model) && !row.model.endsWith("~" + r.model) && dt > 5000) continue;
    }
    yield { row, r, dt };
  }
}

function matchesRelay(row, buckets) {
  let best;
  for (const candidate of relayCandidates(row, buckets)) {
    if (!best || candidate.dt < best.dt) best = candidate;
  }
  if (!best) return null;
  best.r.used = true;
  return best.r;
}

// Reserve successful requests for identified anchors before ordinary
// deduplication. A nearby direct call can have the same token counts.
function matchAnchors(entries, buckets) {
  const pairs = [];
  for (const row of entries) {
    if (row.agentId !== "mcode" || !row.relayAnchor || !row.session) continue;
    for (const pair of relayCandidates(row, buckets)) pairs.push(pair);
  }
  const matches = new Map();
  for (const { row, r } of pairs.sort((a, b) => a.dt - b.dt)) {
    if (r.used || matches.has(row)) continue;
    r.used = true;
    matches.set(row, r);
  }
  return matches;
}

// Board-only samples carry measurements from one request, never the local
// turn duration, instance ID or other journal metadata.
function anchorSample(r) {
  const { durationMs } = r;
  const ttftMs = Number.isFinite(r.ttftMs) && r.ttftMs > 0 ? r.ttftMs : null;
  const genDurationMs = r.stream === true && ttftMs != null && durationMs > ttftMs
    ? durationMs - ttftMs : null;
  return {
    agentId: "mcode", relayAnchor: true, startAt: r.matchAt, ts: r.ts, model: r.model ?? null,
    prompt: r.prompt, completion: r.completion, cached: r.cached ?? null,
    ttftMs, durationMs, genDurationMs,
  };
}

function publicRow(row) {
  return {
    rid: "session-" + row.rid, ts: row.ts, agentId: row.agentId,
    source: "direct", providerId: "@direct", model: row.model ?? "未知模型",
    prompt: row.prompt, completion: row.completion, cached: row.cached,
    ok: null, ttftMs: null, durationMs: null, ...(row.group ? { group: true } : {}),
  };
}

// One writer, owned by the panel worker. File offsets and their events commit
// together. Moving an archive or replaying after a crash reuses event IDs.
export function createUsageIndex({ dir, roots = usageRoots(), relayDir = dir, now = Date.now, onError = () => {} }) {
  mkdirSync(dir, { recursive: true });
  const db = new DatabaseSync(join(dir, "session-usage.sqlite"));
  db.exec("PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL;" +
    "CREATE TABLE IF NOT EXISTS cursors (key TEXT PRIMARY KEY, value TEXT NOT NULL);" +
    "CREATE TABLE IF NOT EXISTS events (rid TEXT PRIMARY KEY, ts INTEGER NOT NULL, value TEXT NOT NULL);" +
    "CREATE INDEX IF NOT EXISTS events_ts ON events(ts)");
  const save = db.prepare("INSERT OR REPLACE INTO cursors VALUES (?, ?)");
  const readCursor = db.prepare("SELECT value FROM cursors WHERE key=?");
  const previous = db.prepare("SELECT value FROM events WHERE rid=?");
  const write = db.prepare("INSERT OR REPLACE INTO events VALUES (?, ?, ?)");
  const byTime = db.prepare("SELECT value FROM events WHERE ts>=? AND ts<? ORDER BY ts, rid");
  // A request can compete with an event on the other side of midnight.
  // Join those dates before matching, including after a late local insert.
  const nearMidnight = db.prepare("SELECT 1 FROM events WHERE ts>=? AND ts<=?"
    + " AND json_extract(value, '$.agentId')='mcode' LIMIT 1");
  function touchesBoundary(time) {
    return !!nearMidnight.get(time - WINDOW, time + WINDOW);
  }
  const published = new Map();
  let relay = new Map();
  let firstPass = true;
  let lastDay;
  const dirty = new Set();
  const active = new Map();

  function updateActivity(source, cursor) {
    const state = cursor.state;
    const turns = state?.open ? Object.values(state.open) : state?.activity ? [state.activity] : [];
    if (!turns.length || state.managed) active.delete(source.key);
    else active.set(source.key, turns.map(t => ({
      agentId: source.agent, session: t.session ?? state.thread, start: t.start, last: t.last,
      timed: source.agent === "codex" ? state.turn?.start === t.start : !!state.open,
    })));
  }

  function sync(changes) {
    const time = now();
    const today = dayKey(time);
    const cutoff = shift(today, -89);
    const first = dayKey(cutoff);
    const cursors = changes ? null : new Map(db.prepare("SELECT * FROM cursors").all().map(r => [r.key, JSON.parse(r.value)]));
    const changed = [];
    if (today !== lastDay) dirty.add(today);
    lastDay = today;
    const stats = { scanned: 0, updated: 0, errors: 0 };
    function failed(agent, err) {
      stats.errors++;
      onError(agent, err.code ?? "scan_failed");
    }

    function insert(row) {
      if (row.ts < cutoff || row.ts > time + 60_000) return;
      const stored = previous.get(row.rid);
      if (stored) {
        const old = JSON.parse(stored.value);
        // Claude and Qoder can append partial projections of the same response.
        if (row.agentId !== "claude" && row.agentId !== "qoder" && row.agentId !== "kimi") {
          if (row.timing) annotate(row.rid, row.timing);
          return;
        }
        row.ts = Math.min(row.ts, old.ts);
        row.model ??= old.model;
        row.prompt = Math.max(row.prompt, old.prompt);
        row.completion = Math.max(row.completion, old.completion);
        if (old.managedProjection) row.managedProjection = true;
        row.timing ??= old.timing;
        if (old.cached != null) row.cached = Math.max(row.cached ?? 0, old.cached);
        if (JSON.stringify(row) === stored.value) return;
        dirty.add(dayKey(old.ts));
      }
      write.run(row.rid, row.ts, JSON.stringify(row));
      dirty.add(dayKey(row.ts));
      dirty.add(dayKey(row.ts - WINDOW));
      dirty.add(dayKey(row.ts + WINDOW));
      stats.updated++;
    }

    // A turn can finish in a later scan than its last usage event. Amend
    // that event in the same transaction as the cursor, without billing it.
    function annotate(rid, timing) {
      const stored = previous.get(rid);
      if (!stored) return;
      const row = JSON.parse(stored.value);
      const fields = Object.entries(timing).filter(([, v]) => v != null);
      const value = JSON.stringify({ ...row, timing: { ...row.timing, ...Object.fromEntries(fields) } });
      if (stored.value === value) return;
      write.run(rid, row.ts, value);
      dirty.add(dayKey(row.ts));
    }

    if (!changes) db.prepare("DELETE FROM events WHERE ts<?").run(cutoff);
    for (const source of sources(roots, cutoff, failed, changes)) {
      const cursor = cursors ? cursors.get(source.key) : JSON.parse(readCursor.get(source.key)?.value ?? "null");
      cursors?.delete(source.key);
      // Upgrade existing DB marks once. Large, unchanged archives can
      // wait for their next write before replaying the file for timing.
      // Older MCode marks passed managed rows without indexing them.
      const upgrade = cursor && (!cursor.timingVersion
        || (source.agent === "mcode" && cursor.anchorVersion !== MCODE_ANCHOR_VERSION));
      if (cursor?.revision === source.revision && !(upgrade && source.database)) {
        updateActivity(source, cursor);
        continue;
      }
      db.exec("BEGIN");
      try {
        const next = readSource(source, upgrade ? null : cursor, insert, cutoff, annotate);
        next.timingVersion = 1;
        if (source.agent === "mcode") next.anchorVersion = MCODE_ANCHOR_VERSION;
        save.run(source.key, JSON.stringify(next));
        db.exec("COMMIT");
        updateActivity(source, next);
        stats.scanned++;
      } catch (err) {
        db.exec("ROLLBACK");
        failed(source.agent, err);
      }
    }
    if (cursors) {
      const drop = db.prepare("DELETE FROM cursors WHERE key=?");
      for (const key of cursors.keys()) {
        drop.run(key);
        active.delete(key);
      }
    }
    for (const [key, turns] of active) {
      if (turns.every(t => t.last < time - ACTIVITY_TTL)) active.delete(key);
    }
    stats.activity = [...active.values()].flat();
    if (changes && !dirty.size) return { changed, ...stats };
    if (firstPass) {
      for (const { ts } of db.prepare("SELECT ts FROM events").iterate()) dirty.add(dayKey(ts));
      firstPass = false;
    }

    // A relay row may arrive after its session event. Reconcile the affected
    // days again, including both sides of local midnight.
    const files = relayFiles(relayDir, dayKey(cutoff - WINDOW));
    for (const day of new Set([...files.keys(), ...relay.keys()])) {
      if (files.get(day)?.revision === relay.get(day)?.revision) continue;
      for (const offset of [-1, 0, 1]) dirty.add(dayKey(shift(day, offset)));
    }
    relay = files;
    for (const day of published.keys()) {
      if (day >= first) continue;
      changed.push({ day, rows: [] });
      published.delete(day);
    }
    const processed = new Set();
    for (const day of dirty) {
      if (day < first || day > today || processed.has(day)) continue;
      let start = shift(day, 0);
      let end = shift(day, 1);
      while (start > cutoff && touchesBoundary(start)) start = shift(dayKey(start), -1);
      while (end <= time && touchesBoundary(end)) end = shift(dayKey(end), 1);
      const output = new Map();
      for (let at = start; at < end; at = shift(dayKey(at), 1)) {
        const date = dayKey(at);
        processed.add(date);
        output.set(date, { rows: [], sessions: new Map(), relayWork: [] });
      }
      const entries = byTime.all(start - WINDOW, end + WINDOW).map(({ value }) => JSON.parse(value));
      const buckets = relayIndex(start, end, files, output);
      const anchors = matchAnchors(entries, buckets);
      for (const row of entries) {
        const anchor = anchors.get(row);
        if (row.relayAnchor && !anchor) continue;
        if (!row.relayAnchor && matchesRelay(row, buckets)) continue;
        const target = output.get(dayKey(anchor?.matchAt ?? row.ts));
        if (!target) continue;
        const { rows, sessions } = target;
        // Keep the digest and timing private to board and terminal readers.
        if (!row.managedProjection) {
          const key = row.agentId + ":" + (row.session ?? "");
          if (!sessions.has(key)) sessions.set(key, []);
          const ref = anchor ? { relayAnchor: true } : row.timing;
          sessions.get(key).push({ index: rows.length, ...ref });
        }
        rows.push(anchor ? anchorSample(anchor) : publicRow(row));
      }
      for (const [date, { rows, sessions, relayWork }] of output) {
        const empty = !rows.length && !relayWork.length;
        if (empty && !published.has(date)) continue;
        const signature = digest(rows, [...sessions], relayWork);
        if (published.get(date) === signature) continue;
        if (empty) published.delete(date);
        else published.set(date, signature);
        changed.push({ day: date, rows, sessions, relayWork });
      }
    }
    dirty.clear();
    return { changed, ...stats };
  }
  return { sync, close: () => db.close() };
}
