# 测试

插件是纯 Node 的 ESM 单包，没有构建步骤，测试就是 `tests/` 下的一批 `*-test.mjs`：**不需要装依赖、不需要 QQ 在跑**，
用假 store / 假 client / 假 session 把引擎逻辑跑一遍，最后每个脚本自己 `process.exitCode = 1` 表示失败。

目录约定：`tests/` 放单元测试（`*-test.mjs`），`tools/run-tests.mjs` 是全量跑分器，
`tools/probes/` 是开发期用的探针（不属于测试套件，跑起来会抢驱动锁）。

- 版本：**3.5.43**
- 架构与接口：[DETAIL.md](DETAIL.md) ｜ 版本历史：[CHANGELOG.md](CHANGELOG.md)

---

## 1. 测试环境

| 项目 | 实测值 |
|---|---|
| 系统 | Windows 10 21H2（10.0.19044）；Windows 11 同属 Win32/UIA，本机未单独记录 |
| Shell | PowerShell 7（`pwsh`）；驱动脚本也兼容 Windows PowerShell 5.1 |
| Node | v24.22.1（实测；测试脚本只依赖 Node 内置模块，更低版本未逐一验证。部署时不需要另装 Node，DSH 自带 24.22.3） |
| QQ | QQNT `9.9.36.53644`（安装路径不限），经典模式 + 独立聊天窗口 |
| 显示器 | 单屏 2560×1440，缩放 100% / 125% / 150% 都跑过 |
| DSH | 本机 Web GUI（端口每次启动会变，用 `$env:DSH_WEB_URL` 取） |

> 单测**不依赖** QQ/DSH；只有「真机验收」那部分需要。凡是需要网络的部分（节假日同步、联网搜索）都有假
> `fetch` / 假 `web` 服务，跑测试时不会真的出网。

---

## 2. 怎么跑

```powershell
# 在仓库根目录执行；$node 是你的 node.exe 路径
$node = 'node'

# 全量（83 个文件，约 43 秒）——只按 exit code 判失败
& $node tools/run-tests.mjs

# 只跑名字里带关键词的
& $node tools/run-tests.mjs dedupe
& $node tools/run-tests.mjs sticker

# 单个（在哪个目录执行都行，脚本自己按文件位置找仓库根）
& $node tests/memory-test.mjs
```

`tools/run-tests.mjs` 会打出每个文件的耗时与最后一行结论，失败时附上带 `FAIL`/`assert` 的最后几行。
判定**只看 exit code**——很多脚本成功时也会打印「0 失败」，用文字匹配会误判。

约定：脚本最后打印 `N passed, 0 failed` 或 `ALL PASS`，有失败就非 0 退出。

---

## 3. 测试矩阵

### 3.1 消息链路

| 文件 | 盯什么 |
|---|---|
| `tail-test.mjs` | `alignTail()` 尾部对齐八种情形：无新消息、两条新、同文本重复、中间少一条、 新行没画好、翻页大改、大批新消息、首次轮询 |
| `dedupe-test.mjs` | 去重指纹：同一条不重复、连续两张相同图片照发、基线重置后不重放 |
| `quote-test.mjs` | 引用消息（57 项）：`normalizeQuote` 的发送者/摘要/类型/`rect`/`self` 与空白、长度、媒体兜底；`formatQuote` 的原文/引用图/文件说明；`withQuote` 原文在前回复在后、引用图和本次回复图分开、文件回复与 @ 目标；正文相同但引用不同的指纹；引用原文不作关键词/名字判据、引用机器人自己的消息按直接唤醒（受 `talk.atMention` 开关控制）、自引用可无正文、别人引用不单独唤醒；转写、唤醒包、最近切片、收件箱、等待返回、轮次摘要与历史搜索都带引用；等待与历史工具输出的引用 schema 用 DSH 支持的 `oneOf` 表达对象或 null，无引用的 `quote:null` 与引用图片的 `rect:null` 均能通过校验 |
| `prompt-rules-test.mjs` | 说话规则单一真源：固定规则／`qq_say` 说明／人设头部／设置页文案／文档统一「默认只发一条」；唤醒包不重复固定规则、晚安可免等；任务播报不再附加长度/格式规则，`splitReply` 已删除 |
| `settings-audit-test.mjs` | 设置页与配置的一致性：关键词只有一套（含旧配置迁移）、主动找话受白名单与唤醒限额、卡片标题不重复、表情三项合并为「表情节奏」、「播报格式」整卡已删除 |
| `store-migration-test.mjs` | 隐藏关键词迁移（`auto.mustReplyKeywords` → `talk.keywords`）：合并去重、结果落盘、只喊一次、干净配置不被改写 |
| `reply-format-test.mjs` | 单条消息的 JSON 壳清洗：`normalizeReply`/`unwrapJsonReply` 把数组、单引号、代码围栏、`{text}`/`{messages}` 还原成纯文本；普通方括号不误伤、残缺数组不猜、空壳返回空 |
| `reply-args-test.mjs` | `qq_say` 的 `messages` 参数解析：JSON 字符串、多层嵌套、方括号误判、残缺数组不猜、空壳直接不发（与 `qq-say-format` 互为补充） |
| `qq-say-format-test.mjs` | `qq_say` 的参数格式（27 项）：JSON 字符串/多层嵌套/对象形态（`{messages}`、`{text}`、对象写成 JSON 串）拆回纯文本、多元素拆条、普通方括号不误伤、代码围栏先剥、残缺数组不猜、空壳（`[]`、`[""]`、`[1,2]`、`{"n":1}`）直接不发、空串与内部空白归一、单条内部换行/空行保留且不拆条、横向空白逐行归一、CRLF/CR 归一、JSON 里的旁白仍拦、最多 3 条、`count` 与发送条数一致 |
| `mention-syntax-test.mjs` | 32 项：`@昵称` / `@{含空格昵称}` 解析、空白/标点终止、多个 mention、`\@` 转义与邮箱不误判；纯多行文本与 @ 后换行保留；静态校验驱动 Ctrl+End 清稿、按可见名字在候选中键盘选择、真实 `editor-el__at` chip 验证、Ctrl+Enter 逐行输入与 trailingBreak 确认、提前提交不确定/失败清稿回执、结构化 parts 与 `draftCleared` 回执；断言驱动使用渲染线程内键盘状态并在 finally 恢复/脱离，且没有全局 `keybd_event` / `GetAsyncKeyState` 调用 |
| `poll-error-test.mjs` | 瞬时 UIA 异常判 `transient`（`FindAll`/`ElementNotAvailable`），驱动超时/退出判 `fatal` |
| `image-locate-test.mjs` | 图片 rect：没有 rect 问驱动、0×0 不复用、定位失败不截图、已有 rect 不问驱动 |
| `image-inbox-test.mjs` | 回合进行中收到图片：收件箱正文带「画面：」、只截一次/只描述一次、`picture:true`、hint 提示 |
| `inbox-order-test.mjs` | 12 项：并发图片识别乱序完成时，收件箱 `seq`/正文仍按入站顺序，`noteInbound` 的缺失序号排末尾，`qq_wait_for_messages.newMessages` 顺序一致；轮次中「收」日志在异步读图前输出，保留「只进收件箱」与 image 标记 |
| `vision-test.mjs` | 看图整条链：截图→登记附件→调视觉模型→描述进唤醒包；不支持图片时不截不调；截屏失败不崩 |
| `sender-test.mjs` | 发送人：群里认人、私聊复用、私聊不点资料卡、同名冲突不下结论、空名字退「未知」 |
| `backfill-test.mjs` | 历史回填：只改 uin/name、自己发的不动、幂等、冲突跳过且只提醒一次、在场人重建 |

