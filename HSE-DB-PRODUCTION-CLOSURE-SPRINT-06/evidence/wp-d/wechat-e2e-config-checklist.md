# WP-D · 微信真实登录与小程序端到端验证 · 配置清单与可复现步骤（缺测试凭据）

状态：`EXTERNAL_BLOCKED`（无真实微信服务端密钥/测试号凭据；未执行真实 code2session 登录；仅在 Sprint-05 用种子会话验证过页面运行，见 Sprint-05 `03-WP-C-小程序构建运行.md`，该结果**不**等于真实微信登录通过）

## 1. 环境探测（实测，见 `wechat-credential-probe.json`）

| 项 | 值 |
|---|---|
| 原始 D 盘小程序（只读，未改动） | `D:\WeChatProjects\miniprogram-1`（`appid: wx95fb0d2562b4e5a3`，`miniprogramRoot: miniprogram/`） |
| 候选仓库工作副本 | `miniprogram/`（同一 AppID；`miniprogram/utils/config.ts` 默认 `API_BASE='https://njbkxxhpt.cn'`） |
| 微信开发者工具 CLI | `C:\Program Files (x86)\Tencent\微信web开发者工具\cli.bat`（存在；Sprint-05 登录态 `islogin=true`） |
| 后端所需环境变量 | `WX_MINIPROGRAM_APPID`（默认 `wx95fb0d2562b4e5a3`）、`WX_MINIPROGRAM_SECRET`（或 `WX_MINIPROGRAM_APPSECRET`）—— **当前进程环境均未设置** |
| 缺失后果（已静态确认） | `wechatBindingService.createDefaultWxCode2Session` 在缺 secret 时抛 `ContractError(503, WECHAT_CONFIG_MISSING, '微信小程序服务端密钥未配置')` → `POST /api/wechat-auth/login` 恒 503 |

## 2. 认证/绑定链路（静态盘点）

- `POST /api/wechat-auth/login`（公开白名单）：body `{code}` → `jscode2session` 换 `openid/unionid` → `wechat_user_bindings` 查活跃绑定 →
  - 未绑定：返回 `{bound:false, bindTicket(5分钟), expiresIn:300}`；
  - 已绑定：active 校验 → 失败次数锁定（`MAX_FAILED_ATTEMPTS`）→ `resolveAuthenticatedEmployee` 员工身份链 → 绑定员工一致校验 → 签发 `accessToken/refreshToken` → 写 `sys_operation_log`(wechat_login) → `last_login_at`
- `POST /api/wechat-auth/bind`：`{bindTicket, username, password}` → 密码 bcrypt 校验 → 员工身份解析 → 事务内 `FOR UPDATE` 锁绑定 → 一微信一账号/一账号一微信校验（409）→ 插入/重新激活绑定 → 审计 `wechat_bind/wechat_rebind`
- `POST /api/wechat-auth/refresh`：旋转 refresh token，解绑/停用/员工不一致/早于绑定时间 一律 401/409/403
- `POST /api/wechat-auth/unbind`（需 JWT + 当前密码）：解绑并把当前 access/refresh jti 加入黑名单
- `POST /api/wechat-auth/admin/unbind`（`requireRole('admin','system_admin')`）
- 业务请求鉴权：`createMobileAuthGuard` 校验 JWT + 活跃绑定 + 员工身份；失败返回 401
- 小程序请求单入口：`miniprogram/miniprogram/api/client.ts` 仅允许 `/api/mobile/v1/*`（`EXPRESS_V1_PREFIX`）；旧 `/api/mobile/*`（非 v1）本地拒绝不发请求；附件固定 `/api/mobile/v1/attachments`；未发现直连 PG / 直连飞书 / `postgresql://` / `pg.Client`

## 3. 已具备的测试基础

- 单元：`server/__tests__/r03-closure-wechat-auth.unit.test.js`、`r03-wechat-binding.unit.test.js`（Mock code2session 注入，覆盖绑定/解绑/刷新/锁定/冒用等）
- PG 集成：`server/__tests__/sprint04-mobile-v1.pg.integration.test.js`（13 tests：401、/me、roster 范围、隐患/巡查/派发/培训/附件、跨部门拒绝、失效 token 等；本轮最终候选复跑结果见 `evidence/final/`）
- Sprint-05 页面自动化：开发者工具真实 preview 309873 bytes + 7 页面 + 失效 token 会话清理（种子会话，非真实微信登录）

