# 更新日志

记每个版本**做了什么**、出了**什么事故**、根因和修法。版本号只增不减，`package.json` 是唯一事实来源。

- 当前版本：**3.5.43**

> 3.5.11 曾尝试修复「・」变「?」：剪贴板粘贴、`SendInput`、UIA ValuePattern、`WM_CHAR` 直发 UTF-16 均被验证或否决，最终按“不影响用户正常操作”的约束回退到 3.5.10。过程与取舍见 [`docs/ENCODING-NOTES.md`](ENCODING-NOTES.md)。
- 架构：[DETAIL.md](DETAIL.md) ｜ 测试：[TESTING.md](TESTING.md) ｜ 隐私：[../PRIVACY.md](../PRIVACY.md)

> 打包规则：用户要求「稳定后才打包」。zip 命名为 `dsh-QQntFishbowl-v<版本>.zip`，放在仓库之外任意位置。
> 版本号规则（沿用作者惯例，无外部规范）：`package.json` 的 `version` 是唯一事实来源；一次完整、可验证的交付 → 修订号 +1；成套的结构性变化（换传输层 / 会话桥接 / 参与模型）→ 次版本号 +1；大跨度重做 → 主版本号 +1。1.x 只记能力里程碑，不补编版本号。
> 早期 8 个手工探针已移入 `tools/probes/`（含一份说明），打包时随源码一起走，但**不要运行**它们。

---

## 3.5.43 — 长回合改为按不接话观望/空超时退场（2026-12-28）

- **问题**：`qq_sleep` 原先要求先完成一段固定的 `preSleepWaitMs` 观察（默认 3 分钟）。模型分几次 `qq_wait_for_messages`、期间有人说话或提前结束回合时，观察不会累计；旧逻辑还把没接话次数记在聊天状态上跨唤醒保留，新一轮可能继承旧计数。结果是模型已经判断不接、也不该再等，却被固定时长卡住，无法正常退场。
- **改动**：`lib/engine.js` 在本次长回合的 `live` 状态中记录观望次数和空超时时的 `seq`（`observations` / `quietAtSeq`），由 `sleepGate()` 统一判定退场：`qq_wait_for_messages` 返回新消息后计一次「不接话观望」，累计达到设置里的「不接话观望次数」（默认 3，沿用 `talk.noActionLimit` 字段）即可 `qq_sleep`；某次等待空超时也可退场，之后来了新消息许可失效；成功 `qq_say` 清零。晚安/拜拜、插件请求退场仍可免待。`preSleepWaitMs`/`privateQuietMs` 保留为 `tickChats` 的静默自动沉睡阈值，不再作为 `qq_sleep` 的等待门槛；`startTurn` 用触发消息的 `receivedAt` 作为本轮起点，避免刚进来的消息被当成上一轮内容。工具返回和提示词改用 `observationCount` / `observationLimit` / `sleepReady`；设置页文案改为「不接话观望次数」。
- **验证**：更新 `talk-test`、`chat-tools-test`、`tool-wait-test`、`wait-exit-test`、`goodnight-test`、`mute-test`、`prompt-rules-test` 等回归并补观望累计、清零、空超时许可失效、晚安免等场景；全量 **84/84 通过，54.3 秒**（Node v24.22.1）。文档与 `package.json` 同步到 3.5.43；本轮未打包。

## 3.5.42 — 修复 GBK 替换字符导致发送前误报（2026-12-28）

- **问题**：定时早安天气任务包含 `☀️` 等 emoji 时，驱动按 CP936/GBK 逐字节输入会把 emoji 规范为 `?`，但回车前 `expected` 仍用原始 Unicode 文本构造。日志因此出现「未发送：输入框内容与预期不一致，没有按回车（读到 13 字，预期 13 字）；本次输入已撤回」：输入其实已经成功，只是等长文本里的 emoji 与 `?` 不同，安全校验误判并在发送前撤稿。
- **改动**：`resources/qqnt-driver.ps1` 新增 `ConvertTo-GbkRoundTrip()`；普通发送的 `$roundTrip`、fallback plan 及多段文本的每个 text part（规范化 CRLF 前）统一先走该函数，`expectedBuilder` 与实际 `WM_CHAR` 使用同一份规范后文本。`encodeReplaced` 与回执警告继续保留：emoji 等非 GBK 字符仍会显示 `?`，这次修复的是误报失败，不改变 GBK 输入限制。`tests/qqnt-transport-test.mjs` 更新源码契约，确认 plan、text part 与 expected 使用同一轮转换。
- **验证**：`qqnt-transport-test.mjs` 114→115 项，`mention-syntax-test.mjs` 32 项；全量 **84/84 通过，54.3 秒**（Node v24.22.1）；驱动 PowerShell 5.1 解析 0 错误并保留 UTF-8 BOM。真机私聊发送含 `☀️` 且带换行的回归文案成功：`sent:true,confirmed:true,inputVerified:true,encodeReplaced:true`，QQ 中两行显示在同一气泡，emoji 按已知限制显示为 `??`。文档与 `package.json` 同步到 3.5.42；本轮未打包。

## 3.5.41 — 换行与清稿不再设置全局 Ctrl（2026-12-27）

- **问题**：3.5.40 用 `keybd_event` 临时设置系统 Ctrl 来实现 Ctrl+Enter（换行）和 Ctrl+End（清稿）。虽然不切前台，但约 0.2 秒内用户前台程序可能收到意外 Ctrl 修饰，不符合“后台聊天完全不影响实机操作”。
- **改动**：`resources/qqnt-driver.ps1` 移除 `keybd_event` / `GetAsyncKeyState` 调用，新增 `Send-ThreadKeyChord($render, $modifierVk, $keyVk)`：只把驱动线程附到 QQ 渲染 GUI 线程，保存共享键盘状态，仅在 `SetKeyboardState` 的线程内副本置 Ctrl 位，发 Ctrl+Enter/Ctrl+End 窗口键消息，最后在 `finally` 恢复原状态并 `AttachThreadInput(..., $false)`。`Send-EditorLineBreak()` 与 `Send-CtrlEnd()` 均改用该 helper；修饰键/主键参数化，便于按其它输入框的实际换行手势适配。`tests/mention-syntax-test.mjs` 更新为断言线程内键盘状态、恢复/脱离，并禁止全局键盘调用。
- **验证**：全量 **84/84 通过，66.7 秒**（Node v24.22.1；驱动 Windows PowerShell 5.1 解析 0 错误且保留 UTF-8 BOM）。真机私聊在其它程序为前台时发送两行成功、全局 Ctrl 采样始终未按下且前台窗口未变化；创建两行旧草稿后发送新消息返回 `draftCleared:true,confirmed:true`，同样无全局 Ctrl/前台变化。本轮未打包。

## 3.5.40 — qq_say 单条消息保留换行（2026-12-27）

- **问题**：模型在一条 `qq_say` 字符串里用 `\n` 写段落时，`sayMessageParts()` 会把所有空白压成一个空格，旧驱动也不会在编辑框里插入新行；NTQQ 的输入框里只剩一行，@ 后直接换行还可能被当作空白跳过或提前提交。
- **改动**：`lib/util.js` 逐行归一横向空白但保留 `\n`（CRLF/CR→LF），一条字符串仍只发送一个气泡；`resources/qqnt-driver.ps1` 按 LF 分段，普通行继续 `WM_CHAR`，段间调用 `Send-EditorLineBreak()` 用临时 Ctrl 状态和 Ctrl+Enter 窗口键消息，并核对 `ProseMirror-trailingBreak` 数量增加后才输入下一行，空行也保留。@ 后只跳过字面空格或 Tab，不再吞换行。提前提交返回 `linebreak_submitted` 且按 `uncertain` 报告、不重发；新行未生效或内容变化时清稿并返回 `linebreak_failed` / `linebreak_changed`。`Ctrl+End` 清稿同样使用短暂真实 Ctrl 状态；该状态约 0.2 秒、不切系统前台，但前台恰在此时按键可能受 Ctrl 修饰影响。相关说明同步到工具描述与文档。
- **验证**：`qq-say-format-test.mjs` 23→27 项、`mention-syntax-test.mjs` 24→31 项；全量 **84/84 通过，67.5 秒**（Node v24.22.1）；`node --check` 通过，驱动 PowerShell 解析 0 错误且保留 UTF-8 BOM。真机私聊无 @ 多行（含空行）与群聊 `@洛炙羽` + 多行（含空行）均 `sent:true,confirmed:true,inputVerified:true`；QQ 实际显示为真实蓝色 @ chip 和同一气泡多行。文档与 `package.json` 同步到 3.5.40；本轮未打包。

## 3.5.39 — 数据根迁移带上已验证可用的 extras（2026-12-27）

- **问题**：3.5.36 起数据根迁移只复制账号目录，3.5.38 补上了当前账号绑定的 DSH QQ 会话，但旧根 `extras/` 中的天气等自备功能没有跟过去；迁移后设置页已指向新根，可选功能和工具却仍只存在于旧根。
- **改动**：`lib/features.js` 记录实际加载与工具注册结果，`migratableFeatureDirs()` 只选当前数据根 `extras/` 内真实加载、且成功注册至少一个工具或提供 `taskData` 的普通目录；未加载、注册失败、越界或位于其它目录的模块不搬，没有可用功能时不创建 `extras/`。`lib/migrate.js` 把账号目录与选定功能目录都放进 staging、逐文件核对后再发布，目标已有同名功能目录则整个迁移拒绝，失败隔离坏目标且旧数据与旧指针不动。`index.js` 切换数据根后从新根重新加载功能，并刷新活跃会话的工具注册；加载新根功能失败只警告，不回滚已成功的数据根迁移。相关文档补充迁移范围与限制。
- **验证**：新增 `tests/extras-root-migration-test.mjs` 7 项，更新 `migration-release-test.mjs` 的数据根迁移契约；全量 **84/84 通过，74.7 秒**（Node v24.22.1）。本轮未打包。

## 3.5.38 — 数据根迁移同步迁走当前账号绑定的 DSH 会话（2026-12-27）

- **问题**：3.5.36 起数据根迁移会复制账号数据并切换 `dataRoot`，但 DSH QQ 会话仍留在旧根 `workspace` 下。设置页已经指向新目录，DSH 聊天会话仍按旧 `header.cwd` 归在默认工作区。
- **改动**：数据根账号数据复制校验通过后，只挑选当前账号 `state.agentSessions` 绑定的 `dsh-QQntFishbowl-*` 会话，复制并改写会话文件到新数据根的 `workspace`、更新 cwd/header 索引并迁移 DSH 工作区成员关系；其它账号、未绑定会话和同一数据根内其它会话不动。活跃中的绑定会话安全拒绝、不强行抢占；插件监听 `agent/disposed`，会话释放后或下次启动时自动再试。目标已有同名会话不覆盖；失败会回滚会话移动与数据根指针、继续使用旧目录，并保留备份。
- **验证**：新增 `tests/session-root-relocation-test.mjs` 8 项；全量 **83/83 通过，43.4 秒**。本机重载时两个已绑定聊天正在 DSH 中使用，插件按设计暂缓迁移；用户重启 DSH 后，日志确认两个会话已迁移并挂回新工作区。两份会话日志的 `header.cwd` 均为 `G:\工作文件夹\dsh-QQntFishbowlData\workspace`；DSH `workspace.json` 的旧分区已不再包含这两个会话，新分区包含两者；迁移 manifest 为 `phase:"done"` 且旧会话备份文件存在。文档与 `package.json` 同步到 3.5.38；本轮未打包。

## 3.5.37 — 新版 NTQQ 后台输入改用内部激活与键盘选择 @ 候选（2026-12-26）

- **问题**：NTQQ 9.9.38 在其它程序处于系统前台时忽略旧的窗口消息鼠标点击，输入框不再建立内部焦点；旧的后台发送方式可能无法输入，真实 @ 的候选也无法由窗口消息点击选中。通过 UIA `Invoke` 或把 QQ 切到前台可以选中，但会抢占用户的系统前台和键鼠。
- **实现**：`resources/qqnt-driver.ps1` 在系统前台不是 QQ 时，先向 QQ 主窗口发 `WM_ACTIVATE(WA_ACTIVE)` 让 Chromium 为输入框建立内部焦点，不调用 `SetForegroundWindow`；随后仍用窗口消息定位光标、逐 GBK 字节输入、清旧稿与验证。发送结束的 `finally` 发 `WM_ACTIVATE(WA_INACTIVE)` 归还临时焦点，失败路径也执行。@ 候选改为按可见名字完全一致定位后用键盘选择：首项默认高亮，Down 移动，确认候选列表仍在且同名后 Enter 选择，再验证 `editor-el__at` chip；不再用窗口消息点击候选。清旧稿、发送前校验与失败撤回逻辑保留。
- **验证**：`tests/qqnt-transport-test.mjs` 112→114 项，新增“@ 候选使用 Down/Enter 选择且不使用窗口消息点击”和“后台发送使用 WM_ACTIVATE 并在结束时归还临时焦点”的静态回归。全量 **82/82 通过，40.8 秒**；Windows PowerShell 5.1 解析驱动 0 错误、驱动保留 UTF-8 BOM。真实 Windows + NTQQ 9.9.38 验证：旧@草稿自动清空后普通消息成功发送；DSH 保持系统前台时群聊真实 @ 提及发送成功并显示蓝色提及；其它程序占据系统前台、DSH 在后台时普通消息发送成功，系统前台全程未切到 QQ。文档与 `package.json` 同步到 3.5.37；本轮未打包。

## 3.5.36 — 数据根迁移改为全新目录复制并核对（2026-12-24）

- **用户设计（R03）**：数据根迁移只在当前没有活动会话回合时可用；用户指定新目录后复制当前账号数据，再核对新旧内容。内容不一致则失败并继续使用旧目录数据；一致才把指针切到新目录。旧目录完整保留，是否删除由用户决定；失败不改指针。若仍连着 NTQQ，迁移前后按原连接状态自动断开/重连。
- **实现**：`lib/migrate.js` 的 `applyDataRootMigration()` 去掉 `merge` / `overwrite` 分支：目标账号目录必须不存在或为空，已有任何内容返回 `target-not-empty`；账号数据先复制到目标根下的 migration staging，逐文件比对源/暂存/发布后清单与 SHA-256，并校验 `notes.bin`/`notes.key` 成对关系；发布前再次确认目标为空，发布后清单不一致则隔离坏目标；源清单在迁移期间变化也拒绝。`index.js` 先检查 `engine.hasOpenTurns()`，活动回合直接 409 且不触碰目标、不断开、不改指针；再校验目标可写并执行迁移，仅在成功且指针写入后切换 store/notebook/cwd；失败保留旧指针与旧数据，原在线才重连。`client.js` 移除合并/覆盖按钮与 `needChoice` 分支，只保留迁移到全新目录/回默认根，并明确旧目录不删除。
- **验证**：重写 `tests/data-root-migration-test.mjs` 为 12 项（全新/空目标、非空拒绝、文件/同路径/缺源、notes 成对、复制中源变化、staging 篡改、目标竞争、发布后不一致隔离）；`migration-release-test` 17→18 项，`settings-linkage-test` 13 项更新迁移 API/旧分支断言；全量 **82/82 通过，41.1 秒**，`node --check` 通过。文档与 `package.json` 同步到 3.5.36；本轮未打包。

## 3.5.35 — 审计裁定修复：锁身份、主动检查计时与记忆切换（2026-12-24）

