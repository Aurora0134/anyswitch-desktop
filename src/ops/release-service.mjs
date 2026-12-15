import { acceptsRelease } from "../../desktop/update-channel.cjs";
import { compareVersions, parseVersion } from "./version-check.mjs";
import { resolveHttpProxy as resolveHttpProxyDefault, fetchViaProxy as fetchViaProxyDefault } from "./net-proxy.mjs";

const npmSource = (name, repository, url) => ({
  name,
  endpoint: `https://registry.npmjs.org/-/package/${encodeURIComponent(name)}/dist-tags`,
  source: `npm:${name}:latest`,
  url: url ?? `https://github.com/${repository}/releases`,
  field: "latest",
});

export const CLIENTS = {
  claude: npmSource("@anthropic-ai/claude-code", "anthropics/claude-code"),
  // Codex 的本地检测读的是 npm 全局 `@openai/codex` 的包清单，更新动作装的也是这个包，
  // 官方最新版本因此同查 npm dist-tag。查 GitHub Release 时两源各自发版就会出现
  // 「提示有新版本、装完版本没变」，还要分摊 api.github.com 的匿名限额。
  codex: npmSource("@openai/codex", "openai/codex"),
  opencode: npmSource("@opencode/cli", "anomalyco/opencode"),
  pi: npmSource("@earendil-works/pi-coding-agent", "earendil-works/pi"),
  kimi: npmSource("@moonshot-ai/kimi-code", "MoonshotAI/kimi-code"),
  dsh: npmSource("@deepseek-ai/dsh", "deepseek-ai/deepseek-harness"),
  // 社区插件和内核各自发版，各查对应包。
  "dsh-tui": npmSource("@deepseek-harness-tui/dsh-tui", null, "https://www.npmjs.com/package/@deepseek-harness-tui/dsh-tui"),
  // Grok Build 的执行体是原生二进制，但官方分发与它自身的 `grok update` 都以
  // `@xai-official/grok` 的 npm dist-tag 为准，官方链接因此指 npm 包页而非仓库发布页。
  grok: npmSource("@xai-official/grok", null, "https://www.npmjs.com/package/@xai-official/grok"),
  "codex-desktop": {
    endpoint: "https://persistent.oaistatic.com/codex-app-prod/windows-store-update.json",
    source: "codex-desktop:windows-store:latest", format: "codex-desktop",
    url: "https://apps.microsoft.com/detail/9PLM9XGG6VKS",
  },
  // DSH 桌面端（官方 Electron 包）的发布源是它自己的更新通道文件，也就是这个
  // 应用内置的 electron-updater 会去读的那一份（resources/app-update.yml 的
  // provider/url/channel）——代更新按钮拿它与本地安装比对、再去同一个源取安装
  // 包，两处口径因此完全一致。频道 nightly、平台 win-x64 固定为常量：它们与
  // app-update.yml 是同一份事实，改了要跟着改。
  // 官方来源链接指官网产品页：旧值 harness.deepseek.com 整站 404；仓库 homepage 是
  // 同站的 https://deepseek.com/harness（无 www、无尾斜杠，2026-11-13 实测），本条目
  // 取带 www 与尾斜杠的形式。关于页当前不渲染这一条（panel.js 的 products 与域白名单
  // 都未收录）。
  "dsh-desktop": {
    endpoint: "https://download.deepseek.com/dsh-desk/feeds/win-x64/nightly.yml",
    source: "dsh-desktop:win-x64:nightly", format: "yaml",
    url: "https://www.deepseek.com/harness/",
  },
  // Kimi Code 桌面端（官方 Electron 包）与 DSH 桌面端同型：发布源就是它内置的
  // electron-updater 去读的那份频道文件（resources/app-update.yml 的 provider/
  // url/channel——generic + https://code.kimi.com/kimi-code/desktop/ + latest）。
  // 频道 latest、win-x64 固定为常量：与 app-update.yml 是同一份事实，改了要跟着改。
  // endpoint 钉 CDN 最终地址：code.kimi.com 会 302 到 cdn.kimi.com，而这里的
  // 查询一律 redirect: "error"，不追跳转。
  // 官方来源链接指官方文档站的桌面端变更记录页：桌面端没有独立仓库，旧值
  // github.com/MoonshotAI/kimi-code-app 实测 404（该组织下无此仓库）。
  "kimi-desktop": {
    endpoint: "https://cdn.kimi.com/kimi-code/desktop/latest.yml",
    source: "kimi-desktop:win-x64:latest", format: "yaml",
    url: "https://www.kimi.com/code/docs/kimi-code-desktop/changelog.html",
  },
  // Claude 桌面端（官方 MSIX 包）没有可匿名访问的版本源：官方更新元数据端点
  // （api.anthropic.com/api/desktop/win32/x64/msix/update，更新腿在用）按出口
  // 网络放行、直连一律拒绝，而 Node fetch 不读系统代理。关于页要的只是官方
  // 来源链接，版本比对本来就留给更新腿，因此这里是不带 endpoint 的静态条目：
  // 查询恒成功、永远不带版本号。
  "claude-desktop": {
    source: "claude-desktop:win32-x64:msix", format: "static",
    url: "https://claude.ai/download",
  },
  // MiniMax Code 桌面端（官方 Electron 包）：发布源就是它内置 electron-updater 读的
  // 那份频道文件。安装目录 resources/app-update.yml 写的是不带 -prod 的旧地址
  // （实测 404），客户端更新日志打印的实际服务器是 .../minimax-agent-prod/release、
  // 通道 latest。频道与平台固定为常量。
  mcode: {
    endpoint: "https://filecdn.minimax.chat/public/minimax-agent-prod/release/latest.yml",
    source: "mcode:win-x64:latest", format: "yaml",
    url: "https://code.minimax.cn/docs/changelog",
  },
  zcode: {
    endpoint: "https://zcode.z.ai/api/v1/releases/electron/manifest?platform=windows-x86_64&channel=1",
    source: "zcode:windows-x86_64:stable", format: "yaml", url: "https://zcode.z.ai/cn/changelog",
    headers: { "X-Platform": "windows-x86_64", "X-Release-Channel": "stable" },
  },
  // Qoder 桌面端（intl IDE 线）的官方更新服务是 VS Code 式查询 API（IDE
  // product.json 的 updateUrl=https://center.qoder.sh/algo）：零 commit 探针即
  // 「给我最新版」，应答 JSON 的 productVersion 就是 IDE 产品线的官方语义化版本号。
  // 工作台与 IDE 是两条产品线、各走一条版本线，序号不可直接比较。本条目原来的端点
  // 是 download.qoder.com.cn/qoder-app/releases/latest.yml：那份 latest.yml 归的是
  // 桌面 app 产品线（产物 Qoder-win-x64-user.exe，releases 根路径与站点根的
  // /latest.yml 均 404），与 IDE 线不是同一条版本线。CN 桌面版的源是同路径的 static 主机那份
  // （产物 Qoder-CN-win-x64-user.exe，与已装应用 app-update.yml 同源），由
  // "qoder-desktop-cn" 条目承担。
  qoder: {
    endpoint: "https://center.qoder.sh/algo/api/update/win32-x64/stable/0000000000000000000000000000000000000000",
    source: "qoder:desktop:win32-x64:stable",
    url: "https://qoder.com/changelog",
    field: "productVersion",
  },
  // Qoder CN 桌面版（与 QoderWork CN 是两条产品线）的官方更新通道：应用内置
  // electron-updater 的 app-update.yml 指向 static.qoder.com.cn/qoder-app/releases，
  // 版本号取自该目录下 latest.yml 的 version 字段（查询时读取，注释不记具体值）。
  // 旧值 qoder-work-cn 是 QoderWork CN 的源——另一个产品（官方公告 2027-09-05
  // 停止运营），与已装应用不在同一版本线。官方链接仍走 CN 站 changelog 入口
  // （落点 changelog.qoder.cn/app）。
  "qoder-desktop-cn": {
    endpoint: "https://static.qoder.com.cn/qoder-app/releases/latest.yml",
    source: "qoder-desktop-cn:win-x64:latest", format: "yaml",
    url: "https://qoder.com.cn/changelog",
  },
  // Qoder CLI 是 Bun 单文件原生二进制（与 grok 同型）：官方最新以
  // @qoder-ai/qodercli 的 npm dist-tag 为准，官方链接因此指 npm 包页而非发布页。
  "qoder-cli": npmSource("@qoder-ai/qodercli", null, "https://www.npmjs.com/package/@qoder-ai/qodercli"),
  // CN 区 CLI 镜像包 @qodercn-ai/qoderclicn（实测 latest 在册），与 qoder-cli
  // 同型同口径。
  "qoder-cli-cn": npmSource("@qodercn-ai/qoderclicn", null, "https://www.npmjs.com/package/@qodercn-ai/qoderclicn"),
};

