# WP-F 专项报告：统一测试与代码集成

## 1. 环境与候选

- 执行环境：本机 Windows `DESKTOP-FOO62V3`，PowerShell 7.6.4，Node.js（本地 `node -v` 见测试日志；Jest 由候选 `server/node_modules/jest/bin/jest.js` 执行，依赖经隔离 junction 指向已安装 `node_modules`，未改候选 Git 跟踪内容）。
- 候选分支：`local/hse-production-readiness-fix07`；初始基线 `f9ad5a77940aee479c64a8ccf38a1f319bf550ba`；最终 HEAD `ba711fd0df7be366737e9bb7e4109f66c9fc9550`；Tree `1bc31c67b7f0f4fbaac08d5dc00b6cc70f721fc4`；Parent `303d093678f5050c57b8aa302f26f9f037a65560`。
- 未修改 main、PR #7；未推送；未部署生产；所有命令在独立 worktree/独立副本执行。

> 所有测试均为 Mock/单元/静态审计/隔离 PostgreSQL 测试，不等于生产真实环境通过。

## 2. 测试汇总表（命令、环境、退出码、结果）

| # | 测试范围 | 命令/证据 | 环境 | 退出码 | 结果 |
| --- | --- | --- | --- | --- | --- |
| 1 | 首次全量 Jest（修复前，保留失败原始证据） | `cd worktree/server; NODE_ENV=test node node_modules/jest/bin/jest.js --runInBand --no-cache --json --outputFile=...full-jest.json`；`evidence/wp-f/full-jest.run1-failed.log/.json/.exit.txt` | Windows 本机 Mock | 1 | **FAIL（保留）**：159 suites / 2720 tests，2715 passed / 5 failed / 0 pending；4 failed suites |
| 2 | 失败定向复核（修复第一轮） | 4 个失败 suite 定向 Jest；`evidence/wp-f/fixup-targeted-jest.log` | Windows 本机 Mock | 1 | 2 suites passed / 2 failed（剩余 T2 后续硬编码行号、T1 重复字符串替换问题），继续修正 |
| 3 | 失败定向复核（修复第二轮） | T2/T1 定向 Jest；`evidence/wp-f/fixup-targeted2-jest.log` | Windows 本机 Mock | 0 | 2 suites / 51 tests PASS |
| 4 | 最终全量 Jest | 同 #1 命令，输出 `full-jest.run2.json/.log/.exit.txt` | Windows 本机 Mock | **0** | **159 suites / 2720 tests 全部 PASS（0 failed / 0 pending），Time 152.282s** |
| 5 | WP-B 新守卫 + 历史飞书守卫测试 | `evidence/wp-b/wp-b-guard-jest.log` | Windows 本机 Mock | 0 | 2 suites / 5 tests PASS |
| 6 | WP-B Outbox 同步/Worker/事务/微信认证回归 | `evidence/wp-b/wp-b-outbox-jest.log` | Windows 本机 Mock | 0 | 4 suites / 62 tests PASS |
| 7 | WP-B 飞书写路径审计 | `node server/scripts/audit-feishu-write-paths.cjs --root <worktree> --out ...`；`evidence/wp-b/wp-b-feishu-write-audit.json` | 只读静态审计 | 0 | guard=true；default=DISABLED_FAIL_CLOSED_UNLESS_ENV_EXPLICIT_TRUE；unclassified_runtime_count=0；findings=34 |
| 8 | WP-C 小程序/微信/契约 Jest | `evidence/wp-c/wp-c-miniprogram-jest.log` | Windows 本机 Mock | 0 | 5 suites / 71 tests PASS |
| 9 | WP-C 移动端契约审计 | `node server/scripts/audit-miniprogram-mobile-calls.cjs --root <worktree> --out ...`；`evidence/wp-c/wp-c-contract-audit-worktree.json` | 静态契约审计 | 0 | `cutover_ready=true`；v1 路由 35；v1 调用行 56；distinct v1 paths 33；non_v1=0；unmatched=0；parameter_warnings=0；unresolved_business_issues=0 |
| 10 | WP-C TypeScript | `tsc -p tsconfig.json --noEmit`；`evidence/wp-c/wp-c-tsc.log` | Windows 本机 tsc | 2 | 仅 `typings/types/wx/lib.wx.app.d.ts(265,57)` 微信类型库定义错误；业务代码无报错（如实记录，不计全绿） |
| 11 | WP-C TypeScript（库检查跳过） | `tsc -p tsconfig.json --noEmit --skipLibCheck`；`evidence/wp-c/wp-c-tsc-skipLibCheck.log` | Windows 本机 tsc | 0 | 无输出、exit=0（业务代码类型检查通过；不等同完整 tsc 通过） |
| 12 | WP-D PostgreSQL 隔离演练 | `node wp-d-pg-backup-restore-drill-fix07.cjs`；`evidence/wp-d/wp-d-pg-drill.log`、`evidence/wp-d/pg/wp-d-pg-backup-restore-migration-drill.json` | 隔离 PostgreSQL 17.10，127.0.0.1:5433，仅 `test_fix07_*` | 0 | 备份/恢复 matched=true；迁移 010 ok；正常回滚 ok；篡改后回滚被拒 ok |
| 13 | WP-D Docker 静态检查 | `docker-static-check-fix07.ps1`；`evidence/wp-d/docker-static-check.json/.log` | Windows 静态检查（无 Docker） | 0 | 全部静态断言 True，`hasDockerEngine=False`；真实 Docker 运行 EXTERNAL_BLOCKED |
| 14 | WP-E 对账脚本离线自检 | `node wp-e-reconcile-fix07.cjs --fixture wp-e-synthetic-fixture.json --out ...`；`evidence/wp-e/wp-e-reconcile-self-test.log/.json` | 离线合成夹具（非生产） | 0 | 检出 anomaly_count=8；非生产对账结果 |
| 15 | WP-A bundle 校验与独立 clone 验证 | `git bundle verify`、`git clone --bare`、`git clone`、`git checkout ba711fd0...`；`evidence/wp-a/*` | 本地受控 Git | 0 | bundle okay/complete history；verify-clone HEAD/Tree/Parent 匹配、status 空、tracked_files=9037 |

