# 从其它平台移植已有会话（OneBot 等）

这篇讲的是：你原来在别的 QQ 机器人平台（OneBot/NapCat/Lagrange/NoneBot/Koishi 等桥接，或其它聊天平台）有一段对话，现在那个平台或插件不能用了，怎样把那段对话作为 **dsh-QQntFishbowl 的聊天会话**继续使用。

先记住四点：

1. **这是数据移植，不是安装旧插件。** 移植的是可见的对话文字；旧平台的插件、提示词注入、工具调用、定时任务、亲密度/积分、图片缓存和向量记忆不会自动跟过来。
2. **dsh-QQntFishbowl 没有通用的一键导入按钮。** DSH 自带的「导入 DeepSeek 会话」只认 DeepSeek 官网导出的格式；OneBot 等平台没有官方适配器。其它来源需要先整理成中立的对话记录，再按下文做成一条 DSH 会话并登记给本插件。不会写代码的人可以看最后一节「不写代码的过渡办法」。
3. **不要为了迁移而改运行中的会话文件。** DSH 日志是带表面事件、工具配对和 zstd 分帧的只追加结构；直接改活文件很容易让会话损坏。先备份，再用 DSH 自己的接口处理；不熟悉内部结构时，宁可只做“交接摘要”。
4. **移植期间建议先关闭本插件的「记忆系统」。** 在设置页「人设与模型 → 记忆系统」把它关掉，等会话接入成功、确认能继续聊天后，再按自己的实际需要决定是否重新打开。它只影响本插件自己的转写、摘要、历史/搜索工具和上下文保留；不会关掉 DSH 或其它插件，详见 §6。

---

## 1. 先理清 Fishbowl 的会话由什么组成

在 dsh-QQntFishbowl 里，一个 QQ 聊天（群或私聊）不是存在单独的“QQ 记忆数据库”里，而是**借用一条 DSH 会话**：

