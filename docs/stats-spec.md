# 使用统计页现行规格

> 本文件是「使用统计」tab（panel-ui/panel.js statsView + usage-stats.mjs + usage-rollup.mjs + usage-journal.mjs）的**单一现行规格**。
> 维护约定：**改统计页行为的提交必须同笔更新本文件对应条目**。本文件只留「现在是什么」，变更过程由提交历史承载。
> 条目格式：红线约束强制挂「锚点（文件/常量/函数/测试名）」；无锚点的条目视为草稿。
> 行号会漂移，定位以常量名/函数名/测试名为准。

## 1. 数据口径（每卡的来源 / 时间窗 / 单位）

中继按请求记录输入总量、输出量和缓存命中量。Chat Completions 的 `prompt_tokens` 与 Responses 的 `input_tokens` 已含缓存读写。Anthropic Messages 的 `input_tokens` 只含未缓存输入，结算时加回 `cache_read_input_tokens` 与 `cache_creation_input_tokens`。缓存命中率仅以读取量为分子，写入只计入分母。

`src/shared/token-usage.mjs` 的 `tokenUsage` 优先读取 `prompt_tokens_details.cached_tokens` 和 `input_tokens_details.cached_tokens`，兼容 `prompt_cache_hit_tokens`、`cache_read_input_tokens`、`cached_tokens` 与 `cached_input_tokens`。同一计数的别名取首个有效正值，忽略占位零，不重复相加。流式请求由 `mergeChatUsage` 逐字段采用同一段的最新值，缺省字段沿用已报值。断流续接时按段累加输入、输出与缓存读写，重试中已丢弃的生成不计入成功请求的用量。

统计页合并中继日志与客户端会话用量。两者都保存在用户数据目录的 `usage/` 下，查询范围为含今天的 90 个本地自然日。中继继续按日写入 `requests-YYYY-MM-DD.jsonl` 和 `sessions-YYYY-MM-DD.jsonl`。面板在独立工作线程中维护 `session-usage.sqlite`，为统计页提供去重后的会话用量。虚拟终端可按当前会话补充本地指标。看板按 Agent 汇总本次运行的直连用量，与中继共用会话行、模型胶囊和全局汇总。直连会话行保留最近 5 分钟有记录的会话，较早的记录和缺少会话标识的记录仍计入全局汇总。四项指标只使用有对应测量的样本，不把轮次耗时当作逐请求耗时。状态检测、在途请求、重试和模型路由只使用中继数据。

看板从当前主进程中最早的启动时间起算，有重叠的进程延续同一窗口，无法获取启动时间时从首次检测到运行起算。计数、输入、输出和缓存为窗口累计，模型、缓存命中率和活动时间取最近记录，缓存数据不完整时累计缓存显示 `-`。Grok Build 按模型汇总条数展示。Codex、DeepSeek Harness、Kimi Code 的轮次事件及 OpenCode、ZCode 的未完成记录可触发「工作中」，不推算 HTTP 在途数。结束、中断、进程退出或活动信号超过 5 分钟未更新时解除。接管和等待重启期间不据本地轮次改变端点状态。MiniMax Code 的行级活动见 R-30。

MiniMax Code 按桌面主进程识别客户端，按对话显示会话行。中继把网络服务和同家族子进程的请求归到桌面主进程。对话引擎、辅助进程和租约看护不单独计数，网络服务换代不重置累计。会话归属与收行规则见 R-30。

看板直连计时按会话或当前运行窗口计算，缺测显示 `-`。首字响应取最近一次有效测量，Codex 可取轮次结束时的 `time_to_first_token_ms`。生成速度沿用 `windowTps` 的有效采样窗，按同次响应的输出量和生成时长计算，排除首字等待。整轮包含工具执行，不能用整轮耗时折算速度。工作时长取有计时的时段并集，在运行窗口起点截断，计入可确认的在途时段。看板计时独立于统计页的中继质量指标。

- Codex 使用轮次起止和完成计时。Claude Code、Qoder 按请求引用配对起止时间，也可读取轮次耗时。
- Kimi Code 读取首字等待和流式时长。DeepSeek Harness 解析步骤起点和流式块时间，包括压缩块的时间增量。
- Pi、WorkBuddy 只采纳响应中明确提供的计时。Grok Build 按轮次读取开始、首次输出和结束事件，多模型共用的一轮只记一次时间。
- OpenCode、ZCode 按请求起止和可用的首字时间计算。MiniMax Code 按会话和轮次关联 `local_runtime_turn_ingress` 的起止时间，兼容只提供用量表的版本。

桌面应用启动后首次扫描，随后监听会话目录、数据库及 WAL 变更，从首个通知起合并 900 毫秒内的变动，只增量读取相关文件。每轮完整扫描结束约 30 秒后再次巡检，补齐漏报或暂不支持监听的来源。刷新按钮读取已同步的数据。总览和请求日志共用页头筛选，两条接口都接受 `source=all|direct|relay`，缺省或非法值回落到 `all`。直连渠道键为 `@direct`，显示「直连」。后台同步尚未完成或出现错误时，页头显示提示。单个客户端暂时不可读时保留已有数据，后续自动重试。

