# 05 · WP-E Jest 历史失败清理和最终回归

**最终状态：`PASS`**（四项历史失败全部在最终候选修复；全量 Jest 153/153 suites、2654/2654 tests 通过，无跳过、无删除测试、无隐藏错误）

**分支**：`sprint06/wp-e`，HEAD `dbb91c4c40455b3201c44773ba5b383b4a31ec75`（Tree `d832c38a23f20c2c3b24cfa0824f107decf98612`，Parent `3ba1763…`），已合入最终候选 `f3582167`。

## 1. 基线复现（Sprint-05 候选 `3ba1763`）

- 定向复现（`evidence/wp-e/baseline/baseline-targeted.json`）：3 suites / 79 tests，**75 通过 / 4 失败**：
  1. `aiCapabilityLayer.unit.test.js` › Prompt Registry：`aiService 9 个模板引用应已注册`（期望 10，实际 18）
  2. `aiCapabilityLayer.unit.test.js` › Provider 注册表 › GrokProvider 统一接口契约（断言 `chat` 委托调用参数期望不一致）
  3. `violationAdapter.unit.test.js` › scan 计分口径 › 公司查处 5 分 / 乡镇查处 1 分 / 未标注 1 分
  4. `hazard-edit-delete-boundary.unit.test.js` › 9. review / close 仍为 fail-closed（`hazardService.js:1431` 读取未定义对象 `release` 属性）
- 基线全量 Jest（干净检出基线上，`evidence/wp-e/baseline/baseline-full.json`）：**153 suites（150 通过 / 3 失败），2653 tests（2649 通过 / 4 失败）**。与 Sprint-05 报告一致。

## 2. 根因分析（均属"测试契约陈旧、产品代码为已文档化变更"，非产品缺陷）

| # | 失败项 | 根因 | 证据依据 |
|---|---|---|---|
| 1 | Prompt Registry 10 vs 18 | `aiPromptRegistry` 已扩展为 **18 个唯一 key**（9 个独立注册 prompt + 9 个 template refs，各 1 版本）；原测试断言"恰好 10 个"过时 | `server/services/ai/aiPromptRegistry.js` 注释列出 9 个独立注册 prompt 名（`hse.general.analysis`、`hse.rag.answer`、`hse.data.analysis`、`hse.management.suggestion`、`company.knowledge.answer`、`company.excel.analysis`、`company.document.parse`、`company.inspection.analysis`、`company.report.generate`） |
| 2 | GrokProvider 契约参数 | AI-09 起 Provider 路由要求 `chat` 委托传 `{ provider: this.name }`；原断言未包含 provider 字段/未校验 options 透传 | `server/services/aiService.js` Provider 路由注释 + GrokProvider 实现 |
| 3 | violationAdapter 计分口径 | P2-B1-E-08-08 / E-08-11 起：`company` 普通三违 = **1 分**（`scopeConfig.company_score` 为权威），头盔等特殊项 = 5 分；原"公司查处 5 分"口径已作废 | `docs/AI智能分析/E-08-11-公司检查三违责任扣分分层规则修正报告.md`、`scopeConfig` 配置 |
| 4 | hazard-edit-delete-boundary #9 | 该用例写于 `4bdb532` 的"review/close 永久禁用桩"时代；FIX-09（commit `9330308`，2026-11-30）已恢复受控事务入口（并新增 `fix09-hazard-safe-closure.unit.test.js`）。此外 `hazardService.js` review/close 的 `finally` 在 `client` 未赋值（例如 `createClient` 抛错）时会二次抛 `TypeError` 掩盖原始异常 | `hazardService.js` 实现、FIX-09 提交 `9330308`、`server/__tests__/fix09-hazard-safe-closure.unit.test.js` |

均**不属于未确认业务规则**（均有既有文档/提交/测试作为权威依据），故不标 `EXTERNAL_APPROVAL_REQUIRED`；也未修改任何业务规则实现。

## 3. 修复内容（提交 `dbb91c4`，4 文件 +128/-16）

