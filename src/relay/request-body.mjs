import { StringDecoder } from "node:string_decoder";
import { imagePartToChat, toolImageBlocks } from "./responses-translate.mjs";

const MiB = 1024 * 1024;
const MAX_BODY = 32 * MiB;
// Responses replays local media on every turn. Allow more wire bytes, not
// four times the retained history. No other endpoint pays the larger limit.
const MAX_RESPONSES_WIRE = 128 * MiB;
const MAX_MEDIA_BYTES = 16 * MiB;
const MAX_PARTS_PER_KIND = 16;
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

// Only keep references to live media slots. Replacing a slot releases the
// old data URI, including during a chunked upload. Never cut a base64 string.
class MediaWindow {
  live = [];
  keptBytes = 0;
  totalBytes = 0;
  count = 0;
  omittedAudio = 0;

  constructor(compact) {
    this.compact = compact;
  }

  omit({ parts, index, kind, timed }, reason) {
    if (kind === "Audio") this.omittedAudio++;
    reason ??= this.compact ? "compaction" : timed ? "history media budget; re-read this window if needed" : "history media budget";
    parts[index] = { type: "input_text", text: `[${kind} omitted: ${reason}]` };
  }

  candidate(kind) {
    const same = this.live.filter(slot => slot.kind === kind);
    let slot = same[0];
    // Thin crowded older samples, leaving the opening and the recent half intact.
    // Untimed uploads and screenshots still age out in arrival order.
    if (!this.compact && slot?.timed && same.length >= 4) {
      let gap = Infinity;
      for (let i = 1; i < Math.floor(same.length / 2); i++) {
        if (!same[i].timed || !same[i + 1].timed) break;
        const span = same[i + 1].order - same[i - 1].order;
        if (span < gap) {
          slot = same[i];
          gap = span;
        }
      }
    }
    return slot;
  }

  evict(kind) {
    const slot = kind ? this.candidate(kind) : [this.candidate("Audio"), this.candidate("Image")]
      .filter(Boolean).sort((a, b) => a.order - b.order)[0];
    this.live.splice(this.live.indexOf(slot), 1);
    this.omit(slot);
    this.keptBytes -= slot.bytes;
  }

  accept(item) {
    const tool = item?.type === "function_call_output" || item?.type === "custom_tool_call_output";
    const parts = tool ? (Array.isArray(item.output) ? item.output : toolImageBlocks(item.output)) : item?.content;
    if (!Array.isArray(parts)) return;
    if (tool) item.output = parts;
    for (const index of parts.keys()) this.acceptPart(parts, index, tool);
  }

  acceptPart(parts, index, tool) {
    const part = parts[index];
    const audio = part?.type === "input_audio";
    if (!audio && part?.type !== "input_image" && part?.type !== "image_url" && !(tool && part?.type === "image")) return;
    const url = audio ? part.audio_url ?? part.input_audio?.data : imagePartToChat(part)?.image_url.url;
    if (typeof url !== "string" || !url) return;
    const bytes = Buffer.byteLength(url);
    this.count++;
    this.totalBytes += bytes;
    const kind = audio ? "Audio" : "Image";
    const label = tool && parts[index - 1];
    const timed = label?.type === "input_text" && (audio
      ? /^Audio: [\d.]+s to [\d.]+s$/.test(label.text) : /^Frame: [\d.]+s$/.test(label.text));
    const slot = { parts, index, bytes, kind, timed, order: this.count };
    if (bytes > MAX_MEDIA_BYTES && !this.compact) {
      this.omit(slot, `larger than ${MAX_MEDIA_BYTES / MiB} MiB encoded`);
      return;
    }
    if (this.compact) {
      this.omit(slot);
      return;
    }
    // Audio clips and stills have separate counts but share one byte budget.
    this.live.push(slot);
    this.keptBytes += bytes;
    if (this.live.filter(entry => entry.kind === kind).length > MAX_PARTS_PER_KIND) this.evict(kind);
    while (this.keptBytes > MAX_MEDIA_BYTES) this.evict();
  }

