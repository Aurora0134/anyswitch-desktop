import { isPlainObject, nonEmptyString, responsesArgumentsToChat } from "./responses-common.mjs";
import { normalizeContext, responseToolTarget, responseToolCallItem } from "./responses-tools.mjs";
import { sseEvent, REASONING_FIELDS } from "./stream.mjs";

const THINK_OPEN = "<think>";
const THINK_CLOSE = "</think>";

// Request fields echoed back onto the Responses response object.
const RESPONSE_REQUEST_COPY_FIELDS = [
  "instructions",
  "max_output_tokens",
  "parallel_tool_calls",
  "previous_response_id",
  "reasoning",
  "temperature",
  "text",
  "tool_choice",
  "tools",
  "top_p",
  "metadata",
];

// ── response side: chat/completions JSON -> Responses response ─────────────

export function responseIdFromChatId(id) {
  const base = nonEmptyString(id) ? id : "compat";
  return base.startsWith("resp_") ? base : `resp_${base}`;
}

function serverResponseId(ctx) {
  return isPlainObject(ctx?.request) && nonEmptyString(ctx.responseId) ? ctx.responseId : null;
}

export function chatUsageToResponsesUsage(usage) {
  if (!isPlainObject(usage)) return defaultResponsesUsage();
  const cachedTokens = num(usage.prompt_tokens_details?.cached_tokens)
    ?? num(usage.input_tokens_details?.cached_tokens)
    ?? num(usage.cache_read_input_tokens)
    ?? 0;
  // Cached tokens are a subset of the input, not a third token category.
  const inputTokens = num(usage.prompt_tokens) ?? num(usage.input_tokens) ?? 0;
  const outputTokens = num(usage.completion_tokens) ?? num(usage.output_tokens) ?? 0;
  const totalTokens = inputTokens + outputTokens || num(usage.total_tokens) || 0;

  const result = { input_tokens: inputTokens, output_tokens: outputTokens, total_tokens: totalTokens };
  if (cachedTokens > 0) result.input_tokens_details = { cached_tokens: cachedTokens };
  // codex parses output_tokens_details.reasoning_tokens as a required field;
  // upstreams omit the key (or the whole details object) when a response had
  // no reasoning, which fails response.completed parsing outright.
  const outputDetails = usage.completion_tokens_details ?? usage.output_tokens_details;
  const details = isPlainObject(outputDetails) ? { ...outputDetails } : {};
  details.reasoning_tokens ??= 0;
  result.output_tokens_details = details;
  return result;
}

// Add a continued segment's tokens onto the baseline already reported. Used
// only by the resume path: one logical response may be generated in several
// upstream segments, and the client must see their sum, not the last one.
function addResponsesUsage(base, segment) {
  const sum = {
    input_tokens: (base.input_tokens ?? 0) + (segment.input_tokens ?? 0),
    output_tokens: (base.output_tokens ?? 0) + (segment.output_tokens ?? 0),
    total_tokens: (base.total_tokens ?? 0) + (segment.total_tokens ?? 0),
  };
  const baseCached = base.input_tokens_details?.cached_tokens ?? 0;
  const segCached = segment.input_tokens_details?.cached_tokens ?? 0;
  if (baseCached + segCached > 0) sum.input_tokens_details = { cached_tokens: baseCached + segCached };
  sum.output_tokens_details = {
    reasoning_tokens:
      (base.output_tokens_details?.reasoning_tokens ?? 0) + (segment.output_tokens_details?.reasoning_tokens ?? 0),
  };
  return sum;
}

function defaultResponsesUsage() {
  return { input_tokens: 0, output_tokens: 0, total_tokens: 0, output_tokens_details: { reasoning_tokens: 0 } };
}