- **范围**：按用户对 V3.5.34 审计报告的逐项裁定，修复 R02（旧驱动退出误删新锁）、R03（会话迁移 manifest 写失败仍推进）、R04（主动检查间隔改动不立即重排）和 R06（记忆系统切换未同步重建）；R01 仅明确“单实例只操作对应 NTQQ 客户端”的功能边界，R05 仅调试使用不改，R09 仅在文档注明“插件重载或账号切回会重置当前窗口计数”。
- **R02 锁归属**：`lib/qqnt.js` 把 `hello` 返回的该次驱动锁记录随子进程保存；`clearLockIfOwned()` 必须由锁记录确认 `pid`、进程启动时间 `startedAt`、可执行文件和驱动路径都与旧实例一致才删除，只有 PID 相同不再删锁。旧进程的迟到退出回调不会清掉复用同一 PID 的新驱动锁。
- **R03 会话迁移 fail-closed**：`lib/migrate.js` 的 `writeSessionManifest()` 改为返回 `{ok,error}`。初始 `pending` manifest 写失败时不复制、不移动、不发布；`staged` 写失败进入失败清理；源目录已移到 backup 后 `source-moved` 写失败立即把源移回原位且不发布目标。其他只影响诊断/收尾的 manifest 写失败记警告。数据根迁移仍只在活动回合已退场（否则 409）并断开 QQ 后执行；成功是完整复制并校验，旧目录保留由用户决定删除，失败提示并保留迁移前的数据根，不半切换。
- **R04 主动检查计时**：`lib/engine.js` 用 `proactiveEpoch` 标记启动世代；配置保存时 `proactive.enabled`、总开关或 `checkMinMs` / `checkMaxMs` 改变会立即重启循环按新间隔重排，旧 epoch 的 timer 到点也不执行、不重排，不会盖掉新计时器。
- **R06 记忆系统切换**：`/memory` 与 `/config` 的 `memory.enabled` 值变化均先 `settleTurns('切换记忆系统')`（停不下来 409，不保存），保存后调用 `syncMemoryTools()` 并按需补/注销历史搜索工具，再 `invalidateAll()` 重建全部会话；重建失败只记日志，不产生未处理的拒绝。
- **验证**：`qqnt-transport-test` 108→112 项、`session-migration-integrity-test` 13→15 项、`proactive-test` 新增主动计时器四项共 15 项、`settings-linkage-test` 11→13 项；全量 **82/82 通过，41.3 秒**，`node --check` 通过、驱动 `parse-errors=0`。README、DETAIL、TESTING、PRIVACY、THIRD_PARTY_NOTICES、UI-PROFILE-PLAN 与 `package.json` 同步到 3.5.35；本轮按用户要求在重载后完成去隐私化打包。
- **发布包**：`dsh-QQntFishbowl-v3.5.35.zip`（132 文件；沿用公开白名单，排除内部方案/审计文档、`extras/`、账号与运行配置；作者署名按既有发布说明保留）。

## 3.5.34 — 上下文保留的每日触发改为持久记录（2026-12-23）

- **问题**：`lib/context-ttl.js` 原先把「每个会话每个触发时刻最多执行一次」只记在进程内 `Map`。插件重载、重启或切回账号后，同一个触发时刻会再次命中；日志中同一群会话同一自然日出现多次清理，重复都与插件重载相邻。改触发时间也有边界问题：旧的 `lastRuns` 只存一个时间戳，前一天旧时间执行过、当天还没到新的时间就把触发时间改晚，会把昨天的新时刻当成今天已到点，立刻补清。
- **修复**：账号状态新增 `contextTtlRuns { scheduleTime, baseline, sessions }`，`lib/store.js` 的默认状态与 `STATE_OBJECT_FIELDS` 同步包含它；`lib/context-ttl.js` 在触发时间首次建立或变化时，以当前最近一个触发时刻为基线并清空会话记录，只从下一个触发时刻生效；每个会话记住最后执行到的 occurrence，`occurrence <= baseline` 或 `<= 该会话 lastRun` 时不再执行。没有可清理的过期前缀也记为这一时刻已处理。记录里的基线不是有限数字时按首次规则自愈重设；状态保存失败只记警告，不打断清理或模型请求。涉及 `lib/context-ttl.js`、`lib/store.js`。
- **验证**：`tests/context-ttl-test.mjs` 22→27 项，覆盖首次建立/改时间不补清、改晚不抢跑、重载与切回账号不重跑、并发与账号隔离、坏基线自愈、保存失败不打断清理；全量 **82/82 通过，39.7 秒**。README、DETAIL、TESTING、PRIVACY、THIRD_PARTY_NOTICES、UI-PROFILE-PLAN 与 `package.json` 同步到 3.5.34；本轮未打包。

## 3.5.33 — 修复未发送草稿卡死，qq_say 支持真实 @群友（2026-12-21）

- **草稿卡死**：用户反馈 NTQQ 输入框里存在未发送草稿（尤其是 @ 提及留下的编辑块）时，后续 `qq_say` 会被旧的 `editor_has_draft` 保护一直拒绝，草稿无法自行清掉而所有消息都发不出；实测 `qq_say` 写 `@昵称` 只会进入草稿/候选，不会成为真实 @。3.5.31 的草稿保护按用户本轮确认改为「**一律自动清空后发送**」；发送目标复核、GBK 回读、回车前校验、未确认不重发仍保留。
- **自动清稿与真实 @**：新增 `lib/mentions.js` 的 `parseOutgoingText()`，解析 `@昵称`、`@{含空格昵称}`、`\@` 字面量并跳过邮箱；`lib/qqnt.js` 在 `text` 之外发送结构化 `parts`。驱动 `Invoke-SendText` 点击输入框后先 `Ctrl+End` + `Backspace`（@ chip 一次整体删除）并回读确认清空，再按 `parts` 逐段输入。遇到 mention 时输入 `@name` 唤出 QQ 的 `editor-at-panel`，按可见名字完全一致点击 `editor-at-panel__item`，并验证编辑器出现 `editor-el__at` chip；输入文本和所有 chip 顺序都与计划一致才按 Enter。旧稿清不掉返回 `draft_clear_failed`；候选缺失/点击或插入失败/验证不一致分别返回 `mention_not_found` / `mention_not_clicked` / `mention_not_inserted` / `mention_unverified`，不按回车并尽力撤回本次输入。回执新增 `draftCleared`、`editorBefore`/`editorAfter`、`original`/`expected` 等；`qq_say` 参数说明同步。
- **验证**：新增 `tests/mention-syntax-test.mjs` 24 项；`tests/qqnt-transport-test.mjs` 104→**108 项**，覆盖结构化 parts、mention 失败的 `not_sent` 判定和 `draftCleared` 回执，旧 `flush` 草稿保护仍有回归。全量 **82/82 通过，41.3 秒**。真机群聊实测：旧 @ 草稿下调用 `qq_say` 发普通文本返回 `draftCleared:true, confirmed:true` 且消息真实显示；含 @ chip 的旧草稿被清后重新 @ 洛炙羽成功显示蓝色真实提及且对方确认可见；未知昵称返回 `mention_not_found`、未发出且输入框清空。README、DETAIL、TESTING、PRIVACY、THIRD_PARTY_NOTICES、tools/probes/README、UI-PROFILE-PLAN 基线注记与 `package.json` 同步到 3.5.33；本轮未打包。

## 3.5.32 — 唤醒上限改为每 X 分钟最多 Y 次，收件箱与日志按入站顺序（2026-12-19）

- **唤醒频率上限**：撤销硬编码的每分钟/每小时双上限，改为单个可配置滑动窗口 `talk.wakeWindowMinutes` / `talk.maxWakePerWindow`（「每 X 分钟最多 Y 次」，默认每 1 分钟最多 1 次；分钟 1–1440、次数 1–600），设置页用两个数字输入框编辑。`ChatEngine.decide()`、`queueWave()` 和 `maybeProactive()` 共用 `wakeLimit`/`wakeLimitState`/`noteWake`；普通唤醒记录名额，@ / 引用 / 叫名字 / 听关键词等直接唤醒不占名额。
- **收件箱与日志顺序**：用户报告轮次进行中的「收」日志顺序（32、31、33）与群聊消息不一致。根因是 `handleMessageForEpoch` 并发处理多条消息时，先 `await` 图片/引用图识别再写日志和 `noteInbound`，识别耗时不同导致完成顺序乱。现将轮次中的「收」日志提前到 await 前；`noteInbound` 插入后按入站 `seq` 稳定排序，`qq_wait_for_messages.newMessages` 随之一致。退场链路核对后无 bug：模型正常调用 `qq_sleep` 后 `step/end`、`turn/end` 均完整，未改退场逻辑或延迟。
- **测试**：新增 `wake-limit-test.mjs` 20 项、`inbox-order-test.mjs` 12 项；`default-config-reset-test`、`settings-audit-test` 对齐新字段。全量 **81/81 通过、42.6 秒**；ESLint 0 error / 0 warning。README、DETAIL、TESTING、PRIVACY、THIRD_PARTY_NOTICES、tools/probes/README 与 `package.json` 同步为 3.5.32。按用户要求本轮未打包。

## 3.5.31 — 按 V3.5.29 审计报告加固发送、初始化、迁移与管理接口（2026-12-19）

- **范围**：对照 `docs/Fishbowl V3.5.29 完整代码审计报告.txt` 与 `docs/Fishbowl V3.5.29 审计问题修复方案.txt` 处理 A01–A24（M01–M18）。用户确认取消 M08（跨账号按聊天类型+显示名续用原 Agent 是有意设计，不改 chatKey/转写格式）；A09 亦补修。版本稳定并完成真机验证前不打包。
- **发送目标与 UIA（A01/A15/A16/A19/A20，M01/M04/M05/M15/M16）**：发送请求携带聊天类型/标题/稳定 ID 上下文，驱动在最终输入前校验目标聊天、进程/窗口及延迟操作的对象；未知聊天类型返回 `unknown` 并拒绝高副作用操作。发送前发现用户草稿默认拒绝覆盖，不再用无保护 Backspace 清空。区分输入、已提交与最终交付未知；GBK 替换或以原文不符不再误判为未发送/触发重发。贴图、图片、whois、采集、定位等延迟操作复用同一执行期校验。
- **Agent 生命周期（A02/A03/A07/A08，M02/M03/M06/M07）**：临时恢复的 Agent 被正常聊天接管前必须完成幂等 setup；`restrict`/`guard` 未确认安装时 fail-closed，并有安全状态记录与修复后重试入口。恢复查询区分存在/不存在/未知，未知时有限重试且不创建新世代。账号切换经统一闸门停止新入站与自动任务、等待/终止旧回合后切换；旧账号在途 poll、摘要、定时任务、whois、发送等异步结果按账号目录+epoch 丢弃，不写新账号；跨账号续用同一 Agent 的能力保留。
- **数据保护与迁移（A04/A10/A11/A12/A13/A17/A18/A21/A22，M09–M12）**：迁移会话先 staging、校验 header/ID/cwd/事件与 delivery，验证成功才发布并保留旧备份；数据根与旧目录迁移逐文件校验数量、大小、SHA-256、`notes.bin`/`notes.key` 成对关系，merge/overwrite 可回滚；旧实例释放先行且必须等其完成；Workspace 仅在所有会话迁移完成后清理；旧账号布局按内容合并并记录冲突。`state.json` 解析失败进入保护/隔离流程，不再按 2048 字节阈值静默覆盖；`notes` 加密文件与密钥用临时文件事务化并复验；聊天 JSONL 坏行有位置/原文诊断与隔离，不静默丢弃或覆盖。
- **系统进程与管理面（A05/A06/A23/A24，M13/M14/M17/M18）**：驱动锁带 PID + 进程创建时间 + 可执行路径/命令行校验，确认归属前不 taskkill，退出按实例身份清锁。管理 API 托管在 DSH 鉴权后，额外要求 DSH owner 主体，Origin 与 Host 同源校验，不再把固定头标记当凭据；`imagePath` 仅允许 realpath 位于当前数据根或插件临时前缀内的常规文件。隐私说明区分模型上下文 TTL、本地聊天转写和 DSH 原始会话三种生命周期；README/DETAIL 说明 extras 在插件进程内以同权限运行而非沙箱、加载路径做 realpath 限制且单个 extras 失败不拖垮主体。
- **验证**：系统 Node v24.22.1 与 DSH 自带 Node v24.22.3 全量测试均 **79/79 通过**（41.7s / 42.0s）；ESLint no-undef/no-unused-vars 0 error / 0 warning。新增审计回归测试 15 个文件（`account-legacy-merge`、`account-switch`、`api-access`、`chatlog-damage`、`data-root-migration`、`features-security`、`migrate-legacy-dir`、`migration-release`、`notebook-transaction`、`send-safety`、`session-migration-integrity`、`session-purge-safety`、`session-safety`、`state-corruption`、`transcript-isolation`），并扩展 `qqnt-transport-test` 至 104 项。详见 `docs/TESTING.md`。
- **未做/待验证**：未打包；未在本轮进行真实 QQNT/UIA 端到端、DSH 重载/账号切换长跑或 PowerShell 实机发送验收；Node/zstd 目标环境兼容测试已通过，但实际 QQ 窗口切换、草稿、管理员 API 访问控制与迁移中途崩溃的真实环境演练仍需按方案验收。

## 3.5.30 — 修复引用消息导致工具输出校验失败（2026-12-19）

- **问题与根因**：模型反馈“被引用消息卡住”。真机会话 01:04–02:47 共出现 9 次 DSH 工具输出校验失败（8 次 `qq_wait_for_messages`、1 次 `qq_history_search`），报错 `"value.newMessages[0].quote" must be an object` / `"value.hits[2].quote" must be an object`。`normalizeQuote(null)` 返回 `null`，无引用的普通新消息实际带 `quote:null`；`lib/session.js` 的 `TOOL_QUOTE_SCHEMA` 却只声明 `type:'object'`，DSH 输出校验因此拒绝整个等待结果，模型读不到后续消息。
- **修复**：`TOOL_QUOTE_SCHEMA` 改为 DSH 校验子集支持的 `oneOf：[{type:'object', …}, {type:'null'}]`，`quote.rect` 同理支持对象或 `null`（DSH 不支持 `type` 数组或 `anyOf`）。`qq_wait_for_messages.newMessages[]`、`qq_history_episode.rows[]`、`qq_history_search.hits[]` 三处共用此 schema，全部恢复接收无引用普通消息。
- **验证**：`tests/quote-test.mjs` 由 55 项增至 **57 项**（新增 `history` 与 `wait` 的 quote/rect 可空分支断言）；用当前 DSH 的 `validateJsonSchemaValue` 实测真实 `waitInTurn` 返回的 `quote:null`、带 `rect:null` 的引用对象，以及历史行/命中 schema，均 0 violations。全量 `node tools/run-tests.mjs` → **64/64 通过，29.6 秒**。README、DETAIL、TESTING、PRIVACY、THIRD_PARTY_NOTICES、`UI-PROFILE-PLAN.md` 的版本实施记录与 `package.json` 同步到 3.5.30。
- **发布包**：`dsh-QQntFishbowl-v3.5.30.zip`。

## 3.5.29 — 设置页链路、收藏表情权威性、extras 与失活代码清理（2026-12-19）

- **未定义变量**：`lib/engine.js` 的 `runTask()` 通用查询直连 `lookup()` 分支不再传入不存在的 `city` 参数，`查一下…` 类定时任务不再抛 `ReferenceError: city is not defined`；`client.js` 的 `TaskEditor` 补解构 `onReset`（恢复默认任务按钮）。ESLint `no-undef` 0 报错，清理多处从未使用的导入、变量、遗留模型选择状态与失活常量（`clockOf`、`turn`、`DEFAULT_TIMEOUT_MS`、`takeFolderItem` 等）。
- **收藏表情同步以 QQNT 当前收藏为准**：驱动 `Get-AllStickerCells` 滚完整面板，`usable` 只统计带可用指纹的格子，`partial = max(0, cells - usable)` 不再硬编码为 0；同步层只在 `panel > 0 && partial === 0 && usable > 0` 时按面板删减，失败/空扫/不完整扫描都保留旧库并从磁盘原图目录补建。`lib/qqnt.js` 透传 `usable`；`sticker-sync-test` 由 11 项增至 15 项。
- **四页统一底部保存**：`client.js` 的「日志与测试」页补上底部保存按钮，演练模式、跳过原因、上下文条数等草稿改动可落盘。保存改为按值判断是否改动人设/系统注入（不再把每次保存都当改提示词并触发 `settleTurns`/重建）；改人设或系统注入时重建**所有活动 QQ 会话**，不只当前会话；改昵称仍正确触发人设卡文中的旧名同步。
- **设置页与实际生效链路对齐**：安静关键词编辑框保存原始文本、保存时再按逗号/换行拆分，逐键输入逗号/换行不再被吞；会话白名单只按逗号/换行分项，保留含空格的昵称；显式空关键词可关闭关键词唤醒；保存后用服务端结果回填 `lists`；`fromConfig` 的兜底默认值对齐 `defaultConfig()`；`api()` 把非 2xx/`ok:false` 的响应 `status/data` 挂到错误对象，数据根迁移的 `needRisk`/`needChoice` 分支可到达；`/tasks/run` 被静默/高峰/未连接挡时在顶层返回 `ok:false` 和具体 `error`，页面显示原因；保存任务保留未知字段（如 `weather`/`sticker`）。
- **可选功能 extras**：`lib/features.js` 从当前解析出的 `rootDir`（自定义 `dataRoot` 也生效）加载，动态 `import()` 带 mtime 查询串避开 ESM 缓存；模块必须有 `registerTools` 或 `taskData`，只有 id 的空壳记警告并跳过；启动等 extras 加载完再注册全局工具。README、DETAIL、PRIVACY 与 extras README 同步更新。
- **联网话术与清理**：移除 `extras/weather/index.mjs` 的天气工具/任务返回中的“仅供参考、请自行核实”免责话术；普通 `qq_search` 工具原本不附免责说明，未新增免责话术。
- **验证**：`tests/settings-linkage-test.mjs` 新增 11 项覆盖设置值到行为的联动；`features-test` 9 项补充空壳校验；全量 **64/64 通过，29.6 秒**；ESLint 0 error / 0 warning，`node --check` 与驱动 `parse-errors=0`。README、DETAIL、TESTING、PRIVACY、THIRD_PARTY_NOTICES、`UI-PROFILE-PLAN.md` 的版本实施记录与 package.json 同步到 3.5.29。
- **发布包**：`dsh-QQntFishbowl-v3.5.29.zip`；独立解包复测 **64/64 通过，29.7 秒**。

