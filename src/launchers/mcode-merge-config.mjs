// MiniMax Code config.yaml merge — writes Anyswitch store channels into
// ~/.minimax/config.yaml's `custom_provider` map so the MiniMax Code desktop
// app routes through the local relay's OpenAI chat-completions surface
// (POST /openai/mcode~<渠道>/v1/chat/completions).
//
// Why `custom_provider`: mcode's BYOK surface is a top-level map of
// user-declared providers, each entry `{ name, kind: custom, enabled, api:
// openai-completions, options: { baseURL, apiKey }, models }` keyed by the
// provider id (官方 BYOK 文档 2026-09-16 版最小 schema)。One Anyswitch channel
// becomes ONE entry whose `models` dict is that channel's whole model list.
//
// Ownership is the `anyswitch-` key prefix, never comment markers: the desktop
// app rewrites config.yaml itself and re-dumping loses every comment line
// (the codex config.toml incident, same disease), so a sync replaces the
// whole prefix namespace inside `custom_provider` — removed providers/chains,
// and any entry that drifted out of the sidecar bookkeeping, drop out on the
// next sync (qoder's convergence semantics).
//
// The splice is line-level, never parse+dump of the whole document: the
// production config.yaml carries a `capabilities: &ref_0` anchor defined once
// with no reference, and a whole-file re-dump silently drops it (js-yaml only
// re-emits anchors it can see as shared references). Key order, quoting and
// every other top-level key's bytes stay untouched (dsh's spliceProfileRow
// discipline); BOM and CRLF are round-tripped (dsh writeDshCredentialsRef).
//
// defaultModel 指针接管（codex protectModelProvider 同语义）：mcode 对自定义
// 供应商的模型引用必须写全限定形态 `custom_provider:<键>/<模型>`，裸形态能解析
// 但静默永不选中；内置 provider 树用裸键（本机实测 defaultModel:
// minimax/MiniMax-M3.1-Flash）。mcode 自己会重写 defaultModel（用户在界面选型
// 后写成 qualified 形态），收敛判定必须识别它：托管引用悬空（键/模型下架）改指
// 聚合或首条托管渠道，空集同步删除托管引用回落内置默认，其余现值（用户自建键、
// 内置树、合法托管引用）一律不动。
//
// 本接入面仅桌面形态（官方另有 mcode CLI，未纳入本车道）：无 shim、无终端托
// 管，安装判定只认 MiniMax Code.exe（agent-discovery），数据根不存在时跳过不
// 建根——config.yaml 是 app 生成态，抢建会与 app 首跑生成逻辑冲突，store
// watcher 的下一轮变更自动追平。

import { readFileSync, existsSync, realpathSync } from "node:fs";
import { join, dirname, isAbsolute } from "node:path";
import yaml from "../vendor/js-yaml/index.js";
import { contentHash, atomicWriteFile } from "../store/atomic-write.mjs";
import {
  readSidecar as readSidecarFile,
  writeSidecar as writeSidecarFile,
  ANYSWITCH_CHANNEL_NAME,
  deriveAnyswitchChannel,
  isAggregatePlaceholder,
  withAggregateChannel,
} from "./merge-common.mjs";
// Shared endpoint-aware derivation of the virtual auto-routing channel
// (merge-common.mjs) — re-exported so the tests import one module.
export { deriveAutoRouteChannel, deriveAnyswitchChannel } from "./merge-common.mjs";
import { fallbackContextWindow } from "../catalog/context-fallback.mjs";
import { modalitiesFromStoreModel } from "../catalog/modalities-fallback.mjs";
import { catalogForRoot, resolveDeclaredEfforts, effortSupplementEnabled } from "../catalog/effort-catalog.mjs";
import { extractManagedProviders } from "../channels/pool-providers.mjs";
// Single shared implementation (pool-providers.mjs) — visible-channels
// consistency pins that this is the very same function.
export { extractManagedProviders } from "../channels/pool-providers.mjs";
import { buildAgentPrefixedSegment } from "../relay/openai-path.mjs";

const SIDECAR_FILENAME = "mcode-sidecar.json";
// Managed key prefix inside `custom_provider` (codex/grok 的托管 id 前缀先例)。
const MANAGED_PREFIX = "anyswitch-";
// relay 认这个端点时用的 id，也是 URL 身份前缀的字面值（须与 store-schema 的
// ROUTING_ENDPOINT_IDS 成员一致，relay 侧按 x-agent-id 同一条白名单校验）。
const MCODE_AGENT_ID = "mcode";

export function sidecarPath(root) {
  return join(root, SIDECAR_FILENAME);
}

// Sidecar storage is shared (merge-common.mjs); only the filename is
// module-specific.
export function readSidecar(root) {
  return readSidecarFile(sidecarPath(root));
}

