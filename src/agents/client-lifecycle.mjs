import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { dirname, isAbsolute, join } from "node:path";
import * as fs from "node:fs";
import { Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { resolveHttpProxy, openViaProxy } from "../ops/net-proxy.mjs";
import { runNpmInstall } from "./npm-install.mjs";
import { clientCommand } from "./client-command.mjs";
import { tmpdir } from "node:os";
import { compareVersions, parseVersion } from "../ops/version-check.mjs";

// npm 全局安装的客户端：本地检测（environment-service）读的就是这些包在 npm
// 全局目录里的落点，所以“更新/安装”也走 npm，两个方向口径一致。zcode 的桌面端是
// 图形程序、CLI 是显式配置制（ZCODE_CLI_EXECUTABLE 指定入口），都没有对应的 npm 包，在这里缺席即代表“面板不代管
// 它的更新”；qoder 的 CLI 执行体是原生二进制，更新走下面 NATIVE_CLIENTS 的自升级通道。
export const CLIENT_PACKAGES = Object.freeze({
  claude: "@anthropic-ai/claude-code",
  codex: "@openai/codex",
  opencode: "@opencode/cli",
  pi: "@earendil-works/pi-coding-agent",
  kimi: "@moonshot-ai/kimi-code",
  dsh: "@deepseek-ai/dsh",
});

// 执行体不是 npm 全局包、但官方分发在 npm 上的客户端（Grok Build）：先跑它自身的
// 升级命令，失败才降级到 npm 安装。npm 那一跳必须钉住服务端查到的官方版本、并把
// registry 显式指回官方源——用户 npm 配置的 registry 可能停在同步落后的镜像上
// （实测有镜像源的 @xai-official/grok latest 落后整条大版本），`@latest` 在那种机器上
// 会把执行体降级。allowScripts 同理不能省：把新二进制安置进 ~/.grok/bin 的正是该包的
// postinstall，而 npm 的脚本白名单默认不放行它，被拦下就成「命令成功、版本没动」。
// qoder 同型（Bun 单文件 qodercli.exe）但只跑自身的 `qodercli update`：spec 里没有
// package 即没有 npm 兜底——npm 上的 @qoder-ai/qodercli（CN 区镜像
// @qodercn-ai/qoderclicn）只是官方版本探测渠道，拿它兜底安装已被明确否决（会把原生
// 单文件执行体换成另一种安装形态），升级失败就如实报失败，不留第二跳。双区域版的
// 执行体由面板按在装记录的路径喂进来（commandPath），intl/CN 各跑各的 update。
export const NATIVE_CLIENTS = Object.freeze({
  grok: Object.freeze({
    package: "@xai-official/grok",
    registry: "https://registry.npmjs.org",
    updateArgs: Object.freeze(["update"]),
  }),
  qoder: Object.freeze({
    updateArgs: Object.freeze(["update"]),
  }),
});

// Codex 桌面版由 Store 托管。只能升级现有安装，是否生效由 worker 复测。
export const WINGET_CLIENTS = Object.freeze({
  codex: Object.freeze({
    packageId: "9PLM9XGG6VKS",
    storeUrl: "ms-windows-store://pdp/?productid=9PLM9XGG6VKS",
  }),
});

// 走官渠发布文件升级的桌面客户端：DSH 桌面端（官方 Electron 包）。它的发布源就是
// 它自己更新通道读的那份 nightly.yml（见 release-service 的 "dsh-desktop" 条目），
// 包里带 electron-builder 的 sha512，安装包是 NSIS 安装器——同一份文件由这条腿自
// 己下载、自己验摘要、再按该项目的安装参数静默执行，全程不经过任何商店或第三方工具。
//
// 安装参数取自包内 electron-updater 的 NsisUpdater.doInstall：`--updated` 是「这是一次
// 更新」的标记（装完由安装器重启应用），`/S` 是静默。这里不追加 `--force-run`，并额外
// 传 `/D=<安装目录>`：electron-updater 装完会把应用拉起来，而面板正在服务这次更新，
// 抢在收尾前重启应用会让「更新完成」的判定跑在一个刚被替换的安装目录上。
//
// 摘要不合就中止、绝不落盘执行；应用在跑时不装（Windows 下正在使用的文件换不掉，
// 硬装只会留下半个安装）。
export const OFFICIAL_FEED_CLIENTS = Object.freeze({
  dsh: Object.freeze({
    displayName: "DeepSeek Harness",
    // 与 app-update.yml 的 provider/url/channel 是同一份事实。
    feedUrl: "https://download.deepseek.com/dsh-desk/feeds/win-x64/nightly.yml",
    processName: "DeepSeek Harness",
  }),
});

// 桌面形态走官渠 MSIX 升级的客户端：claude 桌面端不在任何包管理器里，官方更新
// 通道是「元数据端点拿版本与 MSIX 直链 → Invoke-WebRequest 下载 → 验签 →
// Add-AppxPackage」。元数据与下载一律走 Invoke-WebRequest：本机官渠必须经系统
// 代理，而 Node fetch 不读系统代理。装包只认 Anthropic 签名（publisherPattern）；
// 桌面壳在跑时不装（正在运行的包文件被占用，装了也换不上）。
export const OFFICIAL_MSIX_CLIENTS = Object.freeze({
  claude: Object.freeze({
    packageName: "Claude",
    displayName: "Claude",
    metadataUrl: "https://api.anthropic.com/api/desktop/win32/x64/msix/update",
    publisherPattern: "Anthropic, PBC",
  }),
});

// 可选的目标。每次请求只允许执行其中一个。
export function clientLifecycleLegs(id) {
  const kind = clientLifecycleKind(id);
  if (!kind) return Object.freeze([]);
  const legs = [{ form: "cli", kind }];
  if (Object.hasOwn(WINGET_CLIENTS, id)) legs.push({ form: "desktop", kind: "winget" });
  if (Object.hasOwn(OFFICIAL_MSIX_CLIENTS, id)) legs.push({ form: "desktop", kind: "official-msix" });
  if (Object.hasOwn(OFFICIAL_FEED_CLIENTS, id)) legs.push({ form: "desktop", kind: "official-feed" });
  return Object.freeze(legs);
}

export const CLIENT_ACTIONS = Object.freeze(["install", "update"]);
const NATIVE_ACTIONS = Object.freeze(["update"]);

// 面板能代管生命周期的客户端与执行形态；null 表示只能给官方入口、面板不执行任何写入。
// 用自身属性判定：普通对象会从原型链上捡到 constructor/toString 这类名字。
export function clientLifecycleKind(id) {
  if (typeof id !== "string") return null;
  if (Object.hasOwn(CLIENT_PACKAGES, id)) return "npm";
  return Object.hasOwn(NATIVE_CLIENTS, id) ? "native" : null;
}

// 该客户端可接受的动作。原生自更新的客户端只有「更新」：未安装时面板不代装，
// 从裸装起把用户切进哪种安装形态不该由一个按钮代劳。
export function clientLifecycleActions(id) {
  const kind = clientLifecycleKind(id);
  return kind === "npm" ? CLIENT_ACTIONS : kind === "native" ? NATIVE_ACTIONS : [];
}

function tailLines(text, limit, maxChars) {
  const lines = String(text ?? "").split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  const tail = lines.slice(Math.max(0, lines.length - limit)).join("\n");
  return tail.length > maxChars ? tail.slice(tail.length - maxChars) : tail;
}

async function runNativeSelfUpdate(options) {
  const { id, commandPath, spawn, timeoutMs, maxOutputChars } = options;
  const spec = NATIVE_CLIENTS[id];
  const command = clientCommand(commandPath, spec.updateArgs[0]);
  if (!command) return { ok: false, unsupported: true };
  const result = await new Promise(done => {
    spawn(command.file, command.args, {
      ...command.options, timeout: timeoutMs, windowsHide: true, maxBuffer: 4 * 1024 * 1024, encoding: "utf8",
    }, (error, stdout, stderr) => done({
      ok: !error, timedOut: !!error?.killed || error?.code === "ETIMEDOUT",
      output: tailLines(stderr || stdout, 8, maxOutputChars),
    }));
  });
  if (result.ok || result.timedOut || !spec.package || process.env.GROK_EXECUTABLE || !options.tools) return result;
  return runNpmInstall({ ...options, pkg: spec.package });
}

const WINGET_NO_UPGRADE = /找不到可用的升级|没有可用的升级|no applicable (?:upgrade|update)|no available upgrade found/i;

function runWingetUpdate({ spec, spawn, timeoutMs, maxOutputChars }) {
  const args = ["upgrade", "--exact", "--id", spec.packageId, "--source", "msstore", "--silent", "--disable-interactivity"];
  return new Promise((done) => {
    spawn(
      "winget",
      args,
      { timeout: timeoutMs, windowsHide: true, maxBuffer: 4 * 1024 * 1024, encoding: "utf8" },
      (error, stdout, stderr) => {
        const raw = `${stdout ?? ""}\n${stderr ?? ""}`.trim();
        const output = tailLines(raw, 8, maxOutputChars);
        if (error && error.code === "ENOENT") return done({ ok: false, wingetMissing: true, output });
        if (error?.killed) return done({ ok: false, timedOut: true, output });
        const noUpgrade = error?.code === 43 || (error?.code >>> 0) === 0x8A15002B || WINGET_NO_UPGRADE.test(raw);
        if (!error || noUpgrade) {
          return done({ ok: true, noUpgrade, timedOut: false, output });
        }
        done({ ok: false, timedOut: Boolean(error.killed), output });
      },
    );
  });
}

// 商店页降级：winget 拉不动时把官方商店条目页打开给用户自己点。explorer 拉起即走，
// 与其退出码无关；spawn 都失败才算没打开。注入替身可能不返回子进程，unref 逐层可选。
function openStorePage({ spec, spawn }) {
  try {
    // 不能带 windowsHide：explorer 衍生的窗口会继承 SW_HIDE（商店页/文件夹隐形），不传。
    const child = spawn("explorer.exe", [spec.storeUrl], { detached: true, stdio: "ignore" }, () => {});
    child?.unref?.();
    return true;
  } catch {
    return false;
  }
}

// 官渠 MSIX 腿的 PowerShell 脚本。动态值（远端给的下载地址、本机路径、device_id）
// 一律经环境变量传入，脚本体里没有任何字符串拼接面；全部走注入的 spawn，
// execFile 口径（-NoProfile -Command，不经 shell），JS 侧只解析 stdout。
const PS_MSIX_INSTALLED = String.raw`$p = Get-AppxPackage -Name $env:ANYS_MSIX_PACKAGE -ErrorAction SilentlyContinue | Select-Object -First 1; if ($p) { [string]$p.Version }`;

// 元数据响应的版本字段是 currentRelease（version 兜底）；
// 直链字段名没有留存样本，按形态认：第一个以 .msix 结尾的 https 字符串即安装包地址。
const PS_MSIX_METADATA = String.raw`$ProgressPreference = 'SilentlyContinue'
try {
  $uri = $env:ANYS_MSIX_METADATA_URL
  if ($env:ANYS_MSIX_DEVICE_ID) { $uri = $uri + '?device_id=' + [uri]::EscapeDataString($env:ANYS_MSIX_DEVICE_ID) }
  $j = (Invoke-WebRequest -Uri $uri -UseBasicParsing).Content | ConvertFrom-Json
  $version = $null
  if ($j.currentRelease) { $version = [string]$j.currentRelease } elseif ($j.version) { $version = [string]$j.version }
  $link = $null
  foreach ($prop in $j.PSObject.Properties) {
    if ($prop.Value -is [string] -and $prop.Value -match '^https://\S+\.msix([?#].*)?$') { $link = $prop.Value; break }
  }
  if (-not $version -or -not $link) { exit 1 }
  @{ version = $version; url = $link } | ConvertTo-Json -Compress
} catch { exit 1 }`;

// 只挡桌面壳：MSIX 进程路径形如 C:\Program Files\WindowsApps\Claude_<版本>\…；
// CLI 引擎 claude.exe 同名但落在别处，不算。
const PS_MSIX_RUNNING = String.raw`$found = @(Get-Process -ErrorAction SilentlyContinue | Where-Object { try { $_.Path -like ('*\WindowsApps\' + $env:ANYS_MSIX_PACKAGE + '_*') } catch { $false } }); if ($found.Count -gt 0) { 'running' }`;

const PS_MSIX_DOWNLOAD = String.raw`$ProgressPreference = 'SilentlyContinue'
try { Invoke-WebRequest -Uri $env:ANYS_MSIX_URL -OutFile $env:ANYS_MSIX_OUT -UseBasicParsing }
catch { Remove-Item $env:ANYS_MSIX_OUT -Force -ErrorAction SilentlyContinue; exit 1 }`;

const PS_MSIX_SIGNATURE = String.raw`$ErrorActionPreference = 'Stop'
$s = Get-AuthenticodeSignature -LiteralPath $env:ANYS_MSIX_OUT
Add-Type -AssemblyName System.IO.Compression.FileSystem
$zip = [IO.Compression.ZipFile]::OpenRead($env:ANYS_MSIX_OUT)
try {
  $reader = New-Object IO.StreamReader($zip.GetEntry('AppxManifest.xml').Open())
  try { [xml]$manifest = $reader.ReadToEnd() } finally { $reader.Dispose() }
  $id = $manifest.Package.Identity
  $existing = Get-AppxPackage -Name $env:ANYS_MSIX_PACKAGE | Select-Object -First 1
  @{ status = [string]$s.Status; signer = [string]$s.SignerCertificate.Subject; name = [string]$id.Name; version = [string]$id.Version; samePublisher = [bool]($existing.Publisher -and $existing.Publisher -eq $id.Publisher) } | ConvertTo-Json -Compress
} finally { $zip.Dispose() }`;

const PS_MSIX_INSTALL = String.raw`Add-AppxPackage -Path $env:ANYS_MSIX_OUT -ErrorAction Stop`;

// MSIX 包近 300MB，慢代理下其余 PS 调用的腿超时不够用，下载这步单独放宽。
const MSIX_DOWNLOAD_TIMEOUT_MS = 30 * 60 * 1000;

function runPowerShell({ script, env = {}, spawn, timeoutMs, maxOutputChars }) {
  return new Promise((done) => {
    spawn(
      "powershell",
      ["-NoProfile", "-Command", script],
      { timeout: timeoutMs, windowsHide: true, maxBuffer: 4 * 1024 * 1024, encoding: "utf8", env: { ...process.env, ...env } },
      (error, stdout, stderr) => {
        done({
          ok: !error,
          timedOut: Boolean(error?.killed),
          stdout: String(stdout ?? ""),
          output: tailLines(`${stdout ?? ""}\n${stderr ?? ""}`.trim(), 8, maxOutputChars),
        });
      },
    );
  });
}

function lastJsonLine(stdout) {
  const line = String(stdout ?? "").split(/\r?\n/).map((l) => l.trim()).filter(Boolean).pop() ?? "";
  try { return JSON.parse(line); } catch { return null; }
}

// 发布文件（electron-builder 的 channel 文件）读法。这里只认「版本 + 指向安装包
// 的 url + sha512 + size」四件事实，字段缺失即判为读不出——宁可报失败也不猜。
//
// 两个形态细节是这段解析存在的全部理由，写成普通 YAML 直觉就会读错：
//   * 折叠标量：`- url: >-` 后面缩进的那一行才是值，`>` 那个标记本身不是值；
//   * `sha512` 在文件里出现两次——`files[]` 里那次是这条安装包的摘要，文件顶层
//     那次是整条 channel 的摘要。把顶层那个当成安装包摘要，校验就会拿错误的值
//     去比（实测会让「摘要不符」这条防线静默失效）。
// 于是状态机按缩进认条目：`- url:` 开启一条文件条目，其后同级缩进的 `sha512`
// 属于该条目；文件顶层的 `path:`/`sha512:`（缩进更浅）不属于任何条目，忽略。
//
// 下载地址必须是 https，且与发布文件同源：那份文件的绝对地址由官方镜像给出，
// 我们不接受它把我们指向别处。
function parseOfficialFeed(text, feedUrl) {
  const lines = text.replace(/^\uFEFF/, "").split(/\r?\n/);
  const scalar = (group) => group[0] ?? group[1] ?? group[2] ?? null;
  const indentOf = (line) => line.length - line.trimStart().length;
  let version = null;
  const files = [];
  let current = null;
  let itemIndent = null; // 当前文件条目的字段缩进；更浅的 sha512 是顶层字段
  let pending = null; // 上一行是裸的块指示符，值在下一行
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (pending !== null) {
      const apply = pending;
      pending = null;
      apply(line);
      continue;
    }
    const blockKey = /^(?:-\s*)?(version|url|sha512)\s*:\s*[|>][-+]?\s*$/.exec(line);
    if (blockKey !== null) {
      const key = blockKey[1];
      const indent = indentOf(rawLine);
      pending = (value) => {
        if (key === "version") { version = value; return; }
        if (key === "url") {
          current = { url: value };
          itemIndent = indent;
          files.push(current);
          return;
        }
        // sha512：只收属于当前条目的那一次。
        if (current !== null && itemIndent !== null && indent >= itemIndent) current.sha512 = value;
      };
      continue;
    }
    const versionMatch = /^version\s*:\s*(?:"([^"\\]*)"|'([^']*)'|([^\s#'"]+))/.exec(line);
    if (versionMatch) { version = scalar(versionMatch.slice(1)); continue; }
    const urlMatch = /^-\s*url\s*:\s*(?:"([^"]+)"|'([^']+)'|([^\s#'"]+))/.exec(line);
    if (urlMatch) {
      current = { url: scalar(urlMatch.slice(1)) };
      itemIndent = indentOf(rawLine);
      files.push(current);
      continue;
    }
    if (current === null || itemIndent === null || indentOf(rawLine) < itemIndent) continue;
    const shaMatch = /^sha512\s*:\s*(?:"([^"]+)"|'([^']+)'|([^\s#'"]+))/.exec(line);
    if (shaMatch) { current.sha512 = scalar(shaMatch.slice(1)); continue; }
    const sizeMatch = /^size\s*:\s*(\d+)\s*$/.exec(line);
    if (sizeMatch) current.size = Number(sizeMatch[1]);
  }
  const parsed = parseVersion(version);
  if (!parsed) return null;
  const feedOrigin = new URL(feedUrl).origin;
  const resolved = files.map((file) => {
    if (typeof file.url !== "string") return null;
    try {
      const url = new URL(file.url, feedUrl);
      if (url.protocol !== "https:" || url.origin !== feedOrigin || url.username || url.password || !/\.exe$/i.test(url.pathname)) return null;
      return { url: url.href, sha512: file.sha512 ?? null, size: Number.isSafeInteger(file.size) ? file.size : null };
    } catch { return null; }
  }).filter((file) => file !== null && typeof file.sha512 === "string" && /^[A-Za-z0-9+/]{86}==$/.test(file.sha512)
    && file.size > 0 && file.size <= 1024 * 1024 * 1024);
  return resolved.length === 0 ? null : { version, file: resolved[0] };
}

