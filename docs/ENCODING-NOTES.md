# 文本输入的编码边界（为什么「・」会变成「?」）

> 记录 2025-12-14 的一次修复尝试与回退。结论：**现行方案（GBK 字节输入，无法编码的字符变为 `?`）保持不变**，该次尝试停在 3.5.10。

## 现象

QQ 聊天窗口里发送：

```
早上好呀～Ciallo (∠・ω< )⌒☆
```

实际收到：

```
早上好呀～Ciallo (∠?ω< )⌒☆
```

`・`（U+30FB，片假名中点）变成了半角问号。

## 根因

驱动（`resources/qqnt-driver.ps1`）把文本按 **CP936(GBK) 字节**编码，然后每个字节发一条 `WM_CHAR`。QQ 的输入框（Chromium 里的 `qq-msg-editor`）按系统 ANSI 代码页（936）解释这些字节。

- 能无损编码进 GBK 的字符：正常；
- GBK 里没有的字符（`・`、emoji 等）：编码阶段就被替换成 `?`，输入框里本来就是 `?`，与 QQ 渲染无关；
- `qq_say`、定时任务、自检共用同一条发送路径，所以三处表现一致。

## 尝试过、以及为什么没用

| 尝试 | 结果 | 为什么不可用 |
|---|---|---|
| 换编码（UTF-8 / Big5 / Shift-JIS 字节） | ❌ 乱码 | 接收端固定按 936 解释单字节，换编码只换出乱码，不能扩大字符集 |
| `WM_CHAR` 直接发 UTF-16 码元 | ❌ 实测 `A・B` → `A?B`，emoji 代理对 → `A=?B` | QQ 的输入模型会把码元再按 ANSI 转换，等于没绕开 |
| UIA `ValuePattern.SetValue` | ❌ 不可用 | 输入框只暴露 `TextPattern` / `ScrollItemPattern`，没有 Value 模式 |
| 剪贴板粘贴（`Set-Clipboard` + `WM_PASTE`） | ✅ 能用 | 占用用户剪贴板，违反“不影响用户正常操作” |
| `SendInput` + `KEYEVENTF_UNICODE` | ✅ 能用 | 必须把 QQ 窗口提到前台，同样违反核心约束 |
| IME 注入（`WM_IME_COMPOSITION` + `ImmSetCompositionStringW`） | ⏳ 未验证 | 理论上后台可行，但实现与验证成本高，Chromium 可能忽略合成消息；本次不采用 |
| 换协议驱动（NapCat / LLOneBot） | ⏳ 未采用 | 可彻底解决，但与“不是协议库、只驱动本机 QQNT”的定位冲突，还要额外服务与登录/风控处理 |

## 现行方案（3.5.10）

1. 文本按 GBK 字节逐个 `WM_CHAR`（快路径，后台、不碰剪贴板、不抢前台）；
2. GBK 编不出来的字符由编码器代换成 `?`，代码里没有额外的近似字符映射；`?` 照常写入 QQ 输入框；
3. 不启用剪贴板、`SendInput`、前台切换或 IME 注入。

这是 Windows/QQ 输入框限制下的权衡：牺牲少数符号的精确字形，换取“绝不影响用户正常操作”。

## 相关位置

- 驱动：`resources/qqnt-driver.ps1` 文件头注释（WM_CHAR 必须喂 GBK 字节）；
- 发送：`lib/qqnt.js` 的 `sendText()`；
- 文档：`docs/DETAIL.md` §「发送文本按 GBK 字节逐个 WM_CHAR」。
