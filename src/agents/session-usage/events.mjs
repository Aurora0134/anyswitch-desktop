// Keep client text, paths and raw session identifiers out of the usage index.
// All adapters emit inclusive input tokens, with cache hits as a subset.
import { createHash } from "node:crypto";
import { parseTimestampMs } from "../session-scan.mjs";

export const ACTIVITY_TTL = 5 * 60_000;

export function digest(...values) {
  return createHash("sha256").update(JSON.stringify(values)).digest("hex").slice(0, 32);
}

function count(n) {
  return Number.isSafeInteger(n) && n > 0 ? n : 0;
}

function label(value) {
  return typeof value === "string" && /^[^\s\\?#\x00-\x1f]{1,200}$/u.test(value)
    && !value.includes("://") ? value : null;
}

function managedProvider(value) {
  return managed(value) || (typeof value === "string" && /^_[\w.-]+$/.test(value));
}

function managed(value) {
  return typeof value === "string" && /^(?:custom_provider:|qoder-custom-)?anyswitch(?:$|[-/])/i.test(value);
}

// Some APIs report fresh input, others include cache reads and writes. Prefer
// a consistent provider total over an assumption based on the selected route.
function tokens(input, output, read, write, fresh = true, total) {
  const cached = count(read);
  const completion = count(output);
  const base = count(input);
  const inclusive = base + cached + count(write);
  const prompt = total === base + completion && base >= cached ? base
    : total === inclusive + completion || fresh ? inclusive : base;
  return { prompt, completion, cached: read == null ? null : Math.min(prompt, cached) };
}

function codexTokens(u) {
  return tokens(u.input_tokens, u.output_tokens, u.cached_input_tokens, u.cache_write_input_tokens, false, u.total_tokens);
}

function millis(value) {
  return Number.isFinite(value) && value >= 0 ? value : null;
}

function elapsed(start, end) {
  return start && end ? millis(end - start) : null;
}

// Only combine measurements from the same response. Never use gaps
// between adjacent messages (they can include tools or user input).
function responseTiming(record, duration, firstToken) {
  const t = record?.timing ?? record;
  const ttftMs = millis(t?.ttftMs ?? t?.timeToFirstTokenMs ?? t?.time_to_first_token_ms ?? t?.ttft_ms ?? firstToken);
  let durationMs = millis(t?.durationMs ?? t?.duration_ms ?? duration);
  let genDurationMs = millis(t?.genDurationMs ?? t?.generationDurationMs ?? t?.generation_duration_ms);
  if (ttftMs != null && durationMs != null && ttftMs > durationMs) return { durationMs };
  if (durationMs != null && genDurationMs > durationMs) return { durationMs, ttftMs };
  if (durationMs == null && ttftMs != null && genDurationMs != null) durationMs = ttftMs + genDurationMs;
  if (genDurationMs == null && ttftMs != null && durationMs != null) genDurationMs = durationMs - ttftMs;
  return { ttftMs, durationMs, genDurationMs };
}

function streamEdge(chunk, end) {
  const at = parseTimestampMs(chunk?.time);
  if (at) return at;
  const start = parseTimestampMs(chunk?.time0);
  if (!start || !Array.isArray(chunk.dt) || !chunk.dt.length) return null;
  let t = start;
  for (const delta of chunk.dt) {
    if (millis(delta) == null) return null;
    t += delta;
    if (!end) break;
  }
  return t;
}

// A completed turn can span many tool calls. Attach its measurements to
// the last usage record, never turn the whole interval into generation TPS.
function finishTurn(state, annotate, id, duration, firstToken, endAt) {
  const turn = state.turn;
  if (turn?.id && turn.id !== id) return;
  state.turn = null;
  if (!turn?.rid) return;
  const ttftMs = millis(firstToken);
  const durationMs = millis(duration);
  if (ttftMs != null || durationMs != null) annotate?.(turn.rid, { ttftMs, durationMs, endAt, turn: true });
}

// Activity is a local turn, never an inference about HTTP requests in flight.
// Each file owns its own marker; parallel conversations end independently.
function trackTurn(state, time, start, end, id) {
  const key = id && digest(id);
  if (end) {
    if (!key || !state.activity?.key || state.activity.key === key) delete state.activity;
    return;
  }
  const at = parseTimestampMs(time);
  if (!at) return;
  if (start) state.activity = { start: at, last: at, key };
  else if (state.activity && (!key || !state.activity.key || state.activity.key === key)) {
    state.activity.last = Math.max(state.activity.last, at);
  }
}

function codex(record, state, put, annotate) {
  const { type, payload: p, timestamp } = record;
  if (!p) return;
  const ts = parseTimestampMs(timestamp);
  if (type === "session_meta") {
    if (!state.root) {
      state.root = true;
      state.thread = p.id ? digest(p.id) : state.thread;
      state.managed = managed(p.model_provider);
      // Older forks physically copy their parent's earlier events.
      if (p.forked_from_id || p.source?.subagent?.thread_spawn) state.forkTime = parseTimestampMs(p.timestamp) ?? ts;
    }
    return;
  }
  if (type === "turn_context") state.model = label(p.model) ?? state.model;
  if (type === "event_msg") {
    trackTurn(state, timestamp, p.type === "task_started",
      p.type === "task_complete" || p.type === "turn_aborted", p.turn_id);
    if (p.type === "task_started") state.turn = { id: p.turn_id && digest(p.turn_id), start: ts };
    if (p.type === "turn_aborted" && (!p.turn_id || state.turn?.id === digest(p.turn_id))) {
      finishTurn(state, annotate, state.turn?.id, p.duration_ms ?? elapsed(state.turn?.start, ts), p.time_to_first_token_ms, ts);
    }
  }
  if (type === "event_msg" && p.type === "task_complete") {
    const duration = millis(p.duration_ms) ?? elapsed(state.turn?.start, ts)
      ?? elapsed(parseTimestampMs(p.started_at), parseTimestampMs(p.completed_at));
    finishTurn(state, annotate, p.turn_id && digest(p.turn_id), duration, p.time_to_first_token_ms, ts);
    return;
  }
  if (type === "event_msg" && p.type === "thread_settings_applied") {
    const settings = p.thread_settings;
    if (settings?.model_provider_id) state.managed = managed(settings.model_provider_id);
    state.model = label(settings?.model) ?? state.model;
  }
  if (type === "token_usage_record" && p.usage) {
    // An older cursor may predate activity markers. A response proves
    // progress on its turn even if its start was already consumed.
    trackTurn(state, timestamp, !state.activity && !!p.turn_id, false, p.turn_id);
    if (state.activity && p.thread_id) state.activity.session = digest(p.thread_id);
    const usage = codexTokens(p.usage);
    state.pending = digest(usage.prompt, usage.completion);
    if (state.forkTime && ts < state.forkTime) return;
    const model = label(p.model) ?? state.model;
    if (state.managed || managed(model)) return;
    const rid = put(p.response_id || [state.thread, ts, usage], ts, model, usage, p.thread_id, responseTiming(p));
    state.turn = { rid, id: p.turn_id ? digest(p.turn_id) : state.turn?.id, start: state.turn?.start };
    return;
  }
  if (type !== "event_msg" || p.type !== "token_count" || !p.info) return;
  const { last_token_usage: last, total_token_usage: total } = p.info;
  const prev = state.total;
  if (total) state.total = codexTokens(total);
  // The same cumulative snapshot can be re-emitted with new rate limits or
  // an added last_token_usage. Only actual counter changes advance usage.
  const signature = total ? digest(state.total) : digest(ts, last);
  const paired = state.pending;
  state.pending = null;
  if (signature === state.signature) return;
  state.signature = signature;
  let usage = last && codexTokens(last);
  if (!usage && total) {
    const current = state.total;
    if (paired || (!prev && state.forkTime)) return;
    usage = tokens(current.prompt - (prev?.prompt ?? 0), current.completion - (prev?.completion ?? 0),
      current.cached == null ? null : current.cached - (prev?.cached ?? 0), 0, false);
  }
  if (!usage || paired === digest(usage.prompt, usage.completion) || (state.forkTime && ts < state.forkTime) || state.managed) return;
  const rid = put([state.thread, ts, signature], ts, p.info.model ?? state.model, usage);
  state.turn = { rid, id: state.turn?.id, start: state.turn?.start };
}

function kimi(record, state, put) {
  const { type, event, message, time } = record;
  trackTurn(state, time, type === "agent.turn.started" || type === "turn.prompt",
    ["agent.turn.ended", "turn.ended", "turn.cancel", "prompt.aborted", "prompt.completed"].includes(type));
  if (type === "usage.record") {
    state.pending = { key: digest(record.usage), model: label(record.model) };
    return;
  }
  if (event?.type === "step.begin" || type === "agent.turn.started") state.pending = null;
  const step = type === "context.append_loop_event" && event?.type === "step.end";
  const projected = ["agent.message.appended", "human.agent.message.appended"].includes(type)
    && message?.message?.role === "assistant";
  if (!step && !projected) return;
  const meta = step ? event : message.meta;
  const u = meta?.usage;
  const pending = state.pending;
  if (step) state.pending = null;
  if (!u) return;
  const model = meta.model?.model ?? meta.model ?? (pending?.key === digest(u) ? pending.model : null);
  const id = meta.messageId || meta.uuid;
  // A later message projection can lose its step's provider marker. Keep
  // only the pending ID digests across scans, not the messages or providers.
  if (managedProvider(meta.model?.provider) || /^_[\w.-]+\//.test(model)) {
    if (step && id) (state.managedSteps ??= {})[digest(id)] = true;
    return;
  }
  const key = projected && id && state.managedSteps ? digest(id) : null;
  const managedProjection = key && state.managedSteps[key];
  if (managedProjection) delete state.managedSteps[key];
  // Kimi's stream duration excludes the wait for the first token.
  const ttftMs = millis(meta.llmFirstTokenLatencyMs) ?? millis(meta.llmServerFirstTokenMs);
  const genDurationMs = millis(meta.llmStreamDurationMs) ?? millis(meta.llmServerDecodeMs);
  const durationMs = ttftMs != null && genDurationMs != null ? ttftMs + genDurationMs : null;
  put(id, time, model, tokens(u.inputOther, u.output, u.inputCacheRead, u.inputCacheCreation),
    null, { ttftMs, genDurationMs, durationMs }, managedProjection);
}

// State survives complete-line boundaries, including the gap between a usage
// record and its token_count, or between a Kimi model announcement and step.end.
export function parseUsage(agent, r, state, emit, annotate) {
  if (!r || typeof r !== "object") return;
  function put(id, time, model, usage, thread, timing, managedProjection, relayAnchor) {
    const ts = parseTimestampMs(time);
    if (!ts || (managed(model) && !relayAnchor) || !(usage.prompt + usage.completion > 0)) return;
    const session = thread ? digest(thread) : state.thread;
    const rid = digest(agent, id || [session, ts, model, usage]);
    const row = { rid, agentId: agent, ts, model: label(model), ...usage, session, group: agent === "grok" };
    if (managedProjection) row.managedProjection = true;
    if (relayAnchor) row.relayAnchor = true;
    if (timing && Object.values(timing).some(v => v != null)) row.timing = timing;
    emit(row);
    return rid;
  }
  switch (agent) {
    case "codex": return codex(r, state, put, annotate);
    case "kimi": return kimi(r, state, put);
    case "claude":
    case "qoder": {
      if (r.type === "api-request" && r.id) {
        state.request = { key: digest(r.id), start: parseTimestampMs(r.timestamp) };
        return;
      }
      if (r.type === "system" && r.subtype === "turn_duration") {
        finishTurn(state, annotate, r.sessionId && digest(r.sessionId), r.durationMs, r.timeToFirstTokenMs, parseTimestampMs(r.timestamp));
        return;
      }
      if (r.type === "user") {
        state.turn = null;
        state.request = null;
      }
      const m = r.message;
      const u = m?.usage;
      if (r.type !== "assistant" || r.isApiErrorMessage || !u || m.model === "<synthetic>") return;
      const end = parseTimestampMs(r.timestamp);
      const start = r.requestRef && state.request?.key === digest(r.requestRef) ? state.request.start : null;
      const timing = responseTiming(m.timing ?? r.timing ?? m);
      timing.durationMs ??= elapsed(start, end);
      if (timing.durationMs != null) timing.endAt = end;
      const rid = put(m.id || r.requestId || r.uuid, r.timestamp, m.model,
        tokens(u.input_tokens, u.output_tokens, u.cache_read_input_tokens, u.cache_creation_input_tokens), r.sessionId, timing);
      state.turn = { rid, id: r.sessionId && digest(r.sessionId) };
      break;
    }
    case "pi": {
      if (r.type === "session" && r.id) state.thread = digest(r.id);
      const m = r.type === "message" && ["assistant", "toolResult"].includes(r.message?.role)
        ? r.message : ["compaction", "branch_summary", "model_usage"].includes(r.type) ? r : null;
      const u = m?.usage;
      if (!u || managedProvider(m.provider) || m.stopReason === "aborted") return;
      put(m.responseId || r.id, r.timestamp ?? m.timestamp, m.responseModel ?? m.model,
        tokens(u.input, u.output, u.cacheRead, u.cacheWrite, true, u.totalTokens), null, responseTiming(m));
      break;
    }
    case "workbuddy": {
      const data = r.providerData;
      const u = data?.rawUsage;
      if (!u || !["message", "function_call"].includes(r.type) || r.role === "user") return;
      const cacheFields = [u.prompt_tokens_details?.cached_tokens, u.prompt_cache_hit_tokens, u.cache_read_input_tokens, u.cached_tokens];
      const cached = cacheFields.find(n => n > 0) ?? cacheFields.find(n => n === 0);
      put(r.id || data.messageId, r.timestamp, data.model || data.requestModelId,
        tokens(u.prompt_tokens ?? u.input_tokens, u.completion_tokens ?? u.output_tokens,
          cached, u.cache_creation_input_tokens, u.prompt_tokens == null, u.total_tokens), r.sessionId, responseTiming(data));
      break;
    }
    case "dsh": {
      trackTurn(state, r.time, r.type === "turn/start", r.type === "turn/end");
      const d = r.data;
      if (r.type === "step/start" && Number.isInteger(d?.turn) && Number.isInteger(d.step)) {
        state.step = { turn: d.turn, step: d.step, start: parseTimestampMs(r.time) };
      }
      if (r.type === "assistant/attempt" || r.type === "llm/retry") state.step = null;
      const u = d?.usage;
      if (!["assistant/message", "compaction/summary"].includes(r.type) || !u) return;
      const source = d.message?.source ?? d;
      if (managedProvider(source.provider)) return;
      let timing;
      if (r.type === "assistant/message") {
        const start = state.step && state.step.turn === d.turn && state.step.step === d.step ? state.step.start : null;
        const stream = Array.isArray(d.stream) ? d.stream : [];
        const first = streamEdge(stream[0], false);
        const last = streamEdge(stream.at(-1), true);
        const end = last ?? parseTimestampMs(r.time);
        timing = { ttftMs: elapsed(start, first), genDurationMs: elapsed(first, last), durationMs: elapsed(start, end) };
        if (timing.durationMs != null) timing.endAt = end;
        state.step = null;
      }
      put(d.message?.id || d.compactionId, r.time, source.model,
        tokens(u.inputTokens, u.outputTokens, u.cacheReadTokens, u.cacheWriteTokens, true, u.totalTokens), null, timing);
      break;
    }
    case "grok": {
      const update = r.params?.update;
      if (!update) return;
      const at = parseTimestampMs(r.timestamp ?? update.ts ?? update.timestamp);
      const id = update.prompt_id && digest(update.prompt_id);
      if (update.sessionUpdate === "turn_started") {
        state.turn = { id, start: at };
        return;
      }
      const turn = !id || !state.turn?.id || id === state.turn.id ? state.turn : null;
      if (turn && ["agent_message_chunk", "agent_thought_chunk"].includes(update.sessionUpdate)) {
        turn.first ??= at;
      }
      if (!["turn_completed", "turn_cancelled"].includes(update.sessionUpdate)) return;
      if (turn) state.turn = null;
      const u = update.usage;
      if (update.sessionUpdate !== "turn_completed" || !u) return;
      let timing = {
        durationMs: millis(update.durationMs ?? u.durationMs) ?? elapsed(turn?.start, at),
        ttftMs: millis(update.timeToFirstTokenMs) ?? elapsed(turn?.start, turn?.first),
      };
      const models = Object.entries(u.modelUsage ?? {});
      if (!models.length) models.push([null, u]);
      for (const [model, item] of models) {
        if (!item) continue;
        const rid = put([state.thread, update.prompt_id || r.timestamp || at, model], at, model,
          tokens(item.inputTokens, item.outputTokens, item.cachedReadTokens, 0, false, item.totalTokens),
          null, timing);
        if (rid) timing = null;
      }
      break;
    }
    case "opencode": {
      const m = r.data;
      const u = m?.tokens;
      const key = digest(r.id);
      const direct = !managed(m.providerID) && !managed(m.model?.providerID);
      if (state.open) {
        delete state.open[key];
        const start = parseTimestampMs(m.time?.created);
        if (direct && (r.type ?? m.role) === "assistant" && start && !m.time?.completed
            && (!m.status || m.status === "running")) {
          state.open[key] = { start, last: parseTimestampMs(r.changed) ?? start,
            session: r.session_id ? digest(r.session_id) : null };
        }
      }
      if (!u || !direct) return;
      if (r.type === "compaction" ? !["completed", "failed"].includes(m.status)
        : (r.type ?? m.role) !== "assistant" || !m.time?.completed) return;
      put(r.id, m.time?.completed ?? m.time?.created ?? r.time_created, m.modelID ?? m.model?.id ?? m.model,
        tokens(u.input, count(u.output) + count(u.reasoning), u.cache?.read, u.cache?.write), r.session_id,
        responseTiming(m, elapsed(parseTimestampMs(m.time?.created), parseTimestampMs(m.time?.completed)),
          elapsed(parseTimestampMs(m.time?.created), parseTimestampMs(m.time?.firstToken))));
      break;
    }
    case "zcode": {
      if (["cancelled", "canceled"].includes(r.status) || r.cancelled_by_user || managedProvider(r.provider_id)) return;
      const started = parseTimestampMs(r.started_at);
      if (r.status === "running") {
        if (started && state.open) {
          state.open[digest(r.id)] = { start: started, last: started,
            session: r.session_id ? digest(r.session_id) : null };
        }
        return;
      }
      const durationMs = millis(r.duration_ms) ?? elapsed(started, parseTimestampMs(r.completed_at));
      const ttftMs = millis(r.time_to_first_token_ms) ?? elapsed(started, parseTimestampMs(r.first_token_at));
      const genDurationMs = durationMs != null && ttftMs != null ? millis(durationMs - ttftMs) : null;
      put(r.id, r.completed_at || (started && started + count(r.duration_ms)), r.model_id,
        tokens(r.input_tokens, r.output_tokens, r.cache_read_input_tokens, r.cache_creation_input_tokens, false), r.session_id,
        { ttftMs, genDurationMs, durationMs });
      break;
    }
    case "mcode": {
      // 经本机中继的用量行（模型带 anyswitch 前缀）不直接计数：它和中继日志是
      // 同一笔流量。这类行保留为会话锚（relayAnchor），由索引与中继观测一对一
      // 配对——命中才留行，用来把中继流量归到所属对话，账仍只记在中继行上。
      const durationMs = elapsed(millis(r.accepted_at_ms), millis(r.completed_at_ms));
      put(r.id, r.ts, label(r.model)?.replace(/^[^/]+\//, ""),
        tokens(r.input_tokens, count(r.output_tokens) + count(r.reasoning_tokens), r.cache_read_tokens, r.cache_write_tokens), r.session_id,
        durationMs == null ? null : { durationMs, endAt: r.completed_at_ms, turn: true }, undefined, managed(r.model));
      break;
    }
  }
}
