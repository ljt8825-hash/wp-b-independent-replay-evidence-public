# LOCAL-DATABASE-ISOLATION — HSE-MINIPROGRAM-PHASE06

## 1. 已有 PostgreSQL 实例盘点

- 客户端：`D:\PostgreSQL\17\bin\psql.exe`，PostgreSQL **17.10**。
- 本机监听端口盘点：5432、55437、55438、55439、55440。
- 5432 上存在较多已有数据库（约 133 个，属用户/其他项目数据）；本轮明确不触碰 5432，不对其执行任何读写或 `pg_database_size` 等扫描操作。
- 55439 为专用隔离实例：数据目录 `F:/hse-preproduction-fix06/pgdata`，初始仅包含 `postgres` 与 `test_hse_t0b_e_schema_01` 两个既有库。

## 2. PHASE06 独立测试库

| 项目 | 值 |
|---|---|
| 实例地址 | `127.0.0.1:55439` |
| 测试库名 | `test_hse_phase06_mp_20270102` |
| 创建方式 | `CREATE DATABASE ... TEMPLATE template0 ENCODE UTF8` |
| 用户 | `postgres`（本地隔离实例） |
| 覆盖/重建既有库 | 否 |
| DROP/TRUNCATE | 否 |
| Schema 初始化 | 借用只读后端迁移工具 `run-migrations.cjs --up`，成功退出码 0 |
| 迁移账本 | `schema_migrations` 已生成，包含 000 基线及 001/005/006/007/008/009/010/011 |

说明：55439 初始两个既有库保持不变；PHASE06 只向新建的 `test_hse_phase06_mp_20270102` 写入测试夹具和本地 API 联调数据。

## 3. 测试夹具

由 `tools/seed-local-test-db.cjs` 写入并验证：

- `users`：`userId=2`，测试手机号 `13800060006`；
- `employee`：`empId=2`，员工编号 `P06TEST001`，姓名 `PHASE06测试员工`；
- `hse_org_unit`：`orgId=22`，编码 `P06-ORG-01`；
- `position`：`posId=24`，编码 `P06-POS-01`；
- `employee_assignment`；
- `wechat_user_bindings`：AppID `wx95fb0d2562b4e5a3`，active，`admin_manual`；
- 本地测试密码：`Phase06!Test#2027`（仅本地测试库使用，不属于生产凭据）。

日志：`01-environment/seed-test-db.log`。

## 4. 隔离证明

- 本地 Express 环境变量显式指定 `DB_HOST=127.0.0.1`、`DB_PORT=55439`、`DB_NAME=test_hse_phase06_mp_20270102`。
- 全部 API 联调请求只发往 `http://127.0.0.1:5667`，未访问生产域名，未使用生产数据库账号/Token/真实业务数据。
- 测试库为独立唯一命名库；验证结束后不删除、不清理，留作证据可复核。

## 5. 状态声明

- 是否真实连接本地测试 PostgreSQL：**是**（`LOCAL_API_TESTED`）。
- 是否接触生产 PostgreSQL：**否**。
- 是否修改既有数据库：**否**。