### 3.2 参与模型与长回合

| 文件 | 盯什么 |
|---|---|
| `talk-test.mjs` | 三态机：没被叫到不唤醒、关键词唤醒先观望、三条连发只判断一次、轮次内直接续、说够退观望、按不接话观望次数退场 |
| `chat-tools-test.mjs` | 三件工具：唤醒包内容、`qq_say` 多条顺序与记账、等待返回字段、不接话观望累计与清零、空超时许可被新消息撤回、晚安免等 |
| `continuity-test.mjs` | 「接着你刚才的话说」与「同一轮补一句」不再显示观望中不接 |
| `guard-test.mjs` | 旁白不是发言（`isSpectatorNote`）、`[SKIP]` 历史暗号已废 |
| `simulate-dryrun-test.mjs` | 演练只「看」不「碰」：不进 DSH 会话、模型调 `qq_say` 也不会真发；仍返回判定与预览文本 |
| `proactive-test.mjs` | 15 项：主动找话题必须起回合（`note`），不能走一次性 `reply()`，旁白照样拦；3.5.35 新增检查间隔变化立即按新间隔重排、旧 epoch 到点不执行也不重排 |
| `goodnight-test.mjs` | 「晚安/拜拜/不聊了」可调用 `qq_sleep` 免等不接话观望；没到条件不许走；上一轮的晚安不算 |
| `mute-test.mjs` | 安静关键词：长回合进行中命中当场收声、安静期不唤醒（含测试窗口）、`qq_say` 被拒且真没发、等待立即返回 |
| `mute-order-test.mjs` | 安静关键词只在长回合进行中生效：回合开着时先于「只进收件箱」收声；空闲时发来只当普通消息；普通消息仍只进收件箱 |
| `wake-limit-test.mjs` | 20 项：默认每 1 分钟最多 1 次；`wakeWindowMinutes` 1–1440、`maxWakePerWindow` 1–600 保存夹紧，旧字段不污染；滑动窗口内满额拦截、窗口外失效；`decide`、普通 `queueWave` 与主动找话共用同一限额，直接唤醒不占名额；日志与设置页使用新字段/新文案 |
| `tool-wait-test.mjs` | 等待工具的桥接契约（假 bridge，验证参数、不接话观望计数与退场提示的返回映射） |
| `engine-log-test.mjs` | 每条进来的消息都留一行日志（回或不回都留），日志失败不影响主流程 |
| `turn-guard-test.mjs` | 回合守卫：投递前必须确认 Agent 空闲、超时尽力中止、下一条唤醒包按上限重试传入 |

### 3.3 记忆与历史

| 文件 | 盯什么 |
|---|---|
| `history-test.mjs` | 轮次索引：开轮/收尾、speakers 去重、空轮不进展、重载后不重号、索引落盘 |
| `history-index-test.mjs` | 目录能往前翻：`before`/`from-to` 三种取法、`total`/`first`/`latest`，并真注册一次工具跑 `render`（日期、区间、翻页提示） |
| `memory-test.mjs` | 轮次摘要：收尾生成、幂等、空轮/开关/上限跳过、超长截断、非 JSON 降级、失败落 `summaryError`、回填最近两轮、检索与目录带摘要 |

### 3.4 表情库

