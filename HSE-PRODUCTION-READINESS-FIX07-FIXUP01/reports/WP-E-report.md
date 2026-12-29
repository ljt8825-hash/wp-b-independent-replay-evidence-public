# WP-E 专项报告：测试与交付核验（FIXUP01）

## 1. 测试环境与口径

- 环境：Windows 11 本机 `DESKTOP-FOO62V3`，Node v22.23.2，Jest（候选 worktree `server/node_modules` 关联 FIX07 已安装依赖），无网络请求、无真实生产资源。
- 口径：单测/契约审计为 **Mock/静态测试**；PostgreSQL 演练为 **本机隔离真实运行**；真实微信/飞书/COS/Docker/生产均未执行（EXTERNAL_BLOCKED）。
- 遵守“不重复 FIX07 全量 159 suites / 2720 tests”：本轮只运行新增/受影响测试、静态审计与相关回归，共 3 个独立 Jest 批次。

## 2. 测试命令与结果

| 批次 | 命令（在候选 worktree 的 `server` 目录执行） | 结果 | 证据 |
| --- | --- | --- | --- |
| 新增 WP-A/B 专项 run1 | `node node_modules/jest/bin/jest.js --runInBand --json --outputFile=... __tests__/fixup01-miniprogram-env-isolation.unit.test.js __tests__/fixup01-activity-void-route.unit.test.js __tests__/fixup01-activity-void-audit.unit.test.js` | **FAIL**（1 测试断言顺序问题，见下）；日志保留 | `evidence/fixup01-wpab-unit-run1.log/.json` |
| 新增 WP-A/B 专项 run2 | 同上 | **PASS**：3 suites / 16 tests，exit=0 | `evidence/fixup01-wpab-unit-run2.log/.json` |
| 相关契约/回归批次 1 run1 | jest `r04-t1-legacy-v1-matrix-contract`、`r04-t4-miniprogram-mock-wx`、`sprint07-fix04-miniprogram-contract-audit`、`sprint07-fix05-miniprogram-contract-audit`、`sprint07-integration-mobile-call-audit`、3 个 fixup01 新测试 | **FAIL**（2 项：审计器未解包 `buildApiUrl` 导致 v1 调用计数 54<56；新 void 路由未被识别为业务 handler）；日志保留 | `evidence/fixup01-related-suite-run1.log/.json` |
| 相关契约/回归批次 1 run2 | 同上 8 suites | **PASS**：8 suites / 73 tests，exit=0 | `evidence/fixup01-related-suite-run2.log/.json` |
| 相关路由/静态回归批次 2 run1 | jest `wps-reverse-write-hard-ban`、`r04-t0a-auth-contract`、`fix01-employee-status`、`fix01-idempotency-fingerprint`、`r03-closure-activity` | **FAIL**（1 项：新增 3 个 JS 单测文件使 `scannedJsFiles` 1091→1094，T3 快照未同步）；日志保留 | `evidence/fixup01-related-suite2-run1.log/.json` |
| 相关路由/静态回归批次 2 run2 | 同上 5 suites（先重新生成 `t3-schema-compat-audit.json`） | **PASS**：5 suites / 97 tests，exit=0 | `evidence/fixup01-related-suite2-run2.log/.json` |
| 小程序/微信回归 | jest `r04-t4-miniprogram-mock-wx`、`sprint07-fix05/fix04-miniprogram-contract-audit`、`r03-closure-wechat-auth`、`r03-wechat-binding` | **PASS**：5 suites / 71 tests，exit=0 | `evidence/wp-c/fixup01-miniprogram-wechat-jest.log/.json` |
| 小程序契约审计 CLI | `node server/scripts/audit-miniprogram-mobile-calls.cjs`（在候选 worktree 根执行） | **PASS**：exit=0，schema v4，Express v1 路由 36，v1 调用行 56，distinct paths 33，non_v1=0，unmatched=0，parameter_warnings=0，migration_matrix 24/24，gaps=0，`migration_matrix_ok=true`，`cutover_ready=true` | `evidence/wp-b/wp-b-contract-audit-worktree.json` |
| 小程序 TypeScript | `tsc -p tsconfig.json --noEmit --skipLibCheck`；完整 `tsc -p tsconfig.json --noEmit` | skipLibCheck exit=0；完整 exit=2，仅 wx 类型库 `typings/types/wx/lib.wx.app.d.ts(265,57)` 错误（非业务代码，沿用 FIX07 记录） | `evidence/wp-c/fixup01-tsc.log`、`fixup01-tsc-skipLibCheck.log` |
| FIX08 环境守卫自测 | `wp-d-fix08-env-guard.cjs`：safe env vs bad env | **PASS**：safe `ok=true` 0 违规；bad `ok=false` 12 条违规全部识别，exit=0 | `evidence/wp-d/wp-d-env-guard-test.log` |
| 隔离 PG 演练 | `node ...wp-d-pg-backup-restore-drill-fixup01.cjs`（127.0.0.1:5433，仅 `test_fixup01_*`） | **PASS**：exit=0；BACKUP 74,234 bytes；RESTORE matched=true；MIGRATE 010 ok ledger=43 idx=11；ROLLBACK normal ok；篡改回滚拒绝 | `evidence/wp-d/wp-d-pg-drill.log`、`evidence/wp-d/pg/backup-restore-migration-drill.json` |
| 候选代码独立复现自检 | `git bundle verify`、bare clone、独立 clone、checkout 指定 SHA | **PASS**：全部 exit=0；HEAD/Tree/Parent 与候选一致；FIX07 原分支仍为 `ba711fd0...` | `evidence/wp-c/wp-c-bundle-verify.json` 及日志 |
| D 盘原始小程序 | 生成当前 157 文件 SHA256 与 FIX07 基线比较 | **PASS**：diff_count=0，157 files / 1,329,792 bytes 未修改 | `evidence/wp-c/D-original-sha256.txt` |

## 3. 首次失败日志说明（未隐藏、未伪造）

1. `fixup01-wpab-unit-run1`：测试用 baseCfg env=local 测 `testApiBase` 缺失时先触发运行时版本不匹配，属于测试用例构造错误；改为 `env:'test'` 后通过，环境解析实现未放宽。
2. `fixup01-related-suite-run1`：审计器原逻辑未识别 `buildApiUrl()` 包装导致两个真实上传/下载调用未被计数（56→54），且未识别 `voidActivityWithOutbox` 为业务处理；已扩展审计器解包与业务函数白名单，未删除/跳过断言。
3. `fixup01-related-suite2-run1`：新增 3 个单测文件导致 T3 审计 `scannedJsFiles` 1091→1094；已用审计脚本重生成 committed 快照，未手工改数字。

## 4. 交付核验与公开证据上传

- 交付目录：`F:\hse-production-readiness-fix07-fixup01\delivery\HSE-PRODUCTION-READINESS-FIX07-FIXUP01\`
- 原始 ZIP、`SHA256SUMS.txt`、`FILE_SIZES.txt`、逐文件清单与远端 commit/tree/parent 校验结果见 `04-公开证据上传与远端核验.md`（上传完成后生成）及 `remote-upload-manifest.json`、`remote-verification/remote-verify.json`。
- 明确区分：本报告所有 PASS 均为**执行方自检**；ChatGPT 独立验收尚未进行；最终状态 `COMPLETED — WAITING FOR CHATGPT INDEPENDENT ACCEPTANCE`。