## 3.5.28 — 机器人成为被引用对象时直接唤醒（2026-12-19）

- **问题根因**：真机日志 01:01:24 洛炙羽引用蓝色大肥鱼发出的图片（`quote.self=true, quote.sender=蓝色大肥鱼, quote.kind=image`），日志却是 `未回复：沉睡中：没被叫到`；直到 01:03:37 用户 @ 蓝色大肥鱼才唤醒。`ChatEngine.decide()` 只检查 `msg.atSelf`（驱动从未置 true），而 `quoteIsSelf()` 已经存在却只在展示/看图逻辑中使用。设置页 `talk.atMention` 的文案一直是「被 @ 或引用时叫醒」，实现漏了「或引用」。
- **修复**：`lib/engine.js` 的 `decide()` 取 `text = String(msg.text ?? '')`、`quotedSelf = talk.atMention && quoteIsSelf(msg.quote, { selfName: config.persona?.name })`；`quotedSelf` 并入 `direct`，正文为空时也能通过无文本守卫。唤醒理由显示「对方引用了你的消息（回复对象是你）」，`engage()` 的直接唤醒判断同步识别 `quoteIsSelf`/引用理由。引用原文本身仍不参与关键词/名字/问题等判据，也不影响本次消息正文；`talk.atMention` 关闭时引用不再唤醒。
- **测试**：`tests/quote-test.mjs` 由 49 项增至 **55 项**：自引用直接唤醒（`reply:true, direct:true`）、`quoteIsSelf` 使用 `self`、引用机器人但正文为空仍唤醒、关闭 `talk.atMention` 后不唤醒、无引用空正文不唤醒、别人引用不单独唤醒。全量 `node tools/run-tests.mjs` → **63/63 通过，29.8 秒**（文档校准后多次复跑为 30.7–31.2 秒）。
- **文档**：README、DETAIL §3.4/§4.3、TESTING 与 `UI-PROFILE-PLAN.md` 的版本实施记录同步到 3.5.28；发布包 `dsh-QQntFishbowl-v3.5.28.zip`。
- **文档校准（2026-12-19，晚于发布包）**：按当前代码和两份只读审计报告校准项目文档，不改运行时代码：README 的操作入口、默认值、环境版本与限制；DETAIL 的命令/路由/工具清单、配置字段、参与模型和目录说明；TESTING 的 63 个测试文件结果表、分项计数和测试环境；PRIVACY 的转写、收藏表情识图与原图匹配；SESSION-MIGRATION、ENCODING-NOTES、额外模块与探针的 README；重跑 `tools/audit-upstream.mjs` 后同步 README/THIRD_PARTY_NOTICES/UPSTREAM-AUDIT（96 个自有文件、最高 5.2%、生产代码 2.0%）。校准后多次全量测试 **63/63、30.7–31.2 秒**；本轮未实施 `docs/UI-PROFILE-PLAN.md` 的方案（只同步了基线数字），也未重新打包。

## 3.5.27 — 引用原文与回复分块读取，补全引用图片、文件和 @ 目标（2026-12-19）

- **背景**：3.5.25 已把引用从正文里剥离并存入 `quote`，但提示词里仍是「回复正文 + 一行『引用』摘要」，引用原文在回复之后、读起来分不清谁在回谁；引用里的图片只保留文字 `[图片]`，模型看不到图片内容；引用文件与回复者发出的文件也只有一个文本文档摘要。本轮按用户确认的语义改成「引用原文在前、本次回复在后」的分块读取，并补齐引用图片、文件关系与 @ 目标。
- **驱动层**：`resources/qqnt-driver.ps1` 的 `quote` 由 `{sender,text,kind}` 扩展为 `{sender,text,kind,rect,self}`：引用里的图片（≥24×24）单独记 `rect`（不覆盖本次正文的 `rect`），`self` 标记引用的原消息是否自己发出；引用表情折算为 `sticker`+`[表情]`，引用文件卡折算为 `file` 保留文件名/大小，并优先于其中的缩略图类型；解析时跳过图片的 `true`/`false` 开关文本。引用子树仍整棵从正文扫描中排除。驱动文件保持 UTF-8 BOM。
- **引用规范与拼装（`lib/quote.js`）**：`normalizeQuote` 返回 `{sender,text,kind,rect,self}`（sender≤80、text≤400、空白折叠、空摘要按类型补齐、rect 校验）；新增 `quoteIsSelf()`、`extractMentions()`、`formatQuote()`、`withQuote()`。原文块为 `【引用原文】来自 …（群聊/私聊…）…`（文本/图片/表情/文件分别说明，原文 @目标另列）；回复块以 `【回复】` 开头；回复本身是文件时明确写出「发送者 用文件回复了上面的消息」、文件 @目标/公开群文件说明，并声明这是回复者的文件、不是引用原文里的文件。
- **看图边界**：普通消息图片仍由 `inboundImageNote()` 描述；新增 `inboundQuoteImageNote()` 只对**别人**的引用图片且有 `quote.rect` 时截取引用的 rect 并交给视觉模型，描述放在 `【引用原文里的图】…`；引用的是自己发的图（`quote.self` 或发送者等于人设名）不重看，只标明模型无法查看。当前回复自身带图仍作为 `【这条回复里的图】…` 保留；不再把引用缩略图当成本条附件，也不拿当前消息的 rect/y 兜底。引用图描述按 `${messageId}:quote` 缓存，避免重复视觉调用。
- **上下文与工具 schema**：`lib/engine.js` 的转写、唤醒包【刚才这条】、最近 6 条切片、收件箱 `newMessages`、`qq_wait_for_messages` 返回、轮次摘要与 `qq_history_episode` 都使用同一 `withQuote()` 分段格式；`newMessages[]`（及 `qq_wait_for_messages` 工具 schema）增加 `quote` 与 `picture` 字段。`lib/session.js` 的历史行渲染和等待工具 schema 同步（`quote` 五字段）；`lib/qqnt.js` 指纹追加 `|引用:发送者|self|kind|text`，`lib/store.js` 历史搜索也匹配引用正文。唤醒判定、安静关键词、表情收集仍只看本次正文/本次附件，不看引用。
- **验证**：`tests/quote-test.mjs` 从 27 项扩到 **49 项**（引用五字段规范化、原文/回复分段、引用图与回复图分离、引用自己图不描述、文件回复与公开/@说明、等待返回/转写/摘要/搜索）。全量 `node tools/run-tests.mjs` → **63/63 通过，30.0 秒**。重载 `include:dsh-QQntFishbowl` 后日志显示插件加载、2 条 QQ 会话挂回分区、已连接 QQNT、自动聊天就绪、账号核对通过；本轮重载后尚无新的真机引用样本，待真实群聊补验（见 TESTING §5）。
- **文档**：README、DETAIL §3.3/§3.4/§4.3/§9.3/§10.2/§15、TESTING、PRIVACY、THIRD_PARTY_NOTICES 与 `UI-PROFILE-PLAN.md` 的版本实施记录同步到 3.5.27。

## 3.5.26 — 工具限制真正落地：restrict 修复与执行前守卫（2026-12-19）

- **问题根因**：3.5.16 的 `personaSetup` 仍用 `tools.definitions()` 取工具表，而实际 DSH 工具服务提供的是 `tools.getAll()`；同时把 DSH 保留的 `run_code` 放进了 `QQ_DENIED_TOOLS`，`tools.restrict({ deny })` 不接受这个保留名。结果 QQ 会话请求头里仍带着整包宿主工具（实测 25 个），人设和固定规则虽已注入，工具限制实际没有生效。
- **修复**：`selectDeniedQQTools()` 仍合并固定拒绝名单与当前注册的 `mcp__*` / 外来 `qq_*`，但不再传 `run_code`；`personaSetup` 优先用 `tools.getAll()`（`definitions()` 只留作旧测试夹具兼容）；`QQ_DENIED_TOOLS` 增加实际注入的 `cua_run_code`。重载后，新会话请求头从 25 个工具降为 15 个：仅 `cua_run_code` + 14 个 `qq_*`，宿主文件/命令/调度/子代理/插件管理/MCP/压缩等工具不再出现在 QQ Agent 的请求里。
- **剩余缺口与守卫**：DSH 的 `dsh-cua` 会把 `cua_run_code` 直接注册进每个 Agent 自己的工具层；`tools.restrict` 只过滤继承工具，所以这个名字仍可见。新增 `isQQDeniedToolName()`，并用 DSH 公开的 `tools.guard()` 对同一 `agentCtx` 安装一次执行前守卫：拒绝 `cua_run_code`、保留入口 `run_code`、`QQ_DENIED_TOOLS`、`mcp__*` 与外来 `qq_*`；`QQ_OWN_TOOLS` 放行，`web_search` 等会话工具不受影响。守卫只在调用前拒绝，不修改 DSH。`/prompt/system` 返回的 `tools.rules` 同步说明这个例外。
- **真机验证**：重载后 `/simulate` 让模型尝试调用 `cua_run_code`，会话日志出现 `tool/result isError:true` 和文案「工具 cua_run_code 已在当前 QQ 会话中禁用。请只使用 QQ 会话提供的 qq_* 工具。」，没有启动 CUA；随后按配置重建活动私聊会话并走一次带人设的 `raw` 模拟，最新 `system/message` 同时包含默认系统头、人设正文与四段固定规则（1006 字符）。`/prompt/system` 的文本与该同源拼装一致，`connected:true`。设置页也在独立 headless Edge（带签名登录 Cookie）中完成截图验收：已连接状态、系统注入默认文本、固定行为规则与固定工具包/限制只读区均正常显示，没有旧的两个默认按钮。
- **测试**：`tests/mcp-tool-deny-test.mjs` 增至 18 项（`tools.getAll()` 与 `tools.guard()` 夹具、拒绝 `cua_run_code`/`run_code`/宿主/MCP/外来 `qq_*`、放行自有工具、重复 setup 不重复安装）；`settings-350-test.mjs` 增 guard 幂等断言仍 12 项。全量 `node tools/run-tests.mjs` → **63/63 通过，30.3 秒**。
- **文档**：README、DETAIL §13.1/§13.3 与 TESTING 更新到 3.5.26，`UI-PROFILE-PLAN.md` 的版本实施记录增加本轮真机验收记录；发布包 `dsh-QQntFishbowl-v3.5.26.zip`。

## 3.5.25 — 引用消息拆分读取（2026-12-19）

- **问题根因**：QQ 的引用卡片与被引用内容位于同一个 `message` 节点的 `reply-element*` 里。旧 `Get-Timeline` 把整棵气泡里的 `Text`、`Image` 扁平收集，导致被引用的文字混进回复正文、引用缩略图被当成本条消息的图片（误判成图片或图片+文本）。引用对象变化时，旧去重指纹只看发送人和正文，也可能漏掉新回复。
- **驱动层**：`resources/qqnt-driver.ps1` 先收集引用子树的 RuntimeId，正文的外层和内层扫描都跳过它们。引用的第一个 `Text` 作发送者，后续文本作摘要；引用图片/表情/文件卡只折算成文字，不设置本条 `rect`，也不会把本条 `kind` 提升为 `image`。每条消息新增 `quote: { sender, text, kind } | null`（kind 为 `text` / `image` / `file` / `sticker`）。
- **Node 层**：新增 `lib/quote.js` 统一规范化（空白折叠、sender ≤80 字、text ≤400 字、空摘要按 kind 补 `[图片]`/`[表情]`/`[文件]`，统一格式 `「引用」发送者：摘要`）。`lib/qqnt.js` 透传 `quote`，去重指纹在原有发送人/自己/正文后追加引用段。`lib/engine.js` 把引用带入转写、唤醒包【刚才这条】与最近切片、收件箱 `newMessages`、`lastMessageUnfinished` 与轮次摘要输入；`lib/store.js` 让聊天搜索也匹配引用摘要。唤醒判据、安静关键词和看图仍只看本次正文与本次附件，被引用图片不触发视觉模型。
- **验证**：新增 `tests/quote-test.mjs` 27 项；全量 `node tools/run-tests.mjs` → **63/63 通过，30.9 秒**。真机快照验证了引用文本、引用图片、引用自己的文字、引用自己并附带本条图片四种情形：引用文本与本次正文分离，本次正文含图片时 `rect` 指向自己的图片，引用缩略图不会；引用表情/文件与长引用截断由规范化单测覆盖，真实样本仍待补测。重载插件后连接正常（`connected:true`，无启动错误）。
- **文档**：README、DETAIL §3.3/§3.4/§4.3/§9.3/§10.2、TESTING、PRIVACY、THIRD_PARTY_NOTICES 与 `UI-PROFILE-PLAN.md` 的版本实施记录同步到 3.5.25；发布包 `dsh-QQntFishbowl-v3.5.25.zip`。

## 3.5.24 — 移植指南改为“先关记忆系统、接入后再按需打开”（仅文档，2026-12-18）

- **记忆开关边界收紧**：明确建议移植期间先在设置页「人设与模型 → 记忆系统」关闭本插件自己的记忆功能（`config.json` 的 `memory.enabled=false`），等会话接入成功、确认能继续聊天后，再按用户的实际情况决定是否重新打开。
- **范围限定**：Fishbowl 的「记忆系统」只管它自己的转写、摘要、`qq_history_*` / `qq_search` 和上下文保留；关闭它不能替代对同一 DSH profile 中第三方记忆/注入插件的隔离。说明、速览、故障表和 DETAIL 的 §13.6 已同步。
- **仅文档**：`docs/SESSION-MIGRATION.md`、README、DETAIL 和本日志的措辞更新；运行时代码、工具、日志输出仍与 3.5.22 相同。测试结果见 `docs/TESTING.md` §4。

## 3.5.23 — 外部平台会话移植文档（仅文档，2026-12-18）

- **新增指南**：`docs/SESSION-MIGRATION.md` 详细说明从 OneBot/NapCat/Lagrange/NoneBot/Koishi 等其它平台移植已有聊天的完整流程：外部与 DSH 两侧备份、把导出记录整理成中性 user/assistant 文本、选择 ID 与 QQ 分区、用 DSH `sessionData`/`agents` 接口建立会话、登记 `state.json.agentSessions`、重挂工作区、验收和回退。
- **边界说明**：DSH 自带的 `dsh-deepseek-chat-import` 只支持 DeepSeek 官网导出；OneBot 等没有官方转换器。指南同时给出不写代码的“交接摘要”过渡办法，并说明 `qq_history_*` 不会自动索引导入的外部历史、默认 72 小时上下文保留与 DSH 压缩仍会影响长历史。
- **记忆/注入隔离**：说明 OneBot 等外部框架的记忆插件不会自动影响本插件；真正要隔离的是同一个 DSH profile 中的第三方记忆/注入插件。Fishbowl 的「记忆系统」开关只管它自己的转写、摘要、历史/搜索工具与上下文保留。（3.5.24 进一步改为建议移植期间先关闭本插件记忆系统、接入成功后再按需打开。）
- **回退说明**：开发过程中曾试加一条启动日志提示，收到“日志是口误、应写进文档”的反馈后已撤回；3.5.23 未加入任何恢复提示日志，运行时文件与 3.5.22 相同。README、DETAIL、TESTING、PRIVACY、THIRD_PARTY_NOTICES 的版本号和文档链接同步更新。
- **验证**：文档改动后全量 `node tools/run-tests.mjs` → 62/62 通过，29.5 秒；发布包沿用 108 文件白名单并新增 1 篇指南。

## 3.5.22 — 修复更名迁移后的旧会话重新挂载（2026-12-18）

