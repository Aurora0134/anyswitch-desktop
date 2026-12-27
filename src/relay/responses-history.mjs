import { isPlainObject, nonEmptyString, flatToolName, canonicalJsonString, responseOutputText, responsesArgumentsToChat } from "./responses-common.mjs";

export function appendResponsesInput(input, messages) {
  if (typeof input === "string") {
    messages.push({ role: "user", content: input });
    return;
  }
  const items = Array.isArray(input) ? input : isPlainObject(input) ? [input] : [];
  const state = { pendingToolCalls: [], pendingReasoning: [], pendingPictures: [], seenToolCallIds: new Set() };
  for (const item of items) {
    if (isPlainObject(item)) appendResponsesItem(item, messages, state);
  }
  flushToolCalls(messages, state);
  flushReasoning(messages, state);
  flushToolPictures(messages, state);
}

// All results for a parallel call group must precede the next user turn.
// Keep call ids next to the pictures even when results arrive out of order.
function flushToolPictures(messages, state) {
  if (!state.pendingPictures.length) return;
  messages.push({ role: "user", content: state.pendingPictures });
  state.pendingPictures = [];
}

function appendResponsesItem(item, messages, state) {
  if (item.type === "reasoning" && !nonEmptyString(responsesReasoningText(item))) return;
  if (item.type !== "function_call_output" && item.type !== "custom_tool_call_output") {
    flushToolPictures(messages, state);
  }
  switch (item.type) {
    case "function_call": {
      const name = historyFunctionName(item);
      const callId = nonEmptyString(item.call_id) ? item.call_id : nonEmptyString(item.id) ? item.id : "";
      if (!name || !callId) return;
      state.seenToolCallIds.add(callId);
      state.pendingToolCalls.push({
        id: callId,
        type: "function",
        function: { name, arguments: responsesArgumentsToChat(item.arguments ?? {}) },
      });
      return;
    }
    case "custom_tool_call": {
      const name = historyFunctionName(item);
      const callId = nonEmptyString(item.call_id) ? item.call_id : nonEmptyString(item.id) ? item.id : "";
      if (!name || !callId) return;
      // Freeform custom tools proxy as a generic function whose entire input
      // rides in a single {"input": text} argument.
      state.seenToolCallIds.add(callId);
      state.pendingToolCalls.push({
        id: callId,
        type: "function",
        function: { name, arguments: canonicalJsonString({ input: responseOutputText(item.input ?? item.arguments) }) },
      });
      return;
    }
    case "function_call_output":
    case "custom_tool_call_output": {
      const callId = nonEmptyString(item.call_id) ? item.call_id : "";
      if (!callId) return;
      flushToolCalls(messages, state);
      flushReasoning(messages, state);
      const { text, pictures } = toolOutputContent(item.output);
      if (!state.seenToolCallIds.has(callId)) {
        // Orphan results cannot be role:tool. Never stringify their image blocks.
        state.pendingPictures.push({ type: "text", text: `Function call output (${callId}): ${text}` });
      } else {
        messages.push({ role: "tool", tool_call_id: callId, content: text });
      }
      if (pictures.length) {
        state.pendingPictures.push({ type: "text", text: `Images from tool result (${callId}):` });
        for (const picture of pictures) state.pendingPictures.push(picture);
      }
      return;
    }
    case "reasoning": {
      const text = responsesReasoningText(item);
      if (nonEmptyString(text)) state.pendingReasoning.push(text);
      return;
    }
    default: {
      flushToolCalls(messages, state);
      if (item.content === undefined) return;
      const role = responsesRoleToChatRole(item.role);
      if (item.content === null && role !== "assistant") return;
      const message = { role, content: responsesContentToChatContent(item.content) };
      if (role === "assistant" && state.pendingReasoning.length > 0) {
        message.reasoning_content = state.pendingReasoning.join("\n");
        state.pendingReasoning = [];
      } else if (role !== "assistant") {
        flushReasoning(messages, state);
      }
      messages.push(message);
    }
  }
}

function historyFunctionName(item) {
  const name = nonEmptyString(item.name) ? item.name : "";
  const namespace = nonEmptyString(item.namespace) ? item.namespace : "";
  if (!name) return "";
  return flatToolName(namespace, name);
}

function responsesRoleToChatRole(role) {
  switch (role) {
    case "developer":
    case "system":
      return "system";
    case "assistant":
      return "assistant";
    case "tool":
      return "tool";
    default:
      return "user";
  }
}

