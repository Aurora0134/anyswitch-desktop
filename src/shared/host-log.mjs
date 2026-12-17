import { statSync, renameSync, existsSync, unlinkSync, appendFileSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";

const LOG_ROTATE_THRESHOLD_BYTES = 5 * 1024 * 1024;
// Startup-only log rotation: once the host log crosses the threshold, rename
// it to .old (overwriting the previous .old). Never rotate while running —
// this process holds the write handle open and a Windows rename would fail.
export function rotateLogIfNeeded(logPath, thresholdBytes = LOG_ROTATE_THRESHOLD_BYTES) {
  let size;
  try {
    size = statSync(logPath).size;
  } catch {
    return false; // no log yet — nothing to rotate
  }
  if (size <= thresholdBytes) return false;
  const oldPath = `${logPath}.old`;
  try {
    if (existsSync(oldPath)) unlinkSync(oldPath);
  } catch {
    /* previous .old locked; the rename below surfaces that */
  }
  try {
    renameSync(logPath, oldPath);
    return true;
  } catch {
    return false; // rotation must never block startup
  }
}

// Tee stderr into the log file so service operations and failures leave a
// trace even though the process is windowless (its stderr goes nowhere else).
// logger's sink already writes to process.stderr; this layers a file capture
// underneath without changing that path. Returns a restore function — only
// tests use it; the resident host keeps the tee for its whole lifetime.
export function teeStderrToFile(logPath) {
  mkdirSync(dirname(logPath), { recursive: true });
  const origWrite = process.stderr.write.bind(process.stderr);
  process.stderr.write = (chunk, encoding, callback) => {
    try {
      appendFileSync(logPath, chunk, typeof encoding === "string" ? encoding : "utf8");
    } catch {
      /* the log file must never block stderr */
    }
    return origWrite(chunk, encoding, callback);
  };
  return () => {
    process.stderr.write = origWrite;
  };
}
