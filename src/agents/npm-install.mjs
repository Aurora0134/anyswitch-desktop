import * as fs from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname, resolve, isAbsolute } from "node:path";
import semver from "semver";
import { toolEnvironment } from "./npm-runtime.mjs";
import { pathDirs } from "./npm-paths.mjs";
import { isPortableExecutable, resolveOpencodeExecutable } from "./agent-discovery.mjs";
import { parseVersion } from "../ops/version-check.mjs";

const registry = "https://registry.npmjs.org";
const failure = (message, reason) => ({ ok: false, message, reason });

function run(spawn, file, args, env, timeout, cwd) {
  return new Promise(done => {
    spawn(file, args, { env, cwd, windowsHide: true, timeout, maxBuffer: 4 * 1024 * 1024, encoding: "utf8" },
      (error, stdout, stderr) => done({
        ok: !error, timedOut: Boolean(error?.killed || error?.code === "ETIMEDOUT"),
        stdout: String(stdout ?? ""), stderr: String(stderr ?? ""),
      }));
  });
}

function readPackage(root) {
  try { return JSON.parse(fs.readFileSync(join(root, "package.json"), "utf8")); }
  catch { return null; }
}

function pointsToEntry(file, entry) {
  if (fs.lstatSync(file).isSymbolicLink()) return false;
  const text = fs.readFileSync(file, "utf8");
  const target = text.match(/(?:%dp0%|%~dp0|\$basedir)[\\/]+(node_modules[\\/][^"\r\n]+)"/i);
  return !!target && resolve(dirname(file), target[1]).toLowerCase() === entry.toLowerCase();
}

// Never infer success from a manifest alone. A skipped install script can
// leave a valid package.json and a text placeholder named *.exe.
async function verify({ prefix, id, pkg, version, tools, spawn, env, base, nodeRange }) {
  const root = join(prefix, "node_modules", pkg);
  const manifest = readPackage(root);
  if (manifest?.name !== pkg || manifest.version !== version) return false;
  const bin = typeof manifest.bin === "string" ? manifest.bin : manifest.bin?.[id];
  if (!bin) return false;
  const declared = resolve(root, bin);
  if (!declared.toLowerCase().startsWith(root.toLowerCase() + "\\")) return false;
  const shim = join(prefix, id + ".cmd");
  try {
    if (!pointsToEntry(shim, declared)) return false;
    // Verify the entry npm exposes as well as the executable Anyswitch launches.
    const entries = new Set([declared]);
    if (id === "opencode") entries.add(resolveOpencodeExecutable({}, { ...fs, arch: process.arch, npmPrefix: prefix }));
    for (const entry of entries) {
      const binary = /\.exe$/i.test(entry);
      if (binary ? !isPortableExecutable(entry, fs) : !fs.statSync(entry).isFile()) return false;
      let command = entry;
      if (!binary) {
        // npm's .cmd prefers its adjacent node.exe, then the caller's PATH.
        // Even during the trial, model the live prefix, not the temporary one.
        command = [tools.prefix, ...pathDirs(base)].map(dir => join(dir, "node.exe")).find(file => fs.existsSync(file));
        if (!command) return false;
        if (nodeRange && command.toLowerCase() !== tools.nodePath.toLowerCase()) {
          const node = await run(spawn, command, ["--version"], env, 5000, root);
          if (!node.ok || !semver.satisfies(node.stdout.trim(), nodeRange)) return false;
        }
      }
      const result = await run(spawn, command, binary ? ["--version"] : [entry, "--version"], env, 15000, root);
      const actual = /(?:^|[^\d.])(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)(?![\d.])/.exec(result.stdout + "\n" + result.stderr);
      if (!result.ok || actual?.[1] !== version) return false;
    }
    return true;
  } catch { return false; }
}

function readConfig(output) {
  const result = {};
  for (const line of output.split(/\r?\n/)) {
    const index = line.indexOf("=");
    if (index > 0) result[line.slice(0, index)] = line.slice(index + 1).trim();
  }
  return result;
}

export async function runNpmInstall({ id, pkg, installedVersion, targetVersion, tools, releases,
  spawn, timeoutMs, checkReady, base = process.env }) {
  if (!tools || ![tools.nodePath, tools.npmCli, tools.prefix].every(path => path && isAbsolute(path))) {
    return failure(!tools?.nodePath ? "未找到 Node.js" : !tools.npmCli ? "未找到 npm" : "无法确认安装目录", "npm_tools");
  }
  const { prefix, nodeVersion, npmVersion, nodePath, npmCli } = tools;
  const env = toolEnvironment(base, nodePath);
  const npm = args => run(spawn, nodePath, [npmCli, ...args], env, timeoutMs, dirname(nodePath));
  const metadata = await releases.getClientMetadata(id, targetVersion);
  if (metadata?.state !== "ok" || metadata.name !== pkg || metadata.version !== targetVersion) {
    return failure("无法确认安装版本", "npm_metadata");
  }
  if (metadata.node && !semver.satisfies(nodeVersion, metadata.node)) {
    return failure("当前 Node.js 版本不支持此次" + (installedVersion ? "更新" : "安装"), "npm_node_version");
  }

  const config = await npm(["config", "get", "ignore-scripts", "bin-links", "allow-scripts", "--global"]);
  const policy = readConfig(config.stdout);
  if (!config.ok || !["true","false"].includes(policy["ignore-scripts"]) || policy["bin-links"] !== "true") {
    return failure("无法使用当前 npm 配置安装", policy["bin-links"] === "false" ? "npm_bin_links" : "npm_config");
  }
  const denied = (policy["allow-scripts"] ?? "").split(",").some(raw => {
    const spec = raw.trim();
    return spec === "!*" || spec === "!" + pkg || spec.startsWith("!" + pkg + "@") || spec === "!" + pkg.split("/")[0] + "/*";
  });
  // Kimi's global postinstall can migrate or remove existing PATH entries
  // outside --prefix. Other clients keep the user's registry and script policy.
  const binaryInstaller = ["claude", "opencode", "grok"].includes(id);
  const scriptsBlocked = policy["ignore-scripts"] === "true" || denied;
  if (binaryInstaller && metadata.scripts && scriptsBlocked) return failure("npm 已禁用此安装所需的脚本", "npm_scripts");
  const install = async (dest, release) => {
    const args = ["install", "--global", `--prefix=${dest}`, "--no-fund", "--no-audit"];
    if (id === "grok") {
      args.push(`--registry=${registry}`);
      if (release.scripts && semver.gte(npmVersion, "11.10.0")) args.push(`--allow-scripts=${pkg}`);
    } else if (id === "kimi" || (!binaryInstaller && release.scripts)) args.push("--ignore-scripts");
    args.push(`${pkg}@${release.version}`);
    const result = await npm(args);
    if (result.ok) return { ok: true };
    const code = /\b(E[A-Z0-9_]{2,24})\b/.exec(result.stderr)?.[1];
    return { ok: false, timedOut: result.timedOut, reason: code || "npm_install", message: result.timedOut
      ? "操作超时，请重新检测" : "npm 安装失败" };
  };

  // Grok's installer writes to ~/.grok outside the npm prefix. Running it
  // twice would update the live binary during the trial.
  if (id === "grok") return await checkReady() ? install(prefix, metadata) : failure("安装状态已变化，请重新检测");

  const verifyAt = (dest, version) => verify({ prefix: dest, id, pkg, version, tools, spawn, env, base,
    nodeRange: version === targetVersion ? metadata.node : null });
  if (installedVersion && !await verifyAt(prefix, installedVersion)) {
    return failure("无法验证当前安装", "npm_before_verify");
  }
  const stage = fs.mkdtempSync(join(tmpdir(), "anyswitch-npm-"));
  try {
    const trial = await install(stage, metadata);
    const unchanged = installedVersion ? "，原版本未更改" : "";
    if (!trial.ok) return { ...trial, originalUnchanged: !!installedVersion, message: trial.message + unchanged };
    if (!await verifyAt(stage, targetVersion)) return failure("安装验证失败" + unchanged, "npm_trial_verify");
  } finally {
    fs.rmSync(stage, { recursive: true, force: true, maxRetries: 3 });
  }

  const root = join(prefix, "node_modules", pkg);
  const before = readPackage(root);
  if (installedVersion ? before?.name !== pkg || before.version !== installedVersion
    : fs.existsSync(root) || ["", ".exe", ".cmd", ".ps1"].some(ext => fs.existsSync(join(prefix, id + ext)))) {
    return failure("安装状态已变化，请重新检测", "npm_target_changed");
  }
  if (!await checkReady()) return failure("安装状态已变化，请重新检测", "npm_recheck");
  const live = await install(prefix, metadata);
  if (live.timedOut) return live;
  if (live.ok && await verifyAt(prefix, targetVersion)) return live;

  const failed = live.ok ? failure("安装验证失败", "npm_verify") : live;
  if (!installedVersion || !parseVersion(installedVersion)) return failed;
  if (await verifyAt(prefix, installedVersion)) return { ...failed, message: failed.message + "，原版本仍可运行" };
  const unsafe = { ...failed, message: failed.message + "，无法安全恢复，请手动检查" };
  function ownsEntry() {
    try {
      const current = readPackage(root);
      if (current?.name !== pkg || ![installedVersion, targetVersion].includes(current.version)) return false;
      const bin = typeof current.bin === "string" ? current.bin : current.bin?.[id];
      if (!bin || fs.lstatSync(root).isSymbolicLink()) return false;
      const entry = resolve(root, bin);
      if (!entry.toLowerCase().startsWith(root.toLowerCase() + "\\")) return false;
      for (const ext of [".cmd", ".ps1", ""]) {
        const file = join(prefix, id + ext);
        if (ext !== ".cmd" && !fs.existsSync(file)) continue;
        if (!pointsToEntry(file, entry)) return false;
      }
      return !fs.existsSync(join(prefix, id + ".exe"));
    } catch { return false; }
  }
  if (!ownsEntry()) return unsafe;
  const previous = await releases.getClientMetadata(id, installedVersion);
  if (previous?.state !== "ok" || previous.name !== pkg || previous.version !== installedVersion
    || (previous.node && !semver.satisfies(nodeVersion, previous.node)) || (binaryInstaller && previous.scripts && scriptsBlocked)
    || !await checkReady({ recovery: true }) || !ownsEntry()) return unsafe;
  const restored = (await install(prefix, previous)).ok && await verifyAt(prefix, installedVersion);
  return { ...failed, restored, message: failed.message + (restored ? `，已恢复至 ${installedVersion}` : "，恢复失败，请手动检查") };
}