- **问题**：3.5.21 的迁移改写了会话 header 的 `id/cwd/title`，但 DSH v4 会话里的 `session-log-deepseek/delivery-accepted` 事件仍带着旧 `qq-*` 的 `data.sessionId`。DSH 重新打开时校验失败（`session log ... is corrupt`），群聊的长会话 `dsh-QQntFishbowl-g-<群标识>-g21` 无法续用；插件随后按当前 `sessionGeneration` 临时分出了新的 `-g23`，看起来像“群聊窗口换了会话 ID”，原长会话留在磁盘上。
- **修复**：`lib/migrate.js` 的 `migrateSessionText()` 在首次迁移时同步改写 `delivery-accepted` 的 `sessionId`，并在同目录重扫时修复已经迁到新 id、但 marker 仍残留旧 id 的日志；`lib/session.js` 的 `boundId()` 识别 `state.json.agentSessions` 里已经带 `-gN` 的精确世代，不再叠加当前 `sessionGeneration`。`tests/migrate-rename-test.mjs` 增至 9 项，覆盖首次迁移的 marker 改写和已迁移文件的 marker 自愈。
- **恢复旧会话**：把活动账号的 `agentSessions` 中群聊值设为精确的 `dsh-QQntFishbowl-g-<群标识>-g21`，并把 `sessionGeneration` 对齐为 21；日志确认改为续用既有会话并成功建立 DSH 会话。临时分出的 `-g23` 保留作备份，不再作为登记会话。改动前的 `state.json`、`workspace.json` 和三条会话文件已另行备份。
- **验证**：`node tools/run-tests.mjs` → 62/62 通过，27.8 秒（`migrate-rename` 9 项、`qqnt-transport` 12 项）；本地 API `POST /dsh-QQntFishbowl-api/sessions/rebuild` 返回 `sessionId: dsh-QQntFishbowl-g-<群标识>-g21`，插件日志显示续用并建立成功、QQNT 已连接。去隐私化发布包为 `dsh-QQntFishbowl-v3.5.22.zip`（沿用 108 文件打包白名单）。

## 3.5.21 — 包内技术标识全面更名与自动迁移（2026-12-18）

- **更名范围**：包名改为 `dsh-QQntFishbowl`；API 前缀 `/dsh-QQntFishbowl-api`；请求头 `x-dsh-QQntFishbowl`；设置页模块 id、section id 与标题统一为 `dsh-QQntFishbowl`；宿主工具改为 `dsh-QQntFishbowl_status / _send / _configure`；数据目录改为 `plugin-data/dsh-QQntFishbowl`；驱动单实例锁、临时截图与表情目录、系统注入节名（`dsh-QQntFishbowl-persona`）、默认数据根示例路径和用户消息 id 均改用新名称。`lib/identity.js` 集中保存新旧名称常量。
- **会话与分区**：QQ DSH 会话 id 前缀改为 `dsh-QQntFishbowl-*`；会话分区标题改为「dsh-QQntFishbowl · QQ 聊天」；新建的 QQ 会话落在新 `workspace/` 下，并在启动时补挂/迁移旧会话。
- **旧数据迁移**：启动时自动把 `plugin-data/fishbowl`（以及更早的 `qq-bot`）迁移到新数据目录；把旧 `workspace/` 下的 `qq-*` 会话迁移到新 DSH 分区目录，改写 header 的 id/cwd 与标题事件；同步改写 `state.json` 的 `agentSessions` 映射；删除旧的 DSH 分区记录并由插件重建。迁移日志写入 `plugin.log`，目标已存在或失败时跳过并告警，不覆盖已有数据。迁移逻辑在 `lib/migrate.js`，新增 `tests/migrate-rename-test.mjs`（8 项）。
- **迁移兼容修复（真机复测）**：DSH 会话 zstd 必须由“单行 header 帧 + 事件帧”组成，整文件压成单帧会被 `readListedHeader` 判损坏并从列表消失；`encodeZstdSession()` 改写为合法分帧，已有单帧日志在下次启动自动修复。`workspaceRegistry` 属于延迟就绪服务，改用 `ctx.inject(['workspaceRegistry'], ...)` 等待后迁移/建分区，会话 `attachSession` 失败时保留 resolver 供后续重试。现有两条 QQ 会话（群聊、私聊）已迁移并被 DSH 分区登记。
- **QQNT 启动回归**：更名时批量改写 `resources/qqnt-driver.ps1` 丢失了 UTF-8 BOM，Windows PowerShell 5.1 按 ANSI 解码中文导致脚本解析失败、stdin 立即 `write EPIPE`。已恢复 BOM；同时 `lib/qqnt.js` 为子进程 stdin 加错误监听、按子进程隔离 pending 请求并忽略旧子进程的迟到退出/错误，驱动异常不再拖垮 DSH 宿主。新增 `tests/qqnt-transport-test.mjs`（12 项）。
- **界面与配置**：默认配置、恢复默认配置、系统注入显示、QQ 聊天工具与 `qq_*` 域工具名称保持不变；设置页所有接口/副本/提示文案换新；`client-structure-test`、`settings-350-test`、`settings-audit-test`、`context-ttl-test`、`settings-350` 等测试夹具随新名称更新。
- **文档**：README、DETAIL、TESTING、PRIVACY、THIRD_PARTY_NOTICES、CHANGELOG、方案文档、locale、package.json 描述、天气示例与探针说明全部同步新全名；DETAIL 增加 §13.5 更名迁移说明并更新仓库结构、测试数量与迁移行为。
- **验证**：全量测试 62/62 通过（含迁移测试 8 项、QQNT 传输回归 12 项）；真机确认新包名插件加载、旧数据与两条 QQ 会话迁移、DSH 分区登记、QQNT 自动连接恢复；打包沿用 108 文件白名单，排除 `extras/`、`accounts/`、运行配置与交接方案文档，完成去隐私化检查后输出 `dsh-QQntFishbowl-v3.5.21.zip`。

## 3.5.20 — 项目更名 dsh-QQntFishbowl 与文档同步（2026-12-18）

- **更名**：项目对外全名统一为 **dsh-QQntFishbowl**，简称 Fishbowl / 鱼缸。README、DETAIL、TESTING、PRIVACY、THIRD_PARTY_NOTICES、CHANGELOG、方案文档、`locale` 元数据与 `package.json` 描述统一改用新全名。
- **兼容性**：为不打碎已有安装，技术标识保持不变：包名 `@local/fishbowl`、源码目录 `dsh-fishbowl/`、数据目录 `plugin-data/fishbowl/`、API 前缀 `/fishbowl-api`、工具前缀 `fishbowl_*` / `qq_*`、会话分区「鱼缸 · QQ 聊天」与配置文件路径都不变；只改显示名与文档，不涉及数据迁移。
- **文档补齐**：修正 README 设置页标签数（四个）、DETAIL 的测试数量（60 个）与 HTTP 路由描述，更新各文档版本号与日期；`UI-PROFILE-PLAN.md` 的版本实施记录更新名称与基线说明，方案正文仍明示为未实现方案稿；天气示例与探针说明同步新名称。
- **发布包**：`dsh-QQntFishbowl-v3.5.20.zip` 沿用 104 文件白名单，排除 `extras/`、`accounts/`、运行配置、隐私与内部方案文档（`UI-PROFILE-PLAN.md`），完成去隐私化检查。

## 3.5.19 — TTL 透明节点与可见消息计数对齐 DSH（2026-12-16）

- **修复透明节点判断**：`lib/context-ttl.js` 的 `isInvisibleMessage()` 原先把所有空 content 的 `/message` 节点都视为透明，包括 `user/message`；但 DSH `deriveEventMessage()` 不对 `user/message` 做空内容过滤，空 user/message 仍会派发成模型消息。现在透明节点只包括 content 为空的 `system/message`、`developer/message`、`assistant/message`，空 `user/message` 按时间正常阻断前缀扫描，不会再被跨过并入替换范围。
- **修复可见消息计数**：`derivesMessage()` 原先只按 `/message` 取消息，`tool/result` 不计入 `keepMinVisible`；现在与 DSH 对齐：`user/message` 直接计入（空 content 也算可见），`tool/result` 只要带 `data.message` 就计入，非空 system/developer/assistant 计入，空的不计入。`eventMessage()` 同时兼容 `tool/result` 的 `data.message`。
- **测试**：`tests/context-ttl-test.mjs` 19→22 项，新增空 user/message 不得跨过时间边界、tool/result 计入 `keepMinVisible`、空 system/developer/assistant 仍透明三项回归；全套 60/60（27.4 秒）。

## 3.5.18 — TTL 可见消息计数兼容真实 user/message 结构（2026-12-16）

- **根因**：`lib/context-ttl.js` 的 `derivesMessage()` / `isInvisibleMessage()` / `toolCallCount()` 都按 `event.data.message.content` 读消息内容，但 DSH 会话格式 v4 的 `user/message` 是直接 `event.data` 作为 UserMessage（其余 `system/message`、`developer/message`、`assistant/message` 才是 `data.message`）。因此 `keepMinVisible` 统计漏掉了普通用户消息：会多保留历史，但可见消息计数不准确。
- **修复**：抽出 `eventMessage()` / `eventContent()` 统一按事件类型取消息，`user/message` 走 `event.data`，其他 `/message` 走 `event.data.message`；前缀扫描、透明空节点判断、tool-call 计数与 `keepMinVisible` 共用同一口径。
- **策略说明**：前缀扫描仍然只清理可见面开头的**连续过期前缀**，遇到第一条未过期（或非空较新）消息即停止；不会跨过未过期节点清后面的过期消息（README 补充了该说明）。
- **测试**：`FakeSession.addUser()` 改为真实 DSH 事件结构（`data` 直接是 UserMessage）；`context-ttl-test` 18→19 项，新增 user/message 计入 `keepMinVisible` 的用例；全套 60/60（27.7 秒）。

## 3.5.17 — 默认配置固化 + 恢复默认配置（2026-12-15）

- **默认配置**：`lib/store.js` 的 `defaultConfig()` 对齐当前鱼缸的通用调参（`pollMs` 2500、请求体上限 1 MiB、人设「蓝色大肥鱼」三行提示词与当前关键词、唤醒/围观/睡前观察/主动找话/表情额度/高峰暂停/调试日志等）；`qqnt.testChat` 继续为空串，不把个人测试窗口写进默认值。
- **恢复入口**：新增 `POST /fishbowl-api/config/reset` 与设置页页头「恢复默认配置」按钮。恢复会先 `settleTurns()`（当前轮次未完返回 409），重置 `config.json` 的通用参数并同步连接、计费、记忆工具与会话重建；**定时任务、`state.json` 里的表情库/统计/运行状态、账号绑定均保留**。
- **测试**：新增 `tests/default-config-reset-test.mjs`（5 项：默认值口径、去隐私化、`sanitizeConfig({})` 等于默认、恢复时保留任务/表情库/状态、接口与页面入口）；`settings-350-test` 的 `engageWindowMs` 断言同步为 120000。
- **隐私复核**：打包含 104 个文件，不含 `accounts/`、`extras/`、`config.json`、`state.json` 或 `weather.config.json`；默认配置的 `testChat` 为空，不含具体账号、群名、城市或 Key，账号列表/驱动路径/模型提供方也默认为空。作者署名仍保留在 README/LICENSE/PRIVACY/THIRD_PARTY_NOTICES/package.json 中；天气示例和测试夹具里的城市改为通用示例「北京」。

## 3.5.16 — 系统注入设置显示调整 + 共用 Agent 补挂注入（2026-12-15）

- **设置页显示**：人设页「系统注入」直接显示当前生效文本——配置为空时显示默认三行（【身份】【禁止】【风格】），自定义时显示自定义内容；清空并保存仍表示使用默认注入。删除「载入默认注入」「恢复默认人设」两个按钮；`/prompt/defaults`、`/prompt/reset` 接口保留用于兼容。
- **只读固定部分**：同一卡片只读展示固定行为规则（【说话】【退场】【表达】【表情包】）以及固定工具包与宿主工具限制。新增 `describePromptInjection()` / `describeQQToolPolicy()`，`GET /prompt/system` 扩展为与实际注入同一套函数的完整描述（生效文本、默认文本、来源、人设、固定规则、工具策略）。
- **注入顺序与分隔**（供核对）：`qq-bot-persona` 节 order 900，节内 `header → 换行 → 人设正文 → 空行 → FIXED_RULES`；DSH 按 order 升序（同 order 按名称）排节，节是独立 text block，适配器用 `\n\n` 连接。当前插件节在 DSH 内置系统节之后、`ui:deliverable-file-references` 之前。
- **修共用活 Agent**：`ensureAgent` 的 adopted 分支之前跳过了 `setup`，导致 GUI 共用出来的会话丢 `qq-bot-persona` 节并可能暴露宿主危险工具；现在补调 `setup`，对同一 `agentCtx` 幂等（section 文本变化才重注册，`tools.restrict` 只做一次）。
- **测试**：`settings-350-test` 9→12 项（展示与拼装同源、空人设格式与源标记、重复 setup 幂等）；`session-fallback-test` 26→27 项（共用 Agent 时执行 setup）；`client-structure-test` 增 4 项（按钮已删、直接显示默认、只读展示调用 `/prompt/system`）；全套 59/59（27.3 秒）。

## 3.5.15 — TTL 清理越过历史空 system 消息（2026-12-15）

- **根因**：DSH 在 `systemPromptUpdate: "in-history"` 模式下刷新历史 system 提示时，会把旧位置替换成 content 为空的 `system/message` 新事件（时间戳是刷新时刻）。TTL 的前缀扫描遇到较新时间就 `break`，导致它后面的旧消息全部无法清理；12/15 04:00 的清理因此只清掉 54 个节点（实测 `235,154 → 231,852` tokens，−1.4%，占用仍 22%）。
- **修复**：`lib/context-ttl.js` 把透明节点从「空 developer 标记」扩展为「所有 content 为空的 `/message` 节点」（`isInvisibleMessage`）；空 `system/message` 不阻断扫描，也不产生模型消息。头部 system 保护、tool-call/result 配平、`keepMinVisible`、marker 写入形状不变；非空的较新 `system/message` 仍按时间语义阻断。
- **影响**：下次 TTL 清理会越过空壳继续清到 cutoff；第一次清理会让更大范围的前缀缓存重建（一次性）。时间驱动策略仍不保证总量上限（总量上限需另行加 token 预算）。
- **测试**：`context-ttl-test` 15→18 项（空 `system/message` 透明且随前缀清掉、非空新 `system/message` 仍阻断、头部空 `system/message` 受保护）；全套 59/59。
- **备份**：修复前已确认当前版本 3.5.14 的打包备份 `G:\工作文件夹\dsh-fishbowl-v3.5.14.zip`（包内 `package.json` 版本 3.5.14，含 `lib/context-ttl.js`）。

## 3.5.14 — 可选功能宿主与天气模块（实验，2026-12-14）

这一版的定位：**鱼缸本体不带业务功能，功能由用户自备模块挂进来**。首个示例是天气，但它不随发布包发布。

- **宿主**：新增 `lib/features.js`，启动扫描 `<数据根>/extras/<名字>/index.mjs`，动态加载；模块可注册工具、可给定时任务提供数据；坏模块只记日志，不影响启动。
- **任务注入**：`lib/engine.js` 的 `runTask()` 在天气类任务里先问模块要数据，成功就注入【天气数据】并跳过联网搜索；模块报错才退回搜索，并在提示里保留失败原因。
- **只读接口**：`GET /fishbowl-api/features`，用于确认模块是否被加载。
- **示例**：`extras/weather/`（高德实况+预报，内置 85 个城市 adcode，`weather_city_code`/`weather_query` 两个工具，Key 放模块目录的 `weather.config.json`），**不随包发布**。
- **测试**：新增 `features-test.mjs`（9 项）；`task-prompt-test.mjs` 增「模块数据注入、跳过搜索」「模块失败退回搜索」。全套 59/59。
## 3.5.13 — 等待工具基线修正 + 可选功能宿主（2026-12-14）

### 等待工具不再被积压消息「秒回」
- `qq_wait_for_messages` 的安静判定改为以「开始等待的时刻」为基线：积压消息或模型生成耗时较长时，不会因为旧消息早已安静够久就立刻返回，而是至少从开始等待起观察够 `quietMs`。
- 对方持续输入、始终没有停顿时，等待会一直等到出现停顿或超时，不再误报「对方说完了」，从而避免「被唤醒后立刻抢话」。
- 测试：`tests/wait-exit-test.mjs` 增加「积压消息要等够安静」「持续输入不提前返回」「输入停止后一起交回」三组。

### 可选功能宿主（实验）
- 新增 `lib/features.js`：从 `<数据根>/extras/*/index.mjs` 动态加载可选功能模块，模块可注册模型工具、给定时任务提供结构化数据；加载失败只记日志，不影响本体。
- 具体功能模块不随开源包发布。