| 客户端 | 本地来源与计数单位 |
|---|---|
| Codex | 普通和归档会话的 rollout JSONL 与 Zstandard 压缩文件。按响应取用量，配对 `token_usage_record` 和 `token_count`，旧格式使用单次值或累计差值。根据轮次和线程设置识别模型。 |
| Claude Code、Qoder | 项目与子代理的助手消息。同一响应的分段记录合并，输入包含缓存读取和写入。 |
| Kimi Code | 各代理的 wire.jsonl，按已完成步骤或旧版助手消息计数。 |
| DeepSeek Harness | 每个会话使用版本最高的普通或多帧压缩日志，读取模型回复和压缩摘要。 |
| Pi | 会话中的助手、带用量的工具结果和摘要等记录。 |
| WorkBuddy | 消息或函数调用中的原始用量，按事件去重。 |
| Grok Build | 普通和归档会话内每轮完成事件，按模型记一条汇总。模型缺失时使用整轮总量。 |
| OpenCode | 只读查询 opencode.db，合并两代消息表中的已结束回复和压缩记录。 |
| ZCode | 只读查询 model_usage，跳过运行中和已取消的请求。 |
| MiniMax Code | 只读查询 runtime-state.sqlite 的 local_runtime_token_usage，按需关联 local_runtime_turn_ingress，不读取会话标题。 |

`src/agents/session-usage/` 下的 `sources.mjs` 定位数据源，用完整行、完整压缩帧或数据库更新时间和行号续读。`events.mjs` 把缓存命中纳入输入总量，按客户端字段定义处理推理输出。索引保留时间、端点、模型、用量、标识摘要与解析进度，文件路径、会话标识使用散列，不写对话正文、命令、工具结果或凭据。已入账记录随 90 天窗口到期清理，删除客户端会话不会同时清除用量。

`index.mjs` 在同一事务内写入会话用量与读取进度。按响应或事件标识防止重复导入，跳过识别出的托管记录（MiniMax Code 例外见 R-30）。剩余记录与前后 90 秒内的中继记录按端点、会话、模型和 Token 数匹配，中继优先，每笔匹配只使用一次。Grok Build 的每轮汇总按时间和模型排除对应中继活动。中继日志变动会触发相邻日期复核。缺失唯一标识、映射模型、日志延迟和并行请求可能影响归属，直连请求数仅表示可识别的用量记录数。

聚合：usage-stats.mjs `createUsageStats().getState({ days, source })` **只合并窗口内的日汇总**，不逐行扫日志。日汇总由 usage-rollup.mjs 维护：每个日文件折叠一次（按本地小时分桶的渠道/端点/型号 token 与请求数、TTFT 样本、TPS 分子分母、端点活动点与忙区间、当日总量），文件签名（大小/mtime）不变直接复用、变了只读新增尾巴（journal `listDayFiles` / `readDayTail`，半行不消费）；只有最近 9 天保留小时级明细，更早的只留当日总量（热力图口径）。窗口边界全部落在本地整点，所以按小时合并不丢精度。
接口：`GET /panel/api/stats/state?days=1|7`（panel.mjs，days 经 clampStatDays 单点钳制；usage 块恒同时返回 24h+7d 双窗口，见 R-04）；请求日志子 tab：`GET /panel/api/stats/logs`（行级透传，口径见 R-23）。

| 卡 | 口径 |
|---|---|
| 请求日志（子 tab） | 中继与直连行按时间合并返回。直连行显示「已记录」，缺失的耗时显示「—」，状态筛选只匹配中继请求，读侧装饰 providerLabel（channelLabel 解析）与 modelDisplay（剥 wire 前缀）。时间窗 today/1d/7d/14d/30d/all/custom；1d 滚动 24 小时，7/14/30 天含当天，all=90 天 retention 窗；custom 为分钟级闭区间，结束端包含所选分钟，最长 30 天并可跟随当前时刻。本地日期/快捷天数范围按自然日边界。失败行可带 errMsg（上游错误原文，截 200，R-22）。中继取消请求不出现（R-13）。 |
| 今日概览 | **本地自然日**，与 days seg 无关。请求数 / 总 tokens(prompt+completion) / 缓存命中率（缺少缓存数据的直连行不进入分母）/ 平均 TTFT 和成功率（仅中继，不含用户取消）。 |
| 90 天热力图 | 固定 90 天日轴（日历运算防 DST），tokens=prompt+completion，**只算 request 行**，零填充。 |
| Token 趋势 | days=1 → 24×1h 本地整点桶；days=7 → 21×8h 桶（对齐本地 0/8/16 点）；末桶进行中。三口径：渠道=providerId / 端点=agentId / 模型=`providerId/model` 复合键。值=各桶 prompt+completion。 |
| 模型用量卡 | **独立时间 seg（近 24h/近 7 日）**，不随全局 days seg；后端单次响应同时下发 `usage["1"]`/`usage["7"]` 双窗口，切换只本地重渲。窗口内单节点总量；**model 口径=裸模型名跨渠道合并**（与趋势的复合键不同，usage-stats.mjs buildUsage 注释）。**版式：卡体左右两栏**——左=环形图+图例排行榜，右=竖直柱状图（同源同排序同色，复用 `statsUsageColorOf(key, allNodes)`，「其他」灰同出场；柱从地面线生长，与环同一 `USAGE_REVEAL_MS`/easeOutCubic/同一 rAF，触发时机同一 `revealNow` 判定）。 |
| TTFT | 仅 `ok===true && ttftMs>0` 的行；按桶 avg/p95（nearest-rank）+ 按模型 Top5（**按 avg 升序，越快越前**，并列按 key 字母序，见 R-27）。**非流式请求的 ttftMs 是全时长代理**（采集侧约定）。**样本 <10 的模型整行不显示**（与 TPS 同一机制，见 R-21）。 |
| TPS | 每模型 `Σcompletion / Σ生成段`（总量加权，非单请求平均）。生成段 = Codex 流式行优先取上游输出分片跨度（`outputSpanMs`，仅在上游确实测到时写入），其余行取 `durationMs-ttftMs`。**整轮耗时永不作为生成速度分母**：生成段不成立（<0.2s、越界、无真实首块测量）的行不进 TPS，既不换用整轮耗时兜底，也不标约等于。排除 completion<=0。**卡内榜单 Top10**（avgTps 降序，并列按 key 字母序，见 R-27）。**非流式流量因 ttft 代理恒被排除**（见 R-14）。**样本 <10 的模型整行不显示**（小样本均值被单请求噪声主导，见 R-17）。 |
| 端点工时表 | 按 agentId 只从 request 行统计 `sessions`（30min 空档切段）与 `workMs`（仅中继的忙碌区间并集，无中继采样显示「—」），不合并 `session-end` 行。 |

