import { exceedsStringBudget, isPlainObject, upstreamPromptCacheKey, ResponsesRequestError } from "./responses-common.mjs";
import { DownstreamClosed, readStream, writeStream } from "./stream-flow.mjs";
import { sseEvent } from "./stream.mjs";
import { setResponsesCacheDetails, tokenUsage } from "../shared/token-usage.mjs";

// The marker survives pool/mapping model replacement but cannot be set by JSON.
export const NATIVE_RESPONSES = Symbol("native audio Responses");

function audioPart(part, param) {
  const { format, data } = part.input_audio ?? {};
  const url = part.audio_url ?? (typeof data === "string" && ["wav", "mp3"].includes(format)
    ? `data:audio/${format};base64,${data}` : "");
  if (typeof url !== "string" || !/^data:audio\/[\w.+-]+;base64,[a-zA-Z0-9+/]+={0,2}$/i.test(url)) {
    throw new ResponsesRequestError("Expected inline base64 audio.", param);
  }
  const audio = { type: "input_audio", audio_url: url };
  if (part.prompt_cache_breakpoint) audio.prompt_cache_breakpoint = part.prompt_cache_breakpoint;
  return audio;
}

export function audioRequest(request) {
  const items = Array.isArray(request.input) ? request.input : [request.input];
  let found = false;
  const input = items.map((item, index) => {
    const tool = item?.type === "function_call_output" || item?.type === "custom_tool_call_output";
    const key = tool ? "output" : "content";
    const parts = item?.[key];
    if (!Array.isArray(parts) || !parts.some(p => p?.type === "input_audio")) return item;
    found = true;
    if (!tool && item.role !== "user") throw new ResponsesRequestError("Expected user or tool audio.", `input[${index}]`);
    return { ...item, [key]: parts.map((part, i) => part?.type === "input_audio"
      ? audioPart(part, `input[${index}].${key}[${i}]`) : part) };
  });
  if (!found) return null;

  // Never forward the raw local session key, attribution metadata or a relay
  // response ID. Cache affinity keeps only its stable opaque digest.
  const body = { [NATIVE_RESPONSES]: true, stream: true, store: false, input };
  const promptCacheKey = upstreamPromptCacheKey(request.prompt_cache_key);
  if (promptCacheKey !== null) body.prompt_cache_key = promptCacheKey;
  for (const key of ["model", "instructions", "tools", "tool_choice", "parallel_tool_calls",
    "reasoning", "include", "text", "max_output_tokens", "temperature", "top_p", "service_tier",
    "prompt_cache_options", "prompt_cache_retention"]) {
    if (request[key] !== undefined) body[key] = request[key];
  }
  return body;
}

// Split only input[] and its content[] / output[] blocks. Preserve key order
// and leave escaping and all other fields to JSON.stringify.
function* audioJson(record, root = true) {
  if (!isPlainObject(record)) {
    yield JSON.stringify(record) ?? "null";
    return;
  }
  yield "{";
  let separator = "";
  for (const [key, value] of Object.entries(record)) {
    if (value === undefined) continue;
    yield separator + JSON.stringify(key) + ":";
    separator = ",";
    const split = root ? key === "input" : key === "content" || key === "output";
    if (!split || !Array.isArray(value)) {
      yield JSON.stringify(value);
      continue;
    }
    yield "[";
    for (const [i, item] of value.entries()) {
      if (i) yield ",";
      if (root) yield* audioJson(item, false);
      else yield JSON.stringify(item) ?? "null";
    }
    yield "]";
  }
  yield "}";
}

// Coalesce small fields so a long history doesn't create a Blob part per token.
function* audioChunks(body) {
  let chunk = "";
  for (const token of audioJson(body)) {
    if (chunk && chunk.length + token.length > 64 * 1024) {
      yield chunk;
      chunk = "";
    }
    chunk += token;
  }
  if (chunk) yield chunk;
}

// A Blob gives fetch a known length and a replayable body for retries and
// redirects, without first building a single string for the whole request.
export function serializeAudioRequest(body) {
  if (!exceedsStringBudget(body.input, 4 * 1024 * 1024)) return JSON.stringify(body);
  return new Blob(audioChunks(body), { type: "application/json" });
}

// Native streams already carry tool namespaces, call IDs and audio-aware history.
// A broken stream can be retried only before any events reach the client.
export async function pipeNativeResponses(res, stream, ctx, { tracker, abortController, logger, headers, onOutput }) {
  const signal = abortController.signal;
  const reader = stream.getReader?.();
  const iterator = reader ? null : stream[Symbol.asyncIterator]();
  const decoder = new TextDecoder();
  let pending = "";
  let first = true;
  let id = ctx.responseId;
  try {
    for (;;) {
      const { value, done } = await readStream(reader, iterator, signal, 180_000);
      const receivedAt = onOutput && Date.now();
      pending += done ? decoder.decode() + "\n" : decoder.decode(value, { stream: true });
      if (pending.length > 16 * 1024 * 1024) throw new Error("Oversized event");
      const lines = pending.split("\n");
      pending = lines.pop();
      for (const line of lines) {
        if (!line.startsWith("data:")) continue;
        const data = line.slice(5).trim();
        if (!data || data === "[DONE]") continue;
        const event = JSON.parse(data);
        if (typeof event.type !== "string" || !/^response\.[a-z0-9_.]+$/.test(event.type) || event.type === "response.failed") throw new Error("Invalid response");
        const response = event.response;
        if (isPlainObject(response?.usage)) setResponsesCacheDetails(response.usage, tokenUsage(response.usage));
        id ??= response?.id;
        if (response && id) response.id = id;
        if (event.response_id && id) event.response_id = id;
        if (event.type === "response.completed") {
          if (!Array.isArray(response?.output)) throw new Error("Missing response output");
          ctx.onCompleted?.(response);
        }
        if (event.type.endsWith(".delta") && typeof event.delta === "string" && event.delta.length) {
          onOutput?.(receivedAt);
        }
        if (!res.headersSent) res.writeHead(200, headers);
        if (first && !["response.created", "response.in_progress"].includes(event.type)) {
          tracker?.recordFirstChunk?.();
          first = false;
        }
        await writeStream(res, sseEvent(event.type, event), { signal, logger });
        if (event.type === "response.completed" || event.type === "response.incomplete") {
          res.end();
          return { outcome: "ok", usage: response?.usage };
        }
      }
      if (done) break;
    }
  } catch (error) {
    if (signal.aborted || error instanceof DownstreamClosed) {
      res.destroy();
      return { outcome: "terminal", clientAborted: true };
    }
  } finally {
    const cancel = reader ? reader.cancel() : iterator.return?.();
    cancel?.catch?.(() => {});
  }
  if (!res.headersSent) return { outcome: "retryable", reason: "stream_error_before_content" };
  const message = "Native Responses audio stream interrupted";
  res.end(sseEvent("response.failed", { type: "response.failed", response: { id, status: "failed", error: { code: "server_error", message } } }));
  return { outcome: "terminal", memberFault: "stream_error", error: message };
}