export function writeSidecar(root, providerIds, state) {
  writeSidecarFile(sidecarPath(root), providerIds, state);
}

// ── 数据根解析 ──────────────────────────────────────────────────────────────
// 官方双名同根：MINIMAX_DATA_DIR 与 MAVIS_DATA_DIR 都指数据根（~/.mavis 是
// ~/.minimax 的符号链接，本机实测）。解析后 realpath 规范化，env 指向任一别名
// 时落点唯一，sidecar 与前缀收敛不因别名漂移；根不存在时 realpath 落回原样。
export function mcodeDataRoot(base, homeDir) {
  const env = base && typeof base === "object" ? base : {};
  for (const name of ["MINIMAX_DATA_DIR", "MAVIS_DATA_DIR"]) {
    const override = env[name];
    if (typeof override === "string" && isAbsolute(override)) {
      return normalizeRoot(override);
    }
  }
  return normalizeRoot(join(homeDir ?? env.USERPROFILE ?? "", ".minimax"));
}

function normalizeRoot(path) {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
}

export function mcodeConfigPath(base, homeDir) {
  return join(mcodeDataRoot(base, homeDir), "config.yaml");
}

export class UnparseableMcodeConfigError extends Error {
  constructor(filePath) {
    super(`refusing to overwrite unparseable mcode config: ${filePath}`);
    this.name = "UnparseableMcodeConfigError";
    this.code = "UNPARSEABLE_MCODE_CONFIG";
  }
}

function stripBom(text) {
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
}

// Fail-closed parse: a config we cannot parse must never be treated as empty
// and then overwritten, or the user's entire settings would be lost
// (opencode/qoder 同款纪律).
function parseMcodeConfigText(text, filePath) {
  try {
    return yaml.load(stripBom(text));
  } catch {
    throw new UnparseableMcodeConfigError(filePath);
  }
}

// byok-import 的读面：只消费 `custom_provider` 子树的键与条目形状。文件缺失
// 返回 {}（未装/没跑过＝没有候选）；unparseable 抛 fail-closed 错误。
export function readMcodeCustomProviders(filePath) {
  if (!existsSync(filePath)) return {};
  const parsed = parseMcodeConfigText(readFileSync(filePath, "utf8"), filePath);
  const customProviders = parsed?.custom_provider;
  if (customProviders === null || typeof customProviders !== "object" || Array.isArray(customProviders)) {
    return {};
  }
  return customProviders;
}

// ── 条目形状 ────────────────────────────────────────────────────────────────
// One custom_provider entry per Anyswitch channel (官方 BYOK 最小 schema)。
// apiKey 只写明文字面值：官方明言 ${API_KEY} 占位符不自动展开，桌面 GUI 双击
// 启动不经任何启动器，环境变量形态必死；与 pi-merge-models 的明文理由同源。
// 不写 options.headers：运行时透传未实测，身份走 URL 段前缀已闭环
// （buildAgentPrefixedSegment 的 mcode~<段>）。
export function buildMcodeProviderEntry(mapKey, provider, port, token, catalog = null) {
  // Pseudo-channels (auto routing) name a different relay URL segment than
  // their own id; real channels never set baseUrlSegment.
  const segment = provider?.baseUrlSegment ?? mapKey;
  const options = {
    baseURL: `http://127.0.0.1:${port}/openai/${buildAgentPrefixedSegment(MCODE_AGENT_ID, segment)}/v1`,
  };
  // 无令牌不写 apiKey 键（dsh 空头 401 先例）：写一个空 Bearer 只会让请求以
  // 401 失败，provider 保持无密钥更诚实。
  if (typeof token === "string" && token.length > 0) {
    options.apiKey = token;
  }
  const models = {};
  for (const [modelId, m] of Object.entries(provider?.models ?? {})) {
    const entry = {
      name: m?.displayName ?? modelId,
      enabled: true,
      limit: {
        context: m?.contextWindow ?? fallbackContextWindow(modelId),
      },
      modalities: modalitiesFromStoreModel(m, modelId),
    };
    if (m?.maxOutputTokens !== undefined) {
      entry.limit.output = m.maxOutputTokens;
    }
    // qoder 的闸门形态：catalog 关（effortsEnabled 假）时一个字都不写——
    // 托管块每轮整体重建，库来源的字段不会在关闸后残留。
    const resolved = catalog ? resolveDeclaredEfforts(modelId, { catalog, model: m, provider }) : null;
    if (resolved && Array.isArray(resolved.levels) && resolved.levels.length > 0) {
      // 绝不写 thinking.effort：那是当前会话选择（官方文档明示），无会话
      // 覆盖时 mcode 自取集合中间项。
      entry.reasoning = true;
      entry.thinking = { effortOptions: [...resolved.levels] };
    }
    models[modelId] = entry;
  }
  return {
    // 聚合伪渠道的 channelName 是共享的「Anyswitch」；真实渠道按渠道显示名。
    name: provider?.channelName ?? provider?.displayName ?? mapKey,
    kind: "custom",
    enabled: true,
    api: "openai-completions",
    options,
    models,
  };
}

