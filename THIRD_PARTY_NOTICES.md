# 第三方组件与上游致谢（THIRD PARTY NOTICES）

本文档说明 dsh-QQntFishbowl 与本项目之外的两个上游项目的关系、它们的许可状态，以及二次开发时必须遵守的边界。
本文档**不是法律意见**；涉及商用或再分发前，请自行核对上游许可原文。

- 本文档最后核对时间：2026-12-21（相似度审计已按当日口径复跑）
- 对应 dsh-QQntFishbowl 版本：3.5.43

---

## 1. 结论摘要

1. **就 2026-11-29 的文本相似度审计而言，dsh-QQntFishbowl 未发现大段逐字复制上游代码。** 那次审计用逐文件 shingle（方法见 §3），
   57 个自有 `.js/.mjs/.ps1` 文件与上游 364 个文件比对，最高重合度 4.0%（且出现在一个测试脚手架文件里），
   生产代码全部低于 1%——这一量级属于通用 JS 样板（`import`、`console.log`、`JSON.stringify`）噪声。
   2026-12-13 起，同样的审计随仓库提供脚本（`tools/audit-upstream.mjs`）与逐文件报告（`docs/UPSTREAM-AUDIT.md`），
   当前（2026-12-21）复跑结果为 117 个自有文件 vs 上游 366 个文件，最高 5.2%（测试脚手架）、生产代码最高 2.3%，
   结论不变且任何人可以自证。
2. **dsh-QQntFishbowl 借鉴的是思路、参数与流程**：UI 自动化驱动真实 QQ 客户端、沉睡 → 观望 → 参与的三态模型、
   表情面板同步与发送、轮次索引与摘要、定时任务补跑。这些是**方法**，不是可受版权保护的表达。
3. 因此 dsh-QQntFishbowl 自身代码可以自主选择许可。本项目选择
   **PolyForm Noncommercial License 1.0.0**（源码可见、允许非商业使用，禁止商业使用），
   Required Notice 为 `Copyright 2026 洛炙羽 (GitHub: trigger-one)`（许可由人类作者授予，DeepSeek AI（deepseek-flash）以开发协作贡献者身份署名）。上游两个项目各自的许可
   **只约束它们自己的代码**，不因为「思路相同」而传导到本项目。
   许可全文见 [LICENSE](LICENSE)。
4. **一旦有人把上游代码搬进本仓库**，情况立刻改变：那一部分必须保留其原许可（qq-bridge 的部分是
   **PolyForm Noncommercial 1.0.0**，即禁止商业使用），并且整个再分发包都要满足该许可的条款。见 §4。
   qq-bridge 是 PolyForm Noncommercial；dsh-qq 仓库采用 MIT，但它自述为 qq-bridge 的二次开发——MIT 只约束 h-D-ACE 自己新增的代码，不能据此推断整条血缘都可商用。
   将来若要引入 MIT 代码，
   只能在保留 MIT 声明的独立子目录里放，不要与本体混成一个许可。

---

## 2. 上游项目清单

