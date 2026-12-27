import { StringDecoder } from "node:string_decoder";
import { toolImageBlocks } from "./responses-translate.mjs";

const MiB = 1024 * 1024;
const MAX_BODY = 32 * MiB;
// Responses replays local images on every turn. Allow more wire bytes, not
// four times the retained history. No other endpoint pays the larger limit.
const MAX_RESPONSES_WIRE = 128 * MiB;
const MAX_IMAGE_BYTES = 16 * MiB;
const MAX_IMAGES = 16;
const SMALL_BODY = 4 * MiB;

export class BodyTooLargeError extends Error {
  constructor(reason, limit) {
    super("request body too large");
    this.name = "BodyTooLargeError";
    this.reason = reason;
    this.limit = limit;
  }
}

function checkSize(bytes, limit, reason) {
  if (bytes > limit) throw new BodyTooLargeError(reason, limit);
}

// Only keep references to live image slots. Replacing a slot releases the
// old data URI, including during a chunked upload. Never cut a base64 string.
class ImageWindow {
  live = [];
  keptBytes = 0;
  totalBytes = 0;
  count = 0;

  constructor(compact) {
    this.compact = compact;
  }

  omit({ parts, index }) {
    parts[index] = { type: "input_text", text: this.compact
      ? "[Image omitted for compaction]" : "[Image omitted: history image budget]" };
  }

  omitOldest() {
    const slot = this.live.shift();
    this.omit(slot);
    this.keptBytes -= slot.bytes;
  }

  accept(item) {
    const tool = item?.type === "function_call_output" || item?.type === "custom_tool_call_output";
    const parts = tool ? toolImageBlocks(item.output) : item?.content;
    if (!Array.isArray(parts)) return;
    if (tool) item.output = parts;
    for (const [index, part] of parts.entries()) {
      if (part?.type !== "input_image" && part?.type !== "image_url" && !(tool && part?.type === "image")) continue;
      const source = part.source ?? part;
      const url = part.image_url?.url ?? part.image_url ?? source.url ?? source.data;
      const bytes = typeof url === "string" ? Buffer.byteLength(url) : 0;
      this.count++;
      this.totalBytes += bytes;
      const slot = { parts, index, bytes };
      if (this.compact || bytes > MAX_IMAGE_BYTES) {
        this.omit(slot);
        continue;
      }
      this.live.push(slot);
      this.keptBytes += bytes;
      while (this.live.length > MAX_IMAGES || this.keptBytes > MAX_IMAGE_BYTES) this.omitOldest();
    }
  }

  finish(body, compact, wireBytes, logger) {
    if (compact) {
      this.compact = true;
      while (this.live.length) this.omitOldest();
    }
    // A text-heavy history can leave less room than the normal image window.
    let retained = wireBytes - this.totalBytes + this.keptBytes;
    while (retained > MAX_BODY && this.live.length) {
      this.omitOldest();
      retained = wireBytes - this.totalBytes + this.keptBytes;
    }
    checkSize(retained, MAX_BODY, "history");
    if (this.count) {
      const omitted = this.count - this.live.length;
      const level = !compact && omitted ? "warn" : "info";
      logger?.[level]?.(`Responses ${compact ? "compaction" : "turn"}: bytes=${wireBytes} image_bytes=${this.totalBytes} images=${this.count} omitted=${omitted} retained_image_bytes=${this.keptBytes}`);
    }
    return body;
  }
}

// Split only the top-level Responses input array. JSON.parse still validates
// each complete item and the enclosing object. Never tokenize image bytes as
// JS characters one at a time, or concatenate the entire wire body as UTF-16.
class ResponsesReader {
  decoder = new StringDecoder("utf8");
  depth = 0;
  quoted = false;
  escape = false;
  pending = [];
  pendingBytes = 0;
  input = null;
  insideInput = false;
  envelope = "";

  constructor(images) { this.images = images; }

