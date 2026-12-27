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
function relayIndex(day, files) {
  const start = shift(day, 0);
  const end = shift(day, 1);
  const buckets = new Map();
  for (const date of [dayKey(start - 1), day, dayKey(end)]) {
    const file = files.get(date);
    if (!file) continue;
    for (const line of readFileSync(file.path, "utf8").split("\n")) {
      let r;
      try { r = JSON.parse(line); } catch { continue; }
      if (typeof r?.agentId !== "string" || !Number.isFinite(r.ts) || r.ts < start - WINDOW || r.ts >= end + WINDOW) continue;
      const key = r.agentId + ":" + (r.agentId === "grok" ? "*" : r.completion);
      if (!buckets.has(key)) buckets.set(key, []);
      const prefix = r.agentId + "-sess-";
      const session = typeof r.instanceId === "string" && r.instanceId.startsWith(prefix)
        ? digest(r.instanceId.slice(prefix.length)) : null;
      buckets.get(key).push({ ts: r.ts, prompt: r.prompt, cached: r.cached, model: r.model, session });
    }
  }
  return buckets;
}

// Match individual events, never an entire thread or the current takeover
// setting. Consume one relay observation per match, including parallel calls.
// Session anchors (MiniMax Code managed rows) pass ignoreModel: the row carries
// the client's own model name while the relay records the resolved wire model,
// and the exact prompt/completion check already identifies the observation.
function matchesRelay(row, buckets, ignoreModel = false) {
  const key = row.agentId + ":" + (row.group ? "*" : row.completion);
  const candidates = buckets.get(key);
  if (!candidates) return false;
  let best = -1;
  let distance = Infinity;
  for (let i = 0; i < candidates.length; i++) {
    const r = candidates[i];
    const dt = Math.abs(row.ts - r.ts);
    if (dt > WINDOW || dt >= distance) continue;
    const sameSession = row.session && row.session === r.session;
    if (r.session && row.session && !sameSession && row.agentId !== "workbuddy") continue;
    if (row.group) {
      // Grok writes a per-model total for the turn, not one row per call.
      if (row.model && r.model && !row.model.endsWith(r.model)) continue;
    } else {
      if (r.prompt !== row.prompt && r.prompt !== row.prompt - row.cached
        && r.prompt !== row.prompt + (r.cached || 0)) continue;
      if (!sameSession && !ignoreModel && row.model && r.model && row.model !== r.model
        && !row.model.endsWith("/" + r.model) && !row.model.endsWith("~" + r.model) && dt > 5000) continue;
    }
    best = i;
    distance = dt;
  }
  if (best < 0) return false;
  candidates.splice(best, 1);
  return true;
}

function publicRow(row) {
  return {
    rid: "session-" + row.rid, ts: row.ts, agentId: row.agentId,
    source: "direct", providerId: "@direct", model: row.model ?? "未知模型",
    prompt: row.prompt, completion: row.completion, cached: row.cached,
    ok: null, ttftMs: null, durationMs: null, ...(row.group ? { group: true } : {}),
    ...(row.relayAnchor ? { relayAnchor: true } : {}),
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
  const published = new Map();
  let relay = new Map();
  let firstPass = true;
  let lastDay;
  const dirty = new Set();
  const active = new Map();
  const titles = new Map();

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
      const upgrade = cursor && !cursor.timingVersion;
      if (cursor?.revision === source.revision && !(upgrade && source.database)) {
        updateActivity(source, cursor);
        continue;
      }
      db.exec("BEGIN");
      try {
        const next = readSource(source, upgrade ? null : cursor, insert, cutoff, annotate);
        const { titles: nextTitles, ...state } = next;
        state.timingVersion = 1;
        if (nextTitles instanceof Map) {
          titles.clear();
          for (const [key, value] of nextTitles) titles.set(key, value);
        }
        save.run(source.key, JSON.stringify(state));
        db.exec("COMMIT");
        updateActivity(source, state);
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
    if (changes && !dirty.size) return { changed, ...stats, titles };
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
    for (const day of dirty) {
      if (day < first || day > today) continue;
      const start = shift(day, 0);
      const end = shift(day, 1);
      // Include events at either boundary when consuming relay matches so a
      // single request cannot suppress a second event on the next day.
      const entries = byTime.all(start - WINDOW, end + WINDOW);
      if (!entries.length && !published.has(day)) continue;
      const buckets = relayIndex(day, files);
      const rows = [];
      // Point into the already reconciled rows. The digest and timing stay
      // private to the board and terminal readers, including when a late relay match
      // causes an entire day's references to be replaced.
      const sessions = new Map();
      for (const { value } of entries) {
        const row = JSON.parse(value);
        const matched = matchesRelay(row, buckets, row.relayAnchor === true);
        if (row.relayAnchor) {
          // 会话锚只在中继看到这笔请求时留行：它把中继流量归到所属对话（会话
          // 引用供看板分会话行），自身不进直连账也不进请求日志。
          if (!matched || row.ts < start || row.ts >= end) continue;
          const key = row.agentId + ":" + (row.session ?? "");
          if (!sessions.has(key)) sessions.set(key, []);
          sessions.get(key).push({ index: rows.length, relayAnchor: true, ...row.timing });
          rows.push(publicRow(row));
          continue;
        }
        if (matched || row.ts < start || row.ts >= end) continue;
        if (!row.managedProjection) {
          const key = row.agentId + ":" + (row.session ?? "");
          if (!sessions.has(key)) sessions.set(key, []);
          sessions.get(key).push({ index: rows.length, ...row.timing });
        }
        rows.push(publicRow(row));
      }
      if (!rows.length && !published.has(day)) continue;
      const signature = digest(rows, [...sessions]);
      if (published.get(day) === signature) continue;
      if (rows.length) published.set(day, signature);
      else published.delete(day);
      changed.push({ day, rows, sessions });
    }
    dirty.clear();
    return { changed, ...stats, titles };
  }
  return { sync, close: () => db.close() };
}
