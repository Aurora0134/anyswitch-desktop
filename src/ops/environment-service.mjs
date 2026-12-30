import * as fs from "node:fs";
import { execFile } from "node:child_process";
import { join, dirname, resolve, isAbsolute, extname, basename, relative } from "node:path";
import {
  resolveClaudeExecutable, resolveOpencodeExecutable, resolveCodexExecutable, isPortableExecutable,
  resolvePiExecutable, resolveKimiExecutable, resolveDshExecutable,
  resolveZcodeExecutable, resolveGrokExecutable, resolveQoderCliExecutable,
  resolveZcodeCliExecutable, resolveWorkbuddyExecutable,
  resolveQoderDesktopExecutable, resolveQoderCnCliLaunchExecutable, resolveQoderCnDesktopExecutable,
  resolveDshDesktopExecutable,
  resolveKimiDesktopExecutable, resolveWorkbuddyDesktopExecutable,
  resolveMcodeDesktopExecutable,
} from "../agents/agent-discovery.mjs";
import { compareVersions, parseVersion } from "./version-check.mjs";
import { resolveNodeTools } from "../agents/npm-runtime.mjs";
import { defaultPrefix, directories, npmRoots } from "../agents/npm-paths.mjs";
import { clientCommand } from "../agents/client-command.mjs";

export function resolveCodexShim(base = process.env) {
  return join(defaultPrefix(base), "codex.cmd");
}

