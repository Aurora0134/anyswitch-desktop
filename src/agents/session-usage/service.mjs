import { Worker } from "node:worker_threads";
import { trimRequestDetail } from "../../shared/usage-rollup.mjs";
import { dayKey } from "../../shared/usage-journal.mjs";
import { DEFAULT_SPARK_WINDOW_POINTS } from "../../relay/relay-settings.mjs";
import { getTtftColor, sampleCacheHitRate, sampleTps, windowTps } from "../agent-metrics.mjs";
import { ACTIVITY_TTL, digest } from "./events.mjs";

function cacheRate(sample) {
  return sample.cached == null ? null : sampleCacheHitRate(sample);
}

function usageSnapshot(samples, sinceMs, board = false, liveStart = Infinity) {
  const last = samples.at(-1);
  if (!last) return null;
  const turn = !board && (last.agentId === "codex" || last.agentId === "claude");
  const tokens = { prompt: 0, completion: 0, cached: 0 };
  // Turn end events can be later than the response carrying their usage.
  const timed = board ? samples.slice().sort((a, b) => (a.endAt ?? a.ts) - (b.endAt ?? b.ts)) : samples;
  let workMs = null;
  // Walk backwards by end time to count overlapping work just once.
  let boundary = liveStart;
  for (let i = samples.length - 1; i >= 0; i--) {
    const s = timed[i];
    tokens.prompt += s.prompt;
    tokens.completion += s.completion;
    if (s.cached == null) tokens.cached = null;
    else if (tokens.cached != null) tokens.cached += s.cached;
    if (turn || s.durationMs == null) continue;
    const end = s.endAt ?? s.ts;
    const start = Math.max(sinceMs, end - s.durationMs);
    workMs = (workMs ?? 0) + Math.max(0, Math.min(end, boundary) - start);
    boundary = Math.min(boundary, start);
  }
  const recent = samples.slice(-DEFAULT_SPARK_WINDOW_POINTS);
  // Timing fields can be sparse. Only measured samples enter each window.
  const latency = (board ? timed : recent).filter(s => s.ttftMs > 0).slice(-DEFAULT_SPARK_WINDOW_POINTS);
  const speed = board ? samples.filter(s => sampleTps(s) != null) : samples;
  return {
    lastAt: last.ts, model: last.model === "未知模型" ? null : last.model,
    ttftMs: board ? latency.at(-1)?.ttftMs ?? null : last.ttftMs,
    tps: windowTps(speed), cacheHitRate: cacheRate(last),
    workMs: turn ? last.durationMs : workMs, turn, tokens,
    requestCount: last.group ? null : samples.length,
    sparkHistory: {
      ttft: latency.map(s => Number((s.ttftMs / 1000).toFixed(2))),
      tps: speed.slice(-DEFAULT_SPARK_WINDOW_POINTS).map(sampleTps).filter(n => n != null),
      cache: recent.map(cacheRate).filter(n => n != null),
    },
  };
}

// TTFT and wall time may come from a completed turn. Only a measured
// generation window for the same output tokens can supply TPS.
function boardRow(samples, sinceMs, turns) {
  const liveStart = turns.reduce((at, t) => t.timed ? Math.min(at, t.start) : at, Infinity);
  const m = usageSnapshot(samples, sinceMs, true, liveStart);
  return {
    direct: true, liveStart, working: turns.length > 0,
    group: !!samples.at(-1).group,
    requests: samples.length, tokens: m.tokens, lastSeen: m.lastAt,
    cacheHitRate: m.cacheHitRate, sparkHistory: m.sparkHistory,
    lastTtftMs: m.ttftMs, ttftColor: getTtftColor(m.ttftMs),
    tps: m.tps, activeDurationMs: m.workMs,
  };
}

function liveRow({ liveStart, ...row }, now) {
  if (Number.isFinite(liveStart)) row.activeDurationMs = (row.activeDurationMs ?? 0) + Math.max(0, now - liveStart);
  return row;
}