async function openDownload(url, timeoutMs, fetchFn) {
  const signal = AbortSignal.timeout(timeoutMs);
  if (fetchFn === fetch) {
    const proxyUrl = await resolveHttpProxy().catch(() => null);
    if (proxyUrl) {
      try { return await openViaProxy({ url, proxyUrl, signal }); }
      catch { signal.throwIfAborted(); }
    }
  }
  const response = await fetchFn(url, { signal, credentials: "omit", redirect: "error" });
  return { ok: response.ok, stream: response.body, close: () => response.body?.cancel().catch(() => {}) };
}

async function readFeed(url, fetchFn, timeoutMs) {
  const response = await openDownload(url, Math.min(timeoutMs, 30000), fetchFn);
  try {
    if (!response.ok) throw new Error("feed");
    const chunks = [];
    let size = 0;
    for await (const chunk of response.stream) {
      size += chunk.length;
      if (size > 1024 * 1024) throw new Error("size");
      chunks.push(chunk);
    }
    return parseOfficialFeed(Buffer.concat(chunks).toString("utf8"), url);
  } finally { response.close(); }
}

async function downloadInstaller(file, path, fetchFn, timeoutMs) {
  const response = await openDownload(file.url, timeoutMs, fetchFn);
  try {
    if (!response.ok) throw new Error("download");
    const hash = createHash("sha512");
    let size = 0;
    const verify = new Transform({
      transform(chunk, encoding, next) {
        size += chunk.length;
        if (size > file.size) return next(Object.assign(new Error("size"), { code: "SIZE_MISMATCH" }));
        hash.update(chunk);
        next(null, chunk);
      },
    });
    await pipeline(response.stream, verify, fs.createWriteStream(path, { flags: "wx" }));
    return size === file.size && hash.digest("base64") === file.sha512;
  } finally { response.close(); }
}