  append(text) {
    if (!text) return;
    this.pendingBytes += Buffer.byteLength(text);
    checkSize(this.pendingBytes, MAX_BODY, "item");
    this.pending.push(text);
  }

  take() {
    const text = this.pending.join("");
    this.pending = [];
    this.pendingBytes = 0;
    return text;
  }

  write(chunk) {
    const text = this.decoder.write(chunk);
    if (!text) return;
    const tokens = /["\\[\]{},]/g;
    if (this.escape) tokens.lastIndex = 1;
    this.escape = false;
    let start = 0;
    let match;
    while ((match = tokens.exec(text)) !== null) {
      const ch = match[0];
      const i = match.index;
      if (ch === '"') { this.quoted = !this.quoted; continue; }
      if (this.quoted) {
        if (ch === "\\") {
          if (tokens.lastIndex === text.length) this.escape = true;
          else tokens.lastIndex++;
        }
        continue;
      }
      if (ch === "[" && this.depth === 1 && this.input === null) {
        this.append(text.slice(start, i));
        start = i;
        const prefix = this.take();
        if (/(?:\{|,)\s*"input"\s*:\s*$/.test(prefix)) {
          this.envelope = prefix + "[]";
          this.input = [];
          this.insideInput = true;
          start = i + 1;
        } else {
          this.append(prefix);
        }
      } else if (this.insideInput && this.depth === 2 && (ch === "," || ch === "]")) {
        this.append(text.slice(start, i));
        const raw = this.take();
        if (ch !== "]" || this.input.length || raw.trim()) {
          const item = JSON.parse(raw);
          this.images.accept(item);
          this.input.push(item);
        }
        if (ch === "]") this.insideInput = false;
        start = i + 1;
      }
      if (ch === "[" || ch === "{") this.depth++;
      if (ch === "]" || ch === "}") this.depth--;
    }
    this.append(text.slice(start));
  }

  finish() {
    if (this.insideInput) throw new SyntaxError("incomplete input");
    this.append(this.decoder.end());
    const body = JSON.parse(this.envelope + this.take());
    if (this.input) {
      if (!Array.isArray(body.input) || body.input.length) throw new SyntaxError("invalid input array");
      body.input = this.input;
    } else {
      this.images.accept(body?.input);
    }
    return body;
  }
}

export async function readRelayBody(req, logger, { compaction } = {}) {
  const responses = typeof compaction === "function";
  const limit = responses ? MAX_RESPONSES_WIRE : MAX_BODY;
  const declared = Number(req.headers["content-length"]);
  const images = responses ? new ImageWindow(compaction(null)) : null;
  let bytes = 0;
  let reader = null;
  const chunks = [];
  try {
    checkSize(declared, limit, "content-length");
    for await (const chunk of req.iterator({ destroyOnReturn: false })) {
      bytes += chunk.length;
      checkSize(bytes, limit, "wire");
      if (responses && !reader && (declared > SMALL_BODY || bytes > SMALL_BODY)) {
        reader = new ResponsesReader(images);
        for (const buffered of chunks) reader.write(buffered);
        chunks.length = 0;
      }
      if (reader) reader.write(chunk);
      else chunks.push(chunk);
      if (reader) checkSize(bytes - images.totalBytes - reader.pendingBytes, MAX_BODY, "history");
    }
    const body = reader ? reader.finish() : JSON.parse(Buffer.concat(chunks, bytes).toString("utf8"));
    if (!responses) return body;
    if (!reader) {
      const items = Array.isArray(body?.input) ? body.input : [body?.input];
      for (const item of items) images.accept(item);
    }
    return images.finish(body, compaction(body), bytes, logger);
  } catch (error) {
    req.resume();
    if (error instanceof BodyTooLargeError) {
      logger?.warn?.(`413 ${responses ? "responses" : "messages/chat"} reason=${error.reason} limit=${error.limit} content_length=${Number.isFinite(declared) ? declared : "unknown"} bytes=${bytes} image_bytes=${images?.totalBytes ?? 0}`);
    }
    throw error;
  }
}
