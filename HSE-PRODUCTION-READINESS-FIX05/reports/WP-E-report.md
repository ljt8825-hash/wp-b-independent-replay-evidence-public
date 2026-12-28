# WP-E 报告：统一集成、分层测试、干净检出、T3 扫描与证据交付（FIX05）

## 1. Git 基线与最终候选坐标
- 基线（FIX04）：分支 `local/hse-production-readiness-fix04`，HEAD `8a0eb4d9b5c658284887e6963a211b64e4b73c54`，Tree `ee067398810f26bad60ab3ad2b2e5baedce3f50d`，Parent `ad9b47359b5e6e0b5ab822c53262429d4e5d92eb`（实查无漂移）。
- 工作线提交：
  - `fix05/wp-a` @ `f5c3250848b45f3ab263a242448f13b81bec436e`（Tree `162af86db2d93f7a380b62f34765471de051638b`）
  - `fix05/wp-b` @ `f2efa32b98d8222b22f3603d9f9a81a358501fdd`（Tree `43abd57b3b4207260c0da9849f2c6b1d794a5061`）
- 统一集成（`--no-ff` 保留独立提交）：合并提交 `68e253b`（WP-A）、`ec86abc`（WP-B）；T3 快照刷新提交 `f9ad5a7`。
- **最终候选**：分支 `local/hse-production-readiness-fix05`，HEAD `f9ad5a77940aee479c64a8ccf38a1f319bf550ba`，Tree `1bc707251a8a95b49b9a228a9dd7adb31dcac79f`，Parent `ec86abc300c0f6fdb3516081eba0485a570bb6f5`。
- 未修改 main、未修改/合并 PR #7、未推送 HSE 业务代码；未新增依赖、未做无关重构、未改登录/JWT 核心架构。
- 完整 diff：`code/fix05.patch`（基线..最终候选，7 文件 +1493/-158）；提交关系 `git/commit-list.txt`、`git/git-coordinates.json`。

## 2. 分层测试（原始命令/日志/退出码/环境）
测试环境：Windows 本地；Node v22.23.2；Jest 从候选 worktree `server/node_modules`（junction→`F:\hse-sprint06\nm\node_modules`）；隔离 PostgreSQL 17.10 @ `127.0.0.1:5433`。

| 层 | 范围 | 命令（摘要） | 结果 | 证据 |
| --- | --- | --- | --- | --- |
| 1 | WP-A 隔离 PG17 专项 | `node wp-a-opclass-index-tests.cjs`（wp-a worktree） | **63/63 PASS，exit=0** | `evidence/wp-a/index-definition-tests.{log,json,exit.txt}`；第1次失败62/63见 `*.run1-failed.*` |
| 2 | WP-B 契约专项 | Jest 3 套件（fix05/fix04/集成 mobile-call-audit）`--runInBand --no-cache` | **3 suites / 27 tests PASS，exit=0** | `evidence/wp-e/layer1-2-contract-jest.log` |
| 2b | 真实仓库契约审计 CLI | `node server/scripts/audit-miniprogram-mobile-calls.cjs --json` | **exit=0；35 路由/56 调用；0 violations/0 warnings/0 unresolved；cutover_ready=true** | `evidence/wp-e/audit-integration-final.json`、`reference/Miniprogram-Express-Interface-Mapping.md` |
| 3–4 | WP-A+WP-B 集成 + 受影响历史测试 | 合并后全量 Jest 已覆盖（含 inspectionHazardClosure、outbox、r03 等） | 见第 5 层（全量全通过） | `evidence/wp-e/full-jest.log` |
| 5 | 全量 Jest（集成候选工作区） | `node node_modules/jest/bin/jest.js --runInBand --no-cache` | **158/158 suites，2717/2717 tests PASS，exit=0** | `evidence/wp-e/full-jest.log`、`full-jest.exit.txt`；第1次失败：`full-jest.run1-failed.log`（2 suites/3 tests 失败，均 T3 快照未刷新；刷新后重跑全通过） |
| 5b | T3 快照刷新后复测 | 仅两失败套件（`r04-t3-schema-compat-audit.unit.test.js`、`wps-reverse-write-hard-ban.unit.test.js`） | **2 suites / 67 tests PASS，exit=0** | `evidence/wp-e/retest-t3-suites.log` |
| 7 | T3 扫描重跑 | `node server/scripts/audit-t3-schema-compat.cjs` (+ `--out` 刷新快照) | exit=0；`scannedJsFiles=1090`（FIX04 1089，+1 新增 JS 测试文件）；`scannedSqlSourceFiles=189` | `evidence/wp-e/t3-scan.log`、`t3-snapshot-refresh.log`、快照 `server/db/audit/t3-schema-compat-audit.json`（已提交 `f9ad5a7`） |
| 6 | 干净检出复验 | 全新 clone `local/hse-production-readiness-fix05` @ `f9ad5a7`，`core.autocrlf=false`（LF），运行全量 Jest + 契约审计 + 专项 Jest | **全量 158/158 suites、2717/2717 tests PASS，exit=0**；audit exit=0；专项 27/27 PASS | `evidence/wp-e/clean-full-jest.log`、`.exit.txt`、`clean-audit.json`、`clean-targeted-jest.log` |
| 7 | 测试后工作区检查 | `git status --short`（集成 worktree 与干净检出均清理测试回写 `docs/.../fix09-unit-evidence.json`） | 最终 `git status --short` 为空（干净） | 本报告及最终回执 |

