# 04 · WP-D 微信真实登录和小程序端到端验证

**最终状态：`EXTERNAL_BLOCKED`**（无微信小程序服务端密钥/WX 测试凭据；未执行真实 `code2session` 登录；未改动 D 盘原始小程序）
**分支**：`sprint06/wp-d`（HEAD=`3ba1763`，无代码改动）

## 1. 环境探测与只读核实

`evidence/wp-d/wechat-credential-probe.json`：
- 原始 D 盘项目：`D:\WeChatProjects\miniprogram-1`（只读，本轮未写入/未覆盖/未移动），`appid: wx95fb0d2562b4e5a3`，`miniprogramRoot: miniprogram/`。
- 候选仓库副本 `miniprogram/`（同 AppID；`API_BASE='https://njbkxxhpt.cn'`；`client.ts` 仅放行 `/api/mobile/v1/*`、本地拒绝旧 `/api/mobile/*`、附件固定 `/api/mobile/v1/attachments`）。
- 微信开发者工具 CLI `C:\Program Files (x86)\Tencent\微信web开发者工具\cli.bat` 存在。
- 后端所需 `WX_MINIPROGRAM_APPID`（默认 `wx95fb0d2562b4e5a3`）、`WX_MINIPROGRAM_SECRET`（或 `WX_MINIPROGRAM_APPSECRET`）**均未设置**；缺 secret 时 `wechatBindingService.createDefaultWxCode2Session` 抛 `ContractError(503, WECHAT_CONFIG_MISSING)`。

## 2. 静态链路盘点（`evidence/wp-d/wechat-e2e-config-checklist.md` 完整版）

- `POST /api/wechat-auth/login`（公开白名单）：`code` → `jscode2session` → `wechat_user_bindings` → 未绑定返回 `{bound:false, bindTicket(5分钟)}`；已绑定走员工身份链 + 失败次数锁定 + 签发 token。
- `POST /api/wechat-auth/bind`：`bindTicket + username + password` → bcrypt 校验 → 事务内 `FOR UPDATE` 锁绑定 → 一微信一账号/一账号一微信 409 校验 → 审计。
- `POST /api/wechat-auth/refresh`（旋转 token）、`POST /api/wechat-auth/unbind`（需 JWT + 当前密码，加入黑名单）、`POST /api/wechat-auth/admin/unbind`（admin/system_admin）。
- 业务鉴权 `createMobileAuthGuard`：JWT + 活跃绑定 + 员工身份。
- 小程序源码静态扫描：无直连 PG、无直写飞书、无旧 `/api/mobile/*` 绕过；请求统一经 `client.ts`。

## 3. 已有测试基础（非真实微信登录）

- 单元：`r03-closure-wechat-auth.unit.test.js`、`r03-wechat-binding.unit.test.js`、`identity-no-name-inference.unit.test.js` 在最终候选通过（`evidence/final/unit-attachment-identity-auth.json` 5 suites/71 tests）。
- PG 集成：`sprint04-mobile-v1.pg.integration.test.js` 在隔离库 `test_sprint04_mobile_01` **13/13 通过**（`evidence/final/pg-mobile-v1.json`）：401、/me、roster 范围、巡查/任务/隐患/培训全流程、附件授权、跨部门拒绝、幂等。
- Sprint-05 曾做开发者工具 preview 与 7 页面自动化（种子会话，非真实微信登录）——只作为历史参考，不等于真实登录 E2E。

## 4. 缺口与解除条件

- 未验证：真实 `code2session` 登录、真实 openid 获取与绑定、真实微信会话下员工/网格长/项目管理人员权限边界、隐患/巡查/培训/附件真机 E2E、失效 token/解绑/跨部门/未授权真实环境、真机运行与接口日志。
- 需提供：独立测试小程序 AppID + `WX_MINIPROGRAM_SECRET`（受控注入，不入库/不入证据），隔离后端 + 隔离库 `test_sprint06_wx_01`，按 `evidence/wp-d/wechat-e2e-config-checklist.md` §5 步骤执行并留存日志。
- 约束：小程序仅公司内部人员使用，不扩展为乡镇/政府/公众入口；不改 D 盘原始项目。

## 5. 证据

`evidence/wp-d/wechat-credential-probe.json`、`evidence/wp-d/wechat-e2e-config-checklist.md`、`evidence/final/pg-mobile-v1.json`、`evidence/final/unit-attachment-identity-auth.json`。