| 项目 | 作者 | 许可 | 本项目借鉴了什么 |
|---|---|---|---|
| [Derpyu520/qq-bridge](https://github.com/Derpyu520/qq-bridge) | [Derpyu520](https://github.com/Derpyu520) | **PolyForm Noncommercial License 1.0.0**（源码可见、非商业）<br>Required Notice: `Copyright 2026 Derpyu520 and qq-bridge contributors` | 参与模型三态参数（唤醒概率 0.05 / 观望停顿 8 秒 / 轮次窗口 120 秒；静默沉睡阈值现为可配的 `preSleepWaitMs`，默认 3 分钟）、表情包收藏与发送流程、QQ 消息结构解析、定时任务补跑窗口 |
| [h-D-ACE/dsh-qq](https://github.com/h-D-ACE/dsh-qq) | [h-D-ACE](https://github.com/h-D-ACE) | **MIT**（其 LICENSE 版权行为 `Copyright (c) 2026 Derpyu520 and qq-bridge / QSH contributors`；仓库自述为 qq-bridge 的二次开发） | DSH 插件形态（bundle + 设置页 + Host 路由）、QQNT 窗口的 UI Automation 读写路线、长回合工具化发言（必须调工具才算说过话） |

> **许可传导的注意点**：dsh-qq 虽然是 MIT，但它自己就是 qq-bridge 的二次开发，其中**来自 qq-bridge 的部分
> 仍然受 PolyForm Noncommercial 约束**——MIT 只能覆盖 h-D-ACE 自己新增的代码。
> 所以「dsh-qq 是 MIT，所以它的整条血脉都可用于商业」这个推论是错的。

---

## 3. 相似度审计（可复现）

### 3.1 方法

把本仓库所有 `.js / .mjs / .ps1`（排除 `node_modules`、`docs`）与两个上游仓库的同类文件，按 8 个 token 为一组做 shingle 集合，
计算「本项目文件被上游文件包含的比例」（containment）。上游取**固定 commit**（不随仓库更新漂移）：

- `Derpyu520/qq-bridge` @ `12e66d2cdbea1158c085e68c13e80e004989a099`（2026-11-18）
- `h-D-ACE/dsh-qq` @ `170c0274eda51de8b0f7430712bcb047ed5b4cd3`（2026-11-02）

### 3.2 复跑方式

```powershell
node tools/audit-upstream.mjs                 # 下载固定 commit、比对、重写 docs/UPSTREAM-AUDIT.md
node tools/audit-upstream.mjs --offline <dir> # 用本地已解包的上游目录（离线复核）
```

脚本用 Node 自带 `fetch` + `zlib`，不需要安装 git；会打印逐文件最高命中并生成报告。

### 3.3 当前结果（2026-12-19 复跑）

- 本项目文件数：96（其中 shingle 数 > 20 的参与比对）
- 上游文件数：366
- 最高命中：**5.2%**（`tests/persona-name-test.mjs` ↔ `qq-bridge/scripts/test-audit-runtime-boundaries.mjs`）
- 前 20 名全部是 `tests/` 与 `tools/`，重合部分是 `describe/it/assert` 这类通用骨架
- 生产代码最高：**2.0%**（`lib/features.js` ↔ `qq-bridge/scripts/test-preset-local-tools.mjs`）；生产文件没有任何一个达到 3%

### 3.4 历史口径（2026-11-29）

同一口径、当时 57 个自有文件 vs 上游 364 个文件：最高 4.0%（`sender-test.mjs` ↔ `dsh-qq/scripts/test-voice-volume.mjs`），
生产文件最高 `lib/account.js` 0.7%、`lib/util.js` 0.5%——与当前复跑一致，属通用 JS 样板噪声。

结论：**审计没有发现大段逐字复制**。需要说明的是，文本相似度审计**不覆盖**「改写成不同写法但逐行照搬逻辑」的情况；
如果你发现本仓库某段代码确实来自上游，请按 §5 联系维护者，我们会改成独立实现或补上对应许可。

---

## 4. 如果将来要引入上游代码

引入前先确认它来自哪个项目：

**来自 qq-bridge（PolyForm Noncommercial 1.0.0）的代码：**

- 只能用于**非商业目的**；允许修改与再分发，但必须把许可条款随代码一起给到下游；
- 不得用于付费托管、代搭、代运营、并入付费产品等任何商业形态；
- 该许可授予的权利是**非独占**的，且**不允许你再许可**（sublicense）——所以它不能与 MIT 混成一个许可；
- 实操建议：独立放在 `vendor/qq-bridge/` 目录，目录内保留原 `LICENSE` 全文与 Required Notice，
  并在该目录的 `README` 写明「本目录代码来自 qq-bridge，按 PolyForm Noncommercial 1.0.0 使用」。
  许可证全文见 <https://polyformproject.org/licenses/noncommercial/1.0.0>。

**来自 dsh-qq（MIT）的代码：**

- 需要保留其版权行 `Copyright (c) 2026 Derpyu520 and qq-bridge / QSH contributors` 与本许可全文；
- 但**如果这段代码本身源自 qq-bridge**（例如是它从 qq-bridge 搬来的适配层），仍按上一条处理。

**无论来源**：dsh-QQntFishbowl 目前的分发形态是不含任何上游源码的独立实现，这是最省事的状态。
本项目本体按 PolyForm Noncommercial 1.0.0 授权；如果将来引入 MIT 代码（例如 dsh-qq 的自写部分），
把它放在独立子目录并保留 MIT 全文与版权行即可——两条许可可以并存，但**不能合并成一个许可**，
也不能把 PolyForm 的代码再以 MIT 转授。

---

## 5. 署名、更正与联系

上面的致谢不是客套话：三态参与模型的参数、表情面板的同步方式、长回合「必须先调工具才算发言」的约束，
都是照着这两个项目已经踩过的路走的。没有它们，dsh-QQntFishbowl 大概率会绕很多弯路。

如果你是两个上游项目的作者，并且认为本项目的某处表述或实现不妥：

- 想要更强的署名（例如把某段设计标注为此项目原创）——请提 issue，我们会改；
- 认为某段代码属于你的著作权——请指出文件与行号，我们会删除该段或改写为独立实现；
- 认为本项目不应使用你的许可——请说明，我们会在 30 天内移除相关实现。

---

## 6. 与其它第三方的关系（说明边界）

| 组件 | 状态 | 说明 |
|---|---|---|
| SnowLuma / OneBot v11 网关 | **不使用** | 早期版本曾通过 OneBot 网关接入，2.x 起改为直接 UI 自动化驱动本机 QQNT，**不再依赖、不打包、不自动启动任何 SnowLuma 组件**，因此其「源码可见非商业」许可不适用于本项目的任何部分 |
| 腾讯 QQ / QQNT | 只作为被操作的对象 | 不包含、不修改、不分发其任何程序文件；不读其加密数据库；只通过 Windows UI Automation 与窗口消息与其交互 |
| `@deepseek-ai/dsh` 及 `@deepseek-ai/*` | 运行时依赖（MIT） | 本项目是它的插件，不自带其代码；见 <https://github.com/deepseek-ai/deepseek-harness> |
| 收藏表情图源 | 用户本机数据 | 表情原图来自用户自己 QQ 的 `personal_emoji` 目录，不进仓库；本地留存，识别含义时会压缩后发给视觉模型（见 PRIVACY §2） |
