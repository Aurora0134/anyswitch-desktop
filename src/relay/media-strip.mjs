// Image degrading for text-only routes (图片降级).
//
// The two relay exit points (handler.mjs attemptMessages /
// openai-handler.mjs attemptChatCompletion) call these when a request that
// carries images is headed to a model that cannot take them: every image_url
// part of messages[*].content is replaced by a text part carrying the fixed
// placeholder marker, and the request is sent anyway — a placeholder answer
// beats a dead turn.
//
// Pure transforms only (no IO, no logger): requestHasImages / stripImages.
// The note/stats pair at the bottom is the process-internal degradation
// ledger — one log per degraded request plus counters for a future
// panel surface — and is deliberately module-level so both relay handlers
// (anthropic / openai) share one process-wide count.

// The approved wire placeholder. It enters the conversation content, so the
// value is a user-facing contract.
export const UNSUPPORTED_IMAGE_MARKER = "[Unsupported Image]";

function isImagePart(part) {
  return part !== null && typeof part === "object" && part.type === "image_url";
}

/** Does any message carry an image_url content part? Chat shape only. */
export function requestHasImages(body) {
  const messages = Array.isArray(body?.messages) ? body.messages : [];
  for (const message of messages) {
    if (Array.isArray(message?.content) && message.content.some(isImagePart)) return true;
  }
  return false;
}

/**
 * Replace every image_url part with a text part carrying `marker`.
 *
 * Returns { body, count }: count is the number of parts replaced; body is a
 * new object (the input is never mutated) when count > 0, else the input
 * reference unchanged. After replacement, a content array left with a single
 * text part collapses to the plain string form — the same chat convention
 * protocol.mjs's convertContentToOpenAI applies. Idempotent by construction:
 * a stripped body carries no image_url parts, so a second call is a no-op.
 */
export function stripImages(body, marker = UNSUPPORTED_IMAGE_MARKER) {
  const messages = Array.isArray(body?.messages) ? body.messages : null;
  if (messages === null) return { body, count: 0 };

  let count = 0;
  let touched = false;
  const rewritten = messages.map((message) => {
    const content = Array.isArray(message?.content) ? message.content : null;
    if (content === null || !content.some(isImagePart)) return message;
    touched = true;
    const parts = content.map((part) =>
      isImagePart(part) ? { type: "text", text: marker } : part,
    );
    count += content.filter(isImagePart).length;
    const collapsed = parts.length === 1 && parts[0]?.type === "text" ? parts[0].text : parts;
    return { ...message, content: collapsed };
  });
  return touched ? { body: { ...body, messages: rewritten }, count } : { body, count };
}

// Only a real user image part may carry an inline image. In particular, JSON
// embedded in tool output or arguments is still TEXT to the upstream tokenizer.
// Sanitize at serialization time so retries and resumed streams use the same
// rule, without mutating the shared history or a failover candidate's input.
const INLINE_IMAGE = /data:image\\?\/[\w.+-]+(?:;[\w.+-]+=[\w.+-]+)*;base64,/gi;
const IMAGE_BYTES = /(\\?"(?:data|b64_json|base64)\\?"\s*:\s*\\?")[A-Za-z0-9+/_=-]+(?=\\?")/gi;
const IMAGE_HINT = /image\\?\/|"b64_json\\?"|"type\\?"\s*:\s*\\?"image\\?"/i;
const OMITTED_TEXT_IMAGE = "[Inline image omitted from text]";

