# WP-D：统一集成与全量回归报告

## 1. 集成与干净检出

- 基线核对：`F:\hse-sprint07\repo.git` 中 `local/prod-closure-sprint07-fix01` 保持 `b1335100b3c7e3fff584018d2abd7086ef5149c0`（Tree `1fbc3c647044b00b7590ec9fe8cf5dbef534a2eb`，Parent `a3611150df4b6e7c5dab6485e898138db8a9e858`），`baselineBranchUnchanged=True`。
- WP-A 分支 `sprint07-fix02/wp-a` 提交 `9381397dc55cf56d09801783e8cdf19539afed37`。
- WP-C 分支 `sprint07-fix02/wp-c` 提交 `8aa3f1ddd8db024310c49614dfb744f70067a1f1`。
- 先合并 WP-A：`b0d28bb1071b97a3f5f2eb17b4b2e4caf0457a04`（Tree `bfc1d316c42b2b34f9c855e5b53ce168e7ea5425`，Parents `b133510… 9381397…`），无冲突。
- 再合并 WP-C：最终候选 `c8fe0ff0ff51714cebcc47a1645905d41df88678`（Tree `4cd31d86b6bfd2abaff4cfcf6b3faf7798e26bf8`，Parents `b0d28bb1071b97a3f5f2eb17b4b2e4caf0457a04 8aa3f1ddd8db024310c49614dfb744f70067a1f1`），无冲突。
- 最终净差异：5 文件，+259 / -40；证据 `evidence/git/changed-files.txt`、`diff-stat.txt`、`candidate.diff`、`merge-log.txt`、`workline-coordinates.json`。
- 新建独立干净检出：`F:\hse-sprint07-fix02\clean-checkout`（`git worktree add --detach … c8fe0ff…`，`server\node_modules` junction 指向既有依赖目录，无新增 npm 依赖）；检出日志 `evidence/clean-checkout-create.log`，HEAD 记录 `evidence/final/clean-checkout-head.txt`。
- 测试前 Git 状态：0 行（`evidence/final/git-status-before-tests.txt`）。

## 2. 010 索引完整定义专项（隔离 PG）

- 最终候选：`WPA_ROOT=F:\hse-sprint07-fix02\clean-checkout OUT_DIR=F:\hse-sprint07-fix02\evidence\wp-b`，`node F:\hse-sprint07-fix02\tools\wp-a-b-index-tests.cjs`，DB `127.0.0.1:5433`。
- 结果：**38/38 PASS，exit 0**。JSON `evidence/wp-b/index-definition-tests.json`，日志 `evidence/wp-b/index-definition-tests-final-candidate.log`。
- 基线对照：`WPA_ROOT=F:\hse-sprint07\clean-checkout OUT_DIR=F:\hse-sprint07-fix02\evidence\wp-a\before-fix01` 跑同一 38 项，结果 **26 PASS / 12 FAIL，exit 1**；JSON `evidence/wp-a/before-fix01/index-definition-tests.json`，日志 `evidence/wp-a/before-fix01-harness.log`。

## 3. 全量 Jest 回归

- 目录：`F:\hse-sprint07-fix02\clean-checkout\server`
- 环境：`NODE_ENV=test`、`FEISHU_SYNC_ENABLED=false`、`ATTACHMENT_STORAGE_DRIVER=mock`；清除 `DB_NAME`、`DB_DATABASE`、`R03_TEST_PG_DBNAME`、`ALLOW_INTEGRATION_TESTS`、`POSTGRES_PASSWORD`、`DB_HOST`、`DB_PORT`、`DB_USER`、`DB_PASSWORD`。
- 命令：
  `node node_modules/jest/bin/jest.js --runInBand --ci --no-cache --config jest.config.js --json --outputFile=F:/hse-sprint07-fix02/evidence/final/full-jest.json`
- 结果：**154/154 suites passed，2665/2665 tests passed，0 failed，0 pending，success=true，exit 0，耗时 271.655 秒**。
- 证据：`evidence/final/full-jest.json`、`full-jest.log`、`full-jest.exit.txt`。
- 与 FIX01 基线（154 suites / 2665 tests，0 失败）对比：suite/test 数持平，**新增失败数量 0**。本轮未新增 Jest 测试文件，只在隔离 PG harness 中扩展测试。

## 4. WP-C 与 T3 定向 Jest

- 命令针对 `__tests__/sprint07-fix01-production-env-guard.unit.test.js` 与 `__tests__/r04-t3-schema-compat-audit.unit.test.js`（clean-checkout，`--runInBand --ci --json`）。
- 结果：**2 suites / 33 tests passed，exit 0**。证据：`evidence/final/wp-c-and-t3-jest.json`、`.log`、`.exit.txt`。
- T3 审计快照 `server/db/audit/t3-schema-compat-audit.json` 与 FIX01 基线 SHA256 完全一致：`89a1a3bbcd0c15645d6fbe523527b239257a7424df6bded46ff773c259cd6a2d`；`scannedJsFiles=1086`、`scannedSqlSourceFiles=189`、`occurrences=3417`，确定性再生成与结构测试通过。

## 5. Docker 与 Worker 健康检查静态检查