## 3. 首次全量 Jest 失败原因与修复（原始证据保留）

首次运行（`full-jest.run1-failed.*`）失败 4 suites / 5 tests：

1. `server/__tests__/r04-t2-permission-matrix-contract.unit.test.js`：T2-6 硬编码 `grid-mobile-cloudflare/worker/index.js` 的 hazardGate/注释/整改人过滤行号；因新守卫在 Worker 顶部新增 1 行 import 及 fetch 区块新增 6 行，旧硬编码行号整体偏移。
2. `server/__tests__/r04-t1-legacy-v1-matrix-contract.unit.test.js`：`legacyEvidence` 中 16 条 Worker 挂载路由行号因 fetch 区块新增守卫偏移 6 行，契约断言证据行不再含路径字面量。
3. `server/__tests__/wps-reverse-write-hard-ban.unit.test.js`：T3 SQL 零漂移核对 `scannedJsFiles` 期望 1090，实际 1091（新增 `legacy-write-guard.js` 被审计扫描，测试文件本身按规则排除）。
4. `server/__tests__/r04-t3-schema-compat-audit.unit.test.js`：committed `server/db/audit/t3-schema-compat-audit.json` 的 `scannedJsFiles=1090` 与实时生成 1091 不一致；CLI stdout 精确输出同样差 1。

处理原则：不删除任何失败测试、不降低门禁，只按实际代码变更同步真实审计快照与行号证据：

- 提交 `ba711fd0df7be366737e9bb7e4109f66c9fc9550`：更新 T3 committed JSON `scannedJsFiles 1090→1091`（用 `node server/scripts/audit-t3-schema-compat.cjs --out db/audit/t3-schema-compat-audit.json` 重新生成）；更新 `legacyToV1MigrationMatrix.json` 中 16 条 Worker 证据行号（+6，保持原 CRLF 与字段格式，仅改行号数字）；更新 T2 硬编码行号证据（+1 并更新注释引用）；未修改任何业务规则。
- 保留证据：`full-jest.run1-failed.log/.json/.exit.txt`、`fixup-targeted-jest.log`、`fixup-targeted2-jest.log`、`fixup-commit.log`。
- 最终重跑全量 Jest（#4）全绿；随后工作区 `docs/.../fix09-unit-evidence.json` 的时间戳型测试副作用已 `git checkout -- docs` 还原，最终 `git status --porcelain` 为空。

## 4. 不重复已通过测试与覆盖说明

- FIX05/FIX06 已通过的历史全量测试本轮不重复逐项说明，仅在最终集成后统一执行一次全量 Jest 验证新代码+快照。
- 新代码覆盖：WP-B 新守卫单测（5 写函数默认拒、11 旧写路由 410、只读白名单、显式开关）；Outbox/Worker/事务/微信认证既有专项回归 62 tests；WP-C 小程序/微信认证/绑定/契约 71 tests；移动端契约静态审计；隔离 PG 备份恢复演练；对账合成自检；Docker 静态检查；bundle 独立 clone 检出。

## 5. 干净检出验证

- 主要 worktree：`F:\hse-production-readiness-fix07\worktrees\integration`，`git status --porcelain` 为空；HEAD `ba711fd0...`。
- 独立 clone 验证：从受控 bare 仓库 clone → `verify-clone` 检出 `ba711fd0...`，结果文件 `evidence/wp-a/wp-a-independent-clone-result.txt`：tree/parent 匹配、status 空、tracked_files=9037。
- 未跟踪的 `server/node_modules` junction 仅用于本地测试，位于 `.gitignore` 范围，不进入提交、bundle 或交付证据包。

## 6. 结论

- 代码集成与统一测试：**PASS（执行方自检；Mock/静态/隔离 PG 口径）**。
- 首次失败原始日志/JSON 已保留，最终全量 Jest 159 suites / 2720 tests PASS；TypeScript 完整命令 1 处 wx 类型库定义错误如实保留并注明 `--skipLibCheck` exit=0。
- 真实飞书/COS/微信/Docker/生产 PG 未通过，继续为 **EXTERNAL_BLOCKED**；生产状态保持 **NOT_READY**。

