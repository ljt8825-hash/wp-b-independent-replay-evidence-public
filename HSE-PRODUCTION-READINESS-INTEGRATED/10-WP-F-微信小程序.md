# WP-F：微信小程序报告

## 一、现有项目盘点与复用边界

- 仓库内已有完整小程序源码 `miniprogram/miniprogram/`（TS 页面、`api/client.ts`、`api/mobileV1.ts`、`utils/request.ts`、`utils/session.ts`、`utils/idempotency.ts` 等）；本轮未从零重建。
- D 盘原始小程序 `D:\WeChatProjects\miniprogram-1` 存在，只读盘点：
  - 文件数 157，总大小 1,329,792 字节；
  - 最新 mtime `2026-12-08T18:46:46+08:00`，最早 `2026-11-11T09:03:04+08:00`；
  - 本轮**未修改、未覆盖、未复制覆盖原始项目**（统计见 `evidence/wp-f/d-drive-miniprogram-inventory.json`）。

## 二、接口与页面调用盘点（干净检出）

- `server/scripts/audit-miniprogram-mobile-calls.cjs`（本轮升级）结果：`evidence/final/audit-miniprogram-mobile-calls.json`，exit 0：
  - Express `/api/mobile/v1/*` 路由 35 条；
  - 小程序调用到的不同 v1 路径 33 个，**全部在 Express 路由中匹配**；
  - 旧 `/api/mobile/*` 非 v1 调用行数 **0**；
  - `v1_paths_unmatched: []`，`cutover_ready: true`（仅小程序静态路由契约）。
- 另新增单测 `sprint07-integration-mobile-call-audit.unit.test.js` 固话覆盖断言。

## 三、身份/登录/绑定/权限能力

- 微信登录 `/api/wechat-auth/login` 调 `jscode2session`；缺 `WX_MINIPROGRAM_SECRET`/`APPSECRET` 时 503 fail-closed。
- 绑定：`wechat_user_bindings`，一微信一账号/一账号一微信 409；refresh 旋转；unbind 需当前密码与 jti 黑名单。
- 身份权限：移动端 v1 真实 PG 测试 13/13 覆盖登录态/部门范围/角色/越权拒绝；微信 Mock 测试（`r04-t4-miniprogram-mock-wx.unit.test.js`）与全量 Jest 通过。
- 统一 Express API/PG 读写：小程序静态路由契约覆盖 33 条 v1 路径（me/menus/roster/patrol/hazard/training/task/attachment 等）。

## 四、真实登录与真机验证（未执行）

- 无测试微信 AppID/Secret，未进行真实 `wx.login` + `jscode2session` 联调，未在真机或微信开发者工具验证页面、表单、附件上传、查询与权限。
- 真实微信登录与真机清单见参考文档 `reference/HSE-SPRINT07-WP-E-COS-WECHAT-READINESS.md`。
- 未修改生产微信配置，未覆盖 D 盘原始小程序。

## 五、结论

- 代码/静态接口契约/隔离验证：`CODE_COMPLETE`（小程序侧 v1 调用与后端路由契约通过）。
- 真实微信登录/真机：`EXTERNAL_BLOCKED`。
- 生产门禁：`PRODUCTION_NOT_READY`。