import { closeSync, fstatSync, openSync, readdirSync, readSync, statSync, lstatSync, watch } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, sep } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { zstdDecompressSync } from "node:zlib";
import { defaultRoots, dshSessionFile, scanZstdFrames } from "../session-scan.mjs";
import { ACTIVITY_TTL, digest, parseUsage } from "./events.mjs";

export function usageRoots(home, env = process.env) {
  const roots = defaultRoots(home);
  const override = (...paths) => paths.find(path => typeof path === "string" && isAbsolute(path));
  const codex = override(env.CODEX_HOME) ?? dirname(roots.codex[0]);
  const grok = override(env.GROK_HOME) ?? dirname(roots.grok[0]);
  const mini = override(env.MINIMAX_DATA_DIR, env.MAVIS_DATA_DIR) ?? dirname(dirname(roots.mcode[0]));
  const buddy = override(env.WORKBUDDY_CONFIG_DIR, env.CODEBUDDY_CONFIG_DIR);
  roots.codex = [join(codex, "sessions"), join(codex, "archived_sessions")];
  roots.grok = [join(grok, "sessions"), join(grok, "archived_sessions")];
  if (buddy) roots.workbuddy = [join(buddy, "projects")];
  roots.kimi = [join(roots.kimi[0], "sessions")];
  if (override(env.CLAUDE_CONFIG_DIR)) roots.claude = [join(env.CLAUDE_CONFIG_DIR, "projects")];
  if (override(env.DSH_HOME)) roots.dsh = [join(env.DSH_HOME, "sessions")];
  if (override(env.PI_CODING_AGENT_DIR)) roots.pi = [join(env.PI_CODING_AGENT_DIR, "sessions")];
  if (override(env.XDG_DATA_HOME)) roots.opencode = [join(env.XDG_DATA_HOME, "opencode")];
  roots.opencode = [join(roots.opencode[0], "opencode.db")];
  roots.zcode = [join(roots.zcode[0], "cli", "db", "db.sqlite")];
  roots.mcode = [join(mini, "v2", "sqlite", "runtime-state.sqlite")];
  return roots;
}

const databases = new Set(["opencode", "zcode", "mcode"]);
const patterns = {
  codex: /^rollout-.*\.jsonl(?:\.zst)?$/,
  grok: /^updates\.jsonl$/,
  kimi: /^wire\.jsonl$/,
};

function* walk(agent, dir, depth, onError) {
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch (err) {
    if (err.code !== "ENOENT") onError(agent, err);
    return;
  }
  if (agent === "dsh" && depth === 2) {
    const path = dshSessionFile(dir);
    if (path) yield path;
    return;
  }
  const pattern = patterns[agent] ?? /\.jsonl$/;
  for (const entry of entries) {
    if (entry.isSymbolicLink()) continue;
    const path = join(dir, entry.name);
    if (entry.isDirectory() && depth < 6 && entry.name !== "tool-results") {
      yield* walk(agent, path, depth + 1, onError);
    } else if (entry.isFile() && pattern.test(entry.name)) yield path;
  }
}

// Watch only the existing usage roots. The full scan retries missing roots,
// missed notifications and renames. Never retain conversation content here.
export function watchSources(roots, notify) {
  const watches = new Map();
  return function refresh() {
    for (const [agent, paths] of Object.entries(roots)) {
      const database = databases.has(agent);
      for (const root of paths) {
        const dir = database ? dirname(root) : root;
        if (watches.has(root)) continue;
        try {
          const watcher = watch(dir, { recursive: !database }, (_, name) => {
            if (!name || isAbsolute(name)) return;
            if (database) {
              if (name === basename(root) || name === basename(root) + "-wal") notify(agent, root);
              return;
            }
            if (agent === "dsh" ? /\.jsonl(?:\.zstd)?$/.test(name)
              : (patterns[agent] ?? /\.jsonl$/).test(basename(name))) notify(agent, join(root, name));
          });
          watcher.on("error", () => watcher.close());
          watcher.on("close", () => watches.delete(root));
          watches.set(root, watcher);
        } catch { /* missing or unsupported root */ }
      }
    }
  };
}