function num(value) {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

// A leading <think>...</think> block in string content splits into
// (reasoning, answer); anything else returns null.
export function splitLeadingThinkBlock(text) {
  if (typeof text !== "string") return null;
  const leadingWs = text.length - text.trimStart().length;
  const afterWs = text.slice(leadingWs);
  if (!afterWs.startsWith(THINK_OPEN)) return null;
  const bodyStart = leadingWs + THINK_OPEN.length;
  const closeRelative = text.slice(bodyStart).indexOf(THINK_CLOSE);
  if (closeRelative === -1) return null;
  const closeStart = bodyStart + closeRelative;
  const answerStart = closeStart + THINK_CLOSE.length;
  return {
    reasoning: text.slice(bodyStart, closeStart).trim(),
    answer: text.slice(answerStart).replace(/^[\r\n\t ]+/, ""),
  };
}

// At the end of a message an open think block contains no answer yet.
function splitFinalThinkBlock(content) {
  const split = splitLeadingThinkBlock(content);
  if (split) return split;
  const reasoning = stripLeadingThinkOpenTag(content);
  return reasoning === null ? null : { reasoning, answer: "" };
}

// Reasoning text on a chat message/delta: the known reasoning fields first,
// then a leading think block stripped out of string content.
function chatReasoningText(message) {
  for (const field of REASONING_FIELDS) {
    if (nonEmptyString(message?.[field])) return message[field];
  }
  if (isPlainObject(message?.reasoning)) {
    for (const key of ["content", "text", "summary"]) {
      if (nonEmptyString(message.reasoning[key])) return message.reasoning[key];
    }
  }
  if (typeof message?.content === "string") {
    const split = splitFinalThinkBlock(message.content);
    if (split && split.reasoning) return split.reasoning;
  }
  return null;
}

function chatReasoningToOutputItem(message, responseId) {
  const reasoning = chatReasoningText(message);
  if (!reasoning) return null;
  return {
    id: `rs_${responseId}`,
    type: "reasoning",
    reasoning_content: reasoning,
    summary: [{ type: "summary_text", text: reasoning }],
  };
}

function chatMessageToOutputItem(message, responseId, status) {
  const content = [];
  if (typeof message.content === "string") {
    const text = splitFinalThinkBlock(message.content)?.answer ?? message.content;
    if (text.length > 0) content.push({ type: "output_text", text, annotations: [] });
  } else if (Array.isArray(message.content)) {
    for (const part of message.content) {
      if ((part?.type === "text" || part?.type === "output_text") && nonEmptyString(part.text)) {
        content.push({ type: "output_text", text: part.text, annotations: [] });
      } else if (part?.type === "refusal" && nonEmptyString(part.refusal)) {
        content.push({ type: "refusal", refusal: part.refusal });
      }
    }
  }
  if (nonEmptyString(message.refusal)) content.push({ type: "refusal", refusal: message.refusal });
  if (content.length === 0) return null;
  return { id: `msg_${responseId}`, type: "message", status, role: "assistant", content };
}

function chatToolCallsToOutputItems(message, context, status) {
  let calls = Array.isArray(message.tool_calls) ? message.tool_calls : [];
  if (!calls.length && isPlainObject(message.function_call)) {
    calls = [{ id: message.function_call.id, function: message.function_call }];
  }
  return calls.map((call, index) => {
    const args = call?.function?.arguments;
    const item = responseToolCallItem(
      nonEmptyString(call?.id) ? call.id : `call_${index}`,
      nonEmptyString(call?.function?.name) ? call.function.name : "",
      status === "incomplete" && typeof args === "string" ? args : responsesArgumentsToChat(args),
      context,
    );
    item.status = status;
    return item;
  });
}

function incompleteReason(finishReason) {
  if (finishReason === "length") return "max_output_tokens";
  if (finishReason === "content_filter") return "content_filter";
  return null;
}

function copyResponseRequestFields(response, request) {
  for (const key of RESPONSE_REQUEST_COPY_FIELDS) {
    if (request[key] !== undefined) response[key] = request[key];
  }
}

export function translateChatResponse(chatJson, ctx) {
  const context = normalizeContext(ctx);
  const choice = Array.isArray(chatJson?.choices) ? chatJson.choices[0] : null;
  const reason = incompleteReason(choice?.finish_reason);
  const message = choice?.message ?? (reason ? {} : null);
  if (!isPlainObject(message)) throw new Error("chat response missing choices[0].message");

  const responseId = serverResponseId(ctx) ?? responseIdFromChatId(chatJson.id);
  const status = reason ? "incomplete" : "completed";
  const output = [];
  const reasoning = context.request.reasoning?.summary === "none" ? null : chatReasoningToOutputItem(message, responseId);
  if (reasoning) output.push(reasoning);
  const text = chatMessageToOutputItem(message, responseId, status);
  if (text) output.push(text);
  output.push(...chatToolCallsToOutputItems(message, context, status));

  const response = {
    id: responseId,
    object: "response",
    created_at: num(chatJson.created) ?? 0,
    status,
    model: nonEmptyString(chatJson.model) ? chatJson.model : "",
    output,
    usage: chatUsageToResponsesUsage(chatJson.usage),
  };
  if (reason) response.incomplete_details = { reason };
  copyResponseRequestFields(response, context.request);
  return response;
}

// ── streaming: chat/completions SSE chunks -> Responses SSE events ─────────
//
// The event order one turn emits is:
//
//   response.created / response.in_progress
//   (output_item.added + reasoning_summary_part.added + reasoning_summary_text.delta*
//     + reasoning_summary_text.done + reasoning_summary_part.done + output_item.done)?
//   (output_item.added + content_part.added + output_text.delta*
//     + output_text.done + content_part.done + output_item.done)?
//   (output_item.added + function_call_arguments.delta*
//     + function_call_arguments.done + output_item.done)*   (per chat tool index)
//   response.completed or response.incomplete   (output + final usage)
//   data: [DONE]
//
// An upstream error frame ends the stream with response.failed instead.
// Interface mirrors stream.mjs's StreamTranslator so pipeGuardedStream can
// drive it unchanged: one constructor arg (ctx), chunk(parsed) -> frames
// string, finish() -> terminal frames string, both idempotent-safe.

export class ResponsesSseTranslator {
  constructor(ctx) {
    const context = normalizeContext(ctx);
    this.request = context.request;
    this.onCompleted = ctx?.onCompleted;
    this.toolContext = context;
    this.started = false;
    this.finished = false;
    this.responseId = serverResponseId(ctx);
    this.model = "";
    this.createdAt = 0;
    this.nextOutputIndex = 0;
    this.reasoning = { outputIndex: null, itemId: "", text: "", added: false, done: false };
    this.text = { outputIndex: null, itemId: "", content: [], done: false };
    // inline <think> detection on streamed string content: "detecting" |
    // "reasoning" | "text", with an undecided prefix held in buffer.
    this.inlineThink = { mode: "detecting", buffer: "" };
    // chat tool_call index -> { outputIndex, itemId, callId, name, arguments, added, done }
    this.tools = new Map();
    this.priorTools = [];
    this.outputItems = []; // [outputIndex, item]
    this.latestUsage = null;
    // Token baseline carried in from the segments already reported: a resume
    // is the same logical response, so the client sees the turn's total.
    this.carriedUsage = null;
    this.finishReason = null;
  }

  toolTarget(name) {
    return responseToolTarget(this.toolContext, name);
  }

  // A resume re-enters the pipe with this translator: response.created must
  // not repeat, and the previously reported tokens become the baseline.
  markContinuing() {
    this.carriedUsage = this.latestUsage;
    // Chat tool indices restart at zero, but output indices span the response.
    for (const state of this.tools.values()) {
      state.incomplete = !!incompleteReason(this.finishReason) || !state.name;
      if (!state.incomplete && state.arguments) {
        try {
          JSON.parse(state.arguments);
        } catch {
          state.incomplete = true;
        }
      }
    }
    this.priorTools.push(this.tools);
    this.tools = new Map();
    this.finishReason = null;
  }

  start() {
    if (this.started) return "";
    this.started = true;
    this.responseId ??= responseIdFromChatId();
    let out = sseEvent("response.created", { type: "response.created", response: this.baseResponse("in_progress", []) });
    out += sseEvent("response.in_progress", { type: "response.in_progress", response: this.baseResponse("in_progress", []) });
    return out;
  }

  // Keep the string API for callers that collect output. The relay consumes
  // the iterator directly so a blocked write pauses serialization as well.
  chunk(parsed) {
    return [...this.chunkFrames(parsed)].join("");
  }

  *chunkFrames(parsed) {
    if (this.finished) return;
    if (!this.started) {
      this.responseId ??= responseIdFromChatId(parsed?.id);
      if (nonEmptyString(parsed?.model)) this.model = parsed.model;
      this.createdAt = num(parsed?.created) ?? 0;
      yield this.start();
    }
    if (isPlainObject(parsed?.error)) {
      yield this.fail(parsed.error.message ?? "upstream stream error", parsed.error.type);
      return;
    }

    if (isPlainObject(parsed?.usage)) {
      const segment = chatUsageToResponsesUsage(parsed.usage);
      this.latestUsage = this.carriedUsage === null ? segment : addResponsesUsage(this.carriedUsage, segment);
    }

    const choice = Array.isArray(parsed?.choices) ? parsed.choices[0] : null;
    if (!isPlainObject(choice)) return;
    const delta = isPlainObject(choice.delta) ? choice.delta : {};

    const reasoningText = this.deltaReasoningText(delta);
    if (reasoningText !== null) yield this.pushReasoningDelta(reasoningText);

    if (nonEmptyString(delta.content)) yield* this.pushContentDelta(delta.content);
    if (nonEmptyString(delta.refusal)) {
      yield* this.flushInlineThinkAtBoundary();
      yield* this.finalizeReasoning();
      yield this.pushTextDelta(delta.refusal, "refusal");
    }

    const calls = Array.isArray(delta.tool_calls) ? delta.tool_calls : [];
    if (calls.length || isPlainObject(delta.function_call)) {
      yield* this.flushInlineThinkAtBoundary();
      yield* this.finalizeReasoning();
      if (!calls.length) {
        yield this.pushToolCallDelta({ index: 0, id: delta.function_call.id, function: delta.function_call }, true);
      }
      for (const toolCall of calls) {
        if (isPlainObject(toolCall)) yield this.pushToolCallDelta(toolCall);
      }
    }

    if (nonEmptyString(choice.finish_reason)) this.finishReason = choice.finish_reason;
  }

  deltaReasoningText(delta) {
    for (const field of REASONING_FIELDS) {
      if (nonEmptyString(delta[field])) return delta[field];
    }
    return null;
  }

  // String content may open with an inline <think> block; the prefix decides
  // reasoning vs text, and an undecided prefix buffers until it does.
  *pushContentDelta(delta) {
    if (this.inlineThink.mode === "text") {
      yield* this.finalizeReasoning();
      yield this.pushTextDelta(delta);
      return;
    }
    this.inlineThink.buffer += delta;
    if (this.inlineThink.mode === "detecting") {
      const decision = thinkPrefixDecision(this.inlineThink.buffer);
      if (decision === "needmore") return;
      if (decision === "reasoning") this.inlineThink.mode = "reasoning";
    }
    if (this.inlineThink.mode === "reasoning") {
      const split = splitLeadingThinkBlock(this.inlineThink.buffer);
      if (!split) return;
      yield* this.flushInlineThinkAtBoundary(split);
    } else {
      yield* this.flushInlineThinkAtBoundary();
    }
  }

  // At a boundary an undecided prefix is text and an unterminated think
  // block is reasoning. A completed block also carries any following answer.
  *flushInlineThinkAtBoundary(split = null) {
    const { mode, buffer } = this.inlineThink;
    if (mode === "text") return;
    this.inlineThink.buffer = "";
    this.inlineThink.mode = "text";
    if (!buffer) return;
    if (mode === "detecting") {
      yield* this.finalizeReasoning();
      yield this.pushTextDelta(buffer);
      return;
    }
    const reasoning = split?.reasoning ?? stripLeadingThinkOpenTag(buffer) ?? buffer;
    if (reasoning) {
      yield this.pushReasoningDelta(reasoning);
      yield* this.finalizeReasoning();
    }
    if (split?.answer) yield this.pushTextDelta(split.answer);
  }

  pushReasoningDelta(delta) {
    if (this.request.reasoning?.summary === "none") return "";
    let out = "";
    if (!this.reasoning.added || this.reasoning.done) {
      const outputIndex = this.nextOutputIndex++;
      const itemId = this.reasoning.done ? `rs_${this.responseId}_${outputIndex}` : `rs_${this.responseId}`;
      this.reasoning = { outputIndex, itemId, text: "", added: true, done: false };
      out += sseEvent("response.output_item.added", {
        type: "response.output_item.added",
        output_index: outputIndex,
        item: { id: this.reasoning.itemId, type: "reasoning", status: "in_progress", reasoning_content: "", summary: [] },
      });
      out += sseEvent("response.reasoning_summary_part.added", {
        type: "response.reasoning_summary_part.added",
        item_id: this.reasoning.itemId,
        output_index: outputIndex,
        summary_index: 0,
        part: { type: "summary_text", text: "" },
      });
    }
    this.reasoning.text += delta;
    out += sseEvent("response.reasoning_summary_text.delta", {
      type: "response.reasoning_summary_text.delta",
      item_id: this.reasoning.itemId,
      output_index: this.reasoning.outputIndex ?? 0,
      summary_index: 0,
      delta,
    });
    return out;
  }

  pushTextDelta(delta, type = "output_text") {
    let out = "";
    if (!this.text.itemId) {
      this.text.outputIndex = this.nextOutputIndex++;
      this.text.itemId = `msg_${this.responseId}`;
      out += sseEvent("response.output_item.added", {
        type: "response.output_item.added",
        output_index: this.text.outputIndex,
        item: { id: this.text.itemId, type: "message", status: "in_progress", role: "assistant", content: [] },
      });
    }
    const { itemId, outputIndex, content } = this.text;
    let index = content.findIndex((part) => part.type === type);
    if (index < 0) {
      const part = type === "refusal" ? { type, refusal: "" } : { type, text: "", annotations: [] };
      index = content.push(part) - 1;
      out += sseEvent("response.content_part.added", {
        type: "response.content_part.added", item_id: itemId, output_index: outputIndex, content_index: index, part,
      });
    }
    content[index][type === "refusal" ? "refusal" : "text"] += delta;
    const event = `response.${type}.delta`;
    return out + sseEvent(event, {
      type: event, item_id: itemId, output_index: outputIndex, content_index: index, delta,
    });
  }

  pushToolCallDelta(toolCall, legacy = false) {
    const chatIndex = num(toolCall.index) ?? 0;
    let state = this.tools.get(chatIndex);
    if (!state) {
      const fallbackId = this.priorTools.length ? `call_${this.priorTools.length}_${chatIndex}` : `call_${chatIndex}`;
      state = { outputIndex: null, itemId: "", callId: "", fallbackId, name: "", arguments: "", added: false, done: false };
      this.tools.set(chatIndex, state);
    }
    if (!state.added) {
      if (nonEmptyString(toolCall.id)) state.callId = toolCall.id;
      if (nonEmptyString(toolCall.function?.name)) state.name += toolCall.function.name;
    }
    const argsDelta = nonEmptyString(toolCall.function?.arguments) ? toolCall.function.arguments : "";
    state.arguments += argsDelta;

    if (!state.added) {
      // The name determines the item type, id prefix and namespace. It may
      // arrive after the call id and even the first argument fragment.
      if (!state.name || (legacy && !state.arguments)) return "";
      const added = this.addToolItem(state);
      return added + this.toolCallArgumentsDelta(state, state.arguments);
    }
    return this.toolCallArgumentsDelta(state, argsDelta);
  }

  addToolItem(state) {
    state.added = true;
    state.callId ||= state.fallbackId;
    state.outputIndex = this.nextOutputIndex++;
    const item = responseToolCallItem(state.callId, state.name, "", this.toolContext);
    item.status = "in_progress";
    state.itemId = item.id;
    return sseEvent("response.output_item.added", {
      type: "response.output_item.added", output_index: state.outputIndex, item,
    });
  }

  toolCallArgumentsDelta(state, delta) {
    if (!delta || this.toolTarget(state.name).kind !== "function") return "";
    return sseEvent("response.function_call_arguments.delta", {
      type: "response.function_call_arguments.delta",
      item_id: state.itemId,
      output_index: state.outputIndex ?? 0,
      delta,
    });
  }

  *finalizeReasoning(status) {
    if (!this.reasoning.added || this.reasoning.done) return;
    const outputIndex = this.reasoning.outputIndex ?? 0;
    const item = {
      id: this.reasoning.itemId,
      type: "reasoning",
      reasoning_content: this.reasoning.text,
      summary: [{ type: "summary_text", text: this.reasoning.text }],
    };
    this.outputItems.push([outputIndex, item]);
    this.reasoning.done = true;
    if (status === "failed") {
      item.status = "incomplete";
      return;
    }
    yield sseEvent("response.reasoning_summary_text.done", {
      type: "response.reasoning_summary_text.done",
      item_id: this.reasoning.itemId,
      output_index: outputIndex,
      summary_index: 0,
      text: this.reasoning.text,
    });
    yield sseEvent("response.reasoning_summary_part.done", {
      type: "response.reasoning_summary_part.done",
      item_id: this.reasoning.itemId,
      output_index: outputIndex,
      summary_index: 0,
      part: { type: "summary_text", text: this.reasoning.text },
    });
    yield sseEvent("response.output_item.done", { type: "response.output_item.done", output_index: outputIndex, item });
  }

  *finalizeText(status) {
    if (!this.text.itemId || this.text.done) return;
    const { itemId, outputIndex, content } = this.text;
    const item = { id: itemId, type: "message", status: status === "failed" ? "incomplete" : status, role: "assistant", content };
    this.outputItems.push([outputIndex, item]);
    this.text.done = true;
    if (status === "failed") return;
    for (const [index, part] of content.entries()) {
      const position = { item_id: itemId, output_index: outputIndex, content_index: index };
      const event = `response.${part.type}.done`;
      const key = part.type === "refusal" ? "refusal" : "text";
      yield sseEvent(event, { type: event, ...position, [key]: part[key] });
      yield sseEvent("response.content_part.done", { type: "response.content_part.done", ...position, part });
    }
    yield sseEvent("response.output_item.done", { type: "response.output_item.done", output_index: outputIndex, item });
  }

  *finalizeTools(status) {
    for (const tools of this.priorTools) {
      yield* this.finalizeToolSegment(tools, status === "failed" ? "incomplete" : "completed");
    }
    yield* this.finalizeToolSegment(this.tools, status === "failed" ? "incomplete" : status);
  }

  *finalizeToolSegment(tools, status) {
    for (const [, state] of [...tools.entries()].sort((a, b) => a[0] - b[0])) {
      if (state.done) continue;
      if (!state.added) yield this.addToolItem(state);
      const item = responseToolCallItem(state.callId, state.name, state.arguments, this.toolContext);
      item.status = state.incomplete || !state.name ? "incomplete" : status;
      state.done = true;
      this.outputItems.push([state.outputIndex ?? 0, item]);
      if (item.status !== "completed") continue;
      if (item.type === "custom_tool_call") {
        yield sseEvent("response.custom_tool_call_input.delta", {
          type: "response.custom_tool_call_input.delta",
          item_id: item.id,
          call_id: item.call_id,
          output_index: state.outputIndex,
          delta: item.input,
        });
      } else if (item.type === "function_call") {
        yield sseEvent("response.function_call_arguments.done", {
          type: "response.function_call_arguments.done",
          item_id: item.id,
          output_index: state.outputIndex,
          arguments: item.arguments,
        });
      }
      yield sseEvent("response.output_item.done", { type: "response.output_item.done", output_index: state.outputIndex ?? 0, item });
    }
  }

  completedOutputItems() {
    return [...this.outputItems].sort((a, b) => a[0] - b[0]).map(([, item]) => item);
  }

  baseResponse(status, output) {
    return {
      id: this.responseId,
      object: "response",
      created_at: this.createdAt,
      status,
      model: this.model,
      output,
      usage: this.latestUsage ?? defaultResponsesUsage(),
    };
  }

  *finalizeOutput(status) {
    yield* this.flushInlineThinkAtBoundary();
    yield* this.finalizeReasoning(status);
    yield* this.finalizeText(status);
    yield* this.finalizeTools(status);
  }

  // Only completed tools emit done events. Both normal terminal states end in [DONE].
  finish() {
    return [...this.finishFrames()].join("");
  }

  *finishFrames() {
    if (this.finished) return;
    this.finished = true;
    if (!this.started) yield this.start();
    const reason = incompleteReason(this.finishReason);
    const status = reason ? "incomplete" : "completed";
    yield* this.finalizeOutput(status);

    const response = this.baseResponse(status, this.completedOutputItems());
    if (reason) response.incomplete_details = { reason };
    copyResponseRequestFields(response, this.request);
    if (status === "completed") this.onCompleted?.(response);
    const event = `response.${status}`;
    yield sseEvent(event, { type: event, response });
    yield "data: [DONE]\n\n";
  }

  // An upstream failure mid-stream ends the turn with response.failed; no
  // [DONE] follows a failed response. `code` rides inside the error object
  // (the Responses error schema has no code field of its own, but a numeric
  // status code is what downstream agents that auto-retry compare against).
  fail(message, type, code = null) {
    if (this.finished) return "";
    this.finished = true;
    let out = this.start();
    for (const frame of this.finalizeOutput("failed")) out += frame;
    const error = { message: nonEmptyString(message) ? message : "upstream stream error" };
    if (nonEmptyString(type)) error.type = type;
    if (code !== null && code !== undefined) error.code = code;
    const response = this.baseResponse("failed", this.completedOutputItems());
    copyResponseRequestFields(response, this.request);
    response.error = error;
    return out + sseEvent("response.failed", { type: "response.failed", response });
  }
}

// "needmore" while the buffered prefix could still grow into "<think>",
// "reasoning" once it has, "text" the moment it cannot.
function thinkPrefixDecision(buffer) {
  const trimmed = buffer.replace(/^\s+/, "");
  if (trimmed.length < THINK_OPEN.length && THINK_OPEN.startsWith(trimmed)) return "needmore";
  if (trimmed.startsWith(THINK_OPEN)) return "reasoning";
  return "text";
}

function stripLeadingThinkOpenTag(text) {
  const trimmed = text.trimStart();
  return trimmed.startsWith(THINK_OPEN) ? trimmed.slice(THINK_OPEN.length).trim() : null;
}
