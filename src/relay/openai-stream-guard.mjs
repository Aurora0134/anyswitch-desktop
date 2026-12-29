// Guards an upstream OpenAI-compatible SSE stream against tool calls that
// never receive an id or a function name. Strict OpenAI clients (the Vercel
// AI SDK among them) validate accumulated tool calls at stream flush and
// abort the whole request on such streams, so a relay that pipes them
// through turns an upstream glitch into a client-side crash.
//
// Strategy: hold every byte until the stream proves itself usable — real
// text, reasoning, or a complete tool call (id + name) releases the hold
// the moment it arrives. Empty streams stay held so the caller can retry;
// a cut after release surfaces as a truncation verdict.
// If the stream ends while still holding and nothing usable was proven,
// nothing was forwarded and the caller can reject (a plain 5xx the client
// can retry). If the malformation only appears after content was already
// forwarded, the caller terminates with a structured error event instead
// of [DONE], so the client fails loudly but legibly.
//
// Non-JSON or scalar data lines (empty `data:` keep-alive pings included)
// prove nothing and stay held — releasing on them let truncated streams
// pass as normal completions.
//
// Post-content truncation detection: once content has been delivered the
// bytes cannot be recalled, so the guard instead checks that the stream
// terminated properly. A healthy OpenAI SSE stream always ends with a
// [DONE] line and/or a finish_reason on a choice; a stream that ends with
// neither was cut mid-word. And a tool call whose accumulated arguments
// fail to parse as JSON was silently truncated even though the stream
// shape looked clean. While holding, both surface as a "reject" verdict
// (retryable — nothing was sent); after content was delivered they surface
// as an "error" verdict with truncated=true so the channel can emit a
// legible error event and latch a fault instead of letting the client
// treat partial output as complete.
//
// In-stream error frames: a gateway whose own upstream dies mid-generation
// may abort a 200 SSE stream with a `data: {"error":{...}}` line instead of
// a completion (observed in production: a Chinese message with no numeric code). The
// frame is dropped on sight — forwarded verbatim it fails the client's turn
// before the keep-alive loop can react — and the verdict names
// upstream_error_event: reject while holding (clean retry), error with
// truncated=true after content (resume), so the existing keep-alive budget
// absorbs it exactly like any other mid-stream cut.
//
// Chunk-envelope repair: grok's ChatCompletionChunk struct requires id,
// created and model on EVERY data chunk and aborts the whole turn
// (is_retryable=false, session dead until /new) when any is absent. The
// upstream channels that omit them on continuation chunks are otherwise
// valid — every other client tolerates the gap — so this repair is opt-in
// per endpoint and disabled by default. It only fills genuine gaps, echoing
// the first real value seen so a well-formed stream stays byte-identical.
//
// Thinking-tag purification: some channels wrap a Responses-protocol backend
// and, when their reasoning→field conversion fails, drop the model's
// thinking into delta.content still wrapped in literal <thinking>…</thinking>
// tags (observed 2026-11 on a GPT channel, per-response probabilistic).
// Field-driven clients render that thinking as body text, and the tagged
// text replays into history, teaching the model to keep leaking. The guard
// moves a leading tag span into the reasoning channel before any tracking
// or forwarding runs — always on, covering the OpenAI passthrough and both
// translated faces, which consume the guard's output. A stream whose
// content never matches the tag stays byte-identical; see
// thinking-repair.mjs for the state machine and the boundary (leading
// blocks only; once real answer text started, nothing is reclassified).
//
// Pure state machine over decoded text. No IO.

import { randomUUID } from "node:crypto";
import { REASONING_FIELDS } from "./stream.mjs";
import { ThinkingTagRepair } from "./thinking-repair.mjs";

const ERROR_TYPE = "api_error";
// Numeric error code for an upstream response that arrived incomplete. 502 is
// the closest semantic fit: RFC-wise it means "the gateway received an invalid
// or incomplete response from the upstream", which is exactly a mid-stream
// truncation (or a turn that produced nothing usable). 500 is too broad, 504
// is a timeout, 503 is the gateway's own overload. The relay already records
// this fault class as 502 internally (tracker.recordEnd({status:502})), so the
// wire code and the panel metric now speak the same vocabulary. Downstream
// agents that retry on 502/503 can recognise it; those that only read the
// message still have a Chinese text.
const UPSTREAM_INCOMPLETE_CODE = 502;
export { UPSTREAM_INCOMPLETE_CODE };
const INCOMPLETE_TOOL_CALL_MESSAGE =
  "the upstream stream contained an incomplete tool call (missing id or function name); the response was aborted";
const MID_WORD_TRUNCATION_MESSAGE =
  "上游响应在输出中途中断（缺少 [DONE] / finish_reason 终止信号），内容可能不完整";
const TRUNCATED_TOOL_ARGS_MESSAGE =
  "上游工具调用的参数不是合法 JSON（疑似在参数中途被静默截断），内容可能不完整";
const MALFORMED_JSON_CHUNK_MESSAGE =
  "上游流包含无法解析的 JSON 数据行（疑似 SSE 块在对象中途被截断），内容可能不完整";
const THINK_ONLY_MESSAGE =
  "上游响应只有思考内容，没有正文也没有工具调用，内容可能不完整";

