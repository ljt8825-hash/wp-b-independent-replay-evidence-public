# WP-D（Sprint-07-FIX01）· 统一集成与全量回归

**工作线状态：`PASS`（最终候选 clean-checkout 全量 Jest 154/154 suites、2665/2665 tests 通过；新增 1 suite / 11 tests，新增失败 0；PG 隔离库 35 项全通过；WP-A 19/19、WP-B/C 静态 38/38）**

## 1. 基线与过程

- 唯一基线：`a4504c62974278b01d7753e1a0d9fd342ee98164`（Tree `ba245f2d6d6cdf8a7931693c0c65a4ae0864be7c`，Parent `2a8694ebb08c23b1ddbf946823d3479dffce3f6f`），已从 `F:\hse-sprint07\repo.git` 核验存在、工作区干净；未从报告重建源码、未退回 Sprint-06。
- 新建 worktree（均基于 `a4504c6`、挂载既有只读依赖 junction）：
  - `wt-fix-a`（`sprint07-fix01/wp-a`）→ `3867b2389a0fe1fa32a34f822ef623c85909c4c4`（Tree `9b42ae3b8f7da312dc97320f44d9a2437f8fb29e`）
  - `wt-fix-b`（`sprint07-fix01/wp-b`）→ `6a3f9aa0ae3a205c965c8ae2aad212a03a62b637`（Tree `44f10dc68d684be5fab7e935bb1c855e569cf5bb`）
  - `wt-fix-c`（`sprint07-fix01/wp-c`）→ `175b6e5c69c45de90cb16377991ce4bed87d03dd`（Tree `cb649f3af0cd05dd5af9a542c23fe9e9226c4dca`）
  - `wt-fix-int`（`local/prod-closure-sprint07-fix01`，集成）
  - `clean-checkout`（detached 检出最终候选）
- 合并顺序（`--no-ff`，均在 `wt-fix-int`，**无冲突**）：
  1. `dead6d3ae981dc00b65bc3fe35b66622d0d8e300` ← merge WP-A
  2. `6e2eec29a6d31ae6e9dfd8176be2c3439c96341e` ← merge WP-B
  3. `a3611150df4b6e7c5dab6485e898138db8a9e858` ← merge WP-C
  4. 集成调整提交 `b1335100b3c7e3fff584018d2abd7086ef5149c0`：因 WP-C 新增 2 个 JS 源文件，重生成 T3 审计快照 `server/db/audit/t3-schema-compat-audit.json`（`scannedJsFiles 1084→1086`，`occurrences` 保持 3417 不变；仅 1 行变化）。
- 合并前冲突检查：WP-A 仅改 010 迁移/回滚 SQL；WP-B 改 Dockerfile/Worker compose 段 + 新增监控文档；WP-C 改 env 模板/compose 密码来源/启动校验/新增测试；文件与 hunks 无重叠，实际合并全部干净。
- **最终候选坐标（分支 `local/prod-closure-sprint07-fix01`，仅本地，未推送 HSE 任何仓库）**：
  - HEAD：`b1335100b3c7e3fff584018d2abd7086ef5149c0`
  - Tree：`1fbc3c647044b00b7590ec9fe8cf5dbef534a2eb`
  - Parent：`a3611150df4b6e7c5dab6485e898138db8a9e858`
  - 相对基线差异：11 文件，+515 / -37（`git/diff-stat.txt`、`git/changed-files.txt`、`git/candidate.diff`）
    - M `deploy/.env.production.example`、M `deploy/Dockerfile.backend`、M `deploy/docker-compose.production.yml`、A `docs/HSE-SPRINT07-FIX01-WP-B-WORKER-HEALTHCHECK.md`、A `server/__tests__/sprint07-fix01-production-env-guard.unit.test.js`、M `server/db/audit/t3-schema-compat-audit.json`、M `server/db/migrations/010_r04_mobile_v1_operations.sql`、M `server/db/migrations/rollback/010_r04_mobile_v1_operations_down.sql`、M `server/scripts/run-outbox-worker.cjs`、A `server/utils/productionEnvGuard.js`、M `server/utils/validateEnv.js`