// ── YAML 行级编辑机器 ────────────────────────────────────────────────────────
// BOM/CRLF 保真：整体检测 CRLF 存在则输出按 CRLF join，BOM 原样回拼
//（dsh writeDshCredentialsRef 纪律；本机实测 config.yaml 为无 BOM、LF，但算法
// 不假设）。
function splitConfigLines(text) {
  const hadBom = typeof text === "string" && text.charCodeAt(0) === 0xfeff;
  const body = hadBom ? text.slice(1) : text;
  const usesCrlf = typeof body === "string" && body.includes("\r\n");
  const lines = (body ?? "").replace(/\r\n/g, "\n").split("\n");
  return { hadBom, usesCrlf, lines };
}

function joinConfigLines(hadBom, usesCrlf, lines) {
  const text = lines.join(usesCrlf ? "\r\n" : "\n");
  return hadBom ? `\uFEFF${text}` : text;
}

// 一行的「映射键」信息：返回 { key, after }（after = 值区起始列），非键行返回
// null。冒号前段 trim 后与目标键字符串比较，不用正则锚键名（数字引号键、带引
// 号键都靠它）。`line` 必须是列首起（调用方先剥缩进）。
function mappingKeyAt(line) {
  if (typeof line !== "string" || line.length === 0) return null;
  const ch = line[0];
  if (ch === " " || ch === "\t" || ch === "#" || ch === "-" || ch === "&" || ch === "*" || ch === "?") return null;
  if (ch === "'" || ch === '"') {
    let i = 1;
    while (i < line.length) {
      if (ch === "'" && line[i] === "'") {
        if (line[i + 1] === "'") { i += 2; continue; }
        break;
      }
      if (ch === '"' && line[i] === "\\") { i += 2; continue; }
      if (ch === '"' && line[i] === '"') break;
      i += 1;
    }
    if (i >= line.length || line[i + 1] !== ":") return null;
    return { key: unquoteYamlKey(line.slice(0, i + 1)), after: skipHorizontal(line, i + 2) };
  }
  const colon = line.indexOf(":");
  if (colon <= 0) return null;
  // 冒号必须后随空白或行尾，否则是裸标量里的冒号（defaultModel 值域）。
  const nextCh = line[colon + 1];
  if (nextCh !== undefined && nextCh !== " " && nextCh !== "\t") return null;
  return { key: line.slice(0, colon).trim(), after: skipHorizontal(line, colon + 1) };
}

// after 含冒号后的横向空白：值区回拼（parseMappingScalarLine 的 prefix）保留
// 原行「defaultModel:  值」里的间隔，绝不能拼出无空格的非法键行。
function skipHorizontal(line, from) {
  let at = from;
  while (at < line.length && (line[at] === " " || line[at] === "\t")) at += 1;
  return at;
}