布局：页头为「使用统计」标题 + 双子 tab（总览 | 请求日志，localStorage `panel-stats-subtab` 存档，默认总览）；总览包含全部统计卡片。TTFT 与 TPS 两卡在 `.skills-grid.stats-quad` 网格并排一行（左列=TTFT，右列=TPS，窄屏折行）。**双卡等高**（以 TTFT 卡为准，网格 stretch + 卡片纵向撑满，见 R-28）；卡内榜单不足固定行数（TTFT 5 / TPS 10）时尾部补虚线占位行；**就绪空态（数据已落地且该卡为空，见 R-29）为例外**，不等高、不补占位。**不可见不取数不渲染**（R-25）。

子 tab：统计页分「总览 | 请求日志」（页头标题右侧，localStorage `panel-stats-subtab` 记忆，默认总览）。总览=本节上述全部卡片，原样保留。请求日志合并接收中继行和直连用量记录：`GET /panel/api/stats/logs` → usage-journal `readRequestsLog`，范围 today/1d/7d/14d/30d/all/custom（1d 滚动 24 小时；自然日范围分别回推 0/6/13/29/89 天，日历运算防 DST；custom 传起止分钟或实时结束标记），筛选=来源/渠道/模型/状态，排序=时间/用时双向（表头点击），服务端分页 20/50/100，子 tab 激活且页面可见时 5s 轮询。时间按钮打开日期范围弹层，含六种预设、分钟级起止时间、日历选择、范围校验与结束时间实时跟随。渠道名读取时解析（R-16 同一解析器），模型显示名剥 wire 前缀（`stripWirePrefix`，与聚合层同一实现）。失败行整行淡红底，点击就地展开详情（错误信息/接口格式/流式/实例/请求模型/渠道 ID/精确时间）。

## 2. 红线约束

R-03、R-10 与 R-15 为保留编号，不得复用。其余编号保持稳定。

### R-01 横条填充上限 85%
最长条不顶到轨道右端，留出呼吸余量。
- 锚点：panel.js `STATS_BAR_FILL_MAX = 85`
- 钉住：panel.test.mjs「最长条不顶到轨道满宽」（约 :1422，断言常量 <100 且 =85）

### R-02 趋势图 Top5+其他
趋势与用量环均为 Top-5，其余并入 `__other__`（label「其他渠道/端点/模型」）。
- 锚点：usage-stats.mjs `TOP_N = 5`（约 :51）
- 钉住：usage-stats.test.mjs `__other__` 合并用例

### R-04 今日概览=自然日、热力图=90 天，均不随 days seg
days seg 只作用于趋势/TTFT/TPS/工时表。**模型用量环有独立的 24h/7 日 seg**（`statsPrefs.usageDays`），不随全局 days seg；后端 `getState` 每次响应同时下发 `usage["1"]`/`usage["7"]` 双窗口（两个窗口都由同一份日汇总合并，不额外读日志），前端切换只本地重渲。
- 锚点：usage-stats.mjs overview（today 过滤）/ heatmap（dayAxis 90）/ `usageFor`（双窗口 usage）
- 钉住：usage-stats.test.mjs「ships both windows independently」+ segmented reads 范围用例

### R-05 days 只支持 1|7，clamp 单点实现
30 等越界值一律回落 7；clamp 实现只在 usage-stats.mjs `clampStatDays`，panel.mjs 复用，禁止出现第二处实现。
- 锚点：usage-stats.mjs `clampStatDays`（约 :69）；panel.mjs 路由复用

### R-06 auto 不作统计成员
journal 行归到**实际应答节点+绑定模型**；虚拟 auto 与中间失败跳不进任何统计。
- 锚点：agent-metrics.mjs 链归因（resolvedAttributeFor / attributeResolver，recordEnd 落行处）
- 钉住：chain/auto 归因相关测试（agent-metrics.test / openai-server-chain.test）

### R-07 池=单一统计整体（尝试级口径）
池请求的成功与失败尝试都记池 id 名下；面板聚合把池行+成员直连行按 (池,模型) 合并。
- 锚点：agent-metrics.mjs stability 归属 meta.providerId 优先；panel.mjs annotateStabilityModels 合并

### R-08 热力图线性相对 4 档
档位=当日值相对 90 天最大值的线性比例（`ceil(t/maxT·4)`，1-4 档）。不用对数分位：同一数量级的值会被全压进顶档，四档退化成一档。
- 锚点：panel.js 热力图 level 计算
- ⚠️ 无独立测试钉档位函数，改动时人工核对

### R-09 映射请求的展示与回退状态