## 2. 最终候选 clean-checkout 验证

`F:\hse-sprint07\clean-checkout` detached `b133510`，测试前 `git status --porcelain` 0 行（`evidence/final/git-status-before-tests.txt`、`clean-checkout-head.txt`）。测试环境：Windows 本地 PC，Node v22.23.2，Git 2.54.0.windows.1；全量 Jest 环境变量 `NODE_ENV=test FEISHU_SYNC_ENABLED=false ATTACHMENT_STORAGE_DRIVER=mock`，清空 `DB_*`/`R03_TEST_*`/`ALLOW_INTEGRATION_TESTS`。

### 2.1 全量 Jest（原始 JSON/日志已保存）

- 命令（`server/` 目录）：
  ```
  node node_modules/jest/bin/jest.js --runInBand --ci --no-cache --config jest.config.js \
    --json --outputFile=F:/hse-sprint07-fix01/evidence/final/full-jest.json
  ```
- 结果：**154/154 suites passed；2665/2665 tests passed；0 failed；0 pending；EXIT=0；Time 480.333s**（`evidence/final/full-jest.json`、`full-jest.log`、`full-jest.exit.txt`）。
- 与 Sprint-07 基线（153 suites / 2654 tests 全通过）对比：**测试数量 +1 suite / +11 tests（均为 WP-C 新增 `sprint07-fix01-production-env-guard.unit.test.js` 的 11 个用例）；新增失败 0；跳过 0**；未删除/修改任何无关历史测试断言。
- T3 审计快照：`r04-t3-schema-compat-audit.unit.test.js` 等包含在全量 Jest 通过（快照已按新增 2 个 JS 文件更新为 1086、occurrences=3417 不变）。

### 2.2 专项测试

| 项目 | 命令/配置 | 结果 | 证据 |
| --- | --- | --- | --- |
| WP-A 010 索引/回滚专项（19 场景） | `DB_HOST=127.0.0.1 DB_PORT=5433 WPA_ROOT=F:\hse-sprint07\clean-checkout node tools/wp-a-index-tests.cjs`（隔离 PG 17，`test_sprint07_wpa_01..19`） | **19/19 PASS** | `evidence/wp-a/index-provenance-tests.json/.log`、`index-provenance-tests-final-candidate.log`、`T10-before-after.md` |
| WP-C 生产密钥模板/启动校验 | `jest.config.js __tests__/sprint07-fix01-production-env-guard.unit.test.js --json` | **1 suite / 11 tests 全通过，exit 0** | `evidence/wp-c/production-env-guard-jest.json/.log` |
| WP-B/Worker 健康检查 + WP-C 密钥静态校验 | `node tools/wp-b-docker-check.cjs F:\hse-sprint07\clean-checkout` | **38/38 PASS** | `evidence/wp-b/docker-worker-healthcheck-check.json/.log` |
| API/Worker 环境配置一致性 | 同上 B10-B14、C03-C05、C15 | PASS：同 build/image/env_file/environment 锚点，DB_PASSWORD、DB POSTGRES_PASSWORD、backup PGPASSWORD 同源自 POSTGRES_PASSWORD | 同上 |
| 真实 Docker 构建/容器运行/重启/容器健康 | — | **`EXTERNAL_BLOCKED`**（无 Docker Engine/Compose） | 同上（`dockerRuntimeStatus: EXTERNAL_BLOCKED`） |

### 2.3 PG 隔离库回归（全部 `^test_` 隔离库，未连接生产库）

