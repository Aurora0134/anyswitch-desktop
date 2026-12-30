# Anyswitch Desktop — 架构说明

## 1. 项目简介

Anyswitch Desktop 是一套面向 Windows 的独立桌面应用，将多家 OpenAI 兼容上游（以及经由协议转换的 Anthropic 客户端）统一收口到本地 relay 进行凭据隔离、渠道路由、终端托管与面板监控。核心目标：

- **凭据不出本机**：上游 API Key 用 Windows DPAPI（CurrentUser 作用域，单代桌面协议熵 `AnyswitchDesktop|DPAPI|<ProviderId>`）按提供方封存，relay 仅在请求时即时解密，**从不落盘明文**。解密结果是否在本进程内保留由设置项「缓存上游密钥」决定（`credentialCacheEnabled`，默认开）：关闭时用后即焚、每个请求重新解密；开启时按**凭据密文哈希**复用已解出的值，密文一变（轮换密钥／改 `credentialFile`／换 store）立即失效，开关关掉的当下即清空内存中的明文。
- **store 即唯一真相源**：一份 `store.json` 描述全部 provider、模型目录、模型映射与号池元数据，relay 路由纯靠它，管理面（panel）写、relay 与各端点配置写手读。
- **无感多地址退避 + 协议透传**：主地址失败自动按序重试备用地址（180s 生成预算、5xx 透传）；Anthropic 客户端经 relay 无缝对接 OpenAI 兼容上游。
- **桌面独立运行与受控生命周期**：由 Electron 主壳（`desktop/main.cjs` / `desktop/runtime.cjs`）托管 `panel`（`47920`）、`relay`（`47921`）与 `terminal`（`47923`）三个环回服务进程，各进程独立启动和恢复。设置页通用面板支持免管理员权限开机自启（登录任务 **Anyswitch Desktop Panel**）。

## 2. 架构分层

全部运行时能力与桌面服务共享同一份桌面数据目录（位于 `%LOCALAPPDATA%\Anyswitch Desktop\`）与安装目录（默认位于 `%LOCALAPPDATA%\Programs\Anyswitch Desktop\`，首次安装时可选）：

```
┌──────────────────────────────────────────────────────────────────────┐
│  Anyswitch Desktop 数据根  %LOCALAPPDATA%\Anyswitch Desktop\         │
│    store.json        —— 路由/模型/号池元数据（不含任何秘密）          │
│    credentials\      —— 每提供方一个 DPAPI 密文文件                   │
│    settings.json     —— relay 与面板持久设置                         │
│    prompts.json      —— 提示词预设与端点开关                         │
│    skills.json       —— Skills 仓库配置                              │
│    mcp.json          —— MCP 定义密文、摘要、分配关系与写入指纹        │
│    relay-token*      —— 本地环回服务鉴权令牌与轮换链                 │
└───────┬───────────────────────────────────┬──────────────────────────┘
        │ 只读 + 请求时解密                  │ 只读（同步写各家配置）
        ▼                                   ▼
