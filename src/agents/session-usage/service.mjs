import { Worker } from "node:worker_threads";
import { trimRequestDetail } from "../../shared/usage-rollup.mjs";
import { dayKey } from "../../shared/usage-journal.mjs";
import { DEFAULT_SPARK_WINDOW_POINTS } from "../../relay/relay-settings.mjs";
import { getTtftColor, sampleCacheHitRate, sampleTps, windowTps } from "../agent-metrics.mjs";
import { ACTIVITY_TTL, digest } from "./events.mjs";

function cacheRate(sample) {
  return sample.cached == null ? null : sampleCacheHitRate(sample);
}

// Walk backwards by end time. Intervals after the active relay start are
// already on its live clock, including overlaps with completed requests.
function workDuration(timed, sinceMs, boundary) {
  let workMs = null;
  for (let i = timed.length - 1; i >= 0; i--) {
    const s = timed[i];
    if (s.durationMs == null) continue;
    const end = s.endAt ?? s.ts;
    const start = Math.max(sinceMs, end - s.durationMs);
    workMs = (workMs ?? 0) + Math.max(0, Math.min(end, boundary) - start);
    boundary = Math.min(boundary, start);
  }
  return workMs;
}

function byEnd(a, b) {
  return (a.endAt ?? a.ts) - (b.endAt ?? b.ts);
}

function usageSnapshot(samples, sinceMs, board = false, liveStart = Infinity) {
  const last = samples.at(-1);
  if (!last) return null;
  const turn = !board && (last.agentId === "codex" || last.agentId === "claude");
  const tokens = { prompt: 0, completion: 0, cached: 0 };
  // Turn end events can be later than the response carrying their usage.
  const timed = board ? samples.slice().sort(byEnd) : samples;
  const workMs = turn ? last.durationMs : workDuration(timed, sinceMs, liveStart);
  for (const s of samples) {
    tokens.prompt += s.prompt;
    tokens.completion += s.completion;
    if (s.cached == null) tokens.cached = null;
    else if (tokens.cached != null) tokens.cached += s.cached;
  }
  const recent = samples.slice(-DEFAULT_SPARK_WINDOW_POINTS);
  // Timing fields can be sparse. Only measured samples enter each window.
  const latency = (board ? timed : recent).filter(s => s.ttftMs > 0).slice(-DEFAULT_SPARK_WINDOW_POINTS);
  const speed = board ? samples.filter(s => sampleTps(s) != null) : samples;
  return {
    lastAt: last.ts, model: last.model === "未知模型" ? null : last.model,
    ttftMs: board ? latency.at(-1)?.ttftMs ?? null : last.ttftMs,
    tps: windowTps(speed), cacheHitRate: cacheRate(last),
    workMs, turn, tokens,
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
      worker.on("message", ({ changed, errors, cutoff, incremental, activity: turns }) => {
        activity = turns;
        if (first || changed.length) {
          snapshots.clear();
          board.clear();
        }
        if (first) days.clear();
        first = false;
        for (const { day, rows, directRows, fold, sessions, relayWork } of changed) {
          if (rows.length || relayWork?.length) days.set(day, { rows, directRows, fold, sessions, relayWork });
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
      return [...days].filter(([day]) => day >= from && day <= to).map(([, entry]) => entry.directRows);
    },
    // Share the reconciled rows with Stats. Cache by run boundary, not by
    // process count or takeover preference (both can change during a run).
    boardMetrics(agentId, sinceMs, allowActivity = true, activeSince) {
      if (!agentId || !Number.isFinite(sinceMs) || sinceMs <= 0) return null;
      // Expire abandoned turns even if the file never changes again.
      const now = Date.now();
      const mcode = agentId === "mcode";
      // MCode 可确认哪条对话正在工作，无法据此认领 HTTP 请求或计入中继工作时长。
      const turns = activity.filter(t => (allowActivity || mcode) && t.agentId === agentId && t.start >= sinceMs
        && t.last <= now + 60_000 && t.last >= now - ACTIVITY_TTL)
        .map(t => mcode ? { ...t, timed: false } : t);
      const prefix = agentId + ":";
      const turnKey = JSON.stringify(turns.map(t => [t.start, t.session, t.timed]));
      const cached = board.get(agentId);
      const relayStart = mcode && Number.isFinite(activeSince) ? activeSince : Infinity;
      if (cached?.sinceMs !== sinceMs || cached.turnKey !== turnKey || cached.relayStart !== relayStart) {
        const from = dayKey(sinceMs);
        const groups = new Map();
        const samples = [];
        let relayAnchored = 0;
        for (const day of [...days.keys()].filter(d => d >= from).sort()) {
          const { rows, sessions } = days.get(day);
          for (const [key, refs] of sessions) {
            if (!key.startsWith(prefix)) continue;
            for (const ref of refs) {
              const row = rows[ref.index];
              // 运行窗口按请求起点划分；中继样本的 ts 留作完成时间和空闲计时。
              if ((row.startAt ?? row.ts) < sinceMs) continue;
              const sample = { ...row, ...ref };
              if (sample.relayAnchor) {
                if (key === prefix) continue;
                relayAnchored++;
              } else samples.push(sample);
              if (key === prefix) continue;
              if (!groups.has(key)) groups.set(key, []);
              groups.get(key).push(sample);
            }
          }
        }
        samples.sort((a, b) => a.ts - b.ts);
        const last = samples.at(-1);
        // 端点已有中继账，卡片只补直连样本。中继请求只参与会话分组。
        const value = last || relayAnchored ? {
          ...(last ? { ...boardRow(samples, sinceMs, mcode ? [] : turns), lastAt: last.ts, model: last.model } : {}),
          recordCount: samples.length,
          ...(relayAnchored ? { relayAnchored } : {}),
        } : null;
        if (mcode && value?.activeDurationMs != null) {
          // 补入中继未覆盖的直连工时。未分配给对话的请求也占用中继时间。
          const relay = [];
          for (const [day, entry] of days) {
            if (day < from) continue;
            for (const [start, ts] of entry.relayWork) {
              if (start >= sinceMs) relay.push({ ts, durationMs: ts - start });
            }
          }
          const allMs = workDuration(relay.concat(samples).sort(byEnd), sinceMs, relayStart);
          value.extraWorkMs = allMs - (workDuration(relay.sort(byEnd), sinceMs, relayStart) ?? 0);
        }
        const instances = [];
        for (const [key, rows] of groups) {
          const active = turns.filter(t => prefix + t.session === key);
          // 中继以结束时间计，多个重叠请求的完成顺序可能与本地记录顺序不同。
          if (mcode) rows.sort((a, b) => a.ts - b.ts);
          if (!active.length && rows.at(-1).ts < now - ACTIVITY_TTL) continue;
          const sessionDigest = key.slice(prefix.length);
          instances.push({ ...boardRow(rows, sinceMs, active),
            id: mcode ? "mcode-sess-" + sessionDigest : "direct-" + digest(key, sinceMs),
            firstSeen: rows[0].ts });
        }
        board.set(agentId, { sinceMs, turnKey, relayStart, value, instances });
      }
      const { value, instances } = board.get(agentId);
      if (!value && (mcode || !turns.length)) return null;
      return {
        ...(value ? liveRow(value, now) : { working: true }),
        instances: instances.filter(row => row.working || row.lastSeen >= now - ACTIVITY_TTL)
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
          if (!row.relayAnchor && row.ts >= sinceMs) samples.push({ ...row, ...ref });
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
