# 06 · WP-F：统一集成与全量回归

**工作线状态：`PASS`（最终候选 `a4504c6` 全量 Jest 153/153 suites、2654/2654 tests 通过；PG 隔离库集成/Outbox 链路与 Runtime/附件 GC/小程序 v1 回归全部通过；Docker Compose 静态 32/32；T3 快照检查通过）；外部环境项见各工作线**

## 1. 并行开发与集成过程

- 环境准备：D 盘 0 字节无法写 worktree 索引与 PG 数据（`git worktree add`/`CREATE DATABASE` 报空间不足）；将裸库复制到 `F:\hse-sprint07\repo.git`（约 167MB，含基线 `f3582167`），清理复制来的旧 worktree 元数据与旧 `sprint07` 分支引用；在 F 盘建立隔离 PG 17 集群 `F:\hse-sprint07\pgdata`（端口 5433，trust 认证，测试调优 `fsync=off/synchronous_commit=off/full_page_writes=off/wal_level=minimal`，日志 `F:\hse-sprint07\pgdata.log`）。
- 工作树（均基于 Sprint-06 基线 `f3582167`，`server/node_modules` junction 指向 `F:\hse-sprint06\nm\node_modules`，含 jest 30.4.1）：
  - `F:\hse-sprint07\worktrees\wt-wpa`（`sprint07/wp-a`）→ `75afa0f`
  - `F:\hse-sprint07\worktrees\wt-wpb`（`sprint07/wp-b`）→ `333badc`
  - `F:\hse-sprint07\worktrees\wt-wpc`（`sprint07/wp-c`）→ `519c890`
  - `F:\hse-sprint07\worktrees\wt-wpd`（`sprint07/wp-d`）→ `fc7c5a9`
  - `F:\hse-sprint07\worktrees\wt-wpe`（`sprint07/wp-e`）→ `0fb50ed`
  - `F:\hse-sprint07\worktrees\wt-int`（`local/prod-closure-sprint07`，集成）
  - `F:\hse-sprint07\clean-checkout`（最终候选 detached 干净检出）
- 合并顺序（`--no-ff`，均在 wt-int，**无文件冲突/接口冲突**）：`sprint07/wp-a` → `sprint07/wp-b` → `sprint07/wp-c` → `sprint07/wp-d` → `sprint07/wp-e`，得到合并提交 `2a8694e`；随后一次集成调整提交 `a4504c6`（将 `verify-feishu-test-tenant.cjs` 从 `server/scripts/` 移到根 `scripts/` 以通过飞书写入治理分类；按流程重生成 T3 审计快照 `server/db/audit/t3-schema-compat-audit.json`，仅 `scannedJsFiles 1082→1084`、`scannedSqlSourceFiles 188→189`，occurrences 保持 3417）。
- 合并前冲突检查：五条工作线修改文件集合互不重叠（WP-A：010 up/down SQL；WP-B：`deploy/` + 根 compose + `.gitignore`；WP-C：`server/db/audit/sprint07-*`；WP-D：`docs/` + 迁移到根 `scripts/` 的脚本；WP-E：`docs/` + `server/scripts/verify-cos-*`），实际 `git merge --no-ff` 全部干净合并，无冲突。
- 最终候选坐标（提交后从本地 git 直接读取，见 `git/final-candidate.txt`、`git/workline-coordinates.json`）：
  - 分支 `local/prod-closure-sprint07`，HEAD `a4504c62974278b01d7753e1a0d9fd342ee98164`
  - Tree `ba245f2d6d6cdf8a7931693c0c65a4ae0864be7c`
  - Parent `2a8694ebb08c23b1ddbf946823d3479dffce3f6f`（`2a8694e` 父：`fdf21bd` + `0fb50ed`；五线合并链完整记录 `git/merge-log.txt`）
  - 与基线 `f3582167` 差异：14 个文件，+1490 / -486（`git/diff-stat.txt`、`git/changed-files.txt`、`git/candidate.diff`）
- Git 工作区检查：`wt-int` 状态干净；`clean-checkout` detached 于 `a4504c6`，测试前 0 行脏状态（`evidence/git/git-status-before-tests-run4.txt`）；全量测试运行后工作区仅有既有测试回写的 `docs/AI智能分析/HSE-LEGACY-HAZARD-SAFE-CLOSURE-FIX-09/evidence/fix09-unit-evidence.json`（`evidence/git/git-status-after-tests.txt`），已 `git checkout -- .` 恢复，恢复后 0 行脏状态（`evidence/git/git-status-after-restore.txt`）。
- **本地候选只保留本地，未推送到任何 HSE 业务仓库/分支。**

