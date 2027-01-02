# LOCAL-DATABASE-ISOLATION — HSE-MINIPROGRAM-PHASE07（WP01）

## 1. 隔离结论

| 检查项 | 实测结果 |
|---|---|
| PostgreSQL 服务端版本 | 17.10 |
| 本机已有监听端口（盘点时） | 5432、55437、55438、55439、55440 |
| 本任务使用的端口 | **仅 127.0.0.1:55439**，通过 `DB_HOST/DB_PORT/DB_USER/DB_NAME` 显式传入 |
| 本任务使用的测试库 | **`test_hse_phase07_mp_20270102`**（唯一新建，`TEMPLATE template0 ENCODING 'UTF8'`） |
| 55439 原有数据库 | `postgres`、`template0`、`template1`、`test_hse_phase06_mp_20270102`、`test_hse_t0b_e_schema_01` —— **全部保留，未 DROP/TRUNCATE/覆盖/重建** |
| 是否连接 5432 或生产数据库 | **否**；所有 psql/迁移/Express/测试脚本均显式指向 `127.0.0.1:55439` 的 `test_hse_phase07_mp_20270102` |
| 迁移方式 | 只读借用后端迁移工具 `F:\hse-preproduction-fix06\worktrees\code-fix06\server\db\migrations\run-migrations.cjs --up`，只写入 PHASE07 新库 |
| 迁移结果 | 000/001/005/006/007/008/009/010/011 全部 `applied`（退出码 0，见 `migrate-test-db.log`） |
| 测试数据 | 仅 PHASE07 合成夹具：`phase07_test_admin`、员工编号 `P07TEST001`、组织编码 `P07-ORG-01`、岗位编码 `P07-POS-01`、手机号 `13800070007`、`userId=1/empId=1/orgId=21/posId=23`、`appid=wx95fb0d2562b4e5a3`；不含真实员工/真实业务数据 |
| 测试账号口令 | 仅本地合成测试口令（非生产、非真实账号），仅在本地夹具脚本/运行脚本中使用；不在本报告中记录明文 |

## 2. 数据库目标核验（每次运行均校验）

- 夹具脚本与 API 联调脚本启动时执行：`SELECT current_database(), inet_server_addr(), inet_server_port(), version()`。
- 实测输出：
  - `test_hse_phase07_mp_20270102 | 127.0.0.1/32 | 55439 | PostgreSQL 17.10`
  - `db-final-context.log` 记录最终库列表：`postgres`、`test_hse_phase06_mp_20270102`、`test_hse_phase07_mp_20270102`、`test_hse_t0b_e_schema_01`（模板库未列出非模板过滤项；原有库未变）。
- Express 启动器日志首行：`[launcher] start ... db=test_hse_phase07_mp_20270102`，并显式注入 `DB_HOST=127.0.0.1`、`DB_PORT=55439`、`DB_NAME=test_hse_phase07_mp_20270102`、`DB_PASSWORD=LocalOnly...`（本地合成）、`ATTACHMENT_STORAGE_DRIVER=mock`。

## 3. 测试后数据与清理策略

- 未对任何已有库执行 DROP / TRUNCATE / DELETE / 重建。
- 新库 `test_hse_phase07_mp_20270102` 保留在 55439，供 ChatGPT 独立复核；未清理。
- 本地 Express 已停止（PID 46392/49444，`express-local-stop.log`），停机后 5667 不可达。
- 原始 D 盘小程序目录未改动，SHA256 前后 157/157 文件逐项一致。

## 4. 隔离风险与边界声明

- 本机 PostgreSQL 55439 是用户本地测试实例，除 PHASE07 新库外还承载 PHASE06 等历史测试库；本任务未连接/修改它们，仅在同一实例中新建唯一命名库。
- 本地 `ATTACHMENT_STORAGE_DRIVER=mock` 将对象写入本地 mock 存储并返回 `mock-cos.local` 预签名地址，**不是真实对象存储，也未使用生产对象存储桶**。
- 没有执行任何 `https://njbkxxhpt.cn` 或腾讯云南北向生产请求。
