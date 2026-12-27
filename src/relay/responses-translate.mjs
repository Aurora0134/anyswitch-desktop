// OpenAI Responses API <-> Chat Completions API translation, both directions.
// Pure state machines. No IO, no network.

import { isPlainObject, nonEmptyString, instructionText } from "./responses-common.mjs";
import { appendResponsesInput, enforceToolCallPairing, ensureToolCallReasoningContent, normalizeChatMessages, collapseSystemMessagesToHead } from "./responses-history.mjs";
import { responsesToolToChatTools, responsesToolChoiceToChat } from "./responses-tools.mjs";
export { imagePartToChat, toolImageBlocks } from "./responses-history.mjs";
export { responseIdFromChatId, chatUsageToResponsesUsage, splitLeadingThinkBlock, translateChatResponse, ResponsesSseTranslator } from "./responses-output.mjs";

// Chat Completions fields a Responses request is allowed to carry straight
// through.
const EXTRA_CHAT_PASSTHROUGH_FIELDS = [
  "frequency_penalty",
  "logit_bias",
  "logprobs",
  "metadata",
  "n",
  "presence_penalty",
  "response_format",
  "seed",
  "service_tier",
  "stop",
  "stream_options",
  "top_logprobs",
  "user",
];

// codex's effort vocabulary onto the library's EFFORT_LEVELS_ORDER (see
// effort-catalog.mjs): "none" is the library's "off"; ultra now has a
// library level (GPT-class upstreams take it natively) and passes through
// as-is; "persistent" is codex-only with no library level and still folds
// down to "max".
const CODEX_EFFORT_FOLD = { none: "off", persistent: "max" };

// ── request side: Responses request body -> chat/completions body ──────────

export function translateResponsesRequest(body) {
  const result = {};
  if (body === null || typeof body !== "object") return result;
  if (body.model !== undefined) result.model = body.model;

  const messages = [];
  const instructions = instructionText(body.instructions);
  if (instructions.length > 0) {
    messages.push({ role: "system", content: instructions });
  }
  appendResponsesInput(body.input, messages);
  enforceToolCallPairing(messages);
  ensureToolCallReasoningContent(messages);
  normalizeChatMessages(messages);
  result.messages = collapseSystemMessagesToHead(messages);

  if (body.max_output_tokens !== undefined) result.max_tokens = body.max_output_tokens;
  if (body.max_tokens !== undefined) result.max_tokens = body.max_tokens;
  if (body.max_completion_tokens !== undefined) result.max_completion_tokens = body.max_completion_tokens;

  for (const key of ["temperature", "top_p", "stream"]) {
    if (body[key] !== undefined) result[key] = body[key];
  }
  if (body.stream === true) {
    // usage rides the terminal stream chunk; codex parses completed without
    // it as a hard failure.
    result.stream_options = { ...(isPlainObject(body.stream_options) ? body.stream_options : {}), include_usage: true };
  }

  // codex's reasoning.effort maps onto the relay's own reasoning_effort
  // mechanism (effort-injection.mjs): a present field reads as client-chosen
  // there (never overridden), and that path's 400/422 rejection retry strips
  // the field for upstreams that reject it — which is what folds levels like
  // minimal/off away for upstreams that cannot take them.
  const effort = body.reasoning?.effort;
  if (nonEmptyString(effort)) {
    result.reasoning_effort = CODEX_EFFORT_FOLD[effort] ?? effort;
  }

  let hasChatTools = false;
  if (Array.isArray(body.tools)) {
    const converted = [];
    for (const tool of body.tools) converted.push(...responsesToolToChatTools(tool));
    if (converted.length > 0) {
      result.tools = converted;
      hasChatTools = true;
    }
  }
  if (hasChatTools) {
    const toolChoice = responsesToolChoiceToChat(body.tool_choice);
    if (toolChoice !== undefined) result.tool_choice = toolChoice;
    if (body.parallel_tool_calls !== undefined) result.parallel_tool_calls = body.parallel_tool_calls;
  }

  for (const key of EXTRA_CHAT_PASSTHROUGH_FIELDS) {
    if (key === "stream_options" && result.stream_options !== undefined) continue;
    if (body[key] !== undefined) result[key] = body[key];
  }

  return result;
}