| 文件 | 盯什么 |
|---|---|
| `desc-carry-test.mjs` | 面板条目换成文件哈希时，学会的 desc / mood / tags / 使用次数跟着搬过去；指纹不同的新图不误继承（6 项） |
| `sticker-sync-test.mjs` | 15 项：面板为准：无指纹/无标题格子不算可用、非权威或扫描不完整不缩库、权威丢旧图、原图+标题、panel 条目、一张原图只能认领一次、宽松档、panel id 抗噪稳定；驱动 `usable/partial` 与同步层保护一致 |
| `sticker-turn-test.mjs` | 表情交给模型决定之后：唤醒包只留动态段、固定规则在会话头（含表情原则与每轮上限）、服务端按张数额度拦截、本地冷却已删除、真机 `startTurn` 包内不提表情工具（13 项） |
| `sticker-collect-test.mjs` | 从聊天里收藏：只收别人发的图、messageId 指定旧图、`preferClick` 透传（完全后台实验）、**无次数/间隔限制**（同一轮连收两张）、以「我的收藏」面板判成功（面板无新增 → 失败 + 60 秒冷却）、失败冷却按原因分档、驱动抛错带上原因、配置里不再有 sticker.collect、工具注册与 render（带含义）、固定规则提到它（30 项） |

### 3.5 定时任务

| 文件 | 盯什么 |
|---|---|
| `schedule-test.mjs` | 45 项：节假日/调休识别、静默时段（含跨零点/节假日例外）、峰谷时段与下一次切换、默认配置与旧配置迁移；`dueRunKey` 在 `task-slot-test` 中覆盖 |
| `task-slot-test.mjs` | 手动跑不占槽位、同一档 15 分钟内手动发过则跳过自动补发、任务只发当前会话（无指定会话切换）、正文按行拆条、`dueRunKey` 基础语义、旧误占槽位自愈 |
| `wait-exit-test.mjs` | 9 项：回合关闭后残留的退场请求不再让 `qq_wait_for_messages` 一秒弹回；回合开着时立刻返回并提示 `qq_sleep`；`closeEpisode` 清除请求；正常等待不受影响 |
| `features-test.mjs` | 9 项：可选功能模块加载（正常/坏模块/缺 id）、摘要形状、`registerTools` 注册；天气模块纯函数（城市 adcode 匹配、任务文本取城市、天数解析）与工具注册；`extras/weather` 不存在时自动跳过天气部分 |
| `extras-root-migration-test.mjs` | 7 项：3.5.39 数据根迁移只带当前根中实际加载且成功注册工具或 `taskData` 的 `extras`；账号与功能目录一起复制、核对并保留源；目标已有同名目录、越界/重复或发布失败时拒绝/隔离且源不动；切换后从新根加载并刷新工具 |
| `task-sticker-test.mjs` | 任务没提表情不发、提了没指定按语境挑、指定「表情：摸鱼」按标题完全一致挑（不被「今天摸鱼了」抢走）、避开最近用过的、搜不到回退、慢图只发一次、记录里一直看不到也不补发、演练不发 |
| `task-prompt-test.mjs` | 任务播报只由任务内容决定：系统提示只放人设、提示词不含「只发一条/长度/口语化/Markdown」、多行拆成多条、不按 maxChars 截断、检索结果仍注入 |
| `task-priority-test.mjs` | 任务插队：任务照发、`sessionAsks===0`、日志有插队标记、不占轮次额度 |
| `task-claim-test.mjs` | 先占坑再跑：同档第二 tick 不跑、`runs` 只加一次、并发不开两份、失败放开补跑 |

### 3.6 搜索与节假日

| 文件 | 盯什么 |
|---|---|
| `chat-search-test.mjs` | `qq_search` 工具：查询词清洗、返回压文本、空查询报错、显式 chatKey 优先 |
| `search-auth-test.mjs` | 搜索借身份：有 chatKey / 只有别的会话 / 完全没会话（**绝不为了搜索新建会话**）/ 没有会话层 / 401 冷却与 `force` 穿透，且每种退路都有日志 |
| `persona-name-test.mjs` | 改 `persona.name` 时卡文里的旧名字同步替换（替换条数、20 处上限、显式给卡文时不覆盖） |
| `news-query-test.mjs` | 资讯类查询词不带城市、用热点/时事关键词、内容即查询词 |
| `holiday-test.mjs` | 22 项：两种来源解析、天数不合理拒绝、同步表接管该年、调休优先、没同步退回内置、持久化与失败记录 |

### 3.7 账号、配置与界面