// One SSE frame may finish one call and start another, or carry deltas for
// several interleaved calls. Keep the original frames in order until every
// participating index has complete arguments. No part of a shared frame can
// be released early, or a cut could leave a partial call on the client.
//
// A withheld frame takes its blank separator with it. This state machine works
// line by line, so a data line and the blank line that ends its SSE event are
// two separate decisions; withholding only the data line leaks the blank out
// immediately and leaves the released block with N data lines and no
// separator between them. An event carrying two data lines is legal SSE but
// fatal in practice: clients join an event's data lines with "\n" (openai-node
// does exactly that) and then hand two JSON objects to JSON.parse, which kills
// the whole turn with "Unexpected non-whitespace character after JSON". So a
// withheld frame is stored with its separator attached, and the physical blank
// line is swallowed instead of forwarded.

// UTF-8 byte limits on pending data, not a cap on the lifetime of a stream.
// Tool frames also count against the retained budget (validation, replay and
// translation all keep their arguments). Bound collection sizes independently.
const RETAINED_FIELDS = ["content", ...REASONING_FIELDS];
const DEFAULT_LIMITS = {
  lineBytes: 4 * 1024 * 1024,
  holdBytes: 8 * 1024 * 1024,
  retainedBytes: 32 * 1024 * 1024,
  toolCalls: 4096,
};

export class StreamLimitError extends Error {
  constructor(kind, max) {
    super(`relay stream exceeded the ${kind} limit (${max})`);
  }
}

function checkLimit(kind, size, max) {
  if (size > max) throw new StreamLimitError(kind, max);
  return size;
}

function streamError(message, code = null) {
  const error = { type: ERROR_TYPE, message };
  if (code !== null && code !== undefined) error.code = code;
  return { error };
}

function toolCallError() {
  return streamError(INCOMPLETE_TOOL_CALL_MESSAGE, UPSTREAM_INCOMPLETE_CODE);
}

function streamErrorLine(message, code = null) {
  return `data: ${JSON.stringify(streamError(message, code))}\n\n`;
}

function toolCallErrorLine() {
  return streamErrorLine(INCOMPLETE_TOOL_CALL_MESSAGE, UPSTREAM_INCOMPLETE_CODE);
}

function parsesAsJson(text) {
  try {
    JSON.parse(text);
    return true;
  } catch {
    return false;
  }
}

// Re-attach the blank separator a withheld data line carries in the upstream
// stream. Released blocks are written back to back, so without this every
// frame after the first would arrive as a second `data:` line of the previous
// event (see the header note).
function withFrameSeparator(line) {
  if (line.endsWith("\n\n")) return line;
  if (line.endsWith("\r\n")) return line + "\r\n";
  return line.endsWith("\n") ? `${line}\n` : `${line}\n\n`;
}

function looksLikeJsonObjectOrArray(payload) {
  if (!payload) return false;
  const c = payload[0];
  return c === "{" || c === "[";
}

// A data line whose payload is an in-stream error frame — the shape gateways
// (`observed: a one-api-style gateway` does this) use to abort a 200 SSE stream mid-generation when their
// own upstream dies: `{"error":{"message":...}}`, no `choices`. Forwarded
// verbatim it kills the client's turn before the keep-alive loop can react
// (a 2026-11-17 production incident: the client's SDK failed on the frame and
// closed the connection, leaving the relay with nothing but a client abort),
// so the guard drops the frame on sight and the verdict classifies the turn
// as a fault the keep-alive budget can absorb. A chunk that also carries
// real `choices` is content, not an error frame.
function extractUpstreamError(parsed) {
  if (Array.isArray(parsed?.choices) && parsed.choices.length > 0) return null;
  const err = parsed?.error;
  if (err === null || err === undefined) return null;
  if (typeof err === "string") {
    return err.length > 0 ? { message: err, code: null } : null;
  }
  if (typeof err !== "object") return null;
  const message = typeof err.message === "string" && err.message.length > 0 ? err.message : null;
  if (message === null) return null;
  const code = typeof err.code === "number"
    ? err.code
    : (typeof err.code === "string" && err.code.length > 0 ? err.code : null);
  return { message, code };
}

// Payload of a `data:` line (line keeps its trailing newline), or null when
// the line is not a data line (comments, event lines, blank separators).
function dataPayload(line) {
  if (!line.startsWith("data:")) return null;
  let payload = line.slice(5, -1); // drop "data:" and the trailing newline
  if (payload.startsWith(" ")) payload = payload.slice(1);
  return payload.endsWith("\r") ? payload.slice(0, -1) : payload;
}

// A present-but-empty tool-call id/type/name is as unusable as a missing one:
// clients that merge deltas object-style (`{...acc, ...delta}` or `??`) keep
// the later "" and overwrite the real values the first delta carried.
function hasText(value) {
  return typeof value === "string" && value.length > 0;
}