export function readWindowsVersionResource(path) {
  if (process.platform !== "win32") return Promise.resolve(null);
  const script = "[Console]::OutputEncoding=[System.Text.UTF8Encoding]::new($false); [System.Diagnostics.FileVersionInfo]::GetVersionInfo($env:ANYSWITCH_DETECT_FILE) | Select-Object ProductName,ProductVersion,FileVersion | ConvertTo-Json -Compress";
  return new Promise((done, reject) => {
    execFile(join(process.env.SystemRoot || "C:\\Windows", "System32/WindowsPowerShell/v1.0/powershell.exe"),
      ["-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(script, "utf16le").toString("base64")],
      { timeout: 3000, windowsHide: true, maxBuffer: 65536, encoding: "utf8", env: { SystemRoot: process.env.SystemRoot, ANYSWITCH_DETECT_FILE: path } },
      (error, stdout) => {
        if (error) return reject(Object.assign(new Error(), { code: error.killed ? "RESOURCE_TIMEOUT" : "RESOURCE_FAILED" }));
        try { done(JSON.parse(stdout.replace(/^\uFEFF/, "").trim())); }
        catch { reject(Object.assign(new Error(), { code: "METADATA_INVALID" })); }
      });
  });
}

// MSIX versions come from the package registration. Only [] confirms absence.
// If the event loop stalls, execFile can discard stdout on timeout even when
// PowerShell already exited successfully. Treat lost output as a probe error.
export function readWindowsAppxPackage(name) {
  if (process.platform !== "win32") return Promise.resolve(null);
  const script = "[Console]::OutputEncoding=[System.Text.UTF8Encoding]::new($false); " +
    "$packages = @(Get-AppxPackage -Name $env:ANYSWITCH_APPX_NAME -ErrorAction Stop | Select-Object Name,Version,InstallLocation); " +
    "ConvertTo-Json -InputObject $packages -Compress";
  return new Promise((done, reject) => {
    execFile(join(process.env.SystemRoot || "C:\\Windows", "System32/WindowsPowerShell/v1.0/powershell.exe"),
      ["-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(script, "utf16le").toString("base64")],
      { timeout: 3000, windowsHide: true, maxBuffer: 65536, encoding: "utf8", env: { SystemRoot: process.env.SystemRoot, ANYSWITCH_APPX_NAME: name } },
      (error, stdout) => {
        if (error) return reject(Object.assign(new Error(), { code: error.killed ? "RESOURCE_TIMEOUT" : "RESOURCE_FAILED" }));
        let parsed;
        try { parsed = JSON.parse(stdout.replace(/^\uFEFF/, "").trim()); }
        catch { return reject(Object.assign(new Error(), { code: "METADATA_INVALID" })); }
        if (!Array.isArray(parsed) || (parsed.length && typeof parsed[0]?.Name !== "string")) {
          return reject(Object.assign(new Error(), { code: "METADATA_INVALID" }));
        }
        return done(parsed[0] ?? null);
      });
  });
}

function productVersion(value) {
  return typeof value === "string" && /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/.test(value) ? value : null;
}

// For native-binary clients without a reliable version resource the only
// accurate source is the CLI's own report. Bounded subprocess, never a shell;
// a missing file reports `missing` so the caller can fall back to "not found"
// instead of blaming the installation.
export function probeExecutableVersion(path, { exec = execFile, timeoutMs = 5000 } = {}) {
  return new Promise((done) => {
    const command = clientCommand(path, "--version");
    if (!command) return done({ missing: false, version: null });
    exec(command.file, command.args, { ...command.options, timeout: timeoutMs, windowsHide: true, maxBuffer: 65536, encoding: "utf8" }, (error, stdout, stderr) => {
      if (error) return done({ missing: ["ENOENT", "ENOTDIR"].includes(error.code), version: null });
      const match = /(?:^|[^\d.])(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)(?:[^\d]|$)/.exec(`${stdout}\n${stderr}`);
      done({ missing: false, version: match ? productVersion(match[1]) : null });
    });
  });
}

const CLIENTS = [
  ["claude", "Claude Code", resolveClaudeExecutable],
  ["codex", "Codex", resolveCodexExecutable],
  ["opencode", "OpenCode", resolveOpencodeExecutable],
  ["pi", "Pi", resolvePiExecutable],
  ["kimi", "Kimi Code", resolveKimiExecutable],
  ["dsh", "DeepSeek Harness", resolveDshExecutable],
  ["zcode", "ZCode", resolveZcodeExecutable],
  ["qoder", "Qoder", resolveQoderDesktopExecutable],
  // Grok Build is the remaining native binary: its local version comes from the
  // CLI's own --version report (probeVersion branch below), never an npm
  // package.json — `@xai-official/grok` is only how upstream ships it (and how
  // release-service reads the official latest), not the copy this machine runs.
  ["grok", "Grok Build", resolveGrokExecutable],
  // WorkBuddy：桌面壳为主形态，CLI 内核随安装包附带（不在 PATH）。主记录按
  // 契约是 CLI 安装记录，桌面端作为第二条记录由 inspectWorkbuddyDesktop 产出。
  ["workbuddy", "WorkBuddy", resolveWorkbuddyExecutable],
  // MiniMax Code：本接入面仅桌面形态（官方另有 mcode CLI，未纳入本车道），
  // 主记录即桌面端安装记录。
  ["mcode", "MiniMax Code", resolveMcodeDesktopExecutable],
];

// 只有桌面形态的端点：本地那条记录就是桌面端，inspect 走 kind="desktop" 分支
// （版本从 app.asar 读）。dsh / kimi / codex / qoder / claude 是「CLI + 桌面端」
// 两形态，不在此列。mcode 同例——本接入面仅桌面形态，官方另有 CLI 未纳入。
const DESKTOP_CLIENTS = new Set(["zcode", "mcode"]);

// 原生二进制、没有 npm 包清单可读的安装记录：本地版本只认执行体自报的
// --version（inspect 里的 probeVersion 分支），探不出来降级 not_runnable。
// qoder-cli-cn 是 CN 区 CLI（qoderclicn.exe），与 qoder-cli 同型同口径。
const PROBE_VERSION_CLIENTS = new Set(["grok", "qoder-cli", "qoder-cli-cn"]);

// Only native Kimi falls back to an active version probe.

// 各端点实际存在的产品形态枚举（数据面常量）。表与数组双层冻结：这是关于页
// 与各形态接线共用的跨模块契约，运行期不许改写。
export const CLIENT_ENTRY_FORMS = Object.freeze({
  kimi: Object.freeze(["CLI", "Desktop", "Web"]),
  codex: Object.freeze(["CLI", "Desktop"]),
  qoder: Object.freeze(["CLI", "Desktop"]),
  claude: Object.freeze(["CLI", "Desktop"]),
  dsh: Object.freeze(["CLI", "Desktop"]),
  pi: Object.freeze(["CLI"]),
  opencode: Object.freeze(["CLI"]),
  grok: Object.freeze(["CLI"]),
  // WorkBuddy 桌面壳为主入口，内置 CLI 随安装包附带（同一端点两种形态）。
  workbuddy: Object.freeze(["Desktop", "CLI"]),
  // MiniMax Code 本接入面仅桌面形态（官方另有 mcode CLI，未纳入本车道）。
  mcode: Object.freeze(["Desktop"]),
  // ZCode 桌面端是主形态；CLI 形态为显式配置制——没有官方发行渠道，仅在
  // 用户以 ZCODE_CLI_EXECUTABLE 指定入口时出现，不参团官方版本比对。
  zcode: Object.freeze(["Desktop", "CLI"]),
});

// 检测侧认包身份用的 npm 包名表：packageVersion 拿它把执行体上溯到的清单钉回
// 具体客户端。与更新侧 client-lifecycle 的 CLIENT_PACKAGES、官方版本侧
// release-service 的 CLIENTS 是同一份事实三处书写——client-lifecycle 注释承诺的
// 「本地检测读的包与更新装的包两个方向口径一致」由 environment-service.test.mjs
// 的值级互钉测试强制，改任何一侧的包名都要同步其余两侧。
export const CLIENT_PACKAGE_NAMES = Object.freeze({
  claude: "@anthropic-ai/claude-code",
  codex: "@openai/codex",
  pi: "@earendil-works/pi-coding-agent",
  kimi: "@moonshot-ai/kimi-code",
  dsh: "@deepseek-ai/dsh",
});

function missing(error) {
  return ["ENOENT", "ENOTDIR"].includes(error?.code);
}

export function createEnvironmentService({ base = process.env, now = Date.now, io = fs, readVersionResource = readWindowsVersionResource, probeVersion = probeExecutableVersion, readAppxPackage = readWindowsAppxPackage, resolveTools = resolveNodeTools, updates = true, ttl = 60_000 } = {}) {
  function isFile(path) {
    try { return io.statSync(path).isFile(); }
    catch (error) { if (missing(error)) return false; throw error; }
  }
  const resolverIo = { ...io, existsSync: isFile, strictErrors: true };

  function readText(path) {
    if (!isFile(path)) return null;
    if (io.statSync(path).size > 1024 * 1024) throw Object.assign(new Error(), { code: "METADATA_INVALID" });
    const bytes = io.readFileSync(path);
    return bytes.subarray(0, 2).equals(Buffer.from([0xff, 0xfe]))
      ? bytes.subarray(2).toString("utf16le") : bytes.toString("utf8").replace(/^\uFEFF/, "");
  }

  // shim 里的路径按 cmd 的规矩展开：%~dp0 是 shim 自己所在目录，%NAME% 从环境取。
  // 只认这几种（官方安装器写下的启动器用的就是它们），展开不了的变量原样留着，
  // 于是路径不成绝对路径、isFile 判假，如实落到「未找到」。
  function expandShimPath(raw, shimDir) {
    return raw
      .replace(/%~dp0[\\/]?/gi, `${shimDir}\\`)
      .replace(/%([A-Za-z_][A-Za-z0-9_]*)%/g, (whole, name) => base[name] ?? whole);
  }

  // npm 生成的 shim 解到它真正的入口，好让 packageVersion 顺着目录往上读
  // package.json；官方原生安装器写下的启动器（shim 直指原生执行体，既没有
  // %dp0% 也没有 node_modules）解到那个执行体。两者都不成立时按客户端分流：
  // kimi 原样返回 shim——shim 本身就是真实存在的执行体，判成「没找到」是
  // 假阴性；codex / pi / dsh 维持旧语义返回 null——解不出的损坏/残缺 shim
  // 按「未找到」报，别让「已安装」掩盖入口缺失。
  function npmTarget(path, id) {
    if (![".cmd", ".ps1", ""].includes(extname(path).toLowerCase())) return path;
    const text = readText(path);
    const entry = text?.match(/(?:%dp0%|%~dp0|\$basedir)[\\/]+(node_modules[\\/][^"\r\n]+)["]/i);
    if (entry) return resolve(dirname(path), entry[1].replace(/[\\/]/g, "/"));
    const direct = text?.match(/"([^"\r\n]*\.exe)"|((?:[A-Za-z]:)?[^\s"\r\n]*\.exe)/i);
    if (direct) {
      const expanded = expandShimPath(direct[1] ?? direct[2], dirname(path));
      // 引 node.exe 执行脚本的 shim（npm 标准式以外的手写形态）不把 node.exe
      // 当作客户端执行体：解到它会误报安装位置，kimi 的 --version 探针还会
      // 把 Node 自身版本当成客户端版本。
      if (isAbsolute(expanded) && basename(expanded).toLowerCase() !== "node.exe") return resolve(expanded);
    }
    return id === "kimi" ? path : null;
  }

  // Qoder's updater installs every release into <installRoot>/.qoder-versions/<version>/
  // and never rewrites the install root, whose app.asar keeps reporting the first
  // installed version. The newest payload carrying both its executable and its
  // app.asar is the one that runs. Qoder CN 桌面版没有这套版本目录机制（id
  // "qoder-cn" 对应的 .qoder-cn-versions 在盘上不存在，2026-11-13 实测），
  // readdirSync 落空即回退到安装根的 resources/app.asar 直读——这正是 CN 区域的
  // 常规路径。
  function desktopPayloads(id, executable) {
    const root = join(dirname(executable), `.${id}-versions`);
    let entries;
    try {
      entries = io.readdirSync(root);
    } catch (error) {
      if (missing(error)) return [];
      throw error;
    }
    return entries.filter((entry) => parseVersion(entry))
      .map((entry) => ({ version: entry, exe: join(root, entry, basename(executable)), asar: join(root, entry, "resources/app.asar") }))
      .filter((payload) => isFile(payload.exe) && isFile(payload.asar))
      .sort((left, right) => compareVersions(right.version, left.version) ?? 0);
  }

  function asarProductVersion(id, path) {
    try {
      return readAsarPackageVersion(id, path);
    } catch (error) {
      if (error.code === "METADATA_INVALID" || error instanceof SyntaxError) return null;
      throw error;
    }
  }

  function readAsarPackageVersion(id, path) {
    const fd = io.openSync(path, "r");
    try {
      const size = io.fstatSync(fd).size;
      function readAt(length, offset) {
        if (!Number.isSafeInteger(length) || length < 0 || !Number.isSafeInteger(offset) || offset < 0 || offset + length > size) {
          throw Object.assign(new Error(), { code: "METADATA_INVALID" });
        }
        const buffer = Buffer.alloc(length);
        if (io.readSync(fd, buffer, 0, length, offset) !== length) throw Object.assign(new Error(), { code: "METADATA_INVALID" });
        return buffer;
      }
      const prefix = readAt(16, 0);
      const headerSize = prefix.readUInt32LE(4);
      const jsonSize = prefix.readUInt32LE(12);
      if (prefix.readUInt32LE(0) !== 4 || headerSize < 8 || jsonSize > headerSize - 8 || headerSize > 8 * 1024 * 1024) {
        throw Object.assign(new Error(), { code: "METADATA_INVALID" });
      }
      const header = JSON.parse(readAt(jsonSize, 16).toString("utf8"));
      const entry = header.files?.["package.json"];
      if (!entry || entry.unpacked || entry.link) return null;
      if (!/^\d+$/.test(entry.offset) || entry.size > 1024 * 1024) throw Object.assign(new Error(), { code: "METADATA_INVALID" });
      const pkg = JSON.parse(readAt(entry.size, 8 + headerSize + Number(entry.offset)).toString("utf8"));
      // 只认归档确实属于这个产品：目录里的 app.asar 可能是别人的，包名对不上
      // 就不报版本（与 qoder / zcode 同一条防线）。qoder 双区域版分居两个 id：
      // intl 认 "qoder"，cn 认 "qoder-cn"（Qoder CN 桌面版 asar 里的真实包名，
      // 2026-11-13 实测）。
      const expected = id === "zcode" ? ["zcode"]
        : id === "dsh-desktop" ? ["@deepseek-ai/dsh-desktop"]
        : id === "kimi-desktop" ? ["kimi-code-app"]
        : id === "workbuddy-desktop" ? ["@genie/workbuddy-desktop", "workbuddy-desktop"]
        : id === "qoder-cn" ? ["qoder-cn"]
        : id === "mcode" ? ["@mmx-agent/electron"]
        : ["qoder"];
      return [pkg.name, pkg.productName].some((name) => typeof name === "string" && expected.includes(name.toLowerCase()))
        ? productVersion(pkg.version) : null;
    } finally { io.closeSync(fd); }
  }

  function desktopVersion(id, executable) {
    const [payload] = desktopPayloads(id, executable);
    if (payload) return { version: asarProductVersion(id, payload.asar), path: payload.exe };
    const asar = join(dirname(executable), "resources/app.asar");
    return isFile(asar) ? { version: asarProductVersion(id, asar), path: null } : { version: null, path: null };
  }

  function packageVersion(id, path) {
    if (id === "opencode") {
      const root = dirname(dirname(path));
      const text = readText(join(root, "package.json"));
      if (!text) return null;
      const pkg = JSON.parse(text);
      // 平台变体包不声明 bin，走不了下面「bin 指向该执行体」的通用分支。身份防线因此
      // 只看两件事：清单名去掉 scope 就是它所在的目录名、且确实是 opencode 家的包，
      // 执行体就在那个目录的 bin 下。上游把 opencode-windows-* 改名 @opencode/cli-windows-*
      // 不再影响读版本，别人家的目录仍然进不来。
      const name = typeof pkg.name === "string" ? pkg.name.toLowerCase() : "";
      return name.split("/").pop() === basename(root).toLowerCase()
        && name.includes("opencode")
        && dirname(resolve(path)).toLowerCase() === resolve(root, "bin").toLowerCase()
        && typeof pkg.version === "string" && /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(pkg.version) ? pkg.version : null;
    }
    // opencode 的清单身份走上面的专用分支（平台变体包不声明 bin），不进这张表。
    if (!CLIENT_PACKAGE_NAMES[id]) return null;
    let dir = dirname(path);
    for (let depth = 0; depth < 6; depth++, dir = dirname(dir)) {
      const text = readText(join(dir, "package.json"));
      if (!text) continue;
      const pkg = JSON.parse(text);
      if (pkg.name !== CLIENT_PACKAGE_NAMES[id]) return null;
      const bin = typeof pkg.bin === "string" ? pkg.bin : pkg.bin?.[id];
      if (typeof bin !== "string" || resolve(dir, bin).toLowerCase() !== resolve(path).toLowerCase()) return null;
      return typeof pkg.version === "string" && /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/.test(pkg.version) ? pkg.version : null;
    }
    return null;
  }

  // CLI 入口上两级是发行树的带版本号包清单（zcode CLI 布局）。只认包名对得上
  // 的那份——与 readAsarPackageVersion 的包名防线同理，目录里可能有别人的
  // 清单；布局对不上时版本如实不可得（null）。
  function zcodeCliVersion(path) {
    const text = readText(join(dirname(dirname(path)), "package.json"));
    if (!text) return null;
    const pkg = JSON.parse(text);
    return pkg.name === "zcode-runtime" ? productVersion(pkg.version) : null;
  }

  // WorkBuddy CLI 的版本在入口上两级（cli/package.json）：只认包名
  // @genie/agent-cli 且 bin 指回该入口的那份清单，目录里别人的清单不算。
  function workbuddyCliVersion(path) {
    const dir = dirname(dirname(path));
    const text = readText(join(dir, "package.json"));
    if (!text) return null;
    const pkg = JSON.parse(text);
    if (pkg.name !== "@genie/agent-cli") return null;
    const bins = typeof pkg.bin === "string" ? [pkg.bin] : Object.values(pkg.bin ?? {});
    const pointsAtEntry = bins.some(
      (bin) => typeof bin === "string" && resolve(dir, bin).toLowerCase() === resolve(path).toLowerCase(),
    );
    return pointsAtEntry ? productVersion(pkg.version) : null;
  }

  async function inspect(id, kind, locate, extras = {}) {
    // Every client row carries the remoteId the about page queries its official
    // latest from; release-service.mjs CLIENTS is the authoritative source list.
    // extras.remoteId 显式覆盖 remoteId（null＝没有可核验的官方版本源，与 zcode
    // CLI 同一条纪律，关于页不为它发查询）；extras.edition 目前只有 qoder 用——
    // 同一端点的双区域版各出一条安装记录，区域版只挂在记录上，不改端点 id。
    const result = { kind, remoteId: extras.remoteId === undefined ? id : extras.remoteId, status: "not_found", path: null, version: null, versionSource: null, issue: "entry_missing" };
    if (extras.edition !== undefined) result.edition = extras.edition;
    try {
      let path = locate(base, resolverIo);
      if (!isFile(path)) return result;
      if (["codex", "pi", "kimi", "dsh"].includes(id)) path = npmTarget(path, id);
      if (!path || !isFile(path)) return result;
      Object.assign(result, { status: "found", path, issue: "version_unavailable" });
      if (PROBE_VERSION_CLIENTS.has(id)) {
        const probe = await probeVersion(path);
        if (probe?.missing) return { ...result, status: "not_found", path: null, issue: "entry_missing" };
        return probe?.version
          ? { ...result, version: probe.version, versionSource: "cli --version", issue: null }
          : { ...result, issue: "not_runnable" };
      }
      if (kind === "desktop") {
        const desktop = desktopVersion(id, path);
        const located = desktop.path ? { ...result, path: desktop.path } : result;
        return desktop.version ? { ...located, version: desktop.version, versionSource: "app.asar/package.json", issue: null } : located;
      }
      const version = packageVersion(id, path);
      if (id === "claude") {
        if (!isPortableExecutable(path, io)) return { ...result, issue: "not_runnable" };
        const resource = await readVersionResource(path);
        const peVersion = /^(?:Claude|Claude Code)$/i.test(resource?.ProductName ?? "")
          ? productVersion(resource.ProductVersion?.replace(/^(\d+\.\d+\.\d+)\.0$/, "$1")) : null;
        if (version && peVersion && version !== peVersion) return { ...result, issue: "version_conflict" };
        if (version || peVersion) return { ...result, version: version || peVersion, versionSource: version && peVersion ? "package.json+pe" : version ? "package.json" : "pe", issue: null };
      }
      if (!version && id === "codex" && /\.exe$/i.test(path)) {
        const resource = await readVersionResource(path);
        const peVersion = /^(OpenAI )?Codex( CLI)?$/i.test(resource?.ProductName ?? "")
          ? productVersion(resource.ProductVersion?.replace(/^(\d+\.\d+\.\d+)\.0$/, "$1")) : null;
        if (peVersion) return { ...result, version: peVersion, versionSource: "pe", issue: null };
      }
      if (!version && id === "kimi" && /\.exe$/i.test(path)) {
        const probe = await probeVersion(path);
        if (probe?.missing) return { ...result, status: "not_found", path: null, issue: "entry_missing" };
        return probe?.version
          ? { ...result, version: probe.version, versionSource: "cli --version", issue: null }
          : { ...result, issue: "not_runnable" };
      }
      return version ? { ...result, version, versionSource: "package.json", issue: null } : result;
    } catch (error) {
      if (missing(error) && result.status !== "found") return result;
      return { ...result, status: "error", issue: ["EACCES", "EPERM"].includes(error.code) ? "access_denied" : "discovery_failed" };
    }
  }

  // The Codex desktop app is a Microsoft Store MSIX package (OpenAI.Codex).
  // Store builds carry a four-segment manifest version (26.915.4065.0); a
  // trailing ".0" is stripped like the Claude PE check above, anything else
  // reports the row as found with an unreadable version. remoteId is
  // "codex-desktop" so the panel queries the desktop release feed for it.
  async function inspectCodexDesktop() {
    const result = { kind: "desktop", remoteId: "codex-desktop", status: "not_found", path: null, version: null, versionSource: null, issue: "entry_missing" };
    try {
      const pkg = await readAppxPackage("OpenAI.Codex");
      if (!pkg) return result;
      const found = {
        ...result,
        status: "found",
        path: typeof pkg.InstallLocation === "string" ? pkg.InstallLocation : null,
        issue: "version_unavailable",
      };
      const version = typeof pkg.Version === "string" ? productVersion(pkg.Version.replace(/^(\d+\.\d+\.\d+)\.0$/, "$1")) : null;
      return version ? { ...found, version, versionSource: "appx manifest", issue: null } : found;
    } catch {
      return { ...result, status: "error", issue: "discovery_failed" };
    }
  }

  // The Claude desktop app is an official MSIX package (packageName "Claude"),
  // distributed outside any store or package manager. Like the Codex row, the
  // manifest carries a four-segment version (2.9939.2.0) whose trailing ".0" is
  // stripped; remoteId is "claude-desktop" so the panel resolves its official
  // source through the desktop entry. The update itself is run by the
  // client-lifecycle official-MSIX leg, not by npm.
  async function inspectClaudeDesktop() {
    const result = { kind: "desktop", remoteId: "claude-desktop", status: "not_found", path: null, version: null, versionSource: null, issue: "entry_missing" };
    try {
      const pkg = await readAppxPackage("Claude");
      if (!pkg) return result;
      const found = {
        ...result,
        status: "found",
        path: typeof pkg.InstallLocation === "string" ? pkg.InstallLocation : null,
        issue: "version_unavailable",
      };
      const version = typeof pkg.Version === "string" ? productVersion(pkg.Version.replace(/^(\d+\.\d+\.\d+)\.0$/, "$1")) : null;
      return version ? { ...found, version, versionSource: "appx manifest", issue: null } : found;
    } catch {
      return { ...result, status: "error", issue: "discovery_failed" };
    }
  }

  // The DSH desktop app. Its version is the product version the package
  // manifest carries, read from inside the Electron archive: the executable's
  // own resource is the Electron artifact version (44.0.0 for every Electron
  // build, so it can never answer "which DSH is installed"), and the bundled
  // runtime manifest (`dsh/package.json` inside the archive) reports the
  // runtime's version rather than the app's — for the shipped build both are
  // 0.2.0-rc.2, but the app's own version is the one the official feed keys
  // on. remoteId is "dsh-desktop" so the panel queries the desktop release
  // feed for it, and the update is run by the app's own signed installer.
  async function inspectDshDesktop() {
    const result = { kind: "desktop", remoteId: "dsh-desktop", status: "not_found", path: null, version: null, versionSource: null, issue: "entry_missing" };
    try {
      const path = resolveDshDesktopExecutable(base);
      if (!isFile(path)) return result;
      const found = { ...result, status: "found", path, issue: "version_unavailable" };
      const version = asarProductVersion("dsh-desktop", join(dirname(path), "resources", "app.asar"));
      return version ? { ...found, version, versionSource: "app.asar/package.json", issue: null } : found;
    } catch (error) {
      if (missing(error) && result.status !== "found") return result;
      return { ...result, status: "error", issue: ["EACCES", "EPERM"].includes(error.code) ? "access_denied" : "discovery_failed" };
    }
  }

  // ZCode 的 CLI 形态（zcode 端点的第二条安装记录）：显式配置制，唯一入口是
  // ZCODE_CLI_EXECUTABLE 绝对路径覆盖，产品不内置默认路径。不能裸用通用
  // inspect，有三处定制：resolveZcodeCliExecutable 解析不到返回 null 而不是
  // 抛错，须先判 null 再探存在性（裸传给 isFile 会 TypeError 落进 error 态），
  // 缺失如实走 not_found；CLI 形态不参团官方版本比对，remoteId 恒为 null，
  // 否则关于页会拿它去查 /api/environment/latest/<id> 撞白名单 404；.mjs 在
  // Windows 上不能直接执行，版本从入口附近的包清单读，不走 probeVersion。
  async function inspectZcodeCli() {
    const result = { kind: "cli", remoteId: null, status: "not_found", path: null, version: null, versionSource: null, issue: "entry_missing" };
    try {
      const path = resolveZcodeCliExecutable(base);
      if (path === null || !isFile(path)) return result;
      const found = { ...result, status: "found", path, issue: "version_unavailable" };
      const version = zcodeCliVersion(path);
      return version ? { ...found, version, versionSource: "package.json", issue: null } : found;
    } catch (error) {
      if (missing(error) && result.status !== "found") return result;
      return { ...result, status: "error", issue: ["EACCES", "EPERM"].includes(error.code) ? "access_denied" : "discovery_failed" };
    }
  }

  // WorkBuddy 的两条安装记录：CLI 内核（入口在 app.asar.unpacked 内，不在 PATH）
  // 与桌面壳。两条 remoteId 恒为 null —— 没有可核验的官方版本源，交出去只会让
  // 关于页去查 404（与 zcode CLI 同一条纪律）。解析失败走既有降级路径。
  async function inspectWorkbuddyCli() {
    const result = { kind: "cli", remoteId: null, status: "not_found", path: null, version: null, versionSource: null, issue: "entry_missing" };
    try {
      const path = resolveWorkbuddyExecutable(base);
      if (typeof path !== "string" || !isFile(path)) return result;
      const found = { ...result, status: "found", path, issue: "version_unavailable" };
      const version = workbuddyCliVersion(path);
      return version ? { ...found, version, versionSource: "package.json", issue: null } : found;
    } catch (error) {
      if (missing(error) && result.status !== "found") return result;
      return { ...result, status: "error", issue: ["EACCES", "EPERM"].includes(error.code) ? "access_denied" : "discovery_failed" };
    }
  }

  // 桌面端版本从 Electron 归档里的 package.json 读（纯 Node 解析 asar 头，
  // 复用 readAsarPackageVersion；包名不是 @genie/workbuddy-desktop 就不报版本）。
  async function inspectWorkbuddyDesktop() {
    const result = { kind: "desktop", remoteId: null, status: "not_found", path: null, version: null, versionSource: null, issue: "entry_missing" };
    try {
      const path = resolveWorkbuddyDesktopExecutable(base);
      if (!isFile(path)) return result;
      const found = { ...result, status: "found", path, issue: "version_unavailable" };
      const version = asarProductVersion("workbuddy-desktop", join(dirname(path), "resources", "app.asar"));
      return version ? { ...found, version, versionSource: "app.asar/package.json", issue: null } : found;
    } catch (error) {
      if (missing(error) && result.status !== "found") return result;
      return { ...result, status: "error", issue: ["EACCES", "EPERM"].includes(error.code) ? "access_denied" : "discovery_failed" };
    }
  }

  // Look beyond the launcher's default only for a missing CLI. A PATH match
  // alone is never sufficient to select an installation or execute a probe.
  async function inspectCli(id, resolver, toolsPromise) {
    const current = await inspect(id, "cli", !updates && id === "codex" ? resolveCodexShim : resolver);
    const pkg = id === "opencode" ? "@opencode/cli" : CLIENT_PACKAGE_NAMES[id];
    if (!updates || !pkg || current.status !== "not_found" || base[`${id.toUpperCase()}_EXECUTABLE`]) return current;
    const tools = await toolsPromise;
    for (const prefix of directories([tools?.prefix, ...npmRoots(base)])) {
      if (prefix.toLowerCase() === defaultPrefix(base).toLowerCase()) continue;
      try {
        const root = join(prefix, "node_modules", pkg);
        const manifest = JSON.parse(readText(join(root, "package.json")));
        if (manifest?.name !== pkg || !parseVersion(manifest.version)) continue;
        let entry;
        if (id === "opencode") {
          entry = resolveOpencodeExecutable(base, { ...resolverIo, npmPrefix: prefix });
        } else {
          const bin = typeof manifest.bin === "string" ? manifest.bin : manifest.bin?.[id];
          if (!bin) continue;
          entry = resolve(root, bin);
          if (!entry.toLowerCase().startsWith(root.toLowerCase() + "\\")) continue;
          const shim = join(prefix, id + ".cmd");
          if (id !== "claude" && npmTarget(shim, id)?.toLowerCase() !== entry.toLowerCase()) continue;
        }
        if (!isFile(entry)) continue;
        const item = await inspect(id, "cli", () => entry);
        if (item.version === manifest.version && !item.issue) return { ...item, updateOnly: true };
      } catch { /* Incomplete candidates cannot establish package ownership. */ }
    }
    return current;
  }

  function management(id, item, tools) {
    if (item.kind !== "cli") return null;
    if (["grok", "qoder"].includes(id)) return "native";
    const name = id === "opencode" ? "@opencode/cli" : CLIENT_PACKAGE_NAMES[id];
    if (!name) return null;
    if (base[`${id.toUpperCase()}_EXECUTABLE`]) return "external";
    const prefix = tools?.prefix;
    if (!prefix) return "unavailable";
    const root = join(prefix, "node_modules", name);
    try {
      if (item.status === "not_found") {
        if (io.existsSync(root) || [".cmd", ".ps1", ".exe", ""].some(ext => io.existsSync(join(prefix, id + ext)))) return "conflict";
        return "npm";
      }
      if (!item.path || !item.version || item.issue) return "external";
      const inside = (dir, file) => resolve(file).toLowerCase().startsWith(resolve(dir).toLowerCase() + "\\");
      if (id === "opencode") {
        const pkg = JSON.parse(readText(join(root, "package.json")));
        const variant = Object.keys(pkg?.optionalDependencies ?? {}).find(key =>
          key.startsWith("@opencode/cli-windows-") && inside(join(prefix, "node_modules", key), item.path));
        if (pkg?.name !== name || pkg.version !== item.version || (!inside(root, item.path) && !variant)) return "external";
      } else if (!inside(root, item.path)) return "external";
      if (io.lstatSync(root).isSymbolicLink()) return "external";
      return "npm";
    } catch { return "external"; }
  }

  let cache = null;
  let pending = null;
  let generation = 0;
  async function collect(at, epoch, target) {
    let detectedNode = null;
    const needsTools = updates && (!target || (target.form === "cli" && target.clientId !== "qoder"));
    const toolsPromise = needsTools ? resolveTools({ base, io, onNode: node => { detectedNode ??= node; } }).catch(() => null) : null;
    const selected = CLIENTS.filter(([id]) => !target || target.clientId === id);
    const clients = await Promise.all(selected.map(async ([id, name, resolver]) => {
      const checks = [];
      const add = (form, check, edition) => {
        if (target && (target.form !== form || (target.edition && target.edition !== edition))) return;
        checks.push(check());
      };
      if (id === "workbuddy") {
        add("cli", inspectWorkbuddyCli);
        add("desktop", inspectWorkbuddyDesktop);
      } else if (id === "qoder") {
        add("cli", () => inspect("qoder-cli", "cli", resolveQoderCliExecutable, { edition: "intl" }), "intl");
        add("desktop", () => inspect(id, "desktop", resolver, { edition: "intl" }), "intl");
        add("cli", () => inspect("qoder-cli-cn", "cli", resolveQoderCnCliLaunchExecutable, { edition: "cn" }), "cn");
        add("desktop", () => inspect("qoder-cn", "desktop", resolveQoderCnDesktopExecutable, { edition: "cn", remoteId: "qoder-desktop-cn" }), "cn");
      } else if (DESKTOP_CLIENTS.has(id)) {
        add("desktop", () => inspect(id, "desktop", resolver));
        if (id === "zcode") add("cli", inspectZcodeCli);
      } else {
        add("cli", () => inspectCli(id, resolver, toolsPromise));
        if (id === "codex") add("desktop", inspectCodexDesktop);
        if (id === "dsh") add("desktop", inspectDshDesktop);
        if (id === "claude") add("desktop", inspectClaudeDesktop);
        if (id === "kimi") add("desktop", () => inspect("kimi-desktop", "desktop", resolveKimiDesktopExecutable));
      }
      return { id, name, entryForms: CLIENT_ENTRY_FORMS[id], installations: await Promise.all(checks) };
    }));
    const tools = await toolsPromise;
    for (const { id, installations } of clients) {
      for (const item of installations) {
        const source = updates && management(id, item, tools);
        if (source) item.management = source;
      }
    }
    const state = { platform: process.platform, nodeVersion: process.version, tools, clients };
    if (!tools && detectedNode) state.detectedNode = detectedNode;
    if (!target && epoch === generation) cache = { at, state };
    return state;
  }

  async function getState({ force = false, target } = {}) {
    const at = now();
    if (target) {
      if (!force && cache && at - cache.at < ttl) return cache.state;
      if (force) {
        // A previously collected full snapshot can no longer vouch for this installation.
        generation++;
        cache = pending = null;
      }
      return collect(at, generation, target);
    }
    if (!force && pending) return pending;
    if (!force && cache && at - cache.at < ttl) return cache.state;
    const epoch = ++generation;
    pending = collect(at, epoch).finally(() => { if (epoch === generation) pending = null; });
    return pending;
  }
  return { getState };
}
