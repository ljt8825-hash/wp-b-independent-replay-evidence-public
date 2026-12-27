# WP-E：Jest 历史失败同环境基线对照

- 状态：`PASS`
- 基线提交：`58a8aed087236fc92229b7de63a34e8a17a14cd9`（Sprint-04 干净检出：`D:\hse-temp-cache\wave2-closure-sprint-04\clean-checkout`）
- 最终候选：`3ba17632539205bb09517b0c79554f28a8521f77`（Sprint-05 干净检出：`D:\hse-temp-cache\wave2-closure-sprint-05\clean-checkout`）
- 环境：Windows 本机同一 Node 运行时 `v22.23.2`；同一依赖 junction（Node 模块解析一致）；`NODE_ENV=test`、`FEISHU_SYNC_ENABLED=false`、`ATTACHMENT_STORAGE_DRIVER=mock`、未设置 `DB_NAME/R03_TEST_PG_DBNAME/ALLOW_INTEGRATION_TESTS`；命令均为 `jest.js --runInBand --ci --no-cache --json --config jest.config.js`。

## 汇总对比

| 指标 | Sprint-04 基线 | Sprint-05 最终候选 |
|---|---|---|
| exitCode | 1 | 1 |
| suites 总数/通过/失败 | 153 / 150 / 3 | 153 / 150 / 3 |
| tests 总数/通过/失败 | 2653 / 2649 / 4 | 2653 / 2649 / 4 |
| 失败测试名称集合 | 4 项 | 完全相同 4 项 |
| 新增失败 | — | 0 |

> 过程说明：首次中间提交全量 Jest 曾出现 3 个额外失败，均为新增测试文件/改动行号导致 committed SQL 审计快照过期（`wps-reverse-write-hard-ban`、`r04-t3-schema-compat-audit` 两项），已用仓库自带生成器重新生成 `server/db/audit/t3-schema-compat-audit.json` 后纳入最终候选；最终干净检出复跑已归零，未修改任何测试断言或跳过测试。

## 四项失败逐项对照（失败原因而不仅是名称）

| # | 测试 | 基线失败原因 | 最终候选失败原因 | 结论 |
|---|---|---|---|---|
| 1 | `aiCapabilityLayer.unit.test.js :: Prompt Registry（aiPromptRegistry） aiService 9 个模板引用应已注册` | `expect(...).toBe(10)` 实收 `18`（第 319 行） | 相同断言、相同 10 vs 18 | 既有失败 |
| 2 | `aiCapabilityLayer.unit.test.js :: Provider 注册表（aiProviderRegistry） GrokProvider 统一接口契约...` | `toHaveBeenCalledWith("hi", undefined)` 实收 `("hi", {"provider":"grok"})`（第 531 行） | 相同断言、相同实收参数 | 既有失败 |
| 3 | `violationAdapter.unit.test.js :: scan 计分口径 公司查处 5 分 / 乡镇查处 1 分...` | `toBe(5)` 实收 `1`（第 143 行） | 相同断言、相同 5 vs 1 | 既有失败 |
| 4 | `hazard-edit-delete-boundary.unit.test.js :: WP-04 状态流转与删除边界 9. review / close 仍为 fail-closed（零写入）` | `TypeError: Cannot read properties of undefined (reading 'release')` at `hazardService.js:1431`（测试第 202 行） | 相同 TypeError、相同 `pool.release` 未定义位置（`hazardService.js:1431`、测试第 202 行） | 既有失败 |

## Git 状态与清理

- 运行前：`git status --short` 为空（clean）。
- 运行后：仅 `docs/AI智能分析/HSE-LEGACY-HAZARD-SAFE-CLOSURE-FIX-09/evidence/fix09-unit-evidence.json` 被测试改写（见 `evidence/wp-e/git-after-jest-final.txt`）；属于测试生成回写，不是候选代码改动。
- 清理：在干净检出执行 `git checkout -- .` 恢复；最终 `git status --short` 为空，clean。
- 未通过跳过测试、屏蔽断言、降低覆盖率或修改测试预期制造通过。

## 其他复核

- Sprint-04 小程序 v1 PG 集成 13/13 通过（最终候选干净检出，`test_sprint04_mobile_01`）。
- Sprint-05 Outbox 链路 3/3 通过（`test_sprint05_outbox_01`）。
- Outbox runtime 13/13 通过（`test_hse_t0b_pkg2_01`）。
- 审计快照修复专测 2 suites / 67 tests 通过。

## 证据

- 基线：`evidence/wp-e/sprint04-full-clean.summary.json`、`sprint04-full-clean.stderr.log`
- 最终：`evidence/wp-e/s05full.summary.json`、`s05full.stdout.log`、`s05full.stderr.log`
- Git 前后：`evidence/wp-e/git-before-jest-final.txt`、`git-after-jest-final.txt`
- 审计专测：`evidence/wp-e/audit.summary.json` 及原始日志