// Some upstreams (observed: stepfun) repeat `id`/`type`/`function.name` on
// every tool-call continuation delta with the value "" instead of omitting
// the keys — the canonical shape every other upstream emits. Drop the emptied
// keys so strict clients keep the first delta's values; a call that never
// carries real values anywhere is left for the guard's incomplete-tool-call
// verdict to reject below. Mutates `parsed`; returns whether it changed it.
function stripEmptyToolCallKeys(parsed) {
  let touched = false;
  for (const choice of parsed.choices ?? []) {
    const calls = choice?.delta?.tool_calls;
    if (!Array.isArray(calls)) continue;
    for (const call of calls) {
      if (call === null || typeof call !== "object") continue;
      for (const key of ["id", "type"]) {
        if (call[key] === "") { delete call[key]; touched = true; }
      }
      const fn = call.function;
      if (fn !== null && typeof fn === "object" && fn.name === "") { delete fn.name; touched = true; }
    }
  }
  return touched;
}

// Fill the id/created/model envelope grok's strict struct requires (see the
// header note). `envelope` doubles as the memory of what to echo: the first
// real value of each field wins, so continuation chunks that omit a field get
// the value the opening chunk established, and a stream that never carried a
// field at all falls back to the synthesized id / timestamp / request model.
// Mutates `parsed`; returns whether it changed it.
function fillChunkEnvelope(parsed, envelope) {
  if (envelope === null) return false;
  let touched = false;
  if (hasText(parsed.id)) envelope.id = parsed.id;
  else { parsed.id = envelope.id; touched = true; }
  if (typeof parsed.created === "number") envelope.created = parsed.created;
  else { parsed.created = envelope.created; touched = true; }
  if (hasText(parsed.model)) envelope.model = parsed.model;
  else { parsed.model = envelope.model; touched = true; }
  return touched;
}

// Apply every per-line repair in a single pass, so a line is re-serialized at
// most once. Returns the original line untouched when no repair applies — the
// byte-identical passthrough every clean stream still relies on (only the
// always-on thinking purification and the grok envelope fill ever rewrite).
function rewriteDataLine(line, parsed, envelope, thinkingTouched = false) {
  const strippedEmptyKeys = stripEmptyToolCallKeys(parsed);
  const filledEnvelope = fillChunkEnvelope(parsed, envelope);
  if (!strippedEmptyKeys && !filledEnvelope && !thinkingTouched) return line;
  const nl = line.endsWith("\r\n") ? "\r\n" : "\n";
  const body = line.slice(0, line.length - nl.length);
  const sep = body.slice(5, 6) === " " ? " " : "";
  return `data:${sep}${JSON.stringify(parsed)}${nl}`;
}

// A resumed segment can replay one call alongside a new one. Remove only
// the replayed deltas, retaining content, usage and terminal metadata.
function omitReplayedCalls(frames, replayed) {
  return frames.replace(/^data: *([^\r\n]+)(\r?\n\r?\n)/gm, (frame, json, separator) => {
    const parsed = JSON.parse(json);
    const choice = parsed.choices?.[0];
    const delta = choice?.delta;
    if (!Array.isArray(delta?.tool_calls)) return frame;
    const kept = delta.tool_calls.filter(call => !replayed.has(call?.index));
    if (kept.length === delta.tool_calls.length) return frame;
    if (kept.length) delta.tool_calls = kept;
    else {
      delete delta.tool_calls;
      if (!Object.keys(delta).length && !choice.finish_reason && !parsed.usage && parsed.choices.length === 1) return "";
    }
    return "data: " + JSON.stringify(parsed) + separator;
  });
}

export class OpenAIStreamGuard {
  constructor({
    fillChunkEnvelope = null, envelopeSeed = null, priorCalls = [], captureShadow = true,
    retainOutput = false, responses = false, limits, retainedBytes = 0, onUsage = null, onOutput = null,
  } = {}) {
    this.captureShadow = captureShadow;
    this.responses = responses;
    this.retainOutput = retainOutput || captureShadow;
    this.limits = { ...DEFAULT_LIMITS, ...limits };
    this.onUsage = onUsage;
    this.onOutput = onOutput;
    this.retainedBytes = retainedBytes;
    this.partialBytes = 0;
    this.heldBytes = 0;
    // Chunk-envelope repair state (null = off). Only the OpenAI passthrough
    // channel enables it, and only for grok; see the header note. The request
    // model is the fallback for a stream that never names a model itself, and
    // must be a non-empty string — grok rejects a missing field, and a null
    // would read as one.
    //
    // envelopeSeed hands a resumed attempt the envelope the client already
    // saw: the upstream's second generation carries its own id, and letting
    // it through would change the response id mid-stream.
    this.envelope = fillChunkEnvelope === null
      ? null
      : envelopeSeed !== null
        ? { ...envelopeSeed }
        : {
            id: `chatcmpl-${randomUUID()}`,
            created: Math.floor(Date.now() / 1000),
            model: hasText(fillChunkEnvelope.model) ? fillChunkEnvelope.model : "unknown",
          };
    // Thinking-tag purification state (always on; see thinking-repair.mjs).
    this.thinkingRepair = new ThinkingTagRepair();
    this.partial = ""; // decoded text not yet forming a complete line
    this.holding = true; // nothing forwarded yet
    this.held = ""; // verbatim text withheld during the hold phase
    this.pendingDone = ""; // [DONE] line withheld until the verdict
    this.holdBlank = false; // also withhold the blank line right after [DONE]
    this.calls = new Map(); // accumulated id, name and arguments per tool index
    this.invalidToolFragment = false;
    this.legacyCallId = null;
    this.pendingTools = null; // shared, byte-bounded hold for overlapping calls
    // Resume only from output actually released to the client.
    this.forwardedText = "";
    this.forwardedReasoning = "";
    // Completed calls in wire order, excluding replays and withheld groups.
    this.completedCalls = []; // [{ id, name, args }]
    // Calls the client already saw during an earlier segment of this same
    // response. A resumed model occasionally re-emits a call it had already
    // finished before the cut; forwarding it would run the tool twice. Same
    // name + same arguments = the same call, dropped on sight.
    this.priorCalls = Array.isArray(priorCalls) ? priorCalls.map((c) => ({ ...c })) : [];
    this.priorCallCount = this.priorCalls.length;
    // The blank separator of the last withheld frame has not been seen yet:
    // the next blank line belongs to that frame and must not be forwarded on
    // its own (the separator is re-attached on release).
    this.frameBlankHeld = false;
    this.sawDone = false; // a [DONE] terminator line was seen
    this.sawFinishReason = false; // a choice carried a finish_reason
    // An in-stream error frame was seen before the turn legitimately
    // terminated (finish_reason); its payload feeds the verdict's error.
    // A frame arriving after finish_reason is post-completion noise: the
    // client already holds a complete answer, so it is dropped unmarked.
    this.sawUpstreamError = false;
    this.upstreamError = null; // { message, code } from the first error frame
    this.sawContent = false; // some text/reasoning was proven mid-stream
    this.sawText = false; // the stream carried actual answer text
    this.sawReasoning = false; // the stream carried reasoning/thinking text
    this.sawIncompleteFinish = false; // budget stop or Responses content filter
    this.sawMalformedJson = false; // a data: line looked like JSON but failed to parse
    this.finished = false;
  }

