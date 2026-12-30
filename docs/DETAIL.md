# dsh-QQntFishbowl · 实现细节

这篇是 [README](../README.md) 的深水区：架构、消息链路、工具、接口、配置与数据结构。
想先跑起来看 README；想知道它为什么这么设计、坏了怎么修看这里。

- 项目全名：**dsh-QQntFishbowl**；3.5.21 起包内技术标识已统一更名，旧数据与会话首次启动自动迁移。
- 版本：**3.5.43**
- 测试矩阵：[TESTING.md](TESTING.md) ｜ 版本与事故：[CHANGELOG.md](CHANGELOG.md)

---

## 目录

1. [架构总览](#1-架构总览)
2. [一条消息的完整链路](#2-一条消息的完整链路)
3. [读消息：UIA 与尾部对齐](#3-读消息uia-与尾部对齐)
4. [发言：打字、三件工具、长回合](#4-发言打字三件工具长回合)
5. [参与模型：沉睡、观望、参与](#5-参与模型沉睡观望参与)
6. [看图](#6-看图)
7. [表情库](#7-表情库)
8. [定时任务](#8-定时任务)
9. [发送人识别与聊天记录](#9-发送人识别与聊天记录)
10. [轮次与轻量记忆](#10-轮次与轻量记忆)
11. [联网搜索](#11-联网搜索)
12. [静默、高峰、节假日与限额](#12-静默高峰节假日与限额)
13. [账号分家与数据布局](#13-账号分家与数据布局)
14. [分辨率与缩放](#14-分辨率与缩放)
15. [工具清单](#15-工具清单)
16. [驱动协议](#16-驱动协议)
17. [HTTP 接口](#17-http-接口)
18. [配置参考](#18-配置参考)
19. [设置页分区](#19-设置页分区)
20. [故障排查](#20-故障排查)

---

## 1. 架构总览

```
                    ┌──────────────────────────── 浏览器（设置页） ────────────────────────────┐
                    │ client.js：四个标签页，只做同源 fetch，不持有会话                          │
                    └───────────────────────────────┬─────────────────────────────────────────┘
                                                    │ /dsh-QQntFishbowl-api/*
┌───────────────────────────────────────────────────▼─────────────────────────────────────────┐
│ index.js（Cordis 插件）                                                                       │
│  · HTTP 路由（读状态、改配置、发消息、同步表情、跑任务…）                                      │
│  · 账号识别 / 目录切换 / 迁移 / 插件生命周期                                                  │
│  · 三个宿主工具：dsh-QQntFishbowl_status / dsh-QQntFishbowl_send / dsh-QQntFishbowl_configure                               │
└────────────┬──────────────────────────────┬───────────────────────────────┬─────────────────┘
             │                              │                               │
      ┌──────▼──────┐                ┌──────▼──────┐                ┌───────▼────────┐
      │ lib/qqnt.js │                │lib/engine.js│                │lib/session.js  │
      │ 驱动进程管理 │                │ 参与模型/回合 │                │ DSH 会话桥接    │
      │ 轮询·去重    │                │ 表情·任务·搜索│                │ 14 个 agent 工具 │
      └──────┬──────┘                └──────┬──────┘                └───────┬────────┘
             │ stdio 每行一个 JSON          │ store/config                   │ agents / llm / web
   ┌─────────▼──────────┐            ┌──────▼───────┐               ┌───────▼────────┐
   │ resources/          │            │ lib/store.js │               │ DSH 宿主服务    │
   │ qqnt-driver.ps1     │            │ 配置/状态/转写│               │ session/llm/web │
   │ UI Automation + Win32│           │ 轮次索引/摘要 │               └────────────────┘
   └─────────┬──────────┘            └──────────────┘
             │ UIA 读元素 / 窗口消息写字点击
      ┌──────▼───────┐
      │ QQNT 窗口     │
      └──────────────┘
```

关键设计取舍：

| 取舍 | 原因 |
|---|---|
| 一个**常驻 PowerShell 驱动**，stdin/stdout 传 JSON | 每次操作新建进程要 1~2 秒；常驻后读一次约 100ms |
| 驱动 **DPI-unaware → 启动时声明 Per-Monitor V2** | 否则 125%/150% 下 UIA 坐标与 `GetWindowRect` 混用会整体偏移 |
| 前端只做 fetch，**不持有会话** | 插件包没有 host↔client RPC，所有状态都在 host |
| 聊天走 **DSH 会话** | 会话能带工具、带长期身份；回合失败就这一轮不说话，不再回退「把模型文本直接发出去」 |
| 表情/历史/搜索做成 **agent 工具** | 不把整库塞进 system prompt，省上下文 |

### 1.1 仓库结构

```
dsh-QQntFishbowl/
├── index.js            插件入口：HTTP 路由、账号识别与目录切换、3 个宿主工具
├── client.js           设置页（浏览器半）：四个标签页，只发同源 fetch
├── cordis.patch.yml    bundle 补丁（把本包注册成 profile 插件）
├── package.json        包名 dsh-QQntFishbowl、dsh.bundle / dsh.client 声明
├── lib/
│   ├── engine.js       参与模型、长回合、表情、任务、搜索、限额
│   ├── session.js      DSH 会话桥接 + 14 个 agent 工具
│   ├── store.js        配置/状态/转写/轮次索引/摘要/表情库
│   ├── qqnt.js         驱动进程管理、轮询、去重、尾部对齐
│   ├── account.js      账号识别、settings 绑定、目录迁移
│   ├── sticker-sync.js 表情面板扫描与指纹配对
│   ├── holidays.js     节假日（内置表 + 远程同步）
│   ├── quiet.js        静默时段 / 高峰时段判定
│   ├── features.js     可选功能模块发现与加载
│   ├── notebook.js     模型自己的加密小本本（qq_note_*）
│   ├── origpic.js      看图的本地原图查找与指纹匹配
│   ├── tasks.js        任务到点判定（dueRunKey / dateKey）
│   ├── search.js       联网搜索封装（唯一出口）
│   ├── billing.js      DeepSeek 峰谷计费时段
│   ├── context-ttl.js  上下文保留：按保留时长淘汰过期前缀（空标记 + 配平截断）
│   ├── identity.js     项目名称、包名、数据目录、接口/会话/工具前缀的唯一常量源
│   ├── migrate.js      旧数据目录、DSH 会话、分区与账号映射的一次性迁移
│   ├── quote.js        引用规范化、引用原文/回复分段格式与上下文附注
│   ├── mentions.js     qq_say 的 @昵称/@{含空格昵称} 解析与转义
│   └── util.js         文本切分、JSON 回复还原、杂项
├── resources/
│   └── qqnt-driver.ps1 常驻驱动：UI Automation 读 + Win32 窗口消息写
├── tests/              83 个 *-test.mjs（单测，不依赖 QQ/DSH）
├── tools/
│   ├── run-tests.mjs   全量跑分器
│   └── probes/         早期手工探针（已过期，仅供考古）
├── docs/               DETAIL.md / TESTING.md / CHANGELOG.md / SESSION-MIGRATION.md / UI-PROFILE-PLAN.md（最终待实施方案，含版本实施记录）
├── locale/             插件元数据（zh/en 的标题与描述）
└── icon.svg
```

---

## 2. 一条消息的完整链路

```
驱动 read → qqnt.js 去重 → engine.handleMessage
   ├── decide()                     ← 总开关/权限/静默/高峰/非文本/阶段闸门
   ├── 命中安静关键词 → muteChat()   ← 当场收声，安静 N 分钟
   ├── 进轮次窗口 → noteInbound()    ← 收件箱，等 qq_wait_for_messages 取走
   └── 需要唤醒 → queueWave()        ← 观望停顿（默认 8 秒）
          └── engage() → startTurn()
                 ├── collectImages() / describeImages()   ← 有图先看图
                 ├── wakePacket()                        ← 状态块 + 纪律
                 ├── session.ask()                       ← DSH 会话执行一个 turn
                 │      ├── qq_say（发言，立即发）
                 │      ├── qq_wait_for_messages（继续听）
                 │      ├── qq_sleep（退场，需观望次数达标或一次等待超时）
                 │      └── qq_sticker_* / qq_search / qq_history_* / qq_note_*（按需）
                 └── 收尾：closeEpisode() → 轮次索引 + 异步摘要
```

三条固定纪律：

1. **模型输出正文不会自动发到 QQ**——发言只能通过 `qq_say`（2.6.8 删掉"兜底直发"，3.0.3 又把一次性回复 `reply()` 整段删除：回合自己失败就这一轮不说话）。
2. **一轮的边界**是「唤醒 → 说到静默」，不是一问一答。
3. **记忆系统开启时，每条入站/出站消息都会写转写**（`chats/<会话>.jsonl`），这是记忆与排障的唯一事实来源；关闭记忆系统后 `transcriptRow` 直接返回空串，不写转写。

---

## 3. 读消息：UIA 与尾部对齐

### 3.1 从窗口里读出来的结构

| 元素 | class | 拿到什么 |
|---|---|---|
| 会话窗口 | `Chrome_WidgetWin_1` | 标题（`X等N个会话`）、尺寸、DPI |
| 消息列表 | `Pane '消息列表'` → `ml-container` | 每行一个 `Group message` |
| 发送人 | `Group avatar-span`（叶子） | 群聊里是显示名；**私聊里是空串** |
| 正文 | `msg-content-container` | 文本、图片占位、表情 |
| 引用卡片 | `reply-element*`（与正文同在一个 `message` 内） | 引用发送者、被引用摘要、类型；引用图片另带自己的 `rect`；是否自己发出（`self`） |
| 文件卡 | `file-message--content` | 文件名 + 大小 + 缩略图（`Image`） |
| 编辑器 | `ProseMirror ExEditor-qq-msg-editor` | 输入框（可读回以验证打没打进去） |

### 3.2 尾部对齐（为什么不会漏消息）

轮询模式是「重读整个可见列表，和上一轮比」。QQ 会重排（撤回、图片从占位符变成缩略图、新行名字后渲染），
所以不能简单按行数差判新消息。`alignTail(cur, prevRow)` 分四层：

1. **精确对齐**：从尾部找最长重叠（≥3 行），`shift` 就是新消息数；
2. **锚点兜底**：用 multiset 消耗上一轮的行，找到第一行"还认得出来"的位置当锚点，
   锚点之前的行（≤20）当作补发，日志 `消息列表形状变了，按认得出来的行补发 N 条`；
3. **先不动**：两轮都认不出且还有机会（`reshapeChances`），保留旧基线、下一轮再试；
4. **重取基线**：连续两轮认不出才重置，日志 `消息列表变化过大，已重新取基线`。

窗口短暂消失（切会话、QQ 在重绘）时用 `resetBaseline({ keepTail: this.primed })`，不清空已读基线。

### 3.3 去重指纹

指纹里**不放显示时间**（QQ 会重排），由「发送人 + 是否自己 + 正文（无文本时记 `[无文本]`）」组成；
有引用时再追加 `|引用:发送者|是否自己|类型|摘要`，因此正文相同但引用不同的两条回复不会被误当重复。当前去重依靠尾部对齐与 `prevTail`；历史常量 `MAX_SEEN = 2000` 已没有调用路径。
同一账号手机端发出去的消息会在 UI 里显示成"自己发的"，也要过滤。

### 3.4 引用原文与本次回复拆分

- QQ 把被引用对象画在同一个 `message` 气泡里的 `reply-element*`。`Get-Timeline` 先收集这棵子树的 RuntimeId；
  正文的外层扫描和 `msg-content-container` 内层扫描都会跳过它们，所以被引用文字不会再混进本次正文，引用缩略图
  也不会成为本次消息的 `rect` 或把整条 `kind` 提升为 `image`。自己的消息附带的大图仍按原逻辑读取。
- 解析引用时：第一个 `Text` 是原消息发送者，后面的 `Text` 是被引用摘要（图片开关的 `true`/`false` 文本会跳过）。
  引用表情折算成 `sticker` + `[表情]`；引用图片（≥24×24）折算成 `image` + `[图片]`、另记引用自己的 `rect`；
  引用文件卡（`file-message*`）折算成 `file`，保留文件名/大小文字，文件优先于其中缩略图的类型。驱动返回
  `quote: { sender, text, kind, rect, self } | null`；`rect` 只对图片引用给出，`self` 表示引用的是不是自己发的。
- `lib/quote.js` 是唯一规范化层：空白折叠、sender ≤80 字、text ≤400 字、空摘要按 kind 补 `[图片]`/`[表情]`/`[文件]`；
  `rect` 只保留有效的四元组，`self` 只认布尔真值。`quoteIsSelf()` 以 `self` 为准，也兼容 `sender` 等于设置页人设名；
  `extractMentions()` 用「已知昵称最长优先 + 通用 @token 兜底」提取原文/回复中的 @目标（最多 12 个）。
- 提示词中引用**原文在前、本次回复在后**：`formatQuote()` 生成
  `【引用原文】来自 [你（]发送者[）][（群聊「…」/私聊「…」）]…`（文本/图片/表情/文件带不同说明，原文 @目标另起一行
  `（原文@目标：@…）`）；`withQuote()` 再接 `【回复】…`。回复本身是文件时写
  `【回复】发送者 用文件回复了上面的消息：`，注明这是回复者的文件、不是引用原文里的文件，并列出该文件的 @目标
  或公开群文件说明；引用原文和回复各自是文件时不会混在一起。
- 看图：普通图片仍走 `inboundImageNote(msg)`；如果引用的是**别人**发的大图且有 `quote.rect`，
  `inboundQuoteImageNote(msg)` 只截取引用自己的 rect 交给视觉模型，描述放进 `【引用原文里的图】…`；
  `quoteIsSelf` 为真（引用自己的图）时**不重看**，只标注模型无法查看被引用原图。有引用时，本次回复自己的图片
  仍作为 `【这条回复里的图】…` 附在回复后；引用缩略图不会拿当前消息的 rect/y 兜底。
- 引用随上下文、转写、轮次摘要和搜索；引用原文本身不参与关键词/名字/问题判定、安静关键词或表情收集。若被引用的原消息是机器人自己发出的（`quoteIsSelf()`）且 `talk.atMention`（设置页「被 @ 或引用时叫醒」）开启，则即使本条正文没有 @/关键词/名字也按被叫到直接唤醒（`decide().direct`），观望计时走 `onMentionObserveMs`；这种引用没有正文也允许通过无文本守卫，关闭开关后不生效。转写存 `quote` 对象（含 rect/self）；
  唤醒包【刚才这条】、最近 6 条切片、收件箱、`qq_wait_for_messages` 与 `qq_history_episode` 都用同一 `withQuote()`
  结构；`qq_wait_for_messages` 的 `newMessages[]` 还额外返回 `quote` 与 `picture`（引用图或本次图片任一存在时为 true）。
  历史搜索也匹配引用原文。
- 三个带引用的工具输出（`qq_wait_for_messages.newMessages[]`、`qq_history_episode.rows[]`、`qq_history_search.hits[]`）
  共用 `lib/session.js` 的 `TOOL_QUOTE_SCHEMA`：无引用或引用图取不到位置时确实返回 `null`，因此 schema 用 DSH
  校验子集支持的 `oneOf: [{ type: 'object', … }, { type: 'null' }]` 表示 `quote` 和 `quote.rect` 可空（DSH 不支持
  `type` 数组；只写 `type: 'object'` 会让普通新消息的等待结果在 DSH 输出校验阶段报
  `"...quote" must be an object`）。该三处工具必须继续共用此 schema，并保留 `quote:null` / `rect:null` 的回归测试。

---

## 4. 发言：打字、三件工具、长回合

### 4.1 怎么把字打进去

1. 如果当前系统前台是其它程序，先向 QQ 主窗口发送 `WM_ACTIVATE(WA_ACTIVE)` 让 Chromium 为输入框建立内部焦点（不调用 `SetForegroundWindow`，不切换系统前台）；随后向渲染窗口（`Chrome_RenderWidgetHostHWND`）发 `WM_MOUSEMOVE / LBUTTONDOWN / LBUTTONUP` 定位光标。发送流程结束时在 `finally` 中发 `WM_ACTIVATE(WA_INACTIVE)` 归还临时焦点，失败路径也会释放；
2. 文本按 **GBK 字节**逐个 `WM_CHAR`（UTF-16 直接发会变乱码）；GBK 编不出的字符（`・`、emoji）按 .NET `Encoding.GetEncoding(936).GetBytes()` 的默认回退变成 `?`，没有近似字映射——为什么不做剪贴板/前台/IME 兜底，见 `docs/ENCODING-NOTES.md`。3.5.42 起先用同一个 `ConvertTo-GbkRoundTrip()` 把整条原始文本转成实际会输入的 CP936 文本，再据此构造 `expected` 与回读比较；否则等长的 emoji 替换（原文 13 字、实际也 13 字，但 emoji 已变 `?`）会在回车前被误报为 `input_unverified` 并撤回；
3. **自动清旧稿**：点击输入框后若发现旧内容，先 `Ctrl+End` 到草稿末尾、逐次 `Backspace` 清空（`Backspace` 会把 @ 提及 chip 整个删除；文字长度只是上限，不是精确次数），回读确认为空再继续；清不掉返回 `draft_clear_failed` 且不按回车、不输入新内容。这里按用户选择改为“一律自动清空后发送”，旧版本 `editor_has_draft` 拒绝文字发送的保护不再使用；表情 `flush` 仍保留自己的草稿保护；
4. **真实 @ 提及**：`lib/mentions.js` 的 `parseOutgoingText()` 把正文拆成 `text` / `mention` 片段：`@昵称` 遇空白、`@` 或常见中英文标点结束，含空格/标点可写 `@{昵称}`，`\@` 为字面量，ASCII 邮箱不误判。`lib/qqnt.js` 发送 `text` 同时带上 `parts`。驱动逐段输入，遇 mention 输入 `@name` 唤出 `editor-at-panel`，按可见名字**完全一致**定位候选 `editor-at-panel__item`：首项默认高亮，用键盘 Down 移到目标位置，重新确认候选列表仍存在且同名后再用 Enter 选择，并确认输入框出现 `editor-el__at` chip；新版 NTQQ 在其它程序占据系统前台时会忽略对候选的窗口消息鼠标点击，因此候选只用键盘选择。无匹配/候选变化/插入失败会撤回本次输入并返回 `mention_not_found` / `mention_not_inserted` / `mention_unverified`。表情 chip 与正文一起回读，文本与所有 chip 顺序都一致才算 `inputVerified`；
5. 发送前回读输入框，与实际发送的 GBK 规范化文本核对；最后一次复核目标窗口和编辑框内容后 `WM_KEYDOWN / WM_KEYUP VK_RETURN` 发送；文本发送后按时间线证据区分已确认/已提交未确认，未确认不重发。含 emoji 等内容时 `encodeReplaced` 与警告照常保留：实际显示 `?` 是 GBK 输入的已知限制，不再把它误判为“未打进去”。表情发送另看时间线确认并只等不重发，见 §7.5。

6. **单条多行与清稿的线程内 Ctrl**：`sayMessageParts()` 逐行整理横向空白但保留 `\n`（CRLF/CR→LF），一条字符串仍对应一次发送，不按行拆气泡。驱动按 LF 分段：普通行仍用 `WM_CHAR`；段间调用 `Send-EditorLineBreak()`，先记输入框原有 `ProseMirror-trailingBreak` 数，通过 `Send-ThreadKeyChord($render, 0x11, 0x0D)` 向渲染窗口发 Ctrl 与 Enter 的窗口键消息，确认 trailingBreak 数量增加才继续下一行，空行也保留。该 helper 用 `AttachThreadInput` 将驱动线程附着到 QQ 渲染 GUI 线程，`GetKeyboardState` 保存状态，`SetKeyboardState` 只在这两个线程共享的键盘状态中设置 Ctrl 位，按键完成后在 `finally` 恢复原状态并解除附着；不调用全局 `keybd_event` / `GetAsyncKeyState`，因此不改系统 Ctrl、不切换前台。清旧稿的 `Send-CtrlEnd()` 使用同一 helper 的 Ctrl+End。修饰键与主键（例如其它编辑器的 Shift+Enter）是参数；NTQQ 9.9.38 的换行手势当前仍为 Ctrl+Enter。@ 后只跳过字面空格或 Tab，不再把换行当空白吞掉。Ctrl+Enter 若意外提前提交，回执 `linebreak_submitted` 按 `uncertain` 报告、不重发；没有生效则清稿并返回 `linebreak_failed`，输入变化返回 `linebreak_changed`。

`Click-ScreenPoint` 一律用 `ScreenToClient(renderer)` 换算坐标，40ms 间隔单击——**单击不会变成双击**；
如果看到面板"开了又关"，先找有没有循环在反复 open/close。

### 4.2 三件工具

| 工具 | 参数 | 语义 |
|---|---|---|
| `qq_say` | `{messages: string[], gapMs?}` | 默认只发一条；确实要补充时才传多条（条数上限按设置页「一次发言最多几条」，默认 3），按间隔逐条发；一条里不要塞多句。一条字符串里的 `\n` 会在同一个 QQ 气泡里保留为多行（含空行），不会按行拆条；需要多个气泡才传多个数组元素。模型偶尔把数组参数写成 JSON 字符串（`"[\"a\",\"b\"]"`）或套一层数组：`parseMessageList()` 先严格解析（像 JSON 就必须解出文字，能修补就修补），修补不了这一轮就**不发**并返回错误让模型重发，方括号和引号绝不进群。正文可用 `@昵称` / `@{含空格昵称}` 触发真实 @（`\@` 转义）；发送前自动清空输入框残留草稿，`draftCleared` 记录是否清过，候选找不到时返回 `mention_not_found` 并撤回本次输入 |
| `qq_wait_for_messages` | `{purpose:'reply'\|'messages', timeoutMs?, quietMs?, minNew?}` | 在同一个 turn 里听新消息，并返回当前观望次数和退场许可；`reply` 等对方接话，`messages` 继续在场观察 |
| `qq_sleep` | `{reason?}` | 退场。同一次长回合里，每次等待返回新消息但模型判断不接，累计一次不接话观望；达到设置里的「不接话观望次数」（`talk.noActionLimit`，默认 3）即可退场。某次等待超时仍没人说话也可退场；成功 `qq_say` 清零观望，空超时许可会在新消息到来后失效。对方明确说晚安/拜拜、插件请求退场时可直接退场。`talk.preSleepWaitMs`/`privateQuietMs` 只是静默自动沉睡的兜底阈值，不再是 `qq_sleep` 的等待门槛。 |

等待返回的关键字段：`arrived / quiet / speakerLikelyDone / lastMessageUnfinished / timedOut / waitedMs /
newMessages[] / readThroughSeq / unreadCount / observationCount / observationLimit / sleepReady`。
`speakerLikelyDone` 只看「有新消息且最后一条之后已安静满 `quietMs`」，与标点无关。`lastMessageUnfinished` 才用标点粗判最后一句是否没说完（以 `，,、….` / `？?` / `吗/呢/吧` 结尾且长度 > 3），用来决定「要不要再等等」；两者含义不要对调。

### 4.3 唤醒包（turn 开头注入的状态块）

```
【唤醒】时间 + 会话
【为什么醒】被 @ / 命中关键词 / 接上一轮 / 群里有人提问 / 随机唤醒
【刚才这条】发送人 + 正文（有图就带画面描述）
【状态】阶段、未读条数、这轮已经说了几句
【在场】最近发言的人
【群里最近几条】（私聊为【最近几条】）最近 6 条切片 + 注记「切片不是全部记忆，被问记得什么时按会话历史回答」
```

有引用回复时，`【刚才这条】` 和最近几条切片会先放 `【引用原文】…`，再另起一行 `【回复】…`；
引用原文里的图片描述在 `【引用原文里的图】…`，本次回复所带的图片在 `【这条回复里的图】…`。引用原文里的文字
不参与关键词/名字等唤醒判据，也不扩大普通附件的识别范围；例外是引用机器人自己发出的消息会按被叫到直接唤醒（见 §3.4，受 `talk.atMention` 控制）。

唤醒包只放**动态现场信息**；固定的说话、退场、表达与表情包原则放在会话头的 `FIXED_RULES`
（`personaSetup` 追加到 system prompt 尾部，用户改不掉），每轮请求的前缀因此稳定，也避免同一套规则在上下文里反复出现。

系统注入在 DSH 系统提示里独占 `dsh-QQntFishbowl-persona` 一节（order 900）。节内顺序固定为：
`header`（`persona.systemPrompt`，为空时用默认三行【身份】【禁止】【风格】）→ 换行 → 人设正文 → 空行 → `FIXED_RULES`；
没有额外分隔符。节文本由 DSH 先 trim；DSH 按 order 升序（同 order 按名称）排列各节，本插件的节位于
DSH 自身系统节（order 0/200/300/500/600/800）之后、`ui:deliverable-file-references`（990）之前。
每个节是一个独立 text block，适配器把多个 system 文本块（以及相邻 system 文本）用空行（`\n\n`）连接。
设置页通过 `GET /prompt/system` 用同一套 `describePromptInjection()` 展示实际生效文本、固定规则和工具策略。

唤醒包是「这一轮开场要看到的东西」，不是它的全部记忆：同一个 QQ 会话始终对应同一个 DSH 会话
（`dsh-QQntFishbowl-p-…`），所以**同一段对话里的前几轮仍在上下文里**；但上下文有上限，越早的内容越可能被压缩或
丢弃，跨天或重置会话之后就只能靠 `.idx.json` 的每轮摘要（`qq_history_index`）与检索
（`qq_history_search`）按需取回。

### 4.4 长回合

- 一个 turn 可以很长：设计上只由 `qq_sleep` 退场结束；插件侧 `SessionChat` 保留 2.5 小时兜底（`MAX_TURN_MS = 2.5 * 3600_000`，防宿主异常时无限等待），它不是聊天节奏设置。
- **投递前先等空闲**：`SessionChat.ask()` 先 `waitForIdle()`（最多 60 秒）。上一回合还在跑就等它收尾，绝不把唤醒包塞进 DSH 的「下一回合」队列——2026-12-12 11:16:44 的接话错位就是包在队列里等了 9 分钟、投递时内容已经过期。
- **超时即中止**：插件侧 `等待会话回合超时` 之后会尽力 `abort()` 并再等 30 秒，让宿主里的回合真的停下来，而不是只清掉插件自己的 busy 锁。
- **过期包不投递**：唤醒包带 `packetAt`，超过 90 秒就丢弃，插件记 `唤醒包已经过期…`，2 秒后用当时最新的一条消息重新唤醒。
- 回合内**不重新唤醒**：`qq_wait_for_messages` 一直听，听到就 `qq_say`，不想说就等下一次（回合结束后残留的退场请求会被清掉，不会再让等待一秒弹回）。
- 模型只输出文本、没调 `qq_say` → **什么都不发**，记 `模型只写了文本、没调 qq_say，这一轮不发：…`。
- 模型一句话没说也没调工具 → 记「没接话」收尾。

---

## 5. 参与模型：沉睡、观望、参与

```
沉睡 sleep
  │ tickChats 每 20 秒检查：群聊静默 preSleepWaitMs（默认 3 分钟），
  │ 私聊静默 privateQuietMs（默认 2 分钟）→ phase='sleep'、rounds=0、closeEpisode('静默')
  ▼
闸门判定 decide()（顺序见下）→ 放行则 queueWave()
  │ not inRound 时 phase='observe'、rounds=0；等 observeMs（默认 8 秒），
  │ direct 则用 onMentionObserveMs（默认 1.5 秒）；期间同人补一句会重置等待
  ▼
engage() 开长回合，调一次模型
  ├─ 模型调用了 qq_say（有发言）→ engage，engageUntil=now+engageWindowMs（默认 120 秒）
  │    成功发言清零同回合观望；窗口内新消息直接按“接上一轮”放行，过期后重新 decide()
  ├─ 模型调用 qq_wait_for_messages 并看到新消息 → observations+1；达到 noActionLimit（默认 3）→ sleepReady
  ├─ 某次等待超时仍没人说话 → 记下当时 seq，sleepReady；来了新消息则许可失效
  └─ 模型主动调用 qq_sleep（晚安/插件请求可免待）→ 正常退场；不调用则回合不会自动判定完整退场
```

`talk.noActionLimit` 仍沿用原字段名，但现在是同一长回合内的「不接话观望次数」：不是跨唤醒累计，也不会在达到次数后自动睡。只有模型判断不接并调用 `qq_sleep` 才正常退场；`tickChats` 的 `preSleepWaitMs`/`privateQuietMs` 静默兜底仍保留，与观望门控是两回事。

`chat.rounds` 只在发言时自增并截到 `talk.maxRounds`，同时刷新 `engageUntil`；当前没有「说够 N 次结束」或「窗口过期立即回观望」的分支。真正结束靠 `qq_sleep` 退场或 `tickChats` 的静默转 sleep；窗口过期后若再收到消息，`queueWave()` 会因已不在 engage 而把 phase 置回 observe。

闸门顺序（`decide()`）：

```
总开关 → 白名单/发言人黑名单 → 安静期 → 静默时段 → 高峰 → 无文本守卫（无正文且非引用机器人本人则拒）
      → 测试窗口（直接回）→ engage 窗口内接上一轮 → 观望中同人补句 → 上次对话人续接
      → direct（@ / 引用机器人本人 / 关键词 / 名字）→ 私聊（直接醒，与概率无关）
      → 沉睡冷却 → 唤醒频率上限（每 X 分钟最多 Y 次）→ 提问 → 随机唤醒（wakeProbability）→ 软拒（沉睡/观望）
```

补充行为：

- **`decide()` 放行只保证进入唤醒流程，不保证发言**：@、引用机器人本人的消息（需 `talk.atMention` 开）、叫名字、命中关键词这四类 `direct` 与私聊都在沉睡冷却和唤醒限额之前直接返回 `reply:true`；提问和随机唤醒必须过了冷却/限额才会轮到。放行后进入 `queueWave()`，模型仍可只观察不调用 `qq_say`（什么都不输出＝不说话）；
- **唤醒频率上限**：`talk.wakeWindowMinutes` / `talk.maxWakePerWindow` 是每个会话各自计算的滑动窗口，默认每 1 分钟最多 1 次；`sanitizeConfig` 把分钟数夹到 1–1440、次数夹到 1–600。上文 `direct` 直接唤醒不占名额；提问、随机唤醒、主动找话等普通唤醒通过后记录一次。旧字段 `maxWakePerMinute` / `maxWakePerHour` 已移除，读到旧配置时使用新的默认值。**窗口计数只保存在进程内，插件重载或账号切回会重置当前窗口计数**，不跨重启保留。
- **计数只在当前进程保留**：唤醒频率的滑动窗口计数不落盘；插件重载或账号切回会重置当前窗口计数。
- **主动找话计时器会立即重排**：设置页保存后，`proactive.enabled`、总开关或 `checkMinMs` / `checkMaxMs` 有变化时立即停旧循环并按新间隔重排；旧 epoch 已排队或已到点的回调不会再执行或重排，不会覆盖新计时器。
- **同一轮补一句**：观望中同一人很快又说话 → 直接并进这一轮一起回（不被"观望"挡掉）；
- **同一人接着说**：上一句是我回的、对方在 120 秒内接着讲 → 视为继续对话；
- **回合开着**：新消息一律进收件箱（硬拦截除外），不会出现"回合开着却显示观望中没回"。
- **收件箱与日志按入站顺序**：收件箱条目带消息的 `seq`，`noteInbound()` 插入后按 `seq` 升序（无序号旧数据排末尾）；轮次进行中先写「收」日志，再异步读图。这样即使后到的图片先识别完，日志、收件箱、`qq_wait_for_messages.newMessages` 的正文顺序也与群聊一致。

---

## 6. 看图

五种"像图的东西"：

| 形态 | 识别方式 | 截图区域 |
|---|---|---|
| 直接发的图片 | 消息行有图片元素 | 该图片元素的 rect |
| **文字 + 图片同一条** | 气泡里量到了图片矩形（驱动把 `kind` 从 `text` 升级成 `image`，文字原样保留） | 该图片元素的 rect |
| 以**文件**形式发的图片 | `file-message--content` + `Image`(≥120×90) | 缩略图 rect |
| 非图片文件 | 同上但无匹配图片元素 | 不截图，正文为「文件名 大小」 |
| 收藏表情 | `face-element` / 表情消息 | 走表情库那套，不进看图 |

流程：`collectImages()`（rect 缺失就问驱动 `imageat {y, waitMs}`，按 Y 匹配那一行，最多等 4 秒）
→ `PrintWindow(flag=2)` 截图 → `attachments.saveImage()` 登记 → 视觉模型描述（≤400 字）
→ 描述塞进这一轮的上下文。

**原图优先**（`auto.preferOriginalImage`，默认开）：截图之前先试 `collectOriginal()`——
在 `Tencent Files\<号>\nt_qq\nt_data\Pic\<YYYY-MM>\Ori` 和同月 `Thumb` 两个目录里合并扫描（去重）：
时间窗 10 分钟、最多取最近 50 个文件、单个 ≤5 MB。**所有候选都走内容指纹**，没有「文件名 md5 对上就直接信任」的捷径；
相似度需 ≤60、领先第二名 ≥12 且宽高比偏差 ≤5% 才算命中。命中就把原图读到内存、按长边 2048 缩放、交给视觉模型，
截屏整个跳过。
**只读**：不写、不复制、不改缓存文件；缓存缺失或指纹都不对时，无副作用地回退到截屏。

- 回合进行中收到的图走 `inboundImageNote()`：按 `messageId` 缓存，同一张只截一次、只描述一次；
- **不复用旧区域**：rect 为 0×0 就丢弃，绝不拿上一张图的坐标；
- 模型不支持图片时跳过看图（`GET /dsh-QQntFishbowl-api/vision` 可以查当前模型支不支持）。

---

## 7. 表情库

### 7.1 图源

QQ 自己的收藏表情目录（只增不减、文件名 = 内容 MD5、全尺寸原图）：

```
%USERPROFILE%\Documents\Tencent Files\<QQ号>\nt_qq\nt_data\Emoji\personal_emoji\Ori
```

> 具体盘符取决于你把「文档」目录放在哪；插件按 `Documents\Tencent Files\<QQ号>\nt_qq` 这个相对结构去找，
> 不写死盘符。

### 7.2 同步：面板说了算

目录只增不减（取消收藏后原图还在），所以**谁在库里由表情面板决定**，目录只提供原图。
「移出库」只是从 `state.stickers.items` 里去掉这条记录：插件不删磁盘文件（QQ 的 `personal_emoji\Ori`
只读不写），也不改 QQ 的任何设置——想找回来，重新收藏那张表情再同步一次即可。

1. 打开面板，`ScrollItemPattern.ScrollIntoView()` 把可见格子逐个扫一遍（驱动注释记为约 38 格，不是固定值；滚轮注入无效，这个有效）；
2. 每个格子算 16×16 均值指纹；
3. 和磁盘原图按指纹配对：严格档 `≤60`，宽松档 `≤110 且领先第二名 ≥20`（`fp-loose:`）；
4. 配不上的旧图丢弃（`dropped`），只在面板里有、没有原图的格子进库为 `panel:<8位指纹>`，并抓一张缩略图存 `panel-thumbs/`；
5. 驱动 `Get-AllStickerCells` 滚过整个收藏面板，逐格记录可用指纹数 `usable`，抓取或指纹失败的格子计入 `partial`（`max(0, cells - usable)`）。`lib/sticker-sync.js` 仅在 `panel > 0 && partial === 0 && usable > 0` 时把扫描视为权威并允许按面板删减；`usable=0`、扫描不完整或失败时保留旧库、退回原图目录补建并记 `warn`，不会把没扫到的收藏删掉。

### 7.3 建库

`describeStickers()` 用视觉模型产出 `desc / mood / tags / contexts`（中文短语），可手动改（含义表）。

### 7.4 挑选与发送

- 给会话注册 `qq_sticker_list {query?, limit?}` 与 `qq_sticker_send {id?, title?}`；
- **发不发由模型按语境自己决定**：没有概率闸门、没有点名强制、没有冷却、没有每小时限制、没有严肃词表；
- 设置页提供「发表情包」开关，并限制「一轮最多发几张」（`maxPerTurn`，默认 5，1–8），超了服务端拒绝并提示；
- 收藏同样由模型自行决定（`qq_sticker_collect`），没有独立开关与次数限制。
- 收藏：`qq_sticker_collect` 走 QQ 右键菜单「添加到表情」（主窗口里的 DOM 菜单）。**全程后台**：菜单项用窗口消息点击（`WM_LBUTTONDOWN/UP`）而不是 UIA `Invoke()`；右键前给主窗口临时加 `WS_EX_NOACTIVATE`，收藏结束（成功、失败、找不到菜单项）都会立刻还原。真机实测 03:58 那次面板 36 → 37、耗时 30 秒、前台窗口一次都没变；对照组不加 `WS_EX_NOACTIVATE` 时 QQ 会被抢到前台约 10.7 秒。点不动菜单项时如实失败，**不退回 Invoke**（否则「全程后台」会被一次暗地里的前置污染）。只收别人发的图片消息；**没有独立开关、没有次数/间隔闸门**（模型自己决定），失败按原因冷却（菜单里没这一项 10 分钟 / 其它 60 秒）。**判成功以「我的收藏」面板为准**：QQ 写盘很懒（实测 5 秒到数分钟不等），所以点完不等文件，直接扫面板与库比对，面板多出一张才算成功；比对按哈希 + 16×16 指纹双重判断（面板条目学会含义后哈希会从 `panel:<key>` 变成 md5，只比哈希会把同一张误判成新增）。成功后自动同步表情库并识别含义，结果里带 `desc`。

### 7.5 发送要验证

点面板格子 ≠ 一定发出。`sendSticker()` 的做法：记录发消息前的图片条数 → 点格子 → 最多等 6 秒看时间线有没有新图片 →
点击一旦确认（驱动返回 ok）就**只等、不重发**，看不到只记 warn（图渲染慢也不会连发两张）；只有驱动明确报错（面板没点出去）才重试一次。

---

## 8. 定时任务

- 调度：20 秒一次 tick，`dueRunKey()` 判断"这一档到点没跑过"，补跑窗口 1 小时；
- **先占坑再跑**：`claimTaskRun()` 在跑之前就写 `lastRunKey`，`runningTasks` 挡并发，失败才放开坑位
  （2.6.41 之前是跑完才写，一次任务二十几秒会被下一个 tick 再跑一遍，造成播报两遍）；
- **不排队**：任务走直连模型（`preferDirect: true`，2.6.15 起刻意如此），不抢聊天会话的锁，也不占
  聊天回合的额度；有人正在长回合时会记一条 `定时任务「X」插队执行`。代价是这条播报**不进** DSH 会话
  的上下文——之后在聊天里问「早上那个天气你说啥了」它不一定记得，这是换「不排队」付出的价钱。
- **只发当前会话**：任务没有可用的 `target` 字段，也不会临时切会话；要发给另一个会话需先在 QQ 里切换。`taskBlocker` 要求当前已有打开的会话，`qqnt.js` 目标不一致时会直接报错；
- **条数与格式完全由任务内容决定**：插件不再追加「只发一条 / 整条消息预算 / 口语化 / 不要 Markdown」这类规则；正文按行拆成多条（每行一条），也不按字数截断（`task.maxChars` 只留在配置里，不再生效）；
- **手动跑**：`POST /dsh-QQntFishbowl-api/tasks/run` 只记 `lastManualAt`、**不占**当天槽位；15 分钟内手动发过则跳过这一档；
- 误占自愈：`lastRunAt` 比该档计划时间（`slotAt`）早 90 分钟以上时，判定为手动跑误占并自动作废该档。
- **表情包由任务内容决定**：任务内容没提表情就不发；提了但没写哪张，就按会话语境挑一张、并避开最近 30 分钟发过的；写了「表情：摸鱼」「发个小狗表情」这类指定词，就按「标题完全一致 → 标题前缀 → 标题/标签包含」的固定顺序挑（不再带随机数，同一任务每次挑到的都是同张），搜不到再回退语境挑并记一条 warn。
- **提示词只有人设 + 任务内容**：任务直连时系统提示只放 `persona.prompt`；`taskPrompt()` 只拼任务内容本身，外加检索结果（天气/资讯/通用三种提炼提示）与「带表情包」这类工具/数据注入。`buildSystemPrompt()` 里给聊天用的「默认只发一条、不要 Markdown」等规则不再进入任务链路。

搜索词就是任务内容本身（清洗掉寒暄与动词），不按类型拼模板、不带硬编码城市。

**什么时候才联网**：`taskWantsWeather()` / `taskWantsNews()` / `taskWantsLookup()` 三个正则决定，
命中才搜、不命中就只发话——所以「每天发一句早安」不会去搜，「示例市今天天气」「今天有什么热点」
「查一下 4060 多少钱」才会。关键词大致三组：天气（天气/气温/预报/带伞/几度…）、资讯（热点/热搜/
新闻/资讯/头条…）、查询（查一下/最新/实时/行情/比分/股价/汇率/机票/门票…）。任务里提到别的话题
（比如「提醒我明天开会」）不会触发搜索。

---

## 9. 发送人识别与聊天记录

### 9.1 识别

- 群里发送人来自 `avatar-span` 的 UIA Name；**私聊里对方头像 Name 是空串**，所以私聊直接用会话名 + 已知 uin 兜底；
- 群聊里遇到陌生名字 → 后台点一次头像 → 读资料卡拿 QQ 号（约 0.8 秒，不抢前台，卡片开着时要排除「资料卡」窗口）；
- 名字比较做归一化（去空白/零宽字符/NBSP/NFKC），避免一个尾空格就判成陌生人；
- 失败分档冷却：临时失败 60 秒后重试，硬失败 10 分钟；
- 点不到（行被刷走）时用消息的 Y 坐标几何兜底，并且**核对卡片昵称**，对不上就报错、绝不记错号。

### 9.2 身份模型

`state.people[uin] = {uin, name, aliases[], firstSeen, lastSeen, chats[]}`，
外加反向索引 `state.names[chatKey][name] = uin`（旧名也指向同一个 uin）。
同名不同人写进 `state.nameConflicts`，这种名字每次都重新解析。

日志口径：`名字(#QQ号)`；改名当次多带原名：`新名字(#100000002, 原名 旧名字)`。

### 9.3 转写与回填

- **记忆系统开启时**，每条消息写一行 JSON 到 `chats/<会话>.jsonl`：`{ts, at, dir, name, uin, kind, text, episode, episodeAt}`；关闭记忆系统后不写转写；
  入站消息有引用时多一个可选的 `quote: { sender, text, kind, rect, self }`（3.5.27 起），旧记录没有这个字段按无引用处理；
- 新拿到 QQ 号时**回填**：该名字且 `uin` 为空的行补号；同一 uin 的老名字改成新名字；
  只改 `uin`/`name` 两个字段，自己发的不动，同名冲突跳过并在群里提一句；
- `chats/<会话>.idx.json` 存每轮 `wakeAt/sleepAt/replies/speakers/reason/ending/empty`（+ 摘要字段）。
  `ending` 取 `sleep`（`qq_sleep` 正常退场）、`silence`（静默补收）、`interrupt`（重启/异常/2.5 小时兜底）、`no-reply`（醒了没说话）；只有 `sleep` 算正常退场，其余在检索结果里标「未正常退场」。

---

## 10. 轮次与轻量记忆

### 10.1 轮次（episode）

「一轮」= 一次「唤醒 → 说到静默」。索引里每轮一个对象：

```jsonc
"97": {
  "wakeAt": 1795890000000, "sleepAt": 1795890600000, "reason": "静默",
  "replies": 2, "speakers": ["测试号", "示例好友"], "ending": "silence", "empty": false,
  "summary": "测试号催大家收尾…示例好友说了句「鱼鱼house」。",
  "summaryAt": 1795890612345, "summaryModel": "deepseek-account/deepseek-flash",
  "summaryTruncated": false, "summaryRows": 6, "summaryError": ""
}
```

### 10.2 轻量记忆

- 触发：`closeEpisode()` 之后异步跑（不挡回合）；
- 通道：直连 `complete()`，**不进** QQ 会话（避免把"总结"塞进聊天上下文）；
- 输入：该轮原文（含引用原文和回复的拆分块，按 `withQuote()` 排版），最多 60 行 / 3000 字；
- 输出：`{"summary": "…"}`，尽量 100 字以内、硬上限 150（`memory.summaryMaxChars`），截断会标 `summaryTruncated`；
- 跳过：关闭、空轮、已有摘要（幂等）、每小时超 `summaryMaxPerHour`；
- 回填：每次收尾顺手补 **最近** `summaryBackfill`（默认 2）轮空白摘要；也可 `POST /dsh-QQntFishbowl-api/history/summarize`；
- 展示：`qq_history_index` 每行 `｜摘要：…`；`qq_history_search` 命中项下方带「这一轮摘要」；
  **搜索匹配原文（含引用摘要）、不扫描摘要**（工具描述里写明了）。

### 10.3 目录必须能往前翻

只看「最近 N 轮」是不够的：群聊到第 110 轮时，`last=50` 只能给出第 61–110 轮，模型想找「最早的记忆」
就永远看不到 —— 它只能回答「调不到更早的记录」。所以目录工具带上了三种取法：

| 参数 | 作用 |
|---|---|
| `last` | 这次看多少轮（默认 10，最多 50） |
| `before` | 只看这个编号之前的轮次（`before=61` = 第 1–60 轮里最近 N 轮） |
| `from` / `to` | 从区间开头往后取 N 轮（`from: 1` 从最初看起，`from: 61` 接着往后看；`to` 用来卡住上界，如「第 40–45 轮」） |

返回里还带 `total` / `first` / `latest`，渲染开头写「共 110 轮（第 1–110 轮），这次显示第 61–110 轮」，
并在还能往前翻时补一句「想看更早的：再调一次，`before=61`」。渲染的每行时间是 `MM-DD HH:MM`——
只写 `HH:MM` 的话，六天前的记录和今天看起来一模一样。

---

### 10.4 上下文保留（TTL）

DSH 会话的上下文会随聊天无限增长。`lib/context-ttl.js` 在插件 ctx 上挂全局 `session/event` 监听：
每天到 `scheduleTime`（本地时间，默认 04:00）后，只对「插件当前正在使用的那个会话」（`dsh-QQntFishbowl-` 前缀且与
`activeSessionInfo().sessionId` 相同）在新一轮的第一个 step（`step/start`，`step=1`）执行一次清理：
把可见面上早于 `now - retentionHours` 的**连续前缀**替换成一条**空 content 的 developer 消息**。

- 到点时会话空闲 → 下一次发消息时清理；到点时会话正在使用 → 等这一轮结束、下一轮第一个 step 再清理；
- 每个会话每个触发时刻最多执行一次。已执行记录持久化在当前账号的状态 `contextTtlRuns`（`scheduleTime` 归一为 `HH:MM`，`baseline` 是建立记录时的触发时刻，`sessions` 按会话 ID 记住最后执行到的触发时刻）。插件重载、重启或切换账号再切回，都不会把同一触发时刻的清理重跑一遍；状态保存失败只记警告，不影响本轮清理或模型请求；
- 首次使用（还没有这份记录）或改了触发时间时，以当时的最近一个触发时刻为新基线并清空各会话记录，从**下一个**触发时刻开始生效，改时当下不补清；把触发时间改晚时也不会把昨天的新时刻误当成今天已到点。记录里的基线损坏（不是有限数字）时按首次规则自愈并直接返回，不会让清理永久停摆。没有可清理的过期前缀也记为这一时刻已处理；
- 模型看不到任何占位文本：`deriveEventMessage` 对空 content 返回 null，但可见面节点数真的减少；
- `sourceEventSeqs` 必须包含被遮蔽的**全部**节点（DSH 的 replace 校验），所以标记本身就带完整清单；
- 截断点必须让「被移除前缀」的未完成 tool-call 计数配平（不拆 `tool-call` / `tool/result`）；
- 至少保留 `keepMinVisible` 条可见消息（空标记不计入），system 头永不遮蔽；
- 「可见消息」按 DSH `deriveEventMessage` 的派生规则计数：`user/message` 的 `data` 直接是消息对象，空 content 也会派发、计入；非空 `system/message`/`developer/message`/`assistant/message` 计入；`tool/result` 只要带 `data.message` 就计入；空 `system/developer/assistant` 不派发、不计入。
- 透明的空消息节点只包括 content 为空的 `system/message`、`developer/message`、`assistant/message`（本模块写的空 developer 标记、DSH 在 in-history 模式下刷新历史 system 提示留下的空 `system/message`、无输出的空 assistant 消息）：扫描时间时不会因为它们的时间戳而停下，下一次清理会把它们连同过期前缀一起替换掉。空 `user/message` 仍会派发成模型消息，因此按时间正常阻断扫描，不会被当成透明节点跨过；非空的较新 `system/message` 同样按时间阻断扫描；头部 system 始终受保护。

启用条件只有一条：**记忆系统总开关**（`memory.enabled`）。`contextTtl` 本身不再有 `enabled` 字段。
配置：`contextTtl { retentionHours(1-8760，默认 72), keepMinVisible(1-200，默认 6), scheduleTime(HH:MM，默认 04:00) }`。
接口：`GET /dsh-QQntFishbowl-api/context`（配置 + 当前激活会话 + 最近清理）、`POST /dsh-QQntFishbowl-api/context`
（接受 `{ contextTtl: {...} }` / `{ config: {...} }` / 扁平三种写法）。
没有正在使用的会话时全局不生效（`status.lastSkip = '没有正在使用的会话'`）；记忆系统关闭时也不生效（`status.lastSkip = '记忆系统已关闭'`）。

---

## 11. 联网搜索

一个出口，两条调用路径：

| 路径 | 谁触发 | 查询词 |
|---|---|---|
| 定时任务 | `runTask()` → `lookup({kind})` | 任务内容清洗后的主题词 |
| 聊天 | 模型调 `qq_search {query, limit}` | 模型自己总结的用户诉求 |

要点：

- **借登录态**：Harness 的搜索只会用 API Key，除非调用带一个"发起者会话"且该会话走 `deepseek-account`。
  所以搜索前先找到一个**已经存在**的会话，再 `withInitiator(job)` 把搜索包进去；
- **只复用，不新建**：会话是「真的聊过天」才有的东西，为了一次搜索凭空建一个 DSH 会话属于副作用。
  `lookup()` 先查内存里的 `existingAgent(chatKey)` / `anyAgent()`；插件刚重载、还没有任何活 Agent 时
  （典型是重载后第一条定时任务），会调 `resumeForInitiator(chatKey)` **续用磁盘上已登记的会话**
  （`storedFor` 找到的最近会话；不 create、不产生新会话），会话正被 DSH 查看时则临时共用那个活 Agent。
  先用这次任务目标聊天的会话，没有再借任意一个活着的会话——搜索结果与是哪个会话无关，有登录态就行；
- **一个会话都没有时，搜索失败是预期的**：这个聊天从没聊过天、磁盘上也没登记过会话，就没有身份可借，
  搜索会退回 API Key（本机那把是失效的）；这时日志写「没有可借用的会话（磁盘上也没有登记过的会话，不为搜索新建），按预期退回 API Key」，
  任务如实播报「联网查询没成功」，不编造结果。这不属于 bug；
- 日志里能直接看出这次是哪种情况：`借用会话「p:示例好友」的登录态（deepseek-account）`、
  `搜索借身份：已续用磁盘上的会话 …（未新建）` / `没有可借用的会话（磁盘上也没有登记过的会话…）` / `没有会话层可用`；
- 查询词就是内容：去掉括号备注、去掉「再发个表情包」尾巴、去掉寒暄与「播报一下/查查」这类动词，
  剩下原样当查询词；长指令（>60 字或含"格式/逐条/第X条"）改取主题词；
- 结果压成 ≤2400 字（`search.js`），交给模型用一句话讲出来，不甩链接列表；
- 失败会记住 2 分钟冷却（鉴权类错误），避免同一条任务反复白等；显式 `force` 的调用能穿透冷却。

---

## 12. 静默、高峰、节假日与限额

| 机制 | 配置 | 说明 |
|---|---|---|
| 静默时段 | `quiet.slots[]` | 只放用户自定义时段：多时段 + 星期 + 跨零点；命中就完全不回（不随节假日豁免） |
| 高峰静默 | `quiet.peak` | 工作日 09:00–12:00 / 14:00–18:00 内置时段，默认开启且暂停轮询（`enabled:true`、`pausePolling:true`）；`slots[]` 由 `sanitizeConfig` 以内置时段覆盖自定义值 |
| 节假日 | `holidays` | 手动联网同步（国务院放假日历 / timor 接口），节假日不算高峰；同步按钮在「高峰时段」卡片下方，启动时只载入已保存表，不会自动联网或定时同步 |
| 安静关键词 | `talk.muteKeywords` | **只在长回合进行中生效**：命中当场收声 + 安静 `talk.muteMs`（默认 5 分钟），测试窗口也不例外；空闲时出现这些词只当普通消息 |
| 面板限额 | `auto.maxRepliesPerMinute/Hour` | 回复频率上限 |
| 请求体上限 | `model.maxRequestBytes` | 超过就不发请求，直接回一条纯文本 `503` |

节假日表：`GET /dsh-QQntFishbowl-api/holidays` 看已同步年份；`POST /dsh-QQntFishbowl-api/holidays/sync`（不传 year 就同步今年+明年）；
数据存在 `state.holidays.byYear`，重装/切账号会重新装进内存。

静默时段与高峰静默是「或」的关系：任一模块判定当前静默，这一轮就不发言（静默优先）；静默时段不再有 `skipOnHolidays` 开关。

- **主动检查计时器**：保存配置时若主动检查启用状态或 `checkMinMs`/`checkMaxMs` 改变，会停止旧循环并立即按新间隔重排；旧 epoch 已经到点的 tick 不再执行，也不会用旧间隔重排。
- **记忆系统开关切换**：配置保存和 `/memory` 都先等活动回合稳定退场（停不下来则拒绝保存），再切换配置、同步历史/搜索工具注册并重建全部活会话；已退场的回合不会继续使用旧工具表或旧记忆配置。

---

## 13. 账号分家与数据布局

> 3.5.0 起数据根可迁移，3.5.36 起采用「全新目录复制并核对」规则：`GET/POST /dsh-QQntFishbowl-api/data/root`。`settings.json` 永远留在默认根（`<DSH_HOME>\plugin-data\dsh-QQntFishbowl`），只存 `dataRoot` 指向与账号绑定；**只在当前没有进行中的会话回合时迁移**（活动回合直接 409 拒绝，不试图等其退场），若仍连着 NTQQ 会先断开。当前账号数据只复制到全新的目标账号目录：目标已有任何内容、校验或写入失败都给出提示并继续使用旧目录，不切换指针、不删除或覆盖旧数据；复制后在 staging 逐个文件比对清单、`notes.bin`/`notes.key` 成对关系，发布到目标后再核对一次，全部一致才最后写 `dataRoot` 指针，并仅当迁移前在线时重连。成功时新目录是旧账号目录的完整副本，旧目录保留、是否删除由用户决定。`reset` 回到默认根时使用同一规则，原已断开则迁移后保持断开。发布后的坏目标会被隔离保留用于诊断。3.5.38 起还会同步迁移当前账号 `state.agentSessions` 绑定的 DSH QQ 会话：复制并改写它们的 cwd / 日志和校验信息、更新 DSH 工作区成员关系；其它账号、未绑定会话与同一数据根内其它会话不动。目标已有同名会话不覆盖；活跃中的绑定会话安全拒绝、等释放后或下次启动再试；失败会回滚会话移动与数据根指针并保留备份。3.5.39 起，当前数据根中已验证可用的 extras 功能目录也随账号数据复制并核对，目标已有同名目录整个迁移拒绝；复制成功并切换数据根后再从新根加载模块、重新注册工具（细则见 §21）。

```
<DSH_HOME>\plugin-data\dsh-QQntFishbowl\
├── settings.json                  ← 记住绑定的是哪个号（不含聊天数据）
├── accounts\
│   └── <QQ号>\
│       ├── account.json           ← uin / 昵称 / 是否已核对 / 来源
│       ├── config.json            ← 这个号的设置（换号 = 换设置）
│       ├── config.json.prev-*     ← 配置写入前的轮换备份（最多 5 份）
│       ├── state.json             ← 统计、人物、表情库、任务运行记录、轮次计数
│       ├── plugin.log             ← 面包屑与 warn/error（排查用）
│       ├── boot-error.log         ← 激活异常
│       ├── notes.key / notes.bin  ← 加密小本本（3.4.0）
│       ├── chats\
│       │   ├── g_示例群.jsonl     ← 转写（一行一条）
│       │   └── g_示例群.idx.json  ← 轮次索引（含摘要）
│       └── panel-thumbs\          ← 面板采集的表情缩略图（旧版的 stickers\ 只是迁移遗留，不再写入）
├── workspace\                     ← DSH 的 QQ 聊天会话工作目录
├── extras\                        ← 可选功能模块（从当前账号数据根读取）
└── backup\legacy-<时间戳>\        ← 从旧布局搬过来时的旧数据备份
```

识别规则：

1. 扫 `Documents\Tencent Files\*\nt_qq\nt_data`，只认含该路径的纯数字目录；
2. 取 10 分钟内最近写入的那个当「当前账号」（同时装了/登了多个号时，选最近活跃的那个）；
3. 必须**已经打开会话窗口**才绑定（`!activeUin && connected && chatOpen`）；
4. 运行中检测到账号变化 → 迁移 + 切目录 + `resetRuntime()`（清空内存里的回合状态）+ 重新核对昵称。

> 注意：**同一时间只驱动一个 QQ 客户端**（一个窗口、一个号）。同时登两个号时，插件跟的是「最近活跃」
> 那个；两个号同时在聊，它不会分头处理——这是刻意的取舍，不是遗漏。

### 13.1 DSH 会话是长期的（3.2.0 起）

- **一个 QQ 聊天对应一个 DSH 会话**，都落在插件数据目录下的 `workspace\`（分区「dsh-QQntFishbowl · QQ 聊天」）；3.5.38 起迁数据根时只把这些当前账号绑定的 QQ 会话带到新根的 `workspace\`，其它会话不动；
- 光写 header cwd 不会让 GUI 归位，所以建会话后会调用 `Workspace.attachSession()` 把它挂进分区的会话表（幂等）；
- 每次加载还会做一次**补挂**：按 `state.agentSessions` 里登记的基础 id 找到磁盘上真实的会话（`-gN` 取最新一条），
  重新 `attachSession` 回分区表——重载插件、重启电脑之后，不活跃的会话也仍然列在「dsh-QQntFishbowl · QQ 聊天」下，
  不会因为表缺项看起来像被删掉；找不到对应会话的登记会被跳过（从没建过的那种）；
- 重载插件、切换聊天、新建会话都**不再删除**任何旧会话——以前启动时会把「当前聊天之外」的旧会话前缀全删掉，
  切走再切回来就丢了上下文，这正是 3.2.0 修掉的问题；
- 清理只发生在你明确触发时：`POST /sessions/keepone` 默认 `dryRun:true`，只返回「哪些是孤儿」；
  要真删必须显式传 `dryRun:false`，且只删**没有任何聊天登记**的 `dsh-QQntFishbowl-*`（不碰当前聊天、不碰还在用的 `-gN`）；
- 「切走再切回来不记得」仍然成立（另一个聊天是另一个会话），但**切回来用的还是原来那个会话**，它记得；
  跨窗口、跨天的原文与摘要照旧靠 `chats/<会话>.jsonl` 与 `.idx.json`（`qq_history_index` / `qq_history_search`）；
- 写句柄被占（上一轮还没释放，或你正在 DSH 里查看这个会话）时先等它释放：最多 5 次 × 2 秒重试续用；
  仍拿不到且**仍有活动实例**占着 → **直接共用那个活 Agent**（entry 上标记 `adopted`）：不新建世代，这一轮也不沉默；
  能共用的前提是 `qq_*` 工具的注册方式已经改了（见 §13.3）：它们注册在**宿主层**、用 `when` 按会话 id 判断归属，
  所以 GUI 组合出来的 Agent 也带同一套工具，不会出现「共用后没有 `qq_say`」的局面；卸载时 `dispose` 是空操作，
  不会顺带关掉你正在看的那个 Agent；
  3.5.16 起共用活 Agent 时也会补调 `setup`：补挂 `dsh-QQntFishbowl-persona` 节、`tools.restrict({ deny })` 与 `tools.guard()`，
  避免 GUI 共用的 Agent 丢掉人设/固定规则并暴露宿主工具；对同一 `agentCtx` 的重复 setup 幂等，只有文本变化才重注册节；
  只有「没有活动实例、只是句柄残留」时才换 `${plainId}-g${next}`，**旧世代目录保留在磁盘**，日志写「旧会话保留在磁盘，未删除」；
- 同一 QQ 号在不同账号目录下可能撞同一个文件 id（如 `p:10086`）时，换世代使用 `${plainId}-g${next}`（没有生成 `-rN` 的路径；`-rN` 只做读取兼容），详见 §13.2；`storedFor()` 仍会优先续用同族旧的 `-gN` 存档。

### 13.2 跨账号同名会话共用 Agent（有意设计）

`sessionIdFor(chatKey)` 只用 `g:`/`p:` + 类型与显示名，不含 QQ 号；`agentSessions` 虽然按账号分文件，但 A 号聊过
`g:示例群`、切到 B 号也聊同一个群时，B 会按同一基础 id 续用同一会话 Agent。这是有意设计：**切换 QQ 账号后仍可继续用同一个 Agent 聊天，保留 DSH 上下文里的短期记忆**。

代价是：Fishbowl 本地转写按账号目录隔离，B 号看不到 A 号的 `chats/*.jsonl` 旧转写与轮次索引，因此跨账号切换会丢失依靠本地转写的长期记忆；如果两个账号登记了同一个旧 DSH 会话，后使用的账号也会使用该旧会话。转写文件始终写到当前登录账号的 `accounts/<QQ号>/chats/` 下；切换期间无法确认归属的在途回包、摘要、任务和 whois 结果会被丢弃，不会污染新账号目录。不要把不同 QQ 号的同名会话当成两段完全独立的上下文；确实要重开时可用 `POST /dsh-QQntFishbowl-api/sessions/reset`。

安全网（都是踩过事故后加的）：

- `saveState()`：没从磁盘读到状态且文件 >2KB → 写到 `state.json.fresh-<ts>`，绝不覆盖；
- `saveConfig()`：同理，写到 `config.json.fresh-<ts>`；
- `ensureAccountConfig()`：新账号没配置时，优先搬根目录旧配置，其次继承最近写入的兄弟账号配置。

---

### 13.3 工具为什么注册在宿主层（3.2.1）

`qq_say` / `qq_wait_for_messages` / `qq_sleep` / `qq_sticker_*` / `qq_history_*` / `qq_search` / `qq_note_*` 都不是在 agent
setup 里注册的，而是在插件启动时由 `SessionChat.registerGlobalTools(hostCtx)` 注册到**宿主层**：

- 五个 `register*Tools()`（Sticker / Talk / Notebook / History / Search）只依赖 `agentCtx.tools.register` 和 `agentCtx.effect(fn)`，所以用一个一次性的假 ctx
  就能把它们跑一遍，不必为全局注册重写一份工具定义；
- 每条定义用 `tools.register(def, { when })` 注册，`when(activation)` 调 `chatKeyForAgent(activation.agent)`：
  先查内存会话表，再查 `state.agentSessions`，并接受 `-gN` / `-rN` 后缀——只要这个 Agent 的 id 属于某个 QQ 聊天，
  它就看得见这套工具；
- 工具体里不读 `this.activeChat`，而是用 `exec.agent` 反查 chatKey（同一个进程里可能同时有几个聊天在生成），
  `activeChat` 只在调用期间临时切一下、结束后还原；
- `personaSetup` 注册 `dsh-QQntFishbowl-persona` 系统节（系统注入文本 + 人设 + `FIXED_RULES`），并调用一次 `tools.restrict({ deny })`；
  它把 dsh-QQntFishbowl 自己的 `qq_*` 放进 `QQ_OWN_TOOLS` 白名单——否则「挡掉形似 `qq_*` 的无前缀 MCP 工具」那条规则会连自己的工具一起挡掉。
  3.5.26 修好了实际入口：DSH 工具服务提供 `tools.getAll()`（旧代码找的 `definitions()` 不存在），并且 `deny` 不能包含保留名 `run_code`（否则整批限制报错）。重载后实测 QQ 会话的请求工具表只剩 `cua_run_code` 与 14 个 `qq_*`；宿主命令/文件/调度/子代理/插件管理/MCP/压缩工具不再出现。
- DSH 的 `dsh-cua` 会把 `cua_run_code` 直接注册进每个 Agent 自己的工具层，`restrict` 只过滤继承的工具层，因此它仍然可见。3.5.26 另通过公开的 `tools.guard()` 安装一次性执行前守卫，用 `isQQDeniedToolName()` 拒绝 `cua_run_code`、保留入口 `run_code`、`QQ_DENIED_TOOLS`、`mcp__*` 与外来 `qq_*`；`QQ_OWN_TOOLS` 和普通会话工具仍放行。守卫只在调用前拒绝，不修改 DSH。
- 新建与 adopted 的 Agent 都会执行 setup；同一 `agentCtx` 只对文本变化重注册节，工具 `restrict` 与 `guard` 都只安装一次。
- 历史/搜索两组工具（`qq_history_*` / `qq_search`）受**记忆系统总开关**控制：关闭时 `syncMemoryTools()` 注销它们的注册，
  开启时补注册；`POST /memory` 改完配置后调用。所以「关记忆」真的会让模型看不到这两组工具，而不只是停掉转写。
  切换 `memory.enabled` 时会先 `settleTurns('切换记忆系统')`，停不下来返回 409 且不保存；保存后再同步工具并 `invalidateAll()` 重建现有会话（失败只记日志，不留下未处理的拒绝）。

为什么不用 preset：试过用 agent preset 把工具注册进 preset realm，但那个 realm 的 `tools.register` 注册出来的工具
探测不到（`tools.definitions(agent)` 里没有），而且只有新建会话才写 preset 头，已有的会话一个都不会生效。全局注册
不需要迁移旧会话，也不依赖 preset 的加载时机。

### 13.4 鱼鱼的小本本（3.4.0，`lib/notebook.js`）

模型专用的加密记事本，四个工具 `qq_note_write / read / edit / delete` 与其它 `qq_*` 同一条注册路径——
宿主层 + `when` 按会话归属判断，所以只对 QQ 会话可见；设置页、HTTP 接口都没有入口，也不读内容。

- **两份文件**（账号目录下）：`notes.key` 存 `{version, cipher, salt?, wrapped, dpapi}`，`wrapped` 是 DPAPI
  （`CurrentUser`，PowerShell 调 `ProtectedData`）包裹后的 32 字节主密钥；`notes.bin` 是整本 AES-256-GCM 密文
  （`iv | tag | data` 的 base64）。`notes.key` 丢失 = 本子不可恢复：`read` 报「notes.key 不见了，但 notes.bin 还在」，
  再次 `write` 同样报错、不重建密钥、不覆盖 `notes.bin`（3.5.1 补的反向守卫）；`notes.key` 在而 `notes.bin` 没了同样拒绝重建。
- **模型首次写入选自加密方式**：`random`（随机密钥）或 `passphrase`（≥6 位，scrypt 派生出密钥后再 DPAPI 包裹）。
  之后同机同用户的进程由 DPAPI 自动解开；换机、换 Windows 用户都解不开。换账号时读到的是另一个数据目录里的另一本——
  账号隔离靠**目录**，不是靠密钥绑定 QQ 号：把 `notes.key` 与 `notes.bin` 一起拷到同一 Windows 用户下的别处，DPAPI 仍解得开。
  DPAPI 不可用时退回明文密钥 + `icacls` **尽力**收紧（`meta.dpapi=false`，日志写明「仅 ACL」；`tightenAcl()` 不校验退出码，失败不报错）。
  `qq_note_*` 的明文会作为工具参数/结果进入模型与 DSH 会话记录——文件加密只保护静态存储，不等于全链路加密。
  3.5.1 起 `Notebook.rebind(dir)` 跟随账号切换与数据根迁移，避免不同账号串读同一本。
- **读语义**：`date` → 当天全部；`from/to` → 范围内全部；都没给 → 按时间顺序每页 10 条，`page` 翻页，
  返回 `{mode, page, pages, total, pageSize, items, hasNext}`。改/删用 `items[].id`。
- **约束**：单行 200 字、整本 2000 行；内容不进唤醒包；插件日志只记错误、不记内容。

### 13.5 更名迁移（3.5.21，3.5.22 修复旧会话重新挂载）

3.5.21 起项目内的技术标识统一为 `dsh-QQntFishbowl`。启动时按以下顺序做一次性迁移：

1. 默认数据目录 `plugin-data/fishbowl`（更早为 `qq-bot`）改名为 `plugin-data/dsh-QQntFishbowl`；跨盘或重命名失败时复制后把旧目录改名为 `<old>.migrated-<时间戳>`，目标已存在则不覆盖。
2. 在 DSH 会话目录里查找旧数据根 `workspace/` 与新旧工作目录下的 `qq-*` 会话：把会话目录复制到新 `workspace/` 的 DSH 分区键下，header 的 `id` 改为 `dsh-QQntFishbowl-*`、`cwd` 指向新 `workspace/`，`session/title` 事件标题补上项目名前缀；迁移成功后旧会话目录才移除，目标已存在则跳过并告警。迁移后的 `.zstd` 按 DSH 要求写成“单行 header 帧 + 其余事件帧”的多帧格式；已有旧迁移器留下的单帧日志会在下次启动被识别并原地修复为合法分帧。DSH v4 的 `session-log-deepseek/delivery-accepted` 事件若带有旧 `data.sessionId`，迁移时同步改写成新 ID；已经迁移但残留旧 marker 的会话也会在下次启动的同目录扫描中修复。
3. 账号 `state.json` 的 `agentSessions` 中 `qq-*` 映射改写为 `dsh-QQntFishbowl-*`；会话文件本身的真实 ID 以磁盘迁移结果为准。若迁移后因旧 marker 校验失败而临时分出了新的世代（例如 `-g23`），把 `agentSessions` 的对应值指向要恢复的精确世代（例如 `dsh-QQntFishbowl-g-<群标识>-g21`）即可重新挂载原会话：`SessionChat.boundId()` 识别已经带 `-gN` 的值，不会再叠加当前 `sessionGeneration`。
4. 删除旧的 DSH 分区记录（旧路径或旧标题），由插件在新 `workspace/` 下创建并重新挂载会话。`workspaceRegistry` 是延迟就绪服务，插件用 `ctx.inject(['workspaceRegistry'], ...)` 等它出现后再迁移/建分区；`attachSession` 暂时失败时保留 resolver 供后续重试。已迁移会话只有通过 DSH 的 zstd 头帧校验才可被 `listArtifacts` 列出并成功挂回分区。

迁移不依赖 DSH 是否已加载旧会话：磁盘上的会话直接处理；失败项保留原样并在 `plugin.log` 记录。`lib/identity.js` 集中保存新旧名称常量，`lib/migrate.js` 提供纯函数与可单测的迁移入口。

### 13.6 从其它平台移植已有会话（3.5.23 新增，3.5.24 修订）

完整步骤、备份清单、OneBot/其它平台的文本整理、DSH 会话登记和故障回退见 [SESSION-MIGRATION.md](SESSION-MIGRATION.md)。要点：

- Fishbowl 的一个 QQ 聊天对应账号 `state.json.agentSessions` 里的一条 DSH 会话。DSH 自带的 `dsh-deepseek-chat-import` 只支持 DeepSeek 官网导出；OneBot 等平台没有官方转换器，需要先把备份整理成中性 user/assistant 文本，再用 DSH 的 `sessionData` / `agents` 接口做成会话、挂到 QQ 分区并绑定聊天键。
- 外部平台的记忆向量库、旧人设、system/tool 记录、旧桥接插件不随之迁移；同一个 DSH profile 里的第三方记忆/注入插件须用测试 profile 或临时禁用隔离。**移植期间建议先关闭 Fishbowl 自己的「记忆系统」**（设置页「人设与模型 → 记忆系统」，即 `config.json` 的 `memory.enabled=false`），等会话接入成功、确认能继续聊天后，再按实际需要决定是否打开。它只管自己的转写、摘要、`qq_history_*`/`qq_search` 和上下文保留，管不到别的插件。
- 鱼缸的 `qq_history_*` 不索引导入的外部 DSH 历史；导入后的实际原文仍受 DSH 压缩与默认 72 小时上下文保留影响。不会写转换脚本时可以只把交接摘要作为普通消息发给新会话。
- 3.5.23 新增指南与文档链接；3.5.24 只修订指南里“移植期间先关记忆系统、接入后再按需打开”的建议。两版均无运行时代码、工具和日志输出改动，与 3.5.22 相同（未加入启动恢复提示）。

## 14. 分辨率与缩放

- 驱动启动即声明 **Per-Monitor V2**（`SetProcessDpiAwarenessContext(-4)`，失败回退 `SetProcessDPIAware`）；
- `Get-State` 返回 `rect / scale（UIA 宽度 ÷ GetWindowRect 宽度）/ dpi / dpiAware`；
- 插件每轮合并状态用 `mergeState()`（只覆盖回包里存在的字段），避免轮询把几何信息抹掉；
- `|scale-1| > 0.02` 时告警「窗口坐标与系统缩放不一致」；
- 最小化 = **挂起**：`/state` 显示 `connected:false, minimized:true`；还原窗口后插件自动重新接上（按 `pollMs` 轮询，默认 2500ms，可配 400–60000；实测约 6 秒内恢复），不需要重启插件；
- 瞬时 UIA 异常（`FindAll`/`ElementNotAvailable` 等）不算故障：计入 `uiHiccups`、不污染 `lastError`。

实测档位：

| 缩放 | dpi | 窗口 | 结果 |
|---|---|---|---|
| 100% | 96 | 464×1190 @(7,87) | checkall 34/34，收发正常 |
| 125% | 120 | 580×1030 @(8,0) | checkall 34/34，收发正常 |
| 150% | 144 | 699×1177 @(33,83) | checkall 34/34，收发正常 |

---

## 15. 工具清单

### 15.1 会话内 agent 工具（14 个）

| 工具 | 用途 |
|---|---|
| `qq_say` | 发言（默认一条；要补充时条数上限按设置，默认 3） |
| `qq_wait_for_messages` | 在同一 turn 里等新消息（`reply` / `messages` 两档） |
| `qq_sleep` | 退场（需满足观察；明确晚安可免等） |
| `qq_sticker_list` | 按情绪/关键词搜表情库 |
| `qq_sticker_send` | 发表情（发不发由模型决定；一轮最多 N 张，设置页可调） |
| `qq_sticker_collect` | 把聊天里一张图/表情收进表情库（右键菜单「添加到表情」，全程后台：窗口消息点菜单项 + 临时 `WS_EX_NOACTIVATE`；以「我的收藏」面板判成功，不等 QQ 写盘；收完自动同步并识别含义，成功不限次数，失败按原因冷却：菜单无此项 10 分钟、其他 60 秒） |
| `qq_history_index` | 轮次目录 + 每轮摘要；`last` / `before` / `from`-`to` 可以往前翻 |
| `qq_history_episode` | 取某几轮原文 |
| `qq_history_search` | 关键词搜原文（含引用原文；命中项带那一轮摘要） |
| `qq_search` | 联网搜索（唯一出口） |
| `qq_note_write` | 往小本本写一行（日期 + 一句话；首次写入选随机密钥或口令加密） |
| `qq_note_read` | 按日期/范围读，或分页读（每页 10 条） |
| `qq_note_edit` | 按 `#id` 改某一行文字，日期不变 |
| `qq_note_delete` | 按 `ids` 或 from/to 日期范围删除 |

### 15.2 宿主工具（3 个）

| 工具 | 用途 |
|---|---|
| `dsh-QQntFishbowl_status` | 连接状态 + 参与模型摘要 + 统计 |
| `dsh-QQntFishbowl_send` | 以机器人身份往当前会话发一条 |
| `dsh-QQntFishbowl_configure` | 改参与模型参数（唤醒概率/观望/轮次窗口/关键词/人设名/请求体上限…） |

---

## 16. 驱动协议

`resources/qqnt-driver.ps1` 常驻，**stdin/stdout 每行一个 JSON**：

```jsonc
// 请求
{"id": 12, "cmd": "read", "limit": 40}
// 响应
{"id": 12, "ok": true, "result": {...}, "state": {...}}
```

命令（30 个）：`hello` `state` `read` `whois` `imageat` `send` `switch` `shot` `scroll` `panelopen`
`panelclose` `tallpanel` `stickers` `emojiscan` `cellimage` `checkstickers` `matchsticker` `sendsticker`
`flush` `keys` `scrollto` `quit`，以及调试/辅助命令 `matchpic` `origimage` `ctxmenu` `collectsticker`
`invokeitem` `clickitem` `vk` `scrollpane`。

几个容易踩的点：

- `.ps1` **必须 UTF-8 带 BOM**，否则 PS 5.1 按 GBK 解析、驱动启动即 `code=1`，stderr 全是乱码；
- 语法错误导致驱动早退时，Node 端必须给子进程 stdin 加 `error` 监听，否则异步 `write EPIPE` 会变成未捕获异常并拖垮整个 DSH 宿主；`lib/qqnt.js` 按子进程隔离 pending 请求并忽略旧子进程的迟到退出/错误，`tests/qqnt-transport-test.mjs` 覆盖三条传输回归与 BOM 保留；
- 判断 BOM 要**读字节**看 `EF BB BF`（`ReadAllText` 会把 BOM 吃掉，判断恒为假）；
- 单实例锁：`%TEMP%\dsh-QQntFishbowl-driver.lock` 记 `{pid,startedAt,exe,driver}` JSON，插件每 5 秒核对并在必要时清理多余实例；清理旧锁前必须由 `hello` 返回的该次驱动记录确认 pid、进程启动时间、可执行文件和驱动路径都一致，只有 PID 相同不删。一个插件实例只操作对应的 NTQQ 客户端窗口，不管理其它实例或同名脚本；
- 改完驱动跑 `[System.Management.Automation.PSParser]::Tokenize`，`parse-errors=0` 再上线。

---

## 17. HTTP 接口

全部挂在 `/dsh-QQntFishbowl-api` 下，共 65 条（GET 23、POST 42）；POST 需要请求头 `x-dsh-QQntFishbowl: 1`。

### 连接与状态

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/health` | 存活探针（返回 `marker`） |
| GET | `/features` | 可选功能列表 |
| GET | `/state` | 运行状态 + 配置摘要 + 统计 |
| POST | `/connect` | 启动驱动 |
| POST | `/disconnect` | 断开驱动 |
| GET | `/logs` | 日志（`?since=` 增量） |
| POST | `/logs/clear` | 清日志 |
| GET | `/models` | 可用模型 |
| GET | `/vision` | 看图能力 |
| GET | `/webcheck` | 搜索能力 |
| POST | `/vision-test` | 指定图片路径直接看图（自检） |
| GET | `/lastimage` | 最近一张图的截图区域（自检） |

### 账号与数据

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/account` | 当前账号与数据目录 |
| POST | `/account/detect` | 重新识别账号（可传 `tencentFiles`） |
| POST | `/config` | 写配置（读配置从 `/state` 取） |
| POST | `/config/reset` | 恢复内置默认配置；保留定时任务、表情库、账号绑定、统计与运行状态 |
| GET | `/prompt/defaults` | 内置默认系统注入与人设文本（兼容接口） |
| GET | `/prompt/system` | 当前生效的系统注入全文、来源、固定规则与工具策略说明 |
| POST | `/prompt/reset` | 重置某个人设字段（兼容接口） |
| POST | `/memory` | 同步记忆开关并重建相关会话 |
| POST | `/sessions/rebuild` | 重建当前/指定会话 |
| GET | `/context` | 上下文保留：配置 + 当前激活会话 + 最近一次清理 |
| POST | `/context` | 写上下文保留配置（接受 `{contextTtl}` / `{config}` / 扁平三种写法） |
| GET | `/data/root` | 当前业务数据根 |
| POST | `/data/root` | 切换业务数据根 |
| POST | `/stats/reset` | 清统计 |
| POST | `/usage/reset` | 清用量 |
| GET | `/sessions` | 列出当前会话 |
| GET | `/sessions/all` | 列出全部会话 |
| POST | `/sessions/purge` | 清理会话 |
| POST | `/sessions/keepone` | 只留一个会话（默认预览，`dryRun:false` 才删） |
| POST | `/sessions/reset` | 重置会话登记 |

### 聊天与历史

| 方法 | 路径 | 说明 |
|---|---|---|
| POST | `/send` | 发一条文本 |
| POST | `/switch` | 切会话（`{target}`） |
| POST | `/simulate` | 模拟一条入站消息并看判定结果（默认干跑：走直连模型、不注册会话工具，**不会发到 QQ**；`live:true` 才进一次真实长回合，只有模型调 `qq_say` 才真的发出去；`raw:true` 裸会话） |
| POST | `/mute` | 立刻安静（`{minutes}`）或解除（`{clear:true}`） |
| GET | `/history` | 轮次目录（`?chat=&last=`） |
| GET | `/history/episode` | 某几轮原文 |
| GET | `/history/search` | 检索原文 |
| POST | `/history/rebuild-speakers` | 重建每轮"在场" |
| POST | `/history/summarize` | 补摘要（`{chatKey, limit}`） |
| GET | `/people` | 人物表 |
| POST | `/people/reset` | 清空人物表 |
| POST | `/people/backfill` | 回填历史人物 |
| POST | `/whois` | 解析某个名字的 QQ 号 |
| POST | `/ctxmenu` | 探针：右键一条消息（或图片）并读回菜单 |
| POST | `/collectsticker` | 探针：收藏一张图片并等 QQ 写入表情目录 |

### 表情

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/stickers` | 库（`library.items[]`） |
| GET | `/stickers/image` | 取某张图（`?hash=`） |
| POST | `/stickers/sync` | 同步收藏表情 |
| POST | `/stickers/describe` | 让视觉模型补含义（`{limit}`） |
| POST | `/stickers/update` | 改标题/画面/情绪/标签/适用场景 |
| POST | `/stickers/send` | 发一张（`{hash}`） |
| POST | `/stickers/collect` | 把聊天里的一条图片消息收进库（`{messageId}`，手动入口，与工具同一条链路） |
| POST | `/stickers/checkall` / `/stickers/match` | 体检：面板能不能配上 |
| POST | `/stickers/flush` | 提交输入框里的表情草稿 |
| POST | `/stickers/reset` | 清空库 |

### 节假日 / 任务 / 搜索

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/holidays` | 已同步的年份与今天是不是假日 |
| POST | `/holidays/sync` | 同步（`{year?}`） |
| GET | `/tasks/check` | 调度器状态 + 任务下次时间 + 当前阻塞原因 |
| POST | `/tasks/run` `/tasks/reset` | 手动跑（不占槽位）/ 清运行记录 |
| POST | `/search` | 直接调一次联网搜索（`{query}`） |
| POST | `/web-config` | 搜索提供方等配置 |

---

## 18. 配置参考

`config.json`（每个账号一份）顶层键：

| 键 | 说明 |
|---|---|
| `enabled` | 总开关 |
| `qqnt` | `pollMs` / `autoConnect` / `testChat`（测试窗口，命中就无条件回）/ `driverPath` |
| `model` | `provider` / `model` / `reasoningEffort`（留空沿用 DSH 当前模型）/ `temperature` / `maxTokens` / `maxRequestBytes` |
| `persona` | `name` / `prompt`（人设卡正文）/ `systemPrompt`（系统注入，留空用内置默认） |
| `auto` | `maxRepliesPerMinute` / `maxRepliesPerHour` / `contextWindow` / `transcriptMaxChars` / `readImages` / `preferOriginalImage`（`contextWindow`/`transcriptMaxChars` 只作用于**直连模型**，聊天走 DSH 会话上下文） |
| `talk` | 参与模型：`atMention` / `nameMention` / `question` / `keywords[]` / `wakeProbability` / `observeMs` / `onMentionObserveMs` / `wakeWindowMinutes` / `maxWakePerWindow` / `noActionLimit` / `engageWindowMs` / `maxRounds`（旧兼容字段，仅为兼容保留；聊天每轮上限读 `perSay`）/ `perSay` / `preSleepWaitMs` / `contextEpisodes` / `privateQuietMs` / `sleepMinMs` / `sleepMaxMs` / `muteKeywords[]` / `muteMs` |
| `proactive` | 主动找话题：`enabled` / `idleThresholdMs` / `checkMinMs` / `checkMaxMs` / `probability` |
| `access` | `allowAll` / `allowChats[]` / `denySenders[]` |
| `tasks[]` | 定时任务：`id` / `label` / `time` / `days[]`（空为每天）/ `prompt` / `sticker` / `weather` / `maxChars` / `enabled` / `once`（无 `target`，只发当前会话） |
| `sticker` | 可调部分：`enabled` / `maxCandidates` / `maxPerTurn`（表情库和每张表情的含义在 `state.json`，不在配置里） |
| `quiet` | `enabled` / `slots[]`（只管用户自定义时段）/ `peak{enabled,pausePolling}`（`peak.slots[]` 每次都由内置工作高峰时段覆盖，不能自定义） |
| `holidays` | `custom[]`（兼容保留，`sanitizeConfig` 固定清空；节假日走手动联网同步表） |
| `memory` | 轻量记忆：`enabled` / `summaryMaxChars` / `summaryMinReplies` / `summaryMaxRows` / `summaryMaxPerHour` / `summaryBackfill` |
| `contextTtl` | 上下文保留：`retentionHours` / `keepMinVisible` / `scheduleTime`（HH:MM，默认 04:00）；开关跟随 `memory.enabled` |
| `debug` | `dryRun` / `verbose` |

默认值（节选）：

```jsonc
{
  "qqnt": { "pollMs": 2500, "autoConnect": true, "testChat": "" },
  "model": { "provider": "", "model": "", "reasoningEffort": "", "temperature": 0.9, "maxTokens": 800, "maxRequestBytes": 1048576 },
  "persona": { "name": "蓝色大肥鱼", "systemPrompt": "", "prompt": "（随包内置三行群友人设）" },
  "auto": { "maxRepliesPerMinute": 6, "maxRepliesPerHour": 60, "contextWindow": 20,
            "transcriptMaxChars": 4000, "readImages": true, "preferOriginalImage": true },
  "talk": { "wakeProbability": 0.05, "observeMs": 8000, "onMentionObserveMs": 1500,
            "wakeWindowMinutes": 1, "maxWakePerWindow": 1, "engageWindowMs": 120000,
            "perSay": 3, "maxRounds": 3, "preSleepWaitMs": 180000,
            "contextEpisodes": 0, "privateQuietMs": 120000,
            "sleepMinMs": 60000, "sleepMaxMs": 0,
            "muteKeywords": ["鱼鱼house"], "muteMs": 300000 },
  "proactive": { "enabled": true, "idleThresholdMs": 21600000, "checkMinMs": 1200000,
                 "checkMaxMs": 3600000, "probability": 0.25 },
  "sticker": { "enabled": true, "maxCandidates": 8, "maxPerTurn": 5 },
  "memory": { "enabled": true, "summaryMaxChars": 150, "summaryBackfill": 2,
              "summaryMaxRows": 60, "summaryMaxPerHour": 20, "summaryMinReplies": 1 },
  "contextTtl": { "retentionHours": 72, "keepMinVisible": 6, "scheduleTime": "04:00" },
  "debug": { "dryRun": false, "verbose": true }
}
```

配置写入有守卫：没成功从磁盘读到配置、且已有文件 >2KB 时，新的默认值只会写到
`config.json.fresh-<ts>`，绝不覆盖（`saveState()` 同理）。

「恢复默认配置」（`POST /config/reset`）只重置 `config.json` 的通用参数；定时任务和
`state.json`（表情库、统计、账号绑定/运行数据）保留不动，且会先等当前轮次结束（409）。

> 致谢：本项目的 UI 自动化路线、参与模型参数与表情面板同步，分别参考了
> [h-D-ACE/dsh-qq](https://github.com/h-D-ACE/dsh-qq) 与 [Derpyu520/qq-bridge](https://github.com/Derpyu520/qq-bridge) 的做法。
> 按 [`THIRD_PARTY_NOTICES.md`](../THIRD_PARTY_NOTICES.md) 里可复现的相似度审计，**本仓库不含上游源代码**；
> 两个上游项目的许可状态与致谢名单见 README 的「鸣谢」。

---

## 19. 设置页分区

| 标签 | 卡片 |
|---|---|
| 连接 | 连接状态（状态、窗口尺寸/缩放、账号、数据目录与迁移、连接/断开/重新识别） |
| 自主聊天 | 什么时候会被叫醒（@ / 叫名字 / 提问三个开关、唤醒关键词、普通消息唤醒概率、停顿多久再判断）→ 会话期间怎么聊（安静关键词与时长、唤醒频率上限、不接话观望次数、群聊/私聊静默自动沉睡阈值、潜水时长、刚聊完的人多久内算接着聊；正常只由 `qq_sleep` 退场，插件另有 2.5 小时兜底）→ 主动找话（启用、安静阈值、检查间隔、起话头概率；同样受白名单与唤醒限额约束）→ 说话与表情（看图开关、优先用原图、一次发言最多几条、表情包开关与每轮上限、表情库同步与识别；发不发、收不收由模型自行决定，不在这一页设概率与冷却）→ 静默时段（只看自定义时段）→ 高峰时段（省钱；峰谷计费与「高峰不发言 / 暂停读取」、法定节假日手动同步）→ 定时任务（一次性提醒：到点发一条，也可按星期重复；到点按内容发，可按行拆多条；直连模型、不占聊天轮次，遇活动回合记「插队执行」）→ 会话白名单 |
| 人设与模型 | 人设 → 系统注入（DSH system prompt 的一节，可编辑并直接显示当前生效文本；固定行为规则与固定工具策略只读）→ 记忆系统（总开关）→ 上下文保留（跟随记忆总开关，可改触发时间/保留时长/至少保留条数）→ 模型（请求体上限）→ 模型用量 |
| 日志与测试 | 调试 → 手动发一条 → 模拟一条消息 → 日志 |

页头只有「恢复默认配置」按钮；「连接」「自主聊天」「人设与模型」「日志与测试」四个标签页底部各有「保存」，
分别提交本页的修改（「日志与测试」页的演练模式、跳过原因、上下文条数也在该页底部保存）。恢复默认配置只重置通用参数，
保留定时任务、表情库、账号绑定和统计数据（未保存的当前修改会丢失）。

改大段界面代码要注意：`client.js` 用 `h(组件, props, children)` 手写渲染，
**不要**把 `h(Row, {…})` 写成 `h(Row, h(Row, {…}))`（props 会变成子节点，页面直接 React #31 崩）。
`client-structure-test.mjs` 会静态体检这种拼错。

---

## 20. 故障排查

| 现象 | 先看什么 | 常见原因 |
|---|---|---|
| 设置页 404 | `GET /dsh-QQntFishbowl-api/health` | 冷启动早于服务发布；看 `plugin.log` / `boot-error.log`，重新应用插件树 |
| `window:false` | QQ 窗口状态 | QQNT 没开 / 被最小化（挂起）/ 效率模式 / 被「资料卡」顶掉 |
| 点不动、找不到面板 | QQ 界面模式 | 必须经典模式 + 独立聊天窗口 |
| 收不到消息 | `logs` 里的 `未回复：<原因>` | 静默、沉睡、白名单、非文本、安静期 |
| 有回复但 QQ 没显示 | `已发送 N 字` 日志 | 输入框没拿到焦点；会话名与当前窗口不一致 |
| 表情发不出去 | `POST /dsh-QQntFishbowl-api/stickers/checkall` | 库里没有 / 面板停在别的标签页 / 指纹配不上 |
| 定时任务没跑 | `GET /dsh-QQntFishbowl-api/tasks/check` | 被静默或高峰挡、QQ 没连、槽位被手动跑误占（会自动作废） |
| 播报两遍 | 日志两次 `插队执行` | 老版本 bug，2.6.41 起先占坑再跑 |
| 联网搜索 401 | 日志里 `借用会话…的登录态` / `搜索借身份：已续用磁盘上的会话` / `没有可借用的会话（磁盘上也没有登记过的会话）` | 3.5.4 起会先续用磁盘上已登记的会话借登录态；只有这个聊天从没聊过天、磁盘上也没有会话时才会退回（失效的）API Key。任务会如实说「联网查询没成功」 |
| 配置像被清空 | `backup\legacy-*`、`*.broken-*`、`*.fresh-*` | 2.6.26 之前的覆盖 bug；按 [CHANGELOG](CHANGELOG.md) 的恢复步骤取回 |
| 驱动起不来 | `driver stderr` | `.ps1` 丢了 BOM；`parse-errors` 有没有跑 |
| 长回合里有人叫「安静」机器人却还在回话 | `plugin.log` 里这条消息记的是「只进收件箱」而不是「被叫安静」 | 3.5.6 起安静关键词先于轮次收件箱判断，命中即收声、退场并安静；安静关键词只在长回合进行中生效 |

## 21. 可选功能（实验）

插件本体不含具体功能；功能模块放在**当前账号数据根**（默认数据根，或在「连接」页迁移到自定义 `dataRoot` 后的数据根；不跟随单账号子目录）的 `extras/<名字>/index.mjs`，由 `lib/features.js` 在启动时扫描、动态 `import()`（带 `mtime` 查询串避开 ESM 缓存）。数据根迁移会带上当前根中已验证可用的模块，见 §13 与下方迁移说明。

模块默认导出一个对象：

- `id`（必填、唯一；重复的模块只加载第一个，其余记日志）
- `title`（可选，给设置页/日志看）
- `registerTools({ proxy, log, store, features })`（可选：注册模型工具）
- `taskData({ kind, text, task })`（可选：给定时任务提供结构化数据，返回 `{ text }` 或 `{ error }`）
- `registerTools` 与 `taskData` 至少提供一项；只有 id、没有实际入口的空壳模块视为无效（记警告，不进已加载列表）。

接线位置：`index.js` 启动时以当前 `rootDir` 调 `loadFeatures()`，把宿主挂到 `engine.features` / `sessionChat.features`，等加载完成后再注册全局 QQ 工具；`lib/session.js` 的 `registerGlobalTools()` 依次调用模块的 `registerTools`；`lib/engine.js` 的 `runTask()` 在天气类任务时先问模块要数据，拿到 `text` 就注入【天气数据】并跳过联网搜索，拿到 `error` 或没有模块才退回搜索。

只读排查接口：`GET /dsh-QQntFishbowl-api/features`（返回模块 id/title/是否注册工具/是否提供任务数据，不暴露内部数据）。

天气模块示例在 `extras/weather/`：内置约 81 个常用城市/地区的 adcode 查表，注册 `weather_city_code` 与 `weather_query` 两个工具，任务数据由 `taskData()` 提供；Key 放在模块目录的 `weather.config.json`（不进仓库，也不随包发布）。

注意：**extras 在插件进程内、以 DSH 的权限执行，不是沙箱**。加载器会用 `realpath` 校验 extras 根、模块目录与 `index.mjs` 都位于数据根内，拒绝通过 junction/symlink 越界的入口；单个模块的导入默认限时 5 秒，越界、加载失败、空壳或超时只记警告并继续加载其余模块，不影响插件本体启动（超时无法中止已经进入无限循环的同步代码，需独立进程才可真正隔离）。`extras/` 在数据根下，升级插件不会把它删掉。

**3.5.39 数据根迁移与 extras**：迁移前由 `migratableFeatureDirs({ rootDir, host })` 选出当前根中**已实际加载、且在本进程成功注册了至少一个工具或提供了 `taskData` 入口**的模块；只接受 `extras/` 内的常规目录，junction/symlink 或越界目录不搬。没有可用模块时不创建 `extras/`，也不会扫描旧默认根或其它账号目录来补搬。选中模块的目录（含其中的配置文件）与当前账号目录一起先在 `targetRoot` 的迁移 staging 中逐文件核对，再发布；任一目标的 `extras/<名字>` 已存在即拒绝整个迁移，已发布内容失败时按原有隔离规则处理，旧数据根和旧指针不动。账号数据与功能目录均核对一致并切换 `dataRoot` 后，才从新根 `loadFeatures()` 并把工具注册切到新根；此时新根加载失败只警告，不回滚已成功的数据根迁移。未加载、注册失败、没有有效入口的模块不搬；普通用户没有自备模块时不会凭空生成 `extras/`。

上下文保留（TTL）只替换模型可见上下文，不删除 Fishbowl 自己写的 `chats/*.jsonl` 转写，也不删除 DSH 的原始会话历史；详见 PRIVACY.md 的数据生命周期说明。