- 工具：`evidence/scripts/wp-fix02-docker-check.cjs`（FIX01 静态检查脚本复制到 FIX02 证据包，在最终 clean-checkout 执行）。
- 结果：**38/38 PASS**，exit 0。证据：`evidence/final/docker-worker-healthcheck-check.json`、`docker-static-check.log`。
- 覆盖：API Dockerfile/compose 保留 HTTP `/api/health`（node 内置 fetch，无 curl）；Worker 显式 `healthcheck.disable: true`，不继承 API HTTP 健康检查，无 `ports` 暴露、无 3000 端口访问、不伪造固定成功 healthcheck；Worker `restart: unless-stopped`、`stop_grace_period: 60s`、只读根文件系统、cap_drop ALL、日志轮转与资源限制；API/Worker 使用同一镜像与同一 env_file/environment；模板与 Compose 密码单一来源；`.env.production` 忽略与未跟踪；监控替代文档覆盖进程退出/异常退出/restart 次数/租约超时/Outbox 积压与死信。
- **真实 Docker 运行状态：`EXTERNAL_BLOCKED`**。本机执行 `docker version --format "{{.Server.Version}}"` 失败（无可用 Docker Engine），因此未执行真实镜像构建、`docker compose config` 运行时解析、容器启动/运行/重启/租约恢复演练；上述 38/38 仅代表静态 YAML/规则与纯函数校验通过，不冒充真实运行验证通过。

## 6. PostgreSQL 隔离库回归（4 组）

均在最终 clean-checkout 使用隔离测试库运行，未连接生产 PG：

| 组 | 测试文件/配置 | 隔离库与端口 | 结果 | 退出码 | 证据 |
| --- | --- | --- | --- | --- | --- |
| mobile_v1 | `__tests__/sprint04-mobile-v1.pg.integration.test.js` / `jest.integration.config.js` | `test_sprint04_mobile_01` @ `127.0.0.1:5433` | 1 suite，13/13 PASS | 0 | `evidence/final/pg-mobile-v1.json/.log/.exit.txt` |
| outbox_chain | `__tests__/sprint05-pg-outbox-chain.test.js` / `jest.integration.config.js` | `test_sprint06_chain_01` @ `127.0.0.1:5433` | 1 suite，3/3 PASS | 0 | `evidence/final/pg-outbox-chain.json/.log/.exit.txt` |
| attachment_gc | `__tests__/r03-pg/r04-t0b-pkg4-attachment-gc.test.js` / `jest.r03-pg.config.js` | `test_sprint06_gc_01` @ `127.0.0.1:5433` | 1 suite，6/6 PASS | 0 | `evidence/final/pg-attachment-gc.json/.log/.exit.txt` |
| outbox_runtime | `__tests__/r03-pg/r04-t0b-pkg2-outbox-runtime.test.js` / `jest.r03-pg.config.js` | `test_sprint06_outboxrt_01` @ `127.0.0.1:5432` | 1 suite，13/13 PASS | 0 | `evidence/final/pg-outbox-runtime.json/.log/.exit.txt` |

说明：`outbox_runtime` 测试子进程硬编码 `DB_PORT=5432`，按既有约定连接到本地 5432 隔离测试库（非生产）。

## 7. Git 状态证据

| 时点 | 状态 | 证据 |
| --- | --- | --- |
| 测试前（clean-checkout） | `statusLines=0` | `evidence/final/git-status-before-tests.txt` |
| 全量 Jest 后 | 1 文件被测试回写：`docs/AI智能分析/HSE-LEGACY-HAZARD-SAFE-CLOSURE-FIX-09/evidence/fix09-unit-evidence.json`（既有测试行为） | `evidence/final/git-status-after-tests.txt` |
| `git checkout -- .` 恢复后 | `statusLines=0` | `evidence/final/git-status-after-restore.txt` |
| 全部 PG 隔离回归后 | `statusLines=0` | `evidence/final/git-status-after-all-tests.txt` |

最终候选 clean-checkout 始终指向 `c8fe0ff0ff51714cebcc47a1645905d41df88678` / Tree `4cd31d86b6bfd2abaff4cfcf6b3faf7798e26bf8` / Parents `b0d28bb… 8aa3f1d…`，未被测试或恢复操作改变。

## 8. 汇总与结论

- 隔离 PG 专项与回归：010 索引 38/38；mobile_v1 13/13；outbox_chain 3/3；attachment_gc 6/6；outbox_runtime 13/13；全部 exit 0。
- 全量 Jest：154 suites / 2665 tests 全通过，exit 0，相对 FIX01 新增失败 0。
- WP-C 审计：18/18 PASS；T3 快照未变且定向 Jest 通过。
- Docker 静态检查：38/38 PASS，真实 Docker 运行 `EXTERNAL_BLOCKED`（外部阻断，未伪造）。
- 原始 JSON、完整日志、退出码、失败对照证据与 Git 状态文件全部保存在 `evidence/` 下，随交付目录与 ZIP 一并上传核验。
- WP-D 结论：本地统一集成与可执行回归全部通过，无新增失败；真实 Docker 生产级运行验证仍属外部阻断，最终状态为 `COMPLETED — WAITING FOR CHATGPT INDEPENDENT ACCEPTANCE`（不代表生产 READY）。