  // Feed decoded upstream text; returns the text safe to forward now.
  chunk(text) {
    if (this.finished) return "";
    let out = "";
    // Scan each new fragment just once, even for a long unterminated line.
    for (let start = 0; start < text.length;) {
      const nl = text.indexOf("\n", start);
      const part = text.slice(start, nl === -1 ? undefined : nl + 1);
      this.partialBytes = checkLimit("SSE line bytes", this.partialBytes + Buffer.byteLength(part), this.limits.lineBytes);
      if (nl === -1) {
        this.partial += part;
        break;
      }
      const line = this.partial + part;
      this.partial = "";
      this.partialBytes = 0;
      out += this.line(line);
      start = nl + 1;
    }
    return out;
  }

  hold(line) {
    this.heldBytes = checkLimit("pre-content bytes", this.heldBytes + Buffer.byteLength(line), this.limits.holdBytes);
    this.held += line;
  }

  charge(bytes) {
    this.retainedBytes = checkLimit("retained bytes", this.retainedBytes + bytes, this.limits.retainedBytes);
  }

  line(line) {
    if (this.holdBlank) {
      // Keep the blank separator with its withheld [DONE] so a healthy
      // stream is still forwarded byte for byte.
      this.holdBlank = false;
      if (line === "\n" || line === "\r\n") {
        this.pendingDone += line;
        return "";
      }
    }
    if (this.frameBlankSwallowed(line)) return "";
    const payload = dataPayload(line);
    if (payload === null) return this.holdOrEmit(line);
    if (payload === "[DONE]") {
      // Withhold the terminator until the verdict: a rejected stream must
      // not look like a normal completion.
      this.sawDone = true;
      if (this.holding && !this.responses) this.hold(line);
      else {
        this.pendingDone = line;
        this.holdBlank = true;
        return this.releaseTools();
      }
      return "";
    }
    let parsed;
    try {
      parsed = JSON.parse(payload);
    } catch {
      // Empty / comment-like data lines (keep-alive pings) prove nothing.
      // A payload that *looks* like a JSON object/array but fails to parse
      // is a truncated SSE chunk — forwarding it makes strict clients
      // (Vercel AI SDK) throw AI_JSONParseError and abort the turn.
      if (looksLikeJsonObjectOrArray(payload)) {
        this.sawMalformedJson = true;
        return "";
      }
      return this.holdOrEmit(line);
    }
    if (parsed === null || typeof parsed !== "object") {
      // A JSON scalar is equally unproving; hold it too.
      return this.holdOrEmit(line);
    }

    if (parsed.usage) this.onUsage?.(parsed.usage);
    const upstreamError = extractUpstreamError(parsed);
    if (upstreamError !== null) {
      // Dropped, never forwarded: the client's SDK fails the whole turn on
      // this frame (and closes the connection) before the keep-alive loop
      // could classify anything. The blank separator that follows passes
      // through as a harmless event boundary, same as a malformed JSON line.
      if (!this.sawFinishReason) {
        this.sawUpstreamError = true;
        if (this.upstreamError === null) this.upstreamError = upstreamError;
      }
      return "";
    }

    // A gateway may interleave choices across separate frames or reorder
    // them. Only choice zero supplies output; keep frame-level usage intact.
    let filtered = false;
    if (this.responses && Array.isArray(parsed.choices) && parsed.choices.length) {
      const selected = parsed.choices.find(choice => choice?.index === 0)
        ?? (parsed.choices[0]?.index == null ? parsed.choices[0] : null);
      filtered = !selected || parsed.choices.length > 1;
      if (filtered) parsed.choices = selected ? [selected] : [];
    }
    const delta = parsed.choices?.[0]?.delta;
    if (this.responses && delta?.function_call) {
      // The legacy single function call has no id and can fragment its name.
      if (!delta.tool_calls?.length) {
        this.legacyCallId ??= `call_${randomUUID()}`;
        delta.tool_calls = [{ index: 0, id: this.legacyCallId, function: delta.function_call }];
      }
      delete delta.function_call;
    }
    if (this.retainOutput && delta) {
      if (this.responses && hasText(delta.refusal)) this.charge(Buffer.byteLength(delta.refusal));
      for (const key of RETAINED_FIELDS) {
        if (typeof delta[key] === "string") this.charge(Buffer.byteLength(delta[key]));
      }
    }
    if (Array.isArray(parsed.choices) && parsed.choices.some(c => c?.delta?.tool_calls?.length)) {
      this.charge(Buffer.byteLength(line));
    }
    // Observe the selected upstream delta before repair or tool validation can buffer it.
    if (this.onOutput && delta) {
      const toolOutput = Array.isArray(delta.tool_calls) && delta.tool_calls.some(call =>
        hasText(call?.function?.name) || hasText(call?.function?.arguments));
      if (toolOutput || hasText(delta.content) || hasText(delta.refusal)
        || REASONING_FIELDS.some(key => hasText(delta[key]))) this.onOutput();
    }
    const thinkingTouched = this.applyThinkingRepair(parsed);
    this.trackToolCalls(parsed);
    this.trackContent(parsed);
    // Route each delta exactly once, using the state at this frame. A later
    // tool name may lift the initial hold, but must not change earlier frames.
    // Responses tools are executable as soon as the client sees the item.
    // Keep them in the per-index accumulator until the entire turn passes;
    // text, reasoning and usage sharing the same frame can flow normally.
    const heldCalls = this.responses && Array.isArray(delta?.tool_calls);
    if (heldCalls) delete delta.tool_calls;
    const forward = this.routeForward(rewriteDataLine(line, parsed, this.envelope, thinkingTouched || heldCalls || filtered), parsed);
    if (!this.holding) return forward;
    this.hold(forward);
    if (!this.isHealthy(parsed)) return "";
    this.sawContent = true;
    this.holding = false;
    const out = this.held;
    this.held = "";
    this.heldBytes = 0;
    return out;
  }