// Apply the same depth, link and DSH generation rules as walk(), once
// per distinct changed file, immediately before scanning it.
function eligibleChange(agent, path, roots) {
  for (const root of roots) {
    const name = relative(root, path);
    if (!name || isAbsolute(name)) continue;
    const parts = name.split(sep);
    if (parts.length > 7 || parts.includes("..") || parts.includes("tool-results")) continue;
    let current = root;
    for (const part of parts) {
      current = join(current, part);
      if (lstatSync(current, { throwIfNoEntry: false })?.isSymbolicLink()) return false;
    }
    return agent !== "dsh" || (parts.length === 3 && dshSessionFile(dirname(path)) === path);
  }
  return false;
}

export function* sources(roots, cutoff, onError, changes) {
  for (const [agent, paths] of Object.entries(roots)) {
    const database = databases.has(agent);
    for (const root of changes ? changes[agent] ?? [] : paths) {
      for (const path of database || changes ? [root] : walk(agent, root, 0, onError)) {
        try {
          if (changes && !database && !eligibleChange(agent, path, paths)) continue;
          const st = statSync(path, { throwIfNoEntry: false });
          if (!st?.isFile() || (!database && st.mtimeMs < cutoff)) continue;
          const wal = database && statSync(path + "-wal", { throwIfNoEntry: false });
          const revision = [st.ino, st.size, st.mtimeMs, st.ctimeMs, wal?.size, wal?.mtimeMs].join(":");
          yield { agent, path, database, key: digest(agent, path), revision, inode: st.ino, size: st.size };
        } catch (err) {
          onError(agent, err);
        }
      }
    }
  }
}

const hints = {
  codex: /"(?:session_meta|turn_context|token_usage_record|token_count|thread_settings_applied|task_started|task_complete|turn_aborted)"/,
  dsh: /"(?:turn\/start|turn\/end|step\/start|assistant\/attempt|llm\/retry|assistant\/message|compaction\/summary)"/,
  kimi: /"(?:usage\.record|agent\.turn\.(?:started|ended)|turn\.(?:prompt|ended|cancel)|prompt\.(?:aborted|completed)|context\.append_loop_event|(?:human\.)?agent\.message\.appended)"/,
  grok: /"(?:turn_started|turn_completed|turn_cancelled|agent_message_chunk|agent_thought_chunk)"/,
  workbuddy: /"rawUsage"/,
};

const MAX_LINE = 16 * 1024 * 1024;
const MAX_FRAME = 256 * 1024 * 1024;
const CHUNK = 512 * 1024;

function readBytes(fd, start, length) {
  const buffer = Buffer.allocUnsafe(length);
  let pos = 0;
  while (pos < length) {
    const n = readSync(fd, buffer, pos, length - pos, start + pos);
    if (!n) throw new Error("file changed during scan");
    pos += n;
  }
  return buffer;
}

function anchor(fd, offset) {
  const n = Math.min(offset, 256);
  return digest(readBytes(fd, offset - n, n).toString("base64"));
}