## 3.5.12 — 等待工具不再被残留退场请求一秒弹回（2026-12-14）

- 现象：QQ 会话里 `qq_wait_for_messages({"purpose":"messages","timeoutMs":300000})` 返回「等了 0 秒：没人说话」，之后又被 `qq_sleep` 判为「还没观察」。
- 原因：`settleTurns()`（迁移数据、切记忆开关、保存人设/系统提示词时调用）会给当前回合写 `live.exitRequest`；回合结束后这个标记没清掉，下一次 `waitForMessages` 的 `poke()` 立刻 `finish(true)` 返回，`waitInTurn` 又把提示写成「没人说话」。
- 修复：`startTurn()` 与 `closeEpisode()` 都清空 `exitRequest`；只有回合真的开着（`live.open`）时才认退场请求；`waitInTurn` 把 `exitRequested` 与「请调用 `qq_sleep`」的提示透传给模型。
- 测试：新增 `tests/wait-exit-test.mjs`（7 项）；全套 58/58。

## 3.5.10 — 表情不重复补发（2026-12-14）

- 根因：`sendSticker` 点击后只等 3 秒（3.5.9 拉到 6 秒）查图，图渲染慢就被判失败，循环里再点一次，于是同一张连发两张。
- 修法：**点击确认（驱动返回 ok）后就只等、不再重发**；6 秒内没看到也只记一条 warn。只有驱动明确报错（面板根本没点出去）才重试一次。
- 同一轮里同一张表情最多发一次（模拟模型连点两次 `qq_sticker_send`）。
- 测试：`task-sticker-test` 增加「记录里一直看不到图也不再补发」；全套 57/57。

## 3.5.9 — 任务表情挑图稳定化（2026-12-14）

- 指定表情改为确定性匹配：标题完全一致 → 标题前缀 → 标题/标签包含，不再走带随机数的打分，同一任务每次挑到同一张；「今天摸鱼了」也不会再抢走「摸鱼」。
- 没写指定时按语境挑，但避开最近 30 分钟发过的；库里的图都用过一轮时复用并记日志。
- 指定词也可以直接写表情 id（hash）。
- 发送校验从 3 秒拉到 6 秒，减少「图来得慢被当成失败、又补一张」造成的同图重复。
- 测试：`task-sticker-test` 扩到 12 项（含标题完全一致优先、避开刚用过的、慢图只发一次）。

## 3.5.8 — 定时任务可以指定表情包（2026-12-14）

- 新增 `taskStickerQuery()`：从任务内容里识别指定表情，支持「表情：摸鱼」「发个小狗表情」「配张开心的表情包」这类写法。
- 任务提到表情包时：先按指定词在表情库里搜，搜到就发那张；没写指定、或指定搜不到，就按会话语境挑一张（搜不到会记 warn）。
- 任务内容完全没提表情包时，仍然一张都不发。
- 测试：新增 `tests/task-sticker-test.mjs`（12 项），全套 57 个文件全通过。

## 3.5.7 — 定时任务播报格式完全交给任务内容（2026-12-14）

- **去掉任务链路的非任务提示词**：任务直连时系统提示只放 `persona.prompt`（不再走 `buildSystemPrompt()` 的聊天规则）；`taskPrompt()` 只拼任务内容本身 + 检索结果/表情包这类工具与数据注入，删除「只输出要发送的那一条消息」「长度控制在 N 字以内」「口语化、不要解释/引号/Markdown」等会跟任务要求打架的规则。
- **条数与长度不再由插件规定**：正文按行拆成多条（每行一条）发送，不再固定一条、也不再按 `task.maxChars` 截断；`maxChars` 仅保留在配置结构里，不再生效。
- **保留工具类注入**：天气/资讯/通用三种检索结果、查询失败提示、表情包自动补发提示保持不变。
- **测试**：新增 `tests/task-prompt-test.mjs`（系统提示只用人设、多行拆条、不截断、检索注入保留），`task-slot-test` 第 5 组改为「分三行发三条」；全套 56 个文件全通过。

## 3.5.6 — 安静关键词先于「轮次进行中」（2026-12-13）

- **修复**：长回合开着时，别人说「安静 / 闭嘴」这一条消息会被「轮次进行中，只进收件箱」挡在前面——安静关键词不执行，模型下一轮从收件箱取到这条后照常回话，看起来就是安静失效。`lib/engine.js` 的 `handleMessage()` 现在在「长回合进行中」分支里先判安静关键词：命中就当场中止本轮、退场并进入安静期，不再进收件箱。
- **边界**：安静关键词只在长回合进行中生效。空闲时有人说「安静 / 闭嘴」只当普通消息，不会莫名其妙进入安静期。
- **回归**：新增 `tests/mute-order-test.mjs`（3 组 8 项：没回合时 / 回合开着时 / 回合开着但普通消息），全套 55 个文件全通过。
- 行为不变的部分：安静期内的消息本来就不唤醒，这次只修「长回合进行中」这一条路径。

## 3.5.5 — 唤醒包瘦身、固定规则进会话头、表情包交给模型决策（2026-12-13）

- **唤醒包不再带固定文本**：以前每轮都把【身份】【表情包】【规则】塞在动态信息后面，前缀每轮都变、缓存命中率低，
  同一套规则还在上下文里反复出现。现在固定段（身份 + 说话 + 退场 + 表达 + 表情包原则）并入会话头
  `FIXED_RULES`（`personaSetup` 追加到 system prompt 尾部，用户改不掉），唤醒包只留
  【唤醒】【为什么醒】【刚才这条】【状态】【在场】【对方发的图】【最近几条】。
- **表情包改为模型自决**：删除 `sendProbability` / `cooldownMs` / `maxPerHour` / `seriousKeywords`
  与「被点名必发」闸门；服务端只按设置页 `sticker.maxPerTurn`（默认 3）拦一轮张数，超出报「这一轮已经发过 N 张」。
  设置页「表情节奏」只留「张/轮」，收藏仍由模型自行决定。
- **测试与口径**：`sticker-turn-test.mjs` 重写（固定规则/无冷却/额度拦截），`prompt-rules-test.mjs`、`chat-tools-test.mjs`、
  `sticker-collect-test.mjs`、`settings-audit-test.mjs`、`client-structure-test.mjs` 同步；全套 54/54。

## 3.5.4 — 定时任务播报的联网搜索不再因「没有活会话」退回失效 API Key（2026-12-13）

- **问题**：插件重载后还没发生任何聊天时，定时任务到点用 `preferDirect` 直连生成，内存里没有活 Agent；
  `lookup()` 借不到登录态，退回环境里那把已失效的 API Key，搜索报 `HTTP 401 Authentication Fails`，
  播报内容变成「查询接口抽风了」（2026-12-13 08:02 / 08:16 两次复现）。
- **修复**：`SessionChat.resumeForInitiator(chatKey)`——在内存没有 agent 时，用 `storedFor()` 找到磁盘上已登记的
  最近会话并 `agents.resume` 借登录态（**只续用、不新建**）；若正被 DSH 查看（写句柄被占）则临时共用那个活 Agent。
  `lookup()` 在 `existingAgent`/`anyAgent` 都拿不到时先试它，成功则日志写「搜索借身份：已续用磁盘上的会话 …（未新建）」。
- **测试**：`tests/session-fallback-test.mjs` 补 3 组共 8 项（续用磁盘会话、不新建、只续用一次、没登记过的聊天不借、
  被查看时共用活 Agent），全套 54/54。

## 3.5.3 — 许可署名口径与可复现的相似度审计（2026-12-13）

- **许可**：LICENSE 的 Required Notice 改为 `Copyright 2026 洛炙羽 (GitHub: trigger-one)`，并写明「本许可由人类作者
  洛炙羽 授予；DeepSeek AI（deepseek-flash）以开发协作贡献者身份署名，不参与许可授予、不主张版权授权」；
  同步 README §许可 与 THIRD_PARTY_NOTICES §1 的声明口径。选择 A 方案（人类作者持权、AI 协作署名）而不是共同署名，
  因为 AI 无法作为有效的授权主体。
- **可复现审计**：新增 `tools/audit-upstream.mjs`——内置两个上游仓库的固定 commit，用 Node fetch + zlib 下载
  tarball、按 8-token shingle 计算包含度，生成 `docs/UPSTREAM-AUDIT.md`；不需要安装 git，支持 `--offline`。
- **文档**：README 的相似度说明与 THIRD_PARTY_NOTICES §3 改为「方法 + 复跑命令 + 当前结果（82 文件 / 366 文件 /
  最高 5.2% / 生产 1.7%）」，并保留 2026-11-29 的历史口径作对照。
- **文档收尾**：PRIVACY 版本字段补到 3.5.3；§3 开头「全部在 DSH 数据目录下」改为「主要业务数据在 DSH 数据目录或
  自定义数据根下，临时截图与 DSH 会话文件另见文末」；§2 数据目的地表补「节假日数据同步」（`raw.githubusercontent.com`
  的 holiday-cn 与 `timor.tech`，只发年份等查询参数，不含聊天内容）；THIRD_PARTY_NOTICES 版本字段补到 3.5.3；
  `tools/probes/README.md` 的测试套件数量从 42 个更正为 54 个。

## 3.5.2 — 发布文档复核（2026-12-13）

只改文档与说明，代码与 3.5.1 相同。

- **隐私说明**：聊天原图「是否离开本机」由「不会」改为「会（处理后的图像）」，并写明原图只在本机比对、不直接上传；区分「消息发送者的 QQ 号」与「当前登录账号的 QQ 号」；「没有服务器/遥测」限定为「没有 Fishbowl 自建的后台服务/遥测」；补充自定义数据根、`notes.key/notes.bin`、DSH 会话文件与彻底删除的范围；写明小本本明文会进入模型交互与 DSH 记录；屏幕读取限定为 QQ 窗口内插件实际轮询/截取的区域。
- **第三方说明**：修正「MIT 是非商业许可」的错误表述（MIT 本身允许商用；只有 dsh-qq 自写部分受 MIT，继承自 qq-bridge 的部分仍受 PolyForm Noncommercial）；相似度审计结论由「不含上游源代码」改为「未发现大段逐字复制」，并注明文本审计不覆盖「改写后逐行照搬逻辑」；自有文件数 55→57；审计日期/版本更新；注明审计脚本与逐文件明细未随发布包提供。
- **测试文档**：矩阵与 `tests/` 对齐——补 `reply-args`、`engine-log`、`turn-guard`、`notebook`、`settings-350`，删已删除的 `task-split`；结果表补 `context-ttl`、`memory-switch`、`notebook`、`reply-args`、`turn-guard`、`engine-log`；§3.8 改名「会话与记忆生命周期」；版本 3.5.2，测试结果沿用 3.5.1 复跑（代码未变）。
- **详情文档**：§15.1 工具清单 10→14，补 `qq_note_write/read/search/delete` 四行。
- **README**：区分 DSH 的上下文压缩与鱼缸的上下文保留；相似度审计改为「2026-11-29 的一次文本相似度审计口径与结论」，57 个自有文件，结论去掉绝对化的「目前不含上游源代码」。
- **CHANGELOG**：残留的 API Key 末四位改为 `[REDACTED]`。
- **未改动**：`LICENSE` 的 Required Notice 与「DeepSeek AI 共同开发」署名——版权归属与许可授予主体涉及法律判断，保留待作者确认。

---

## 3.5.1（2026-12-13，三处实现缺陷修复）

- **小本本：丢 key 不再覆盖密文**：`notes.bin` 在而 `notes.key` 不在时，`init()` / `unlock()` 直接报错，不重建密钥、不写 `notes.bin`；修复此前「重新初始化把旧密文覆盖」的数据丢失。补 `notebook-test` 两项。
- **小本本跟随账号 / 数据根**：新增 `Notebook.rebind(dir)`，账号识别、自动绑定/换号、数据根迁移与其回滚四处 `store.useDir()` 之后同步重指；修复 `accounts/_pending` 或旧账号目录串读。补 `notebook-test` 两项（rebind 读新目录、切回旧目录内容不串）。
- **记忆总开关真正控制工具**：`registerGlobalTools()` 拆出 `syncMemoryTools()`，历史/搜索工具关闭时注销、开启时补注册；`POST /memory` 改配置后调用它。此前只重建 Agent，工具集合不随开关变化。补 `memory-switch-test`（12 项）。
- **测试**：`context-ttl-test` 的 `NOW` 改为本地时间构造，不再依赖 UTC+8；全套 **54/54**（31.5 秒）。
- **文档**：版本号对齐 3.5.1；DETAIL 标签页/工具数更正（4 页、14 个工具）；PRIVACY 补小本本、自定义数据根、上下文裁剪与磁盘转写的区别；DETAIL 小本本安全边界改写（DPAPI 只绑 Windows 用户、ACL 是尽力而为、明文进模型）。

## 3.5.0（2026-12-13，设置页瘦身与关键开关）

- **系统注入面板**：人设页新增「系统注入」卡，可编辑插件固定在会话开头的 developer 约束（默认三行【身份】【禁止】【风格】）；支持载入默认注入、恢复默认人设；保存时先 `settleTurns()` 再重建会话，正在聊天时返回 409。新增 `GET /prompt/defaults`、`GET /prompt/system`、`POST /prompt/reset`、`POST /sessions/rebuild`。
- **数据目录可迁移**：设置页顶部显示当前数据目录并支持复制；「迁移…」支持选空目录（迁移）或非空目录（合并）；迁移先请求退场并等回合结束，再断开 QQ 窗口、复制、落盘新根、重连；「重置为默认目录」带风险确认。新增 `GET/POST /data/root`，`lib/store.js` 增加 `setRoot()` / `resolveActiveRoot()`。
- **记忆系统总开关**：人设页新增「记忆系统」卡。关掉即停止转写、摘要、`qq_history_*` 注入与身份回填（身份识别照常）；切换时先 `settleTurns()`、保存后 `invalidateAll()` 重建会话；调试写接口返回 409；磁盘旧文件不删。新增 `POST /memory`。
- **一轮边界改为模型决定**：删除「一轮最长多久」（`talk.turnTimeoutMs`）与「说满 N 次算一轮」；`maxRounds` 改语义为「一次发言最多几条」（1–8），`qq_say` 按它截断；一轮只在 `qq_sleep` 退场时算完整结束（`ending: sleep/silence/interrupt/no-reply`，非 sleep 记 warn）；会话期间的新消息只进收件箱、不参与唤醒、不记额度；`engageWindowMs` 默认改为 5 分钟，文案改为「刚聊完的人再说话，多久内算接着聊」。
- **静默与高峰分工**：静默时段只保留用户自定义时段；法定节假日同步从静默时段移到「高峰时段」卡片「高峰时暂停读取」下方；删除 `quiet.skipOnHolidays`（静默不再随节假日豁免）；任一模块判定静默即优先静默（静默时段 ∪ 高峰静默）。
- **上下文保留随记忆开关**：设置页「上下文保留」从「连接」页移到「人设与模型 → 记忆系统」下方；去掉单独的启用开关（`contextTtl.enabled` 删除），改为跟随记忆系统总开关——关闭记忆时不裁剪（`status.lastSkip = '记忆系统已关闭'`）。配置仍保留 `retentionHours` / `keepMinVisible` / `scheduleTime`。
- **唤醒包规则收敛**：规则区从 10 条合并为 6 条（发言必须走工具、默认一条、等待与退场、不想说话不写旁白、不提工具、查询先搜）；记忆说明并入「最近几条」注记，表情用法收进条件块；私聊标签改为【最近几条】。
- **可观测**：`GET /state` 新增 `turn: { chatKey, startedAt, said, waits, slept }`（无回合为 null）。
- **测试**：`reply-format-test` 改测 qq_say 格式、`prompt-rules-test` 改测「按设置截断」、`talk-test` 第 5 组改为「会话中只进收件箱」；新增 `settings-350-test`（默认参数 / 系统注入（含人设清空与 4000 字截断）/ 单回合 / `perSay` / 数据根 / 配置清洗 / 任务工具移除，9 项）；全套 **53/53**。

## 3.4.1（2026-12-13，接话错位与残缺参数两个修复）