  holdOrEmit(line) {
    if (!this.holding) return line;
    this.hold(line);
    return "";
  }

  // True when this line is the blank separator of a frame that was just
  // withheld: it is dropped, because the separator is re-attached when the
  // block is released. A non-blank line means the upstream omitted the
  // separator; clearing the flag keeps it from eating a later blank.
  frameBlankSwallowed(line) {
    if (!this.frameBlankHeld) return false;
    this.frameBlankHeld = false;
    return line === "\n" || line === "\r\n";
  }

  shadowForward(parsed, target = this) {
    if (!this.captureShadow) return;
    const delta = parsed?.choices?.[0]?.delta;
    if (!delta) return;
    if (typeof delta.content === "string") target.forwardedText += delta.content;
    for (const field of REASONING_FIELDS) {
      if (typeof delta[field] === "string") target.forwardedReasoning += delta[field];
    }
  }

  // Move a leading <thinking>…</thinking> span out of delta.content into the
  // reasoning channel, before tracking or forwarding runs, so the guard
  // classifies the stream the client actually sees and the resume shadow
  // accumulates the purified form. Mutates `parsed`; returns whether the
  // line needs re-serialization.
  applyThinkingRepair(parsed) {
    const delta = parsed?.choices?.[0]?.delta;
    if (delta === null || typeof delta !== "object") return false;
    if (typeof delta.content !== "string" || delta.content.length === 0) return false;
    const { text, reasoning } = this.thinkingRepair.push(delta.content);
    // A reasoning delta can have lifted the pre-content hold already, while
    // leading whitespace in subsequent text still awaits the opening tag.
    checkLimit("thinking prefix bytes", Buffer.byteLength(this.thinkingRepair.buffer), this.limits.holdBytes);
    if (reasoning === "" && text === delta.content) return false;
    delta.content = text;
    if (reasoning !== "") {
      // Join the reasoning field the upstream already speaks — a second
      // populated reasoning field would be dropped by first-match readers —
      // and only create reasoning_content when none exists.
      const field = REASONING_FIELDS.find((f) => typeof delta[f] === "string") ?? "reasoning_content";
      delta[field] = (delta[field] ?? "") + reasoning;
    }
    return true;
  }

  // End-of-stream flush: an unterminated thinking block is thinking, an
  // undecided prefix never became a tag so it is text. Only a stream that
  // already forwarded something can still deliver the frame — a held stream
  // forwarded nothing, so its pending bytes die with the verdict.
  flushThinkingRepair() {
    if (this.holding) return "";
    const { text, reasoning } = this.thinkingRepair.finish();
    if (text === "" && reasoning === "") return "";
    const delta = {};
    if (reasoning !== "") delta.reasoning_content = reasoning;
    if (text !== "") delta.content = text;
    const parsed = { choices: [{ index: 0, delta }] };
    fillChunkEnvelope(parsed, this.envelope);
    return `data: ${JSON.stringify(parsed)}\n\n`;
  }

