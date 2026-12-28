# WP-C：小程序 Express 接口真实契约审计修复

## 结论

- 状态：`PASS_WITH_GAPS`（硬契约：方法/路径/挂载链/业务 handler/参数位置与必填字段全部匹配，`cutover_ready=true`；有 9 组“客户端多传而服务端未读取”参数告警需业务确认，其中 `hazard/review` 的 `action` 属真实行为差异风险）。
- 分支：`sprint07-fix04/wp-c`
- 提交：`7fdd40b62fa1c2314b5a762e473f48c280b33a21`（Tree `624d05c120287b22542041ee729f091f8ad68dc9`，Parent `f36962902c336a5821af90995058b80a94b1e6a0`）。
- 修改文件：
  - `server/scripts/audit-miniprogram-mobile-calls.cjs`（重写为真实接口契约审计 v3）
  - `server/__tests__/sprint07-fix04-miniprogram-contract-audit.unit.test.js`（新增 10 个反例测试）
  - `server/__tests__/sprint07-integration-mobile-call-audit.unit.test.js`（更新至新 schema/字段，未降低断言）

## 审计升级内容

1. **客户端调用解析**：解析 `apiGet/apiPost/mobileApi*/request` 及 `wx.uploadFile/wx.request`，抽取 HTTP method、路径、query keys、body keys/结构、multipart、path 参数、变量路径/query 构造。
2. **Express 路由解析**：解析 `server/app.js` 的 `/api/mobile/v1` 与 `/api` authMiddleware 挂载顺序、`mobileV1.js` 的 `mobileAuthGuard`、子路由挂载、handler 中实际调用的业务 Service/DB query、认证/权限标记。
3. **契约核验项**：
   - HTTP method 不一致（`method_mismatch`）
   - 路径未注册（`path_not_registered`）
   - 路由存在但未正确挂载（`route_not_mounted`）
   - 路由存在但无实际业务 handler（`no_business_handler`）
   - 认证链缺失（`auth_chain_missing`）
   - 参数位置不一致（`parameter_location_mismatch`：GET 带 body、POST 用 query、body 未读取、multipart 文件必填等）
   - 参数名称不一致（`parameter_name_mismatch`）
   - 变量路径/未知动态路径不得误判覆盖；同路径多 HTTP 方法分别核对。
   - 客户端多传但服务端业务未读取的字段归为 `parameter_warnings`，完整列出，不隐藏。

## 实际仓库审计结果（集成候选复跑）

- 证据：`evidence/wp-c/audit.json`、`audit.exit.txt`、`interface-mapping.md`、`interface-mapping.csv`；集成候选复跑结果副本：`evidence/final/miniprogram-contract-audit.{json,log,exit.txt}`。
- 结果：**35 条 Express v1 路由、56 个 v1 调用、33 个 distinct 路径、0 条非 v1 调用、0 条 contract violations、9 组 parameter warnings、`cutover_ready=true`，exit=0**。
- `evidence/wp-c/interface-mapping.md/.csv` 为完整客户端调用 ↔ Express 路由 ↔ Service 映射表。

## 反例测试证据

- 测试：`sprint07-fix04-miniprogram-contract-audit.unit.test.js`（10 项：小程序 GET 但 Express 仅 POST、POST 但仅 GET、路径一致参数位置不同、路由存在但未挂载、路由存在但无业务处理、未知动态路径、同路径多 HTTP 方法分别核对、auth 链缺失、body 参数名全不匹配等）。
- 旧测试同步更新后断言未降低。
- 结果：**2 suites / 11 tests 全部通过，exit=0**：`evidence/wp-c/contract-audit-jest.{json,log}`、`.exit.txt`（另在 `evidence/final/full-jest.*` 随全量复验）。

## 9 组参数告警（真实残余风险，须业务确认）

主要由客户端多传字段/字段命名与服务端读取不一致构成，不阻止 HTTP 方法/路径/挂载/业务处理匹配，但可能意味着对应字段被服务端忽略：

1. `hazard/review`：小程序发送 `action`，服务端读取 `result`/`review_result` —— **真实行为差异，可能导致审核动作不生效，建议上线前修复服务端兼容或统一小程序字段**。
2. `patrol/submit`：`violation_sex` / `violation_age` / `violation_job` 客户端发送但服务端 Service 未读取（需确认是否应落库）。
3. `hazard/submit`：`find_time` / `ai_raw` 未被服务端读取（需确认是否应落库）。
4. 培训相关调用：`kind` / `status` 客户端发送但当前 Service 未读取（需确认是否有意忽略）。
（完整字段级清单见 `interface-mapping.md/.csv` 与 `audit.json` 的 `parameter_warnings`。）

本轮未擅自改业务服务代码，也未删除任何小程序调用或排除未匹配接口来制造通过结果；上述差异作为生产上线风险保留，需业务/后端确认后再决定是否补充兼容修复。