1. `server/__tests__/hazard-edit-delete-boundary.unit.test.js`（#9 按 FIX-09 契约重写并**加严**）：
   - 非法 `reviewResult` → 返回 -3（零连接）；
   - 冒用非审核人 `reviewerId`（借用他人姓名）→ 返回 -3，零连接；
   - `discovered` 状态下 `close`/`review` 被拒绝且 **无 UPDATE / 无 COMMIT**（证明不是"永久禁用桩"也仍 fail-closed）。
2. `server/services/ai/aiCapabilityLayer.unit.test.js`（Prompt Registry + GrokProvider）：
   - 断言 18 个唯一 key、无重复注册、9 个 template refs 各 1 版本、9 个注册 key 与 aiService 引用集合一致；
   - GrokProvider 断言 `chat` 委托时 `provider: 'grok'` 且 `options` 透传。
3. `server/services/ruleEngine/__tests__/violationAdapter.unit.test.js`：
   - `company` 普通三违按 `scopeConfig.company_score` = 1 分；新增 `scope_config` 驱动 5 分用例、头盔特殊项 5 分、普通项 1 分用例（覆盖更严格，非降低断言）。
4. `server/services/hazardService.js`（**代码加固**，不改业务规则）：review/close 的 `catch`/`finally` 增加 `if (client)` 与 `typeof client.release === 'function'` 守卫，避免 `client` 未建立时 `finally` 抛二次 `TypeError` 掩盖原始异常；异常仍按原契约向上/返回 -1。

## 4. 修复后验证（均在最终候选 `f3582167` 或其直系父 `48c0efd` 上）

| 验证 | 结果 | 证据 |
|---|---|---|
| 四项专项（3 suites） | **3 suites / 80 tests 全部通过**（较基线 79 用例新增 1 个更严格断言用例） | `evidence/wp-e/targeted-after-fix.json` |
| 隐患相关回归（8 suites） | **8 suites / 108 tests 全部通过** | `evidence/wp-e/hazard-related-after-fix.json` |
| 最终候选全量 Jest（干净检出，第 1 轮 `48c0efd`） | 153 suites；151 通过 / 2 失败；2654 tests 2651 通过 / 3 失败（**3 个新失败来自 WP-A 新增回滚 SQL 使 T3 审计快照计数 159→160 漂移，非 WP-E 引入**） | `evidence/final/full-jest-run1-48c0efd.json` |
| 修复 T3 快照（`0355cb8`）后两套件定向 | 2 suites / 67 tests 通过 | 见 `00-总执行报告.md` §三 |
| 最终候选（`f3582167`）全量 Jest（干净检出） | **153/153 suites 通过；2654/2654 tests 通过；0 失败/0 跳过；122.9s** | `evidence/final/full-jest.json`、`full-jest.stderr.log` |
| 测试运行前后 Git 状态 | 运行前干净；运行后仅 `docs/AI智能分析/HSE-LEGACY-HAZARD-SAFE-CLOSURE-FIX-09/evidence/fix09-unit-evidence.json` 被测试回写（M，+51/-48 行，属于该测试固有行为）；已 `git checkout -- .` 恢复，最终 `git status` 干净 | `evidence/final/git-before-full.txt`、`git-after-full.txt`、`git-after-restore.txt`、`evidence/wp-e/baseline/git-before-full.txt`、`git-after-full.txt` |

## 5. 合规性说明

- 未删除任何失败测试；未 `skip`/`todo` 任何用例（全量结果 `numPendingTests=0`）；未仅改期望值了事——3 个测试文件均补入更严格的新断言/新用例；
- 未以测试通过为由更改业务规则；`violationAdapter` 等业务实现零改动；`hazardService.js` 仅异常释放防护；
- 全量 Jest 是隔离测试环境基线（`NODE_ENV=test`、`ATTACHMENT_STORAGE_DRIVER=mock`、`FEISHU_SYNC_ENABLED=false`、无 DB 连接），不等同于生产验证。

## 6. 剩余缺口

- 无代码/测试缺口。若后续 WP-A 再新增 SQL 文件，需要同步重生成 `server/db/audit/t3-schema-compat-audit.json`（既有 T3 用例按设计强制零漂移）。

## 7. 证据

`evidence/wp-e/`（基线定向/全量、修复后定向、隐患回归、git 状态）、`evidence/final/full-jest*.json/.stderr.log`、`evidence/final/full-jest-run1-48c0efd.*`、`git/candidate.diff`。