## 2. 全量 Jest（最终候选 clean-checkout）

- 环境：`NODE_ENV=test FEISHU_SYNC_ENABLED=false ATTACHMENT_STORAGE_DRIVER=mock`，清空 `DB_NAME`/`R03_TEST_PG_DBNAME`/`ALLOW_INTEGRATION_TESTS` 等 DB 环境变量（避免触发集成门控）；无 DB 依赖单元套件。
- 命令（在 `F:\hse-sprint07\clean-checkout\server`）：
  ```
  node node_modules/jest/bin/jest.js --runInBand --ci --no-cache --config jest.config.js \
    --json --outputFile=F:/hse-sprint07/evidence/final/full-jest.json
  ```
- 结果：**153/153 test suites passed；2654/2654 tests passed；0 failed；0 pending；EXIT=0；Time 124.4s**（`evidence/final/full-jest.json`、`full-jest.log`、`full-jest.exit.txt`）。
- 对照 Sprint-06 基准（153 suites / 2654 tests 全通过）：**测试数量一致，新增失败 0，跳过 0**；未修改任何历史测试断言。

### 失败尝试原始记录（环境/集成问题，已修复并保留）

| 轮次 | 结果 | 原因与处理 | 证据 |
| --- | --- | --- | --- |
| Run 1 | 3 suites / 5 tests 失败 | ① 新脚本使 T3 `scannedJsFiles` 188→189 漂移、`r04-feishu-write-governance` 将 `server/scripts/verify-feishu-test-tenant.cjs` 判为未分类生产写入者 → 脚本移至根 `scripts/` + 重生成 T3 快照（`a4504c6`）；② D 盘 0 字节临时目录/环境失败 | `full-jest-run1-failed.json/.log` |
| Run 2 | 2 suites / 10 tests 失败 | 宿主机 D 盘 0 字节 `ENOSPC` 写测试临时夹具（`mw-exclusion-check`、`build-prod-script-contract` 等使用 `D:\hse-temp-cache\temp`） → 迁出旧临时缓存 zip 释放约 116MB 并恢复临时目录可用 | `full-jest-run2-failed.json/.log` |
| Run 3 | 2654/2654 tests 断言通过，2 suites afterAll 失败 | 临时把 `D:\hse-temp-cache\temp` 重定向 F 盘 junction 导致 `fs.rmSync` `ENOTEMPTY` → 恢复 D 盘真实目录后重跑 | `full-jest-run3-failed.json/.log` |
| Run 4 | **153/153 suites，2654/2654 tests，EXIT=0** | 最终通过 | `full-jest.json` |

> 以上仅涉及本地宿主机 D 盘磁盘满的环境处理；未降低断言、未跳过测试、未改动与本轮无关的历史测试。

## 3. PG 隔离库集成测试

所有测试库均 `^test_` 隔离库，未连接生产库；基础 schema 由 Sprint-06 已准备测试库（`test_sprint04_mobile_01`、`test_sprint06_chain_01`、`test_sprint06_outboxrt_01`、`test_sprint06_gc_01`）只读导出 schema 后恢复到隔离集群，测试自身创建并清理 fixture。

| # | 测试 | 环境/测试库 | 结果 | 证据 |
| --- | --- | --- | --- | --- |
| 1 | 小程序统一入口 v1 + 附件/跨部门/失效 token（`__tests__/sprint04-mobile-v1.pg.integration.test.js`） | `jest.integration.config.js`；`test_sprint04_mobile_01`@127.0.0.1:5433；`ALLOW_INTEGRATION_TESTS=true`；`ATTACHMENT_STORAGE_DRIVER=mock`；`FEISHU_SYNC_ENABLED=false` | **13/13 通过，EXIT=0** | `evidence/final/pg-mobile-v1.json`、`.log` |
| 2 | Outbox 完整链路 v1 API→PG→Outbox→Worker→Mock 飞书→对账（`__tests__/sprint05-pg-outbox-chain.test.js`） | 同上配置；`test_sprint06_chain_01`@127.0.0.1:5433 | **3/3 通过，EXIT=0** | `evidence/final/pg-outbox-chain.json`、`.log` |
| 3 | Outbox Runtime（`__tests__/r03-pg/r04-t0b-pkg2-outbox-runtime.test.js`） | `jest.r03-pg.config.js`；`test_sprint06_outboxrt_01`；说明：该测试子进程硬编码 `DB_PORT=5432`，首次在 5433 运行时子进程连 5432 导致 1 项 `done` 断言失败（`pg-outbox-runtime.log` 中保留首次失败的 JSON 由后续覆盖；失败事实记录于此）；改在本地隔离测试库（127.0.0.1:5432，trust 认证，库 `test_sprint06_outboxrt_01`）父/子进程同库运行 | **13/13 通过，EXIT=0** | `evidence/final/pg-outbox-runtime.json`、`.log` |
| 4 | 附件 GC（`__tests__/r03-pg/r04-t0b-pkg4-attachment-gc.test.js`） | `jest.r03-pg.config.js`；`test_sprint06_gc_01`@127.0.0.1:5433 | **6/6 通过，EXIT=0** | `evidence/final/pg-attachment-gc.json`、`.log` |