function isEncodedImageField(parent, key) {
  return key === "b64_json" || ((key === "data" || key === "base64") &&
    (parent.type === "image" || /^image\//i.test(parent.media_type ?? parent.mimeType)));
}

function cleanImageText(value, depth = 0) {
  // Prefer the parsed object for nested tool envelopes: an image may also
  // carry metadata objects. Only reserialize when a field actually changed.
  if (depth < 4 && /^\s*[[{]/.test(value)) {
    try {
      let changed = false;
      const json = JSON.stringify(JSON.parse(value), function (key, child) {
        if (typeof child !== "string") return child;
        const clean = isEncodedImageField(this, key) ? OMITTED_TEXT_IMAGE
          : IMAGE_HINT.test(child) ? cleanImageText(child, depth + 1) : child;
        if (clean !== child) changed = true;
        return clean;
      });
      return changed ? json : value;
    } catch { /* Mixed text and embedded JSON use the scanner below. */ }
  }
  // Match base64 runs separately so a long payload does not build a regex
  // backtracking stack. Leave JSON closing quotes and their escapes intact.
  const run = /[A-Za-z0-9+/_=-]+|\\\/|(?:\r?\n|\\r\\n|\\n)(?=[A-Za-z0-9+/_-]{16})/y;
  let cursor = 0;
  let text = "";
  for (const match of value.matchAll(INLINE_IMAGE)) {
    const start = match.index + match[0].length;
    let end = start;
    run.lastIndex = end;
    while (run.test(value)) end = run.lastIndex;
    if (end === start) continue;
    text += value.slice(cursor, match.index) + OMITTED_TEXT_IMAGE;
    cursor = end;
  }
  if (cursor) value = text + value.slice(cursor);
  // Limit byte-field removal to the image object itself. A sibling tool
  // result with its own `data` field must survive, even in embedded JSON.
  if (value.includes("{")) {
    value = value.replace(/\{[^{}]*\}/g, (block) => {
      if (!/"(?:media_type|mimeType)\\?"\s*:\s*\\?"image\\?\/|"b64_json\\?"|"type\\?"\s*:\s*\\?"image\\?"/i.test(block)) return block;
      return block.replace(IMAGE_BYTES, `$1${OMITTED_TEXT_IMAGE}`);
    });
  }
  return value;
}

export function serializeChatRequest(body, logger = null) {
  const imageUrls = new WeakSet();
  let imageCount = 0;
  for (const message of Array.isArray(body.messages) ? body.messages : []) {
    if (message?.role !== "user" || !Array.isArray(message.content)) continue;
    for (const part of message.content) {
      if (isImagePart(part) && part.image_url && typeof part.image_url === "object") {
        imageUrls.add(part.image_url);
        imageCount++;
      }
    }
  }
  let removed = 0;
  const wire = JSON.stringify(body, function (key, value) {
    if (typeof value !== "string" || (key === "url" && imageUrls.has(this))) return value;
    if (isEncodedImageField(this, key)) {
      removed++;
      return OMITTED_TEXT_IMAGE;
    }
    if (!IMAGE_HINT.test(value)) return value;
    const safe = cleanImageText(value);
    if (safe !== value) removed++;
    return safe;
  });
  if (removed || imageCount) {
    const level = removed ? "warn" : "info";
    logger?.[level]?.(`Chat outbound: bytes=${Buffer.byteLength(wire)} images=${imageCount} sanitized_fields=${removed}`);
  }
  return wire;
}

// ---------- process-internal degradation ledger ----------
// 计数是进程级单例：两个 relay handler 共享同一份，重启清零（与 effort 的
// 渠道拉黑表同一生命周期哲学）。日志与计数同源，供将来面板浮出时呈现
// 「本次运行已为 N 个请求降级 M 张图」。

const ledger = { requests: 0, images: 0 };

/**
 * Count one degraded request and log at info for prediction or warn for fallback.
 */
export function noteImageFallback({ providerId, modelId, count, via, logger = null }) {
  ledger.requests += 1;
  ledger.images += count;
  const fallback = via === "fallback";
  const headline = fallback ? "图片降级（兜底）" : "图片降级（预判）";
  const tail = fallback
    ? "上游回报只支持文本，已将图片替换为占位标记，将重试一次"
    : "该模型只接受文本，已把图替换为占位标记后发送";
  logger?.[fallback ? "warn" : "info"]?.(
    `${headline}：渠道 "${providerId}" 的模型 "${modelId}" 本次请求 ${count} 张图片，${tail}`,
  );
}

/** Snapshot of the process counters (read-only copy). */
export function imageFallbackStats() {
  return { requests: ledger.requests, images: ledger.images };
}

/** Test seam: zero the process counters. */
export function resetImageFallbackStats() {
  ledger.requests = 0;
  ledger.images = 0;
}