| 文件 | 盯什么 |
|---|---|
| `account-test.mjs` | 13 项：账号扫描排序、`pickActiveAccount`、settings 读写、`_pending`、`ensureAccountDir` 幂等、迁移备份、`markVerified` |
| `account-config-test.mjs` | 每账号一份配置、切号切设置、新账号继承兄弟账号、根目录旧配置被搬走、未读到配置不覆盖 |
| `notebook-test.mjs` | 24 项：加密落盘、读写/分页/删除/口令模式、丢 key 后读取失败且**再次写入被拒绝、不覆盖密文**、`rebind` 跟随账号目录 |
| `origpic-test.mjs` | 看图原图优先：`listPicCandidates` 时间窗与 Ori/Thumb 去重 / 宽高比 / 指纹距阈值与领先幅度 / 选最近 / 无命中返回 null / 解析 Pic 目录月份；图文同条的驱动升级与截取闸门（32 项） |
| `client-structure-test.mjs` | 前端结构体检：禁止 `h(组件, h(...))` 形状、`h(Row,…)` 第二参必须是对象、关键文案还在、括号配平、`fromConfig` 收下安静关键词/时长、标签页与卡片一一对应；3.5.16 增系统注入两个默认按钮已删、直接显示默认文本、只读固定规则/工具策略展示（调 `/prompt/system`） |
| `dpi-test.mjs` | 20 项：状态合并保留几何/dpi、`window:true` 清挂起、挂起往返不丢几何、125%/100%unaware 都告警 |
| `settings-350-test.mjs` | 3.5.0/3.5.16/3.5.26（12 项）：默认参数、系统注入（人设清空/超长截断）、展示与实际拼装同源（含固定规则与工具策略）、源标记与空人设格式、重复 setup 幂等与文本变更重注册（含 `tools.guard` 只装一次）、单回合互斥、`perSay`、数据根、配置清洗、任务工具已移除 |
| `settings-linkage-test.mjs` | 13 项：设置页与实际链路：切换提示词/改名按值判定、所有活动会话重建、安静关键词逐键输入、白名单保留空格、显式空关键词、保存后回填 lists、`fromConfig` 默认对齐、`api` 透传错误响应（需确认/风险确认）、任务失败原因、任务字段保留、搜索无免责声明；3.5.35 补主动检查间隔变更重排、记忆系统切换前的回合稳定化与工具同步/会话重建静态回归；3.5.36 改盯数据根新 API 并断言旧 merge/overwrite/needChoice 分支已删除 |
| `data-root-migration-test.mjs` | 12 项：3.5.36 数据根账号目录迁移改为全新目标复制并核对；覆盖空目标、已有内容拒绝且不创建 migration 目录、源保留、notes 成对与缺省、复制途中源变化、staging 同大小 SHA-256 不一致、发布前目标被占用、发布后清单不一致时坏目标隔离、迁移记录 kind/phase/source/target |
| `migration-release-test.mjs` | 18 项：数据根迁移静态契约与旧实例释放顺序；3.5.36 增加全新目录 API 无 `mode`、活动回合在触碰目标与断开前先拒绝的断言 |
| `session-root-relocation-test.mjs` | 8 项：3.5.38 数据根迁移只迁当前账号 state 绑定的 DSH QQ 会话；未绑定/其它账号不动，目标同名不覆盖，活跃会话拒绝，工作区归属迁移、失败回滚，以及绑定会话释放后自动补迁。 |
| `default-config-reset-test.mjs` | 3.5.17（5 项）：默认配置对齐当前通用调参、去隐私化（测试窗/驱动路径/模型提供方与账号列表为空、无定时任务）、`sanitizeConfig({})` 等于默认、`resetConfig()` 恢复默认但保留定时任务/表情库/状态并落盘、接口与设置页入口存在 |
### 3.8 会话与记忆生命周期（3.2.0+）

| 文件 | 盯什么 |
|---|---|
| `workspace-partition-test.mjs` | 20 项：分区目录创建、返回的分区实体、`registry.create` 失败退回、`attachWorkspace()` 幂等挂载、`agents.create` 的 `meta.cwd` 就是分区目录、加载时 `reconcileWorkspace()` 补挂已登记会话（用磁盘真实 `-gN` id、重复调用不重复挂）、标题与日志落地 |
| `mcp-tool-deny-test.mjs` | 18 项：QQ 会话屏蔽宿主危险工具、`mcp__` 与无前缀的 MCP 工具、保留 `qq_say` 等会话工具（工具由宿主层全局注册，`restrict` 不能误伤）、不把保留名 `run_code` 塞进 `deny`；新增 `tools.guard` 执行前守卫：拒绝 DSH 自注入的 `cua_run_code`、`run_code`、宿主工具、MCP 与外来 `qq_*`，放行 `qq_say` 与普通搜索，同一 Agent 重复 setup 不重复安装 |
| `context-ttl-test.mjs` | 27 项：前缀淘汰、system 头保护、tool-call/result 配平、空标记透明、空 `system/developer/assistant/message` 透明（不阻断扫描且随前缀清掉）、非空新 `system/message` 仍阻断、头部空 `system/message` 保护、keepMinVisible、真实 DSH `user/message` 结构（data 直接是消息）计入可见消息、空 user/message 不得跨过时间边界、tool/result 计入 `keepMinVisible`、apply 写入形状、surface 损坏拒绝、无活动会话/非目标会话不清理、记忆系统关闭后不清理（`lastSkip`）、配置时长生效、异常不打断 next；3.5.34 新增每日触发持久记录：首次建立/改时间只设基线不补清、改晚不抢跑、重载/切回账号不重跑、并发与账号隔离、坏基线自愈、保存失败不打断清理 |
| `migrate-rename-test.mjs` | 9 项：3.5.21 更名迁移与 3.5.22 重新挂载修复：数据目录迁移、旧会话与标题迁移、账户会话映射、DSH 会话分区标题/ID、已迁移幂等与失败保留原样、DSH zstd 头帧校验、旧单帧日志自动修复、DSH v4 `delivery-accepted` marker 的会话 ID 改写与旧 marker 自愈 |
| `session-migration-integrity-test.mjs` | 15 项：完整会话迁移、坏 JSONL/断帧/未配对工具调用保护、半成品目标隔离、冲突保留、占用与中断恢复；3.5.35 新增初始迁移记录写失败不复制/移动/发布、source-moved 记录写失败立即恢复源且不发布目标 |
| `qqnt-transport-test.mjs` | 115 项：异步 stdin EPIPE 只拒绝请求并清理 pending、关闭空闲驱动不产生未捕获异常、旧驱动迟到输入错误不误伤新请求、驱动 BOM/临时与锁名回归；3.5.31 扩展发送目标校验、草稿保护、GBK 未确认时不重试、超时/未知结果 fail-closed、平台分隔与锁身份检查等；3.5.33 增加结构化 mention/text parts、mention 失败的 `not_sent` 判定、`draftCleared` 回执以及驱动自动清稿与精确选择候选的静态回归；3.5.35 增加旧实例退出仅按完整锁归属清理（缺 startedAt、启动时间不同、驱动路径不同都不删）；3.5.37 增加 WM_ACTIVATE(WA_ACTIVE/WA_INACTIVE) 后台内部激活与 @ 候选键盘 Down/Enter 选择、禁止窗口消息点击候选的静态回归；3.5.42 增加多段文本与 expected 使用同一 `ConvertTo-GbkRoundTrip()` 的回归 |
| `memory-switch-test.mjs` | 12 项：启动开启/关闭两种起点的工具集合、关闭时注销历史与搜索、再开启补注册、基础工具不受影响、状态不变时 `syncMemoryTools()` 空操作 |
| `session-orphans-test.mjs` | 12 项：孤儿判定只读、保护集（当前聊天/活着的 agent/`-gN` 前缀）、`dryRun` 默认不删、`dryRun:false` 真删、删失败不阻断 |
| `session-fallback-test.mjs` | 27 项：被活动实例占着时反复续用、仍占用则**直接共用活 Agent**（`adopted`、不新建世代、卸载时不 dispose 别人的 Agent、共用时补做 setup）、只有句柄残留才换 `-gN`、**旧世代目录不被删**、重试次数与间隔可注入、后台搜索借身份时续用磁盘会话（不新建） |