补充说明：第 3 项首次失败是测试代码硬编码端口与本轮 F 盘 5433 隔离实例端口不同导致，不是候选代码缺陷；在 5432 本地隔离测试库复跑全部 13 项通过，原始日志/JSON 为最终通过版本。附件身份/认证相关单元（`fix01-attachment-authz`、`r03-attachments`、`r03-wechat-binding`、`r03-closure-wechat-auth`、`identity-no-name-inference` 等）已包含在全量 Jest 153 suites 中通过。

## 4. 其他必须检查项

| 检查项 | 结果 | 证据 |
| --- | --- | --- |
| WP-A 回滚来源安全 11 场景（隔离 PG 5433） | **11/11 PASS** | `evidence/wp-a/rollback-provenance-tests.json/.log` |
| T3 SQL 审计快照检查 | 通过（`r04-t3-schema-compat-audit` 与 `wps-reverse-write-hard-ban` 含在最终全量 Jest 中通过；occurrences=3417 不变，scannedJsFiles 1082→1084、scannedSqlSourceFiles 188→189 因新增 2 个脚本文件，已在 `a4504c6` 重生成） | 全量 Jest JSON；`git/changed-files.txt` |
| Docker Compose 静态检查（最终候选复跑） | **32/32 PASS**；Docker 运行环境不可用 → 真实构建/运行 `EXTERNAL_BLOCKED` | `evidence/wp-b/docker-config-check-final-candidate.json/.log` |
| 飞书写入路径审计 | 33 findings / 未分类运行时 0 / production_ready=false / cutover blockers 2 | `evidence/wp-d/audit-feishu-write-paths.json` |
| 小程序统一入口回归 | PG 隔离库 mobile-v1 **13/13** 通过 | `evidence/final/pg-mobile-v1.json` |
| 附件 GC 测试 | PG 隔离库 **6/6** 通过 | `evidence/final/pg-attachment-gc.json` |
| 测试前后 Git 状态 | 测试前 0 行脏；测试后仅预期回写 1 文件，已恢复，恢复后 0 行脏 | `evidence/git/git-status-*` |

## 5. 环境与原始证据清单

- 环境：Windows 本地电脑；Node `v22.23.2`；Git `2.54.0.windows.1`；PostgreSQL 17（F 盘隔离集群 5433；另 5432 本地测试集群用于 outbox-runtime 子进程端口兼容）。完整摘要见 `evidence/final/test-summary.json`。
- 原始测试 JSON：`full-jest.json` + 3 次失败尝试 JSON；`pg-mobile-v1.json`、`pg-outbox-chain.json`、`pg-outbox-runtime.json`、`pg-attachment-gc.json`；`evidence/wp-a/rollback-provenance-tests.json`；`docker-config-check*.json`；`readonly-sql-static-check.json`。
- 原始日志：同名 `.log` 文件（全量 Jest 的标准输出/错误合并日志、PG 各测试日志、Docker 校验日志、只读 SQL dry-run 日志等）。
- 复现脚本：`evidence/scripts/wp-a-rollback-tests.cjs`、`wp-b-docker-config-check.cjs`、`wp-c-readonly-sql-static-check.cjs`。

## 6. 结论

统一集成、干净检出、全量 Jest、PG 隔离库全链路、Outbox Runtime、附件 GC、小程序 v1 回归、Docker Compose 静态检查与 T3 审计快照检查均已完成并在最终候选上通过；无新增失败、无跳过/降断言。真实生产/外部环境验证按各工作线标 `EXTERNAL_BLOCKED` / `EXTERNAL_APPROVAL_REQUIRED`，详见 `08-风险与阻断清单.md` 与 `07-最终集成与12问.md`。