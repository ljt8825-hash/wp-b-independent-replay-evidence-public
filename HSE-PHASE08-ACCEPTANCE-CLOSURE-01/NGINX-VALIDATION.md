# NGINX-VALIDATION — HSE-PHASE08-ACCEPTANCE-CLOSURE-01

## 1. 结论

- **静态配置检查：PASS（15/15，exit 0）**
- **本地 Node 等效反向代理验证：PASS（16/16，exit 0）**（仅监听 `127.0.0.1:5669 -> 127.0.0.1:5670`）
- **真实 Nginx 验证：NOT_RUN / EXTERNAL_DEPENDENCY**
- 未操作生产网关，未将评审稿应用到任何服务器，未执行真实 `nginx -t`。

## 2. 静态检查（真实执行）

命令：`node <EV>/tools/phase08-gw-static.cjs`；退出码 0；结果 **15/15 PASS**；日志 `logs/phase08-gw-static.log`，结果 JSON `logs/gateway-static-results.json`。

覆盖要点：

- 前端枚举路径 36 条（PHASE07 35 条 + 新增 `/api/mobile/v1/attachments/legacy/` 1 条），原有 35 条无删除；所有 `/api/mobile/*` 路径命中 R1–R6，无未知规则（分布：R1=1、R2=1、R4=3、R5=1、R6=30）。
- 映射规则：R1 exact login 原样代理；R2 exact password → `/api/mobile/v1/account/password`；R3 exact upload → `/api/mobile/v1/attachments`；R4 `^~` `/api/mobile/v1/` 原样透传（含 legacy v1）；R5 exact `/api/mobile/photo`；R6 `^~` 旧业务前缀 rewrite → `/api/mobile/v1/`。
- 冲突防护：`/api/mobile/photo-extra` 不误命中 R5，按 R6 → `/api/mobile/v1/photo-extra`；`/api/mobile/v10/...` 不命中 `/api/mobile/v1/` 前缀。
- 认证头范围：所有 HSE 上游 proxy 块显式转发 Authorization（5/5）；未新增/未修改客户端认证；预签名对象存储域名不在 Nginx 转发链内。
- 评审稿未包含真实生产域名/IP 或对象存储预签名域名；声明未应用生产且真实 Nginx 验证为 `NOT_RUN`。

注：PHASE08 历史记录中前端旧路径基线为 35 条（含 PHASE07 已迁 v1 的路径），其中包含原有 34 条 `/api/mobile/*` 业务/基础接口及 1 条新增辅助路径；本轮按前端实际枚举 36 条做全覆盖校验。

## 3. 本地等效代理验证（真实执行，但不是真实 Nginx）

命令：`node <EV>/tools/phase08-gw01-proxy-verify.cjs`；退出码 0；结果 **16/16 PASS**；日志 `logs/phase08-gw01-proxy-verify.log`，结果 JSON `logs/gateway-proxy-results.json`。

覆盖要点：按拟议 Nginx 精确规则重写/透传路由；验证旧路径经代理可到新 v1；登录/认证 401 不绕过；R4 新路径不被二次改写；legacy v1 经 R4 原样转发并返回预签名 URL；代理将 Authorization 仅转发至上游 HSE 后端；未迁移 legacy 返回 404 `LEGACY_ATTACHMENT_NOT_MIGRATED`；`photo-extra` / `v10` 路径冲突防护正确。

该结果仅证明代理规则在 Node HTTP 等效实现下行为符合评审稿，**不等同于真实 Nginx 语法、模块（如 `rewrite`/`proxy_pass`/`location ^~`）、TLS、请求头大小写/重载行为验证**。

## 4. 未验证项与发布建议

- 真实 Nginx `nginx -t`、配置重载、实际上游连接、旧 CF Worker 兼容层联动：**NOT_RUN / EXTERNAL_DEPENDENCY**。
- 生产发布前必须在非生产 Nginx 环境按 `reports/nginx-phase08-gw01.conf` 评审稿验证 R1–R6、Authorization 转发、legacy v1 / 旧 photo 路由及冲突防护，并经运维审批后才可修改生产网关；本轮未操作生产网关。
