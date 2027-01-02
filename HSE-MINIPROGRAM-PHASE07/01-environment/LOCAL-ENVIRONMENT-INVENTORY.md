# LOCAL-ENVIRONMENT-INVENTORY — HSE-MINIPROGRAM-PHASE07（WP01）

- 盘点日期：2027-01-02（Asia/Shanghai）
- 执行环境：用户本地 Windows 电脑（完全访问模式，本地隔离测试）
- 生产环境：**未连接、未修改、未读取**；未访问 `https://njbkxxhpt.cn`，未使用任何生产账号/Token/数据库/对象存储。

## 1. 主机与工具链

| 项目 | 实测结果 | 证据 |
|---|---|---|
| 操作系统 | Windows NT 10.0.26300.0（Windows 11 风格版本号） | 系统信息 |
| Node.js | v22.23.2 | 命令行实测 |
| npm | 10.9.8 | 命令行实测 |
| PostgreSQL 客户端/服务 | `D:\PostgreSQL\17\bin\psql.exe`，服务端版本 **17.10** | `db-final-context.log` |
| Nginx | **本机未安装 `nginx.exe`** | `Get-Command nginx` 无结果；GW-01 真实 Nginx 验证为 `NOT_RUN` |
| adb / Android 设备 | **本机无 `adb.exe`，无可用真机** | `Get-Command adb` 无结果；WP06 真机状态 `NOT_RUN` |
| 微信开发者工具 CLI | `C:\Program Files (x86)\Tencent\微信web开发者工具\cli.bat` | 用于 26 页渲染、交互、FIX01 模拟器验证 |
| 小程序 AppID | `wx95fb0d2562b4e5a3`（未修改） | `project.config.json`、静态审计 ST-08 |
| 模拟器基础库 | `2.32.3`（项目 `libVersion`） | `project.config.json` |
| 开发者工具自动化端口 | `127.0.0.1:9422`（PHASE07 新会话；PHASE06 遗留 9421 未被本任务复用） | 自动化日志 |

## 2. 代码仓库与固定基线

| 项目 | 实测结果 |
|---|---|
| 主项目目录 | `G:\hse-dashboard` |
| PHASE05 候选 worktree | `G:\hse-dashboard\.worktrees\miniprogram-1-native-uiux` |
| PHASE05 分支 | `feature/hse-miniprogram-native-ui-ux` |
| PHASE05/PHASE06 固定 HEAD | `93c17cf3b4ba1840acc652300923ebd4462d6ae0` |
| Parent | `5db505ec796e44a2f49af3671bdf1082c3622834` |
| Tree | `ef0e46948edd7c2c5027f4d3a833297c0ddfe53d` |
| PHASE05 基线提交 | `d9fa33683c79cb12107918f2866720ee27499a28`（存在） |
| PHASE06 worktree | `G:\hse-dashboard\.worktrees\miniprogram-1-phase06`，分支 `integration/hse-miniprogram-phase06-verification`，HEAD 与固定基线一致，工作区干净 |
| PHASE07 新 worktree | `G:\hse-dashboard\.worktrees\miniprogram-1-phase07` |
| PHASE07 新分支 | `integration/hse-miniprogram-phase07-release-closure` |
| PHASE07 创建时 HEAD/Parent/Tree | 与 PHASE06 固定基线一致、工作区干净（`f3c9382` 提交前核验与静态审计 ST-04/ST-05 只读保护确认） |
| 原始 D 盘目录 | `D:\WeChatProjects\miniprogram-1`（只读，157 文件，前后 SHA256 逐文件一致） |
| 原始基线 worktree | `G:\hse-dashboard\.worktrees\miniprogram-1-baseline` @ `c1f0b36cb635515dd904c7c980cb72efa3f8a60b`（用于 127 项不变量口径对比） |

PHASE06 证据目录 `G:\hse-dashboard\HSE-MINIPROGRAM-PHASE06` 与公开仓库历史证据均保留只读，未修改。

## 3. 本地后端与隔离运行条件

| 项目 | 实测结果 |
|---|---|
| 本地 Express 后端源码（只读借用） | `F:\hse-preproduction-fix06\worktrees\code-fix06\server`，分支 `integration/hse-preproduction-fix06-release-hardening` @ `96f939f4e598bf52a2ceb89a0d7a7889a1358d1c`，无 remote，工作区干净 |
| 后端源码是否被修改 | **否**（静态审计 ST-13 实测 clean） |
| 隔离启动脚本 | `G:\hse-dashboard\HSE-MINIPROGRAM-PHASE07\tools\run-local-express.cjs` |
| 本地监听 | `127.0.0.1:5667`（仅回环，`NODE_ENV=development`） |
| 健康检查 | `GET http://127.0.0.1:5667/api/health` → HTTP 200 `status=ok`（启动后多次实测；停机后不可达） |
| 进程 | launcher PID 49444，Express 子进程 PID 46392；测试结束后已停止并记录 `express-local-stop.log` |
| 附件存储驱动 | `ATTACHMENT_STORAGE_DRIVER=mock`（预签名 URL host=`mock-cos.local`，**非真实对象存储**） |
| 生产服务/配置 | 未触碰（无生产 URL、无生产 PG 连接、无腾讯云/Nginx/TLS/域名/进程/凭据操作） |
| 关闭的本地任务 | scheduler / health-check / outbox / 飞书 / WPS / SERVE_DIST 通过启动器环境变量关闭；启动日志中健康检查/定时调度显示未启用 |

启动日志与证据：
- `01-environment/express-local.out.log`
- `01-environment/express-local.err.log`（仅有非阻断的智能导入 PYTHON_PATH 提示）
- `01-environment/express-local.pid`
- `01-environment/express-local-stop.log`
- `01-environment/migrate-test-db.log`
- `01-environment/seed-test-db.log`

## 4. 端口与进程终态

- 本地测试结束后：`127.0.0.1:5667` 已停止监听（连接被拒绝）；`test_hse_phase07_mp_20270102` 库保留，不清理、不删除。
- 未停止、未触碰其他端口上的已有 PostgreSQL 实例或用户其他数据库。
- 微信开发者工具 PHASE07 项目已 `cli close` 关闭自动化会话。

## 5. 本地可用性结论

- 本地具备真实隔离 Express + 独立 PostgreSQL 测试库条件（WP02 A 级真实本地 API 联调可执行）。
- 本地没有 Nginx、没有 adb/真机、没有隔离对象存储凭据 → 对应项分别为 `NOT_RUN` / `BLOCKED_EXTERNAL_DEPENDENCY`，未以模拟结果冒充。