// Text typed parts join into one string; image parts upgrade the content to a
// chat multi-part array.
function responsesContentToChatContent(content) {
  if (content === null || typeof content === "string") return content;
  if (!Array.isArray(content)) return content;
  const parts = [];
  let hasNonTextPart = false;
  for (const part of content) {
    switch (part?.type ?? "") {
      case "input_text":
      case "output_text":
      case "text":
        if (nonEmptyString(part.text)) parts.push({ type: "text", text: part.text });
        break;
      case "refusal":
        if (nonEmptyString(part.refusal)) parts.push({ type: "text", text: part.refusal });
        break;
      case "input_image":
      case "image_url": {
        const image = imagePartToChat(part);
        if (image) {
          parts.push(image);
          hasNonTextPart = true;
        } else {
          parts.push({ type: "text", text: "[Image unavailable]" });
        }
        break;
      }
      default:
        break;
    }
  }
  if (!hasNonTextPart) return parts.map((part) => part.text).join("\n");
  return parts;
}

export function imagePartToChat(part) {
  let raw = part?.image_url;
  if (part?.type === "image") {
    const source = part.source ?? part;
    const mime = source.media_type ?? source.mimeType;
    if (typeof source.data === "string" && /^image\/[\w.+-]+$/i.test(mime)) {
      raw = `data:${mime};base64,${source.data}`;
    } else {
      raw = source.url;
    }
  }
  if (raw === undefined || raw === null) return null;
  const imageUrl = isPlainObject(raw) ? raw : { url: typeof raw === "string" ? raw : "" };
  if (!nonEmptyString(imageUrl.url)) return null;
  const detail = part.detail ?? imageUrl.detail;
  return { type: "image_url", image_url: { url: imageUrl.url, ...(detail ? { detail } : {}) } };
}

function isToolPicture(part) {
  return part?.type === "input_image" || part?.type === "image_url" || (part?.type === "image" && imagePartToChat(part) !== null);
}

