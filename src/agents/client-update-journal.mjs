// Client update jobs outlive the panel. The record lives next to the panel's
// other data, and the install itself runs in a detached process: closing or
// restarting the panel must not kill an install halfway through a global
// package directory.
import { mkdirSync, readdirSync, readFileSync } from "node:fs";
import { spawn, execFile } from "node:child_process";
import { join, isAbsolute, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { atomicWriteFile, withFileLock } from "../store/atomic-write.mjs";
import { clientLifecycleLegs } from "./client-lifecycle.mjs";
import { compareVersions, parseVersion } from "../ops/version-check.mjs";

const RUN_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function clientUpdateJournalDir(root) {
  return join(root, "client-updates");
}

export function readClientUpdateRun(dir, runId) {
  if (!RUN_ID.test(String(runId ?? ""))) return null;
  try {
    const parsed = JSON.parse(readFileSync(join(dir, `${runId}.json`), "utf8"));
    if (parsed?.runId !== runId || (parsed.state !== "running" && parsed.state !== "done")) return null;
    return parsed;
  } catch {
    return null;
  }
}

export function listClientUpdateRuns(dir) {
  let names;
  try { names = readdirSync(dir); } catch { return []; }
  return names
    .filter((name) => name.endsWith(".json"))
    .map((name) => readClientUpdateRun(dir, name.slice(0, -".json".length)))
    .filter(Boolean);
}

export function writeClientUpdateRun(dir, run) {
  mkdirSync(dir, { recursive: true });
  atomicWriteFile(join(dir, `${run.runId}.json`), `${JSON.stringify(run)}\n`);
}

// A record that still says "running" after its process is gone is a crash,
// not an install that is still going. The lock for that client has to come
// off, or the next update of the same client is refused forever.
export function reapDeadClientUpdateRuns(dir, alive, now = () => new Date().toISOString()) {
  for (const run of listClientUpdateRuns(dir)) {
    if (run.state !== "running") continue;
    if (Number.isInteger(run.workerPid) && run.workerPid > 0 && alive(run.workerPid)) continue;
    writeClientUpdateRun(dir, {
      ...run,
      state: "done",
      finishedAt: now(),
      result: { outcome: "failed", message: "更新中断，请重新检测" },
    });
  }
}

export function runningClientUpdate(dir, clientId) {
  return listClientUpdateRuns(dir).find((run) => run.state === "running" && run.clientId === clientId) ?? null;
}

export function clientUpdateStatus(run) {
  const payload = {
    ok: true,
    runId: run.runId,
    clientId: run.clientId,
    action: run.action,
    form: run.form ?? "cli", edition: run.edition ?? null,
    state: run.state,
    startedAt: run.startedAt,
  };
  if (run.state === "done") {
    const { reason, ...result } = run.result ?? {};
    Object.assign(payload, { finishedAt: run.finishedAt }, result);
  }
  return payload;
}

function processAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

// The worker is detached and its pipes are dropped, so the panel exiting
// does not take the install with it. Returns the worker pid.
export function spawnClientUpdateWorker({
  runId,
  journalDir,
  spawnFn = spawn,
  execPath = process.execPath,
  workerPath = fileURLToPath(new URL("./client-update-worker.mjs", import.meta.url)),
} = {}) {
  const child = spawnFn(execPath, [workerPath, runId, journalDir], {
    detached: true,
    windowsHide: true,
    stdio: "ignore",
    shell: false,
  });
  child.once?.("error", () => {}); // asynchronous spawn failure is reaped via the journal
  child.unref?.();
  return child.pid;
}

// A single registration lock covers both the client and a shared npm prefix.
// It is held for journal I/O and process hand-off only, never network work.
export function registerClientUpdate(dir, run, start) {
  mkdirSync(dir, { recursive: true });
  return withFileLock(join(dir, "registration"), () => {
    const busy = listClientUpdateRuns(dir).some(other => other.state === "running" &&
      (other.clientId === run.clientId || (run.prefix && other.prefix?.toLowerCase() === run.prefix.toLowerCase())));
    if (busy) return "busy";
    writeClientUpdateRun(dir, { ...run, workerPid: process.pid });
    let workerPid;
    try { workerPid = start({ runId: run.runId, journalDir: dir }); } catch {}
    if (!Number.isInteger(workerPid) || workerPid <= 0) {
      writeClientUpdateRun(dir, { ...run, workerPid: null, state: "done", finishedAt: new Date().toISOString(),
        result: { outcome: "failed", message: "更新失败，请重新检测" } });
      return "spawn_failed";
    }
    writeClientUpdateRun(dir, { ...run, workerPid });
    return "started";
  });
}

function rowsFor(state, id) {
  return state.clients.find(client => client.id === id)?.installations ?? [];
}

function installed(row) {
  return row?.status === "found" && !row.issue && row.path && isAbsolute(row.path) && !!parseVersion(row.version);
}

// Resolve the request exclusively against the latest local observation.
// Paths, npm prefixes and versions supplied by the browser are never executed.
export function selectClientTarget(state, { clientId, form = "cli", edition = null, action }) {
  const leg = clientLifecycleLegs(clientId).find(entry => entry.form === form);
  if (!leg || (edition != null && (clientId !== "qoder" || !["cn","intl"].includes(edition)))) return null;
  const rows = rowsFor(state, clientId);
  const matches = rows.filter(row => row.kind === form && (edition == null || row.edition === edition));
  const choices = matches.length > 1 ? matches.filter(installed) : matches;
  if (choices.length !== 1) return null;
  const row = choices[0];
  if (!row.remoteId) return null;
  if (action === "install") {
    if (leg.kind !== "npm" || row.status !== "not_found" || row.path || row.version) return null;
  } else if (action !== "update" || !installed(row)) return null;
  if (leg.kind === "npm" && (row.management !== "npm" || !state.tools?.prefix)) return null;
  const tools = leg.kind === "npm" || clientId === "grok" ? state.tools : null;
  return {
    form, edition: row.edition ?? null, remoteId: row.remoteId, commandPath: row.path ?? null,
    beforeVersion: row.version ?? null,
    prefix: tools?.prefix ?? null, nodePath: tools?.nodePath ?? null, npmCli: tools?.npmCli ?? null,
  };
}

function sameTarget(state, run) {
  const current = selectClientTarget(state, run);
  return current && Object.entries(current).every(([key, value]) => value === (run[key] ?? null));
}

const RUNNING = String.raw`$ErrorActionPreference = "Stop"
$paths = @($env:ANYS_CHECK_PATHS | ConvertFrom-Json)
$busy = Get-CimInstance Win32_Process | Where-Object {
  $proc = $_
  foreach ($item in $paths) {
    if (($proc.ExecutablePath -and ($proc.ExecutablePath -eq $item -or $proc.ExecutablePath.StartsWith($item + '\', [StringComparison]::OrdinalIgnoreCase))) -or
        ($proc.CommandLine -and $proc.CommandLine.Replace('/','\').IndexOf($item, [StringComparison]::OrdinalIgnoreCase) -ge 0)) { return $true }
  }
} | Select-Object -First 1
if ($busy) { 'busy' } else { 'idle' }`;

export function clientIsRunning(run) {
  const paths = [run.commandPath].filter(Boolean).map(p => p.replaceAll("/", "\\"));
  if (!paths.length) return false;
  // Also catch child binaries in an npm package and the app's install tree.
  for (const path of [...paths]) {
    const pkg = /^(.+\\node_modules\\(?:@[^\\]+\\)?[^\\]+)\\/i.exec(path);
    if (pkg) paths.push(pkg[1]);
    if (run.form === "desktop" && /\.exe$/i.test(path)) paths.push(dirname(path));
  }
  return new Promise(done => {
    execFile("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", RUNNING],
      { windowsHide: true, timeout: 15000, env: { ...process.env, ANYS_CHECK_PATHS: JSON.stringify(paths) } },
      (err, output) => done(!!err || output.trim() !== "idle"));
  });
}

