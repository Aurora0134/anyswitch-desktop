// Keep client text, paths and raw session identifiers out of the usage index.
// All adapters emit inclusive input tokens, with cache hits as a subset.
import { createHash } from "node:crypto";
import { parseTimestampMs } from "../session-scan.mjs";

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

function codex(record, state, put) {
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
  if (type === "event_msg" && p.type === "thread_settings_applied") {
    const settings = p.thread_settings;
    if (settings?.model_provider_id) state.managed = managed(settings.model_provider_id);
    state.model = label(settings?.model) ?? state.model;
  }
  if (type === "token_usage_record" && p.usage) {
    const usage = codexTokens(p.usage);
    state.pending = digest(usage.prompt, usage.completion);
    if (state.forkTime && ts < state.forkTime) return;
    const model = label(p.model) ?? state.model;
    if (state.managed || managed(model)) return;
    put(p.response_id || [state.thread, ts, usage], ts, model, usage, p.thread_id);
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
  put([state.thread, ts, signature], ts, p.info.model ?? state.model, usage);
}

function kimi(record, state, put) {
  const { type, event, message, time } = record;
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
  if (managedProvider(meta.model?.provider) || /^_[\w.-]+\//.test(model)) return;
  put(meta.messageId || meta.uuid, time, model, tokens(u.inputOther, u.output, u.inputCacheRead, u.inputCacheCreation));
}

// State survives complete-line boundaries, including the gap between a usage
// record and its token_count, or between a Kimi model announcement and step.end.
export function parseUsage(agent, r, state, emit) {
  if (!r || typeof r !== "object") return;
  function put(id, time, model, usage, thread, group = false) {
    const ts = parseTimestampMs(time);
    if (!ts || managed(model) || !(usage.prompt + usage.completion > 0)) return;
    const session = thread ? digest(thread) : state.thread;
    const rid = digest(agent, id || [session, ts, model, usage]);
    emit({ rid, agentId: agent, ts, model: label(model), ...usage, session, group });
  }
  switch (agent) {
    case "codex": return codex(r, state, put);
    case "kimi": return kimi(r, state, put);
    case "claude":
    case "qoder": {
      const m = r.message;
      const u = m?.usage;
      if (r.type !== "assistant" || r.isApiErrorMessage || !u || m.model === "<synthetic>") return;
      put(m.id || r.requestId || r.uuid, r.timestamp, m.model,
        tokens(u.input_tokens, u.output_tokens, u.cache_read_input_tokens, u.cache_creation_input_tokens), r.sessionId);
      break;
    }
    case "pi": {
      if (r.type === "session" && r.id) state.thread = digest(r.id);
      const m = r.type === "message" && ["assistant", "toolResult"].includes(r.message?.role)
        ? r.message : ["compaction", "branch_summary", "model_usage"].includes(r.type) ? r : null;
      const u = m?.usage;
      if (!u || managedProvider(m.provider) || m.stopReason === "aborted") return;
      put(m.responseId || r.id, r.timestamp ?? m.timestamp, m.responseModel ?? m.model,
        tokens(u.input, u.output, u.cacheRead, u.cacheWrite, true, u.totalTokens));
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
          cached, u.cache_creation_input_tokens, u.prompt_tokens == null, u.total_tokens), r.sessionId);
      break;
    }
    case "dsh": {
      const d = r.data;
      const u = d?.usage;
      if (!["assistant/message", "compaction/summary"].includes(r.type) || !u) return;
      const source = d.message?.source ?? d;
      if (managedProvider(source.provider)) return;
      put(d.message?.id || d.compactionId, r.time, source.model,
        tokens(u.inputTokens, u.outputTokens, u.cacheReadTokens, u.cacheWriteTokens, true, u.totalTokens));
      break;
    }
    case "grok": {
      const update = r.params?.update;
      const u = update?.usage;
      if (update?.sessionUpdate !== "turn_completed" || !u) return;
      const models = Object.entries(u.modelUsage ?? {});
      if (!models.length) models.push([null, u]);
      for (const [model, item] of models) {
        if (!item) continue;
        put([state.thread, update.prompt_id || r.timestamp, model], r.timestamp, model,
          tokens(item.inputTokens, item.outputTokens, item.cachedReadTokens, 0, false, item.totalTokens), null, true);
      }
      break;
    }
    case "opencode": {
      const m = r.data;
      const u = m?.tokens;
      if (!u || managed(m.providerID) || managed(m.model?.providerID)) return;
      if (r.type === "compaction" ? !["completed", "failed"].includes(m.status)
        : (r.type ?? m.role) !== "assistant" || !m.time?.completed) return;
      put(r.id, m.time?.completed ?? m.time?.created ?? r.time_created, m.modelID ?? m.model?.id ?? m.model,
        tokens(u.input, count(u.output) + count(u.reasoning), u.cache?.read, u.cache?.write), r.session_id);
      break;
    }
    case "zcode": {
      if (["running", "cancelled", "canceled"].includes(r.status) || r.cancelled_by_user || managedProvider(r.provider_id)) return;
      const started = parseTimestampMs(r.started_at);
      put(r.id, r.completed_at || (started && started + count(r.duration_ms)), r.model_id,
        tokens(r.input_tokens, r.output_tokens, r.cache_read_input_tokens, r.cache_creation_input_tokens, false), r.session_id);
      break;
    }
    case "mcode": {
      if (managed(r.model)) return;
      put(r.id, r.ts, label(r.model)?.replace(/^[^/]+\//, ""),
        tokens(r.input_tokens, count(r.output_tokens) + count(r.reasoning_tokens), r.cache_read_tokens, r.cache_write_tokens), r.session_id);
      break;
    }
  }
}
