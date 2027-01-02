# LOCAL-SERVICE-STARTUP-PLAN — HSE-MINIPROGRAM-PHASE07（WP01）

## 1. 目标与前提

仅在用户本机启动隔离 Express，连接唯一新建测试库 `127.0.0.1:55439/test_hse_phase07_mp_20270102`，供 WP02/WP03/WP04 的真实本地 API 联调与自动化测试使用。禁止连接生产域名、生产 PG 或生产对象存储。

前置条件（已实测满足）：
- 后端只读借用目录存在且干净：`F:\hse-preproduction-fix06\worktrees\code-fix06\server` @ `96f939f4...`
- 本机 `D:\PostgreSQL\17\bin\psql.exe` 可用，55439 测试实例在线
- Node v22.23.2 / npm 10.9.8
- PHASE07 新库已迁移（`migrate-test-db.log`：000–011 applied）
- PHASE07 合成夹具已写入（`seed-test-db.log`：userId=1/empId=1/orgId=21/posId=23/appid=wx95fb0d2562b4e5a3）

## 2. 启动步骤（实际执行）

1. **新建测试库（只建一次，唯一命名）**
   - 库名：`test_hse_phase07_mp_20270102`
   - `CREATE DATABASE test_hse_phase07_mp_20270102 TEMPLATE template0 ENCODING 'UTF8'`
2. **执行迁移**
   - 在工作目录外的只读后端目录，以环境变量指定 `DB_HOST=127.0.0.1 DB_PORT=55439 DB_USER=postgres DB_NAME=test_hse_phase07_mp_20270102`，运行 `server\db\migrations\run-migrations.cjs --up`；日志 `01-environment/migrate-test-db.log`，退出码 0。
3. **写入 PHASE07 合成夹具**
   - `node G:\hse-dashboard\HSE-MINIPROGRAM-PHASE07\tools\seed-local-test-db.cjs`；日志 `01-environment/seed-test-db.log`。
4. **启动隔离 Express**
   - `node G:\hse-dashboard\HSE-MINIPROGRAM-PHASE07\tools\run-local-express.cjs`
   - 绑定 `127.0.0.1:5667`（非 0.0.0.0，不暴露局域网）
   - `NODE_ENV=development`
   - 环境变量关闭：`SCHEDULER_ENABLED=false`、`HEALTH_CHECK_ENABLED=false`、Outbox worker/飞书/WPS 同步关闭、`SERVE_DIST=false`（不托管 dist）
   - 附件存储：`ATTACHMENT_STORAGE_DRIVER=mock`，本地上传/附件目录指向 `01-environment/local-runtime/`
   - 输出日志：`01-environment/express-local.out.log` / `express-local.err.log`；PID 写入 `01-environment/express-local.pid`
5. **健康检查**
   - `GET http://127.0.0.1:5667/api/health` → HTTP 200，`data.status=ok`，`environment=development`。
   - 实测时间线：2027-01-02 17:34:00 启动成功；17:51 仍 200；测试完成后停止。

## 3. 停止步骤（实际执行）

1. 停止 Express 子进程 PID 46392 与启动器 PID 49444（`Stop-Process -Id ... -Force`，仅这两个已确认命令行对应的本地进程）。
2. 复查 `http://127.0.0.1:5667/api/health` → 连接被拒绝（不可达）。
3. 证据：`01-environment/express-local-stop.log`。测试库保留、不清理。

## 4. 未启动/未覆盖的服务

- 未启动/未配置真实对象存储（Mock 驱动 `mock-cos.local`）。
- 未配置真实飞书/WPS/短信/AI Provider；未连接生产 Outbox/Worker。
- 未启动 Nginx（本机无 `nginx.exe`）；GW-01 使用 `tools/phase07-gw01-proxy-verify.cjs` 的 Node 等效代理在 `127.0.0.1:5668` 临时验证，测试结束自动关闭。
- 未发布微信体验版/正式版；仅微信开发者工具模拟器自动化（端口 9422）。

## 5. 重放命令（供独立复核）

```powershell
# 1) 契约单测（无需 Express）
$env:NODE_PATH='G:\hse-dashboard\.worktrees\mp-uiux-tools\node_modules'
node G:\hse-dashboard\HSE-MINIPROGRAM-PHASE07\tools\phase07-contract.test.cjs `
  G:\hse-dashboard\.worktrees\miniprogram-1-phase07 `
  G:\hse-dashboard\HSE-MINIPROGRAM-PHASE07\02-contracts\contract-unit-results.json

# 2) 需先启动隔离 Express 后执行；严禁改指向生产
node G:\hse-dashboard\HSE-MINIPROGRAM-PHASE07\tools\phase07-api-integration.cjs

# 3) GW-01 等效代理（需 Express 运行中）
node G:\hse-dashboard\HSE-MINIPROGRAM-PHASE07\tools\phase07-gw01-proxy-verify.cjs

# 4) 静态审计
node G:\hse-dashboard\HSE-MINIPROGRAM-PHASE07\tools\phase07-regression-audit.cjs
```

模拟器自动化（devtools CLI `open` + `auto --auto-port 9422` 后）：
- `tools/phase06-render-26.cjs`（26 页渲染截图）
- `tools/phase06-interactions-26.cjs`（26 页 85 项交互）
- `tools/fix01-verify-9421.cjs`（FIX01 27 项；脚本内端口已改为 9422；**须在重置后的干净会话运行**，避免前一脚本桩残留导致 C-07 假失败）

## 6. 操作边界记录

- 未修改任何后端源码、未修改生产配置、未连接生产、未部署、未推送业务代码、未合并 main。
- 所有测试命令工作目录与输出均在本机 G 盘证据目录或 PHASE07 worktree。
