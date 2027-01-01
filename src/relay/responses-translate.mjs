// OpenAI Responses API <-> Chat Completions API translation, both directions.
// Pure state machines. No IO, no network.

import { isPlainObject, nonEmptyString, instructionText, upstreamPromptCacheKey, ResponsesRequestError } from "./responses-common.mjs";
import { appendResponsesInput, enforceToolCallPairing, ensureToolCallReasoningContent, normalizeChatMessages, collapseSystemMessagesToHead } from "./responses-history.mjs";
import { prepareResponseTools } from "./responses-tools.mjs";
import { prepareResponseInput } from "./responses-input.mjs";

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
  "prompt_cache_options",
  "prompt_cache_retention",
  "response_format",
  "seed",
  "service_tier",
  "stop",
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

function chatResponseFormat(format) {
  if (format?.type === "text" || format?.type === "json_object") return { type: format.type };
  if (format?.type === "json_schema" && nonEmptyString(format.name) && isPlainObject(format.schema)) {
    const { name, description, strict, schema } = format;
    const json_schema = { name, schema };
    if (description != null) json_schema.description = description;
    if (strict != null) json_schema.strict = strict;
    return { type: "json_schema", json_schema };
  }
  throw new ResponsesRequestError("Expected text, json_object, or json_schema with a name and schema.", "text.format");
}

export function translateResponsesRequest(body) {
  const result = {};
  if (body === null || typeof body !== "object") return result;
  if (body.previous_response_id != null) {
    throw new ResponsesRequestError("Previous response unavailable. Resend the full history.", "previous_response_id");
  }
  if (body.model !== undefined) result.model = body.model;
  const promptCacheKey = upstreamPromptCacheKey(body.prompt_cache_key);
  if (promptCacheKey !== null) result.prompt_cache_key = promptCacheKey;

  const messages = [];
  const instructions = instructionText(body.instructions);
  if (instructions.length > 0) {
    messages.push({ role: "system", content: instructions });
  }
  const { tools, toolChoice, input } = prepareResponseTools(body);
  appendResponsesInput(prepareResponseInput(input), messages);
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
  if (body.stream === true || isPlainObject(body.stream_options)) {
    const options = isPlainObject(body.stream_options) ? { ...body.stream_options } : {};
    delete options.reasoning_summary_delivery; // Responses-only; strict Chat gateways reject it.
    if (body.stream === true) options.include_usage = true;
    if (Object.keys(options).length) result.stream_options = options;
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

  // Chat has no standard summary parameter. Pass explicit preferences to
  // compatible gateways; 'none' is enforced by the output translator.
  const summary = body.reasoning?.summary ?? body.reasoning?.generate_summary;
  if (summary != null && summary !== "none") {
    if (!["auto", "concise", "detailed"].includes(summary)) {
      throw new ResponsesRequestError("Expected auto, concise, detailed or none.", "reasoning.summary");
    }
    result.reasoning = { summary };
  }

  if (tools.length) {
    result.tools = tools;
    if (toolChoice !== undefined) result.tool_choice = toolChoice;
    if (body.parallel_tool_calls !== undefined) result.parallel_tool_calls = body.parallel_tool_calls;
  }

  for (const key of EXTRA_CHAT_PASSTHROUGH_FIELDS) {
    if (body[key] !== undefined) result[key] = body[key];
  }

  if (body.text?.format != null) result.response_format = chatResponseFormat(body.text.format);
  return result;
}