### 失败与修复前后对照（保留首次失败）
1. **WP-A run1**：62/63，仅 T55 harness 断言查询写错（`indclass[0]::regclass::text` 返回 OID `3126`，未返回 opclass 名）；改 JOIN `pg_opclass` 取 `opcname`，保留 `atttypmod=132` 断言 → run2 63/63。
2. **全量 Jest run1**：2 suites / 3 tests 失败：T3 快照 `scannedJsFiles=1089` 与新增测试文件后实际 `1090`、`mobileV1OpsService.js` 行号偏移导致 `r04-t3-schema-compat-audit.unit.test.js`、`wps-reverse-write-hard-ban.unit.test.js` 断言 committed 快照。用审计脚本 `--out` 重新生成快照（非手改断言）提交 `f9ad5a7` → 相关套件 67/67、全量 2717/2717 PASS。
3. **干净检出首次**：因本机 global `core.autocrlf=true`，本地 clone 将 LF 测试文件转为 CRLF，导致依赖 LF 的治理/T3 测试 4 suites / 5 tests 失败（`personnel-insurance`、`test-governance-config`、`wps-reverse-write-hard-ban`、`r04-t3-schema-compat-audit`）。属检出环境换行设置问题，不是代码问题；在相同 commit `f9ad5a7` 上以 `core.autocrlf=false` 强制按 LF 检出后重跑全量 2717/2717 PASS；CRLF 失败日志保留为 `clean-full-jest.crlf-env-failed.log`，未改代码/未降低断言。

## 3. 测试副产物清理
- 全量 Jest 会改写 `docs/AI智能分析/HSE-LEGACY-HAZARD-SAFE-CLOSURE-FIX-09/evidence/fix09-unit-evidence.json`；在集成 worktree 与干净检出中均已 `git checkout --` 恢复，最终工作区干净（不纳入提交）。

## 4. 交付清单映射（23 项）
| # | 要求 | 交付位置 |
| --- | --- | --- |
| 1 | 总体执行报告 | `00-总体执行报告.md` |
| 2 | WP-A 报告 | `reports/WP-A-report.md` |
| 3 | WP-B 报告 | `reports/WP-B-report.md` |
| 4 | WP-C 报告 | `reports/WP-C-report.md` |
| 5 | WP-D 报告 | `reports/WP-D-report.md` |
| 6 | WP-E 集成报告 | `reports/WP-E-report.md`（本文件） |
| 7 | 完整代码 diff | `code/fix05.patch` |
| 8 | Git 提交坐标 | `git/git-coordinates.json`、`git/commit-list.txt` |
| 9 | 专项测试原始日志 | `evidence/wp-a/*`、`evidence/wp-e/layer1-2-contract-jest.log` |
| 10 | 全量 Jest 结果 | `evidence/wp-e/full-jest.log`、`full-jest.exit.txt` |
| 11 | 干净检出结果 | `evidence/wp-e/clean-full-jest.log`、`clean-full-jest.exit.txt`、`clean-audit.json`、`clean-targeted-jest.log` |
| 12 | PG 隔离测试证据 | `evidence/wp-a/*` |
| 13 | 生产 PG 只读预检 SQL | `reference/WP-C-PRODUCTION-PG-PRECHECK.sql` + README |
| 14 | Docker 验证包 | `reference/WP-D-DOCKER-VALIDATION.sh` + README |
| 15 | 飞书切流及回滚材料 | `reference/WP-D-FEISHU-CUTOVER-AND-ROLLBACK.md` |
| 16 | COS 测试材料 | `reference/WP-D-COS-VALIDATION-CHECKLIST.md` |
| 17 | 微信测试材料 | `reference/WP-D-WECHAT-MINIPROGRAM-VALIDATION.md` |
| 18 | 生产上线门禁表 | `01-上线门禁表.md` |
| 19 | 外部条件清单 | `10-生产上线最短路径及外部条件清单.md`、`evidence/wp-d/external-blocked.json` |
| 20 | SHA256SUMS.txt | 根目录 `SHA256SUMS.txt` |
| 21 | FILE_SIZES.txt | 根目录 `FILE_SIZES.txt` |
| 22 | 原始 ZIP | 交付目录上级 `HSE-PRODUCTION-READINESS-FIX05-deliverables.zip`（上传时同置于远端前缀根） |
| 23 | 完整解压目录 | 远端 `remote-verification/extracted/HSE-PRODUCTION-READINESS-FIX05`（本地逐文件核验） |

附加：`reference/Miniprogram-Express-Interface-Mapping.md`（全量接口映射表）、`evidence/wp-d/*`（只读外部环境证据）、`evidence/wp-b/*`（修复前审计对照）、`evidence/wp-c/*`（只读预检干跑）。
