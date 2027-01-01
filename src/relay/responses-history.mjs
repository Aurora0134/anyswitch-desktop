import { isPlainObject, nonEmptyString, flatToolName, canonicalJsonString, responseOutputText, responsesArgumentsToChat } from "./responses-common.mjs";

export function appendResponsesInput(input, messages) {
  if (typeof input === "string") {
    messages.push({ role: "user", content: input });
    return;
  }
  const items = Array.isArray(input) ? input : isPlainObject(input) ? [input] : [];
  const state = { pendingToolCalls: [], pendingReasoning: [] };
  for (const item of items) {
    if (isPlainObject(item)) appendResponsesItem(item, messages, state);
  }
  flushToolCalls(messages, state);
  flushReasoning(messages, state);
}

function appendResponsesItem(item, messages, state) {
  switch (item.type) {
    case "function_call": {
      const name = historyFunctionName(item);
      const callId = nonEmptyString(item.call_id) ? item.call_id : nonEmptyString(item.id) ? item.id : "";
      if (!name || !callId) return;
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
      flushToolCalls(messages, state);
      flushReasoning(messages, state);
      messages.push({ role: "tool", tool_call_id: callId, content: item.output });
      return;
    }
    case "reasoning": {
      const text = responsesReasoningText(item);
      if (nonEmptyString(text)) state.pendingReasoning.push(text);
      return;
    }
    default: {
      if (item.content === undefined) return;
      const role = responsesRoleToChatRole(item.role);
      if (item.content === null && role !== "assistant") return;
      flushToolCalls(messages, state);
      const message = { role, content: responsesContentToChatContent(item.content) };
      if (role === "assistant") {
        const reasoning = reasoningText(item.reasoning_content) || state.pendingReasoning.join("\n");
        if (reasoning) message.reasoning_content = reasoning;
        state.pendingReasoning = [];
      } else {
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

// Keep content blocks intact when the client marked a cache boundary.
function responsesContentToChatContent(content) {
  if (content === null || typeof content === "string") return content;
  if (!Array.isArray(content)) return content;
  const parts = [];
  let multipart = false;
  for (const part of content) {
    const before = parts.length;
    switch (part?.type ?? "") {
      case "input_text":
      case "output_text":
      case "text":
        if (nonEmptyString(part.text)) parts.push({ type: "text", text: part.text });
        break;
      case "refusal":
        if (nonEmptyString(part.refusal)) parts.push({ type: "text", text: part.refusal });
        break;
      case "file":
        if (isFilePart(part)) {
          parts.push(part);
          multipart = true;
        }
        break;
      case "input_image":
      case "image_url": {
        const image = imagePartToChat(part);
        if (image) {
          parts.push(image);
          multipart = true;
        } else {
          parts.push({ type: "text", text: "[Image unavailable]" });
        }
        break;
      }
      default:
        break;
    }
    if (part?.prompt_cache_breakpoint && parts.length > before) {
      parts[before] = { ...parts[before], prompt_cache_breakpoint: part.prompt_cache_breakpoint };
      multipart = true;
    }
  }
  if (!multipart) return parts.map((part) => part.text).join("\n");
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

function isFilePart(part) {
  return part?.type === "file" && (nonEmptyString(part.file?.file_id) || nonEmptyString(part.file?.file_data));
}

// Recognize serialized tool images for forwarding and compaction.
export function toolImageBlocks(output) {
  const blocks = toolOutputBlocks(output);
  return blocks.some(isToolPicture) ? blocks : null;
}

// Some tools return a JSON-encoded block (or the image URI alone). Only
// unwrap recognized attachments; ordinary strings stay byte-stable.
function toolOutputBlocks(output) {
  let decoded = output;
  if (typeof output === "string") {
    if (/^data:image\/[\w.+-]+;base64,[A-Za-z0-9+/=_-]+$/i.test(output)) {
      decoded = { type: "input_image", image_url: output };
    } else if (/^\s*[[{]/.test(output) && /"(?:input_image|image_url|image|file)"/.test(output)) {
      try { decoded = JSON.parse(output); } catch { /* plain tool text */ }
    }
  }
  return Array.isArray(decoded) ? decoded : [decoded];
}

function isPlainToolText(part) {
  return (part?.type === "input_text" || part?.type === "text" || part?.type === "output_text")
    && typeof part.text === "string" && Object.keys(part).length === 2;
}

function toolOutputContent(output) {
  if (Array.isArray(output) && output.length && output.every(isPlainToolText)) {
    return { text: output.map((part) => part.text).join("\n"), attachments: [] };
  }
  const blocks = toolOutputBlocks(output);
  const attachments = [];
  if (!blocks.some((part) => isToolPicture(part) || isFilePart(part))) {
    return { text: responseOutputText(output), attachments };
  }
  const texts = [];
  for (const part of blocks) {
    if (isFilePart(part)) {
      attachments.push(part);
    } else if (isToolPicture(part)) {
      const picture = imagePartToChat(part);
      if (picture) attachments.push(picture);
      else texts.push("[Image unavailable]");
    } else {
      texts.push(isPlainToolText(part) ? part.text : canonicalJsonString(part));
    }
  }
  const marker = attachments.some(isFilePart) ? "[Attachment result]" : "[Image result]";
  return { text: texts.join("\n") || marker, attachments };
}

function reasoningText(value) {
  if (typeof value === "string") return value.trim() ? value : "";
  if (!Array.isArray(value)) return "";
  return value
    .map((part) => typeof part === "string" ? part : part?.text ?? part?.reasoning_text ?? part?.content)
    .filter((text) => nonEmptyString(text) && text.trim())
    .join("\n\n");
}

function responsesReasoningText(item) {
  return reasoningText(item.summary)
    || reasoningText(item.reasoning_content)
    || reasoningText(item.reasoning)
    || reasoningText(item.reasoning?.content)
    || reasoningText(item.reasoning?.text)
    || reasoningText(item.reasoning?.summary)
    || reasoningText(item.content);
}

// Consecutive pending calls flush into a single assistant tool_calls message
// (merging into the previous assistant message when one is already there).
function flushToolCalls(messages, state) {
  if (state.pendingToolCalls.length === 0) return;
  const toolCalls = state.pendingToolCalls;
  state.pendingToolCalls = [];
  const last = messages[messages.length - 1];
  if (last?.role === "assistant") {
    last.tool_calls = toolCalls;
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

// Chat requires all results immediately after their assistant turn. Keep the
// calls in place and pull only their results forward, in arrival order. An id
// belongs to its most recent call and can consume just one result.
export function enforceToolCallPairing(messages) {
  const pending = new Map();
  const answered = new Set();
  const turns = [];
  for (const message of messages) {
    if (message.role === "tool") {
      const match = pending.get(message.tool_call_id);
      if (match) {
        match.results.push(message);
        answered.add(match.call);
        pending.delete(message.tool_call_id);
      } else {
        turns.push({ results: [message] });
      }
      continue;
    }
    const results = [];
    turns.push({ message, results });
    for (const call of message.tool_calls ?? []) pending.set(call.id, { call, results });
  }

  messages.length = 0;
  for (const { message, results } of turns) {
    if (message) messages.push(message);
    if (message?.tool_calls) {
      const kept = message.tool_calls.filter((call) => answered.has(call));
      const missing = message.tool_calls.filter((call) => !answered.has(call));
      if (kept.length === 0) delete message.tool_calls;
      else message.tool_calls = kept;
      const notes = missing
        .map((call) => `Function call without a recorded result (${call.id}): ${call.function.name} ${call.function.arguments}`)
        .join("\n");
      appendTextToAssistantMessage(message, notes);
    }
    if (results.length) appendToolResults(messages, results, !message);
  }
}

function appendToolResults(messages, results, orphan) {
  const parts = [];
  for (const result of results) {
    const callId = result.tool_call_id;
    const reference = callId ? ` (${callId})` : "";
    const { text, attachments } = toolOutputContent(result.content);
    if (orphan) {
      parts.push({ type: "text", text: `Function call output${reference}: ${text}` });
    } else {
      messages.push({ role: "tool", tool_call_id: callId, content: text });
    }
    if (attachments.length) {
      const label = attachments.some(isFilePart) ? "Attachments" : "Images";
      parts.push({ type: "text", text: `${label} from tool result${reference}:` });
      for (const part of attachments) parts.push(part);
    }
  }
  if (parts.length) messages.push({ role: "user", content: parts });
}

function appendTextToAssistantMessage(message, text) {
  if (!text) return;
  if (Array.isArray(message.content)) {
    message.content.push({ type: "text", text });
    return;
  }
  const existing = typeof message.content === "string" ? message.content : "";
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

// Only the initial instructions share a scope. Later instructions take effect
// at their original turn.
export function collapseSystemMessagesToHead(messages) {
  const systemChunks = [];
  const rest = [];
  for (const message of messages) {
    if (message.role === "system" && typeof message.content === "string") {
      if (!message.content.trim()) continue;
      if (rest.length === 0) {
        systemChunks.push(message.content);
        continue;
      }
    }
    rest.push(message);
  }
  if (systemChunks.length === 0) return rest;
  return [{ role: "system", content: systemChunks.join("\n\n") }, ...rest];
}
