# WP-H：综合回归与生产准入矩阵

> 最终技术任务状态：**COMPLETED — WAITING FOR CHATGPT INDEPENDENT ACCEPTANCE**
> 生产准入状态：**NOT_READY / BLOCKED**
> 本报告只陈述实际执行并留有日志的事项；未执行或未通过项不标记 PASS。

## 1. 测试环境与数据库身份

- 隔离 PostgreSQL：`127.0.0.1:55432`，`data_directory=F:/hse-fix08-preview/pgdata`，`current_database=postgres`（只读查询验证，日志见下方）。
- 未连接腾讯云正式 PostgreSQL；未读取真实 `.env`/生产密码/Token/飞书凭据；未使用现有 5432 服务；未修改现有 PostgreSQL 服务；未安装 Docker/WSL/软件。
- 所有数据库测试使用独立测试库：`test_hse_fix10_r03`（r03-pg）、`test_hse_fix10_r04_wpa/wpb/wpc/wpd/wpe/wpf`（六 r04）、`test_hse_fix10_worker`（Worker E2E）。均先经 `bootstrap-test-schema.cjs --verify`（`ok=true`，18 表/15 列/4 索引），并连接后核验身份。
- Node：`C:\Program Files\nodejs\node.exe` v24.18.0。

## 2. 回归结果汇总（完整命令、退出码、原始日志）

| # | 测试项 | 命令/入口（工作目录 `F:\hse-fix10\worktrees\fix10\server`） | 退出码 | 结果 | 原始日志 |
|---|---|---|---|---|---|
| 1 | 数据库门控负向 | 无 `ALLOW_INTEGRATION_TESTS` 运行 `node scripts/check-integration-gate.cjs`、`node test/fix07-statistics-scope-e2e.js`；以及带 `HSE_TEST_DB_ALLOWED_DATA_DIR=C:\Windows` 分别测试 5432、`safety_dashboard`、远程 host | 1 / 3 / 1 | 全部拒绝：check-gate exit 1；statistics exit 3 `BLOCKED_BY_FIXTURE`；5432、开发库名、远程 host 均 exit 1 | `logs/gate-negative.log` |
| 2 | 连接池单测 | `node node_modules/jest/bin/jest.js --config jest.config.js --runInBand __tests__/isolated-test-db.unit.test.js`（FIX10 新增） | 0 | 1 suite / 3 tests PASS | `logs/jest-isolated-pool-unit.log` |
| 3 | B4 附件授权单测专项 | `node node_modules/jest/bin/jest.js --config jest.config.js --runInBand __tests__/fix02-induction-and-st.unit.test.js __tests__/fix01-attachment-authz.unit.test.js` | 0 | 2 suites / 26 tests PASS | `logs/jest-b4-attachment-unit.log` |
| 4 | r03-pg 全量（第 2 次，规范重跑） | 重建筑独立库 `test_hse_fix10_r03` + bootstrap 后：`ALLOW_INTEGRATION_TESTS=true NODE_ENV=test DB_HOST=127.0.0.1 DB_PORT=55432 DB_USER=postgres DB_NAME=DB_DATABASE=R03_TEST_PG_DBNAME=test_hse_fix10_r03 ... node node_modules/jest/bin/jest.js --config jest.r03-pg.config.js --runInBand` | 1 | **45/46 PASS，1 FAIL**：唯一失败 `D3-2~6`“不同乡镇”期望 409 实收 403（B2 未裁决，保留） | `logs/jest-r03-pg-run2.log`、`logs/bootstrap-test_hse_fix10_r03-run2.log` |
| 4b | r03-pg 第 1 次（不隐瞒） | 同上，首次运行 | 1 | 43/46；除 B2 外另见两项：r03Core 随机 outbox 夹具唯一键碰撞、r03Closure 6 路并发偶发 503；第 2 次均通过，记为测试夹具/并发稳定性风险 | `logs/jest-r03-pg.log` |
| 5 | 六个 r04 真实隔离库 | 每库独立创建+bootstrap+应用 4 个 `sql-drafts/035~038_DRAFT.sql` 测试夹具后 `R04_TEST_DB=test_hse_fix10_r04_wpX node <对应 test-p03-wpX-realdatabase.cjs>` | 全 0 | **6/6 PASS，断言 12+8+9+10+8+10=57/57** | `logs/r04-test_hse_fix10_r04_wp*.log`、bootstrap/DDL 日志 |
| 6 | Worker E2E（Mock 飞书） | 独立库 `test_hse_fix10_worker` + `node scripts/worker-e2e-isolated.cjs`（`WPC_RESULT_FILE=evidence/worker-e2e-result.json`） | 0 | **8/8 PASS**；仅 Mock，不代表真实飞书联调 | `logs/worker-e2e.log`、`evidence/worker-e2e-result.json` |
| 7 | 全量 Jest | `node node_modules/jest/bin/jest.js --config jest.config.js --runInBand` | 1 | **Suites 111：110 PASS / 1 FAIL；Tests 2014：2013 PASS / 1 FAIL / 0 skip**；唯一失败 `violationAdapter.unit.test.js:143`（公司查处期望 5 实际 1，WP-C 未裁决保留） | `logs/jest-full.log` |
| 8 | 后端构建/语法 | `node --check app.js`；`npm run build`（脚本=`node --check app.js`）；`node --check` worker/migrations/bootstrap/历史测试入口等 | 全 0 | PASS；详见日志逐项 exit 0 | `logs/syntax-and-build.log` |
| 9 | 前端 Vben 构建 | `安全看板vben` 无 `node_modules`、要求 pnpm；本轮未安装依赖、未执行构建 | — | **NOT_TESTED**（不冒充通过；仓库根 `npm run build` 是前端命令，server 的 `npm run build` 仅为 `node --check app.js`） | 无 |
| 10 | 依赖/锁文件/行尾/变更范围 | `git diff --check 79bb..HEAD`、变更文件字节检查（LF、CRLF、NUL）、`logs/repo-hygiene.log` | 0 | PASS：变更仅 12 个 `.js/.cjs` 文件，均 LF（CRLF=0，NUL=0）；锁文件改动 0；工作区干净；`FIX09-candidate.patch` 可应用 | `logs/repo-hygiene.log`；行尾统计见 WP-A/本日志 |
| 11 | Compose 静态验收 | `deliverables/verify-compose-readiness.ps1` | 0 | 23 项：PASS 5、PASS_WITH_GAPS 2、FAIL 11、NOT_TESTED 5 | `logs/wp-f-compose-readiness.log` |

