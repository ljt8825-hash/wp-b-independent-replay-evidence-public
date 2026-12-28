# WP-G：Docker 生产运行环境报告

## 一、静态配置检查结果

在集成分支 worktree 上运行 FIX02 提供的 Compose/Dockerfile/密钥一致性检查脚本，原始结果：`evidence/wp-g/docker-worker-healthcheck-check.json`、`docker-static-check.log`。

| 指标 | 结果 |
|---|---|
| 静态检查总数 | 38 |
| 通过 | 38 |
| 失败 | 0 |
| 覆盖 | API/Worker 独立服务、统一生产 Compose、健康检查、重启策略、密钥/环境变量校验、PG 连接配置、日志/资源限制、Worker 租约恢复配置、持久化/备份服务、Dockerfile Node 版本/非 root/健康检查、DB 密码同源等（以脚本检查项为准） |
| 容器运行时可用性 | `false`（`docker version` 失败） |
| Docker 运行时状态 | `EXTERNAL_BLOCKED` |

另运行 `server/scripts/audit-dockerfiles.cjs`：exit 2，`container_runtime_available=false`，输出标记 `EXTERNAL_BLOCKED`（`evidence/final/audit-dockerfiles.log`）。

## 二、真实 Docker 运行验证（未执行，EXTERNAL_BLOCKED）

- 本机：`docker`、`podman`、`nerdctl` 均不可用，无法构建镜像、启动容器、执行健康检查/重启/异常退出恢复演练。
- 腾讯云生产主机只读盘点：无 Docker、无 PostgreSQL 客户端/服务，Node v20.20.2（项目 Dockerfile 目标 Node 24）。
- 因此以下项目均为 `EXTERNAL_BLOCKED`：
  - 真实 `docker build`（API/Worker）；
  - `docker compose up` 启动、健康检查通过；
  - 容器重启策略、kill/异常退出、Worker 租约恢复；
  - 资源限制、日志、监控告警、数据持久化与备份容器联动；
  - API/Worker 独立容器真实联调。
- **静态检查 38/38 不能代替真实容器运行验证**；报告中不得将静态结果表述为 Docker 运行通过。

## 三、解除条件（需单独批准/准备）

1. 提供可运行 Docker 的隔离主机或 CI runner（不直接改动生产主机）；
2. 在隔离环境完成 API/Worker 镜像构建、Compose 启动、健康检查、重启/异常退出恢复、日志与资源限制验证；
3. 明确生产主机兼容方案（Node 版本、Docker 安装或非容器部署方案）后再申请生产变更授权；
4. 不得未经授权升级生产组件、修改生产 Nginx/systemd。

## 四、结论

- 静态配置：`CODE_COMPLETE` + 静态检查 38/38 PASS。
- 真实 Docker 运行：`EXTERNAL_BLOCKED`。
- 生产门禁：`PRODUCTION_NOT_READY`。