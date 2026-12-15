import * as fs from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname, resolve, isAbsolute } from "node:path";
import semver from "semver";
import { toolEnvironment } from "./npm-runtime.mjs";
import { isPortableExecutable, resolveOpencodeExecutable } from "./agent-discovery.mjs";
import { parseVersion } from "../ops/version-check.mjs";

const registry = "https://registry.npmjs.org";
const failure = message => ({ ok: false, message });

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

// Never infer success from a manifest alone. A skipped install script can
// leave a valid package.json and a text placeholder named *.exe.
async function verify({ prefix, id, pkg, version, tools, spawn, env }) {
  const root = join(prefix, "node_modules", pkg);
  const manifest = readPackage(root);
  if (manifest?.name !== pkg || manifest.version !== version) return false;
  const bin = typeof manifest.bin === "string" ? manifest.bin : manifest.bin?.[id];
  if (!bin) return false;
  const declared = resolve(root, bin);
  if (!declared.toLowerCase().startsWith(root.toLowerCase() + "\\")) return false;
  const shim = join(prefix, id + ".cmd");
  try {
    const wrapper = fs.readFileSync(shim, "utf8").replaceAll("/", "\\").toLowerCase();
    if (!wrapper.includes(declared.slice(prefix.length).toLowerCase())) return false;
    const entry = id === "opencode"
      ? resolveOpencodeExecutable({ npm_config_prefix: prefix, APPDATA: prefix }) : declared;
    const binary = /\.exe$/i.test(entry);
    if (binary ? !isPortableExecutable(entry, fs) : !fs.statSync(entry).isFile()) return false;
    const result = await run(spawn, binary ? entry : tools.nodePath,
      binary ? ["--version"] : [entry, "--version"], env, 15000, root);
    const actual = /(?:^|[^\d.])(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)(?![\d.])/.exec(result.stdout + "\n" + result.stderr);
    return result.ok && actual?.[1] === version;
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
    return failure("未找到可用的 Node.js 和 npm，请检查系统 PATH 与全局安装目录");
  }
  const { prefix, nodeVersion, npmVersion, nodePath, npmCli } = tools;
  const env = toolEnvironment(base, nodePath);
  const npm = args => run(spawn, nodePath, [npmCli, ...args], env, timeoutMs, dirname(nodePath));
  const metadata = await releases.getClientMetadata(id, targetVersion);
  if (metadata?.state !== "ok" || metadata.name !== pkg || metadata.version !== targetVersion) {
    return failure("无法核实目标包和版本，已停止安装");
  }
  if (metadata.node && !semver.satisfies(nodeVersion, metadata.node)) {
    return failure(`目标版本需要 Node.js ${metadata.node}，当前为 ${nodeVersion}，未更改现有安装`);
  }

  const scoped = pkg.split("/")[0] + ":registry";
  const config = await npm(["config", "get", "ignore-scripts", "bin-links", "allow-scripts", scoped, "--global"]);
  const policy = readConfig(config.stdout);
  if (!config.ok || !["true","false"].includes(policy["ignore-scripts"]) || policy["bin-links"] !== "true") {
    return failure("无法确认 npm 配置或未启用命令入口，已停止安装");
  }
  if (![undefined, "undefined", "", registry, registry + "/"].includes(policy[scoped])) {
    return failure("该包的 npm scope 指向其他源，无法确认官方版本，已停止安装");
  }
  const denied = (policy["allow-scripts"] ?? "").split(",").some(raw => {
    const spec = raw.trim();
    return spec === "!*" || spec === "!" + pkg || spec.startsWith("!" + pkg + "@") || spec === "!" + pkg.split("/")[0] + "/*";
  });
  // Kimi's global postinstall can migrate or remove existing PATH entries
  // outside --prefix. Its JS CLI needs no migration. Only grant script
  // execution to known binary installers, including during recovery.
  const binaryInstaller = ["claude", "opencode", "grok"].includes(id);
  const scriptsBlocked = policy["ignore-scripts"] === "true" || denied;
  if (binaryInstaller && metadata.scripts && scriptsBlocked) return failure("npm 配置禁用了必要的安装脚本，未修改配置或安装");
  const install = async (dest, release) => {
    const args = ["install", "--global", `--prefix=${dest}`, `--registry=${registry}`, "--no-fund", "--no-audit"];
    if (id === "kimi" || (!binaryInstaller && release.scripts)) args.push("--ignore-scripts");
    else if (release.scripts && semver.gte(npmVersion, "11.10.0")) args.push(`--allow-scripts=${pkg}`);
    args.push(`${pkg}@${release.version}`);
    const result = await npm(args);
    if (result.ok) return { ok: true };
    const code = /\b(E[A-Z0-9_]{2,24})\b/.exec(result.stderr)?.[1];
    return { ok: false, timedOut: result.timedOut, message: result.timedOut
      ? "npm 操作超时，请等待进程退出后重新检测" : `npm 安装失败${code ? "（" + code + "）" : ""}` };
  };

  // Grok's installer writes to ~/.grok outside the npm prefix. Running it
  // twice would update the live binary during the trial.
  if (id === "grok") return await checkReady() ? install(prefix, metadata) : failure("安装状态已改变，请重新检测");

  const verifyAt = (dest, version) => verify({ prefix: dest, id, pkg, version, tools, spawn, env });
  if (installedVersion && !await verifyAt(prefix, installedVersion)) {
    return failure("现有入口未通过运行或版本校验，未写入全局安装");
  }
  const stage = fs.mkdtempSync(join(tmpdir(), "anyswitch-npm-"));
  try {
    const trial = await install(stage, metadata);
    if (!trial.ok) return { ...trial, message: trial.message + "，未写入全局安装" };
    if (!await verifyAt(stage, targetVersion)) return failure("试装后入口或版本校验失败，未写入全局安装");
  } finally {
    fs.rmSync(stage, { recursive: true, force: true, maxRetries: 3 });
  }

  const root = join(prefix, "node_modules", pkg);
  const before = readPackage(root);
  if (installedVersion ? before?.name !== pkg || before.version !== installedVersion
    : fs.existsSync(root) || ["", ".exe", ".cmd", ".ps1"].some(ext => fs.existsSync(join(prefix, id + ext)))) {
    return failure("全局目录已有其他安装或发生变更，请重新检测");
  }
  if (!await checkReady()) return failure("安装已改变或正在使用，已取消写入");
  const live = await install(prefix, metadata);
  if (live.timedOut) return live;
  if (live.ok && await verifyAt(prefix, targetVersion)) return live;

  const failed = live.ok ? failure("安装完成后入口或版本校验失败") : live;
  if (!installedVersion || !parseVersion(installedVersion)) return failed;
  if (await verifyAt(prefix, installedVersion)) return { ...failed, message: failed.message + "，原版本仍可运行" };
  const current = readPackage(root);
  if (current && (current.name !== pkg || ![installedVersion, targetVersion].includes(current.version))) return failed;
  if (fs.existsSync(root) && fs.lstatSync(root).isSymbolicLink()) return failed;
  const previous = await releases.getClientMetadata(id, installedVersion);
  if (previous?.state !== "ok" || previous.name !== pkg || previous.version !== installedVersion
    || (previous.node && !semver.satisfies(nodeVersion, previous.node)) || (binaryInstaller && previous.scripts && scriptsBlocked)
    || !await checkReady({ recovery: true })) return { ...failed, message: failed.message + "，无法安全恢复，请手动检查" };
  const restored = (await install(prefix, previous)).ok && await verifyAt(prefix, installedVersion);
  return { ...failed, restored, message: failed.message + (restored ? `，已恢复至 ${installedVersion}` : "，恢复失败，请手动检查") };
}