- **接话错位（2026-12-12 11:16:44 群「某某群」）**：插件侧长回合超时（`talk.turnTimeoutMs`，默认 30 分钟）只是放弃等待，宿主里的 turn 还在跑；下一条消息的新唤醒包被 DSH 排成「下一回合」，等旧回合结束才投递，模型对着过期上下文作答。修法：`SessionChat.ask()` 投递前先 `waitForIdle()`（最多 60 秒），超时即尽力 `abort()` 并等回合收尾；唤醒包带 `packetAt`，超过 90 秒不再投递，插件记 `唤醒包已经过期…` 并隔 2 秒用最新消息重新唤醒（`result.stale`）。
- **qq_say 残缺参数（2026-12-12 02:53）**：模型把 `messages` 写成 `"[\"…\"]]"`（多一个 `]`）时，旧的兜底救不回来就原文照发，方括号和引号进了群。新增 `parseMessageList()` 严格解析：看起来像 JSON 就必须解析出文字，能修补就修补，修补不了则这一轮不发送并返回错误让模型重发。
- **测试**：新增 `tests/reply-args-test.mjs`（10 项）、`tests/turn-guard-test.mjs`（8 项），`qq-say-format-test.mjs` 的「残缺数组」用例改为「只发文字 / 解析不了就不发」；全套 **53/53**。

## 3.4.0（2026-12-13，鱼鱼的小本本）

- **新工具**：`qq_note_write` / `qq_note_read` / `qq_note_edit` / `qq_note_delete`，与其它 `qq_*` 一样注册在宿主层、只对 QQ 会话的 Agent 可见；设置页没有入口，也不能从 HTTP 接口读内容。
- **落盘两份文件**（账号目录下）：`notes.key` 只存「加密方式 + DPAPI(CurrentUser) 包裹的 32 字节主密钥」，`notes.bin` 是整本 AES-256-GCM 密文。`notes.key` 丢失即视为不可恢复：插件不重建、不自动删 `notes.bin`。
- **模型自选加密方式**：首次 `qq_note_write` 传 `cipher: "random"` 或 `"passphrase"`（≥6 位，scrypt 派生）；之后正常写不再需要。同一 Windows 用户下的后续进程由 DPAPI 自动解开；换机、换用户、换账号都解不开（这正是「丢 key 即不可恢复」的落点）。DPAPI 不可用时退回「只靠 ACL」，并在日志里明确标注，不假装安全。
- **读法**：`qq_note_read` 给 `date` 回当天全部，给 `from/to` 回范围内全部；都不给就按时间顺序每页 10 条、用 `page` 翻，返回 `page/pages/total/hasNext`。改和删都用 `read` 返回的 `#id`。
- **约束**：单行最多 200 字、整本最多 2000 行；内容不进唤醒包，插件日志也不记内容。
- **测试**：新增 `tests/notebook-test.mjs`（21 项：初始化/加密落盘/分页/按日期与范围/改删/约束/口令模式/丢 key 不可恢复/不会偷偷重建），全套 **51/51**。

## 3.3.1（2026-12-13，上下文保留改为定时触发）

- **触发时机**：从「每个 `agent/pre-step` 都检查」改为「每天到用户指定时间点后，在该会话新一轮的第一个 step 执行一次」。
  - 到点时会话空闲：下一次发消息时清理；到点时会话正在使用：等这一轮结束、下一轮第一个 step 再清理，不打断进行中的对话；
  - 每个会话每个触发时刻最多执行一次，避免频繁替换影响缓存命中；
  - 设置页「上下文保留」新增「触发时间」（`HH:MM`，默认 04:00），配置字段 `contextTtl.scheduleTime`。
- **写入时机**：标记改在 `step/start` 之后写入（turn/step 已打开），修复会话重载时 `developer/message does not match an open turn and step` 的格式错误。

## 3.3.0（2026-12-12，上下文保留）

- **按时间清理上下文（`lib/context-ttl.js`）**：在插件 ctx 上挂全局 `agent/pre-step`，把可见面里早于 `now - retentionHours`（默认 72 小时）的连续前缀换成一条**空 content 的 developer 消息**——模型看不到占位文本，日志与磁盘转写一条不删，仍可用 `qq_history_*` 取回。截断点按 tool-call/tool-result 配平，system 头永不遮蔽，至少留 `keepMinVisible`（默认 6）条可见消息；标记本身是透明的，下一次清理会把它一起吃掉（否则窗口会拖到 2×retention）。
- **生效范围**：只认「插件当前正在使用的那个会话」——`qq-` 前缀且 id 与 `activeSessionInfo().sessionId` 相同；没有正在使用的会话时全局不生效（`status.lastSkip` 会写明原因）。
- **设置页与接口**：设置页「数据 → 上下文保留」有开关、保留时长、至少保留消息数，并显示当前激活会话的名称与 ID；`GET/POST /fishbowl-api/context`。POST 入口同时接受 `{contextTtl}` / `{config}` / 扁平三种写法（第一版只认扁平，客户端传 `{contextTtl}` 时会被再包一层、静默无效，已修）。
- **测试**：新增 `tests/context-ttl-test.mjs`（13 项：前缀淘汰、头保护、配平、空标记透明、keepMinVisible、apply 形状、无活动会话/非目标会话/关开关不清理、配置时长、异常不打断）；全套 **50/50**。

## 3.2.1（2026-12-12，查看会话不再打断发言）

- **qq_* 工具改到宿主层注册**：以前工具是在 `SessionChat.personaSetup()`（agent setup）里 scope-local 注册的——只有鱼缸自己建的 Agent 跑 setup；你在 DSH GUI 里点开同一个会话时，宿主自己组合 Agent，setup 不跑，`qq_say` / `qq_sticker_*` 都不存在。后果：这一轮报 `session-busy` 不说话，或者模型拿宿主工具乱试（「获取未读消息失败：fetch failed」）。现在改成 `SessionChat.registerGlobalTools(hostCtx)`：四个 `register*Tools()` 用一次性假 ctx 跑一遍，`tools.register(def, {when})` 注册在宿主层，`when` 用 `chatKeyForAgent()` 按会话 id 判归属（支持 `-gN` / `-rN` 后缀）；工具体里用 `exec.agent` 反查 chatKey。`personaSetup` 只留人设与 `restrict`，并把鱼缸自己的 `qq_*` 加进 `QQ_OWN_TOOLS`，免得「挡掉形似 qq_* 的 MCP 工具」那条规则误伤自己。
- **写句柄被占时直接共用活 Agent**：续用重试仍失败、但 `agents.get(baseId)` 有活 Agent 时，不再抛 `session-busy`，而是 `handle = { agent: alive, adopted: true, dispose: async () => {} }`——不新建世代，你边看它边说话；卸载插件不会 dispose 你正在看的那个 Agent。真机 2026-12-12 04:29 验证：日志「正被 DSH 查看，直接共用那个 Agent」，紧接着正常回话。
- **删掉临时 preset 方案**：`cordis.patch.yml` 的 `preset-fishbowl`、`agent-tools.js`、`package.json` 的 `./agent-tools` 导出、会话头里的 `meta.agentPreset` 全部撤掉（preset realm 里的注册探测不到，也不再需要）。
- `tests/session-fallback-test.mjs` 重写为 18 项（adopted / 不新建 / 不 dispose 别人的 Agent）；`tests/mcp-tool-deny-test.mjs` 补「工具由宿主层全局注册」断言；全套 **49/49**。

## 3.2.0 未发布（2026-12-11，在 3.1.0 基础上加「从聊天里收藏表情」）

- **从聊天里收藏表情（B）**：新增第 10 个会话工具 `qq_sticker_collect`（以及 `POST /fishbowl-api/stickers/collect` 手动入口）。做法是右键消息里的图/表情 → 点 QQ 菜单里的「添加到表情」：菜单是**主窗口里的 DOM 菜单**，UIA 能枚举到 `MenuItem '添加到表情'`。**现在做到全程后台**（2026-12-11 真机结论）：菜单项用窗口消息点击（`WM_LBUTTONDOWN/UP`）而不是 `InvokePattern.Invoke()`，右键前给主窗口临时加 `WS_EX_NOACTIVATE`，收藏结束无论成败都还原——真机 03:58 实验面板 36 → 37、耗时 30 秒、前台窗口一次都没变；对照组（不加 NOACTIVATE）在 03:54 被 QQ 抢前台约 10.7 秒。点不动菜单项时如实失败，**不退回 Invoke**。**成功与否以「我的收藏」面板为准**（用户 2026-12-11 定下的判据）：QQ 把收藏图写到磁盘非常懒（实测 5 秒到好几分钟），所以点完不再等文件，直接 `syncStickerLibrary()` 扫面板，面板多出一张才算成功；比对按哈希 + 16×16 指纹双重判断，避免面板条目换成文件哈希后把同一张误判成新增。**没有独立开关，也没有次数/间隔闸门**；只保留失败冷却（菜单里没有这一项 10 分钟 / 其它 60 秒）。只接受别人发的图片消息。面板扫描不完整时库不收缩。驱动新增 `collectsticker` 命令（含 `preferClick` / `force` 调试参数）。新增 `tests/sticker-collect-test.mjs`（30 项）与 `tests/desc-carry-test.mjs`（5 项）；全套 **45/45**。真机实验记录与判据见 `docs/TESTING.md` 与 `docs/DETAIL.md` §7.4。
- **顺手修掉一个会长期挂着的假故障**：定时任务 tick 撞上驱动 `read` 超时（扫面板时会短暂占用驱动）不再写进「最近错误」，只记 debug；`readTimeline` 超时从 12 秒放宽到 20 秒。