function unquoteYamlKey(raw) {
  if (raw.length >= 2 && raw[0] === "'" && raw.endsWith("'")) {
    return raw.slice(1, -1).replace(/''/g, "'");
  }
  if (raw.length >= 2 && raw[0] === '"' && raw.endsWith('"')) {
    return raw.slice(1, -1).replace(/\\"/g, '"');
  }
  return raw;
}

// 顶层行＝0 缩进非注释行。
function topLevelKeyOf(line) {
  if (typeof line !== "string" || line.length === 0) return null;
  return mappingKeyAt(line);
}

// custom_provider 子键行＝子块内 2 空格缩进的键行。
function childKeyOf(line) {
  if (typeof line !== "string" || !line.startsWith("  ")) return null;
  const sub = line.slice(2);
  if (sub.length === 0 || sub[0] === " " || sub[0] === "\t") return null;
  return mappingKeyAt(sub);
}

function findTopLevelKeyIndex(lines, key) {
  for (let i = 0; i < lines.length; i += 1) {
    const info = topLevelKeyOf(lines[i]);
    if (info && info.key === key) return i;
  }
  return -1;
}

// custom_provider 顶层行的块界：rawEnd = 下一个顶层键行（块尾含尾部空行带）；
// contentEnd = 从 rawEnd 回扫过空行（空行带是节间隔，splice 不动它）。
function customProviderBlockBounds(lines, headerIndex) {
  let rawEnd = lines.length;
  for (let i = headerIndex + 1; i < lines.length; i += 1) {
    if (topLevelKeyOf(lines[i])) {
      rawEnd = i;
      break;
    }
  }
  let contentEnd = rawEnd;
  while (contentEnd > headerIndex + 1 && lines[contentEnd - 1].trim() === "") contentEnd -= 1;
  return { rawEnd, contentEnd };
}

// 子块内的键条目清单：{ key, start, end }，区域延伸至下一子键行或块内容尾。
function customProviderChildren(lines, headerIndex, contentEnd) {
  const out = [];
  let i = headerIndex + 1;
  while (i < contentEnd) {
    const info = childKeyOf(lines[i]);
    if (info) {
      let end = i + 1;
      while (end < contentEnd) {
        if (childKeyOf(lines[end])) break;
        end += 1;
      }
      out.push({ key: info.key, start: i, end });
      i = end;
    } else {
      i += 1;
    }
  }
  return out;
}

// YAML 1.1 布尔陷阱：数组元素标量 off/on/yes/no/y/n/true/false 必须带引号
//（官方文档明示）。vendored js-yaml 4 已自带该引号，这里兜一层防换版（对已加
// 引号的行是 no-op）。
const YAML11_BOOLEAN_ITEM_RE = /^(\s*- )(off|on|yes|no|y|n|true|false)$/;

// 一个托管键的块文本：yaml.dump 单键对象，逐行加 2 空格前缀（首行成
// '  anyswitch-<键>:'，孙字段 4 空格）。
function entryBlockLines(key, entry) {
  const dumped = yaml.dump({ [key]: entry }, { indent: 2, lineWidth: -1, noRefs: true });
  return dumped
    .replace(/\n$/, "")
    .split("\n")
    .map((line) => (line === "" ? line : `  ${line}`))
    .map((line) => {
      const m = YAML11_BOOLEAN_ITEM_RE.exec(line);
      return m ? `${m[1]}'${m[2]}'` : line;
    });
}

// ── defaultModel 指针 ───────────────────────────────────────────────────────
// 改指/锚定目标：一律 qualified 形态；模型段取目标条目 models 首键而非固定
// 'auto'——vms-only 聚合形态（auto 链未配而虚拟模型存在）下聚合 models 无
// 'auto' 键，固定写法会指向不存在的模型键且每轮改指结果与现值相同、unchanged
// 短路永不自愈。
function aggregateManagedEntryKey(managedEntries, explicitKey) {
  if (typeof explicitKey === "string" && Object.hasOwn(managedEntries, explicitKey)) return explicitKey;
  // 2 参直调（测试主入口）的兜底：聚合伪渠道的条目名是共享渠道名「Anyswitch」。
  for (const [key, entry] of Object.entries(managedEntries ?? {})) {
    if (entry && typeof entry === "object" && entry.name === ANYSWITCH_CHANNEL_NAME) return key;
  }
  return null;
}

function defaultModelTarget(managedEntries, aggregateKey) {
  const keys = Object.keys(managedEntries ?? {});
  if (keys.length === 0) return null;
  const aggregate = aggregateManagedEntryKey(managedEntries, aggregateKey);
  const candidates = aggregate !== null ? [aggregate, ...keys.filter((k) => k !== aggregate)] : keys;
  for (const key of candidates) {
    const first = Object.keys(managedEntries[key]?.models ?? {})[0];
    if (first !== undefined) return `custom_provider:${key}/${first}`;
  }
  return null;
}

// 顶层 defaultModel 行的值区解析（保留行内尾注释供改指时回拼）。
function parseMappingScalarLine(line, info) {
  const rest = line.slice(info.after);
  let scalar;
  let comment = "";
  if (rest.startsWith("'")) {
    let i = 1;
    let value = "";
    while (i < rest.length) {
      if (rest[i] === "'") {
        if (rest[i + 1] === "'") { value += "'"; i += 2; continue; }
        break;
      }
      value += rest[i];
      i += 1;
    }
    if (i >= rest.length) return null; // 未闭合引号：不可判定，不动
    scalar = value;
    comment = rest.slice(i + 1);
  } else if (rest.startsWith('"')) {
    let i = 1;
    let value = "";
    while (i < rest.length) {
      const ch = rest[i];
      if (ch === "\\") { value += rest[i + 1] ?? ""; i += 2; continue; }
      if (ch === '"') break;
      value += ch;
      i += 1;
    }
    if (i >= rest.length) return null;
    scalar = value;
    comment = rest.slice(i + 1);
  } else {
    // 裸标量到行尾；注释须以「空白 + #」开头。
    const ci = rest.search(/[ \t]#/);
    if (ci >= 0) {
      scalar = rest.slice(0, ci).trim();
      comment = rest.slice(ci);
    } else {
      scalar = rest.trim();
    }
  }
  return { prefix: line.slice(0, info.after), scalar, comment };
}

function yamlScalar(value) {
  return yaml
    .dump({ value }, { indent: 2, lineWidth: -1, noRefs: true })
    .replace(/^value:[ \t]*/, "")
    .replace(/\n$/, "");
}

// 指针裁决：返回 "keep" | "delete" | { repoint }（改指目标）。
function decideDefaultModel(scalar, { managedEntries, serviceKeys, providerTreeKeys }) {
  if (typeof scalar !== "string" || scalar === "") return "keep"; // 非字符串/不可判定不动
  const managedKeys = Object.keys(managedEntries ?? {});
  let qualified = false;
  let keyName = null;
  let modelSegment = null;
  if (scalar.startsWith("custom_provider:")) {
    qualified = true;
    const rest = scalar.slice("custom_provider:".length);
    const slash = rest.indexOf("/");
    if (slash === -1) return "keep"; // 整体无 '/'：不可判定不动
    keyName = rest.slice(0, slash);
    modelSegment = rest.slice(slash + 1);
  } else {
    const slash = scalar.indexOf("/");
    if (slash === -1) return "keep"; // 无 '/'：不动
    keyName = scalar.slice(0, slash);
    modelSegment = scalar.slice(slash + 1);
  }
  // 托管引用：qualified 键名或裸 provider 段带托管前缀（防御兼容：我们只写
  // qualified，盘上若出现裸 our 前缀旧值按托管引用处理而非悬空误判）。
  const isManagedRef = keyName.startsWith(MANAGED_PREFIX);
  if (isManagedRef) {
    if (managedKeys.length === 0) return "delete"; // 空集收敛：删行回落内置默认
    const entry = managedEntries[keyName];
    if (!entry) return { repoint: true }; // 键不在本轮现役（渠道删除/改名）
    if (!Object.hasOwn(entry.models ?? {}, modelSegment)) return { repoint: true }; // 模型下架
    return "keep"; // 合法托管引用（用户在 mcode 界面选过 Anyswitch 的存续值）
  }
  if (qualified) {
    // 用户自建键的 qualified 引用永不触碰；键名任何处都没有＝硬悬空改指。
    if (serviceKeys.has(keyName)) return "keep";
    return { repoint: true };
  }
  // 裸形态：provider 段在内置树（保守：模型段不作判定，避免误伤）或
  // custom_provider 键集内＝不动；两处都没有＝硬悬空改指。
  if (providerTreeKeys.has(keyName)) return "keep";
  if (serviceKeys.has(keyName)) return "keep";
  return { repoint: true };
}

// ── 文本合并主函数 ──────────────────────────────────────────────────────────
// 纯文本合并（测试主入口）：托管键整块替换/插入、前缀收敛删除、空节连节行删、
// defaultModel 指针接管/锚定。绝不触碰 provider 树与其余顶层键的字节。
// aggregateManagedKey：聚合伪渠道的托管键（anyswitch-auto 等，null＝无聚合）。
export function mergeMcodeConfigText(text, managedEntries, aggregateManagedKey = null) {
  return mergeMcodeConfigDetailed(text, managedEntries, aggregateManagedKey).text;
}

function mergeMcodeConfigDetailed(text, managedEntries, aggregateManagedKey = null, nativeModel = null) {
  const originalText = typeof text === "string" ? text : "";
  // fail-closed：unparseable 语料在这里抛 UnparseableMcodeConfigError。
  const originalParsed = parseMcodeConfigText(originalText, "<mcode config text>");
  const providerTreeKeys = new Set(
    originalParsed && typeof originalParsed === "object" && !Array.isArray(originalParsed)
      && originalParsed.provider && typeof originalParsed.provider === "object" && !Array.isArray(originalParsed.provider)
      ? Object.keys(originalParsed.provider)
      : [],
  );

  const { hadBom, usesCrlf, lines } = splitConfigLines(originalText);
  const entries = managedEntries ?? {};

  // ① custom_provider 节的重建。
  let headerIndex = findTopLevelKeyIndex(lines, "custom_provider");
  if (headerIndex === -1) {
    if (Object.keys(entries).length > 0) {
      const blocks = ["custom_provider:"];
      for (const [key, entry] of Object.entries(entries)) blocks.push(...entryBlockLines(key, entry));
      let at = lines.length;
      while (at > 0 && lines[at - 1] === "") at -= 1;
      lines.splice(at, 0, ...blocks);
    }
  } else {
    const { contentEnd } = customProviderBlockBounds(lines, headerIndex);
    const children = customProviderChildren(lines, headerIndex, contentEnd);
    const managedKeys = new Set(Object.keys(entries));
    const existingKeys = new Set(children.map((child) => child.key));
    const hasChildren = children.some((child) => !child.key.startsWith(MANAGED_PREFIX) || managedKeys.has(child.key));
    const hasManaged = managedKeys.size > 0;
    if (!hasChildren && !hasManaged) {
      // 前缀收敛后节内无剩余键：连 custom_provider: 行一起删，不留空 map husk。
      lines.splice(headerIndex, contentEnd - headerIndex);
    } else {
      const firstChildStart = children.length > 0 ? children[0].start : contentEnd;
      const rebuilt = [lines[headerIndex], ...lines.slice(headerIndex + 1, firstChildStart)];
      for (const child of children) {
        // 前缀收敛：托管前缀键本轮不写＝账目漂移/渠道已删，整块删除。
        if (child.key.startsWith(MANAGED_PREFIX) && !managedKeys.has(child.key)) continue;
        const entry = entries[child.key];
        if (entry !== undefined) {
          rebuilt.push(...entryBlockLines(child.key, entry));
        } else {
          // 用户自建条目：子块逐字存活。
          rebuilt.push(...lines.slice(child.start, child.end));
        }
      }
      for (const [key, entry] of Object.entries(entries)) {
        if (!existingKeys.has(key)) rebuilt.push(...entryBlockLines(key, entry));
      }
      lines.splice(headerIndex, contentEnd - headerIndex, ...rebuilt);
    }
  }

  // ② defaultModel 指针接管（对拼接后文本的顶层行做行级处理）。
  const serviceKeys = new Set();
  headerIndex = findTopLevelKeyIndex(lines, "custom_provider");
  if (headerIndex !== -1) {
    const { contentEnd } = customProviderBlockBounds(lines, headerIndex);
    for (const child of customProviderChildren(lines, headerIndex, contentEnd)) serviceKeys.add(child.key);
  }
  const target = defaultModelTarget(entries, aggregateManagedKey);
  let defaultModelAction = "none"; // "none" | "keep" | "delete" | { value }
  const dmIndex = findTopLevelKeyIndex(lines, "defaultModel");
  if (dmIndex === -1) {
    if (Object.keys(entries).length > 0 && target !== null) {
      // 锚定：custom_provider: 行之前（或文件末尾）插入 0 缩进行。
      const cpIndex = findTopLevelKeyIndex(lines, "custom_provider");
      let insertAt = cpIndex;
      if (insertAt === -1) {
        insertAt = lines.length;
        while (insertAt > 0 && lines[insertAt - 1] === "") insertAt -= 1;
      }
      lines.splice(insertAt, 0, `defaultModel: ${yamlScalar(target)}`);
      defaultModelAction = { value: target };
    }
  } else {
    const info = topLevelKeyOf(lines[dmIndex]);
    const parsed = parseMappingScalarLine(lines[dmIndex], info);
    if (parsed === null) {
      defaultModelAction = "keep"; // 值区不可解析：不动该行
    } else {
      const decision = decideDefaultModel(parsed.scalar, { managedEntries: entries, serviceKeys, providerTreeKeys });
      if (decision === "keep") {
        defaultModelAction = "keep";
      } else if (decision === "delete" && typeof nativeModel === "string" && nativeModel) {
        const glued = parsed.comment !== "" && !/^[ \t]/.test(parsed.comment);
        lines[dmIndex] = parsed.prefix + yamlScalar(nativeModel) + (glued ? " " : "") + parsed.comment;
        defaultModelAction = { value: nativeModel };
      } else if (decision === "delete") {
        lines.splice(dmIndex, 1);
        defaultModelAction = "delete";
      } else {
        // 改指（保留行内尾注释，codex kv[4] 姿态）；无有效目标时保守不动。
        if (target !== null) {
          const glued = parsed.comment !== "" && !/^[ \t]/.test(parsed.comment);
          lines[dmIndex] = `${parsed.prefix}${yamlScalar(target)}${glued ? " " : ""}${parsed.comment}`;
          defaultModelAction = { value: target };
        } else {
          defaultModelAction = "keep";
        }
      }
    }
  }

  return {
    text: joinConfigLines(hadBom, usesCrlf, lines),
    defaultModelAction,
    originalParsed,
  };
}

// byok-remove 的删除面：纯文本函数，定位 custom_provider 子块内该键子块并删除
//（节空连节行删），返回新文本。键不在时原样返回。
export function spliceMcodeCustomProviderKey(text, key) {
  const originalText = typeof text === "string" ? text : "";
  const { hadBom, usesCrlf, lines } = splitConfigLines(originalText);
  let headerIndex = findTopLevelKeyIndex(lines, "custom_provider");
  if (headerIndex === -1) return originalText;
  let { contentEnd } = customProviderBlockBounds(lines, headerIndex);
  let children = customProviderChildren(lines, headerIndex, contentEnd);
  const child = children.find((entry) => entry.key === key);
  if (!child) return originalText;
  lines.splice(child.start, child.end - child.start);
  // 节空连节行删：复扫确认无剩余子键。
  headerIndex = findTopLevelKeyIndex(lines, "custom_provider");
  if (headerIndex !== -1) {
    ({ contentEnd } = customProviderBlockBounds(lines, headerIndex));
    children = customProviderChildren(lines, headerIndex, contentEnd);
    if (children.length === 0) lines.splice(headerIndex, 1);
  }
  return joinConfigLines(hadBom, usesCrlf, lines);
}

// ── 写前复检 ────────────────────────────────────────────────────────────────
// 行级拼接可能没落对位置的最后防线（dsh :529-538 同款纪律）：拼接文本必须可解
// 析，且 (a) 每个托管键 deepEqual 预期 entry；(b) 被删键不在；(c) defaultModel
// 解析值符合裁决预期；(d) 顶层除 custom_provider/defaultModel 外全部键的解析值
// 与原解析 deepEqual（锚点与 provider 树无损验证）；(e) 原文的锚点字面仍逐个
// 在场。任一失败原文件不动。
function stableStringify(value) {
  return JSON.stringify(value) ?? "undefined";
}

function verifyMcodeSplice(originalText, mergedText, managedEntries, defaultModelAction) {
  let originalParsed;
  let mergedParsed;
  try {
    originalParsed = parseMcodeConfigText(originalText, "<original>");
  } catch {
    return { ok: false, detail: "original text unparseable" };
  }
  try {
    mergedParsed = parseMcodeConfigText(mergedText, "<merged>");
  } catch {
    return { ok: false, detail: "merged text unparseable" };
  }
  const asDoc = (doc) => (doc && typeof doc === "object" && !Array.isArray(doc) ? doc : {});
  const original = asDoc(originalParsed);
  const merged = asDoc(mergedParsed);
  const customProviderOf = (doc) =>
    doc.custom_provider && typeof doc.custom_provider === "object" && !Array.isArray(doc.custom_provider)
      ? doc.custom_provider
      : {};
  const originalCustom = customProviderOf(original);
  const mergedCustom = customProviderOf(merged);

  // (a) 托管键 deepEqual 预期。
  for (const [key, entry] of Object.entries(managedEntries ?? {})) {
    if (!Object.hasOwn(mergedCustom, key) || stableStringify(mergedCustom[key]) !== stableStringify(entry)) {
      return { ok: false, detail: `managed key "${key}" did not land as built` };
    }
  }
  // (b) 前缀收敛的键不在。
  for (const key of Object.keys(originalCustom)) {
    if (key.startsWith(MANAGED_PREFIX) && !Object.hasOwn(managedEntries ?? {}, key) && Object.hasOwn(mergedCustom, key)) {
      return { ok: false, detail: `stale managed key "${key}" still present` };
    }
  }
  // (c) defaultModel 裁决预期。
  const hasDefaultModel = Object.hasOwn(merged, "defaultModel");
  if (defaultModelAction === "delete" || defaultModelAction === "none") {
    if (hasDefaultModel) return { ok: false, detail: "defaultModel should be absent" };
  } else if (defaultModelAction === "keep") {
    if (stableStringify(merged.defaultModel) !== stableStringify(original.defaultModel)) {
      return { ok: false, detail: "defaultModel changed though the verdict was keep" };
    }
  } else if (defaultModelAction && typeof defaultModelAction === "object") {
    if (merged.defaultModel !== defaultModelAction.value) {
      return { ok: false, detail: `defaultModel expected "${defaultModelAction.value}"` };
    }
  }
  // (d) 其余顶层键 deepEqual 原解析。
  const skip = new Set(["custom_provider", "defaultModel"]);
  for (const key of Object.keys(original)) {
    if (skip.has(key)) continue;
    if (!Object.hasOwn(merged, key) || stableStringify(merged[key]) !== stableStringify(original[key])) {
      return { ok: false, detail: `top-level key "${key}" drifted` };
    }
  }
  for (const key of Object.keys(merged)) {
    if (skip.has(key)) continue;
    if (!Object.hasOwn(original, key)) return { ok: false, detail: `unexpected new top-level key "${key}"` };
  }
  // (e) 锚点字面保全。
  const anchors = originalText.match(/&[A-Za-z0-9_][A-Za-z0-9_-]*/g) ?? [];
  for (const anchor of anchors) {
    if (!mergedText.includes(anchor)) return { ok: false, detail: `anchor "${anchor}" lost` };
  }
  return { ok: true };
}

// ── 写手主流程 ──────────────────────────────────────────────────────────────
// High-level write: read config.yaml, splice the managed namespace, verify,
// atomically write, re-read, book the sidecar. Returns
// { ok, unchanged, reason? }。
export function writeMcodeConfig(store, port, token, sidecarRoot, cfgPath, catalog = catalogForRoot(sidecarRoot), effortsEnabled = null) {
  // 相对路径闸门：home 缺失时解析出相对路径，绝不能交给 mkdir/写盘在进程 CWD
  // 落盘（qoder :395-401 同款；uninstall/byok 调用链也从这里兜）。
  if (!isAbsolute(cfgPath)) {
    return {
      ok: false,
      unchanged: true,
      reason: `refusing to write relative mcode config path ("${cfgPath}"); home directory unresolved`,
    };
  }
  const managedProviders = extractManagedProviders(store);
  const autoChannel = deriveAnyswitchChannel(store, MCODE_AGENT_ID);
  const previous = readSidecar(sidecarRoot);
  const previousManaged = previous.providers;
  // 空库早退（早退不动 sidecar）。
  const noHistory = Object.keys(managedProviders).length === 0 && !autoChannel && previousManaged.length === 0;
  if (noHistory && !existsSync(cfgPath)) {
    return { ok: true, unchanged: true, reason: "no Anyswitch providers with models" };
  }
  // 数据根闸门：新装未跑不建根——config.yaml 是 app 生成态，抢建会与 app 首跑
  // 生成逻辑冲突；store watcher 的下一轮变更自动追平。
  if (!existsSync(dirname(cfgPath))) {
    return { ok: true, unchanged: true, reason: "mcode data root not present; will sync after the app has run once" };
  }

  let text;
  const hasManagedThisRound = Object.keys(managedProviders).length > 0 || autoChannel !== null;
  try {
    text = readFileSync(cfgPath, "utf8");
    if (noHistory && !text.includes(MANAGED_PREFIX)) return { ok: true, unchanged: true };
  } catch (error) {
    if (error?.code === "ENOENT") {
      if (!hasManagedThisRound) {
        // 空集收敛 + 文件已删：跳过不建文件，只把 sidecar 清账（stripMcode 场
        // 景：卸载绝不凭空新建空壳 config.yaml）。
        writeSidecar(sidecarRoot, []);
        return { ok: true, unchanged: true, reason: "mcode config absent; nothing to converge" };
      }
      // 本轮有托管内容：重建照写（文件被删后的重建，同此分支）。
      text = "";
    } else {
      return { ok: false, unchanged: true, reason: `mcode config unreadable: ${error.message}` };
    }
  }

  // Switch off → no library answer（qoder :368 同款闸门）。
  const effectiveCatalog = (effortsEnabled ?? effortSupplementEnabled(sidecarRoot)) ? catalog : null;
  const providers = withAggregateChannel(managedProviders, autoChannel);
  const managedEntries = {};
  for (const [mapKey, provider] of Object.entries(providers)) {
    managedEntries[`${MANAGED_PREFIX}${mapKey}`] = buildMcodeProviderEntry(mapKey, provider, port, token, effectiveCatalog);
  }
  const aggregateMapKey = Object.keys(providers).find((key) => isAggregatePlaceholder(providers[key])) ?? null;
  const aggregateManagedKey = aggregateMapKey === null ? null : `${MANAGED_PREFIX}${aggregateMapKey}`;

  let merged;
  try {
    merged = mergeMcodeConfigDetailed(text, managedEntries, aggregateManagedKey, previous.nativeModel);
  } catch (error) {
    // fail-closed：unparseable 语料绝不当作空文件覆写。
    if (error?.code === "UNPARSEABLE_MCODE_CONFIG") {
      return { ok: false, unchanged: true, reason: error.message };
    }
    throw error;
  }
  const original = merged.originalParsed?.defaultModel;
  const nativeModel = typeof original === "string" && /^(?:custom_provider:)?anyswitch-/.test(original)
    ? previous.nativeModel : original;
  const state = hasManagedThisRound && typeof nativeModel === "string" ? { nativeModel } : {};
  const spliceVerify = verifyMcodeSplice(text, merged.text, managedEntries, merged.defaultModelAction);
  if (!spliceVerify.ok) {
    return { ok: false, unchanged: true, reason: `mcode config splice verification failed: ${spliceVerify.detail}` };
  }

  // unchanged 短路：不写不备份，sidecar 照常续账。
  if (contentHash(merged.text) === contentHash(text)) {
    writeSidecar(sidecarRoot, Object.keys(providers), state);
    return { ok: true, unchanged: true };
  }

  atomicWriteFile(cfgPath, merged.text);

  // 写后重读验证（官方五要素之「写后重读检查」）：失败报端点失败，下一轮
  // store watcher 重试——不二次回写回滚。
  try {
    const reread = readFileSync(cfgPath, "utf8");
    if (contentHash(reread) !== contentHash(merged.text)) {
      return { ok: false, reason: "post-write verification failed" };
    }
  } catch {
    return { ok: false, reason: "post-write verification failed" };
  }

  writeSidecar(sidecarRoot, Object.keys(providers), state);
  return { ok: true, unchanged: false };
}