---

## 4. 最近一次结果（3.5.43 长回合改为按不接话观望/空超时退场，2026-12-28）

**84 个测试文件，0 失败。**（系统 Node v24.22.1：**84/84 通过，54.3 秒**。3.5.43 把长回合的退场条件从“等满 `preSleepWaitMs` 的安静观察期”改为“本轮不接话观望累计达到设置次数，或一次等待空超时”：`qq_wait_for_messages` 返回新消息后观望数 +1 并记录那次静默的 `seq`，成功 `qq_say` 清零，新消息会让此前的空超时许可失效；晚安/拜拜、插件请求退场仍可免等。`preSleepWaitMs` / `privateQuietMs` 只负责静默自动沉睡，不再是 `qq_sleep` 的门槛；`startTurn` 从触发消息的 `receivedAt` 起算本轮。更新 `talk-test`、`chat-tools-test`、`tool-wait-test`、`wait-exit-test`、`goodnight-test`、`mute-test`、`prompt-rules-test` 等回归。文档与 `package.json` 同步到 3.5.43；本轮未打包。）

> 以下为 3.5.42 的历史结果：

**84 个测试文件，0 失败。**（系统 Node v24.22.1：**84/84 通过，54.3 秒**；驱动 Windows PowerShell 5.1 解析 0 错误并保留 UTF-8 BOM。3.5.42 修复早安天气任务中 `emoji` 经 GBK 编码变 `?` 后，输入成功但与原始 `expected` 等长不相等、被误报 `input_unverified` 并撤回的问题：新增 `ConvertTo-GbkRoundTrip()`，整条原始文本先规范成实际要输入的 CP936 文本，再构造 `expected` 并逐段输入；回读与预期使用同一规范。`qqnt-transport-test.mjs` 114→115 项，`mention-syntax-test.mjs` 32 项。真机私聊发送 `修复回归☀️\n某市今天多云 9～16℃` 返回 `sent:true,inputVerified:true,confirmed:true,encodeReplaced:true`，QQ 中两行在同一气泡中正常显示，emoji 仍按已知 GBK 限制显示为 `??`。文档与 `package.json` 同步到 3.5.42；本轮未打包。）

> 以下为 3.5.41 的历史结果：

**84 个测试文件，0 失败。**（系统 Node v24.22.1：**84/84 通过，66.7 秒**；驱动 Windows PowerShell 5.1 解析 0 错误并保留 UTF-8 BOM。3.5.41 把多行换行的 Ctrl+Enter 和清稿到末尾的 Ctrl+End 改为只作用于 QQ 渲染线程的键盘状态：`AttachThreadInput` 后 `GetKeyboardState` 保存，`SetKeyboardState` 的副本置 Ctrl 位，发窗口键消息，`finally` 恢复并 detach；不再调用 `keybd_event` / `GetAsyncKeyState`。`mention-syntax-test.mjs` 31→32 项。真机私聊发送两行及清空两行旧草稿后发送均成功，采样期间全局 Ctrl 始终未按下、系统前台未变化，两条消息在 QQ 中正常显示。文档与 `package.json` 同步到 3.5.41；本轮未打包。）

> 以下为 3.5.40 的历史结果：

**84 个测试文件，0 失败。**（系统 Node v24.22.1：**84/84 通过，67.5 秒**；`node --check` 通过，驱动 Windows PowerShell 5.1 解析 0 错误并保留 UTF-8 BOM。3.5.40 让 `qq_say` 的单条字符串保留内部换行和空行：`sayMessageParts()` 逐行归一横向空白但不拆条，驱动用 Ctrl+Enter 插入新行并核对 trailingBreak 数量；@ 后只跳过字面空格或 Tab，不再吞换行。`qq-say-format-test.mjs` 23→27 项、`mention-syntax-test.mjs` 24→31 项；真机私聊普通多行与群聊 `@洛炙羽` + 多行（含空行）均 `confirmed:true`，群聊显示真实蓝色 @ chip 和同一气泡多行。文档与 `package.json` 同步到 3.5.40；本轮未打包。）

> 以下为 3.5.39 的历史结果：

**84 个测试文件，0 失败。**（系统 Node v24.22.1：**84/84 通过，74.7 秒**；`node --check` 通过。3.5.39 让数据根迁移带上已验证可用的 extras：只选当前数据根 `extras/` 内实际加载且成功注册工具或提供 `taskData` 的目录，与账号数据一起复制、逐文件核对并保留源；目标已有同名目录或发布失败则拒绝/隔离，旧指针与旧数据不动；切换后从新根加载并刷新工具，没有可用功能时不创建 `extras/`。新增 `extras-root-migration-test.mjs` 7 项，`migration-release-test.mjs` 18 项更新数据根迁移契约。文档与 `package.json` 同步到 3.5.39；本轮未打包。）

> 以下为 3.5.38 的历史结果：

