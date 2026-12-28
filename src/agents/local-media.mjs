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
const maxFrames = 6;
const limits = { windowsHide: true, timeout: 24000, maxBuffer: 2 * 1024 * 1024 };
const tool = {
  name: "read_media",
  description: "Read WAV audio and optional video stills from the configured directory. For long files, check media_info first, read consecutive windows and note observations with timestamps before older media leaves history.",
  annotations: { readOnlyHint: true, openWorldHint: false },
  inputSchema: {
    type: "object", additionalProperties: false, required: ["path"], properties: {
      path: { type: "string", description: "Absolute path or path relative to the configured directory." },
      start: { type: "number", minimum: 0, default: 0 },
      seconds: clipSeconds,
      frames: { type: "integer", minimum: 0, maximum: maxFrames, default: 0, description: "Evenly spaced video stills starting at start (seconds)." },
      audio: { type: "boolean", default: true },
    },
  },
};
const infoTool = {
  name: "media_info",
  description: "Check local media duration in seconds, number of audio tracks and first video size [width, height] before read_media. Unknown duration or size is null.",
  annotations: tool.annotations,
  inputSchema: { type: "object", additionalProperties: false, required: ["path"], properties: { path: tool.inputSchema.properties.path } },
};

function mediaInput(path) {
  if (typeof path !== "string" || /^[\\/]{2}/.test(path) || path.replace(/^[A-Za-z]:[\\/]/, "").includes(":")) throw new Error();
  const file = realpathSync.native(resolve(root, path));
  const rel = relative(root, file);
  const format = formats.get(extname(file).toLowerCase());
  if (!format || isAbsolute(rel) || rel === ".." || rel.startsWith(`..${sep}`) || !statSync(file).isFile()) throw new Error();
  return ["-nostdin", "-hide_banner", "-protocol_whitelist", "file,pipe", "-f", format, "-i", file];
}

async function mediaInfo(input) {
  // Use the configured FFmpeg only. Stop at the input header; output streams repeat the track list.
  const { stderr } = await run(ffmpeg, [...input, "-map", "0:a?", "-map", "0:V?", "-t", "0", "-c", "copy", "-f", "null", "-"],
    limits);
  const header = stderr.split(/^(?:Stream mapping:|Output #)/m, 1)[0];
  const duration = /^  Duration: (\d+):(\d+):([\d.]+)/m.exec(header);
  const streams = header.match(/^\s*Stream #0:\d+.*$/gm) ?? [];
  const video = streams.find(line => line.includes(": Video:") && !line.includes("(attached pic)"));
  const size = video?.match(/, ([1-9]\d*)x([1-9]\d*)\b/);
  const text = JSON.stringify({
    durationSeconds: duration ? Number(duration[1]) * 3600 + Number(duration[2]) * 60 + Number(duration[3]) : null,
    audioTracks: streams.filter(line => line.includes(": Audio:")).length,
    videoSize: size ? [Number(size[1]), Number(size[2])] : null,
  });
  return { content: [{ type: "text", text }] };
}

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

function failure(text) {
  return { isError: true, content: [{ type: "text", text }] };
}

function diagnostic(error, track) {
  if (error.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") return { text: "FFmpeg output exceeded the buffer limit." };
  if (error.killed || error.code === "ETIMEDOUT") return { text: "FFmpeg timed out. Try fewer frames or a shorter window." };
  if (error.code === "ENOENT" || error.code === "EACCES") return { text: "Cannot start FFmpeg. Check its installation." };
  if (track && /matches no streams/i.test(error.stderr)) return { text: `No ${track} track.` };
  // Some FFmpeg versions exit nonzero instead of returning empty stdout at EOF.
  if (track === "video" && /before EOF/i.test(error.stderr)) return { text: "End of video." };
  return { text: "FFmpeg decode failed.", tryNextFrame: true };
}

async function readMedia(input, { start = 0, seconds = clipSeconds.default, frames = 0, audio = true }) {
  if (!Number.isFinite(seconds) || seconds < clipSeconds.minimum || seconds > clipSeconds.maximum) {
    const text = `Each clip must be ${clipSeconds.minimum} to ${clipSeconds.maximum} seconds long. For longer media, advance start by the previous clip length and read the next clip.`;
    return failure(text);
  }
  if (!Number.isFinite(start) || start < 0) return failure("start must be a non-negative time in seconds.");
  if (!Number.isInteger(frames) || frames < 0 || frames > maxFrames) return failure(`frames must be an integer from 0 to ${maxFrames}.`);
  if (typeof audio !== "boolean" || (!audio && !frames)) return failure("Set audio to true or request at least one frame with audio=false.");
  const deadline = Date.now() + limits.timeout;
  async function extract(time, args) {
    const timeout = deadline - Date.now();
    if (timeout < 1) throw Object.assign(new Error(), { code: "ETIMEDOUT" });
    const { stdout } = await run(ffmpeg, ["-v", "error", "-ss", String(time), ...input, ...args, "pipe:1"],
    { ...limits, timeout, encoding: "buffer" });
    return stdout;
  }
  const content = [];
  if (audio) {
    try {
      const pcm = await extract(start, ["-map", "0:a:0", "-t", String(seconds), "-ac", "1", "-ar", "16000", "-f", "s16le"]);
      if (!pcm.length) content.push({ type: "text", text: `End of audio at or before ${start}s.` });
      else content.push({ type: "text", text: `Audio: ${start}s to ${start + pcm.length / 32000}s` },
        { type: "audio", mimeType: "audio/wav", data: wav(pcm) });
    } catch (error) {
      content.push({ type: "text", text: `Audio: ${diagnostic(error, "audio").text}` });
    }
  }
  for (let i = 0; i < frames; i++) {
    const time = start + i * seconds / frames;
    const label = `Frame: ${time.toFixed(3)}s`;
    try {
      const frame = await extract(time, ["-map", "0:v:0", "-frames:v", "1", "-vf",
        "scale=960:960:force_original_aspect_ratio=decrease", "-c:v", "mjpeg", "-f", "image2pipe"]);
      if (!frame.length) {
        content.push({ type: "text", text: `${label}: end of video.` });
        break;
      }
      content.push({ type: "text", text: label },
        { type: "image", mimeType: "image/jpeg", data: frame.toString("base64") });
    } catch (error) {
      const { text, tryNextFrame } = diagnostic(error, "video");
      content.push({ type: "text", text: `${label}: ${text}` });
      if (!tryNextFrame || Date.now() >= deadline) break;
    }
  }
  return content.some(c => c.type !== "text") ? { content } : { isError: true, content };
}

async function handle({ method, params }) {
  switch (method) {
    case "initialize": return { protocolVersion: params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "anyswitch-media", version: "1.0.0" } };
    case "ping": return {};
    case "tools/list": return { tools: [tool, infoTool] };
    case "tools/call":
      if (params?.name !== tool.name && params?.name !== infoTool.name) break;
      let input;
      try { input = mediaInput(params.arguments?.path); }
      catch { return failure("Expected a supported local media file inside the permitted directory."); }
      try {
        return params.name === infoTool.name ? await mediaInfo(input) : await readMedia(input, params.arguments);
      } catch (error) { return failure(diagnostic(error).text); }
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