  routeForward(forward, parsed) {
    const choice = parsed.choices?.[0];
    const calls = choice?.delta?.tool_calls;
    if (Array.isArray(calls)) {
      // An orphan continuation can never become a valid first delta. The
      // verdict still reports it, but it must not trap a preceding no-arg call.
      if (calls.length && calls.every(call => this.calls.get(call?.index)?.firstHadId === false)) {
        this.frameBlankHeld = true;
        return "";
      }
      for (const call of calls) {
        const rec = this.calls.get(call?.index);
        if (!rec) continue;
        const pending = this.pendingTools ??= {
          indices: new Map(), incomplete: new Set(), frames: "", bytes: 0,
          forwardedText: "", forwardedReasoning: "",
        };
        pending.indices.set(call.index, rec);
        // Empty arguments can still receive deltas from a later frame.
        if (rec.firstHadId && rec.name && rec.args && parsesAsJson(rec.args)) pending.incomplete.delete(call.index);
        else pending.incomplete.add(call.index);
      }
    }
    const pending = this.pendingTools;
    if (!pending) {
      this.shadowForward(parsed);
      return forward;
    }
    const frame = withFrameSeparator(forward);
    pending.bytes = checkLimit("pending tool bytes", pending.bytes + Buffer.byteLength(frame), this.limits.holdBytes);
    pending.frames += frame;
    this.frameBlankHeld = true;
    this.shadowForward(parsed, pending);
    if (pending.incomplete.size && !choice?.finish_reason) return "";
    return this.releaseTools();
  }

  releaseTools() {
    const pending = this.pendingTools;
    if (!pending) return "";
    // Only a terminal boundary proves an argument-less call is complete.
    // Keep malformed groups pending so finish() cannot return a clean pass.
    for (const index of pending.incomplete) {
      const rec = pending.indices.get(index);
      if (!rec.firstHadId || !rec.name || rec.args !== "") return "";
    }
    const replayed = new Set();
    for (const [index, rec] of pending.indices) {
      if (!rec.released) {
        const prior = this.priorCalls.findIndex(c => c.name === rec.name && c.args === rec.args);
        if (prior !== -1) {
          this.priorCalls.splice(prior, 1);
          rec.replayed = true;
        } else if (this.captureShadow) {
          checkLimit("completed tool count", this.completedCalls.length + this.priorCallCount + 1, this.limits.toolCalls);
          rec.shadow = { id: rec.id, name: rec.name, args: rec.args };
          this.completedCalls.push(rec.shadow);
        }
        rec.released = true;
      } else if (rec.shadow) {
        rec.shadow.args = rec.args;
      }
      if (rec.replayed) replayed.add(index);
    }
    this.forwardedText += pending.forwardedText;
    this.forwardedReasoning += pending.forwardedReasoning;
    this.pendingTools = null;
    return replayed.size ? omitReplayedCalls(pending.frames, replayed) : pending.frames;
  }

  // Answer text and reasoning are tracked separately: the think-only verdict
  // needs to tell "the model thought and stopped" from "the model answered".
  trackContent(parsed) {
    for (const choice of parsed.choices ?? []) {
      const delta = choice?.delta;
      if (!delta) continue;
      if (hasText(delta.content) || (this.responses && hasText(delta.refusal))) this.sawText = true;
      for (const field of REASONING_FIELDS) {
        if (typeof delta[field] === "string" && delta[field].length > 0) this.sawReasoning = true;
      }
    }
  }

  trackToolCalls(parsed) {
    for (const choice of parsed.choices ?? []) {
      if (choice?.finish_reason) this.sawFinishReason = true;
      if (choice?.finish_reason === "length" || (this.responses && choice?.finish_reason === "content_filter")) {
        this.sawIncompleteFinish = true;
      }
      const calls = choice?.delta?.tool_calls;
      if (!Array.isArray(calls)) continue;
      for (const call of calls) {
        if (this.responses) {
          // An unindexed fragment is unambiguous only for a single call.
          // Never silently drop a damaged continuation after an empty header.
          if (call && typeof call === "object" && call.index == null && calls.length === 1 && this.calls.size <= 1) {
            call.index = this.calls.keys().next().value ?? 0;
          }
          if (!Number.isSafeInteger(call?.index) || call.index < 0 ||
              (call.function?.arguments !== undefined && typeof call.function.arguments !== "string")) {
            this.invalidToolFragment = true;
            continue;
          }
        }
        if (call === null || typeof call !== "object" || call.index == null) continue;
        let rec = this.calls.get(call.index);
        if (rec === undefined) {
          // A first delta without an id is itself malformed for strict
          // clients; remember it so the verdict can account for it. An
          // empty string counts as missing — a "" id/name is as unusable
          // as an absent one, and some upstreams stream "" continuations.
          rec = { firstHadId: hasText(call.id), id: "", name: "", args: "" };
          checkLimit("tool count", this.calls.size + 1, this.limits.toolCalls);
          this.calls.set(call.index, rec);
        }
        // A reused index cannot change owners. Fragments from different
        // calls can accidentally concatenate into perfectly valid JSON.
        if (this.responses && ((rec.id && hasText(call.id) && rec.id !== call.id)
            || (rec.id !== this.legacyCallId && rec.name && hasText(call.function?.name) && rec.name !== call.function.name))) {
          this.invalidToolFragment = true;
          continue;
        }
        if (hasText(call.id)) rec.id = call.id;
        if (hasText(call.function?.name)) {
          if (this.legacyCallId && rec.id === this.legacyCallId) rec.name += call.function.name;
          else rec.name = call.function.name;
        }
        if (typeof call.function?.arguments === "string") rec.args += call.function.arguments;
      }
    }
  }