**83 个测试文件，0 失败。**（系统 Node v24.22.1：**83/83 通过，43.4 秒**；3.5.38 起数据根迁移同步迁移当前账号 `state.agentSessions` 绑定的 DSH QQ 会话：只迁绑定 id，复制/改写到新根 `workspace`、更新 header cwd 与工作区归属；目标冲突不覆盖，旧会话进备份；活跃会话安全拒绝，插件监听 `agent/disposed` 在会话释放后自动补迁，失败恢复旧数据根指针。新增 `session-root-relocation-test.mjs` 8 项。真机验收：用户重启 DSH 后，两个绑定会话已迁移并挂回新工作区。）

> 以下为 3.5.37 的历史结果：

**82 个测试文件，0 失败。**（系统 Node v24.22.1：**82/82 通过，40.8 秒**；驱动 Windows PowerShell 5.1 解析 0 错误、驱动保留 UTF-8 BOM。3.5.37 针对 NTQQ 9.9.38 的后台输入兼容：系统前台不是 QQ 时，驱动先向 QQ 主窗口发 `WM_ACTIVATE(WA_ACTIVE)` 建立 Chromium 内部焦点，不切换真实系统前台；结束时在 `finally` 发 `WM_ACTIVATE(WA_INACTIVE)` 归还。@ 候选改为按可见名字完全一致定位后用键盘 Down/Enter 选择，并重新确认候选列表，不使用窗口消息点击。`qqnt-transport-test` 112→114 项。真实 Windows 验证：DSH 系统前台时群聊真实 @ 成功；其它程序系统前台且 DSH 在后台时普通消息发送成功；旧 @ 草稿自动清空。本轮未打包。）

> 以下为 3.5.36 的历史结果：

**82 个测试文件，0 失败。**（系统 Node v24.22.1：**82/82 通过，41.1 秒**；`node --check` 通过。3.5.36 按用户设计的 R03 数据根迁移流程重构：只允许复制当前账号数据到全新的目标账号目录，已有任何内容一律拒绝并保留旧目标；不再提供 merge/overwrite；有活动会话回合时在断开和目标写入前先 409 拒绝；在线则先断开，复制到 staging 并逐文件比对、笔记成对及发布后复核，全部一致才最后写 `dataRoot`，仅原在线才重连；失败保留旧目录和旧指针，发布后坏目标隔离保留。`data-root-migration-test` 9→12 项，`migration-release-test` 17→18 项，`settings-linkage-test` 仍 13 项但改盯新的迁移 API 并确认旧选择分支已删。本轮未打包。）

> 以下为 3.5.35 的历史结果：

**82 个测试文件，0 失败。**（系统 Node v24.22.1：**82/82 通过，41.3 秒**；`node --check` 通过、驱动 `parse-errors=0`。3.5.35 按用户对 V3.5.34 审计报告的裁定：R02 锁记录按 pid+startedAt+exe+driver 全量归属才允许旧实例清理；R03 会话迁移 manifest 写失败 fail-closed（初始失败不开始，source-moved 失败立即恢复源且不发布目标）；R04 主动检查间隔变更立即停止旧计时器并按新间隔重排，旧 epoch 到点不跑不重排；R06 记忆系统切换先稳定活动回合、同步工具并重建全部会话。`qqnt-transport-test` 108→112 项，`session-migration-integrity-test` 13→15 项，`proactive-test` 15 项，`settings-linkage-test` 11→13 项；R01 只明确单实例边界，R09 只在文档写明窗口计数在插件重载或账号切回后重置，R05 不改。重载后按用户要求完成去隐私化打包。）

> 以下为 3.5.34 的历史结果：

**82 个测试文件，0 失败。**（系统 Node v24.22.1：**82/82 通过，39.7 秒**；`node --check` 通过。3.5.34 修复上下文保留的每日触发原先只记在进程内 `Map` 的问题：把计划时间、基线和各会话最后执行到的触发时刻持久化到账号状态 `contextTtlRuns`；首次使用或改触发时间只设基线、从下一个时刻生效，改晚不会把昨天的新时刻误当成今天已到点；插件重载、重启、切回账号不会在同一时刻重跑；坏基线按首次规则自愈，保存失败只记警告。`context-ttl-test` 22→27 项；本轮未打包。）

> 以下为 3.5.33 的历史结果：

**82 个测试文件，0 失败。**（系统 Node v24.22.1：**82/82 通过，41.3 秒**；`node --check` 与驱动 `parse-errors=0`。3.5.33 修复未发送旧草稿（尤其 @ chip）阻塞后续 `qq_say` 的问题，并在 `qq_say` 实现真实 @ 群友：新增 `mention-syntax-test` 24 项，`qqnt-transport-test` 104→108 项；真机群聊验证自动清旧稿→普通发送、清含 @ chip 草稿→重新 @ 洛炙羽（蓝色真实提及、对方确认）、未知昵称不发送并清稿。本轮未打包。）

> 以下为 3.5.31 及之前的历史结果：

**79 个测试文件，0 失败。**（系统 Node v24.22.1：**79/79 通过，41.7 秒**；DSH 自带 Node v24.22.3：**79/79 通过，42.0 秒**；ESLint no-undef/no-unused-vars 0 error / 0 warning。3.5.31 按 V3.5.29 审计报告完成 A01–A24 对应修复（M08 经用户确认取消，A09 与切号在途转写隔离并入），新增 15 个测试文件：`account-legacy-merge-test` 13 项、`account-switch-test` 4 项、`api-access-test` 22 项、`chatlog-damage-test` 16 项、`data-root-migration-test` 9 项、`features-security-test` 9 项通过/1 项跳过、`migrate-legacy-dir-test` 6 项、`migration-release-test` 17 项、`notebook-transaction-test` 18 项、`send-safety-test` ALL PASS、`session-migration-integrity-test` 13 项、`session-purge-safety-test` 10 项、`session-safety-test` ALL PASS、`state-corruption-test` 19 项、`transcript-isolation-test` 7 项；`qqnt-transport-test` 扩到 104 项。本轮未打包，未做真实 QQNT/DSH 连接的最终验收。）

