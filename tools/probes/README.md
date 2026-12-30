# tools/probes —— 早期手工探针（已过期，仅供考古）

这 8 个脚本是 2026-11 开发早期用来「摸清 QQNT 窗口结构」的手工探针，
**不属于测试套件**（测试套件在 `tests/`，共 83 个；一把跑完用 `node tools/run-tests.mjs`）。

## 为什么留在这里

它们记录了当时的探索路径——比如怎么发现表情面板不是独立 HWND、怎么试出 `ScrollItemPattern.ScrollIntoView()`
能滚动面板、怎么验证鼠标消息点击等于「立即发送」而 `InvokePattern` 只是塞进输入框。以后 QQ 改版时，
这些脚本可以作为「怎么重新摸一遍」的模板。

## 为什么不要直接跑

- 它们**直接启动原生驱动**（`spawn('powershell.exe', … resources/qqnt-driver.ps1)`），不走 HTTP，也没有接口前缀或认证头；但脚本用相对自身目录的方式拼 `resources/` 路径，所以需要**从项目根目录运行**（或先自行修正路径），否则会找不到驱动；
- 它们会**抢驱动实例的锁**：插件在跑的时候再起一个探针驱动，会让插件的驱动退出、连接断掉
  （正确姿势是先 `POST /dsh-QQntFishbowl-api/disconnect`，跑完再 `POST /dsh-QQntFishbowl-api/connect`，没有 `/reconnect`）；
- 多数脚本会**直接往 QQ 窗口里点/打字**，请只在测试会话里使用。

## 运行前

确认已断开插件驱动（见上），在仓库根目录用 Node 运行对应 `.mjs`；跑完用 `/connect` 让插件重新连接 QQ 窗口。它们只是历史探针，功能验证仍以 [TESTING](../../docs/TESTING.md) 的自动测试为准。

## 现在的等价能力

| 探针 | 现在用什么代替 |
|---|---|
| `test-paneltree.mjs` | `POST /dsh-QQntFishbowl-api/stickers/checkall`（结构体检 + 逐格指纹） |
| `test-scroll*.mjs` | 驱动命令 `scrollto {index}`，或 `/stickers/sync` 自动滚遍全库 |
| `test-shot.mjs` | 驱动命令 `shot`，或 `/dsh-QQntFishbowl-api/lastimage` |
| `test-sticker(s).mjs` / `test-sticker-match.mjs` | `GET /dsh-QQntFishbowl-api/stickers`、`POST /dsh-QQntFishbowl-api/stickers/send` |
| `test-switch.mjs` | `POST /dsh-QQntFishbowl-api/switch` |