  finish(body, compact, wireBytes, logger) {
    if (compact) {
      this.compact = true;
      while (this.live.length) this.evict();
    }
    // A text-heavy history can leave less room than the normal image window.
    let retained = wireBytes - this.totalBytes + this.keptBytes;
    while (retained > MAX_BODY && this.live.length) {
      this.evict();
      retained = wireBytes - this.totalBytes + this.keptBytes;
    }
    checkSize(retained, MAX_BODY, "history");
    if (this.count) {
      const omitted = this.count - this.live.length;
      const level = !compact && omitted ? "warn" : "info";
      logger?.[level]?.(`Responses ${compact ? "compaction" : "turn"}: bytes=${wireBytes} media_bytes=${this.totalBytes} parts=${this.count} omitted=${omitted} retained_media_bytes=${this.keptBytes} omitted_audio=${this.omittedAudio} omitted_images=${omitted - this.omittedAudio}`);
    }
    return body;
  }
}

// Split input[] and its content[] / output[] arrays at element boundaries.
// JSON.parse validates each element and the remaining enclosing JSON. Escapes
// and decoder state span chunks; large images need not share one parse buffer.
class ResponsesReader {
  decoder = new StringDecoder("utf8");
  depth = 0;
  quoted = false;
  escape = false;
  pending = [];
  pendingBytes = 0;
  frames = [];
  fields = new Map();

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

  openArray() {
    const prefix = this.take();
    const key = /(?:\{|,)\s*"(input|output|content)"\s*:\s*$/.exec(prefix)?.[1];
    if (this.depth === 1 ? key !== "input" : key !== "content" && key !== "output") {
      this.append(prefix);
      return false;
    }
    if (this.fields.has(key)) throw new SyntaxError("duplicate array");
    const items = [];
    this.fields.set(key, items);
    this.frames.push({ prefix, key, items, fields: this.fields, depth: this.depth + 1 });
    this.fields = new Map();
    return true;
  }

  parseRecord(raw) {
    const record = JSON.parse(raw);
    for (const [key, items] of this.fields) {
      if (!Array.isArray(record?.[key]) || record[key].length) throw new SyntaxError("invalid array");
      record[key] = items;
    }
    return record;
  }

  endElement(frame, closing) {
    const raw = this.take();
    if (!closing || frame.items.length || raw.trim()) {
      const item = this.parseRecord(raw);
      frame.items.push(item);
      if (frame.key === "input") {
        if (!this.fields.has("content") && !this.fields.has("output")) this.images.accept(item);
      } else {
        this.images.acceptPart(frame.items, frame.items.length - 1, frame.key === "output");
      }
      this.fields.clear();
    }
    if (closing) {
      this.frames.pop();
      this.fields = frame.fields;
      this.append(frame.prefix + "[]");
    }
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
      const frame = this.frames.at(-1);
      if (ch === "[" && (this.depth === 1 || (this.depth === 3 && frame?.key === "input"))) {
        this.append(text.slice(start, i));
        start = this.openArray() ? i + 1 : i;
      } else if (frame && this.depth === frame.depth && (ch === "," || ch === "]")) {
        this.append(text.slice(start, i));
        this.endElement(frame, ch === "]");
        start = i + 1;
      }
      if (ch === "[" || ch === "{") this.depth++;
      if (ch === "]" || ch === "}") this.depth--;
    }
    this.append(text.slice(start));
  }

  finish() {
    if (this.frames.length) throw new SyntaxError("incomplete array");
    this.append(this.decoder.end());
    const body = this.parseRecord(this.take());
    if (!this.fields.has("input")) this.images.accept(body?.input);
    return body;
  }
}

// Stored turns were each within budget when first read. Apply the same
// window to their combined history, including during remote compaction.
export function limitResolvedHistory(body, compact, logger) {
  const images = new MediaWindow(compact);
  const bytes = Buffer.byteLength(JSON.stringify(body));
  for (const item of body.input) images.accept(item);
  try {
    return images.finish(body, compact, bytes, logger);
  } catch (error) {
    if (error instanceof BodyTooLargeError) logger?.warn?.(`413 responses reason=resolved_history limit=${MAX_BODY} bytes=${bytes} image_bytes=${images.totalBytes}`);
    throw error;
  }
}

export async function readRelayBody(req, logger, { compaction } = {}) {
  const responses = typeof compaction === "function";
  const limit = responses ? MAX_RESPONSES_WIRE : MAX_BODY;
  const declared = Number(req.headers["content-length"]);
  const images = responses ? new MediaWindow(compaction(null)) : null;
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
      const protocol = responses ? "responses" : req.url?.split("?")[0].endsWith("/v1/messages") ? "messages" : "chat";
      logger?.warn?.(`413 ${protocol} reason=${error.reason} limit=${error.limit} content_length=${Number.isFinite(declared) ? declared : "unknown"} bytes=${bytes} image_bytes=${images?.totalBytes ?? 0}`);
    }
    throw error;
  }
}