// Some tools return a JSON-encoded block (or the URI alone). Only unwrap
// recognized image shapes; ordinary strings and text arrays stay byte-stable.
export function toolImageBlocks(output) {
  let decoded = output;
  if (typeof output === "string") {
    if (/^data:image\/[\w.+-]+;base64,[A-Za-z0-9+/=_-]+$/i.test(output)) {
      decoded = { type: "input_image", image_url: output };
    } else if (/^\s*[[{]/.test(output) && /"(?:input_image|image_url|image)"/.test(output)) {
      try { decoded = JSON.parse(output); } catch { /* plain tool text */ }
    }
  }
  const blocks = Array.isArray(decoded) ? decoded : [decoded];
  return blocks.some(isToolPicture) ? blocks : null;
}

function toolOutputContent(output) {
  const blocks = toolImageBlocks(output);
  if (!blocks) return { text: responseOutputText(output), pictures: [] };
  const texts = [];
  const pictures = [];
  for (const part of blocks) {
    if (isToolPicture(part)) {
      const picture = imagePartToChat(part);
      if (picture) pictures.push(picture);
      else texts.push("[Image unavailable]");
    } else {
      const text = nonEmptyString(part?.text) ? part.text : canonicalJsonString(part);
      if (text) texts.push(text);
    }
  }
  return { text: texts.join("\n") || "[Image result]", pictures };
}

function responsesReasoningText(item) {
  const summary = item.summary;
  if (typeof summary === "string" && summary.length > 0) return summary;
  if (Array.isArray(summary)) {
    const text = summary
      .map((part) => (typeof part === "string" ? part : part?.text ?? part?.content))
      .filter(nonEmptyString)
      .join("\n\n");
    if (text) return text;
  }
  if (nonEmptyString(item.reasoning_content)) return item.reasoning_content;
  if (nonEmptyString(item.reasoning)) return item.reasoning;
  if (isPlainObject(item.reasoning)) {
    for (const key of ["content", "text", "summary"]) {
      if (nonEmptyString(item.reasoning[key])) return item.reasoning[key];
    }
  }
  return null;
}

// Consecutive pending calls flush into a single assistant tool_calls message
// (merging into the previous assistant message when one is already there).
function flushToolCalls(messages, state) {
  if (state.pendingToolCalls.length === 0) return;
  const toolCalls = state.pendingToolCalls;
  state.pendingToolCalls = [];
  const last = messages[messages.length - 1];
  if (last?.role === "assistant") {
    const existing = Array.isArray(last.tool_calls) ? last.tool_calls : (last.tool_calls = []);
    for (const call of toolCalls) {
      if (!existing.some((item) => item.id === call.id)) existing.push(call);
    }
    if (last.content === undefined || last.content === null) last.content = "";
    return;
  }
  const message = { role: "assistant", content: "", tool_calls: toolCalls };
  if (state.pendingReasoning.length > 0) {
    message.reasoning_content = state.pendingReasoning.join("\n");
    state.pendingReasoning = [];
  }
  messages.push(message);
}

function flushReasoning(messages, state) {
  if (state.pendingReasoning.length === 0) return;
  const reasoning = state.pendingReasoning.join("\n");
  state.pendingReasoning = [];
  const last = messages[messages.length - 1];
  if (last?.role === "assistant") {
    last.reasoning_content = nonEmptyString(last.reasoning_content) ? `${last.reasoning_content}\n${reasoning}` : reasoning;
    if (last.content === undefined || last.content === null) last.content = "";
    return;
  }
  messages.push({ role: "assistant", content: "", reasoning_content: reasoning });
}

// A tool_calls assistant message must be followed by a tool message for every
// call id; interrupted/rolled-back turns leave calls with no output, which
// chat upstreams 400 on. Orphaned calls strip out of tool_calls and degrade to
// a text note — except a tail call, which is the normal in-flight shape the
// upstream expects.
export function enforceToolCallPairing(messages) {
  for (let index = 0; index < messages.length; index += 1) {
    const message = messages[index];
    if (message.role !== "assistant" || !Array.isArray(message.tool_calls) || message.tool_calls.length === 0) continue;
    const answered = new Set();
    let followers = 0;
    for (const follower of messages.slice(index + 1)) {
      if (follower.role !== "tool") break;
      followers += 1;
      if (nonEmptyString(follower.tool_call_id)) answered.add(follower.tool_call_id);
    }
    if (index + 1 + followers >= messages.length) continue;
    const kept = [];
    const orphaned = [];
    for (const toolCall of message.tool_calls) {
      (answered.has(toolCall.id) ? kept : orphaned).push(toolCall);
    }
    if (orphaned.length === 0) continue;
    if (kept.length === 0) delete message.tool_calls;
    else message.tool_calls = kept;
    const notes = orphaned
      .map((toolCall) => `Abandoned function call (${toolCall.id}): ${toolCall.function?.name ?? ""}`)
      .join("\n");
    appendTextToAssistantMessage(message, notes);
  }
}

function appendTextToAssistantMessage(message, text) {
  if (!text) return;
  const existing = typeof message.content === "string"
    ? message.content
    : Array.isArray(message.content)
      ? message.content.map((part) => part?.text ?? (typeof part === "string" ? part : "")).join("")
      : "";
  message.content = existing.trim().length === 0 ? text : `${existing}\n${text}`;
}

// DeepSeek-style thinking upstreams reject an assistant tool_calls message
// whose reasoning_content was never passed back; only fill the placeholder
// when both content and reasoning are empty (real reasoning is never
// overwritten).
export function ensureToolCallReasoningContent(messages) {
  for (const message of messages) {
    if (message.role !== "assistant" || !Array.isArray(message.tool_calls) || message.tool_calls.length === 0) continue;
    const hasContent = nonEmptyString(message.content) && message.content.trim().length > 0;
    const hasReasoning = nonEmptyString(message.reasoning_content) && message.reasoning_content.trim().length > 0;
    if (!hasContent && !hasReasoning) message.reasoning_content = "Calling the requested tool.";
  }
}

export function normalizeChatMessages(messages) {
  for (const message of messages) {
    if (message.role !== "assistant") continue;
    const hasContent = message.content !== null && message.content !== undefined
      && (typeof message.content !== "object" || !Array.isArray(message.content) || message.content.length > 0);
    const hasToolCalls = Array.isArray(message.tool_calls) && message.tool_calls.length > 0;
    if (!hasContent && !hasToolCalls) message.content = "";
  }
}

// All system text merges into one first system message (empty strings drop);
// MiniMax-class upstreams reject anything else.
export function collapseSystemMessagesToHead(messages) {
  const systemChunks = [];
  const rest = [];
  for (const message of messages) {
    if (message.role === "system" && typeof message.content === "string") {
      if (message.content.trim().length > 0) systemChunks.push(message.content);
      continue;
    }
    rest.push(message);
  }
  if (systemChunks.length === 0) return rest;
  return [{ role: "system", content: systemChunks.join("\n\n") }, ...rest];
}