看板沿用实际来源与模型胶囊，映射请求附带「映射」标记。顺序回退显示节点位置，负载分流只显示名称和规则。同一个来源绑定多个模型时，按来源和模型一起定位。
内部顺序回退快照仍保留可用、退避和无数据三态。连续失败两次才退避，慢响应单独计入质量。监测页 TTFT 灯和模型稳定性灯仍使用红黄绿三档。

### R-11 主题双份维护契约 + 逐字校验
style-lab/*.css 是源文件，改动必须同步嵌入 panel.css 对应横幅块；漂移方向以现行生效侧为准回写。
- 锚点：panel-ui/style-lab/CONTRACT.md
- 钉住：style-lab-sync.test.mjs（归一化行尾逐字比对，漂移即红）

### R-12 卡头口径标注只留一处
只留 TPS 卡「仅统计流式请求」；今日概览与趋势卡头不设标注（今日口径是默认读法）。成功率行标签为「成功率（不含取消）」。
- 钉住：panel.test.mjs「统计卡口径标注唯一性」用例（断言该标注存在，且概览与趋势卡头标注、`statsOverviewDate` 日期徽标均不存在）

### R-13 取消（abort）不统计
两条落盘路径均跳过 abort；errKind 枚举里的 "abort" 是死枚举。成功率/失败率均不含取消（UI 已按 R-12 标注）。
- 锚点：agent-metrics.mjs recordEnd / recordEndCtx 的 `!aborted` 守卫；usage-journal.mjs 头注释 errKind 枚举

### R-14 TPS 仅统计流式请求
非流式成功以全时长代理 ttftMs → 生成段≈0 → 被 `TPS_MIN_GEN_MS` 过滤。UI 已按 R-12 标注。
- 锚点：output-speed.mjs `TPS_MIN_GEN_MS` / `generationWindowMs`（折叠时逐行过滤）+ usage-stats.mjs TPS 合并出口；agent-metrics.mjs 非流式 ttft 代理

### R-16 渠道名读取时解析（键=不可变 id，label=displayName）
journal/统计按渠道或号池 id 分键（wire 身份，永不随改名变）；统计接口在**读取时**经注入的 channelLabel 解析器把 id 翻成 displayName（改名 30s 轮询内生效、删渠道回退裸 id、空 key 恒为「未知渠道」）。键一律保持裸 id（图例显隐按 key 持久化），只有 label 被解析。池 id 可复用成员渠道 id（wire 语义 pools-before-providers 同款），同名时**池的显示名赢**；映射快照属于整个 panel 路由器，15s TTL 内复用，到期随下一次统计读取刷新，store 不可读或 `storeOk:false` 时沿用旧表，首次失败不阻止后续恢复。趋势渠道口径下空 key 的图例显示为「未知渠道」，不出空白 chip。
- 锚点：usage-stats.mjs `labelChannel`（channelLabel 注入）+ panel.mjs `refreshStatsChannelLabels`（getBoardState 供名，poolNames 覆盖 providerNames）
- 钉住：usage-stats.test.mjs「channel display-name resolution」组；panel-stats.test.mjs「stats channel label wiring」组
- 关联约束：`/v1/messages` 的 startRequest meta 必须携带 `wireIdToTargetId(body?.model)` 解出的真实渠道 id，否则 claude per-launch 行的 providerId 为空串、统计侧出「未知渠道」柱。

### R-17 TPS 出榜样本下限 10
每模型有效生成样本（genSec ≥ 0.2s 的成功流式请求）不足 10 个时整行从 TPS 卡剔除——小样本的总量加权均值被单请求噪声主导，读数没有参考意义。数据层面剔除（usage-stats.mjs 聚合出口），不是前端隐藏；样本数徽标「· N 样本」仍在值文案里，达标的行照常标注。
- 锚点：usage-stats.mjs `TPS_MIN_SAMPLES = 10` + 聚合出口 `.filter((e) => e.samples >= TPS_MIN_SAMPLES)`
- 钉住：usage-stats.test.mjs「drops TPS rows with < 10 samples」（9 样本剔除 / 10 样本出榜边界）

### R-18 统计页手动刷新：变暗反馈 + 重播生长动画
页头刷新键点击后走 `.btn:disabled` 45% 变暗（与 Skills 刷新键同源，暗着即「还没好」，连点被挡），数据落地那次渲染**重播所有栏目的生长动画**——趋势图重置 `statsTrendPrev` 走 reveal 清屏左至右生长、模型用量重置 `statsUsageRevealed` 重播环+柱状图一笔画生长（与进 tab 首渲同款）；按钮亮串在动画播完之后（STATS_MORPH_MS=1500 覆盖环 1400ms）。30s 轮询保持静默 morph 不受影响；TTFT 小图/横条/表格无生长动画，随当次重渲自然刷新。
- 锚点：panel.js `runStatsRefreshWithFeedback` + `refreshStatsState(opts.replay)`（重置标记在 renderStatsAll 之前）
- 钉住：panel.test.mjs「今日概览卡头有手动刷新键：disabled 变暗反馈…」+「手动刷新重播生长动画」

### R-19 codex 实例口径=引擎进程 codex.exe（外壳与沙箱宿主只计入进程数）
codex 卡的实例行只对应 codex.exe 引擎进程（桌面 GUI 每会话拉起的 app-server 子进程），一个桌面会话一行，实例 id 形如 `codex-<引擎pid>`。ChatGPT.exe 外壳与 codex-code-mode-host.exe / codex-command-runner.exe 沙箱宿主仍计入卡面进程数（`procCounts.codex` / `codexPids` 全家桶口径不变），但不产生实例行：`normalizeInstanceId` 与实例 housekeeping（占位行、PID 存活对账）都只对 `codexEnginePids` 集合 reconcile；GUI pid 标签经血缘表折叠到引擎 pid，同会话收敛到同一行。
- 锚点：agent-metrics.mjs `codexEnginePids`（parseTasklistCsv 约 :447 填入；normalizeInstanceId 约 :210、实例 housekeeping 约 :1862 消费）
- 钉住：agent-metrics.test.mjs「lists one instance for a desktop session (ChatGPT.exe GUI + codex.exe engine)」+「spawns no instance row for a short-lived codex-command-runner.exe」+「evicts the codex instance row when its engine process exits」+「folds codex ids against the engine pid set, not the whole bucket」

### R-20 状态检测/渠道可用性/Flow Rail 覆盖一次性 relay 流量
看板「状态检测」卡、渠道管理页行尾可用性灯/TTFT 均值、顺序回退快照的唯一数据源是常驻 relay 进程内的 stability 追踪器与链状态；一次性 relay（claude/kimi 的 per-launch relay，随机端口、面板够不到）的流量必须经 session-report 通道捎带，由常驻 relay 代记代并：reporter 随快照捎带 `stabilityBatch`（终态 + 尝试级失败各一条，归因与 TTFT 规则同 R-06/R-07 与 journal 行，monotonic `seq`，POST 成功才清缓冲、失败重发）与 `chainRuntime`（链位置 + 节点成败全量覆盖）；常驻 `reportSession` 按会话游标去重后喂本进程 stability 追踪器，`/api/internal/route-chain-runtime` 把各存活会话的链 dump 并入 `buildChainRuntime`（同映射取最新 since）。禁止在一次性 relay 内自建 stability 追踪器（瞬态进程落盘即竞态）。
- 锚点：agent-metrics.mjs `createSessionReporter`（stabilityPending / recordRetryCtx / setChainState）+ `reportSession`（sessionStabilitySeq 去重 / reportedChainStates / getReportedChainRuntime）；server.mjs `tracker?.setChainState?.(handler.chainState)`；openai-server.mjs route-chain-runtime 合并处
- 钉住：agent-metrics.test.mjs「per-launch stability batch + chain runtime relay」组；anthropic-server-chain.test.mjs「稳定性批量随快照捎带」「链运行时随快照捎带」；openai-server-chain.test.mjs「一次性 relay 捎带的链状态并入 runtime」

### R-21 TTFT 出榜样本下限 10（与 TPS 同机制）
每模型有效 TTFT 样本（`ok===true && ttftMs>0` 的请求）不足 10 个时整行从「首字响应 TTFT」卡的按模型 Top5 剔除——与 R-17 同一理由：小样本均值被单请求噪声主导，读数没有参考意义。数据层面剔除（usage-stats.mjs 聚合出口），不是前端隐藏；样本数徽标「· N 次」仍在值文案里，达标的行照常标注。今日概览的平均 TTFT 与按桶 avg/p95 趋势不受此下限影响（那是全窗口口径，非按模型行）。
- 锚点：usage-stats.mjs `TTFT_MIN_SAMPLES = 10` + 聚合出口 `.filter((e) => e.samples >= TTFT_MIN_SAMPLES)`
- 钉住：usage-stats.test.mjs「drops TTFT rows with < 10 samples」（9 样本剔除 / 10 样本出榜边界）

### R-22 errMsg 仅失败行、写侧单点消毒截 200
失败行可带上游错误原文 `errMsg`：非字符串/消毒后空串则整键不落（成功行与历史行形状完全一致），消毒=连续空白折叠为单空格 + trim + 截 200 字符。消毒只在 journal 写侧单点实现，两处写点（常驻 collector / per-launch reporter）传原值。取消（abort）请求维持不落行（R-13 延伸至日志页：日志里同样不存在取消请求）。
- 锚点：usage-journal.mjs `ERR_MSG_MAX` / `sanitizeErrMsg` / `appendRequest`；agent-metrics.mjs 两处 journal 写点
- 钉住：usage-journal.test.mjs errMsg 消毒组

### R-23 请求日志行级透传，facets 受数据来源和时间范围影响
`readRequestsLog` 不做聚合与字段改写，行原样返回；渠道显示名与模型显示名由 panel 路由在读取时附加为新键（providerLabel/modelDisplay），journal 缓存对象禁原地改。facets（来源/渠道/模型 distinct 值）在已选数据来源和时间范围内收集——筛选项不会把自己从下拉里筛没。`agentId="__none__"` 是「未知来源」（agentId null/缺键行）的查询哨兵。
- 锚点：usage-journal.mjs `readRequestsLog` / `AGENT_ID_NONE`；panel.mjs `/panel/api/stats/logs` 行映射
- 钉住：usage-journal.test.mjs readRequestsLog 组；panel-logs.test.mjs

### R-24 logs API 参数钳制：非法值一律回落默认
source∈{all,direct,relay}、range∈{today,1d,7d,14d,30d,all,custom}、status∈{all,ok,http_429,http_5xx,http_4xx,network,timeout}、sort∈{ts,durationMs}、dir∈{asc,desc} 非法一律回落默认；pageSize 只认 {20,50,100}（非法→20）；page<1→1。枚举钳制单点在 panel.mjs 路由常量，journal 侧另有数值兜底。
- 锚点：panel.mjs `LOG_RANGES` / `LOG_RANGE_BACK_DAYS` / `LOG_STATUSES` / `LOG_PAGE_SIZES`
- 钉住：panel-logs.test.mjs 参数钳制组

### R-25 统计页「不可见不取数不渲染」
统计页内容只在可见时取数与渲染。离开统计页（视图 hidden）：30s 轮询与日志 5s 轮询都停止（leaveStatsView 统一收），在飞请求迟落地的响应被 renderStatsAll / loadLogs 的可见性硬闸丢弃（图表 reveal/morph 的 rAF 也不会再起）。日志子页前台时：总览停取停渲（30s 轮询的子页闸 + renderStatsAll 硬闸），切回总览由 activateStatsSubTab 即刻补取补渲——子 tab 切回按进 tab 范式处理：重置 reveal 标记（statsTrendPrev/statsUsageRevealed），缓存热渲染即重播趋势图清屏生长与环形图一笔画，再 refreshStatsState。日志 5s 轮询空转按签名（total+页状态+首尾行键+facets）跳过整次 DOM 重建。
- 锚点：panel.js `activateStatsSubTab` / `enterStatsView`（statsTimer 子页闸）/ `renderStatsAll`（硬闸）/ `loadLogs`（落地闸 + `logsLastSig` 签名）
- ⚠️ 无自动化测试钉住（UI 行为），改动时人工核对

### R-26 请求日志子页=整页固定布局
请求日志使用视口余量固定布局。高度从 `100dvh` 扣除站点头 48px、主区顶距 24px 和屏底余量 16px。桌面窗口再扣除 32px 标题栏。筛选行和分页条固定在卡片两端，表体在卡内滚动，表头保持可见。容器各层需允许收缩（`min-height: 0`）。

浏览器视口低于 540px、桌面窗口视口低于 572px 时，日志按内容展开，由页面滚动。总览保持文档流布局。
- 锚点：panel.css `.stats-view.logs-fixed` 规则组；panel.js `activateStatsSubTab` 的 class 切换
- ⚠️ 无自动化测试钉住（布局），改动时人工核对

### R-27 TTFT/TPS 卡内榜单：排序口径 + 截断 + 排名序号
TTFT 卡内榜按模型 `avg` **升序**（越快越前），并列按 key 字母序；TPS 卡内榜按 `avgTps` **降序**（后端已排好的顺序，前端只做同规则兜底重排），并列按 key 字母序。排序纯前端完成——后端 `byModel`（按样本数排）/`tps`（按 avgTps 降序）均全量下发，前端经 `statsTtftRankedAll` / `statsTpsRankedAll` 重排。TTFT 截断 Top5（小标题「按模型 Top5（均值）」），TPS 截断 Top10（小标题「按模型 Top10」）。榜行首列带排名序号 1..N，复用看板状态检测卡 `.ms-rank/.top`（10px mono 灰字，**仅第 1 名** accent 色，与看板状态检测卡 `idx === 0` 同规则，不新造渐变）；TTFT/TPS 卡内榜与全量弹窗同构。榜区悬停提示统一为「双击查看全部模型」。
- 锚点：panel.js `statsTtftRankedAll` / `statsTpsRankedAll` / `STATS_TTFT_TOP_N = 5` / `STATS_TPS_TOP_N = 10` / `statsRenderBars(el, rows, {placeholders})` / `statsRankEl`（复用 `.ms-rank/.top`）；panel.css `.stats-bars` 四列
- 钉住：panel.test.mjs「TTFT 榜按 avg 升序 + Top5」「TPS 卡内榜 Top10」「排名序号复用 .ms-rank/.top」

### R-28 TTFT/TPS 双卡等高 + 全量排名弹窗
双卡等高以 TTFT 卡为准：`.skills-grid.stats-quad` 切 stretch + 卡片纵向撑满 + 卡体纵列吃满，榜容器 `flex:1` 顶满；榜单不足固定行数时尾部补虚线占位行（`.stats-bar-placeholder`，TTFT 补足 5 行、TPS 补足 10 行）。**空态为例外**（仅数据已落地且为空；加载/失败态见 R-29）：任一卡无数据时走现有 `empty-hint`，不等高、不补占位。榜区双击出一卡一窗的全量弹窗（`#statsRankModal`，720px 档复用差异弹窗规格，内容区 `max-height:52vh` 内部滚动）：窗内分两列纵向连续（偶均分、奇左多一），序号 1..N 延续与卡片同构，行用紧凑文本（序号+模型名+数值，复用卡内 `valText` 格式，无横条）；两列共用一根纵向滚动条、窗高固定；关闭走 ✕/按钮/遮罩/Esc；空态（全量为零）不开窗。窗标题即发起卡片名（TTFT 窗「首字响应 TTFT」、TPS 窗「TPS 生成速度」），不挂「· 全部模型」类后缀——窗本身即全量，后缀是重复信息；markup 里静态留空，标题由 `openStatsRankModal` 在开窗前按 kind 现写（弹窗只能经该函数显示，故空标题不会被看到）。
- 锚点：panel.js `openStatsRankModal(kind)` / `hideStatsRankModal` + `initStatsTab` 双击接线；panel.html `#statsRankModal`；panel.css `.skills-grid.stats-quad` 等高块 + `.stats-rank-modal-overlay` + `.stats-rank-cols`
- 钉住：panel.test.mjs「双卡等高：stretch + 占位行」「全量弹窗一卡一窗 + 两列均分 + 空态不开窗」

### R-29 总览三态：加载 / 空 / 失败（加载态不得落「暂无数据」）
「暂无数据 / 暂无用量数据」只属于 `ready` 态：请求成功落地且该卡确实为空。数据未落地时按 `statsPhase` 分档——首载 200ms 内不画（热链路 20ms 级落地，不闪一帧文案），超过 200ms 仍未落地画「正在加载…」；手动「刷新」重试当拍画加载态；首次加载失败且无旧数据画「加载失败」（重试入口＝页头「刷新」，不逐卡加按钮）；30s 静默轮询不改屏上状态（失败态不闪回加载态），已有旧数据的失败维持旧数据 + toast。今日概览五个数值位不参与空态文案，维持「—」占位。六个空态位（热力/趋势/用量/TTFT/TPS/端点）共用 `statsHintText`，`idle`/`pending` 返回 null（不写 DOM）。
- 锚点：panel.js `statsPhase`（idle/pending/loading/ready/error）/ `statsHintText` / `writeStatsHint` / `armStatsLoadingHint` / `showStatsLoadingNow` / `clearStatsLoadingTimer` / `STATS_LOADING_HINT_DELAY_MS = 200` / `STATS_LOADING_COPY` / `STATS_LOAD_FAILED_COPY` / `refreshStatsState` / `leaveStatsView`
- 钉住：panel.test.mjs「五态真值表：只有 ready 才落暂无数据」「六个空态位全部经 statsHintText 收口」「refreshStatsState：仅无缓存时挂加载态…」「展示闸：200ms 内落地不画…」

### R-30 MiniMax Code 会话行与中继记账
普通行按本卡显示顺序标为「会话 #N」，不展示标题或标识。直连和接管共用 `mcode-sess-<会话摘要>`，同一对话只出一行。没有请求的进程或轮次不占位。尚未建立对话归属时，近期有流量的主进程行可临时承载数据；会话全部收起后显示「全局汇总」。

托管用量只提供归属。按端点、输入和输出量、请求开始时间前后 90 秒与成功的中继请求一对一配对。中继开始时间取日志结束时间减去请求耗时，缺少耗时时使用结束时间。跨日候选共同配对，按中继请求开始日归属。命中后，行内请求数、Token、首字响应、生成速度和工作时长取中继实测值；缺测留空。归属样本不进入直连统计、终端用量和请求日志。旧版读取进度按来源版本补扫一次。

端点累计只加真实直连请求和 Token。混合流量的工作时长只加中继未覆盖的直连时段。中继空闲且直连记录更晚时，有效直连模型才替换中继模型与渠道；直连缺少首字响应或生成速度时，保留对应的中继测量和折线。

会话连续 5 分钟没有新活动后收行，不扣减运行期累计。再次活动时恢复本次运行内的同一对话数据。近期接收且未结束的轮次、该轮新用量可使已有行显示「工作中」，不推断在途数或重试归属。中继的生成、重试和路由状态由端点保留。
- 锚点：agent-metrics.mjs `mcodeFamilyAncestorPid`、`isMcodeConversationEngine`；session-usage/index.mjs `matchAnchors`、`MCODE_ANCHOR_VERSION`；service.mjs `boardMetrics`、`workDuration`；board.js `generating`；panel.js `boardTelemetry`、`renderInstanceRows`
- 钉住：mcode-owner、mcode-index-upgrade、mcode-sessions、mcode-board-ui 本地回归用例

## 3. 阈值/参数镜像清单（改一处必须查另一处）

| 值 | 位置 | 镜像/钉住处 |
|---|---|---|
| 横条上限 85 | panel.js `STATS_BAR_FILL_MAX` | panel.test.mjs 断言（R-01） |
| 趋势 Top N=5 | usage-stats.mjs `TOP_N` | usage-stats.test.mjs（R-02） |
| TTFT 卡内 Top5（按 avg 升序，越快越前） | panel.js `STATS_TTFT_TOP_N` + `statsTtftRankedAll` | panel.test.mjs（R-27） |
| TPS 卡内 Top10（avgTps 降序） | panel.js `STATS_TPS_TOP_N` + `statsTpsRankedAll` | panel.test.mjs（R-27） |
| 排名序号复用 .ms-rank/.top（仅第 1 名 accent 色） | panel.js `statsRankEl`（复用看板状态检测卡类） | panel.test.mjs（R-27） |
| 双卡等高 + 占位行（空态例外） | panel.css `.skills-grid.stats-quad` 等高块 + `.stats-bar-placeholder` | panel.test.mjs（R-28） |
| 首载加载文案展示闸 200ms | panel.js `STATS_LOADING_HINT_DELAY_MS` | panel.test.mjs（R-29） |
| 全量弹窗 720px / 内容区 52vh 内部滚动 | panel.js `openStatsRankModal` + panel.css `.stats-rank-modal-overlay` | panel.test.mjs（R-28） |
| TPS 生成段下限 0.2s | output-speed.mjs `TPS_MIN_GEN_MS` | usage-stats.test.mjs |
| 日汇总明细保留 9 天（更早只留当日总量） | usage-rollup.mjs `DETAIL_DAYS` | — |
| 增量读的游标只落在行首（半行不消费、文件变短即重来） | usage-journal.mjs `readDayTail` / `listDayFiles` | usage-journal.test.mjs「readDayTail …」四条 |
| TPS 出榜样本下限 10（不足整行不显示） | usage-stats.mjs `TPS_MIN_SAMPLES` | usage-stats.test.mjs「drops TPS rows with < 10 samples」 |
| TTFT 出榜样本下限 10（不足整行不显示，与 TPS 同机制） | usage-stats.mjs `TTFT_MIN_SAMPLES` | usage-stats.test.mjs「drops TTFT rows with < 10 samples」 |
| 趋势动画时长/缓动 1500ms 'ease'（reveal 弧长生长与 morph 像素插值共用） | panel.js `STATS_MORPH_MS` / `STATS_MORPH_EASE` | — |
| 环形图一笔画 1400ms easeOutCubic（柱状图生长同节奏同 rAF） | panel.js `USAGE_REVEAL_MS` | panel.test.mjs「模型用量卡两栏…同一 rAF 生长揭示」 |
| 趋势动画路径分配：进 tab 首张（有缓存即热渲染、不等接口返回；数据未变时继续原动画，首帧前数据变更时用新数据起播，首帧后变更时由 morph 接续已画进度）/空态恢复/**切口径 seg**/**手动刷新**/**日志子 tab 切回总览**（同进 tab 范式，R-25） → 清屏重绘左至右生长（reveal）；days seg（跨桶数索引映射）/图例显隐/30s 轮询 → morph | panel.js `enterStatsView` 缓存热渲染 + `activateStatsSubTab`（子 tab 切回重置 reveal 标记）+ renderStatsTrend 动画决策 + `statsSegScope` wiring + `refreshStatsState(opts.replay)`（R-18） | panel.test.mjs 趋势图进 tab / 切口径 / 手动刷新；stats-trend-reveal.test.mjs 数据更新时的生长进度 |
| journal 保留 90 天 | usage-journal.mjs retentionDays | usage-journal 测试 |
| 监测页实例陈旧 2min | panel.js `INSTANCE_STALE_MS` | 属监测页，统计页不用 |

## 4. 已知限制与已接受坑

1. **成功率系统性偏乐观**：abort 不落行（R-13）+ 进程崩溃丢 in-flight 请求行（recordEnd 才落行）+ 强杀无 reportEnd 的 claude 会话不落 session 行。已接受，不补。
2. **panel 重启丢 startTs**：`sessionFirstSeen` 纯内存，重启后 ended 到达的会话落 `durationMs=0` 零时长行；reporter 重启/PID 复用时长失真。
3. **端点工时表**：只从 request 行统计 `sessions`（30min 空档切段）与 `workMs`，不合并 `session-end` 行。
4. **口径并存**：今日概览（自然日）vs 趋势（滚动 24h/7d）；工时表的 `sessions` 与 `workMs` 只根据 request 行统计，热力图/趋势也只算 request 行；今日概览已按 R-12 原则不另行标注。
5. **非流式 TTFT=全时长代理**：进 TTFT 均值但不进 TPS（R-14）。
6. **p95 nearest-rank 小样本≈max**：days=1 每模型常 <10 条——不足 10 样本的按模型行已被 R-17/R-21 挡在榜外，残余噪音只剩 10-19 条的边缘档（nearest-rank 在 n=10 时仍取到 max）。
7. **桶轴不防 DST**（dayAxis 防了，bucketAxis 没防）；cleanup cutoff 用毫秒减，DST 边界日可能多留/少留一个文件。
8. **instanceId 已采集未消费**：journal request 行带 instanceId（归一形态 `<agentId>-<pid>`），聚合侧不读；实例下钻未立项（cwd 目录名不落盘是前置条件）。
9. **errKind "abort" 死枚举**（R-13）：枚举与实现脱节，勿依赖。
10. **复合键 `${providerId}/${model}` 分隔符碰撞面**：model 含 "/"（openrouter 风格）时可撞键；裸拼接碰撞已注释处理，分隔符碰撞未处理。
11. **多进程写同一 journal 目录**（relay/panel/各 launcher）：跨进程 append 可能读到半行（JSON.parse 容错兜底），cleanup 无锁（已容错）。
12. **一次性 relay 捎带通道的残余边界**（R-20）：常驻 relay 不可达期间，batch 暂存 reporter 内存（500 条上限，溢出丢最旧），恢复后按事件时间补落桶；reporter 进程被强杀则未上报部分丢失（与 §4.1 崩溃丢失同类）。Flow Rail 的 per-launch 链状态随会话行清除（ended 60s 后）消失，回到常驻自有状态。kimi 的 batch 被 reportSession 的 claude-only 闸门丢弃——kimi 实际流量走常驻 relay，其一次性 relay 是空转旁路，无实际影响。
13. **请求日志页码位移**：5s 轮询下新行到达会把深页内容整体后移（OFFSET 分页固有）；已按「当前页超界一次性钳回末页」兜底空页，不防位移本身。行展开态以 `ts|providerId|model` 为键，同毫秒同渠道同模型的两行会串展开态（本地量级下近似不发生，已接受）。
14. **面板进程重启后首次统计请求要重建**：日汇总常驻内存（不落盘），进程起来后第一次 `getState` 要把 90 天日志折一遍（本机 70 MB / 28 万行量级约 1–1.5 秒），之后每次调用只付窗口合并的几十毫秒。热态调用不受影响；若哪天嫌这次冷建慢，落盘成 sidecar 是另一笔改动（需带格式版本与清理）。
15. **日汇总只保留 9 天小时级明细**（`DETAIL_DAYS`）：更早的日文件只留当日总量。当前 days 仅 1|7，窗口最远 8 个日历日，余量 1 天；若将来放开更长的窗口，必须同步调大该常量，否则长窗口的趋势/TTFT 会只剩热力图口径的当日总量、明细缺失。
16. **MiniMax Code 会话归属**：并发请求用量相同且时间接近时可能错配。缺少标识或用量、未成功配对的请求无法拆到对话行。已收行的对话只留在运行期累计中，可见行之和不代表端点总量。