| # | 测试 | 库 / 端口 | 结果 | 证据 |
| --- | --- | --- | --- | --- |
| 1 | 小程序统一入口 v1（`__tests__/sprint04-mobile-v1.pg.integration.test.js`，`jest.integration.config.js`） | `test_sprint04_mobile_01` @5433 | **13/13，exit 0** | `evidence/final/pg-mobile-v1.json/.log/.exit.txt` |
| 2 | Outbox 完整链路（`__tests__/sprint05-pg-outbox-chain.test.js`，`jest.integration.config.js`） | `test_sprint06_chain_01` @5433 | **3/3，exit 0** | `evidence/final/pg-outbox-chain.json/.log/.exit.txt` |
| 3 | 附件 GC（`__tests__/r03-pg/r04-t0b-pkg4-attachment-gc.test.js`，`jest.r03-pg.config.js`） | `test_sprint06_gc_01` @5433 | **6/6，exit 0** | `evidence/final/pg-attachment-gc.json/.log/.exit.txt` |
| 4 | Outbox Runtime（`__tests__/r03-pg/r04-t0b-pkg2-outbox-runtime.test.js`，`jest.r03-pg.config.js`） | `test_sprint06_outboxrt_01` @5432（测试子进程硬编码 `DB_PORT=5432`，沿用 Sprint-07 隔离测试库约定） | **13/13，exit 0** | `evidence/final/pg-outbox-runtime.json/.log/.exit.txt` |

PG 测试合计 **35/35 通过**；环境变量：`ALLOW_INTEGRATION_TESTS=true NODE_ENV=test FEISHU_SYNC_ENABLED=false ATTACHMENT_STORAGE_DRIVER=mock DB_HOST=127.0.0.1 DB_USER=postgres DB_PASSWORD=local-trust-nonempty-placeholder R03_TEST_PG_PASSWORD=local-trust-nonempty-placeholder`，库名通过 `DB_NAME/DB_DATABASE/R03_TEST_PG_DBNAME` 指向对应 `test_*` 库。

### 2.4 测试前后 Git 状态

- 测试前：0 行脏（`evidence/final/git-status-before-tests.txt`）。
- 全量 Jest 后：仅既有测试回写 `docs/AI智能分析/HSE-LEGACY-HAZARD-SAFE-CLOSURE-FIX-09/evidence/fix09-unit-evidence.json` 1 个文件（`evidence/final/git-status-after-tests.txt`）。
- 已 `git checkout -- .` 恢复：恢复后 0 行脏；`wt-fix-int` 工作区干净、`clean-checkout` HEAD=`b133510…`。
- 证据补记：`git-status-before-tests.txt`、`git-status-after-restore.txt` 原采集命令因零行输出导致 `Set-Content` 未生成文件；交付整理时在 `clean-checkout` 复验 HEAD 仍为 `b1335100b3c7e3fff584018d2abd7086ef5149c0`、`git status --porcelain=v1` 为 0 行（工作区干净），并将带上述说明的复验结果写入该两个文件，未改动测试结果。

## 3. 原始文件索引

- `evidence/final/`：全量 Jest JSON/日志/exit、4 组 PG JSON/日志/exit、`test-summary.json`、Git 状态与 clean-checkout HEAD。
- `evidence/wp-a/`、`evidence/wp-b/`、`evidence/wp-c/`：各工作线专项 JSON/日志/前后对照 diff/T10 对照。
- `evidence/scripts/`：`wp-a-index-tests.cjs`、`wp-b-docker-check.cjs`。
- `git/`：baseline、final-candidate、merge-log、changed-files、diff-stat、candidate.diff、workline-coordinates.json。

## 4. 结论

WP-A/B/C 修改已统一集成到 `local/prod-closure-sprint07-fix01`；最终候选全新检出后全量 Jest（154/2665）与 4 组 PG 隔离回归（35/35）全部通过，新增失败 0；历史测试未删减/降断言；T3 快照通过；Git 状态恢复干净。真实 Docker 运行仍为 `EXTERNAL_BLOCKED`，未以静态检查替代真实运行验证。