> 以下为 3.5.30 及之前的历史记录：**64 个测试文件，0 失败。**（`node tools/run-tests.mjs` → **64/64 通过，29.6 秒**；3.5.30 修复 `TOOL_QUOTE_SCHEMA` 的可空表示：`quote` 与 `quote.rect` 支持对象或 null（`oneOf`），等待返回与历史工具输出不再拒收 `quote:null`，`quote-test` 由 55 项增至 57 项。新增 `settings-linkage-test` 11 项，`sticker-sync` 由 11 项增至 15 项，`features` 9 项补充有效入口校验。3.5.29 修复：`runTask()` 通用查询分支的未定义 `city`、`TaskEditor` 缺 `onReset`；`features/weather` 免责话术移除、extras 按当前数据根加载并拒绝只有 id 的空壳；收藏表情驱动完整扫描并真实统计 `usable/partial`；四页底部统一保存；设置页变更按值判断、全活会话重建、安静关键词/白名单/显式空关键词/保存回填、API 错误响应与任务失败原因透传；清除失活变量与未使用导入。ESLint no-undef/no-unused-vars 0 error / 0 warning；`node --check` 通过，PowerShell 驱动 parse-errors=0。3.5.28 修复机器人为被引用对象时不触发唤醒：`decide()` 把 `quoteIsSelf` 当作 `talk.atMention` 的直接唤醒，允许只有引用无正文，`quote-test` 由 49 项增至 55 项；3.5.27 把引用原文与回复分开排版，补齐引用图按自己的 rect 读取、引用自己的图不重看、文件回复/@目标说明与等待返回字段，`quote-test` 由 27 项增至 49 项；3.5.26 修复 QQ 会话的工具限制入口并新增 `tools.guard` 执行前守卫，`mcp-tool-deny-test` 由 10 项增至 18 项、`settings-350-test` 补守卫幂等断言仍为 12 项；3.5.25 引用消息修复新增 `quote-test` 27 项；3.5.24 只修订指南里“移植期间先关闭本插件记忆系统、接入后再按需打开”的建议，无运行时代码改动；3.5.23 新增 `docs/SESSION-MIGRATION.md` 与文档链接；3.5.22 修复旧会话重新挂载，`migrate-rename-test` 增至 9 项；3.5.21 全面更名并新增 `migrate-rename-test`（8 项）与 `qqnt-transport-test`（12 项），同步更新会话/分区/文档名称；3.5.20 仅显示名与文档同步；3.5.19 修订 `context-ttl-test` 为 22 项；3.5.18 修订 `context-ttl-test` 为 19 项；3.5.17 新增 `default-config-reset-test`（5 项）；3.5.16 更新 `settings-350-test`（12 项）、`session-fallback-test`（27 项）、`client-structure-test`；3.5.15 修订 `context-ttl-test`（18 项）；3.5.14 新增 `features-test`；3.5.8 新增 `task-sticker-test`；3.5.7 新增 `task-prompt-test`；3.5.6 新增 `mute-order-test`；3.5.1 新增 `memory-switch-test`）

| 文件 | 结果 | 文件 | 结果 |
|---|---|---|---|
| `account-config` | 5 passed | `account` | 13 passed |
| `backfill` | ALL PASS | `chat-search` | 10 passed |
| `chat-tools` | ALL PASS | `client-structure` | ALL PASS |
| `continuity` | ALL PASS | `dedupe` | 12 passed |
| `dpi` | 20 checks | `engine-log` | ALL PASS |
| `goodnight` | 13 passed | `guard` | ALL PASS |
| `history` | ALL PASS | `history-index` | 28 passed |
| `holiday` | 22 passed | `image-inbox` | ALL PASS |
| `image-locate` | ALL PASS | `memory` | 28 passed |
| `mute` | ALL PASS | `news-query` | 7 passed |
| `persona-name` | 10 passed | `poll-error` | ALL PASS |
| `proactive` | 11 passed | `prompt-rules` | ALL PASS |
| `reply-format` | 18 passed | `schedule` | 45 passed |
| `search-auth` | 19 passed | `sender` | ALL PASS |
| `settings-audit` | 33 passed | `sticker-sync` | 15 passed |
| `sticker-turn` | ALL PASS | `store-migration` | 9 passed |
| `tail` | 8 passed | `talk` | ALL PASS |
| `task-claim` | 9 passed | `task-priority` | ALL PASS |
| `task-slot` | ALL PASS | `settings-350` | 12 passed |
| `tool-wait` | ALL PASS | `vision` | ALL PASS |
| `simulate-dryrun` | ALL PASS | `qq-say-format` | ALL PASS |
| `origpic` | 32 passed | `sticker-collect` | 30 passed |
| `desc-carry` | 6 passed | `workspace-partition` | 20 passed |
| `mcp-tool-deny` | 18 passed | `context-ttl` | 22 passed |
| `memory-switch` | 12 passed | `notebook` | 24 passed |
| `reply-args` | 10 passed | `turn-guard` | 8 passed |
| `task-sticker` | ALL PASS | | |
| `task-prompt` | ALL PASS | `mute-order` | 7 项 |
| `features` | 9 项 | | |
| `session-orphans` | 12 passed | `session-fallback` | 27 passed |
| `default-config-reset` | 5 passed | `quote` | 57 passed |
| `migrate-rename` | 9 passed | `qqnt-transport` | 12 passed |
| `wait-exit` | 全部通过 | | |
| `settings-linkage` | 11 passed | | |
| `account-legacy-merge` | 13 passed | `account-switch` | 4 passed |
| `api-access` | 22 passed | `chatlog-damage` | 16 passed |
| `data-root-migration` | 9 passed | `features-security` | 9 passed, 1 skipped |
| `migrate-legacy-dir` | 6 passed | `migration-release` | 17 passed |
| `notebook-transaction` | 18 passed | `send-safety` | ALL PASS |
| `session-migration-integrity` | 13 passed | `session-purge-safety` | 10 passed |
| `session-safety` | ALL PASS | `state-corruption` | 19 passed |
| `transcript-isolation` | 7 passed | | |

