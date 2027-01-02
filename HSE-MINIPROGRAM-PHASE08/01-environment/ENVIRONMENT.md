# ENVIRONMENT — PHASE08 隔离与基线记录

## 本机工具链（实测）

- OS：Windows（本机执行环境）
- Node：v22.23.2
- npm：10.9.8
- PostgreSQL 客户端/本机实例：psql 17.10，隔离端口 127.0.0.1:55439
- 小程序 worktree：`G:\hse-dashboard\.worktrees\miniprogram-1-phase08`
- 后端 worktree：`G:\hse-dashboard\.worktrees\server-phase08-binding`

## 隔离对象

- 隔离测试库：`test_hse_phase08_mp_20270102`（新建唯一库；原有 `postgres`、PHASE06、PHASE07 测试库均保留未动）
- 迁移：000–011 全部 applied（`logs/migrate-test-db.log`）
- 隔离 Express：`127.0.0.1:5670`，由 `tools/run-local-express.cjs` 启动；`ATTACHMENT_STORAGE_DRIVER=mock`，mock 存储 host `mock-cos.local`，调度/Outbox/飞书/WPS 关闭
- 隔离 Express 已停止：`port 5670 open=False`（停止记录写入 `logs/express-stop.log`）
- 隔离测试账号：admin / hse_manager / viewer 三角色均为本地合成夹具（手机号 13800080001/2/3，工号 P08ADMIN/P08REVIEW/P08VIEWER）；无生产账号/Token/数据

## 未访问/未修改

- 未访问腾讯云生产 PostgreSQL、生产网关、生产对象存储、生产账号、真实业务数据
- 未修改 AppID `wx95fb0d2562b4e5a3`
- 原始小程序目录 `D:\WeChatProjects\miniprogram-1`：未写入；157 文件 SHA256 与 PHASE07 最终清单一致
- PHASE05/PHASE06/PHASE07 只读基线 worktree 保持干净

## 微信开发者工具自动化

- CLI：`C:\Program Files (x86)\Tencent\微信web开发者工具\cli.bat`
- 成功对 PHASE08 项目执行 open + `auto --auto-port 9422`，端口监听成功
- 但 automator `currentPage/screenshot` 等调用返回 `timeout waiting for automator response`；桌面截屏诊断确认 Windows 处于锁屏界面，前台渲染不可用
- 因此 26 页渲染、85 项交互、FIX01 本轮标记 NOT_RUN；诊断证据 `logs/devtools-diagnostic.png`、`logs/render-26.log`、`logs/render-26.retry1.log`
