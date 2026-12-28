# Docker 隔离真实验证包（WP-D1）

状态：`EXTERNAL_BLOCKED`（2026-12-28 复核：本机 Windows 无 docker/podman/nerdctl，WSL 无已安装发行版；腾讯云生产主机 `82.156.23.157` 无 docker/podman/nerdctl，docker.service inactive；无可用隔离 Docker 主机）

## 已完成的准备
1. 可执行脚本：`docker-isolated-validation.sh`（由授权人员在隔离 Docker 主机执行，包含真实 build、compose config、启动 hse-backend/hse-outbox-worker、API 健康检查、重启、API/Worker DB 环境一致性比对、Worker 异常退出后 restart 检查、清理）。
2. 权威配置：候选仓库 `deploy/docker-compose.production.yml`、`deploy/Dockerfile.backend`、`deploy/.env.production.example`；FIX04 未修改这些文件。
3. 静态检查证据：沿用/复核上一轮 38 项静态检查（`F:\hse-production-readiness-integrated\evidence\wp-g\docker-static-check.log`），不得以静态检查代替真实运行结论。

## 执行前提（未满足即不得标 PASS）
- 独立的 Docker Engine / Compose v2 主机（禁止直接在生产腾讯云主机安装或启动容器）。
- 复制 `deploy/.env.production.example` 为隔离主机上的 `.env.production`，填写强随机 `POSTGRES_PASSWORD/JWT_SECRET/JWT_REFRESH_SECRET`、测试库名、测试 COS/飞书/微信配置；不得提交该文件。
- 单独准备 Worker 租约超时/重试/死信用例与原始 SQL/日志，作为真实运行证据一并回传。

## 执行
```bash
bash docker-isolated-validation.sh /path/to/hse-production-readiness-fix04
```
脚本输出必须整段保存为原始日志；任一 health/restart 检查失败即保持 `EXTERNAL_BLOCKED` 对应真实状态，不得伪造通过。

## 未验证项（诚实边界）
- 镜像真实构建未执行；API/Worker 容器真实启动、健康检查、重启、异常退出恢复均未执行。
- Worker 租约恢复、失败重试、死信/积压监控未做真实容器联调；仅代码/静态配置存在。