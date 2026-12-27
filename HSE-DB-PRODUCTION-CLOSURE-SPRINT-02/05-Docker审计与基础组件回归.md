# 05｜D 线：Docker 预生产审计与基础组件回归

## 一、Dockerfile 静态审计（7 个文件全部 Node24）

脚本：`server/scripts/audit-dockerfiles.cjs`；证据：`evidence/docker-audit.json`。

| Dockerfile | Node 基础镜像 | Node24 | HEALTHCHECK | 非 root USER |
| --- | --- | --- | --- | --- |
| `Dockerfile` | `node:24-bookworm-slim` | 是 | 是 | 否（entrypoint 另行处理） |
| `Dockerfile.backend` | `node:24-alpine` | 是 | 否 | 否 |
| `Dockerfile.frontend.vben` | `node:24-slim` + `nginx:stable-alpine` | 是 | 否 | 否 |
| `deploy/Dockerfile.backend` | `node:24-slim` | 是 | 是 | 是（nodejs） |
| `deploy/Dockerfile.frontend` | `node:24-alpine` + `nginx:alpine` | 是 | 否 | 否 |
| `deploy/frontend/Dockerfile` | `node:24-alpine`（本轮由 22 修正） + `nginx:alpine` | 是 | 否 | 否 |
| `安全看板vben/scripts/deploy/Dockerfile` | `node:24-slim`（本轮由 22 修正） + `nginx:stable-alpine` | 是 | 否 | 否 |

## 二、容器运行环境核验

- `docker --version`、`podman --version`、`nerdctl --version` 均不可用；`C:\Program Files\Docker\Docker\Docker Desktop.exe` 不存在。
- 未连接任何腾讯云生产主机，未修改 Nginx、Cloudflare 或生产运行配置。
- 因此：**未构建任何真实镜像、未启动/停止/重启容器、未验证容器内 Worker 与 Outbox 恢复、未做容器应用版本回滚**。
- D 线状态：**`EXTERNAL_BLOCKED`**（缺少可用 Docker 隔离环境）。

## 三、基础组件回归结果（未重构）

| 套件 | 数据库 | 结果 |
| --- | --- | --- |
| `r04-t0b-int-fix01-e2e.test.js` | `test_r04_dualdeploy_preprod_01` | **7/7 通过** |
| `r04-t0b-pkg2-outbox-runtime.test.js` | `test_hse_t0b_pkg2_01` | **13/13 通过** |
| 新增飞书写入口治理单测 | 无数据库 | **3/3 通过** |
| T3 静态审计单测 | 无数据库 | **22/22 通过** |
| 全量 Jest（`jest.config.js`） | 本地单元 | **2651 总数 / 2647 通过 / 4 失败** |

全量 Jest 的 4 项失败与固定基线相同，均为历史既有失败，无新增失败：
1. `server/services/ai/aiCapabilityLayer.unit.test.js`：AI Prompt Registry 9 个模板引用应已注册
2. `server/services/ai/aiCapabilityLayer.unit.test.js`：GrokProvider 统一接口契约
3. `server/services/ruleEngine/__tests__/violationAdapter.unit.test.js`：公司/乡镇查处计分口径
4. `server/__tests__/hazard-edit-delete-boundary.unit.test.js`：review/close fail-closed 零写入

补充：全量 Jest 运行过程中自动改写了一个无关历史证据 JSON `docs/AI智能分析/HSE-LEGACY-HAZARD-SAFE-CLOSURE-FIX-09/evidence/fix09-unit-evidence.json`，提交前已用 `git checkout` 恢复，未纳入本轮候选提交。

## 四、结论

代码层面所有 Dockerfile 已对齐 Node24，但无真实容器构建与运行证据，不得把静态对齐等同于预生产容器验证通过。解除阻断需要经过授权的隔离 Docker 主机或具备 Docker 的预生产环境。