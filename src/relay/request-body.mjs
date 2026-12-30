import { StringDecoder } from "node:string_decoder";
import { imagePartToChat, toolImageBlocks } from "./responses-translate.mjs";

// Above this size, parse one history element at a time instead of concatenating
// the entire upload. This selects a parser, not a request size limit.
const SMALL_BODY = 4 * 1024 * 1024;

class ResponsesMedia {
  bytes = 0;
  audio = 0;
  images = 0;

  constructor(compact) {
    this.compact = compact;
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
    this.bytes += Buffer.byteLength(url);
    if (audio) this.audio++;
    else this.images++;
    // Drop the data URI as soon as the part has been parsed, even when
    // the rest of the turn is still arriving.
    if (this.compact) {
      parts[index] = { type: "input_text", text: audio ? "[Audio omitted: compaction]" : "[Image omitted: compaction]" };
    }
  }

  scan(input) {
    for (const item of Array.isArray(input) ? input : [input]) this.accept(item);
  }

  log(logger, wireBytes) {
    const count = this.audio + this.images;
    if (!count) return;
    const compact = this.compact;
    logger?.info?.(`Responses ${compact ? "compaction" : "turn"}: bytes=${wireBytes} media_bytes=${this.bytes} parts=${count} omitted=${compact ? count : 0} retained_media_bytes=${compact ? 0 : this.bytes} omitted_audio=${compact ? this.audio : 0} omitted_images=${compact ? this.images : 0}`);
  }
}

// Stored turns are fresh copies when resolved. Only a compaction should
// replace their media, without changing the stored source.
export function compactHistory(input) {
  new ResponsesMedia(true).scan(input);
}

// Split input[] or messages[] and nested content[] / output[] at element boundaries.
// JSON.parse validates each element and the remaining enclosing JSON. Escapes
// and decoder state span chunks; large images need not share one parse buffer.
class RequestReader {
  decoder = new StringDecoder("utf8");
  depth = 0;
  quoted = false;
  escape = false;
  pending = [];
  frames = [];
  fields = new Map();

  constructor(media) {
    this.media = media;
    this.rootKey = media ? "input" : "messages";
  }

  append(text) {
    if (!text) return;
    this.pending.push(text);
  }

  take() {
    const text = this.pending.join("");
    this.pending = [];
    return text;
  }

  openArray() {
    const prefix = this.take();
    const key = /(?:\{|,)\s*"(input|messages|output|content)"\s*:\s*$/.exec(prefix)?.[1];
    const split = this.depth === 1 ? key === this.rootKey : key === "content" || (this.media && key === "output");
    if (!split) {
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
      if (frame.key === this.rootKey) {
        if (!this.fields.has("content") && !this.fields.has("output")) this.media?.accept(item);
      } else {
        this.media?.acceptPart(frame.items, frame.items.length - 1, frame.key === "output");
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
      if (ch === "[" && (this.depth === 1 || (this.depth === 3 && frame?.key === this.rootKey))) {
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
    if (!this.fields.has("input")) this.media?.scan(body?.input);
    return body;
  }
}

export async function readRelayBody(req, logger, { compaction } = {}) {
  const declared = Number(req.headers["content-length"]);
  const media = compaction ? new ResponsesMedia(compaction(null)) : null;
  let bytes = 0;
  let reader = null;
  const chunks = [];
  try {
    for await (const chunk of req.iterator({ destroyOnReturn: false })) {
      bytes += chunk.length;
      if (!reader && (declared > SMALL_BODY || bytes > SMALL_BODY)) {
        reader = new RequestReader(media);
        for (const buffered of chunks) reader.write(buffered);
        chunks.length = 0;
      }
      if (reader) reader.write(chunk);
      else chunks.push(chunk);
    }
    const body = reader ? reader.finish() : JSON.parse(Buffer.concat(chunks, bytes).toString("utf8"));
    if (media) {
      // Client metadata may follow input[] and only identify compaction at EOF.
      if (!reader) {
        media.compact = compaction(body);
        media.scan(body?.input);
      } else if (!media.compact && compaction(body)) {
        compactHistory(body?.input);
        media.compact = true;
      }
      media.log(logger, bytes);
    }
    return body;
  } catch (error) {
    req.resume();
    throw error;
  }
}
