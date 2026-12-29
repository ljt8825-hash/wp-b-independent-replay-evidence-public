# WP-B 完整 PostgreSQL Schema 基线报告

结论：**PASS_WITH_GAPS**。空库可重复初始化并通过结构核验；46 项真实 PG 测试已重新执行，结果 **41 通过 / 5 失败**，失败原因已归类，其中部分为测试夹具/旧口径与现行权威映射规则的冲突，未修改业务代码与测试期望。

## 1. 可重复初始化机制
新增 `server/db/bootstrap-test-schema.cjs`：
- 仅面向显式隔离测试库，复用 WP-A fail-closed 门控与连接后身份核验。
- 账本表 `test_schema_bootstrap` 记录每个基线步骤名称、SHA256、状态与执行时间；重复执行识别 `already_applied`；`--verify` 核验结构。
- 初始化顺序：
  1. B001 `server/sql/file_records_base.sql`（补齐 `file_records`，解决 `unified_schema.sql` 执行缺少 `file_records` 的前置问题）
  2. B002 `server/sql/auth_schema.sql`
  3. B003 `server/sql/sys_operation_log.sql`（现行 `user_id/description` 模型）
  4. B004 `server/sql/hse_employee_master_v59_migration.sql`
  5. B005 `server/sql/test_baseline_compat.sql`（测试库专用兼容列与测试专用权威映射视图）
  6. 子进程执行 `server/db/migrations/run-migrations.cjs --up`（001 核心/外部记录表）
- 说明：`sql/unified_schema.sql` 中 `sys_operation_log` 为旧字段模型，与现行运行时/`server/sql/sys_operation_log.sql` 冲突，因此不作为测试基线的一步；`file_records` 定义已拆分前置。该差异需在后续统一迁移治理中处理。

## 2. 结构核验结果
空库 `test_hse_baseline` 首次 bootstrap：exit 0；`verify.ok=true`，18/18 表、15/15 列、4/4 索引，无缺失项（日志 `logs/bootstrap-baseline-fresh.log`）。
重复执行：五个步骤全部 `already_applied`，exit 0（日志 `logs/bootstrap-baseline-repeat.log`）。
`test_hse_wpc` 同样从空库 bootstrap 通过（日志 `logs/bootstrap-wpc.log`）。
Schema 初始化的关键 SHA256 已写入账本并由 `--verify` 校验，可追溯。

## 3. 测试专用兼容与权威映射视图
- `server/sql/test_baseline_compat.sql` 仅测试库使用，不进入生产迁移：
  - `employee.department`、`employee.roster_department`、`users.employee_id` 兼容列及两个索引（r03/r04 旧夹具使用；v59 主模型未改）。
  - 只读视图 `public.test_employee_township_mapping`：由测试员工 `department` 按 `^[一-龥]{2,8}(镇|乡)` 提取乡镇作为权威映射，满足 `orgMapping.js` 列契约（`employee_id,township_code,project_code,grid_code,org_unit_id,valid_from,valid_to,employment_status,review_status,record_status`），仅 `approved/active/在职`。
  - `r03PgSetup.js` 在测试环境显式设置 `R04_ORG_MAPPING_TABLE=public.test_employee_township_mapping`，未设置时不隐式猜测。
- 该视图是**隔离测试夹具**，不是生产组织的真实映射口径；不得据此认为生产已具备权威映射数据。

## 4. 46 项真实 PG 测试重跑
命令：`npx jest --config jest.r03-pg.config.js --runInBand`
环境：`ALLOW_INTEGRATION_TESTS=true`、`NODE_ENV=test`、`DB_HOST=127.0.0.1`、`DB_PORT=55432`、`DB_USER=postgres`、`DB_NAME=DB_DATABASE=R03_TEST_PG_DBNAME=test_hse_baseline`、`R03_TEST_PG_HOST=127.0.0.1`、`R03_TEST_PG_PORT=55432`、占位密码，无真实密钥。
结果：`5 suites，4 failed / 1 passed；46 tests，5 failed / 41 passed`，日志 `logs/jest-r03-pg-baseline.log`。

### 失败分类（均为 FAIL，未跳过、未改测试期望）
1. `r03Closure` 五类活动管理员提交：测试使用 `users.department=安环管理部` 与默认员工部门 `青山镇片区`，却期望按 `town=测试镇` 成功（201），现行权威映射只得到 `青山镇`，返回 403。属于旧测试夹具假设与“所有角色一律取权威映射”规则冲突。
2. `r03Fix01` 幂等冲突含不同乡镇：同用户同键改 `town=外坪乡`，测试期望 `409 CLIENT_REQUEST_ID_CONFLICT`，现行流程先做乡镇范围校验返回 403 `TOWN_SCOPE_FORBIDDEN`。属于校验顺序与测试期望冲突，需要业务/测试口径裁定。
3. `r03Core` 附件同事务：测试用户部门 `测试镇片区`、员工默认部门 `运营一部`，期望 `测试镇`；映射视图按员工部门无法解析为测试镇，返回 403。属于旧夹具用用户部门推断乡镇与现行员工权威映射冲突。
4. `r03Fix02` PG-A1 异常部门：测试将员工部门改为 `片区`/`../青山镇`/`123` 等期望映射失效；当前视图这些值不匹配格式应无行，但附件授权仍出现允许（测试期望 false 实得 true）。需继续核查附件授权对无映射/异常部门的具体处理路径。
5. `r03Fix02` PG-A2：全局/非全局审核乡镇边界用例抛 `无权访问该附件`（403），需继续核对测试夹具员工部门/审核权限与附件授权解析路径。

上述失败不通过修改业务规则或放宽断言消除，保留为待排查/待裁决事项。