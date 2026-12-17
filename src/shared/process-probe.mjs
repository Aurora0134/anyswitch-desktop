import { spawn, spawnSync } from "node:child_process";

const PS_QUERY_TIMEOUT_MS = 5000;

// Inconclusive probes must never trigger terminal shutdown.
export function probePidLiveness(pid, deps = {}) {
  if (!Number.isInteger(pid) || pid <= 0) return "dead";
  const nativeProbe = deps.nativeProbe ?? nativeLivenessProbe;
  const crossCheck = deps.crossCheck ?? tasklistLivenessProbe;
  const verdict = nativeProbe(pid);
  if (verdict === "alive" || verdict === "dead") return verdict;
  return crossCheck(pid);
}

// process.kill(pid, 0) delivers no signal — it only asks the kernel whether
// the process can be opened. EPERM means it exists but belongs to someone we
// may not signal, which is still alive. Anything else is a libuv error we do
// not model, and therefore inconclusive rather than death.
function nativeLivenessProbe(pid) {
  try {
    process.kill(pid, 0);
    return "alive";
  } catch (error) {
    if (error?.code === "ESRCH") return "dead";
    if (error?.code === "EPERM") return "alive";
    return "unknown";
  }
}

// Cross-check for the rare native verdict we could not interpret. The failure
// contract is the whole point: a timeout, a spawn error or a non-zero exit
// leaves the output unreadable, and unreadable output proves NOTHING — that is
// "unknown", never "dead".
function tasklistLivenessProbe(pid) {
  try {
    const r = spawnSync("tasklist", ["/FI", `PID eq ${pid}`, "/FO", "CSV", "/NH"], {
      windowsHide: true,
      timeout: 2000,
    });
    if (r.error || r.status !== 0 || !r.stdout) return "unknown";
    const out = r.stdout.toString();
    // tasklist prints a CSV row containing the pid in quotes when it exists.
    return new RegExp(`"${pid}"`).test(out) ? "alive" : "dead";
  } catch {
    return "unknown";
  }
}

export function getProcessCommandLineAsync(pid, deps = {}) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return Promise.resolve(null);
  const spawnFn = deps.spawn ?? spawn;
  return new Promise((resolve) => {
    let child;
    try {
      child = spawnFn(
        "powershell.exe",
        [
          "-NoProfile",
          "-NonInteractive",
          "-Command",
          `Get-CimInstance Win32_Process -Filter "ProcessId = ${pid}" | Select-Object -ExpandProperty CommandLine`,
        ],
        { windowsHide: true },
      );
    } catch {
      resolve(null);
      return;
    }
    let settled = false;
    const finish = (line) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(line);
    };
    const timer = setTimeout(() => {
      try { child.kill(); } catch { /* already gone */ }
      finish(null);
    }, PS_QUERY_TIMEOUT_MS);
    let out = "";
    child.stdout?.setEncoding("utf8");
    child.stdout?.on("data", (chunk) => { out += chunk; });
    child.on("error", () => finish(null));
    child.on("close", (code) => {
      if (code !== 0) return finish(null);
      const line = out.trim();
      finish(line.length > 0 ? line : null);
    });
  });
}
