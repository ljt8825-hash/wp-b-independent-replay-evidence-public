# LOCAL-ENVIRONMENT-INVENTORY — HSE-MINIPROGRAM-PHASE06

## 1. 执行主机与工具链

| 项目 | 实测结果 |
|---|---|
| 主机系统 | Windows 10.0.26300（用户本地 Windows 11 主机） |
| Node.js | v22.23.2 |
| npm | 10.9.8 |
| PostgreSQL 客户端 | `D:\PostgreSQL\17\bin\psql.exe`，版本 17.10 |
| 微信开发者工具 | 本机已安装，CLI：`C:\Program Files (x86)\Tencent\微信web开发者工具\cli.bat` |
| 小程序 AppID（仅读取） | `wx95fb0d2562b4e5a3` |
| 微信开发者工具自动化端口 | `9421`（PHASE06，避免占用旧 9420） |
| 候选仓库工作树 | `G:\hse-dashboard\.worktrees\miniprogram-1-phase06` |
| 后端借用目录（只读，不修改） | `F:\hse-preproduction-fix06\worktrees\code-fix06\server` |
| 基线/原始小程序目录 | `D:\WeChatProjects\miniprogram-1`（只读保护） |

## 2. 固定代码基线核验

| 项目 | 实测值 |
|---|---|
| 候选分支 | `integration/hse-miniprogram-phase06-verification` |
| HEAD | `93c17cf3b4ba1840acc652300923ebd4462d6ae0` |
| Parent | `5db505ec796e44a2f49af3671bdf1082c3622834` |
| Tree | `ef0e46948edd7c2c5027f4d3a833297c0ddfe53d` |
| PHASE05 基线 | `d9fa33683c79cb12107918f2866720ee27499a28` |
| main | `c1f0b36cb635515dd904c7c980cb72efa3f8a60b` |
| PHASE06 工作区 | 干净（无未提交变更，本轮仅在独立 worktree 中运行验证） |
| PHASE05 候选工作树 | `feature/hse-miniprogram-native-ui-ux` @ `93c17cf3b4ba1840acc652300923ebd4462d6ae0`，未改写 |

说明：PHASE05 候选 worktree 是独立本地 Git 仓库，保持只读。PHASE06 新 worktree 由 `git worktree add -b integration/hse-miniprogram-phase06-verification ... 93c17cf...` 创建；本轮未在候选分支提交源码修改。

## 3. 本地隔离环境结论

- 本地 PostgreSQL 17.10 存在多个监听端口；盘点后使用专用隔离实例端口 **55439**，未触碰 5432 等多个已有数据库实例。
- 在 55439 中创建独立测试库 **`test_hse_phase06_mp_20270102`**，使用 `TEMPLATE template0 ENCODE UTF8`，未 DROP/TRUNCATE/覆盖任何已有数据库。
- 使用只读借用的后端迁移工具初始化完整 Schema（000 基线 + 001/005/006/007/008/009/010/011），迁移成功退出码 0，生成 `schema_migrations` 账本。
- 使用测试夹具脚本写入专用测试账号/组织/员工/岗位/微信绑定；测试账号手机号 `13800060006`，本地测试密码 `Phase06!Test#2027`，`userId=2`、`empId=2`、`orgId=22`、`posId=24`、`appid=wx95fb0d2562b4e5a3`。
- 成功启动本地隔离 Express：`127.0.0.1:5667`，PID `50168`，连接 `127.0.0.1:55439/test_hse_phase06_mp_20270102`，`NODE_ENV=development`，`ATTACHMENT_STORAGE_DRIVER=mock`；关闭 scheduler/health-check/outbox/飞书/WPS 同步及前端托管。`/api/health` 返回 200 ok。
- 本地 Express 启动日志存在非阻断提示：`PYTHON_PATH` 未设置导致智能导入不可用；`ATTACHMENT_STORAGE_DRIVER=local` 不被当前后端支持，已改用仅本地测试进程的 `mock` 驱动；均不影响本轮移动端路由验证。
- 原始小程序目录 `D:\WeChatProjects\miniprogram-1` 已完成开始前 157 文件 SHA256 基线，完成后复核 157 文件且 `diff_lines=0`（`IDENTICAL`）。

## 4. 证据文件

- `01-environment/ORIGINAL-BASELINE-SHA256-BEFORE.txt`
- `01-environment/ORIGINAL-BASELINE-SHA256-AFTER.txt`
- `01-environment/ORIGINAL-PROTECTION-COMPARISON.txt`
- `01-environment/seed-test-db.log`
- `01-environment/express-local.out.log`
- `01-environment/express-local.err.log`
- `01-environment/express-local.pid`
- `01-environment/express-local-firstrun.out.log` / `.err.log`
- `tools/seed-local-test-db.cjs`
- `tools/run-local-express.cjs`

## 5. 生产边界声明

本轮未连接生产数据库、未访问生产域名 `https://njbkxxhpt.cn`、未修改腾讯云服务器/Nginx/TLS/生产进程、未发布体验版或正式版、未合并 main、未推送业务仓库远端。