function yamlVersion(text) {
  const lines = text.replace(/^\uFEFF/, "").split(/\r?\n/).filter((line) => /^version\s*:/.test(line));
  if (lines.length !== 1) return null;
  const match = /^version\s*:\s*(?:"([^"\\]*)"|'([^']*)'|([^\s#'"]+))\s*(?:#.*)?$/.exec(lines[0]);
  return match ? match[1] ?? match[2] ?? match[3] : null;
}

class ReleaseError extends Error {
  constructor(code) {
    super(code);
    this.code = code;
  }
}

function parseJson(text) {
  try { return JSON.parse(text); }
  catch { throw new ReleaseError("invalid_response"); }
}

function releaseUrl(value, repository, tag) {
  try {
    const url = new URL(value);
    if (typeof value !== "string" || value !== url.href || url.origin !== "https://github.com"
      || url.username || url.password || url.search || url.hash
      || decodeURIComponent(url.pathname) !== `/${repository}/releases/tag/${tag}`) throw new Error();
    return value;
  } catch { throw new ReleaseError("unsafe_url"); }
}

const APP_RELEASES = "https://api.github.com/repos/Aurora0134/anyswitch-desktop/releases";
const APP_TAG = /^v(?:0|[1-9]\d{0,14})\.(?:0|[1-9]\d{0,14})\.(?:0|[1-9]\d{0,14})(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;

function nextPage(link, page) {
  if (!link) return null;
  const entries = link.split(",").map((part) => /^\s*<([^>]+)>\s*;\s*rel="([a-z ]+)"\s*$/.exec(part));
  if (entries.some((entry) => !entry)) throw new ReleaseError("invalid_pagination");
  const next = entries.filter((entry) => entry[2].split(" ").includes("next"));
  if (!next.length) return null;
  try {
    const url = new URL(next[0][1]);
    if (next.length !== 1 || url.href !== next[0][1] || url.origin + url.pathname !== APP_RELEASES
      || url.username || url.password || url.hash || [...url.searchParams].length !== 2
      || url.searchParams.get("per_page") !== "100" || url.searchParams.get("page") !== String(page + 1)) throw new Error();
    return url.href;
  } catch { throw new ReleaseError("invalid_pagination"); }
}

export function createReleaseService({ currentVersion, fetchFn = fetch, proxyResolveFn = resolveHttpProxyDefault, proxyFetchFn = fetchViaProxyDefault, now = Date.now, cacheTtlMs = 10 * 60 * 1000, maxConcurrent = 4, timeoutMs = 8000, maxResponseBytes = 1024 * 1024 } = {}) {
  const cache = new Map();
  const pending = new Map();

  function cached(key, force, operation) {
    const inFlight = pending.get(key);
    if (inFlight && !force) return inFlight;
    const saved = cache.get(key);
    if (!force && saved && now() - saved.at < cacheTtlMs) return Promise.resolve(saved.value);
    const request = operation().then(
      (value) => {
        if (pending.get(key) === request) {
          pending.delete(key);
          if (value.state === "error") cache.delete(key);
          else cache.set(key, { at: now(), value });
        }
        return value;
      },
      (error) => {
        if (pending.get(key) === request) pending.delete(key);
        throw error;
      },
    );
    pending.set(key, request);
    return request;
  }

  let active = 0;
  const queue = [];

  // 单次尝试：直连与代理回退共用同一副超时/限量骨架，每次尝试各自计满
  // timeoutMs（最坏 2×，检查是异步便览，不为快而砍预算）。
  async function attempt(call, endpoint, options) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const response = await call(endpoint, { ...options, signal: controller.signal });
      const declared = Number(response.headers.get("content-length"));
      if (Number.isFinite(declared) && declared > maxResponseBytes) throw new ReleaseError("response_too_large");
      const text = await response.text();
      if (controller.signal.aborted) throw new ReleaseError("timeout");
      if (text.length > maxResponseBytes) throw new ReleaseError("response_too_large");
      return { response, text };
    } catch (error) {
      if (controller.signal.aborted) throw new ReleaseError("timeout");
      throw error;
    } finally {
      clearTimeout(timer);
    }
  }

  // 代理解析只在直连真的倒下后才做，且整个服务实例只解析一次：环境变量
  // 与 git 配置都是会话期内不变的量，重复询问纯属空转。
  let proxyResolution = null;
  const resolveProxyOnce = () => {
    proxyResolution ??= Promise.resolve().then(() => proxyResolveFn()).catch(() => null);
    return proxyResolution;
  };

  async function request(endpoint, options) {
    if (active >= maxConcurrent) await new Promise((resolve) => queue.push(resolve));
    active++;
    try {
      try {
        return await attempt(fetchFn, endpoint, options);
      } catch (error) {
        // 只在传输层倒下（网络不通、超时）时回退代理：HTTP 错误、响应非法、
        // 超限都是服务端已作答的形态，换条路答案不会变，还白付一次等待。
        // 有代理配置的机器上这一跳把检查腿补齐到与下载腿（git fetch 认环境
        // 变量与 git http.proxy）同一口径；没配置就维持直连的原结论。
        if (error instanceof ReleaseError && error.code !== "timeout") throw error;
        const proxyUrl = await resolveProxyOnce();
        if (!proxyUrl) throw error;
        return await attempt((url, opts) => proxyFetchFn({ url, proxyUrl, headers: opts.headers, signal: opts.signal }), endpoint, options);
      }
    } finally {
      active--;
      if (queue.length) queue.shift()();
    }
  }

  async function queryClientLatest(id) {
    const spec = CLIENTS[id];
    // 静态条目没有版本端点可查，直接给出官方来源链接；state ok 让详情区照常
    // 渲染链接行，version null 表示「此渠道不提供可比对的版本号」。
    if (spec.format === "static") {
      return {
        state: "ok", version: null, url: spec.url, source: spec.source, errorCode: null,
      };
    }
    try {
      const { response, text } = await request(spec.endpoint, {
        credentials: "omit", redirect: "error",
        headers: { Accept: spec.format === "yaml" ? "text/yaml, text/plain" : "application/json", ...spec.headers },
      });
      if (!response.ok) {
        const limited = response.status === 429 || (response.status === 403 && response.headers.get("x-ratelimit-remaining") === "0");
        throw new ReleaseError(limited ? "rate_limited" : "http_error");
      }
      const data = spec.format === "yaml" ? null : parseJson(text);
      if (spec.format === "codex-desktop" && (typeof data?.buildVersion !== "string"
        || !/^\d+\.\d+\.\d+(?:\.0)?$/.test(data.buildVersion))) throw new ReleaseError("invalid_response");
      const version = spec.format === "yaml" ? yamlVersion(text)
        : spec.format === "codex-desktop" ? data.buildVersion.replace(/^(\d+\.\d+\.\d+)\.0$/, "$1")
        : data?.[spec.field];
      const parsed = parseVersion(version);
      if (!parsed) throw new ReleaseError("invalid_response");
      return {
        state: "ok", version, url: spec.url, source: spec.source, errorCode: null,
      };
    } catch (error) {
      return {
        state: "error", version: null, url: null, source: spec.source,
        errorCode: error instanceof ReleaseError ? error.code : "network_error",
      };
    }
  }
  function parseRelease(item, { tag = null } = {}) {
    if (!item || typeof item !== "object" || Array.isArray(item) ||
        typeof item.draft !== "boolean" || typeof item.prerelease !== "boolean") {
      throw new ReleaseError("invalid_response");
    }
    if (item.draft) return null;
    if (tag !== null && item.tag_name !== tag) throw new ReleaseError("invalid_response");
    const version = typeof item.tag_name === "string" ? item.tag_name.replace(/^v/, "") : null;
    const parsed = parseVersion(version);
    if (!parsed) throw new ReleaseError("invalid_response");
    if (typeof item.published_at !== "string" || !Number.isFinite(Date.parse(item.published_at))) throw new ReleaseError("invalid_response");
    const url = releaseUrl(item.html_url, "Aurora0134/anyswitch-desktop", item.tag_name);
    return {
      version, tag: item.tag_name, prerelease: item.prerelease || parsed.prerelease.length > 0,
      url, publishedAt: item.published_at, assets: Array.isArray(item.assets) ? item.assets : [],
    };
  }

  function releaseSummary(release) {
    if (!release) return null;
    const { version, tag, prerelease, url, publishedAt } = release;
    return { version, tag, prerelease, url, publishedAt };
  }

  async function queryAppChannel(channel) {
    if (channel !== "stable" && channel !== "preview") throw new ReleaseError("invalid_channel");
    const current = parseVersion(currentVersion);
    if (!current) return { state: "unknown_version", release: null, checkedAt: new Date(now()).toISOString(), errorCode: null };
    try {
      let endpoint = `${APP_RELEASES}?per_page=100&page=1`;
      let target = null;
      let page = 0;
      while (endpoint) {
        page++;
        const { response, text } = await request(endpoint, {
          credentials: "omit", redirect: "error", headers: { Accept: "application/json" },
        });
        if (!response.ok) throw new ReleaseError(response.status === 429 ? "rate_limited" : "http_error");
        const data = parseJson(text);
        if (!Array.isArray(data)) throw new ReleaseError("invalid_response");
        for (const item of data) {
          // Ignore unrelated tags, but keep validation of release identities,
          // pagination and the exact-tag lookup strict.
          if (typeof item?.tag_name === "string" && (!APP_TAG.test(item.tag_name) || !parseVersion(item.tag_name.slice(1)))) continue;
          const candidate = parseRelease(item);
          if (!candidate || !acceptsRelease(channel, candidate.prerelease)) continue;
          if (!target || compareVersions(candidate.version, target.version) === 1) target = candidate;
        }
        endpoint = nextPage(response.headers.get("link"), page);
      }
      const order = target ? compareVersions(currentVersion, target.version) : null;
      return { state: !target ? "no_releases" : order < 0 ? "update_available" : order > 0 ? "ahead" : "current",
        release: target, checkedAt: new Date(now()).toISOString(), errorCode: null };
    } catch (error) {
      return { state: "error", release: null, checkedAt: new Date(now()).toISOString(),
        errorCode: error instanceof ReleaseError ? error.code : "network_error" };
    }
  }

  async function queryAppTag(tag) {
    if (typeof tag !== "string" || !APP_TAG.test(tag)) {
      return { state: "error", tag: typeof tag === "string" ? tag : null, release: null, assets: [], errorCode: "invalid_tag" };
    }
    try {
      const { response, text } = await request(`${APP_RELEASES}/tags/${tag}`, {
        credentials: "omit", redirect: "error", headers: { Accept: "application/json" },
      });
      if (!response.ok) {
        if (response.status === 404 || response.status === 410) throw new ReleaseError("release_missing");
        const limited = response.status === 429 || (response.status === 403 && response.headers.get("x-ratelimit-remaining") === "0");
        throw new ReleaseError(limited ? "rate_limited" : "http_error");
      }
      const item = parseJson(text);
      if (!Array.isArray(item?.assets)) throw new ReleaseError("invalid_response");
      const parsed = parseRelease(item, { tag });
      if (!parsed) throw new ReleaseError("invalid_response");
      return { state: "ok", tag, release: releaseSummary(parsed), assets: parsed.assets, errorCode: null };
    } catch (error) {
      return { state: "error", tag, release: null, assets: [],
        errorCode: error instanceof ReleaseError ? error.code : "network_error" };
    }
  }

  const appChannel = (channel, force) => cached(`app:${channel}`, force, () => queryAppChannel(channel));

  function getClientLatest(id, { force = false } = {}) {
    if (typeof id !== "string" || !Object.hasOwn(CLIENTS, id)) return Promise.reject(new TypeError("Unsupported client id"));
    return cached(`client:${id}`, force, () => queryClientLatest(id));
  }

  async function getAppUpdate({ force = false, channel = "stable" } = {}) {
    if (channel !== "stable" && channel !== "preview") return { currentVersion: currentVersion ?? null, channel, state: "error", release: null, checkedAt: new Date(now()).toISOString(), errorCode: "invalid_channel" };
    const value = await appChannel(channel, force);
    return { currentVersion: currentVersion ?? null, channel, state: value.state, checkedAt: value.checkedAt, release: releaseSummary(value.release), errorCode: value.errorCode };
  }

  async function getAppRelease({ force = false, channel = "stable" } = {}) {
    if (channel !== "stable" && channel !== "preview") return { currentVersion: currentVersion ?? null, channel, state: "error", release: null, assets: [], checkedAt: new Date(now()).toISOString(), errorCode: "invalid_channel" };
    const value = await appChannel(channel, force);
    return { currentVersion: currentVersion ?? null, channel, state: value.state, checkedAt: value.checkedAt,
      release: releaseSummary(value.release), assets: value.state === "update_available" && value.release ? value.release.assets : [],
      errorCode: value.errorCode };
  }

  function getAppReleaseTag(tag, { force = true } = {}) {
    return cached(`app-tag:${tag}`, force, () => queryAppTag(tag));
  }

  function getClientMetadata(id, version, { force = false } = {}) {
    const name = Object.hasOwn(CLIENTS, id) && CLIENTS[id].name;
    if (!name || !parseVersion(version)) return Promise.reject(new TypeError("Unsupported npm target"));
    return cached(`metadata:${id}:${version}`, force, async () => {
      try {
        const endpoint = `https://registry.npmjs.org/${name.replace("/", "%2f")}/${version}`;
        const { response, text } = await request(endpoint, {
          credentials: "omit", redirect: "error", headers: { Accept: "application/json" },
        });
        const data = response.ok && parseJson(text);
        if (data?.name !== name || data.version !== version) return { state: "error" };
        const peers = id === "dsh-tui"
          ? (await import("../launchers/dsh-tui-update.mjs")).dshPeerRanges(data) : [];
        return {
          state: "ok", name, version, peers,
          node: typeof data.engines?.node === "string" ? data.engines.node : null,
          scripts: ["preinstall", "install", "postinstall"].some(key => !!data.scripts?.[key]),
        };
      } catch { return { state: "error" }; }
    });
  }

  return { getClientLatest, getClientMetadata, getAppUpdate, getAppRelease, getAppReleaseTag };
}
