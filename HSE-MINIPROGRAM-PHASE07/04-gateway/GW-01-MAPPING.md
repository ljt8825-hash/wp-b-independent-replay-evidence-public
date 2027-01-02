# GW-01-MAPPING — 旧 `/api/mobile/*` → `/api/mobile/v1/*` 映射与隔离验证（WP05）

## 1. 结论与边界

- 当前新客户端已迁移：
  - 上传：`/api/mobile/upload` → **`/api/mobile/v1/attachments`**（UPL-02 修复，`request.ts`）。
  - 新附件读取：`/api/mobile/v1/attachments/:id/url`。
  - 其余业务接口仍使用旧字面量 `/api/mobile/<path>`，本地/生产依赖网关映射到 Express `/api/mobile/v1/<path>`。
- 本机无 `nginx.exe`；且禁止修改腾讯云生产 Nginx/TLS/域名/服务进程/配置。
- 本轮在本机启动 **Node HTTP 等效代理**（`127.0.0.1:5668` → `127.0.0.1:5667`，按拟议 Nginx 精确规则映射）完成 12/12 项验证（`LOCAL_EQUIVALENT_PROXY_TESTED`）。
- **真实 Nginx 验证状态：`NOT_RUN`**（未生成/加载/`nginx -t` 真实配置；本文件配置为建议稿，未应用到生产）。
- 安全边界：所有代理验证仅访问本地隔离 Express 与 PHASE07 测试库；未访问生产域名。

## 2. 旧/新路径逐条映射表（34 条，来源：基线 commit `c1f0b36` 全仓 TS/JS `/api/mobile/*` 字面量静态枚举）

统一规则：除以下精确路径外，`/api/mobile/<rest>` → `/api/mobile/v1/<rest>`（方法、query、body、Authorization 头保持不变）。