**关键原始命令记录（r03-pg）：**
```
cd /d F:\hse-fix10\worktrees\fix10\server (PowerShell Set-Location)
set ALLOW_INTEGRATION_TESTS=true
set NODE_ENV=test
set DB_HOST=127.0.0.1
set DB_PORT=55432
set DB_USER=postgres
set DB_NAME=test_hse_fix10_r03
set DB_DATABASE=test_hse_fix10_r03
set R03_TEST_PG_DBNAME=test_hse_fix10_r03
set R03_TEST_PG_HOST=127.0.0.1
set R03_TEST_PG_PORT=55432
set R03_TEST_PG_USER=postgres
set R03_TEST_PG_PASSWORD=local-trust-nonempty-placeholder
C:\Program Files\nodejs\node.exe node_modules\jest\bin\jest.js --config jest.r03-pg.config.js --runInBand
exit 1 (45/46, 唯一失败 B2 期望 409 实收 403)
```

**数据库身份核验记录：** `postgres|127.0.0.1|55432|F:/hse-fix08-preview/pgdata`（psql exit 0）；各测试库 bootstrap `verify.ok=true`；FIX09/FIX10 共享 gate 注入连接后在首条连接与每条新物理连接做 `current_database/inet_server_addr/inet_server_port/data_directory` 核验。

## 3. 生产准入矩阵