function runInstaller({ installerPath, spec, spawn, timeoutMs, maxOutputChars }) {
  // NSIS requires /D= to be last and unquoted, even with spaces.
  const args = ["--updated", "/S", `/D=${spec.installDir}`];
  return new Promise((done) => {
    spawn(
      installerPath,
      args,
      { timeout: timeoutMs, windowsHide: true, windowsVerbatimArguments: true, maxBuffer: 4 * 1024 * 1024, encoding: "utf8" },
      (error, stdout, stderr) => {
        const output = tailLines(`${stdout ?? ""}\n${stderr ?? ""}`.trim(), 8, maxOutputChars);
        done({ ok: !error, timedOut: Boolean(error?.killed), output });
      },
    );
  });
}

// tasklist 判活：桌面端是否在跑。读不出来时按「在跑」处理——装不了总比硬装坏好。
function desktopProcessRunning({ processName, spawn }) {
  return new Promise((done) => {
    spawn(
      "tasklist",
      ["/FI", `IMAGENAME eq ${processName}.exe`, "/NH", "/FO", "CSV"],
      { timeout: 15000, windowsHide: true, maxBuffer: 1024 * 1024, encoding: "utf8" },
      (error, stdout) => {
        if (error) return done(true);
        const text = String(stdout ?? "");
        if (/no tasks are running|没有运行的任务/i.test(text)) return done(false);
        return done(new RegExp(`"${processName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\.exe"`, "i").test(text));
      },
    );
  });
}