// Only the resident panel starts a worker. Terminal samples are a separate
// view of its direct rows. They never feed the relay or the health metrics.
export function createSessionUsage({ dir, roots, interval = 30_000 }) {
  const days = new Map();
  const snapshots = new Map();
  const board = new Map();
  let activity = [];
  let titles = new Map();
  let titlesVersion = 0;
  let worker;
  let timer;
  let closed = false;
  let status = "loading";
  let logger;
  function schedule() {
    if (!closed) timer = setTimeout(scan, interval).unref();
  }
  function scan() {
    if (closed) return;
    if (!worker) {
      try {
        worker = new Worker(new URL("./worker.mjs", import.meta.url), { name: "session-usage", workerData: { dir, roots } });
      } catch {
        status = "error";
        schedule();
        return;
      }
      let first = true;
      worker.on("message", ({ changed, errors, cutoff, incremental, activity: turns, titles: nextTitles }) => {
        activity = turns;
        if (nextTitles instanceof Map) {
          titles = nextTitles;
          titlesVersion += 1;
        }
        if (first || changed.length) {
          snapshots.clear();
          board.clear();
        }
        if (first) days.clear();
        first = false;
        for (const { day, rows, fold, sessions } of changed) {
          if (rows.length) days.set(day, { rows, fold, sessions });
          else days.delete(day);
        }
        for (const [day, entry] of days) if (day < cutoff) trimRequestDetail(entry.fold);
        if (errors && status !== "partial") logger?.warn?.("部分客户端的会话用量暂时无法读取，将自动重试。");
        if (errors || !incremental) status = errors ? "partial" : "ready";
        if (!incremental) schedule();
      });
      worker.on("error", () => {
        activity = [];
        status = "error";
        logger?.warn?.("会话用量同步中断，将自动重试。");
      });
      worker.on("exit", () => {
        worker = null;
        clearTimeout(timer);
        schedule();
      });
      worker.unref();
    }
    worker.postMessage("scan");
  }
  return {
    start(log) {
      if (worker || timer) return;
      logger = log;
      scan();
    },
    get status() { return status; },
    folds(from, to) {
      return [...days].filter(([day]) => day >= from && day <= to).map(([, entry]) => entry.fold);
    },
    rows(from, to) {
      return [...days].filter(([day]) => day >= from && day <= to).map(([, entry]) => entry.rows);
    },
    // Share the reconciled rows with Stats. Cache by run boundary, not by
    // process count or takeover preference (both can change during a run).
    boardMetrics(agentId, sinceMs, allowActivity = true) {
      if (!agentId || !Number.isFinite(sinceMs) || sinceMs <= 0) return null;
      // Expire abandoned turns even if the file never changes again.
      const now = Date.now();
      const turns = activity.filter(t => allowActivity && t.agentId === agentId && t.start >= sinceMs
        && t.last <= now + 60_000 && t.last >= now - ACTIVITY_TTL);
      const prefix = agentId + ":";
      const turnKey = JSON.stringify(turns.map(t => [t.start, t.session, t.timed]));
      const cached = board.get(agentId);
      if (cached?.sinceMs !== sinceMs || cached.turnKey !== turnKey || cached.titlesVersion !== titlesVersion) {
        const from = dayKey(sinceMs);
        const groups = new Map();
        const samples = [];
        for (const day of [...days.keys()].filter(d => d >= from).sort()) {
          const { rows, sessions } = days.get(day);
          for (const [key, refs] of sessions) {
            if (!key.startsWith(prefix)) continue;
            for (const ref of refs) {
              const row = rows[ref.index];
              if (row.ts < sinceMs) continue;
              const sample = { ...row, ...ref };
              samples.push(sample);
              if (key === prefix) continue;
              if (!groups.has(key)) groups.set(key, []);
              groups.get(key).push(sample);
            }
          }
        }
        samples.sort((a, b) => a.ts - b.ts);
        const last = samples.at(-1);
        // 会话锚（中继镜像）与直连行分开记账：看板卡片的总数只加真正的直连行。
        const anchors = samples.filter(s => s.relayAnchor === true);
        const anchorTokens = anchors.reduce((t, s) => {
          t.prompt += s.prompt;
          t.completion += s.completion;
          t.cached = t.cached == null || s.cached == null ? null : t.cached + s.cached;
          return t;
        }, { prompt: 0, completion: 0, cached: 0 });
        const value = last && {
          ...boardRow(samples, sinceMs, turns), lastAt: last.ts, model: last.model,
          recordCount: samples.length,
          ...(anchors.length ? { relayAnchored: anchors.length, anchorTokens } : {}),
        };
        const instances = [];
        for (const [key, rows] of groups) {
          const active = turns.filter(t => prefix + t.session === key);
          const relayView = agentId === "mcode" && rows.every(row => row.relayAnchor === true);
          // 中继镜像的会话行跟中继运行窗同寿命，不按直连空闲档收行。
          if (!relayView && !active.length && rows.at(-1).ts < now - ACTIVITY_TTL) continue;
          const sessionDigest = key.slice(prefix.length);
          instances.push({ ...boardRow(rows, sinceMs, active),
            id: relayView ? "mcode-sess-" + sessionDigest : "direct-" + digest(key, sinceMs),
            ...(relayView ? { relayView: true, title: titles.get(sessionDigest) ?? null } : {}),
            firstSeen: rows[0].ts });
        }
        board.set(agentId, { sinceMs, turnKey, titlesVersion, value, instances });
      }
      const { value, instances } = board.get(agentId);
      if (!value && !turns.length) return null;
      return {
        ...(value ? liveRow(value, now) : { working: true }),
        instances: instances.filter(row => row.working || row.relayView || row.lastSeen >= now - ACTIVITY_TTL)
          .map(row => liveRow(row, now)),
      };
    },
    terminalMetrics(agentId, conversationId, sinceMs) {
      if (!agentId || !conversationId || !Number.isFinite(sinceMs)) return null;
      const key = agentId + ":" + digest(conversationId);
      const cached = snapshots.get(key);
      if (cached?.sinceMs === sinceMs) return cached.value;
      const from = dayKey(sinceMs);
      const samples = [];
      for (const day of [...days.keys()].filter(d => d >= from).sort()) {
        const { rows, sessions } = days.get(day);
        for (const ref of sessions.get(key) ?? []) {
          const row = rows[ref.index];
          if (row.ts >= sinceMs) samples.push({ ...row, ...ref });
        }
      }
      const value = usageSnapshot(samples, sinceMs);
      snapshots.set(key, { sinceMs, value });
      return value;
    },
    close() {
      closed = true;
      clearTimeout(timer);
      return worker?.terminate();
    },
  };
}
