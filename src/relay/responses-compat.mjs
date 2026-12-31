import { randomUUID } from "node:crypto";

// Survives an object spread when a route binds a concrete model, but never
// appears on the wire. Native Chat callers retain their own contract.
export const FROM_RESPONSES = Symbol("translated Responses request");

const unsupported = /unsupported|not (?:allowed|supported|permitted)|unknown|unrecogni[sz]ed|unexpected|extra (?:fields?|inputs?)|cannot (?:specify|use)|不支持|未知/i;
const summaryField = /^(?:reasoning|reasoning[._]summary)$/i;
const promptCacheKeyField = /^prompt_cache_key$/i;
const singleSystem = /(?:only (?:one|a single)|at most one) system (?:message|prompt)|multiple system (?:messages|prompts) (?:are )?not (?:allowed|supported)|system (?:message|prompt)s? (?:must|can only|should|has to|is only).{0,50}(?:first|beginning|only one|start)|(?:系统消息|system 消息).{0,20}(?:只能|必须).{0,10}(?:首位|第一|开头|一条)/i;

// Only inspect validation diagnostics. A gateway may echo the whole input,
// including field names unrelated to the actual rejection.
function diagnostics(detail) {
  let data;
  try { data = JSON.parse(detail); } catch { return [{ message: detail }]; }
  const errors = data?.error ?? data?.detail ?? data;
  return (Array.isArray(errors) ? errors : [errors]).map(error => ({
    param: error?.param ?? (Array.isArray(error?.loc) ? error.loc.filter(key => key !== "body").join(".") : null),
    message: typeof error === "string" ? error : error?.message ?? error?.msg ?? "",
    code: error?.code,
  }));
}

function rejectsSummary({ message, param, code }) {
  if (!unsupported.test(message) && !unsupported.test(code)) return false;
  if (param) return summaryField.test(param);
  return /\breasoning[._]summary\b/i.test(message)
    || /(?:field|parameter|argument|key|property)\s*:?\s*['"`]?reasoning\b(?![.\w])/i.test(message)
    || /['"`]reasoning['"`]|\breasoning (?:is )?not (?:allowed|supported|permitted)/i.test(message);
}

function rejectsPromptCacheKey({ message, param, code }) {
  if (!unsupported.test(message) && !unsupported.test(code)) return false;
  if (param) return promptCacheKeyField.test(param);
  return /\bprompt_cache_key\b/i.test(message);
}

// Preserve instruction authority even on gateways with a single system
// slot. A unique marker records when each later instruction starts applying.
function scopedInstructions(messages) {
  const leading = [];
  const timeline = [];
  for (const message of messages) {
    if (message.role !== "system" || typeof message.content !== "string") {
      timeline.push(message);
      continue;
    }
    if (!timeline.length) leading.push(message.content);
    else {
      const marker = `[Instruction boundary: ${randomUUID()}]`;
      leading.push(`Only from the following marker onward, not before it: ${marker}\n${message.content}`);
      timeline.push({ role: "user", content: marker });
    }
  }
  return [{ role: "system", content: leading.join("\n\n") }, ...timeline];
}

export function responsesFallback(body, detail, logger) {
  if (!body[FROM_RESPONSES]) return null;
  const errors = diagnostics(detail);
  if (body.prompt_cache_key && errors.some(rejectsPromptCacheKey)) {
    const { prompt_cache_key, ...retry } = body;
    logger?.warn?.("Chat gateway rejected prompt_cache_key; retrying without cache affinity");
    return retry;
  }
  if (body.reasoning?.summary && errors.some(rejectsSummary)) {
    const { reasoning, ...retry } = body;
    logger?.warn?.("Chat gateway rejected reasoning.summary; using available summary output only");
    return retry;
  }
  if (errors.some(({ message }) => singleSystem.test(message)) && body.messages.some((m, i) => i && m.role === "system")
      && body.messages.every(m => m.role !== "system" || typeof m.content === "string")) {
    logger?.warn?.("Chat gateway requires one system message; marking later instruction boundaries");
    return { ...body, messages: scopedInstructions(body.messages) };
  }
  return null;
}
