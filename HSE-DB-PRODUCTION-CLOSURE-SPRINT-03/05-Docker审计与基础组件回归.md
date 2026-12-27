# D 线：Docker 预生产审计与基础组件回归

## 状态

**EXTERNAL_BLOCKED**。本机没有可用容器运行时（`docker`/`podman`/`nerdctl` 均不存在，Docker Desktop 未安装），未执行真实镜像构建、容器启动/停止/重启、健康检查、Worker 容器独立运行、容器重启后 Outbox 续处理、PG 备份恢复到新隔离库、应用版本回滚。没有伪造容器结果。

## Dockerfile 静态审计

- 命令：`node server/scripts/audit-dockerfiles.cjs --root <wt> --out evidence/dockerfiles-inventory.json`
- 退出码：2（EXTERNAL_BLOCKED）
- 结果：7 个 Dockerfile，`node24_all=true`；`container_build_executed=false`、`container_run_executed=false`、`status=EXTERNAL_BLOCKED`。
- Sprint-02 已修正的辅助 Dockerfile（`deploy/frontend/Dockerfile`、`安全看板vben/scripts/deploy/Dockerfile`）Node24 保持有效。
- 证据：`evidence/dockerfiles-inventory.json`。

## 基础组件回归

本轮未重构 PG、Outbox、Worker 基础组件，只做回归：

| 回归项 | 结果 | 数据库 | 证据 |
| --- | --- | --- | --- |
| E2E 双部署链路（PG 保存、Outbox、Worker、飞书 Mock、事务回滚等） | 7/7 通过 | `test_r04_dualdeploy_preprod_01` | `evidence/sprint03-e2e.summary.json` |
| Outbox Worker 运行时（租约/并发/幂等/重试/死信/PG 不可用拒绝虚假成功等） | 13/13 通过 | `test_hse_t0b_pkg2_01` | `evidence/sprint03-outbox-runtime.summary.json` |
| T3 静态审计单测 | 22/22 通过 | 不需要 PG | `evidence/t3-unit.log` |

说明：两项集成回归在提交前工作树执行；提交 `c28057a...` 仅改动旧 Cloudflare adapter、迁移脚本、审计脚本与测试快照，不涉及上述 PG/Outbox/Worker 运行时路径。

## 仍需环境条件

1. 经用户授权的隔离 Docker 主机或本机容器运行时（不得使用腾讯云生产主机试验）。
2. Node24 镜像构建上下文、依赖安装、环境变量与密钥注入、非 root 运行用户检查。
3. Express 镜像构建、容器启动、PG 连接与健康检查。
4. Worker 容器独立启动、`--once` 执行、异常退出恢复、Outbox 租约重试与容器重启后续处理。
5. PG 备份到隔离实例、恢复到新隔离库并验证；应用镜像版本回滚验证。
6. 输出完整镜像版本、构建日志、容器日志、健康检查与恢复记录。