function describeFailure(command) {
  if (command.timedOut) return command.originalUnchanged ? "操作超时，原版本未更改" : "操作超时，请重新检测";
  if (command.appRunning) return "请退出客户端后重试";
  if (command.storePageOpened) return "已转到 Microsoft 商店，请在那里完成更新";
  if (command.wingetMissing) return "请通过 Microsoft 商店更新";
  if (command.message) return command.message;
  if (command.networkError) return "网络请求失败，请稍后重试";
  return "更新未完成，请重新检测";
}

function evaluate(run, command, row, tools) {
  const before = run.beforeVersion;
  const target = run.targetVersion ?? command.installedVersion ?? null;
  const after = row?.version ?? null;
  const order = compareVersions(after, target);
  const result = { beforeVersion: before, afterVersion: after, latestVersion: target,
    comparison: order === null ? "unknown" : order < 0 ? "update_available" : order > 0 ? "ahead" : "current" };
  const finish = (outcome, message) => ({ ...result, outcome, message });
  if (!command.ok) {
    // Only retain a bounded diagnostic code. Command output can contain local paths and credentials.
    const reason = command.timedOut ? "timeout" : command.reason ?? (command.appRunning ? "busy" : command.networkError ? "network" : null);
    if (reason && /^[a-z0-9_]{1,64}$/i.test(reason)) result.reason = reason;
    return finish("failed", describeFailure(command));
  }
  if (row?.issue === "not_runnable") return finish("installed_not_runnable", "客户端无法启动");
  if (!installed(row)) return finish("failed", "无法确认安装后的版本，请重新检测");
  const kind = clientLifecycleLegs(run.clientId).find(leg => leg.form === run.form)?.kind;
  const wrongPackage = kind === "npm" && (row.management !== "npm" || run.prefix !== tools?.prefix);
  const wrongEntry = ["native", "official-feed"].includes(kind) && row.path !== run.commandPath;
  if (wrongPackage || wrongEntry) {
    return finish("failed", "无法确认更新结果");
  }
  if (before && compareVersions(after, before) === 0) {
    if (command.noUpgrade && order !== -1) result.noUpgrade = true;
    return finish("unchanged", result.noUpgrade ? "暂无更新" : "版本未变化");
  }
  if ((before && compareVersions(after, before) !== 1) || order !== 0) {
    return finish("failed", `检测到 ${after}，与目标版本 ${target ?? "未知"} 不符`);
  }
  return finish(before ? "updated" : "installed", `已${before ? "更新至" : "安装"} ${after}`);
}

