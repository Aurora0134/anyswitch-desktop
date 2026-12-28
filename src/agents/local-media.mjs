// Optional stdio MCP server. Both the permitted directory and FFmpeg are explicit.
import { execFile } from "node:child_process";
import { realpathSync, statSync } from "node:fs";
import { extname, isAbsolute, relative, resolve, sep } from "node:path";
import { createInterface } from "node:readline";
import { promisify } from "node:util";

const run = promisify(execFile);
const [, , directory, ffmpeg] = process.argv;
if (!directory || !isAbsolute(directory) || !ffmpeg || !isAbsolute(ffmpeg)) {
  throw new Error("Expected absolute media directory and FFmpeg paths");
}
const root = realpathSync.native(directory);
const formats = new Map(Object.entries({
  ".wav": "wav", ".mp3": "mp3", ".ogg": "ogg", ".opus": "ogg", ".flac": "flac", ".m4a": "mov",
  ".aac": "aac", ".mp4": "mov", ".mov": "mov", ".mkv": "matroska", ".webm": "matroska",
}));
const clipSeconds = { type: "number", minimum: 0.1, maximum: 30, default: 10 };
const tool = {
  name: "read_media",
  description: "Read a local sound clip or video inside the configured directory. Returns actual WAV audio and optional stills to the model, without a separate file upload. Use consecutive windows for long files.",
  annotations: { readOnlyHint: true, openWorldHint: false },
  inputSchema: {
    type: "object", additionalProperties: false, required: ["path"], properties: {
      path: { type: "string", description: "Absolute path or path relative to the configured directory." },
      start: { type: "number", minimum: 0, default: 0 },
      seconds: clipSeconds,
      frames: { type: "integer", minimum: 0, maximum: 6, default: 0, description: "Evenly spaced video stills starting at start (seconds)." },
      audio: { type: "boolean", default: true },
    },
  },
};

function wav(pcm) {
  const header = Buffer.alloc(44);
  header.write("RIFF");
  header.writeUInt32LE(pcm.length + 36, 4);
  header.write("WAVEfmt ", 8);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(16000, 24);
  header.writeUInt32LE(32000, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write("data", 36);
  header.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([header, pcm]).toString("base64");
}

async function readMedia({ path, start = 0, seconds = clipSeconds.default, frames = 0, audio = true }) {
  if (typeof path !== "string" || /^[\\/]{2}/.test(path) || path.replace(/^[A-Za-z]:[\\/]/, "").includes(":")) throw new Error();
  if (!Number.isFinite(seconds) || seconds < clipSeconds.minimum || seconds > clipSeconds.maximum) {
    const text = `Each clip must be ${clipSeconds.minimum} to ${clipSeconds.maximum} seconds long. For longer media, advance start by the previous clip length and read the next clip.`;
    return { isError: true, content: [{ type: "text", text }] };
  }
  if (!Number.isFinite(start) || start < 0 ||
      !Number.isInteger(frames) || frames < 0 || frames > 6 || typeof audio !== "boolean" || (!audio && !frames)) throw new Error();
  const file = realpathSync.native(resolve(root, path));
  const rel = relative(root, file);
  const format = formats.get(extname(file).toLowerCase());
  if (!format || isAbsolute(rel) || rel === ".." || rel.startsWith(`..${sep}`) || !statSync(file).isFile()) throw new Error();
  const deadline = Date.now() + 24000;
  async function extract(time, args) {
    const timeout = deadline - Date.now();
    if (timeout < 1) throw new Error();
    const { stdout } = await run(ffmpeg, ["-nostdin", "-v", "error", "-protocol_whitelist", "file,pipe",
      "-f", format, "-ss", String(time), "-i", file, ...args, "pipe:1"],
    { windowsHide: true, timeout, maxBuffer: 2 * 1024 * 1024, encoding: "buffer" });
    return stdout;
  }
  const content = [];
  if (audio) {
    try {
      const pcm = await extract(start, ["-map", "0:a:0", "-t", String(seconds), "-ac", "1", "-ar", "16000", "-f", "s16le"]);
      if (!pcm.length) throw new Error();
      content.push({ type: "text", text: `Audio: ${start}s to ${start + pcm.length / 32000}s` },
        { type: "audio", mimeType: "audio/wav", data: wav(pcm) });
    } catch {
      if (!frames) throw new Error();
      content.push({ type: "text", text: "Audio unavailable in this window." });
    }
  }
  for (let i = 0; i < frames; i++) {
    const time = start + i * seconds / frames;
    const frame = await extract(time, ["-map", "0:v:0", "-frames:v", "1", "-vf",
      "scale=960:960:force_original_aspect_ratio=decrease", "-c:v", "mjpeg", "-f", "image2pipe"]);
    if (!frame.length) break;
    content.push({ type: "text", text: `Frame: ${time.toFixed(3)}s` },
      { type: "image", mimeType: "image/jpeg", data: frame.toString("base64") });
  }
  if (!content.some(c => c.type !== "text")) throw new Error();
  return { content };
}

async function handle({ method, params }) {
  switch (method) {
    case "initialize": return { protocolVersion: params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "anyswitch-media", version: "1.0.0" } };
    case "ping": return {};
    case "tools/list": return { tools: [tool] };
    case "tools/call":
      if (params?.name !== tool.name) break;
      try { return await readMedia(params.arguments); }
      catch { return { isError: true, content: [{ type: "text", text: "Cannot read media. Check the permitted directory, file format, time range and FFmpeg installation." }] }; }
  }
  return null;
}

for await (const line of createInterface({ input: process.stdin })) {
  const reply = { jsonrpc: "2.0", id: null };
  try {
    const request = JSON.parse(line);
    if (request.id == null) continue;
    reply.id = request.id;
    const result = await handle(request);
    if (result) reply.result = result;
    else reply.error = { code: -32601, message: "Unknown method or tool" };
  } catch {
    reply.error = { code: -32700, message: "Invalid request" };
  }
  process.stdout.write(JSON.stringify(reply) + "\n");
}