async function runOfficialFeedUpdate(spec, options) {
  const { spawn, fetchFn, timeoutMs, commandPath, targetVersion, checkReady } = options;
  let dir;
  let phase = "metadata";
  try {
    const feed = await readFeed(spec.feedUrl, fetchFn, timeoutMs);
    if (!feed || feed.version !== targetVersion) return { ok: false, reason: "feed_changed", message: "无法确认更新版本，请重新检测" };
    const busy = () => desktopProcessRunning({ processName: spec.processName, spawn });
    if (await busy()) return { ok: false, appRunning: true };
    phase = "download";
    dir = fs.mkdtempSync(join(tmpdir(), "anyswitch-dsh-"));
    const installerPath = join(dir, "setup.exe");
    if (!await downloadInstaller(feed.file, installerPath, fetchFn, timeoutMs)) {
      return { ok: false, reason: "installer_integrity", message: "安装包校验失败" };
    }
    if (await busy() || !await checkReady()) return { ok: false, appRunning: true };
    phase = "install";
    return await runInstaller({ ...options, installerPath, spec: { installDir: dirname(commandPath) } });
  } catch (error) {
    if (error?.code === "SIZE_MISMATCH") return { ok: false, reason: "installer_size", message: "安装包校验失败" };
    const message = { metadata: "无法获取安装信息", download: "安装包下载失败", install: "安装失败" }[phase];
    return { ok: false, reason: "feed_" + phase, timedOut: error?.name === "TimeoutError", message };
  } finally {
    if (dir) fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  }
}