- **识别结果不再随哈希变化丢失**：面板里「只有缩略图」的条目在原图落盘后会换成文件哈希（`panel:4d152053` → `0fc0bf00…`），`syncStickers()` 原先只按哈希合并，于是 desc/mood/tags 全被清空——看起来就像「刚学会又忘了」。现在按 16×16 指纹把上一次学会的含义搬过去（距离 ≤60 才继承），新增 `tests/desc-carry-test.mjs`（5 项）；全套 **45/45**。
- **QQ 聊天分区与会话保留（A/B/C）**：新建的 QQ 会话统一落在 `workspace\` 下的「鱼缸 · QQ 聊天」分区；
  启动时不再删任何旧会话（原来「只保留当前打开聊天」会把别的聊天会话连同目录一起删掉，切回来就丢上下文）；
  建会话后还会调用 `Workspace.attachSession()` 挂进分区会话表——只写 header cwd 不会让 GUI 归位，会话会落在「未分组」；
  每次加载再按 `state.agentSessions` 做一次**补挂**（`SessionChat.reconcileWorkspace()`）：找到磁盘上真实的那条（`-gN` 取最新），
  重新挂回分区表，所以重载插件、重启电脑之后不活跃的会话也仍然列在「鱼缸 · QQ 聊天」下，不会看起来像被删掉；
- **QQ 会话屏蔽 MCP 工具**：SnowLuma 的 `qq_get_unread_messages` 看起来像鱼缸自己的工具，模型在群聊里读表情时会误调它，然后报「获取未读消息失败：fetch failed」。现在 `personaSetup` 会把名字以 `mcp__` 开头的全局工具一并加进 `tools.restrict({ deny })`，会话自己的 `qq_say` / `qq_wait_for_messages` / `qq_sleep` 不受影响（`tests/mcp-tool-deny-test.mjs`）。
  「清空 QQ 会话」`/sessions/reset` 保留，另外新增孤儿清理 `/sessions/keepone`，默认只预览、`dryRun:false` 才删；
  写句柄冲突改为「5 次 × 2 秒重试续用；仍有活 Agent 占着就返回 `session-busy`、这一轮不发言、**绝不新建世代**；
  只有句柄残留且没有活实例才换 `-gN` 并**保留旧目录**」。（曾试过直接共用活 Agent，但当时它没有鱼缸注册的工具、实测工具大面积不可用而撤回；3.2.1 把工具改成宿主层注册后，已改为直接共用。）新增 `workspace-partition-test.mjs`、
  `session-orphans-test.mjs`、`session-fallback-test.mjs`，全量 **48/48**。
## 3.1.0 未发布（3.2.0 的前一批，含 12-11 去隐私化备份的改动）

- **看图优先读原图（C-E4）**：QQ 收到的图片会在本机缓存里留一份原图，而插件原来只有「截屏幕上那块区域」一条路——窗口里那张缩略图小、糊，模型经常认不准。现在 `collectOriginal()` 先找原图：只读 `Tencent Files\<号>\nt_qq\nt_data\Pic\<YYYY-MM>\Ori`，时间窗 10 分钟、最多取最近 50 个文件、单个 ≤5 MB，文件名 md5 直接命中就读，否则按 16×16 均值指纹在候选里找（≤60；实测同图不同尺寸距离 0，不同图最近 132）；命中后按长边 720 缩放交给视觉模型，截屏整个跳过；缓存缺失、时间对不上、指纹全不对时无副作用地回退截屏。**只读**，不写不复制不改缓存。开关 `auto.preferOriginalImage`（默认开）+ 设置页「优先用原图」；**图文同条**（文字 + 图片在一条消息里）不再被当成纯文本跳过：驱动在气泡里量到图片矩形就把 `kind` 从 `text` 升级成 `image`，文字保留，看图照常走。新增 `tests/origpic-test.mjs`（32 项，含图文同条的两条源码断言）。全套 42 → **43/43**。
  12-11 真机首测：内联 png 命中 `Pic\Thumb\6cfd…_720.png`（截图 187×324 → 原图 375×647，距离 25），模型据此答出「围裙上还绣着小鲸鱼」；同一条「文字 + 图片」消息也正常看图。注：实测收到的小图有时只在 `Pic\Thumb\` 落盘、`Ori\` 不生成，候选已同时覆盖这两个目录。
- **会话唯一性（写句柄被占不再新建世代）**：以前续用失败（上一轮没交付，或你正打开那个会话）会在 3 次重试后直接 `bumpGeneration()` 建一个 `-gN` 新会话，工作区里于是出现两个同名「QQ 群 · 某某群」。现在改成最多 5 次 × 2 秒等它释放；仍有活动实例占着就返回 `session-busy`、**这一轮不发言、绝不新建**；只有「没有活动实例、只是句柄残留」才换世代（旧目录照旧保留）。`tests/session-fallback-test.mjs` 重写为 18 项（3.2.1 起被占用时改为共用活 Agent）。- **去隐私化打包**：`lib/store.js` 的 `qqnt.testChat` 默认值 `'洛炙羽'` → `''`（新装默认没有测试窗口；已有账号的已保存配置不受影响，测试窗口照旧按配置生效）；`docs/QQ-WORKSPACE-PLAN.md`、`docs/SETTINGS-PROMPT-PLAN.md` 里的真实 QQ 号 / 用户名 / 群名 / 会话哈希换成占位符；`tests/engine-log-test.mjs` 显式指定测试窗口，不再依赖个人默认值；备份 zip 排除开发交接文档。
## 3.0.3（2026-12-01 打包）

- **文档口径校正**：`docs/DETAIL.md` 的仓库结构补上 `lib/` 里漏列的 6 个文件（`account` / `sticker-sync` / `holidays` / `quiet` / `tasks` / `billing`），测试数按当前写实为 42（原文档还停在 37），HTTP 路由写实为 51 条，`/config` 标为「仅 POST（读配置走 `/state`）」；补写 **DSH 会话是一次性的**这条设计（换聊天不复用、启动/`keepone`/「清空 QQ 会话」只留当前窗口那个，防止上下文膨胀；详见 DETAIL §13.1、交接 §10/§11、README 限制）；`/simulate` 标明默认干跑不会发；`tools/probes/README.md` 的测试数同步；`docs/TESTING.md` 的实测系统改为本机实际的 Windows 10 21H2（10.0.19044），并记录 2026-12-01 接手复跑 42/42。**README 前置条件补齐**：部署不需要单独装 Node（DSH 自带 24.21.0，Electron 内置）、Windows PowerShell 5.1 系统自带（不是 PowerShell 7）、DSH Desktop 实测 0.2.2-rc.5、QQNT 实测 9.9.36.53644；TESTING 的 Node 口径改成「实测 24.x，更低版本未逐一验证」（原先写的「任意 ≥18 都行」未验证）。

- **共同开发署名**：按作者要求，各份名单统一写明「洛炙羽 与 DeepSeek AI（deepseek-flash）共同开发」。`LICENSE` 的 Required Notice 补上 DeepSeek AI；`package.json` 的 `author` 改为共同署名并新增 `contributors`；`README` §9.1、`PRIVACY.md` §7、`THIRD_PARTY_NOTICES.md` 同步。

- **设置页「自主聊天」重排：5 张卡 41 项 → 8 张卡按职责分开**。关键词只剩一套（默认值里隐藏的 `auto.mustReplyKeywords` 会并入「唤醒关键词」）；主动找话补上白名单与唤醒频率两道闸门；表情三项合成一行「表情节奏」并标注「每个会话各自计算」；潜水时长标明「私聊不受影响」；高峰（省钱）从静默卡里拆出独立卡；任务播报格式搬进任务卡。新增 `tests/settings-audit-test.mjs`（33 项）守住这些口径。
- **隐藏关键词迁移的落盘修复**：`auto.mustReplyKeywords` 并入 `talk.keywords` 后只改内存，磁盘上那份旧字段会留着，于是每次启动都再迁一遍、再喊一次日志；现在迁移成功就顺手写回 `config.json`。新增 `tests/store-migration-test.mjs`（9 项）盯住「合并去重 / 落盘 / 只喊一次 / 干净配置不被改写」。
- **轮次目录能往前翻**：群里问「你还记得最早的记忆吗」，模型回答「调不到更早的记录」。查 DSH 会话转写确认它确实调了工具：`qq_history_index {last:50}` 返回的是「最近 50 轮」= **第 61–110 轮**，而它想找的是第 1 轮——索引只有「最近 N 轮」，历史一长，最早的对话就永远看不到。改动：`store.episodeList()` 支持 `before` / `from`-`to` 三种取法（`from: 1` 就是从最初看起）；`engine.historyIndex()` 回报 `total` / `first` / `latest`；`qq_history_index` 的 schema 增加这三个参数（后来按用户意见删掉了多余的 `oldest`，`from=1` 已能表达同一件事），渲染表头改成「共 110 轮（第 1–110 轮），这次显示第 61–110 轮」并在还能往前翻时补一句「想看更早的：再调一次，`before=61`」；时间戳从 `HH:MM` 改成 `MM-DD HH:MM`（六天前的记录和今天的看起来一模一样，模型会以为时间乱跳）。新增 `tests/history-index-test.mjs`（22 项）。

- **空壳 JSON 也要拦住（打包后补的一处）**：`unwrapJsonReply()` 在「解析成功、但一句可说的都没有」时原来返回 `null` → 调用方按「不是 JSON」原样发出，于是 `[]`、`[""]`、`[1, 2]`、`{"n": 1}` 这类空壳仍会把方括号带进群（实测 `say(['[""]', '   ', '有内容的'])` 真的发出了 `[""]`）。现在这种情况下返回空串（= 没有可说的），`splitReply()` 改用 `!== null` 判断，空壳直接不发；`tests/qq-say-format-test.mjs` 从 9 项扩到 **23 项**（对象形态、多层嵌套与混排、代码围栏、空壳、残缺不猜、空串与空白归一、`count` 一致），全套仍 42/42。

本版把此前「未发布」的一批改动一并打包，并按交付惯例把 `package.json` 从 3.0.2 升到 **3.0.3**（补丁号：修复为主，没有结构变化）。

| 项 | 变化 |
|---|---|
| **群聊偶发 `["…"]` 外壳的回复（复发）** | 线上 11 条出站消息带 JSON 数组外壳：2026-11-26 的两条双元素（`["示例一", "示例二"]`）、11-29 的 `["示例三"]`、11-30 的 `["示例四"]` 等，聊天转写 `chats/<会话>.jsonl` 可查。链路：模型 → `qq_say` 工具 → `session.js` 的 `bridge.say` → `engine.sayInTurn()`；后者只做空白归一与旁白过滤，而 `normalizeReply()` / `unwrapJsonReply()` 只在定时任务的拆条播报里被调用——模型一旦把 `messages` 数组参数写成 JSON 字符串（或把整句套进 `[...]`），方括号和引号就原样进了群。修法：`sayInTurn()` 新增 `sayMessageParts()`，先摊平字符串/嵌套数组、把 JSON 形状还原成纯文本，再逐条过滤旁白并截到 3 条；普通文本（如 `他说[原话]是这样`）不会被误伤。新增 `tests/qq-say-format-test.mjs`（9 项）：修复前 5 项失败（正好复现线上形态），修复后全过。 |
| **演练（干跑）可能真的发出去** | `POST /simulate` 不带 `live` 时本应只返回预览，但 `engine.simulate()` 调 `generate()` 没带 `preferDirect`：一旦有 DSH 会话就走会话路径，而会话里注册着 `qq_say`——模型只要调了工具，「演练」的内容就会真的发到当前 QQ 会话（文档、设置页与 `simulate()` 注释都写着「默认不发」）。改成演练固定走直连模型（不注册会话工具，也不会在演练里发言/发表情/等待），并新增 `tests/simulate-dryrun-test.mjs`（5 项）钉住「不进会话 / 不发消息 / 仍返回判定与预览文本」。2026-12-01 接手审计时发现，未在真机复现误发。 |
| **说话规则收敛到一处（默认只发一条）** | 线上表现：人设卡里明明写着「一般情况下只发一条」，实际还是一开口连发好几条。排查发现同一件事被四处分别描述、互相打架：唤醒包【规则】写「一次可以传多条（连着说两三句）」、`qq_say` 工具说明写「模拟连着说几句…想把话拆成两三句就再调一次」、人设头部写「口语、简短（一到三行）」、设置页「说话方式」还摆着「最多连发／连发间隔」——只有人设卡说一条，其余都在鼓励连发，而且唤醒包和工具说明在模型视野里更靠后。改法：唤醒包改成「**默认只发一条**，真需要补充才连发，最多 2~3 条」；`qq_say` 说明改成「默认一条就够，确实需要补充时最多 3 条」且**代码真的截到 3 条**（`cleaned.slice(0, 3)`，原来允许 8 条）；人设头部改成「默认只说一句，不要把一句话拆成好几条发」；唤醒包补上「晚安/拜拜/不聊了可以免等观察」这个原来只写在报错文案里的例外；设置页把「单条最大字数／最多拆几条／拆条间隔／偶尔拖长间隔」挪到新小节「定时任务播报格式（不影响聊天）」，卡片改名为「说话方式与看图」，说明语气与条数由人设卡＋唤醒包规则决定。新增 `prompt-rules-test.mjs`（21 项）专门盯这四处口径别再分叉 |
| **删掉一次性回复（`reply()` 退场）** | 用户判定「保底直发」已经没有存在理由：`qq_say` 的说明里写清了「不调 qq_say 就是不说话」，而保底那条路会把模型的自我判断、JSON 数组、旁白当成正文发进群里（2.6.6 与本次 `["…"]` 事故都是它）。做法：删掉 `lib/engine.js` 的 `async reply()`（约 3.5 KB），`startTurn()` 的 catch 改为「回合自己失败就这一轮不说话」；`/simulate` 的「真的发出去」不再走一次性回复，而是直接进一次真实长回合（`send:true` 等价 `live:true`），只有模型在回合里调 `qq_say` 才算发出；`simulate()` 不再返回 `parts`（不再预测「会拆成几条」）；设置页对应卡片与结果区改成「长回合结束：说了 N 次 / 没有调用 qq_say，这一轮什么都没发」。`splitReply()` 仍保留给定时任务多播（播报类任务要按条拆发），但自动回复链路已不再经过它 |
| **群聊出现 `["…"]` 的回复** | 模型偶尔把回复写成 JSON 数组（`["示例一", "示例二"]`），方括号和引号被原样当成正文发进群。修法：`lib/util.js` 新增 `normalizeReply()` + `unwrapJsonReply()` + `splitQuotedList()` + `flattenJsonStrings()`，`splitReply()` 在切分前先还原：整段 JSON 数组/对象、代码围栏、单引号数组、多行数组、`\n`/`\"` 转义都拆回纯文本；逐行再兜一次；残缺数组（没闭合）**不猜**，原样保留；拆开后照旧受 `maxParts` 与 `maxChars` 限制。新增 `reply-format-test.mjs`（22 项，含线上出现过的两种形态） |
| **设置页只保留中文** | 删掉 13 个只有定义、没有调用点的死键（`page.title`、`page.desc`、`status.offline`、`btn.connect`、`btn.disconnect`、`btn.save`、`btn.saving`、`btn.send`、`btn.simulate`、`btn.clearLogs`、`btn.resetStats`、`saved`、`failed`），并删掉整个 `DICT_EN`（插件暂无英文面板需求）。`DICT_ZH` 24 键 → 11 键，`LABELS` 只剩 `zh`/`zh-CN`/`zh-TW` 三个同源别名，非中文环境自动回落中文 |
| **文档口径修正** | `docs/DETAIL.md` 第 18 节末尾原写「部分代码改编自其源码」，与 `THIRD_PARTY_NOTICES.md` 的审计结论（**本仓库不含上游源代码**）冲突 → 改为「参考了做法 + 按审计不含上游源代码 + 指向 README 鸣谢」。全仓库该口径现只在此前 CHANGELOG 的历史记录里出现 |
| **联网搜索：只复用会话，不新建会话** | 排查「定时任务播报偶尔回『联网查询没成功』」时先误判成 bug：日志里只有 `搜索失败：DeepSeek API error (HTTP 401) … api key: [REDACTED] is invalid`，而手动打 `POST /fishbowl-api/search`（这时有当前会话）却成功。真实机制是：Harness 的搜索源只有在「调用带发起者会话」时才用账号登录态，否则退回那把已失效的 API Key；而**借身份需要有会话**，会话是聊过天才有的东西。所以「一个会话都没有时搜索失败」是符合预期的行为，不是故障。改动：①删掉 `warmAgent()`（它会为了搜索**凭空新建一个 DSH 会话**，属于不该有的副作用），换成只查不建的 `existingAgent(chatKey)` + `anyAgent()`；②`lookup()` 先借这次任务目标聊天的会话，没有再借任意一个活着的会话（搜索结果与是哪个会话无关）；③三种情况各记一条 info：`借用会话「X」的登录态（deepseek-account）` / `没有可借用的会话（不为搜索新建会话），按预期退回 API Key` / `没有会话层可用`，同类问题一眼定位；④冷却 10 分钟 → **2 分钟**（一次偶发失败不该让搜索停一上午），`force` 仍能穿透。`search-auth-test.mjs` 重写为 19 项，显式断言「绝不为了搜索新建会话」 |
| **人设名字与卡文同步** | `persona.name` 和 `persona.prompt` 里的自我介绍是两份数据，各自能改，改一处另一处就变成矛盾（例如名字改成了「鱼鱼」，卡文第一句还是「你叫「测试昵称」」）。`BotStore.syncPersonaName()` 在 `patchConfig()` 写入时自动把卡文里出现的旧名字换成新名字（最多 20 处，返回替换条数并记一条 info），显式同时提交卡文时不覆盖。新增 `persona-name-test.mjs`（10 项）。设置页昵称输入框的说明同步改成「改这里会顺手把人设卡里的旧名字一起换掉」 |
| **测试文件收进 `tests/`** | 37 个 `*-test.mjs` 一直散落在根目录，和 `index.js`、`client.js`、`docs/` 挤在一起，找东西全靠眼力。整理成 `tests/`（`*-test.mjs` 一个不留），并在 `tools/run-tests.mjs` 加了跑分器（`node tools/run-tests.mjs` 全量约 20 秒、`node tools/run-tests.mjs dedupe` 跑子集、`--list` 只列名字），`package.json` 补 `scripts.test`。搬迁时把测试里的 `./lib/...` 相对导入改成 `../lib/...`，两处按 `import.meta.url` 算仓库根的脚本改成「上一级」，所以**在哪个目录执行都行**；`docs/TESTING.md` 的跑法改写、`tools/probes/README.md` 与 DETAIL 的仓库结构同步更新 |

---

## 2.7.x / 3.0.x

| 版本 | 主题 | 变化 |
|---|---|---|
| **3.0.3** | 开源打包 + 两处修复 | 把此前「未发布」的一批改动随源码打包（说话规则统一、删一次性回复、JSON 外壳还原、设置页重排、搜索只复用会话、人设名字同步、测试收进 `tests/` 等）；本版新增「`qq_say` 参数是 JSON 字符串时先还原再发」与「`/simulate` 干跑固定直连、不会误发」两处修复及测试；全量 42/42；开源包做了隐私脱敏（真实 QQ 号 / 群名 / 地点 / 聊天原文 / 本地路径 → 示例值，交接文档不入包）。详见本节上方详细条目。 |
| **3.0.2** | 许可改为 PolyForm Noncommercial + 隐私说明 + 探针归档 | `LICENSE` 从 MIT 换成 **PolyForm Noncommercial License 1.0.0**（源码可见、允许非商业使用、禁止商业使用），Required Notice 为 `Copyright 2026 洛炙羽 (GitHub: trigger-one)`；`package.json` 增加 `author`、`license: SEE LICENSE IN LICENSE`，`files` 加入 `PRIVACY.md`；新增 `PRIVACY.md`（读了什么/发到哪/留多久/怎么关，特别点出「群友发言会交给模型」「陌生词可能被当搜索词」「进群前请告知」）；`THIRD_PARTY_NOTICES.md` 第 1 节结论跟着改成「自主选择非商业许可、与两个上游方向相容，但不允许把 MIT 代码搬进来混许可」；README 第 8/9 章同步（许可段落改写为「允许/不允许」清单，文档清单加 PRIVACY）；8 个早期手工探针移入 `tools/probes/` 并附 README（说明已过期、要改前缀与守卫、别在插件运行时跑，附「现在用什么命令代替」对照表）；文档版本统一 3.0.2 |
| **3.0.1** | 开源准备：许可证与上游授权确认 | 新增 `LICENSE`（当时为 MIT，含非官方与风险声明）与 `THIRD_PARTY_NOTICES.md`（两个上游项目的许可状态、Required Notice、二次开发边界、可复现的相似度审计）；做了一次逐文件审计（55 个自有源码 vs 上游 364 个文件，8-token shingle），最高重合 4.0% 且只出现在测试脚手架上，生产代码全部 <1% ⇒ **本仓库不含上游源代码**；README 第 9 章改为「许可与鸣谢」，把「部分代码直接调用上游源码」的说法更正为「独立实现、思路与参数参考」，并补上无隶属腾讯/风险自负的说明；`package.json` 增加 `license` 并把 `LICENSE`、`THIRD_PARTY_NOTICES.md` 加入发布清单；新增 `.gitignore`（`node_modules/`、运行日志、zip、编辑器目录） |
| **3.0.0** | 完整改名「鱼缸 · Fishbowl」 | 包名 `@local/qq-bot` → `@local/fishbowl`（需重装 bundle，profile 里旧的 `include:qq-bot` 要移除）；数据目录 `plugin-data/qq-bot` → `plugin-data/fishbowl`（启动时自动搬迁，搬不动就留 `<old>.migrated-<时间戳>`）；接口前缀 `/qq-bot-api` → `/fishbowl-api`（旧请求头 `x-qq-bot` 过渡期仍接受）；宿主工具 `qq_bot_*` → `fishbowl_*`；驱动锁 `dsh-qq-bot-driver.lock` → `dsh-fishbowl-driver.lock`；设置页 section id → `fishbowl`；README 增加「鸣谢」致谢 dsh-qq 与 qq-bridge 及其作者。会话内的 `qq_*` 聊天工具不变 |
| **2.7.1** | 定名「鱼缸 · Fishbowl」 | 插件对外名字改为「鱼缸」（英文 Fishbowl）：locale 标题/描述、设置页顶部与导航、README/DETAIL 标题；包名与目录仍是 `@local/fishbowl`，技术接口不变。README 补「名字的由来」 |
| **2.7.0** | 文档拆成四份 + 定名「鱼缸 · Fishbowl」 | README 只留「介绍/安装/快速开始/基本使用」；架构与数据结构进 `docs/DETAIL.md`；测试矩阵进 `docs/TESTING.md`；版本与事故进 `docs/CHANGELOG.md`。补齐 2.6.17–2.6.42 的所有遗漏（表情额度、宽松档、DPI、节假日、借登录态、单一搜索出口、多播拆条、晚安免等、先占坑再跑、轮次摘要），修掉「兜底直发」自相矛盾与过时路径；51 条路由、9 个 agent 工具、22 条驱动命令按代码重新核对 对外名字改为「鱼缸 · Fishbowl」（包名仍是 `@local/fishbowl`）；顺带修掉 `engine-log-test` 的偶发失败：用例没按住 `talk.wakeProbability`，5% 随机唤醒会让「普通闲聊」变成「已唤醒」（连跑 25 次 0 失败） |

---
## 2.6.x