┌───────────────────────────────┐  ┌────────────────────────────────────┐
│  relay（127.0.0.1:47921）     │  │  端点配置写手（src/launchers/*）   │
│  loopback HTTP 服务：鉴权/    │  │  把托管渠道写进各端点配置文件      │
│  路由/协议转换/退避/流式转发  │  │  （zcode/dsh/pi/kimi/qoder/codex/  │
│  与稳定性监控                 │  │   opencode/grok/workbuddy/mcode）  │
└───────────────────────────────┘  └────────────────────────────────────┘
        ▲                                   ▲
        └───────────────┬───────────────────┘
                        │ 托管与 IPC 控制
┌───────────────────────┴──────────────────────────────────────────────┐
│  Desktop Shell（desktop/main.cjs + desktop/runtime.cjs）             │
│  Electron 托盘/窗口 + 内置更新器（desktop/updater.cjs）              │
│  直接管理 Panel、Relay 和 Terminal 三个子进程                        │
└──────────────────────────────────────────────────────────────────────┘
```

- **Desktop Shell**：`desktop/main.cjs` 与 `desktop/runtime.cjs` 负责单实例锁、托盘控制、内嵌面板窗口与受控子进程管理，并通过 `desktop/updater.cjs` 承接以官方 GitHub Releases 为来源、按 GitHub 资产摘要校验的桌面应用更新。
- **Panel** 在 `47920` 提供桌面窗口和浏览器共用的管理界面。每次请求 `GET /panel/api/status` 时，面板通过一次 IPC 取得中继、终端和更新状态。Panel 意外退出后，主进程重试并在原窗口重新加载。
- **Relay** 在 `47921` 根据 `store.json` 转发请求。该端口保留 `/panel` 跳转和启动器使用的 `POST /panel/api/session/report`。管理接口只在 Panel 提供。Relay 不可用时，依赖中继的请求可能中断，普通命令行和直连 Agent 仍可运行。
- **Terminal** 在 `47923` 托管 PTY。Panel 通过 IPC 请求主进程启停终端，输入和输出流仍由面板转发给终端。Panel 或 Relay 重启不会结束已有 PTY。终端意外退出后，主进程在 10 分钟内最多自动重启 5 次。手动停用后保持停用，直到用户再次启动。退出应用会结束托管的进程树。
- **端点配置写手**：store 变更即把托管渠道（号池归并后）整体重建进各家真实用户配置文件（如 `~/.codex/config.toml`、`~/.config/opencode/opencode.json` 等），行为与 Web 版生产直管一致；`src/shared/desktop-client-guardrail.mjs` 中的隔离镜像开关默认关闭。
- 解耦点就是 store：管理面（panel）写、relay 与配置写手读，路由完全由 store 决定（不内置任何 provider 列表）。

## 3. 核心特性

1. **多 BaseURL 无感退避**
   provider 可配置 `fallbackURLs`（string[]）。请求时按 `baseURL` + `fallbackURLs` 顺序逐个尝试：每次 180s 生成超时预算、指数退避（1s/2s/4s 封顶）、4xx 视为终态不重试、5xx 切下一个备用地址；端点耗尽时透传最后一次上游真实 5xx 状态码，纯网络/传输失败返回 502。

2. **reasoning 元数据采集**
   discovery（`GET /v1/models`）正确采集并映射各模型的 `contextWindow`、`maxOutputTokens`、`supportsReasoning`（布尔）；store-schema 接受 per-model 的 `supportsReasoning`/`reasoningEffortLevels`/`defaultEffort` 与 provider 级模板 `reasoningVariants`；catalog-resolver 透传这些字段；所有 provider 的模型目录只解析显式 `models` 映射，不合并 opencode 的 `whitelist`。

3. **opencode 托管渠道外部注入**
   托管 provider（baseURL 指向 relay、apiKey 用 `{file:...}` 引用数据根 `relay-token` 文件、静态 `x-agent-id` 头 + `{env:ANYSWITCH_AGENT_INSTANCE}` 实例头）与 reasoning variants 由 `src/launchers/opencode-merge-config.mjs` 整体重建进 `~/.config/opencode/opencode.json`（纯 JSON 托管文件；opencode 会把它与用户手写的 `opencode.jsonc` 合并加载，后者永不被 anyswitch 触碰）。策略：号池经 `deriveVisibleChannels` 归并为单渠道、成员吸收；`supportsReasoning:false` 硬豁免；无显式 wire 值的 `off` 档不出 variants。

4. **协议透传**
   Anthropic Messages API ↔ OpenAI Chat Completions 双向转换（仅翻译 Claude Code 实际发出的允许字段，其余丢弃，思考深度不在允许字段内）。Claude Code 点名的档位（`output_config.effort`／顶层 `reasoning_effort`／顶层 `effort`）因此只在原始 Anthropic body 里可见，由请求面注入层读出、夹到该模型已知挡位后写成上游的 `reasoning_effort`；只表示「要思考」而没给档的（`thinking.type=adaptive`、只带 `budget_tokens`）仍按库默认代填，`thinking.type=disabled`／`off`／`none` 则既不转发也不代填。详见下条请求面规则。

5. **兜底档位映射**
   catalog 生成阶段用关键词档位映射推断上下文窗口（各端点写入器与 Codex 模型目录共用 `src/catalog/context-fallback.mjs`）：GPT-5.x/GPT-6 → 1.05M，Claude Opus 4.6 起/Sonnet 5/Sonnet 4.6/Fable → 1M，Opus 4.5 与 Sonnet 4.5/Haiku → 200K，Kimi K3 → 1048576、Kimi K2 → 262144，Grok 4.5–4.7 → 500000，SenseNova 6.7/6.8 → 262144；未命中关键词的模型统一给 `1M` 兜底（而非 128K 硬编码或 999M 假数值）。

6. **DSH 推理挡位知识库兜底**
   DSH 对自定义 provider route 只认配置里显式声明的 `reasoningEfforts`（`dsh-llm-pi-ai` 的 `resolveModelReasoning` 对非 catalog route 恒 `reasoning: false`），线上发现协议（`LlmDiscoveredModel`）也不携带推理字段——两层都断供。`src/catalog/reasoning-fallback.mjs` 读取 DSH 自带安装的 pi-ai 模型知识库（`@earendil-works/pi-ai/dist/providers/data/*.json`，与 DSH dispatch 同源），按模型 id（含 `go/` 等网关前缀的末段回退）解析 `thinkingLevelMap` wire 拼写与 `compat.thinkingFormat`，作为 store 字段/provider 模板之后的第 3 级兜底注入该 profile 的 `cordis.patch.yml`。厂商条目优先于网关镜像；无 map 条目按 pi-ai 基础五挡语义展开；`enabled/off` 二值开关折叠为 `off/low`。fail-open：知识库缺失时返回空索引，不阻塞配置同步。

7. **store 单一真相源 + 写保护**
   `store.json` 是唯一真相源，relay 路由纯靠它。写保护两道：(a) CAS 哈希写——`writeStore` 基于读取时拿到的内容哈希做 compare-and-swap（`casWriteFile` + 跨进程文件锁），并发改写会以 `PreconditionFailed` 失败而非静默覆盖；(b) generation digest——discovery 记录“决定请求去哪的 store 字段”的内容摘要，`POST /v1/messages` 重算并失配即返 409，防止路由漂移。

8. **思考强度挡位库（两面注入）**
   上游 `/models` 不声明推理挡位能力，客户端也大多不发 `reasoning_effort`，端点里的挡位区因此对中转站渠道整体失效。anyswitch 自持一份「模型 → 可选挡位」库补齐两面：

   - **数据**：运行时首先读取 `%LOCALAPPDATA%\Anyswitch Desktop\thinking-efforts.db.json`，该文件不入库。缺失且进程无上次可用副本时，读取随包分发的 `thinking-efforts-baseline.json`。`src/catalog/effort-catalog.mjs` 逐条校验模型和挡位，解析失败时沿用上次可用副本。
   - **配置面**：把挡位写进各端点自己的模型能力配置，让选择器出真挡位。pi `thinkingLevelMap`+`compat.thinkingFormat`、ZCode `reasoning{enabled,variants,defaultVariant}`、kimi `support_efforts`/`default_effort`/`reasoning` 与 `capabilities = ["thinking"]`——后一项是桌面端与网页端唯一认的「这个模型会思考」：它们那张模型目录表里没有 `reasoning` 这个键，而自动补 thinking 只在 anthropic 协议上发生，托管渠道一律是 `type = "openai"`，所以缺这一行就是「终端能选档、桌面端写着不支持思考强度」。声明与 kimi 自探的能力取并集，只加不减，故不影响工具调用等既有能力；`always_thinking` 永不写入（那是连关掉思考都不许）。这三家过 `modelEffortSurface` 按各自词表裁剪。DSH 在 store 标注 / 渠道模板 / pi-ai 知识库之后追加一级兜底（不参与路由级方言判定），兜底级同样按 DSH 词表裁剪（dsh-llm-pi-ai 对 `reasoningEfforts` 键做固定集合校验，词表外的挡位名会让整份 profile 配置拒载）。词表共八档 `off/light/minimal/low/medium/high/xhigh/max`：`light` 是 gpt-5.6 及以上独有的最轻挡，pi/DSH 两家的固定档位集不含它、裁剪时剔除，其余端点原样渲染。Qoder 只取"有无挡位"的布尔（`capabilities.thinking` 必须是裸布尔——其运行时严格按布尔解析，对象形状会静默落成 false），挡位只能走请求面到达。
   - **请求面**：`src/catalog/effort-injection.mjs` 在出上游前补写思考深度（OpenAI 路径与 Anthropic 路径共用一个注入器实例）。五条规则——客户端自己把字段写在 body 里（含显式 `null`）一律不覆盖；客户端以别的协议形状点名档位（Anthropic 面没有 `reasoning_effort`）则转成上游字段，先夹到该模型已知挡位表内最接近的一档（保证发出去的值一定被接受、不会误触渠道拒收）；代填值取库 `default`，现库默认只落 `high`/`xhigh`、无 `max`，库与仓根基线都不可用时乐观默认 `high`（不给 `max`：部分上游网关对超长深思考请求设墙钟上限并照常计费）；上游 400/422 报文提到该参数则去字段重试一次并把渠道记为拒收。拒收集是**进程内存态**：`store.json` 归 panel 进程写（CAS+删除日志），relay 写它会与 UI 抢盘，重启丢一个标记只多一次重试。
   - **开关**：面板设置项「注入思考强度」（`settings.json` 的 `injectThinkingEffort`，默认开）同时管请求面注入与 kimi 全局 `[thinking]` 接管；关闭后请求原样透传。kimi 的 `[thinking]` 只改已存在的表：把 `enabled` 就地翻 true（表内没有该键时在表内补一行），找不到该表或值不是裸布尔就拒改并落日志（重复定义 `[thinking]` 会让 kimi 整份配置解析失败），改写走 `writeKimiConfigToml`（内容未变即整轮跳过，不留备份副本）。
   - fail-open 贯穿两面：挡位解析失败绝不拖垮 relay 请求或配置同步。

## 4. 目录结构

### store / 真相源层
- `src/store/store-core.mjs` — store 管理的纯函数：渠道注册、模型发现结果的分类与合并、刷新语义、错误面判定，全部无 IO；面板写侧与诊断共用这一份判定，避免两处各自解释 store 形状。
- `src/store/store-service.mjs` — 面板写侧的 store 服务：把 `store-core` 的纯函数接到 `store-io`/DPAPI/catalog 上，承载注册、刷新、删除事务（先落删除日志、再动 store、最后动密文，任一步失败可判定该继续还是保留凭据）与模型映射和号池写入。
- `src/store/store-io.mjs` — 存储 IO 层：加载校验 `store.json`（返回内容哈希供 CAS），在固定 `credentials` 根下解析 `credentialFile`、读取密文；`writeStore` 支持 CAS 乐观并发。
- `src/store/store-schema.mjs` — store 纯函数校验器：强制“store 不含秘密”不变量，校验 providers/models/`credentialFile` 引用/`fallbackURLs`/`contextWindow`/`maxOutputTokens`/`reasoningVariants`。
- `src/store/credential-ref.mjs` — `credentialFile` 引用纯函数校验器：拒绝绝对路径/盘符/UNC/父级穿越/分隔符/Windows 保留设备名，确保引用无法逃出 credentials 目录。
- `src/store/atomic-write.mjs` — 原子写助手：`atomicWriteFile`（temp+rename）、`casWriteFile`（基于内容哈希的 CAS + 跨进程文件锁）、`contentHash`（sha256 CAS 比较）。
- `src/store/data-bundle.mjs` — 配置导出与导入：使用桌面专属 `edition: "anyswitch-desktop"` 与 `anyswitch-desktop-export` 前缀，保留同机 DPAPI 可移植性、明文密钥外发边界检查与 `pre-import` 备份恢复；导入 Web 包时按发现目录归一模型列表。
- `src/catalog/catalog-generation.mjs` — 路由摘要（generation digest）：对决定“请求去哪”的 store 字段取哈希；discovery 记录、请求时重算失配返 409。
- `src/catalog/catalog-resolver.mjs` — 模型目录解析器：把模型条目解析为 Store 模型对象，透传 `contextWindow`/`maxOutputTokens`/`supportsReasoning` 等元数据。
- `src/catalog/context-fallback.mjs` — 上下文分层兜底规则（tier-based context fallback）。
- `src/catalog/reasoning-fallback.mjs` — 推理挡位知识库兜底：按模型 id 查询 DSH 内置 pi-ai 模型数据库（`thinkingLevelMap`/`thinkingFormat`），产出 DSH `reasoningEfforts` wire 映射。
- `src/catalog/effort-catalog.mjs` — 思考强度挡位库的唯一读入口（`%LOCALAPPDATA%\Anyswitch Desktop\thinking-efforts.db.json`）：模型 id 归一化 + 点横拼写候选、条目级校验、mtime+体积热加载、解析失败沿用旧副本，并按端点词表裁剪挡位；库缺失时给乐观默认 `high,xhigh,max`。
- `src/catalog/effort-injection.mjs` — 请求面注入：客户端未发挡位时补库默认，上游 400/422 提到该参数则去字段重试一次并把渠道记为拒收（进程内存态，不写 store）；受「注入思考强度」开关控制，OpenAI 与 Anthropic 两条路径共用一个实例。

### 协议与流处理层
- `src/relay/protocol.mjs` — Anthropic ↔ OpenAI 兼容协议互转（纯函数）。
- `src/relay/wire-id.mjs` — 规范线缆 ID 打包/解包（`provider/model` 与 `anthropic/<provider>/<model>`），严格单次剥离、按首个 `/` 切分；`buildWireCatalog` 检测 wire ID 碰撞。
- `src/channels/claude-tier-mapping.mjs` — Claude Code 档位入口名（Sonnet/Opus/Fable/Haiku）→ 托管模型的映射判据（纯函数）：剔 `[1m]` 后缀、认档位词本身与 `claude-` 家族段，两个档位词同现即不接管，未配置的档位不降级、不塌默认。判据与设置归一（`parseClaudeTierMappings`）同处一个模块，中继与设置层共用。
- `src/relay/stream.mjs` — SSE 流翻译（纯状态机）：把上游 OpenAI `chat.completion.chunk` 流翻译为 Anthropic Messages SSE 事件序列。
- `src/relay/openai-stream-guard.mjs` — OpenAI 流式响应守卫（坏流过滤、孤儿 tool_call 拦截、reasoning 字段即时放行）；可选的信封补齐（`fillChunkEnvelope`，仅 grok 开启）为缺 `id`/`created`/`model` 的数据块补字段并回显首值。

### Codex 音视频输入

Codex 的模型目录为 `gpt-6.3-astra` 声明音频输入，渠道设置的 `inputModalities` 优先。用户消息或工具结果带有 `input_audio` 时，中继沿用已选渠道和号池，直接请求上游 `/responses`。上游需支持流式 Responses 和内嵌音频。中继不把音频转换为文字，已向客户端发出事件后遇到断流也不重放工具调用。

可选的 [本地媒体工具](../src/agents/local-media.mjs) 通过标准输入输出提供 `media_info` 和 `read_media`。将它注册为 Codex MCP 服务时，命令选 Node.js，参数依次为脚本、允许读取的目录、[FFmpeg](https://ffmpeg.org/download.html) 可执行文件的绝对路径。安装版脚本位于 `resources/service/src/agents/local-media.mjs`。只授权需要处理素材的目录。该工具独立于 ChatGPT 云端工具，不改动官方服务地址。

两个工具都用 `path` 指定本地文件。长文件可先用 `media_info` 查询时长（秒）、音轨数和首条视频流的宽高，时长或尺寸未知时返回 `null`。`read_media` 的 `start` 和 `seconds` 以秒计，默认从开头取 10 秒，单次最多 30 秒。`frames` 默认 0，设为 1 至 6 可提取视频帧。`audio` 默认开启，无声画面可关闭。工具在本机解码，所选音轨和画面会随模型请求发送到配置的上游。遇到片尾、缺少音轨或抽帧失败时保留已读出的内容，并标明缺失原因。

中继不按请求体大小拦截 Chat Completions、Messages 或 Responses 请求。大请求按消息和内容块分段解析。普通 Responses 请求不按大小或数量删减图片和音频，本轮音频与历史音频均走原生 Responses。上游仍可按自身限制拒绝请求。

上下文压缩时，中继把图片和音频替换为文字标记，保留时间、工具调用和文字结果。路径或请求头已标明压缩时，每个媒体块解析完就释放。仅在正文中标明压缩时，读完后再处理。长文件分段读取时，建议随读随记时间和观察结果。

本地 Responses 引用缓存仍限 32 MiB、64 轮和 10 分钟。单轮快照放不下时跳过缓存，请求照常转发。客户端如需续接未缓存的响应，须重发历史。

### 模型流的资源限制

三种协议共用 [转发管线](../src/relay/stream-pipe.mjs) 和 [读写控制](../src/relay/stream-flow.mjs)。客户端写缓冲达到高水位时，中继暂停读取上游，等缓冲排空后再继续。Responses 的结束事件依次生成和发送，大帧分段写入，同一事件的内容和顺序保持不变。

- 等待客户端排空超过 60 秒，中继取消上游并关闭本次连接，不重试。客户端断开或取消会立即终止等待。
- 单次等待上游数据超过 180 秒，按断流处理，沿用请求的保活和重试配置。等待客户端期间不计上游空闲时间。
- [流式守卫](../src/relay/openai-stream-guard.mjs) 按 UTF-8 字节计量。单行上限 4 MiB，首字前暂存、待判定思考标签前缀和单个未完成工具调用的暂存各限 8 MiB，工具索引和已完成调用各限 4096 个。
- 需要保留的正文、推理内容及工具调用帧共用 32 MiB 预算，续接沿用之前的用量。关闭保活后不保留续接副本。Responses 仍需保留完整输出以生成结束事件。上述限制约束单条流中的数据量，进程实际内存还包括对象、序列化与并发请求等开销。
- 超限即取消上游，不再续接、重试或切换成员。发出响应头之前返回 HTTP 502，之后按当前协议发送错误事件并结束流。

### relay / 服务层
- `src/relay/handler.mjs` — Anthropic 路径请求处理器：恒定时间 token 鉴权 → 加载 store → 档位映射接管预检（仅 Claude 端点、仅严格解析已拒的档位名）→ 解包 wire ID → generation 校验 → 解密凭据 → 协议转换 → fallback URL 列表发上游；除该预检外全程 fail-closed。两条请求路径（本模块与原生路径处理器）在凭据取不到时都会落一条带端点名、原因分类与耗时的 error 日志，并把这次失败计入 relay 自检——客户端只看到一句泛化的 502，日志不含任何密钥材料。
- `src/relay/openai-handler.mjs` — OpenAI 原生路径处理器：`/v1/models` 与 `/chat/completions` 直通到 OpenAI 兼容上游（不做协议翻译）。
- `src/relay/openai-path.mjs` — OpenAI relay 路径解析。
- `src/relay/server.mjs` — Anthropic 前端 loopback HTTP 服务（127.0.0.1、随机会话 token）。
- `src/relay/openai-server.mjs` — OpenAI 前端 loopback HTTP 服务（服务身份标记 `anyswitch-relay`）。
- `src/launchers/launch.mjs` — 生产装配线：组装 loadStore + DPAPI loadCredential + `createRetryingFetch`（180s 超时/指数退避/5xx 透传/502 兜底）。密钥加载独立成 `createCredentialLoader`：复用判据是**凭据密文的哈希**而非 mtime 或时间窗，因此轮换密钥、改 `credentialFile`、换 store 全部自动失效；失败按 `src/ops/dpapi.mjs` 的固定错误码归类成可落日志的原因，绝不回显底层文本。
- `src/shared/service-health.mjs` — relay 自检：只统计「中继自身原因」的失败（取不到凭据、store 读不了或校验不过），连续 5 次即 `degraded`；清零信号是「真的把请求送到了上游」（它同时证明凭据读得出、网络出得去），客户端 4xx 与上游 429/5xx 都不计。结论随根路由下发，面板据此判断 relay 是否可正常服务。
- 桌面运行时严格绑定三个指定端口，端口占用时按服务独立重试。主进程校验子进程的 PID、端口和构建身份，服务间的环回请求还会核对实例归属。
- `src/launchers/launcher.mjs` — Claude 启动器：注入端点与 token、设置 NO_PROXY、剥离继承 API Key；设置页「以 bypassPermissions 启动」开关注入的 `--dangerously-skip-permissions` 也在这里现读现用（用户已手带则不重复）。

### 桌面壳与控制面层
- `desktop/main.cjs` / `desktop/runtime.cjs` / `desktop/runtime-host.mjs` — Electron 主壳与服务运行时宿主：管理桌面单实例锁、托盘、主窗口与 `panel`（47920）/ `relay`（47921）/ `terminal`（47923）子进程。
- `desktop/desktop-dispatch.mjs` — `anyswitch.cmd` 入口的桌面调度器：注入 `ANYSWITCH_INSTALL_ROOT`、`ANYSWITCH_APP_ROOT`、桌面端口与版本构建身份，拉起 `src/.../*.mjs` 启动器。
- `desktop/updater.cjs` / `desktop/update-provider.cjs` / `desktop/update-manifest.cjs` / `desktop/update-recovery.mjs` — Anyswitch Desktop 自更新面：固定从官方 GitHub Releases 发现版本与安装器，复用 `resources/service` 中的 release-service 查询与 net-proxy 出口，按 GitHub 资产的 SHA-256 与大小流式校验下载；用户确认「应用更新」后生成带本地 SHA-512 的离线恢复事务并执行安装。
- `src/shared/desktop-runtime.mjs` / `src/shared/desktop-client-guardrail.mjs` — 桌面常量与运行环境契约（数据根 `Anyswitch Desktop`、安装根 `Programs\Anyswitch Desktop`、端口 `47920/47921/47923`、测试隔离沙箱契约与默认关闭的历史护栏开关）。
- `src/relay/relay-host.mjs` 负责中继服务、模型配置同步和请求统计。各进程分别写入 `logs/relay-host.log`、`logs/panel-host.log` 和 `logs/terminal-host.log`。
- `src/panel/panel-host.mjs` — 独立常驻控制面板宿主（`127.0.0.1:47920`）：Relay 尚未就绪时仍可查看状态。
- `src/panel/panel.mjs` — 面板路由（`/panel` 与 `/panel/api/*`），与 `desktop/runtime.cjs` 协同处理应用信息、托盘/IPC 更新路由（`/panel/api/updates*`、`/panel/api/self-update*`）、开机自启（`/panel/api/autostart*`）、桌面快捷方式（`/panel/api/desktop-shortcut/create`）、客户端环境检测与升级（`/panel/api/environment*`）及 store/stats/skills/presets/terminal 接口。
- `panel-ui/panel.html` / `panel-ui/panel.css` / `panel-ui/panel.js` — 桌面控制面板前端资源（含桌面标题栏控件、实时监测、渠道管理、Skills、提示词预设、使用统计、终端与设置视图）。
- `src/agents/agent-discovery.mjs` 提供客户端启动入口。关于页沿用该入口，缺失时再通过 `src/agents/npm-paths.mjs` 查找其他全局目录并核对包和入口。补充查找只用于更新，不改变启动器或服务进程的 PATH，也不触发提示词与技能同步。
- `src/ops/environment-service.mjs` 提供关于页的本地安装记录。每条记录标明组件、区域版、路径、版本来源与代管状态。系统信息显示客户端更新使用的 Node.js 和 npm 版本，悬停可查看路径和服务使用的 Node.js 版本。
- `src/agents/client-update-journal.mjs` 与 `src/agents/client-update-worker.mjs` 在数据目录登记任务，交给独立进程执行。登记时检查客户端和 npm 全局目录是否已有任务占用。面板重启后可继续查询。
- `src/agents/client-lifecycle.mjs` 按选定组件调用更新方式。`src/agents/npm-runtime.mjs` 检查 Node 与 npm 组合及生效的全局目录。`src/agents/npm-install.mjs` 负责核对包、试装和安装后验证。
- `src/ops/version-check.mjs` 与 `src/ops/release-service.mjs` 负责客户端版本比较、官方版本查询与桌面版的 GitHub Releases 发现。本地结果缓存一分钟，成功的远端结果缓存十分钟。手动检测可强制刷新。
- `src/agents/agent-skills.mjs` — Skills 管理 tab 后端：主仓库扫描（递归识别含 SKILL.md 的目录）、NTFS junction 部署/解除到各 agent 端点、回收站删除、端点本地 skill 收编合并、原生目录选择对话框、SKILL.md 正文读写；配置存 `%LOCALAPPDATA%\Anyswitch Desktop\skills.json`。
- `src/agents/session-report.mjs` 处理启动器的会话统计上报。Panel 和 Relay 共用这段逻辑。
- `src/agents/agent-sync.mjs` 按接管选择同步客户端模型。`panel-ui/board.js` 根据 `GET /panel/api/status` 显示保存的选择，通过 `POST /panel/api/model-takeover` 切换单个 Agent。卡片运行状态和中继指标来自 `GET /panel/api/agents` 及活动推送。面板根据主进程启动时间 `runStartedAt`，从本地会话索引补充本次运行的 `directMetrics`。看板显示时合并去重后的用量，复用会话行和折叠详情。切换选择不会清空仍在进行的请求。直连切换后，若该 Agent 在切换前已有的主进程仍存活，卡片持续显示「重启后生效」；保护清单由服务端随代理状态下发。
- `src/relay/relay-settings.mjs` — 持久设置（`%LOCALAPPDATA%\Anyswitch Desktop\settings.json`，原子写）：keep-alive（`mode: "off" | "on"`、`maxRetries`、`backoffMs`、`endpoints`）、`updateChannel`、Claude 四档接管开关（`claudeTierMappingsEnabled`）、bypassPermissions 启动开关（`claudeBypassPermissions`）、运行日志总开关（`loggingEnabled`）、最低显示级别（`logLevel`）与上游密钥缓存开关（`credentialCacheEnabled`）等，由现读闸门即时生效、不按 mtime 缓存。
- `src/agents/instance-socket-owner.mjs` — relay 侧 socket→PID 兜底数据源：解析 netstat 输出维护「连接对端端口 → 客户端进程 PID」缓存，openai 服务器在请求无 `x-agent-instance` 头时用它合成 `<agentId>-<PID>` 实例 id。
- `src/ops/autostart.mjs` / `src/ops/desktop-shortcut.mjs` — 桌面版开机登录任务（**Anyswitch Desktop Panel**）与桌面快捷方式（**Anyswitch Desktop.lnk**）管理。

### 关于页的版本来源边界

- CLI 和桌面应用分别比对。Qoder 国际版与 CN 版的记录和更新目标各自独立。检测优先核对启动入口、包清单、PE 或 ASAR 中的产品资料和系统包注册版本。Grok、Qoder CLI 和原生 Kimi 可以通过有超时限制的 `--version` 上报版本。安装记录不代表已登录或已接入 Relay。
- 客户端的发布来源由 `src/ops/release-service.mjs` 固定。npm 的 `latest` 用于选版，安装时核对确切包名、版本和 Node 要求。安装渠道或全局目录不匹配、运行中、无法核实版本时停止更新。入口可用性与版本在更新后再次核对，不能仅凭退出码判断成功。
- npm 管理的 CLI 沿用用户的安装源和脚本授权，使用单独前缀试装。正式安装前复查现有入口与占用状态。安装失败且原入口受损时，仅在原版本、命令入口归属、目录及执行环境可核实的情况下尝试按原版本重装。Kimi 跳过可能迁移旧入口的安装脚本。Grok 优先自更新，非超时失败时可通过固定官方包安装到其原生目录。Qoder 只执行所选区域版的自更新。
- Codex 桌面端通过 Microsoft Store 升级。Claude 桌面端在用户主动检查时读取 MSIX 元数据，安装前核对签名、发布者和包身份。DSH 桌面端按官方清单流式下载同源安装器，核对长度、SHA-512 和安装位置。

### 客户端集成
- `src/agents/model-takeover.mjs` 将本机选择保存到数据目录下的 `model-takeover.json`。首次同步从 `relay-intention.json` 读取旧版开关，缺省为全部直连。该文件独立于渠道配置。切换在同步锁内只写入或撤回目标 Agent，成功后原子保存选择：开启接管时先发布准入再写客户端配置，切回直连时先记录主进程代际边界再恢复配置并发布偏好，失败按原选择回滚。`model-takeover-direct.json` 保存各 Agent 最近一次切回直连的时刻，作为旧客户端进程的保护边界。
- Relay 启动、渠道变化、设置更新、令牌轮换与手动同步只写入已接管的 Agent。启动器对直连 Agent 沿用客户端环境，写配置前在同一把跨进程锁内复查接管状态和 Relay 可用性。退出时撤回托管模型并保留选择。切回直连时，切换前已存在且仍存活的 Agent 主进程在其生命周期内继续获准访问本机中继，避免正在进行的客户端会话被拒绝；这些主进程全部退出后恢复按直连拒绝，新启动的客户端使用原生配置。进程探测不可用或结果不完整时维持放行，只有确认旧主进程全部退出才恢复拒绝。Claude Desktop 的自设网关由用户管理，Anyswitch 仅在接管时刷新指向本机的网关令牌。
- 内置终端在新建、续接、重开和切换 Agent 时读取当前选择。完整启动命令携带全新的环境变量变更集，直连传空集，避免保留上一会话的本地中继地址、令牌或对原生凭据的删除标记。
- 撤回复用各客户端的托管条目识别逻辑，只恢复被接管的模型选择，保留用户后续修改、Skills、预设与启动器。
- Codex 托管提供商只用本机 Relay 凭据，不要求 OpenAI 官方认证，避免启动时等待官方工作区查询。使用托管提供商时，官方账号及依赖该账号的云端功能不可用。同步不读写 Codex 的 `auth.json`。看板区分接管偏好和磁盘配置：选择器缺失或托管配置校验失败时显示「配置不一致」，选用其他提供商时显示「当前直连」。点击「重新接管」会重新选择托管提供商，写后核对地址、认证和托管模型目录。切回直连时恢复被替换的原生提供商，保留用户后续改选。Relay 临时退出恢复原生提供商后，仅在该选择未变时恢复接管。
- `src/launchers/codex-launcher.mjs` / `opencode-launcher.mjs` / `pi-launcher.mjs` / `zcode-launcher.mjs` / `dsh-launcher.mjs` / `kimi-launcher.mjs` / `qoder-launcher.mjs` / `grok-launcher.mjs` / `workbuddy-launcher.mjs` / `zcode-cli-launcher.mjs` — 各客户端启动器只为接管中的 Agent 连接 Relay，直连或连接失败时按原生环境启动。连接成功后同步托管配置，按各客户端约定提供鉴权与实例标识，并设置 NO_PROXY 后启动客户端。`src/launchers/zcode-cli-launcher.mjs` 使用独立槽位 `%LOCALAPPDATA%\Anyswitch Desktop\zcode-cli`。
- `src/launchers/qoder-cdp-refresh.mjs` — Qoder 模型目录重载：带只绑 127.0.0.1 的 DevTools 端口拉起并通知渲染进程重载目录（尽力而为，不阻塞启动）。
- opencode 启动器经 `writeOpencodeConfig` 同步 `~/.config/opencode/opencode.json`、注入 `ANYSWITCH_AGENT_INSTANCE`（`<cwd基名>-<launcher pid>`），直启无该环境变量时由 relay 走 socket→PID 兜底。
- 消费侧（collector.startRequest 内的 `normalizeInstanceId`）按进程血缘将 `<cwd基名>-<launcher pid>` 归一为规范的 `<agentId>-<客户端pid>`。
- `src/launchers/kimi-merge-config.mjs` / `zcode-merge-config.mjs` / `dsh-merge-config.mjs` / `pi-merge-models.mjs` / `qoder-merge-config.mjs` / `opencode-merge-config.mjs` / `grok-merge-config.mjs` / `workbuddy-merge-models.mjs` / `mcode-merge-config.mjs` — 各家客户端配置合并（直接写入真实用户配置目录；未显式传入沙箱覆盖时与 Web 版生产直管路径一致）。
- `src/launchers/codex-merge-config.mjs` — codex 客户端配置合并：写入 `~/.codex/config.toml` 的 `[model_providers.anyswitch-*]` 表并生成模型目录 `~/.codex/model-catalogs/anyswitch-models.json`（模板取自 `codex-model-catalog-template.json`）。
- `src/launchers/merge-common.mjs` — sidecar 读写契约：记录 anyswitch 托管了哪些条目，解除托管时据此精确剥离、不碰用户自有条目。
- 不经启动器直接启动客户端（例如在终端里跑 `kimi`）时，经过 Relay 的请求由 socket→PID 兜底归组，实例 id 形如 `kimi-<PID>`。
- DSH 进程分 engine/family 两集，`procCounts.dsh`、实例行与存活判定一律只看 engine 集；每会话真值仍走 `src/agents/session-scan.mjs` 的 `~/.dsh/sessions` 适配器。
- Kimi Code 三界面（终端 `kimi`、`kimi web`、原生桌面端 `Kimi Code.exe`）共用 `~/.kimi-code` 家目录；桌面端主进程记入 engine 集并托管分面（`src/launchers/kimi-server-registry.mjs`），插件帮手豁免不算会话。
- Claude 三层边界：`endpointId=claude`，`clientForm=cli|desktop`，`transport=per-launch|resident`，`identitySource=reporter|socket-pid|process-scan`；卡片下发统一的 `instances[]` 与 `surfaces[]`。

### 路由决策层
- `src/channels/pool-providers.mjs` — 可见渠道派生的唯一源头（`deriveVisibleChannels`）：算出端点应当看到哪些渠道与模型（号池吸收其成员、按池展示），运行时 wire 目录与各客户端配置合并模块都从这里取数，避免多处各自实现导致口径漂移。
- `src/channels/pool-routing.mjs` — 号池路由原语（纯函数＋一张进程内存粘性表）：号池把 2–5 个 provider 收在自己的 id 下，请求命中池 id 时按粘性成员分发，成员失败则退避到下一档。无 IO，store 由调用方传入。
- `src/channels/model-routing.mjs` 统一解析映射名称，并把选中的节点展开为可调用的渠道与模型。
- `src/channels/chain-routing.mjs` 管理顺序回退的位置与重试时间。
- `src/channels/pool-load-routing.mjs` 为映射和号池提供分流算法。两层分别记录负载、质量和会话归属。

#### 模型路由映射

在「设置 → 模型路由映射」新建映射，在右侧渠道或号池行选择模型并点击添加。一个名称可绑定 1 到 8 个节点，同一来源可以绑定不同模型。启用后，各客户端都能在 Anyswitch 下选择这个名称。OpenAI 请求使用映射名，Anthropic 目录以 `anthropic/<名称>` 发布。改名后需在客户端重新选择。

- **顺序回退**　拖动左侧节点指定优先级。请求失败时依次尝试后续节点。前面的节点连续失败两次且后续节点成功后，中继记住可用位置，五分钟后从头重试。
- **负载分流**　每次请求按在途数量和最近五分钟的响应质量选择节点。质量取成功且首个令牌在 15 秒内返回的比例，未满五次采样时采用中性权重。能识别会话时优先复用健康节点，连续失败两次的节点排到最后。切换规则保留编辑顺序，运行时分流不修改配置。

号池在映射中只占一个节点。选中它后，再按号池自身的策略选择支持该模型的账号。看板显示实际渠道或号池及模型，悬停「映射」标记可查看映射名和规则，顺序回退还会标明位置。

`store.json` 的 `modelMappings` 按名称保存 `rule`（`fallback` 或 `balance`）、`enabled` 和有序 `chain`。读取旧配置或导入旧包时，虚拟模型保留原名、启停状态和顺序，采用顺序回退。原自动路由按端点转为默认停用的 `auto-<端点>`，重名时追加 `-2` 等序号。原 `auto` 模型入口已撤下，需手动启用目标映射并在客户端选择新名称。旧文件在下次保存时才写入新结构。

### 会话与终端管理层
- `src/agents/session-scan.mjs` / `src/agents/session-scan-worker.mjs` — 各端点本地会话历史只读扫描。
- `src/terminal/terminal-host.mjs` / `src/terminal/terminal-rail-store.mjs` / `src/terminal/terminal-attribution.mjs` — 内置虚拟终端宿主（`127.0.0.1:47923`）、会话分文件存储、左侧栏分组持久化（`version: 1` schema）与终端进程归属。
- `src/agents/session-usage/service.mjs` 按客户端和会话标识读取去重后的本地用量。面板只为当前终端进程可确定归属的会话补充启动后的样本。四格优先展示在途的中继请求，空闲时可展示更新的会话记录。Codex、Claude 的回合耗时单独标注，缺少生成时段时不推算速度。

### 凭据、鉴权与安装/打包运维
- `src/ops/dpapi.mjs` / `dpapi.ps1` — DPAPI 桥：`protect(plaintext, providerId)` / `unprotect(ciphertext, providerId)`，不缓存不记录、自分配缓冲区退出清零；使用单代桌面协议熵 `AnyswitchDesktop|DPAPI|<ProviderId>`。失败仅返固定错误码，绝不回显底层文本。
- `src/launchers/pi-relay-token.mjs` — 常驻 relay 令牌的生成与读取：在数据根下管理 `relay-token`、`relay-token-chain.json` 与 `relay-token-usage.json`（每 7 天轮换、闲置 24 小时退役、最多保留 8 代），供无法自带鉴权头的客户端复用。
- `src/ops/backup-location.mjs` — 配置备份目录迁移与 EXDEV 安全回退管理。
- `src/agents/shim-manager.mjs` / `src/agents/shim-reconcile.mjs` — 管理安装根目录下的分发入口 `anyswitch.cmd` 与真实用户目录 `%USERPROFILE%\.config\anyswitch-bin` 下的客户端 shim、`HKCU` `Path` 状态对账及 `WM_SETTINGCHANGE` 环境广播。
- `tools/stage-desktop.mjs` / `tools/build-desktop.mjs` / `electron-builder.yml` / `installer/desktop/*` — 桌面应用打包、随包 Node.js/xterm/node-pty 准备、版本与构建编号元数据、NSIS 安装恢复脚本。

### MCP 服务器管理

`panel-ui/mcp.js` 复用面板的导航、模态框、右键菜单和请求封装。`/panel/api/mcp/state` 提供脱敏摘要，编辑时通过受面板来源校验保护的 POST 读取单条配置。MCP 由 panel-host 管理，不随 Relay 启停。启动、浏览和刷新页面不会执行 MCP 命令。

`src/agents/mcp/` 中的 `service.mjs` 负责扫描、导入与差异处理，`library.mjs` 管理封存和提交，`adapters.mjs` 将公共连接字段转换为原生字段，`formats.mjs` 对单个条目进行读写与回读校验。客户端特有字段由 `overrides` 按下表中的 ID 提供。

| Agent ID | 用户级配置范围 |
| --- | --- |
| `codex`、`grok` | 各自 config.toml 中的 mcp_servers 表，支持内联表。Codex 使用 http_headers，保留自管名称 node_repl 和 computer-use。 |
| `claude` | .claude.json 顶层 mcpServers，保留 projects。 |
| `opencode` | opencode.json 与 opencode.jsonc 中的 mcp。新建写入 JSON，已导入的 JSONC 条目沿用原文件。 |
| `pi`、`kimi`、`mcode`、`workbuddy` | 各自数据目录的 mcp.json。WorkBuddy 连接器条目不接管。 |
| `zcode` | cli/config.json 中的 mcp.servers。 |
| `qoder` | 已初始化的国际版与 CN 版 settings.json 中的 mcpServers。 |
| `dsh` | 已初始化的 profiles 下各 cordis.patch.yml 中的 dsh-mcp-client 插件。 |

每个关联记录原生键名与最近一次确认的配置指纹。写入先校验归属，再与模型同步共用跨进程锁，按文件原始哈希提交。中途失败时按逆序回退本次已写的内容，遇到外部更新则拒绝覆盖。停用时单独封存原生扩展字段以便恢复。只有显式导入才建立既有配置的归属。跨机导出只迁移服务器定义，凭据随配置包内的 credentials.json 传递。

导入时按 Agent 提取允许迁移的原生选项，随 `overrides` 一起封存。批量导入同名条目时，公共连接一致的新定义可以合并不同 Agent 的选项。与已有定义比较时只计入当前 Agent 的选项。启停、原生标识和未列入迁移范围的字段留在本机。Codex 自管名称即使暂时缺失也禁止写入，已有的关联可解除托管。

全部部署与全部解除在预览和提交时都按 Agent 在内存中生成并回读所有目标文件。单个 profile 校验失败会跳过整个 Agent。确认凭据绑定目标集合、文件路径及文件内容，提交时再次校验。

`probe.mjs` 只执行协议发现或初始化，不调用工具。最多同时检测三个连接，排队和执行共享 30 秒超时，离开 MCP 页会取消当前请求。旧版 SSE 仅允许同源回传地址。Windows stdio 检测由 PowerShell 宿主先加入独立的 Job Object，再启动 Node 工作进程。启动参数通过标准输入传递，宿主关闭时清理整个进程树。无法建立 Job Object 时检测返回启动失败。

## 5. 安全模型（概要）

- **DPAPI 加密**：上游 API Key 用 Windows DPAPI 按提供方熵封存（单代桌面协议熵 `AnyswitchDesktop|DPAPI|<ProviderId>`），密文存于 `%LOCALAPPDATA%\Anyswitch Desktop\credentials\` 下每提供方一个独立文件。
- **`store.json` 不含秘密**：schema 校验递归拒绝任何类似密钥的字段；唯一关联是通过严格路径校验的 `credentialFile`（禁止穿越、盘符、UNC 与设备名）。
- **fail-closed**：无默认 provider、无模糊匹配、解密失败不回退；错误信息泛化，不泄露 URL、凭据、响应体与栈。
- **自更新完整性**：只信任固定 GitHub 仓库 Releases 的 HTTPS API 与资产域名；安装器下载按 GitHub 记录的 SHA-256 与字节大小校验，执行前及回滚再核对本地安装记录的 SHA-512，不依赖内嵌签名密钥。
- **仅环回**：relay / panel / terminal 只监听 `127.0.0.1`（默认端口 `47921` / `47920` / `47923`），panel 写接口只认本地面板（可信 `Origin`/`Referer` + `X-AnySwitch-Panel`）；强制 `NO_PROXY`；relay 与 terminal 宿主使用数据根下的 `relay-token` 鉴权（每 7 天自动轮换一代、闲置 24 小时退役、最多保留 8 代）；per-process 会话 token 由 CSPRNG 生成、不落盘不记录。
- **不将上游凭据落盘到外部客户端配置**：对各受管客户端只写入指向本地 relay（`127.0.0.1:47921`）的路由条目与本地 `relay-token`，真实上游 API Key 仅保留在受 DPAPI 保护的桌面数据根内；且删除/恢复事务先写日志、再操作 store 与密文。
