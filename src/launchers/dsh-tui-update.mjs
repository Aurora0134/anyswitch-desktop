import semver from "semver";
import { isAbsolute } from "node:path";
import { toolEnvironment } from "../agents/npm-runtime.mjs";

export function dshPeerRanges(manifest) {
  return [...new Set(Object.entries(manifest.peerDependencies ?? {})
    .filter(([key, range]) => /^@deepseek-ai\/dsh(?:-|$)/.test(key) && typeof range === "string")
    .map(([, range]) => range))];
}

export function dshPluginCompatibility(core, peers) {
  if (!semver.valid(core) || !peers?.length || peers.some(range => !semver.validRange(range))) return null;
  return peers.every(range => semver.satisfies(core, range));
}

// Anyswitch launches the dsh-tui profile. Only an explicit plugin request
// can reach this command. DSH owns its profile, installer and policy.
export async function updateDshPlugin({ core, tools, targetVersion, releases, spawn, timeoutMs, checkReady }) {
  const pkg = "@deepseek-harness-tui/dsh-tui";
  if (!core?.path || !isAbsolute(core.path) || !core.version) return { ok: false, message: "未找到可用的 DSH CLI" };
  const data = await releases.getClientMetadata("dsh-tui", targetVersion);
  if (data.state !== "ok" || data.name !== pkg || data.version !== targetVersion) {
    return { ok: false, message: "无法核实插件版本" };
  }
  const binary = /\.exe$/i.test(core.path);
  if ((!binary && (!tools || !/\.[cm]?js$/i.test(core.path))) ||
      (data.node && (!tools || !semver.satisfies(tools.nodeVersion, data.node)))) {
    return { ok: false, message: "当前 Node.js 或 DSH 入口无法执行插件更新" };
  }
  if (!await checkReady()) return { ok: false, message: "DSH 正在使用或安装已改变" };
  const args = ["plugin", "--profile", "dsh-tui", "add", "-w", `${pkg}@${targetVersion}`];
  if (!binary) args.unshift(core.path);
  return new Promise(done => {
    spawn(binary ? core.path : tools.nodePath, args, {
      timeout: timeoutMs, windowsHide: true, maxBuffer: 4 * 1024 * 1024,
      env: tools ? toolEnvironment(process.env, tools.nodePath) : process.env,
    }, error => done(error
      ? { ok: false, timedOut: !!error.killed, message: "DSH 插件命令未完成，请通过 DSH 检查该配置" }
      : { ok: true }));
  });
}