语法检查（改动后必跑）：

```powershell
foreach ($f in 'index.js','client.js','lib\engine.js','lib\session.js','lib\store.js','lib\qqnt.js','lib\quote.js','lib\sticker-sync.js') {
  & $node --check $f; "$f=$LASTEXITCODE"
}
```

驱动改动另外要跑：

```powershell
$txt = [System.IO.File]::ReadAllText('resources\qqnt-driver.ps1')
$errs = $null
[void][System.Management.Automation.PSParser]::Tokenize($txt, [ref]$errs); "parse-errors=$($errs.Count)"
```

---

## 5. 真机验收（需要 QQ 与 DSH）

单测覆盖逻辑，下面这些只能手动看：

| 场景 | 步骤 | 判定 |
|---|---|---|
| 基础连线 | 设置页「连接」→ 连接 | `/state` 里 `connected:true`、账号已核对 |
| 读消息 | 别人在群里发一句 | 日志出现 `名字(#QQ号)：正文` |
| 引用回复 | 让对方分别引用文本/图片/表情/文件再用文字或文件回复；另测引用自己发过的图；机器人沉睡时引用机器人自己的消息 | 提示里 `【引用原文】…` 在前、`【回复】…` 在后；别人发的引用图描述在 `【引用原文里的图】…`，引用自己的图不重看；文件明确是原文里的还是回复者的文件及 @目标；引用不改变本条正文和附件 `kind`/`rect`；引用机器人自己的消息按「被 @ 或引用时叫醒」直接唤醒（日志应为已唤醒而非「沉睡中：没被叫到」） |
| 发言 | 「手动发一条」 | QQ 里真的收到、日志 `已发送 N 字` |
| 表情 | `POST /dsh-QQntFishbowl-api/stickers/checkall` | `matched` 等于库内数、`missing` 为空 |
| 长回合 | `POST /dsh-QQntFishbowl-api/simulate {"live":true,"text":"…"}` | 日志有 `唤醒（进入长回合）` → `模型发言 N 条` → `退场休息` |
| 看图 | `POST /dsh-QQntFishbowl-api/simulate {"live":true,"imagePath":"…png"}` | 日志有 `看图完成：…`，回复内容对得上画面 |
| 定时任务 | `POST /dsh-QQntFishbowl-api/tasks/run {"id":"…"}` | 真的发到当前会话（多条的按条拆开） |
| 缩放 | 改系统缩放到 125%/150% 后重连 | `/state` 的 `dpi/scale` 正确、checkall 34/34、发消息不偏 |
| 最小化 | 最小化 QQ | `/state` `connected:false, minimized:true`；还原后约 6 秒内自动恢复 |
| 切账号 | 换一个 QQ 号登目并打开会话 | `/account` 跟着变、数据目录切到新号、设置是新的那份 |

---

## 6. 已知不稳定项

| 项 | 现象 | 处理 |
|---|---|---|
| `engine-log-test`（**2.7.0 已修复**） | 偶发 1 条失败：用例没按住 `talk.wakeProbability`（默认 0.05），撞上随机唤醒就变成「唤醒」而不是「没被叫到」 | 用例里把概率按成 0（并删掉早已废弃的 `auto.triggerProbability`）；连跑 25 次 0 失败 |
| `schedule-test` / `task-slot-test` 依赖"现在" | 用真实 `new Date()`，跨零点或跨档位运行时可能偶发 | 用例里已尽量注入时间；跑失败先看是不是刚好跨过整点 |
| `task-claim-test` 的 engine 必须注入 `client.status()` | 不注入会全部返回「QQ 未连接」，看起来像全挂 | 测试里已写死注入，改测试时别删 |
| 等待类工具的内部定时器是 `unref()` 的 | 测试进程会直接退出、报 `Detected unsettled top-level await` | 测试里保持 `setInterval` keepalive |
| 需要真机的探针（`qq-probe\*.mjs`） | 会和插件抢驱动锁，导致 `spawn` 的驱动被清理 | 先 `POST /dsh-QQntFishbowl-api/disconnect`，跑完再 `POST /dsh-QQntFishbowl-api/connect` |
| UIA 瞬时异常 | 偶发 `FindAll … 发生异常`（message 为空） | 2.6.22 起计 `uiHiccups`、不算 `lastError`，不影响轮询 |

---

## 7. 写测试的几个坑（都是踩出来的）

1. **假 store 要带够字段**：`taskBlocker()` 会读 `config.quiet.peak`，缺了就 `Cannot read properties of undefined`。
2. **`config` 是 getter**：`engine.config` 不能赋值，要改就改 `store.config`。
3. **别直接改 `store.taskState()` 返回值**：它返回副本，改它不生效；用 `noteTaskManual(id, ts)` 显式传时间。
4. **`ChatEngine` 不接 client**：要测需要 client 的路径就 `engine.client = stub`。
5. **中文常量别走命令行**：PowerShell 会把中文参数转码坏；要写中文就写进 `.ps1`/`.mjs` 文件（`.ps1` 还要 BOM）。
6. **`client.js` 是大文件**：改它只做定点 `edit`，不要用正则切大块（曾经把文件头整段切掉）。