## 4. 真实测试凭据需求（二选一）

A. **推荐：独立测试小程序 AppID**（企业主体下新建测试号/体验版，绑定独立测试 AppSecret 与独立测试域名），后端以 `WX_MINIPROGRAM_APPID=<test appid>`、`WX_MINIPROGRAM_SECRET=<test secret>`、`WECHAT_BIND_TICKET_SECRET`（如已配置）启动于隔离库（如 `test_sprint06_wx_01`，由迁移 001/010 + 测试 fixture 建表）。
B. 使用现有获授权的测试环境 AppID `wx95fb0d2562b4e5a3` 的**测试环境**密钥（不得在生产后端直接联调，不得将真实 openid 写入生产库）。

## 5. 端到端验证步骤（具备凭据后执行）

```bash
# 0) 隔离库 + 隔离后端（FEISHU_SYNC_ENABLED=false, ATTACHMENT_STORAGE_DRIVER=mock）
DB_NAME=test_sprint06_wx_01 R03_TEST_PG_DBNAME=test_sprint06_wx_01 ALLOW_INTEGRATION_TESTS=true \
WX_MINIPROGRAM_APPID=<test appid> WX_MINIPROGRAM_SECRET=<test secret> PORT=3106 NODE_ENV=development node app.js
# 1) 真机/开发者工具打开测试 AppID 小程序（独立副本，API_BASE 指向 http://<预发域名或 127.0.0.1:3106>，urlCheck:false）
#    点击登录 → wx.login 获取 code → POST /api/wechat-auth/login
curl -s -X POST http://127.0.0.1:3106/api/wechat-auth/login -H 'Content-Type: application/json' -d '{"code":"<真实code>"}'
# 2) 未绑定：拿 bindTicket → 绑定员工账号 → 验证 200 且返回 token + employee
curl -s -X POST http://127.0.0.1:3106/api/wechat-auth/bind -H 'Content-Type: application/json' -d '{"bindTicket":"<t>","username":"<u>","password":"<p>"}'
# 3) 业务：隐患提交/整改/复查、巡查提交、培训提交、附件上传下载（全部 /api/mobile/v1/*）
# 4) 负向：失效 token(401)、解绑后旧 token 401、跨部门访问 403(如 personnel/roster/attachment 越权)、未授权角色写接口 403
# 5) 抓包/服务日志核对：全部业务 URL 前缀 /api/mobile/v1/，0 条 /api/mobile/* 旧路径，0 条直连 PG/飞书
```

## 6. 验收清单（对应任务书 WP-D 1-10）

| # | 验证项 | 现状 |
|---|---|---|
| 1 | 原始 D 盘项目只读、未覆盖 | 通过（本轮未写入 `D:\WeChatProjects`） |
| 2 | 独立测试 AppID/授权测试环境配置 | 待外部提供 → EXTERNAL_BLOCKED |
| 3 | 微信登录、openid 获取、员工身份绑定、HSE 授权 | 单测通过；真实 code2session 未验证 |
| 4 | 员工/网格长/项目管理人员权限边界 | PG 集成 13/13（隔离库种子会话）通过；真实微信会话未验证 |
| 5 | 隐患、巡查、培训、附件核心流程 | PG 集成 + 单测通过；真机 E2E 未验证 |
| 6 | 失效 Token、解绑账号、跨部门、未授权操作 | 单测/PG 集成覆盖通过；真实环境未验证 |
| 7 | 所有业务请求经 `/api/mobile/v1/*` | 静态通过（client.ts 本地拒绝旧路径；Sprint-05 61 次请求实测 0 条旧路径） |
| 8 | 无直连 PG / 直写飞书 / 旧接口绕过 | 静态扫描小程序源码未发现 |
| 9 | 开发者工具、真机、接口日志记录 | Sprint-05 开发者工具 preview/页面自动化已存档；真机未做 |
| 10 | 仅内部人员使用 | 静态边界：无乡镇/政府/公众注册入口；真实 AppID 可见范围需在微信后台设为「企业内」体验版并记录 |

## 7. 解除条件

提供独立测试 AppID 的 `WX_MINIPROGRAM_SECRET`（受控注入，不入库）→ 在隔离后端上完成真实 `code2session` 登录/绑定/业务/负向全部用例并留存请求日志 → 更新为 `PASS`；当前保持 `EXTERNAL_BLOCKED`。