// Anyswitch Desktop DPAPI bridge.
//
// Wraps dpapi.ps1. Nothing is cached, nothing is logged, and error messages
// never carry the payload, the provider entropy or the underlying PowerShell
// error text.
//
// Buffer ownership contract:
//   - This bridge zeroes every buffer IT allocates (the encoded request, all
//     stdout/stderr chunks, the decoded response on failure) on every exit path,
//     including timeout, spawn failure and non-zero exit.
//   - The caller OWNS the buffer it passes in and the buffer it receives back,
//     and must zero both itself. The input is deliberately left intact because
//     callers can reuse it after the call to verify a round-trip.

import { spawn } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

// root 指仓根（dpapi.mjs 位于 src/ops/）：dpapi.ps1 仍在仓根。
const root = dirname(dirname(dirname(fileURLToPath(import.meta.url))));
const powershell = join(
  process.env.SystemRoot ?? "C:\\Windows",
  "System32",
  "WindowsPowerShell",
  "v1.0",
  "powershell.exe",
);

const PROVIDER_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const MAX_OUTPUT_BYTES = 131072;

// Stable machine-readable fault codes. The messages below are already free of
// payload and provider entropy, but a caller that must CLASSIFY a failure cannot
// parse prose without coupling to its exact wording — and the categories lead to
// different remedies ("the helper never started" is a policy/permission problem;
// "the helper timed out" is a load problem). The code carries the category, the
// message stays human-readable, and neither ever carries the secret.
export const DPAPI_CODES = Object.freeze({
  TIMEOUT: "DPAPI_TIMEOUT",
  SPAWN_FAILED: "DPAPI_SPAWN_FAILED",
  FAILED: "DPAPI_FAILED",
  BAD_RESPONSE: "DPAPI_BAD_RESPONSE",
  OUTPUT_LIMIT: "DPAPI_OUTPUT_LIMIT",
});

function dpapiError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

// Mirrors the ps1 ValidatePattern so a bad id fails before a process is spawned.
export function assertProviderId(providerId) {
  if (typeof providerId !== "string" || !PROVIDER_ID.test(providerId)) {
    throw new Error("invalid provider id for a DPAPI operation");
  }
  return providerId;
}

function minimalEnvironment() {
  const environment = {};
  for (const key of ["SystemRoot", "WINDIR", "LOCALAPPDATA", "APPDATA", "TEMP", "TMP", "PATH"]) {
    if (process.env[key]) environment[key] = process.env[key];
  }
  return environment;
}

function run(args, input, timeoutMs) {
  return new Promise((resolve, reject) => {
    const child = spawn(
      powershell,
      // Bypass is process-scoped and load-bearing: the app directory may carry
      // a Low integrity label, which makes policy treat dpapi.ps1 as an
      // Internet-zone script whose run prompt -NonInteractive can never
      // answer (AuthorizationManager UnauthorizedAccess). Machine policy or
      // label changes must not be load-bearing for credential access.
      ["-NoLogo", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", join(root, "dpapi.ps1"), ...args],
      { env: minimalEnvironment(), shell: false, windowsHide: true, stdio: ["pipe", "pipe", "pipe"] },
    );

    const output = [];
    let size = 0;
    let settled = false;

    const timer = setTimeout(() => finish(dpapiError(DPAPI_CODES.TIMEOUT, "DPAPI operation timed out")), timeoutMs);

    function wipe() {
      input?.fill?.(0);
      for (const chunk of output) chunk.fill(0);
      output.length = 0;
    }

    function finish(error, value) {
      if (settled) {
        value?.fill?.(0);
        return;
      }
      settled = true;
      clearTimeout(timer);
      if (error) {
        wipe();
        try {
          child.kill();
        } catch {
          // already gone
        }
        reject(error);
        return;
      }
      for (const chunk of output) chunk.fill(0);
      output.length = 0;
      resolve(value);
    }

    child.stdout.on("data", (chunk) => {
      // Once settled (success, timeout, spawn error or size overflow) the output
      // buffer has already been wiped. A late chunk buffered before the child was
      // killed must be zeroed here and dropped, or it would linger unwiped: the
      // close handler returns early when settled and never sees it.
      if (settled) {
        chunk.fill(0);
        return;
      }
      size += chunk.length;
      if (size > MAX_OUTPUT_BYTES) {
        chunk.fill(0);
        finish(dpapiError(DPAPI_CODES.OUTPUT_LIMIT, "DPAPI output exceeded the limit"));
        return;
      }
      output.push(chunk);
    });
    // Never surface stderr text: it could echo payload fragments.
    child.stderr?.on("data", (chunk) => chunk.fill(0));
    child.on("error", () => finish(dpapiError(DPAPI_CODES.SPAWN_FAILED, "DPAPI helper could not start")));
    child.on("close", (code) => {
      if (settled) return;
      const combined = Buffer.concat(output);
      if (code !== 0) {
        combined.fill(0);
        finish(dpapiError(DPAPI_CODES.FAILED, "DPAPI operation failed"));
        return;
      }
      finish(null, combined);
    });

    child.stdin.on("error", () => {});
    child.stdin.end(input);
  });
}

function decodeResponse(buffer) {
  try {
    const parsed = JSON.parse(buffer.toString("utf8"));
    if (parsed?.ok !== true || typeof parsed.payloadBase64 !== "string") throw new Error();
    return Buffer.from(parsed.payloadBase64, "base64");
  } catch {
    throw dpapiError(DPAPI_CODES.BAD_RESPONSE, "DPAPI returned an invalid response");
  } finally {
    buffer.fill(0);
  }
}

async function transform(operation, providerId, payload, timeoutMs) {
  assertProviderId(providerId);
  const request = Buffer.from(
    JSON.stringify({ payloadBase64: payload.toString("base64") }),
    "utf8",
  );
  try {
    return decodeResponse(
      await run(
        ["-Operation", operation, "-ProviderId", providerId],
        request,
        timeoutMs,
      ),
    );
  } finally {
    request.fill(0);
  }
}

// The caller owns `plaintext` and must zero it; see the ownership contract at
// the top of this file.
export function protect(plaintext, providerId, { timeoutMs = 30000 } = {}) {
  return transform("protect", providerId, plaintext, timeoutMs);
}

// The caller owns `ciphertext` and the returned plaintext, and must zero both.
export function unprotect(ciphertext, providerId, { timeoutMs = 30000 } = {}) {
  return transform("unprotect", providerId, ciphertext, timeoutMs);
}
