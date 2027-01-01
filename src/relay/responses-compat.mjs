import { rejectionDiagnostics } from "../shared/request-rejection.mjs";

// Survives an object spread when a route binds a concrete model, but never
// appears on the wire. Native Chat callers retain their own contract.
export const FROM_RESPONSES = Symbol("translated Responses request");

const unsupported = /unsupported|not (?:allowed|supported|permitted|support)|unknown|unrecogni[sz]ed|unexpected|extra (?:fields?|inputs?)|cannot (?:specify|use)|不支持|未知/i;
const summaryField = /^(?:reasoning|reasoning[._]summary)$/i;
const promptCacheKeyField = /^prompt_cache_key$/i;
const singleSystem = /(?:only (?:one|a single)|at most one) system (?:message|prompt)|multiple system (?:messages|prompts) (?:are )?not (?:allowed|supported)|system (?:message|prompt)s? (?:must|can only|should|has to|is only).{0,50}(?:first|beginning|only one|start)|(?:系统消息|system 消息).{0,20}(?:只能|必须).{0,10}(?:首位|第一|开头|一条)/i;

function rejects({ param, message, code }, field) {
  return field.test(param) && (unsupported.test(message) || unsupported.test(code));
}

// Scan the history once, even with many instruction changes or attachments.
function collectBoundaries(value, used) {
  if (typeof value === "string") {
    for (const match of value.matchAll(/\[Instruction boundary: \d+\]/g)) used.add(match[0]);
  } else if (value && typeof value === "object") {
    for (const part of Object.values(value)) collectBoundaries(part, used);
  }
}

// Preserve instruction authority even on gateways with a single system slot.
// Stable boundaries keep the converted prefix identical across retries.
function scopedInstructions(messages) {
  const leading = [];
  const timeline = [];
  const used = new Set();
  collectBoundaries(messages, used);
  let boundary = 0;
  for (const message of messages) {
    if (message.role !== "system" || typeof message.content !== "string") {
      timeline.push(message);
      continue;
    }
    if (!timeline.length) leading.push(message.content);
    else {
      let marker;
      do { marker = `[Instruction boundary: ${boundary++}]`; } while (used.has(marker));
      leading.push(`Only from the following marker onward, not before it: ${marker}\n${message.content}`);
      timeline.push({ role: "user", content: marker });
    }
  }
  return [{ role: "system", content: leading.join("\n\n") }, ...timeline];
}

export function responsesFallback(body, detail, logger) {
  const errors = rejectionDiagnostics(detail);
  if (body.prompt_cache_key && errors.some(error => rejects(error, promptCacheKeyField))) {
    const { prompt_cache_key, ...retry } = body;
    logger?.warn?.("Upstream rejected prompt_cache_key; retrying without cache affinity");
    return retry;
  }
  // All remaining adjustments are specific to translated Chat requests.
  if (!body[FROM_RESPONSES]) return null;
  if (body.reasoning?.summary && errors.some(error => rejects(error, summaryField))) {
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