| 准入项 | 状态 | 依据/阻断原因 |
|---|---|---|
| 候选代码独立审查 | **PASS_WITH_GAPS** | 完整 diff/二进制补丁已交付；B4 通过；FIX10 修复连接池重复释放并 3/3 单测通过；横向其他附件类型映射前置不一致，列差距；r03-pg 45/46 因 B2 未决 |
| B2 业务裁决 | **BUSINESS_DECISION_REQUIRED** | 裁决单未签署；当前保持安全优先（跨乡镇 403）；未改断言；未宣称 B2 通过 |
| 公司查处评分裁决（E-08-08） | **BUSINESS_DECISION_REQUIRED** | 1/5/配置驱动三方案与裁决单已准备；唯一已知失败保留；生产 `scope_config` 未授权核验 |
| 正式迁移基线 | **BLOCKED** | 仅 001 正式迁移；生产账本/结构未授权核验；`file_records` 缺 CREATE；`sys_operation_log` 字段冲突待核对；无生产受控迁移执行器；R04 仍 DRAFT |
| 生产权威组织映射 | **BLOCKED** | 正式表和候选 DDL 已设计；真实员工/乡镇映射数据未由业务提供/核对/批准；测试视图不得用于生产 |
| Docker Compose 验收 | **EXTERNAL_APPROVAL_REQUIRED / NOT_TESTED** | 未安装 Docker；静态验收 FAIL 11（无 worker、无健康检查、弱默认密码、镜像未锁定、后端未用 server 锁文件等）；动态项全部 NOT_TESTED |
| Worker 真实飞书联调 | **NOT_TESTED** | 仅 Mock E2E 8/8；真实测试飞书应用/表/凭据未批准、未联调 |
| 历史运维脚本直连治理 | **BLOCKED** | `e2e-data-fixture.js` 默认 `safety_dashboard_dev`，多个 `server/test/*.cjs` 仍引用开发库；`test/setup.js`、运行时配置存在 5432 默认值 |
| 全量回归 | **PASS_WITH_GAPS** | 后端/单元/r03/r04/Worker Mock 均实际执行并留日志；但全量 Jest 保留 1 个业务裁决失败（2013/2014），r03-pg 保留 B2 失败（45/46），r03 首跑另有夹具/并发不稳定，前端 Vben 构建 NOT_TESTED |
| 生产发布授权 | **BLOCKED / NOT_GRANTED** | 本轮不发布、不推送业务代码、不合并、不修改生产状态；未取得任何生产上线授权 |

## 4. 最终状态分列

1. **本轮技术任务状态：** `COMPLETED — WAITING FOR CHATGPT INDEPENDENT ACCEPTANCE`（文档、审查、修复、回归、证据包制作与公开证据新分支上传已完成范围；不代表代码验收通过）。
2. **候选代码独立审查状态：** `PASS_WITH_GAPS`（B4 修复有效；FIX10 修复回调重复释放；剩余横向一致性差距与 B2 未决；未取得 ChatGPT 独立验收）。
3. **证据交付状态：** 以最终上传回执 `UPLOAD-RECEIPT.md` 及远端逐文件回读结果为准；FIX10 主包与 FIX09-R1 修复包交付至证据仓库新独立分支，不修改 main。
4. **生产准入状态：** `NOT_READY / BLOCKED`。
5. **尚未关闭的外部授权与业务裁决：**
   - B2 跨乡镇幂等冲突状态码/顺序业务裁决（`BUSINESS_DECISION_REQUIRED`）；
   - E-08-08 公司查处普通三违评分与生产配置值业务裁决、生产配置只读核验授权（`BUSINESS_DECISION_REQUIRED`）；
   - 生产迁移基线只读核验、受控迁移执行器、正式迁移发布与回滚审批（`BLOCKED`）；
   - 生产权威组织映射真实数据提供、核对与写入批准（`BLOCKED`）；
   - Docker/Compose 安装使用、镜像构建/密钥注入/窗口批准（`EXTERNAL_APPROVAL_REQUIRED`）；
   - 真实飞书测试应用/表/凭据与联调窗口批准（`NOT_TESTED`）；
   - 历史运维脚本直连 `safety_dashboard_dev`/5432 治理（`BLOCKED`）；
   - 生产发布授权（`BLOCKED / NOT_GRANTED`）。

**结论：代码通过、报告完成或证据上传均不等于生产 READY；生产状态保持 `NOT_READY / BLOCKED`。**