export async function executeClientUpdate({
  runId, journalDir, runLifecycle, environment, releases, isRunning = clientIsRunning,
  alive = processAlive, now = () => new Date().toISOString(),
}) {
  const run = readClientUpdateRun(journalDir, runId);
  if (!run || run.state !== "running") return null;
  const snapshot = () => environment.getState({ force: true, target: {
    clientId: run.clientId, form: run.form, edition: run.edition,
  } });
  const checkReady = async ({ recovery = false } = {}) => {
    const state = await snapshot();
    if (recovery) {
      const row = rowsFor(state, run.clientId).find(item => item.kind === run.form && item.remoteId === run.remoteId);
      if (row?.path !== run.commandPath || (row.version && ![run.beforeVersion, run.targetVersion].includes(row.version))) return false;
      if (state.tools?.prefix !== run.prefix || state.tools?.nodePath !== run.nodePath || state.tools?.npmCli !== run.npmCli) return false;
    } else if (!sameTarget(state, run)) return false;
    return !await isRunning(run);
  };
  let result;
  try {
    const state = await snapshot();
    if (!sameTarget(state, run)) result = { outcome: "failed", message: "安装状态已变化，请重新检测" };
    else if (await isRunning(run)) result = { outcome: "failed", message: "请退出正在使用的客户端后再试" };
    else {
      const command = await runLifecycle({
        id: run.clientId, action: run.action, form: run.form, edition: run.edition,
        commandPath: run.commandPath, targetVersion: run.targetVersion, installedVersion: run.beforeVersion,
        tools: state.tools, releases, checkReady,
      });
      const current = await snapshot();
      const row = rowsFor(current, run.clientId).find(item =>
        item.kind === run.form && (item.edition ?? null) === run.edition && item.remoteId === run.remoteId);
      result = evaluate(run, command, row, current.tools);
    }
  } catch { result = { outcome: "failed", message: "无法确认安装结果，请重新检测" }; }
  if (!alive(process.pid)) return result;
  withFileLock(join(journalDir, "registration"), () => {
    const current = readClientUpdateRun(journalDir, runId);
    if (current?.state === "running") writeClientUpdateRun(journalDir, {
      ...current, state: "done", finishedAt: now(), result, workerPid: process.pid,
    });
  });
  return result;
}