| # | 旧路径（前端调用） | 方法 | 新目标（Express） | 规则 | 说明/验证 |
|---|---|---|---|---|---|
| 1 | `/api/mobile/auth/login` | POST | `/api/mobile/auth/login` | R1 精确原样 | 登录；等效代理实测 GW-10 200 |
| 2 | `/api/mobile/auth/password` | POST | `/api/mobile/v1/account/password` | R2 精确改写 | 后端实际改密路由为 `account/password`；GW-16 空参数 400（命中后端校验） |
| 3 | `/api/mobile/upload` | POST | `/api/mobile/v1/attachments` | R3 精确改写 | 旧客户端兼容；GW-13 实测 201 + `attachmentId=5`（新客户端已直接走 v1） |
| 4 | `/api/mobile/photo` | GET | **无后端路由** | R5 不匹配/明确 404 | 历史非数字 file_token 读取；GW-15 返回 404 `GW_LEGACY_PHOTO_UNMAPPED`，需外部旧照片服务或 token 迁移（BLOCKED_EXTERNAL_DEPENDENCY） |
| 5 | `/api/mobile/assign` | POST | `/api/mobile/v1/assign` | R6 前缀改写 | 转派；7 页回归 REC-04 PASS |
| 6 | `/api/mobile/assign/complete` | POST | `/api/mobile/v1/assign/complete` | R6 | 任务完成；REC-05 PASS |
| 7 | `/api/mobile/dispatched` | GET | `/api/mobile/v1/dispatched` | R6 | 已派发列表；PHASE06 矩阵存在 |
| 8 | `/api/mobile/hazard/ai-fill` | POST | `/api/mobile/v1/hazard/ai-fill` | R6 | AI 识别；HFM-01 503（外部 AI 未配置） |
| 9 | `/api/mobile/hazard/assign` | POST | `/api/mobile/v1/hazard/assign` | R6 | 隐患指派；HRC-00 PASS |
| 10 | `/api/mobile/hazard/assignable` | GET | `/api/mobile/v1/hazard/assignable` | R6 | 候选人员 |
| 11 | `/api/mobile/hazard/detail` | GET | `/api/mobile/v1/hazard/detail` | R6 | 隐患详情；GW-18 经代理 200，HRC-01 PASS |
| 12 | `/api/mobile/hazard/list` | GET | `/api/mobile/v1/hazard/list` | R6 | 隐患列表 |
| 13 | `/api/mobile/hazard/rectify` | POST | `/api/mobile/v1/hazard/rectify` | R6 | 隐患整改；HRC-02/03 PASS |
| 14 | `/api/mobile/hazard/review` | POST | `/api/mobile/v1/hazard/review` | R6 | 隐患验收 |
| 15 | `/api/mobile/hazard/submit` | POST | `/api/mobile/v1/hazard/submit` | R6 | 隐患提交；GW-17 经代理 200 `record_id=5 hazardId=5`；HFM-07..13 PASS |
| 16 | `/api/mobile/hazard/todos` | GET | `/api/mobile/v1/hazard/todos` | R6 | 隐患待办 |
| 17 | `/api/mobile/inbox` | GET | `/api/mobile/v1/inbox` | R6 | 待办收件箱 |
| 18 | `/api/mobile/me` | GET | `/api/mobile/v1/me` | R6 | 个人信息（mobileV1Profile） |
| 19 | `/api/mobile/org/subordinates` | GET | `/api/mobile/v1/org/subordinates` | R6 | 下属人员；REC-01 PASS |
| 20 | `/api/mobile/patrol/attach` | POST | `/api/mobile/v1/patrol/attach` | R6 | 整改附件绑定；REC-02/03 PASS |
| 21 | `/api/mobile/patrol/meta` | GET | `/api/mobile/v1/patrol/meta` | R6 | 巡查元数据；GW-11 代理 200，CHK-01 PASS |
| 22 | `/api/mobile/patrol/records` | GET | `/api/mobile/v1/patrol/records` | R6 | 巡查记录/详情 |
| 23 | `/api/mobile/patrol/submit` | POST | `/api/mobile/v1/patrol/submit` | R6 | 巡查/三违提交；CHK-03/04、CFM-01 PASS |
| 24 | `/api/mobile/roster` | GET | `/api/mobile/v1/roster` | R6 | 花名册 |
| 25 | `/api/mobile/summary` | GET | `/api/mobile/v1/summary` | R6 | 首页统计；GW-12 代理 200，CHK-02 PASS |
| 26 | `/api/mobile/training/detail` | POST | `/api/mobile/v1/training/detail` | R6 | 培训详情；TON-02 404 PASS |
| 27 | `/api/mobile/training/inspect/candidates` | POST | `/api/mobile/v1/training/inspect/candidates` | R6 | 三检候选；TIN-01 PASS |
| 28 | `/api/mobile/training/list` | POST | `/api/mobile/v1/training/list` | R6 | 培训列表 |
| 29 | `/api/mobile/training/onboard/candidates` | POST | `/api/mobile/v1/training/onboard/candidates` | R6 | 入职培训候选；TON-01 PASS |
| 30 | `/api/mobile/training/onboard/submit` | POST | `/api/mobile/v1/training/onboard/submit` | R6 | 入职培训提交；TON-03/04 PASS |
| 31 | `/api/mobile/training/review` | POST | `/api/mobile/v1/training/review` | R6 | 培训审核 |
| 32 | `/api/mobile/training/submit` | POST | `/api/mobile/v1/training/submit` | R6 | 培训提交（三检等）；TIN-02 PASS |
| 33 | `/api/mobile/training/summary` | POST | `/api/mobile/v1/training/summary` | R6 | 培训汇总 |
| 34 | `/api/mobile/training/todos` | POST | `/api/mobile/v1/training/todos` | R6 | 培训待办 |

新客户端新增路径（不在旧表，必须原样转发）：
- `POST /api/mobile/v1/attachments`
- `GET /api/mobile/v1/attachments/:id/url`
- `POST /api/mobile/v1/activities`（后端已有，本轮用于附件绑定闭环验证）
- `GET /api/mobile/v1/attachments/legacy/:token/url`（后端返回 404 `LEGACY_ATTACHMENT_NOT_MIGRATED`，需迁移/旧服务）

## 3. 建议 Nginx 精确匹配规则（未应用，供运维评审）

