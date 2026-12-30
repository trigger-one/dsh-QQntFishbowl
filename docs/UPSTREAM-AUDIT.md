# 上游相似度审计报告

> 本文件由 `node tools/audit-upstream.mjs` 生成，可独立复跑。

- 生成时间：2026-12-21T13:49:32.284Z
- 自有文件：117 个（.js/.mjs/.ps1，不含 docs）
- 上游文件：366 个
  - qq-bridge：Derpyu520/qq-bridge @ `12e66d2cdbea1158c085e68c13e80e004989a099`（2026-11-18）
  - dsh-qq：h-D-ACE/dsh-qq @ `170c0274eda51de8b0f7430712bcb047ed5b4cd3`（2026-11-02）
- 方法：8 token shingle，「被某上游文件包含的比例」，≥20 shingle 的文件参与比对

## 结果

| 自有文件 | 最高命中 | 命中的上游文件 |
|---|---:|---|
| tests/persona-name-test.mjs | 5.2% | qq-bridge/scripts/test-audit-runtime-boundaries.mjs |
| tests/prompt-rules-test.mjs | 4.9% | dsh-qq/scripts/admin-totp-setup.mjs |
| tests/sender-test.mjs | 4.4% | qq-bridge/scripts/test-audit-runtime-boundaries.mjs |
| tests/default-config-reset-test.mjs | 4.0% | qq-bridge/scripts/test-media-search.mjs |
| tests/settings-audit-test.mjs | 3.9% | dsh-qq/scripts/admin-totp-setup.mjs |
| tools/run-tests.mjs | 3.8% | dsh-qq/scripts/admin-totp-setup.mjs |
| tests/reply-args-test.mjs | 3.7% | qq-bridge/scripts/test-audit-protocol-helpers.mjs |
| tests/memory-switch-test.mjs | 3.7% | qq-bridge/scripts/test-voice.mjs |
| tests/desc-carry-test.mjs | 3.5% | qq-bridge/scripts/test-dsh-session-retire.mjs |
| tests/settings-linkage-test.mjs | 3.4% | qq-bridge/scripts/test-media-search.mjs |
| tests/session-orphans-test.mjs | 3.4% | qq-bridge/scripts/test-voice.mjs |
| tests/features-test.mjs | 3.3% | qq-bridge/scripts/test-tool-restrict-guard.mjs |
| tests/history-test.mjs | 3.1% | qq-bridge/scripts/test-media-normalize.mjs |
| tests/store-migration-test.mjs | 3.1% | qq-bridge/scripts/test-media-search.mjs |
| tools/probes/test-shot.mjs | 2.9% | dsh-qq/scripts/build-linux-service.mjs |
| tests/image-locate-test.mjs | 2.9% | qq-bridge/scripts/test-audit-runtime-boundaries.mjs |
| tests/continuity-test.mjs | 2.8% | qq-bridge/scripts/test-audit-runtime-boundaries.mjs |
| tests/image-inbox-test.mjs | 2.6% | qq-bridge/scripts/test-dsh-session-retire.mjs |
| tests/session-purge-safety-test.mjs | 2.4% | qq-bridge/scripts/test-voice.mjs |
| tools/audit-upstream.mjs | 2.4% | qq-bridge/scripts/patch-snowluma-sdk.mjs |

- 最高命中：**5.2%**（tests/persona-name-test.mjs ↔ qq-bridge/scripts/test-audit-runtime-boundaries.mjs）
- 生产代码最高命中（不含 tests/、tools/）：**2.3%**（lib/image-path.js ↔ qq-bridge/plugins/qq-mode-console/lib/index.js）
- 命中 ≥ 3% 的自有文件：14 个

## 说明

文本相似度审计只能发现「逐字/近似逐字复制」，**不覆盖**改写后逐行照搬逻辑的情况。
若发现某段代码确实来自上游，请按 THIRD_PARTY_NOTICES.md §5 联系维护者，我们会删除或改写为独立实现。
