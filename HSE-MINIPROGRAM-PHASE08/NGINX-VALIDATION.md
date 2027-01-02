# NGINX-VALIDATION — PHASE08 WP04（GW-01）

## 1. 接口路径盘点

- PHASE07 前端枚举：**35 条** `/api/mobile/*` 路径（`logs/api-paths-phase07.txt`）
- PHASE08 前端枚举：**36 条**（`logs/api-paths-phase08.txt`）
- 差异：仅新增 `/api/mobile/v1/attachments/legacy/`（WP03 统一鉴权历史附件查询），其余 35 条原样保留，无删除。
- 静态映射分布：`{R6:30, R1:1, R2:1, R5:1, R4:3}`，所有路径命中 R1–R6，无未知规则。

## 2. 映射矩阵（评审稿）

评审稿：`reports/nginx-phase08-gw01.conf`（仅本地评审，未应用生产，未执行 `nginx -t`）。

| 规则 | 匹配 | 上游处理 | 说明 |
|---|---|---|---|
| R1 | `location = /api/mobile/auth/login` | 原样代理 `/api/mobile/auth/login` | 旧登录精确映射 |
| R2 | `location = /api/mobile/auth/password` | rewrite → `/api/mobile/v1/account/password` | 旧改密精确映射 |
| R3 | `location = /api/mobile/upload` | rewrite → `/api/mobile/v1/attachments` | 旧上传客户端兼容 |
| R4 | `location ^~ /api/mobile/v1/` | 原样透传 | 新 v1 全部路径含 `/attachments/legacy/:token/url`，防二次改写 |
| R5 | `location = /api/mobile/photo` | 明确返回 404 | 旧照片不并入 R6；客户端先走 v1 legacy 再回退旧同源接口 |
| R6 | `location ^~ /api/mobile/` | rewrite → `/api/mobile/v1/$rest` | 旧业务路径统一映射；精确规则 R1/R2/R3/R5 优先 |

- 所有 5 个 HSE `proxy_pass` 块显式 `proxy_set_header Authorization $http_authorization`，不新增或修改客户端认证方式。
- 评审稿仅使用占位 upstream `127.0.0.1:3000`，不包含生产域名/IP或对象存储预签名域名。
- 冲突防护：`^~ /api/mobile/v1/` 优先于 R6 旧前缀；`/api/mobile/v10/...` 不命中 v1 前缀；`/api/mobile/photo-extra` 不命中 R5 精确规则，按 R6 转发到 `/v1/photo-extra`（后端 404）。

## 3. 验证分级

| 层级 | 状态 | 结果/证据 |
|---|---|---|
| 静态配置检查 | **PASS** | `tools/phase08-gw-static.cjs` **15/15 PASS**，`logs/gateway-static.log`、`gateway-static-results.json` |
| 本地服务等效代理验证 | **PASS（非真实 Nginx）** | `tools/phase08-gw01-proxy-verify.cjs` 使用 Node HTTP 代理 `127.0.0.1:5669 → 5670` 模拟 R1–R6：**16/16 PASS**（GW-10..25），`logs/gateway-proxy.log`、`gateway-proxy-results.json` |
| 真实 Nginx 加载/`nginx -t` | **NOT_RUN** | 本机无 `nginx.exe`；未在真实 Nginx 执行，未操作生产网关 |

等效代理覆盖：旧登录 R1、旧巡查/summary R6、旧上传 R3、v1 附件 URL R4、旧照片精确 R5 返回 404、旧改密 R2、旧隐患提交/详情 R6、v1 不二次改写、v10 不误匹配、无 token 仍 401、legacy v1 经代理审核员 200、未迁移 404、photo-extra 走 R6。

## 4. 部署与回滚说明

- 本轮**未修改任何生产 Nginx/TLS/服务进程/配置/凭据**。
- 建议由运维在非生产评审环境执行语法检查与回放，通过后再按生产变更审批流程发布；不得直接用生产试验。
- 回滚：删除本轮新增 `location` 块并重载 Nginx 至变更前配置即可；不涉及数据变更。若 R5 404 与生产旧兼容服务冲突，应先由运维确认旧 `/api/mobile/photo?ft=` 的实际提供方，再决定 R5 是否保留/代理到旧上游（本轮不擅自改生产）。
- 后续若新增 `/api/mobile/auth/*` 路径，应同步增加精确映射，避免落入 R6 被改写到 `/v1/auth/*`。