完整片段见 `04-gateway/nginx-phase07-gw01.conf`。核心顺序：

1. `location = /api/mobile/auth/login` → 原样代理（R1）
2. `location = /api/mobile/auth/password` → 精确改写 `/api/mobile/v1/account/password`（R2）
3. `location = /api/mobile/upload` → 精确改写 `/api/mobile/v1/attachments`（R3，兼容旧客户端）
4. `location = /api/mobile/photo` → 建议显式 `return 404`（或运维确认旧照片服务地址后单独 `proxy_pass`，禁止落到 v1 造成误匹配）（R5）
5. `location ^~ /api/mobile/v1/` → 原样代理（R4，优先于前缀改写，防 `/v1/v1/` 二次改写）
6. `location ^~ /api/mobile/` → `rewrite ^/api/mobile/(.*)$ /api/mobile/v1/$1 break; proxy_pass ...;`（R6）
7. 其他 `/api/` 路径不纳入该规则，避免影响 PC/H5/其它移动接口。

已识别/规避的风险：
- **路径冲突/重复前缀**：若先写宽泛 `location /api/mobile/` 且带 `rewrite`，会把 `/api/mobile/v1/...` 二次改写为 `/v1/v1/...`；用 `location ^~ /api/mobile/v1/` + 精确 `location =` 规避。GW-19 实测 v1 路径 rule=R4 且 mapped 不含 `/v1/v1/`。
- **相似前缀**：`/api/mobile/v10/...` 不以 `/api/mobile/v1/` 开头（带斜杠），会命中 R6 变为 `/api/mobile/v1/v10/...` 并 404，不会误转发到有效业务；GW-20 实测 404。
- **认证边界**：仅改写路径，不剥离/注入 Authorization；GW-21 无 token 旧路径经代理仍 401。
- **`/api/mobile/auth/*` 其余路径**：若未来新增 auth 接口，精确列出；当前只列 login/password，其余落 R6 前需运维确认（建议显式 `location ^~ /api/mobile/auth/` 原样代理，避免 `/auth/xxx` 被改成 `/v1/auth/xxx`）。当前前端仅 login/password，故未作为已验证路径。
- **`/api/mobile/photo`**：不能简单套用 R6，因为 `/api/mobile/v1/photo` 也不存在；必须显式处理（本建议 `return 404`，外部依赖关闭前历史照片不可读）。

## 4. 本地隔离等效验证结果（LOCAL_EQUIVALENT_PROXY_TESTED）

证据：`04-gateway/gateway-proxy.log`、`04-gateway/gateway-proxy-results.json`（内含逐请求 `proxyLog` 映射记录）。

- 方式：Node HTTP server 监听 `127.0.0.1:5668`，按 R1–R6 精确路由转发至 `127.0.0.1:5667`（隔离 Express）+ `test_hse_phase07_mp_20270102`。
- 结果：**12/12 PASS**
  - GW-10 登录原样；GW-11 patrol/meta 前缀改写；GW-12 summary；GW-13 旧 upload → v1 attachments 201；GW-14 新 v1 URL；GW-15 旧 photo 明确 404；GW-16 auth/password → account/password 400 `INVALID_PASSWORD`；GW-17 旧 hazard/submit → v1 200 且顶层 `record_id/hazardId`；GW-18 旧 hazard/detail；GW-19 v1 不二次改写；GW-20 v10 防护；GW-21 认证边界 401。
- **未完成**：真实 Nginx 二进制不存在 → 没有 `nginx -t`、没有真实 worker 转发、没有 TLS/域名/生产入口验证；**不得把等效代理结果表述为真实 Nginx 已通过**。

## 5. 配置回滚说明

- 本任务未向任何服务器写入配置，无需回滚生产。
- 运维若在后续审批后应用该片段：回滚只需移除所加 `location` 块并 `nginx -t && nginx -s reload`；旧 `/api/mobile/*` 客户端将回到原有网关行为。
- 新客户端仅依赖 `/api/mobile/auth/login`（原样）与 `/api/mobile/v1/attachments`（已新路径），即使未启用全部 R6，新上传链路仍可工作；旧前缀业务页依赖 R6。