| 版本 | 主题 | 变化 |
|---|---|---|
| **2.6.42** | 轻量记忆 | 每轮收尾写一句摘要进 `.idx.json`（≤100 字，硬上限 150）；`qq_history_index` 展示；触发点顺手回填最近 2 轮空白；`qq_history_search` 命中项带该轮摘要；**搜索不扫摘要**；新增 `POST /history/summarize` |
| **2.6.41** | 说话只有一套约定 | 删掉 `[SKIP]` 暗号与 `allowSkip`：不输出正文就是不说；定时任务**先占坑再跑**（`claimTaskRun`）+ `runningTasks` 挡并发 + 失败放开坑位，修掉「播报两遍」 |
| **2.6.40** | 晚安免等 + 超时可见 | 对方明确说「晚安/拜拜/不聊了」时 `qq_sleep` 免等 5 分钟；设置页露出「一轮最长多久」（`talk.turnTimeoutMs`） |
| **2.6.39** | 主动找话题不再漏旁白 | `maybeProactive()` 改走长回合（`startTurn` + `note`）；`isSpectatorNote()` 支持剥括号、第一人称收声说明 |
| **2.6.38** | 多条播报拆开发 | 任务提示词识别「每条/逐条/分开」，`runTask()` 用 `splitReply` 按行拆成多条发出 |
| **2.6.37** | 一个搜索出口 | `taskSearchQuery()` 改成「内容即查询词」；聊天侧新增第 9 个 agent 工具 `qq_search`；两条路径共用 `lookup()` |
| **2.6.36** | 代码里不留地点 | 删掉 `weather.js`、`pickCity()`、`CITY_NAMES`、`/weather` 路由与 `weather` 配置——搜索只走联网，查询词就是内容 |
| **2.6.35** | 资讯搜索词去城市 | 资讯类不再拼 `pickCity()` 的城市，固定搜「今日热点资讯 时事新闻 热搜」 |
| **2.6.34** | 联网搜索 401 | 定时器触发的搜索没有发起者会话 → 退回死 API Key。新增 `warmAgent()` 预热会话 + `withInitiator()` + 透传 `llmProvider` |
| **2.6.33** | 安静关键词存不住 | `fromConfig()` 白名单漏了 `muteKeywords/muteMs/turnTimeoutMs`，保存后被服务端兜底重刷。补齐 + 结构测试加两项 |
| **2.6.32** | 默认安静关键词 | 默认 `muteKeywords` 改成 `["鱼鱼house"]`，安静 5 分钟；打包 |
| **2.6.31** | 安静关键词 | 命中就当场收声：清定时器/收件箱、`live.muted` 拒发、`waitInTurn` 立刻返回、`phase='sleep'` 安静 N 分钟；`POST /mute` |
| **2.6.30** | 表情提示词改主动 | 从「想发就发/不必每轮都发」改成「遇到调侃/玩笑/惊讶/赞同/无奈/庆祝/撒娇主动搜一张，没合适的就算了」；两处提示词同口径 |
| **2.6.29** | 节假日联网同步 | `holidays.js` 支持 holiday-cn / timor 两种来源、合理性校验、按年存放；`GET /holidays`、`POST /holidays/sync`；设置页「同步最新的节假日表」 |
| **2.6.28** | 设置跟着账号走 | `config.json` 回到 `accounts/<uin>/`；`useDir()` 连配置一起换并 `engine.resetRuntime()`；新账号继承最近一份设置 |
| **2.6.27** | 设置页分区 | 五个标签：连接 / 自主聊天 / 人设与模型 / 数据 / 日志与测试；`client-structure-test` 增加标签-卡片对应检查 |
| **2.6.26** | 配置被默认值覆盖 | 从 `backup\legacy-*` 恢复 7019 字节配置（persona + 2 个任务）；`saveConfig()` 加「没读到就不覆盖」守卫 |
| **2.6.25** | 配置改全局（后被 2.6.28 反转） | `config.json` 移到根目录共用；`useDir()` 不再换配置（用户实测「切号配置清空」后改回每账号一份） |
| **2.6.24** | 去掉「启动 NTQQ」 | 用户选「自己登录、插件只检测」：删 `POST /ntqq/install`、`/ntqq/launch` 与安装目录 UI；绑定要求已打开会话 |
| **2.6.23** | 按账号分家 | `accounts/<uin>/` 目录、账号自动识别、`settings.json` 记绑定、合并式迁移 `mergeMove()`、`markVerified()` 核对昵称 |
| **2.6.22** | 瞬时 UIA 异常容错 | `classifyPollError()`：`FindAll`/`ElementNotAvailable` 等判 transient，只记 `uiHiccups`，不写 `lastError` |
| **2.6.21** | 分辨率与缩放 | 驱动声明 Per-Monitor V2；`Get-State` 返回 `rect/scale/dpi/dpiAware`；`mergeState()` 只合并不覆盖；最小化=挂起；插件侧清理多余驱动 |
| **2.6.20** | 表情缩略图 | 宽松档（≤110 且领先 ≥20）+ 驱动 `cellimage` 抓面板缩略图 → `panel-thumbs/`；面板独有表情也能显示、也能识别 |
| **2.6.19** | 表情库以面板为准 | `lib/sticker-sync.js`：面板决定库里有谁、目录只提供原图；`Select-StickerTab` 逐个标签点；`Get-QqWindow` 改按形状找 |
| **2.6.18** | 前端结构体检 | 插行把 `h(Row, props)` 写成 `h(Row, h(Row,…))` 导致页面 React #31 崩；新增 `client-structure-test.mjs` |
| **2.6.17** | 表情额度按轮给 | 「一轮最多一张」改成 `maxPerTurn`（默认 3，1–8）；唤醒包写清额度；额度与冷却各管一件事 |
| **2.6.16** | 任务槽位与切会话 | 手动跑不再占槽位（`noteTaskManual`）；15 分钟内手动发过跳过；误占自愈（`dropBogusTaskClaim`）；写了 `target` 会临时切过去发、发完切回 |
| **2.6.15** | 任务优先 | 任务改走直连模型（`preferDirect`），不再排聊天会话的锁；日志标记「插队执行」；任务发言不占轮次额度 |
| **2.6.14** | 长回合里发得出去 | 唤醒包补【表情包】段；`startTurn()` 算概率闸门；`stickerSent` 防一轮多张 |
| **2.6.13** | 回填与在场人收尾 | `speakers` 重建接口 + 打包 |
| **2.6.12** | 在场人修正 | `noteEpisodeReply(chatKey, who)` 默认人设名，新增 `noteEpisodeSpeaker()`；`rebuildEpisodeSpeakers()` + `POST /history/rebuild-speakers` |
| **2.6.11** | 历史回填 | 新拿到 QQ 号时回填旧转写（填 uin / 改名 / 跳过自己 / 幂等 / 原子替换） |
| **2.6.10** | 发送人识别不稳 | 名字归一化（空白/零宽/NBSP/NFKC）+ 多 `avatar-span` 比较 + Y 坐标几何兜底 + 卡片昵称核对 + 失败分档冷却 |
| **2.6.9** | 页面 404 | 冷启动早于 `webServer`/`tools` 发布 → 两个注册块被静默跳过。改 `ctx.inject(['webServer','tools'], …)`；`plugin.log` 落盘面包屑 |
| **2.6.8** | 删掉兜底直发 | 模型只写文本、没调 `qq_say` 就什么都不发（旁白正则堵不完，从结构上解决） |
| **2.6.7** | 表情发送要验证 | 点面板后回读时间线确认，失败重试一次，两次失败如实报错；`isSpectatorNote()` 过滤旁白 |
| **2.6.6** | 不丢消息 | `alignTail()` 四层对齐；回合开着时消息进收件箱；打包 |
| **2.6.5** | 文件形式的图片 | 识别 `file-message--content`，缩略图当图片、正文为「文件名 大小」 |
| **2.6.4** | 弃用轮换 + 修看图 | 「换会话 + 交接」整套弃用；会话只吃文本 → `startTurn` 先 `describeImages()` 把描述放进唤醒包 |
| **2.6.3** | 长回合真机验证 | 三件工具跑通 373 秒长回合（说 2 次 → 观察 5 分钟 → 退场 0 条），文档补「长回合：发言走工具」 |
| **2.6.2** | 轮换与交接（2.6.4 弃用） | `contextEpisodes` 窗口 + `session.rotate()` + 交接稿 + `qq_history_*` |
| **2.6.1** | 首个 2.6 打包 | 用户备份点 |

---

## 2.5

| 版本 | 变化 |
|---|---|
| **2.5.0** | 发送人识别（QQ 号当主键 + 名字别名 + 改名叫原名）、转写 `chats/<会话>.jsonl`、`/people`、`/whois`；昵称脏数据（`查看X的个人主页`）清洗；负缓存 10 分钟 |

---

## 2.0 – 2.4

| 版本 | 变化 |
|---|---|
| **2.4.0** | 表情从「拼进 system prompt」改成**工具调用**（`qq_sticker_list` / `qq_sticker_send`），省上下文；设置页删掉整张「表情库」标签，按钮挪进「说话方式」 |
| **2.3.x** | 会话唯一性：`keepOnly()` / `purge()` / 世代号 `-gN`；修掉「注册表为空时把唯一会话删掉」；启动激活加 `boot-error.log` |
| **2.2.0** | 会话清理接口（`/sessions`、`/sessions/purge`），一个 QQ 会话一个 DSH 会话 |
| **2.1.x** | 路线 B：QQ 消息接进真正的 DSH 会话（会话 id 必须 ASCII，中文 id 会每轮 `TRANSPORT` 失败）；人设改成每轮用户消息前提示；删掉模型卡片里重复的提供方/温度 |

---

## 1.x（早期）

这个阶段的版本号没有逐条留档，能力里程碑：

1. **UIA 接管收发**：放弃 OneBot/NapCat/SnowLuma，`Chrome_WidgetWin_1` + UIA 读消息、合成鼠标键盘发消息；
   发现会话行只支持 `InvokePattern`、消息区 `ml-container`、编辑器是 `ProseMirror`。
2. **后台收发的关键突破**：向 `Chrome_RenderWidgetHostHWND` 发鼠标消息拿焦点、文本按 **GBK 字节**逐个 `WM_CHAR`、
   `VK_RETURN` 发送——全程不抢前台。
3. **常驻驱动**：`resources/qqnt-driver.ps1`（stdin/stdout 每行 JSON）+ `lib/qqnt.js` 轮询与去重；
   期间踩过「时间戳进指纹导致重复」「重载泄漏驱动进程」，用「距底部偏移」与锁文件解决。
4. **设置页与用量**：主题 token 只有 14 个、没有 on-brand 文字色；用量统计、多时段静默、高峰时段与计费。
5. **看图**：`PrintWindow` 截图 → `attachments.saveImage()` → 视觉模型；修过「连续两张相同图片被去重丢掉」。
6. **表情库**：从面板标题起步 → 磁盘原图 + 指纹配对 → 视觉模型补含义 → 自主发表情。
7. **定时任务**：`lib/tasks.js` 到点跑任务、补跑窗口、任务内容里提到天气/热点就去搜。
8. **联网搜索**：`lib/search.js` + `lookup()`，最初用配置里的 API Key，后来改成借账号登录态。

---

## 事故复盘（按严重程度）

### A. 配置被默认值覆盖（2.6.23–2.6.26）

- **现象**：切账号后设置「清空」；`state.json` 从 57KB 变 814 字节、`config.json` 从 7019 字节变 3411 字节默认值。
- **根因**：①2.6.23 把 `config.json` 放进 `accounts/<uin>/`，新账号目录只有默认值；②`load()` 在解析失败时
  直接 `defaultConfig(); saveConfig();`，而 `saveConfig()` 没有任何"没读到就别覆盖"的保护。
- **修复**：`stateLoadedFromDisk` / `configLoadedFromDisk` 标记 + 守卫（未读到且文件 >2KB 时写到 `.fresh-<ts>`）；
  从 `backup/legacy-*` 恢复真实配置；2.6.28 明确「设置跟着账号走」并让新账号继承最近一份。

### B. 迁移只搬了一半（2.6.23）

- **现象**：3581 行聊天记录留在根目录，`accounts/<uin>/chats` 是空的。
- **根因**：`ensureAccountDir()` 预建了 `chats/`、`stickers/`，`BotStore.load()` 又写了 `config.json`，
  `migrateLegacy()` 看到目标存在就整目录跳过。
- **修复**：`ensureAccountDir()` 只建账号目录；新增 `mergeMove()` 合并式搬迁（同名目录递归、文件冲突更旧者胜出、
  残留写 `<name>.legacy`）；迁移提到 `new BotStore()` 之前。

### C. 定时任务播报两遍（2.6.41）

- **现象**：12:00:19 与 12:00:39 两次 `插队执行`，各发三条。
- **根因**：`noteTaskRun()` 在任务**跑完**才写 `lastRunKey`，而一次任务要二十几秒，下一个 20 秒 tick 又认为这档没跑。
- **修复**：`claimTaskRun()` 跑之前就占坑 + `runningTasks` 挡并发 + 失败时 `clearTaskRun()` 放开补跑。

### D. 模型旁白被当成发言（2.6.8 / 2.6.39）

- **现象**：群里出现「（这次没有需要接的话，我就先不发了）」「还是他们聊游戏里的赚钱路子，我插不上，这轮就不出声了。」
- **根因**：一次性 `reply()` 路径把模型输出当正文发；`isSpectatorNote()` 正则堵不住所有说法。
- **修复**：2.6.8 起删掉「兜底直发」，长回合只认 `qq_say`；2.6.39 把主动找话题也改成走长回合，
  并给 `isSpectatorNote()` 加「剥括号 + 第一人称收声说明」两条规则。

### E. 删代码把文件头整段删掉（2.6.36）

- **现象**：11 个测试报 `clamp / sleep / HISTORY_CAP / asksForSticker / searchWeb is not defined`。
- **根因**：删 `CITY_PREFIX` 常量块时用 `head.replace(/\/\*\*[^]*?\*\/\s*$/u, '')` 清理块尾注释，
  该正则从文件**第一个** `/**` 懒匹配到结尾。
- **修复**：从上一个 zip 里取出旧 `lib/engine.js` 的第 1–36 行拼回；教训：大文件只做定点 `edit`。

### F. 页面 React #31 崩（2.6.18）

- **现象**：设置页白屏，控制台 `Minified React error #31 … object with keys {label, hint}`。
- **根因**：往 `client.js` 插行时把 `h(Row, {…}, children)` 拼成 `h(Row, h(Row, {…}), …)`，
  props 变成了子节点。
- **修复**：按行号整块重建那一区域；新增 `client-structure-test.mjs` 静态体检这种形状。

### G. 插件页面 404 / 工具消失（2.6.9）

- **现象**：`/fishbowl-api/*` 全 404，`qq_bot_*` 工具不在列表里，但驱动还在跑、还在自动回复。
- **根因**：冷启动时 `ctx.get('webServer')` / `ctx.get('tools')` 还是 `undefined`，两个注册块被静默跳过，
  错误只写进内存环形缓冲（而缓冲只能通过没挂上的路由读，死锁）。
- **修复**：`ctx.inject(['webServer','tools'], …)` 等服务发布后再挂载；日志落 `plugin.log`；20 秒看门狗。

### H. 带 `[SKIP]` 的消息被发进真群（2.6.41 前）

- **现象**：群聊出现一条内容就是 `[SKIP]` 的消息。
- **根因**：`silent` 判定带 `allowSkip` 前置条件，自检/直接回复路径 `allowSkip=false`，字面量就被发出去。
- **修复**：2.6.41 直接删掉 `[SKIP]` 这套约定——不输出正文就是不说。

### I. 联网搜索 401（2.6.34）

- **现象**：定时任务播报失败，日志 `DeepSeek API error (HTTP 401): Your api key: [REDACTED] is invalid`。
- **根因**：Harness 只有在调用带"发起者会话且走 `deepseek-account`"时才用账号登录态；
  定时器触发时没有活着的 agent，退回配置里的死 Key。
- **修复**：`warmAgent()` 确保会话里有 agent 再 `withInitiator()`；拿不到时明确告警「这次大概率会退回 API Key」。

### J. 表情「日志说发了、实际没发」（2.6.7）

- **现象**：日志 `已发送表情`，群里没有。
- **根因**：只记录了"点了面板格子"，点击成功 ≠ 消息出现。
- **修复**：发送前后比图片条数（`pictureCount()`），3 秒内没有就重试一次，两次都失败就报错。

### K. 表情库与账号实际不一致（2.6.19）

- **现象**：库 51 张，面板只有 34 张；取消收藏的图一直在库里。
- **根因**：同步只按磁盘目录建档，而目录**只增不减**。
- **修复**：面板决定"谁在库里"，目录只提供原图；面板扫描不完整时禁止删减。

### L. 驱动多实例 / 误杀自己（2.6.21）

- **现象**：同时 3 个 `qqnt-driver.ps1`；探针工具 `exit code -1` 无输出。
- **根因**：单实例锁只在主循环读到一行输入后才复查（`Read-Line` 阻塞），空闲旧驱动永不退出；
  清扫逻辑按 `CommandLine -match 'qqnt-driver'` 把我自己的 PowerShell 也杀了。