// Cursor advances only through a newline or a complete compressed frame.
// Large tool output is skipped without retaining it in the cursor or database.
function scanFile(source, previous, emit, annotate) {
  const { path, agent, size } = source;
  const fd = openSync(path, "r");
  try {
    const resume = previous && previous.inode === source.inode && size > previous.size
      && previous.anchor === anchor(fd, previous.offset);
    const name = basename(path).replace(/\.jsonl(?:\.zst)?$/, "");
    const thread = ["dsh", "grok"].includes(agent) ? basename(dirname(path)) : name;
    const state = resume ? previous.state : { thread: digest(thread) };
    // Kimi uses <sessionId>/agents/<agentId>/wire.jsonl. Correct a resumed
    // cursor as well, without replaying the file or counting its usage twice.
    if (agent === "kimi") state.thread = digest(basename(dirname(dirname(dirname(path)))));
    let offset = resume ? previous.offset : 0;
    let pieces = [];
    let length = 0;
    function consume(bytes) {
      let start = 0;
      while (start < bytes.length) {
        const end = bytes.indexOf(10, start);
        const part = bytes.subarray(start, end < 0 ? bytes.length : end);
        length += part.length;
        if (length <= MAX_LINE) pieces.push(part);
        if (end < 0) break;
        if (length && length <= MAX_LINE) {
          const line = pieces.length === 1 ? part : Buffer.concat(pieces);
          const text = line.toString("utf8");
          if (!hints[agent] || hints[agent].test(text)) {
            let record;
            try { record = JSON.parse(text); } catch { /* malformed line */ }
            if (record) parseUsage(agent, record, state, emit, annotate);
          }
        }
        pieces = [];
        length = 0;
        start = end + 1;
      }
      return start;
    }
    if (/\.zst(d)?$/.test(path)) {
      // DSH appends many short frames. Codex archives may be a single large
      // frame. Grow the read only when the first frame does not fit.
      let budget = CHUNK;
      for (let pos = offset; pos < size;) {
        const bytes = readBytes(fd, pos, Math.min(budget, size - pos));
        const frames = scanZstdFrames(bytes);
        if (!frames.length) {
          if (pos + bytes.length === size) break;
          if (budget >= MAX_FRAME) throw new Error("compressed frame exceeds reader limit");
          budget *= 2;
          continue;
        }
        for (const frame of frames) {
          consume(zstdDecompressSync(bytes.subarray(frame.start, frame.end), { maxOutputLength: MAX_FRAME }));
          if (length === 0) offset = pos + frame.end;
        }
        pos += frames.at(-1).end;
        budget = CHUNK;
      }
    } else {
      for (let pos = offset; pos < size; pos += CHUNK) {
        const consumed = consume(readBytes(fd, pos, Math.min(CHUNK, size - pos)));
        if (consumed) offset = pos + consumed;
      }
    }
    if (fstatSync(fd).size < size) throw new Error("file truncated during scan");
    return { state, offset, anchor: anchor(fd, offset) };
  } finally {
    closeSync(fd);
  }
}