  // Proof the stream is usable. Text/reasoning always releases. A complete
  // tool call (id + name) also releases — the caller lifts the hold the
  // moment this returns true, so no turn is ever held past its first proof.
  isHealthy(parsed) {
    if (this.responses && this.sawIncompleteFinish) return true;
    for (const choice of parsed.choices ?? []) {
      const delta = choice?.delta;
      if (!delta) continue;
      if (hasText(delta.content) || (this.responses && hasText(delta.refusal))) return true;
      for (const field of REASONING_FIELDS) {
        if (typeof delta[field] === "string" && delta[field].length > 0) return true;
      }
      if (Array.isArray(delta.tool_calls)) {
        for (const call of delta.tool_calls) {
          if (call === null || typeof call !== "object") continue;
          const key = call.index ?? 0;
          const rec = this.calls.get(key);
          if (rec?.firstHadId && rec.name) return true;
        }
      }
    }
    return false;
  }

  // A turn that terminated cleanly but produced nothing the agent can act on:
  // reasoning text only, no answer text and no tool call. The stream looks
  // perfectly healthy — it carries a finish_reason and a [DONE] — so every
  // other check passes it, yet for an agent the turn is empty. kimi-cli
  // classifies the same shape as an incomplete response and retries it
  // (1.31.0: "fix the agent loop silently stopping when the model response
  // contains only thinking content"); this guard learned it from there.
  //
  // A reasoning-only turn is not necessarily a fault: a model asked to think
  // without answering produces exactly this. But for the agent loop it
  // delivers nothing to act on, and the caller decides whether to retry
  // (on tier) or surface it (off tier) — the guard only classifies.
  hasThinkOnlyTurn() {
    if (this.sawText) return false;
    if (this.calls.size > 0) return false;
    if (!this.sawReasoning) return false;
    // A turn cut by the token budget is a different fault class: the
    // Responses translator already reports it as an "incomplete" response
    // (finish_reason "length"), and codex reads that as a normal
    // completion — flagging it here would turn a budget stop into a retry.
    if (this.sawIncompleteFinish) return false;
    // A turn with no terminator at all is a mid-word cut, not a think-only
    // turn — the truncation verdict owns that case.
    return this.sawDone || this.sawFinishReason;
  }

  hasIncompleteToolCall() {
    for (const rec of this.calls.values()) {
      if (!rec.firstHadId || !rec.id || !rec.name) return true;
    }
    return false;
  }

  // A tool call whose accumulated arguments string fails to parse as JSON.
  // Empty args are valid (a call with no arguments); only a non-empty string
  // that JSON.parse rejects proves the argument stream was cut mid-way.
  hasTruncatedToolArgs() {
    for (const rec of this.calls.values()) {
      if (rec.args.length === 0) continue;
      try {
        JSON.parse(rec.args);
      } catch {
        return true;
      }
    }
    return false;
  }

  // The verdict's three-slot error for an in-stream gateway error: the
  // gateway's message survives (it is what the exhaustion wording and the
  // client's terminal frame will say), a numeric code of its own is kept,
  // and an uncoded error rides the upstream-incomplete default so downstream
  // agents that retry on a status code can recognise the fault.
  upstreamErrorVerdict() {
    const message = this.upstreamError?.message ?? "上游在流内返回了错误事件，内容可能不完整";
    const code = this.upstreamError?.code ?? UPSTREAM_INCOMPLETE_CODE;
    return streamError(message, code);
  }

  // The shadow copy the resume path turns into a continuation request.
  // Everything the client has already seen (forwarded text and reasoning)
  // plus every completed tool call (released to the client when it closed)
  // goes back upstream as the assistant's partial output. An open call's
  // withheld bytes never reach the client, so they are not part of the
  // shadow — the continuation re-generates that call from scratch.
  //
  // Returns null when the turn produced nothing the client saw (empty
  // stream, or a cut before any content): there is nothing to continue
  // from, so the caller retries the original request unchanged.
  resumeShadow() {
    const text = this.forwardedText;
    const reasoning = this.forwardedReasoning;
    const calls = this.completedCalls;
    if (!text && !reasoning && calls.length === 0) return null;
    return { text, reasoning, calls: calls.slice() };
  }

