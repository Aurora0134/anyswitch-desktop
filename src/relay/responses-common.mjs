import { createHash } from "node:crypto";

// Only fixed, client-safe descriptions belong in validation errors. Never
// include the input, opaque state, tool arguments or attachment contents.
export class ResponsesRequestError extends Error {
  constructor(message, param) {
    super(message);
    this.name = "ResponsesRequestError";
    this.param = param;
  }
}

export function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

// For parsed JSON the unescaped string values alone give a lower bound.
// Stop as soon as it is conclusive, without serializing the history.
export function exceedsStringBudget(value, bytes) {
  const pending = [[value].values()];
  while (pending.length) {
    const { value: part, done } = pending.at(-1).next();
    if (done) {
      pending.pop();
    } else if (typeof part === "string") {
      bytes -= Buffer.byteLength(part);
      if (bytes < 0) return true;
    } else if (part && typeof part === "object") {
      const children = Array.isArray(part) ? part : Object.values(part);
      pending.push(children.values());
    }
  }
  return false;
}

export function nonEmptyString(value) {
  return typeof value === "string" && value.length > 0;
}

// Codex uses its session id as prompt_cache_key. Upstream cache affinity needs
// a stable value, while the relay must not disclose that local id verbatim.
export function upstreamPromptCacheKey(value) {
  return nonEmptyString(value) ? createHash("sha256").update(value).digest("hex") : null;
}

export function flatToolName(namespace, name) {
  return namespace ? `${namespace}__${name}` : name;
}

// JSON.stringify, deliberately NOT canonical: object keys keep insertion
// order. Good enough here because every
// call site only needs a re-parseable text form — tool-output text and
// function.arguments — and none compares serialized bytes or key positions.
export function canonicalJsonString(value) {
  return JSON.stringify(value);
}

export function responseOutputText(value) {
  if (typeof value === "string") return value;
  if (value === null || value === undefined) return "";
  return canonicalJsonString(value);
}

export function instructionText(value) {
  if (typeof value === "string") return value;
  if (Array.isArray(value)) {
    return value
      .map((part) => (typeof part === "string" ? part : part?.text))
      .filter(nonEmptyString)
      .join("\n\n");
  }
  return typeof value === "string" ? value : "";
}

// A history tool_call's `arguments` must be a JSON object string. Non-object
// payloads wrap as {"input": ...} so no information is lost.
export function responsesArgumentsToChat(value) {
  if (typeof value === "string") return normalizeArgumentsString(value);
  if (isPlainObject(value)) return canonicalJsonString(value);
  if (value === null || value === undefined) return "{}";
  return canonicalJsonString({ input: value });
}

function normalizeArgumentsString(text) {
  const trimmed = text.trim();
  if (trimmed.length === 0) return "{}";
  try {
    const parsed = JSON.parse(trimmed);
    if (isPlainObject(parsed)) return trimmed;
    return canonicalJsonString({ input: parsed });
  } catch {
    return canonicalJsonString({ input: text });
  }
}