function readMsixDeviceId(io) {
  const localAppData = process.env.LOCALAPPDATA;
  if (!localAppData) return null;
  for (const dir of ["Claude-3p", "Claude"]) {
    try {
      const decoded = Buffer.from(String(io.readFileSync(join(localAppData, dir, "ant-did"), "utf8")).trim(), "base64").toString("utf8").trim();
      if (decoded) return decoded;
    } catch { /* 这份没有就试下一份 */ }
  }
  return null;
}

// MSIX 清单版本是四段（1.37937.1.0），比照 codex 先例把尾部 .0 剥成三段再比对。
function normalizeMsixVersion(value) {
  return String(value ?? "").trim().replace(/^(\d+\.\d+\.\d+)\.0$/, "$1");
}

// 官渠 MSIX 桌面腿：查已装版本 → 读 device_id → 拉元数据 → 比对 → 挡运行中的
// 桌面壳 → 下载 → 验签 → 安装。网络类失败（元数据、下载）归 networkError，验签
// 不过即中止，桌面壳在跑归 appRunning，其余是非零退出的普通失败。
async function runOfficialMsixUpdate(spec, { spawn, io, timeoutMs, maxOutputChars, installedVersion: expected, checkReady }) {
  const ps = (script, env = {}, timeout = timeoutMs) => runPowerShell({ script, env, spawn, timeoutMs: timeout, maxOutputChars });
  const psEnv = { ANYS_MSIX_PACKAGE: spec.packageName };
  // 查不到已装包＝桌面形态不在，这条腿不代装（首装形态不该由更新按钮代劳）。
  const installed = await ps(PS_MSIX_INSTALLED, psEnv);
  const installedVersion = normalizeMsixVersion(installed.stdout);
  if (!installed.ok || installedVersion !== expected || !/^\d+\.\d+\.\d+$/.test(installedVersion)) {
    return { ok: false, timedOut: installed.timedOut, output: installed.output };
  }
  const meta = await ps(PS_MSIX_METADATA, { ...psEnv, ANYS_MSIX_METADATA_URL: spec.metadataUrl, ANYS_MSIX_DEVICE_ID: readMsixDeviceId(io) ?? "" });
  const metadata = meta.ok ? lastJsonLine(meta.stdout) : null;
  if (typeof metadata?.version !== "string" || typeof metadata?.url !== "string") {
    return { ok: false, networkError: true, reason: "msix_metadata", message: "无法获取安装信息", timedOut: meta.timedOut, output: meta.output };
  }
  const targetVersion = normalizeMsixVersion(metadata.version);
  const order = compareVersions(installedVersion, targetVersion);
  if (order === null || !/^https:\/\/[^/\s]+\/[^\s]+\.msix(?:[?#].*)?$/i.test(metadata.url)) return { ok: false, reason: "msix_metadata", message: "无法获取安装信息" };
  if (order >= 0) return { ok: true, noUpgrade: true, timedOut: false, output: "" };
  const running = await ps(PS_MSIX_RUNNING, psEnv);
  if (!running.ok || /^running$/m.test(running.stdout.trim())) return { ok: false, appRunning: true, timedOut: false, output: running.output };
  const dir = fs.mkdtempSync(join(tmpdir(), "anyswitch-msix-"));
  const packagePath = join(dir, "Claude.msix");
  try {
    const download = await ps(PS_MSIX_DOWNLOAD, { ...psEnv, ANYS_MSIX_URL: metadata.url, ANYS_MSIX_OUT: packagePath }, MSIX_DOWNLOAD_TIMEOUT_MS);
    if (!download.ok) return { ok: false, networkError: true, reason: "msix_download", message: "安装包下载失败", timedOut: download.timedOut, output: download.output };
    const sig = await ps(PS_MSIX_SIGNATURE, { ...psEnv, ANYS_MSIX_OUT: packagePath });
    const signature = sig.ok ? lastJsonLine(sig.stdout) : null;
    if (signature?.status !== "Valid" || signature?.name !== spec.packageName || signature.samePublisher !== true
      || normalizeMsixVersion(signature.version) !== targetVersion
      || !String(signature.signer ?? "").split(/,\s*(?=[A-Z]+=)/).includes(`CN="${spec.publisherPattern}"`)) {
      return { ok: false, reason: "msix_signature", message: "安装包校验失败", timedOut: sig.timedOut, output: sig.output };
    }
    const again = await ps(PS_MSIX_RUNNING, psEnv);
    if (!again.ok || again.stdout.trim() || !await checkReady()) return { ok: false, appRunning: true };
    const install = await ps(PS_MSIX_INSTALL, { ...psEnv, ANYS_MSIX_OUT: packagePath });
    if (!install.ok) return { ok: false, timedOut: install.timedOut, output: install.output };
    return { ok: true, timedOut: false, installedVersion: targetVersion, output: install.output };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  }
}

export async function runClientLifecycle(options = {}) {
  const { id, form = "cli", action, commandPath, targetVersion, installedVersion, checkReady } = options;
  const leg = clientLifecycleLegs(id).find(item => item.form === form);
  if (!leg || !clientLifecycleActions(id).includes(action)
    || (action === "install" && (leg.kind !== "npm" || installedVersion || commandPath))
    || (action === "update" && (!commandPath || !isAbsolute(commandPath) || !parseVersion(installedVersion)))
    || (leg.kind !== "official-msix" && (!parseVersion(targetVersion)
      || (installedVersion && compareVersions(installedVersion, targetVersion) >= 0)))) {
    return { ok: false, unsupported: true };
  }
  if (!checkReady || !await checkReady()) return { ok: false, appRunning: true };
  const shared = { spawn: execFile, io: fs, fetchFn: fetch, timeoutMs: 20 * 60 * 1000, maxOutputChars: 2000, ...options };
  switch (leg.kind) {
    case "winget": {
      const spec = WINGET_CLIENTS[id];
      const result = await runWingetUpdate({ spec, ...shared });
      if (!result.ok && !result.timedOut && !result.wingetMissing) result.storePageOpened = openStorePage({ spec, spawn: shared.spawn });
      return result;
    }
    case "official-msix": return runOfficialMsixUpdate(OFFICIAL_MSIX_CLIENTS[id], shared);
    case "official-feed": return runOfficialFeedUpdate(OFFICIAL_FEED_CLIENTS[id], shared);
    case "native": return runNativeSelfUpdate(shared);
    case "npm": return runNpmInstall({ ...shared, pkg: CLIENT_PACKAGES[id] });
  }
}