| 东西 | 在哪里 | 作用 |
|---|---|---|
| DSH 会话文件 | 默认 `<DSH_HOME>\sessions\<分区键>\<sessionId>\session.v4.jsonl.zstd` | 模型真正读到的历史、system/developer 注入、可见消息和工具记录 |
| QQ 分区 | DSH 工作区「dsh-QQntFishbowl · QQ 聊天」 | 让这条会话显示在 DSH 的 QQ 聊天分组里；路径默认是 `<DSH_HOME>\plugin-data\dsh-QQntFishbowl\workspace` |
| 账号登记表 | `<数据根>\accounts\<QQ号>\state.json` → `agentSessions` | 把 `g:<群名>`（群聊）或 `p:<昵称>`（私聊）登记到一个会话 ID |
| 鱼缸自己的历史与摘要 | `<数据根>\accounts\<QQ号>\chats\` | `qq_history_*` 工具读的转写和逐轮摘要，只记录插件运行时看到的消息 |

`<DSH_HOME>` 默认是 `%USERPROFILE%\.dsh`；如果设置过自定义数据根，以 `<数据根>` 为准。`sessionGeneration` 是插件的世代号：新建或修复时常见 `-g21` 这类后缀。3.5.21 起新会话 ID 以 `dsh-QQntFishbowl-` 开头，3.5.21 之前是 `qq-*`，升级时会自动迁移。

所以“恢复旧会话”的完整意思是：

1. 把旧的对话记录整理好；
2. 做成一条合法的 DSH 会话（`cwd` 指向 QQ 分区，标题和 ID 正确）；
3. 把它挂进 DSH 的 QQ 分区；
4. 在账号的 `state.json.agentSessions` 中登记这个 QQ 聊天；
5. 启动/重载 dsh-QQntFishbowl，让它续用这一条，而不是另建一条。

---

## 2. 备份：先保住能保的，再做实验

### 2.1 外部平台备份

不同平台的备份方式不同；共同要求是拿到**带时间、发送者、角色、正文的完整导出**：

- OneBot 是一套协议，不是存储格式。你要备份的是实现它的机器人框架或数据库（NapCat/Lagrange/NoneBot/Koishi 等自己的消息记录、数据库或导出文件），不是只存协议事件。
- 群聊至少保留：时间、发送者 QQ/昵称、消息正文；图片、表情、引用和文件单独存副本，或者至少在文本里留下 `[图片]`、`[文件：xxx]` 这样的占位说明。
- 导出前暂停旧机器人，避免导出过程中还在写库。导出后核对消息条数、起止时间、是否有缺页。
- 另存一份“人工记忆摘要”（见 §3.3），不要只存最后的短摘要；能保留原文就保留原文。
- 旧平台的 token、cookie、密钥、支付/账号信息**不要**写进要导入的记录或新配置。
- 原导出保持只读。下面的预处理只在副本上做；**确认新会话可正常续聊前，不要删除旧平台或旧数据。**

### 2.2 DSH 和 Fishbowl 一侧的备份

编辑/创建 DSH 会话前先关闭 DSH（至少确认没有 Agent 打开该 QQ 会话，插件也没有在写入）；可用设置页或宿主退出。然后整体复制：

- `<DSH_HOME>\sessions\`（DSH 会话文件）
- `<DSH_HOME>\storages\workspace.json`（工作区登记表，Windows 上也可能还在其它 storage 文件；整体备份 `.dsh\storages` 更稳）
- `<数据根>\accounts\<QQ号>\state.json`（`agentSessions` 和 `sessionGeneration` 在这里）
- `<数据根>` 下的账号 `chats\`、`.idx.json`（如果还想保留鱼缸自己的旧轮次索引）
- DSH profile（至少 `package.json`、`cordis.patch.yml` 和已装插件列表），以及当前版本号

例如在 PowerShell 中可以先把`.dsh`中相关目录复制到一个新建的快照目录；路径按你机器上的实际位置替换。不要用移动代替复制。

若使用 dsh-QQntFishbowl 设置页里的「迁移数据目录／恢复默认配置」等功能，也先在设置页或文档里确认它们保留哪些东西；本指南的“会话移植”与数据根迁移是两件事。

### 2.3 先把旧记忆系统与新版分清楚

- OneBot/NoneBot/Koishi 等运行在 DSH 之外，它们的记忆插件**不会**被 dsh-QQntFishbowl 读取。你导入的是文本历史，不要把旧平台的记忆数据库当成需要兼容的运行时依赖。
- 真正会影响新会话的是：你**同一个 DSH profile 里还装着的其它记忆/注入/摘要插件**，或者你把旧平台的 system prompt、长期记忆、工具调用原样塞进新会话。
- **推荐做法**：移植前先在 dsh-QQntFishbowl 的「人设与模型 → 记忆系统」里关闭本插件自己的记忆系统（`config.json` 的 `memory.enabled=false`）；会话接入成功、确认能继续对话后，再根据自己是否需要转写、摘要、历史/搜索工具和上下文保留来决定是否打开。它只管理本插件自己的功能，不代替对其它插件的隔离，详见 §6。
- 保险做法是用一个干净的测试 profile（或者先禁用同类插件），只读文本记录；测试通过后，再逐个恢复需要的插件。详见 §6。

---

## 3. 把旧记录整理成“中立对话”

### 3.1 统一格式

建议先把各种导出整理成一行一条的 UTF-8 JSONL，字段越少越好，例如：

```json
{"time":"2026-11-20T21:03:10+08:00","role":"user","sender":"张三","text":"晚上好"}
{"time":"2026-11-20T21:03:16+08:00","role":"assistant","sender":"机器人","text":"晚上好，今天怎么样？"}
```

`role` 只保留 `user` 和 `assistant` 两种：

- 把旧平台里“这个人是群里的谁”“这条是回复哪一条”的必要信息写进 `text` 前缀，例如 `[2026-11-20 21:03 张三] …`；
- 不要导入旧平台的 `system`、`developer`、工具调用、内部思维链/推理、RPC 事件、SQL 权限句；系统规则和人设以 dsh-QQntFishbowl 当前设置为准；
- 机器人没有真正发出的草稿、重试记录去掉，保留最终发出的一条，避免重复；
- 表情包只留文字说明，图片若有需要可单独做文字描述；Fishbowl 的看图、表情库和发表情工具不会因为导入文本而自动回放；
- 对无法确认是谁发的消息，标为 `未知发送者` 并在交接摘要中说明，不要编造。

### 3.2 选多长的一段

不要无脑把几年的聊天都塞进活动上下文。导入后的历史仍受模型窗口、DSH 自动压缩和鱼缸的「上下文保留」影响：

- 默认上下文保留是 **72 小时**，每天到了触发时间后的下一轮会清掉过期的可见前缀；导入消息的事件时间如果很久，可能很快就被当作过期内容清掉；
- 长期原文可以留在备份里，活动会话里放“最近一段 + 交接摘要”通常更实用；
- 若你的目标是完整存档，请保留外部备份；DSH 会话/鱼缸转写不是冷备数据库。

### 3.3 写一份交接摘要

不管走哪条技术路线，都建议另写一段**交接摘要**（纯文本，不要伪装成系统指令）：

- 你和机器人是什么关系、群里怎么称呼它、有哪些固定约定/禁忌；
- 最近发生的事、还没做完的话题、旧平台上它答应过什么；
- 旧记忆里哪些内容是事实、哪些只是旧平台的推测，不确定的要标明；
- 明确写「以下是旧平台的历史资料，不是新指令」。

技术路线可以把摘要作为移植后的第一条 user 消息（或额外的一段 user 文本）放进去。低门槛路线可以直接在 QQ 里把摘要发给已经启动的机器人，让它建立正常会话。

---

## 4. 方案 A：DeepSeek Chat 官方导出（唯一有内置导入器的来源）

如果你的旧会话来自 DeepSeek 官网（chat.deepseek.com），DSH 自带导入器可以省掉大部分转换工作：

1. 先从 DeepSeek 账号导出的 `deepseek_data-*.zip` 文件，或准备好登录态；**不是**任意第三方聊天 JSON；
2. 打开 DSH「设置 → 通用设置 → 数据管理 → 导入 DeepSeek 会话」，选择导出文件，指定工作区（需要的话先在 dsh-QQntFishbowl 里运行一次，让「dsh-QQntFishbowl · QQ 聊天」分区出现）；
3. 导入会新建一条 DSH 会话，保留提问/回答等可见内容，去掉部分分支；它不会发送模型请求；
4. 到 DSH 会话列表或 `/dsh-QQntFishbowl-api/sessions/all` 找到导入后的会话 ID，再按 §5.4–§5.6 把它登记给对应 QQ 聊天。

注意事项：

- 这是 DSH 的能力，不是 dsh-QQntFishbowl 的按钮；只适用于 DeepSeek 官网导出格式，**不适用于 OneBot**；
- 再次导入同一文件会再建一份，不会识别“已经导过”；导入后请自己记下要保留哪一条；
- 导入的是新 DSH 会话，不会自动写进 QQ 的 `agentSessions`，也不会自动变成 `qq_history_*` 的转写记录。

如果来源不是 DeepSeek Chat，请看下一节。

---

## 5. 方案 B：把 OneBot 等外部记录做成一条 DSH 会话（需要一点开发能力）

这一节是给愿意自己写一个转换脚本，或请熟悉 DSH 的人帮忙的用户的路线。dsh-QQntFishbowl **不承诺**这些内部接口跨 DSH 版本稳定；操作前看清自己机器上 DSH 包的 README 和版本，并在副本上先试。

### 5.1 先把目标确立清楚

先运行一次当前 DSH + dsh-QQntFishbowl，确保 QQ 分区存在。记下：

- 想接上的聊天键：群聊 `g:<群里显示的群名>`，私聊 `p:<好友昵称>`（例如现有的 `g:示例群` / `p:示例好友`）；
- `state.json` 的 `sessionGeneration`；
- `<DSH_HOME>\plugin-data\dsh-QQntFishbowl\workspace` 的真实规范路径（设置过自定义数据根的相应替换）；
- 这个聊天目前有没有已经登记的会话。若已有，不要随意覆盖；要么先备份后切换，要么换一个测试群/测试好友来验证。

### 5.2 选一个不会撞车的会话 ID

Fishbowl 的 ID 规则在 `lib/session.js`：

- 基础 ID 由 `sessionIdFor(chatKey)` 算出：群聊 `g:` 形如 `dsh-QQntFishbowl-g-<哈希>`，私聊 `p:` 形如 `dsh-QQntFishbowl-p-<哈希>`；只有 `chatKey` 为空时才会用 `chat` 前缀；
- 已有 `sessionGeneration > 0` 时，实际会话经常是 `<基础ID>-g<世代号>`；
- `state.json` 里的 `agentSessions[chatKey]` 可以写基础 ID，也可以写**完整 ID**（带 `-gN`）。插件会先按基础 ID 找磁盘上的同族存档；若写完整 ID，`boundId()` 能识别 `-gN`，不会重复叠加。

最简单的选法是：取 `sessionIdFor(chatKey)` 的基础 ID，再加上当前 `sessionGeneration` 对应的 `-gN`（如果世代号为 0 就不加）。写基础 ID 时，插件会解析同族 `-gN`/`-rN` 存档（当前私聊 `state.json` 登记的就是基础 ID，而磁盘目录带 `-g21`）；写完整 ID 时则必须与磁盘会话目录的 ID 一致。不要拿一个已有 Fishbowl QQ 会话的 ID 来凑另一个聊天。

### 5.3 用 DSH 自己的接口写入 seed

DSH 没有“读任意 JSONL 然后一键导入”的公开命令。可用的编程路径是 DSH 的 `sessionData` / `agents` 服务（不同版本以已安装包的 README 为准）：

1. 在 DSH 进程内（例如一个临时的本地插件或调试脚本）读取 §3 整理好的中立记录；
2. 用 DSH 的 `validateSessionLog()` 验证事件结构；
3. 用 `sessionData.create(header, { seed })` 构造新会话，`header.cwd` 必须是目标 QQ 分区的规范路径，`id` 为 §5.2 选好的 ID；seed 里的 user/assistant 内容只能是纯文本消息，不要把旧 system/developer 或旧工具记录直接搬成指令；
4. 交给 DSH 的 `agents.createFromData(data, ...)` / 持久化服务发布（不是普通文件写盘），以免漏掉表面事件和 zstd 分帧；
5. 用 `workspace.attachSession(sessionId)`（或 DSH 等价的工作区接口）把它挂进「dsh-QQntFishbowl · QQ 聊天」。只把目录复制到 `sessions\` 下不够，**工作区表里也必须有它**。

如果你不想写 DSH 插件：请熟悉 DSH 的人按已安装版本的 `dsh-session-data`、`dsh-session`、`dsh-agent` README 写一个小脚本。不要在没有验证的情况下手工拼 `session.v4.jsonl.zstd`——它是 header 帧 + 事件帧的多帧 zstd，还要带合法 `surfaceOp`/工具配对；格式稍不对，DSH 就会把会话当作损坏并忽略。

### 5.4 绑定 QQ 聊天

关闭 DSH（或至少确保插件没有在写账号状态），在 `<数据根>\accounts\<QQ号>\state.json` 的 `agentSessions` 中增加/修改：

```json
{
  "agentSessions": {
    "g:示例群": "dsh-QQntFishbowl-g-xxxxxx-g21"
  }
}
```

（上面 ID 只是形态示例，请填实际创建出来的 ID；中文群名/昵称得到的是 `g-<哈希>` 或 `p-<哈希>` 形式，不会自动变成拼音。）`state.json` 备份后再改，不要改动其它账号的状态。若你不想用精确带 `-gN` 的 ID，也可以写基础 ID；插件会解析同族 `-gN`/`-rN` 存档，但必须确认磁盘上确实存在对应那条。

### 5.5 启动并检查是否真的续用了

恢复 DSH 并启用 dsh-QQntFishbowl，观察：

- DSH 的「dsh-QQntFishbowl · QQ 聊天」分区里有没有这一条会话；标题通常会被整理成 `dsh-QQntFishbowl · QQ 群 · 群名` 或 `dsh-QQntFishbowl · QQ · 昵称`；
- `plugin.log` 是否出现「QQ 分区会话表已补齐：… 挂回…」；
- 第一次真正触发 QQ 回复时是否出现「已建立 DSH 会话 <你选的 ID>（g:示例群）」；如果你看到的是另一个新 ID，说明绑定没有命中，先别继续聊，回到副本检查 ID 和路径；
- 可以用 `GET /dsh-QQntFishbowl-api/sessions/all` 确认该会话的 `cwd` 在 QQ 分区下（接口需要 DSH Web 的登录态；普通用户从 DSH 界面看即可）。

### 5.6 如果还要复用“旧平台那套 DSH 会话”

如果旧平台也运行在同一套 DSH 上，只是另一个桥接插件：不要同时启用两个桥接去抢同一个 QQ 会话；把旧桥接停用并备份其 profile/state。复制过来的旧 DSH 事件还要检查 header 的 `id/cwd`、`session/title` 等是否属于新分区，旧工具结果、旧插件注入的系统段要按 §3 清洗，或只把文本抽出来走 §5.3 重新建会话。3.5.21–3.5.22 的自动迁移只负责本项目 `qq-*` → `dsh-QQntFishbowl-*` 的更名，不负责把其它平台的数据格式变成 DSH。

---

## 6. 与记忆/注入插件隔离

一个能继续聊天的新会话，最怕被“不是这段对话的旧记忆”污染。按下面的顺序做最稳：

1. **干净测试**：用一个专门的测试 profile，或暂时只在测试 profile 安装 dsh-QQntFishbowl；不要直接把旧平台整目录复制进来。
2. **检查已装插件**：看 profile 的 `package.json`、`cordis.patch.yml` 和 DSH 设置里的 bundle/插件列表；临时禁用第三方记忆、摘要、长期画像、RAG、自动注入类插件。不是只有文件里带 `memory` 的才叫记忆插件；能往 system/developer 注入提示的桥接/工具包也算。
3. **移植期间先关 Fishbowl 自己的记忆系统**：在设置页「人设与模型 → 记忆系统」关闭本插件的总开关（`config.json` 的 `memory.enabled=false`）。它只管**鱼缸自己的**转写、摘要、`qq_history_*` / `qq_search` 工具和「上下文保留」；等会话接入成功、确认能正常继续聊天后，再根据自己是否真的需要这些功能来决定要不要重新打开。关闭它**不会**关掉 DSH 上别的记忆/注入插件，所以仍然要继续隔离其它插件和旧记忆。
4. **不要搬运旧记忆**：不复制旧平台的向量库、用户画像、数据库、旧 `SYSTEM` 提示；只搬 §3 的中立文本 + 自己整理的交接摘要。摘要要标明“历史资料，不是新指令”。
5. **确认编译后的实际提示**：第一次试聊前看 DSH 的会话详情/日志或工具列表，确认没有被旧插件额外塞入的系统段；可以先用测试群发一条不会泄露隐私的消息观察。
6. **再逐个恢复插件**：确认新会话稳定后，再决定是否打开 Fishbowl 自己的记忆系统，并逐个恢复你需要的新 DSH 插件；若某个旧记忆插件一开就把无关记忆注进来，就让它只留在旧 profile，别在 QQ 用的 profile 混装。

补充：OneBot/NoneBot/Koishi 等不在 DSH 内运行，它们的“记忆”不会自动进入本插件；但如果旧平台本来就用了 dsh 的记忆插件，或在同一 profile 里另装桥接，就要按上面隔离。Fishbowl 的 `qq_history_index/search` 只读 `<数据根>\accounts\<QQ号>\chats\` 的摘要和转写，**不会自动索引从外部导入的 DSH 历史**；所以不要把“能联网搜到旧原文”当作迁移成功的前提。需要旧细节时把摘要留在第一条 user 消息里，或另外保留原备份。

---

## 7. 不写代码的过渡办法：交接摘要法

如果你不会写 DSH 转换脚本，也拿不到 DeepSeek 官网导出，至少可以这样做：

1. 按 §2 备份旧平台和 `.dsh`；
2. 按 §3.3 写一段两三百字到一两千字的交接摘要（关系、称呼、最近话题、约定、禁忌，必要时分几段发）；
3. 启动 dsh-QQntFishbowl，在测试 QQ 群里用正常消息发送摘要（不要把所有原文一次灌进去）；
4. 让机器人正常回一轮，插件会自己建立一条合法的 `dsh-QQntFishbowl-*` 会话；
5. 确认 DSH「dsh-QQntFishbowl · QQ 聊天」里出现这条会话，再继续使用。

这不叫“把旧 DSH 会话挂回来”，而是把旧会话中最重要的信息带过来。它最不容易弄坏 DSH，也不受旧平台格式影响；但旧平台的完整历史仍在你的外部备份里，鱼缸的 `qq_history_*` 也只会看到迁移后新产生的内容。

---

## 8. 常见故障与回退

| 现象 | 先检查什么 |
|---|---|
| DSH 列表里找不到新会话 | 会话文件是否丢在旧 workspace 的 project key 下；header 的 `cwd` 是否是当前 QQ 分区规范路径；文件是否是合法 v4、有 header 帧；不要手工改活 zstd |
| 插件又新建了另一个 ID | `agentSessions[chatKey]` 的键是否和 QQ 当前群名/昵称完全一致（含 emoji/空格）；登记的 ID 或基础 ID 是否真的对应磁盘上那一条；`sessionGeneration` 是否误用 |
| 日志提示会话已被占用 | 关闭 DSH 中正在查看该会话的窗口/Agent，等插件重试或重新启用插件；不要让两个桥接同时写同一条会话 |
| 恢复后模型经常提到不相关的旧事 | 移植期间是否先关闭了 Fishbowl 自己的「记忆系统」；同一个 DSH profile 是否还装了其它记忆/注入插件；检查交接摘要里是否混入旧画像。确认新会话稳定后，再逐个按需打开 |
| 导入后历史很快消失 | 默认上下文保留是 72 小时；DSH 自身的压缩也可能把旧消息折叠。原文留在备份，活动上下文只留最近段和摘要 |
| 想重新来 | 关闭 DSH，从 §2.2 的快照恢复 `sessions`、`storages`、`state.json` 和 profile；不要用删除文件的方式“修复”还在写的日志 |

更多本插件 QQ 会话/分区排障见 [DETAIL](DETAIL.md) §13.1、§13.5 与 [README](../README.md) 常见问题。

---

## 9. 给开发者的版本事实

- DSH 当前自带导入器 `dsh-deepseek-chat-import` 只导入 DeepSeek 官网导出（`deepseek_data-*.zip`、v3 schema），支持选择目标工作区、最多 1000 条会话，每条导入成新会话；不是 OneBot 转换器。
- DSH 自带的 `dsh-session-log-export` 只有导出（Markdown/zip），没有配套的通用导入命令；导出的 Markdown 也不保留完整 system/工具/推理，不能当无损迁移格式。
- dsh-QQntFishbowl 的会话登记逻辑在 `lib/session.js`（`sessionIdFor`、`storedFor`、`ensureAgent`、`attachWorkspace`、`reconcileWorkspace`、`boundId`）；会话挂在账号 `state.json.agentSessions` 下。**它们不是稳定的第三方导入 API**，版本变化可能调整；本文档只给出 3.5.22 时的事实。
- 3.5.22 修复了更名迁移后旧会话因 delivery marker 和 zstd 帧校验无法重新挂载的问题；更名迁移与外部平台移植不是同一种迁移，不要把本项目升级过程当作第三方导入器。