function scanDatabase(source, previous, emit, cutoff) {
  const { agent, path } = source;
  const db = new DatabaseSync(path, { readOnly: true, allowExtension: false });
  const marks = {};
  try {
    db.exec("PRAGMA query_only=ON; PRAGMA trusted_schema=OFF; BEGIN");
    const tables = db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map(r => r.name);
    const state = {};
    const consume = row => parseUsage(agent, row, state, emit);
    if (agent === "opencode") {
      // A changed-row query can omit other unfinished conversations.
      state.open = previous?.state?.open ?? {};
      const latest = new Map();
      for (const table of ["message", "session_message"]) {
        if (!tables.includes(table)) continue;
        const type = table === "message" ? "NULL" : "type";
        const columns = db.prepare("PRAGMA table_info(" + table + ")").all();
        const updated = columns.some(c => c.name === "time_updated") ? "time_updated" : "time_created";
        const from = updated === "time_updated" ? Math.max(previous?.marks[table] ?? cutoff, cutoff) : cutoff;
        const sql = "SELECT id, session_id, data, time_created, " + type + " AS type, " + updated
          + " AS changed FROM " + table + " WHERE " + updated + " >= ?";
        marks[table] = from;
        for (const row of db.prepare(sql).iterate(from)) {
          marks[table] = Math.max(marks[table], row.changed);
          if (latest.get(row.id)?.changed > row.changed) continue;
          let data;
          try { data = JSON.parse(row.data); } catch { continue; }
          // A migrated message keeps its ID. Prefer V2 on equal timestamps.
          if (!data || typeof data !== "object") continue;
          const { role, time, status, modelID, model, providerID, tokens, timing, durationMs, timeToFirstTokenMs, ttftMs, genDurationMs } = data;
          latest.set(row.id, { ...row, data: { role, time, status, modelID, model, providerID, tokens, timing, durationMs, timeToFirstTokenMs, ttftMs, genDurationMs } });
        }
      }
      for (const row of latest.values()) consume(row);
    } else if (agent === "zcode" && tables.includes("model_usage")) {
      // The cursor is pinned to the oldest running row, so this query
      // supplies every unfinished session, including simultaneous ones.
      state.open = {};
      const from = Math.max(previous?.marks.start ?? cutoff, cutoff);
      let running = Infinity;
      let last = from;
      const available = new Set(db.prepare("PRAGMA table_info(model_usage)").all().map(c => c.name));
      const columns = ["id", "session_id", "model_id", "provider_id", "status", "started_at", "completed_at",
        "duration_ms", "first_token_at", "time_to_first_token_ms",
        "input_tokens", "output_tokens", "cache_read_input_tokens", "cache_creation_input_tokens",
        "cancelled_by_user"].filter(c => available.has(c));
      const sql = "SELECT " + columns.join(",") + " FROM model_usage WHERE started_at >= ?";
      for (const row of db.prepare(sql).iterate(from)) {
        if (row.status === "running") running = Math.min(running, row.started_at);
        last = Math.max(last, row.started_at);
        consume(row);
      }
      marks.start = Math.min(last, running);
    } else if (agent === "mcode" && tables.includes("local_runtime_token_usage")) {
      marks.id = previous?.marks.id ?? 0;
      const columns = table => new Set(db.prepare("PRAGMA table_info(" + table + ")").all().map(c => c.name));
      const ingress = columns("local_runtime_turn_ingress");
      const hasTurns = columns("local_runtime_token_usage").has("turn_id")
        && ["turn_id", "session_id", "accepted_at_ms", "completed_at_ms", "status"].every(k => ingress.has(k));
      // 只用近期接收或仍有新用量的未结束轮次保行。旧的 accepted 标记不能无限续期。
      function noteTurn(row, time) {
        if (!row.session_id || !Number.isFinite(row.accepted_at_ms)) return;
        const session = digest(row.session_id);
        const last = Math.max(row.accepted_at_ms, time ?? 0);
        if (!state.open[session] || state.open[session].last < last) {
          state.open[session] = { start: row.accepted_at_ms, last, session };
        }
      }
      if (hasTurns) {
        state.open = {};
        const recent = db.prepare("SELECT session_id, accepted_at_ms FROM local_runtime_turn_ingress"
          + " WHERE accepted_at_ms >= ? AND status='accepted' AND completed_at_ms IS NULL");
        for (const row of recent.iterate(Date.now() - ACTIVITY_TTL)) noteTurn(row);
      }
      const sql = "SELECT u.id, u.session_id, u.model, u.ts, u.input_tokens, u.output_tokens, u.reasoning_tokens,"
        + " u.cache_read_tokens, u.cache_write_tokens"
        + (hasTurns ? ", t.accepted_at_ms, t.completed_at_ms, t.status" : "")
        + " FROM local_runtime_token_usage u"
        + (hasTurns ? " LEFT JOIN local_runtime_turn_ingress t ON t.turn_id=u.turn_id AND t.session_id=u.session_id" : "")
        + " WHERE u.id > ? ORDER BY u.id";
      // A turn can close after its last token row, with no new usage id.
      let pending = Infinity;
      for (const row of db.prepare(sql).iterate(marks.id)) {
        consume(row);
        if (row.status === "accepted" && row.completed_at_ms == null && row.accepted_at_ms >= cutoff) {
          pending = Math.min(pending, row.id - 1);
          noteTurn(row, row.ts);
        }
        marks.id = row.id;
      }
      marks.id = Math.min(marks.id, pending);
    }
    const expires = Date.now() - ACTIVITY_TTL;
    for (const [key, turn] of Object.entries(state.open ?? {})) {
      if (turn.last < expires) delete state.open[key];
    }
    return { marks, state };
  } finally {
    db.close();
  }
}

export function readSource(source, previous, emit, cutoff, annotate) {
  if (previous?.inode !== source.inode || previous?.size > source.size) previous = null;
  const result = source.database ? scanDatabase(source, previous, emit, cutoff) : scanFile(source, previous, emit, annotate);
  return { ...result, revision: source.revision, inode: source.inode, size: source.size };
}