  // Verdict after the upstream stream ended. Flushing any decoder tail into
  // chunk() first is the caller's job.
  finish() {
    this.finished = true;
    // A filter or budget stop is a valid incomplete response, not proof
    // that even a syntactically valid tool header is ready to execute.
    if (this.responses && this.sawIncompleteFinish) {
      this.calls.clear();
      this.invalidToolFragment = false;
    }
    const openTail = this.releaseTools();
    const repairTail = this.flushThinkingRepair();
    const tail = openTail + (this.holding ? this.held : repairTail + this.pendingDone) + this.partial;
    this.partial = "";
    if (this.holding) {
      // Nothing was forwarded yet, so every failure shape is safely
      // retryable. The hold lifts mid-stream at the first proof of
      // usability (isHealthy in line(): text, reasoning, or a complete tool
      // call), so a turn still holding here never proved anything — a true
      // empty stream, calls that never gained an id/name, or nothing but
      // unproving lines (keep-alive pings, malformed JSON chunks).
      if (this.sawUpstreamError) {
        return {
          action: "reject",
          reason: "upstream_error_event",
          truncated: true,
          error: this.upstreamErrorVerdict(),
        };
      }
      if (this.hasIncompleteToolCall()) {
        return { action: "reject", reason: "incomplete_tool_call", error: toolCallError() };
      }
      if (this.sawMalformedJson) {
        return {
          action: "reject",
          reason: "malformed_json_chunk",
          truncated: true,
          error: streamError(MALFORMED_JSON_CHUNK_MESSAGE, UPSTREAM_INCOMPLETE_CODE),
        };
      }
      // A turn that thought but never answered and never called a tool: the
      // stream is over and healthy-looking, yet the agent has nothing to act
      // on. Same shape kimi-cli retries as an incomplete response.
      if (this.hasThinkOnlyTurn()) {
        return {
          action: "reject",
          reason: "think_only_incomplete",
          truncated: true,
          error: streamError(THINK_ONLY_MESSAGE, UPSTREAM_INCOMPLETE_CODE),
        };
      }
      // Responses intentionally keeps a tool-only generation uncommitted
      // until the termination and argument checks below have both passed.
      if (!this.responses || (!this.calls.size && !this.invalidToolFragment)) return { action: "empty", tail };
    }
    if (this.sawUpstreamError) {
      // The gateway aborted the generation with an in-stream error frame —
      // content already delivered was cut short, so this is the same fault
      // class as a mid-word cut: truncated, resume-eligible on the on tier.
      // The error frame itself was dropped on sight; the verdict's error is
      // the relay's structured replacement, so a spent budget ends the turn
      // with a legible frame (upstream message, upstream-incomplete code)
      // instead of the raw gateway bytes.
      const error = this.upstreamErrorVerdict();
      return {
        action: "error",
        reason: "upstream_error_event",
        truncated: true,
        error,
        errorLine: streamErrorLine(error.error.message, error.error.code),
        tail,
      };
    }
    if (this.hasIncompleteToolCall()) {
      if (this.responses) return { action: "error", reason: "incomplete_tool_call", error: toolCallError() };
      return { action: "error", reason: "incomplete_tool_call", errorLine: toolCallErrorLine() };
    }
    if (this.sawMalformedJson) {
      return {
        action: "error",
        reason: "malformed_json_chunk",
        truncated: true,
        error: streamError(MALFORMED_JSON_CHUNK_MESSAGE, UPSTREAM_INCOMPLETE_CODE),
        errorLine: streamErrorLine(MALFORMED_JSON_CHUNK_MESSAGE, UPSTREAM_INCOMPLETE_CODE),
        tail,
      };
    }
    // Content was already delivered. The OpenAI SSE protocol requires a
    // [DONE] terminator, and every healthy completion carries a
    // finish_reason on a choice; a stream that ends with neither was cut
    // mid-word. The client already holds partial output, so this must not
    // look like a normal completion.
    if (!this.sawDone && !this.sawFinishReason) {
      return {
        action: this.holding ? "reject" : "error",
        reason: "mid_word_truncation",
        truncated: true,
        error: streamError(MID_WORD_TRUNCATION_MESSAGE, UPSTREAM_INCOMPLETE_CODE),
        errorLine: streamErrorLine(MID_WORD_TRUNCATION_MESSAGE, UPSTREAM_INCOMPLETE_CODE),
        tail,
      };
    }
    // The stream terminated cleanly but a tool call's arguments do not parse
    // as JSON: the argument string was silently truncated mid-way.
    if (this.pendingTools || this.invalidToolFragment || this.hasTruncatedToolArgs()) {
      return {
        action: this.holding ? "reject" : "error",
        reason: "truncated_tool_args",
        truncated: true,
        error: streamError(TRUNCATED_TOOL_ARGS_MESSAGE, UPSTREAM_INCOMPLETE_CODE),
        errorLine: streamErrorLine(TRUNCATED_TOOL_ARGS_MESSAGE, UPSTREAM_INCOMPLETE_CODE),
        tail,
      };
    }
    // The stream terminated cleanly and carried a terminator, but the turn
    // held nothing but reasoning: the agent got no answer and no tool call.
    if (this.hasThinkOnlyTurn()) {
      return {
        action: "error",
        reason: "think_only_incomplete",
        truncated: true,
        error: streamError(THINK_ONLY_MESSAGE, UPSTREAM_INCOMPLETE_CODE),
        errorLine: streamErrorLine(THINK_ONLY_MESSAGE, UPSTREAM_INCOMPLETE_CODE),
        tail,
      };
    }
    if (this.responses && this.calls.size) {
      const tool_calls = Array.from(this.calls, ([index, { id, name, args }]) =>
        ({ index, id, type: "function", function: { name, arguments: args } }));
      const tools = `data: ${JSON.stringify({ choices: [{ delta: { tool_calls } }] })}\n\n`;
      return { action: "pass", tail: this.held + repairTail + tools + this.pendingDone };
    }
    return { action: "pass", tail };
  }
}
