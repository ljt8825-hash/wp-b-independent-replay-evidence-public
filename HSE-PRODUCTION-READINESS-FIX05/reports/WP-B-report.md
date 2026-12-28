# WP-B 报告：小程序接口契约审计 v4 与业务参数修复（FIX05）

状态：**PASS（3 套件 27/27；真实仓库审计 0 violations / 0 warnings / 0 unresolved / cutover_ready=true）**。

## 1. 代码修改（提交 `fix05/wp-b` @ `f2efa32b98d8222b22f3603d9f9a81a358501fdd`）
- `server/scripts/audit-miniprogram-mobile-calls.cjs`：schema 升级 `hse.miniprogram-mobile-contract-audit.v4`。
- `server/services/mobileV1OpsService.js`：业务参数消费修复。
- `server/__tests__/sprint07-fix05-miniprogram-contract-audit.unit.test.js`（新增）。
- `server/__tests__/sprint07-integration-mobile-call-audit.unit.test.js`（更新到 v4 断言，未降低原断言）。

## 2. B1 动态路径参数
- 新增真实客户端表达式解析：顶层字符串拼接/模板字符串 `${...}`、`encodeURIComponent/encodeURI/String/Number/Boolean/trim` 包裹、标识符、对象属性/多级属性、`API_BASE +` 前缀、多段动态路径。
- 动态段生成 `:name` 与 `dynamic_params[]`（`name/expression/normalized_expression/status/kind/route_segment_index`）；无法静态确定的整段或表达式生成 `:__UNRESOLVED_n` + `dynamic_unresolved=true` + `unresolved_expressions`，审计产生 `DYNAMIC_UNRESOLVED:<expr>`，不得默认 PASS。
- 真实仓库验证：`miniprogram/miniprogram/utils/request.ts:412` 的 `API_BASE + '/api/mobile/v1/attachments/' + id + '/url'` → pathname `/api/mobile/v1/attachments/:id/url`，`dynamic_param_mapping` 追踪 `id` → Express `:id` → handler 读取 → Service `getAttachmentDownloadUrl(attachmentId)` 消费 = true。

## 3. B2 服务端参数真实消费追踪
- 追踪 `req.params / req.body / req.query` → handler 解析 → Service 调用 → 最终业务消费；输出每路由 `service_fields_declared/consumed/unconsumed`、`handler_forwarding`（passthrough/object_literal/forwarded_keys/overwritten/handler_arg_evaluated）、`path_param_trace`（handler_read/passed_to_service/service_consumed/service_function/service_param）与 calls 的 `matched/mismatches/parameter_warnings`。
- 新 mismatch 覆盖：`DYNAMIC_UNRESOLVED:*`、路径参数名不一致（客户端/Express）、`path_param_not_consumed`、`path_param_not_passed_to_service`、`path_param_service_not_consumed`、`handler_parameter_dropped`、`handler_parameter_overwritten`、`service_parameter_not_consumed`、`unused_body_parameter` 等。

## 4. B3 hazard/review 业务语义修复
- 修复前：客户端发送 `action`，服务端 `reviewHazard` 读取 `result/review_result`，导致审核动作未真实生效（仅触发参数告警）。
- 修复后：`const action = String(payload.action || payload.result || payload.review_result || '').trim();` 以 `action` 为唯一首选契约，同时向后兼容旧字段 `result/review_result`（属于同一审核动作语义的别名，不改变规则）；仍保留权限 `HAZARD_REVIEW_FORBIDDEN`、状态仅 `待验收`、退回原因必填校验，审核 SQL 未改。
- 业务语义（PASS/拒绝/退回词映射）由 6 个真实 `reviewHazard` 测试覆盖：`action=pass` 优先旧 result、reject 无原因拒绝、reject 带原因成功、旧 result 兼容、状态守卫、权限守卫。
- 同步补齐的客户端参数消费：`hazardAiFill.image` 长度校验（>8MB 413 `IMAGE_TOO_LARGE`，未配置仍 503）、`submitPatrol` 存储 `violation_sex/violation_age/violation_job`、`submitHazard` 使用 `hazard_date || find_time` 与 `ai_raw`、`listTraining` 支持 `kind/status` 过滤（未知枚举 400）、`trainingDetail/reviewTraining` 校验 `kind` 匹配（400 `TRAINING_KIND_MISMATCH`）。
- 未发现需要标 `BUSINESS_CONFIRMATION_REQUIRED` 的 hazard/review 规则变更；未删除客户端参数、未忽略告警。

## 5. B4 cutover_ready 门禁
`cutover_ready = legacy.length === 0 && v1Calls.length > 0 && callMappings.every(m => m.matched) && unresolvedBusinessIssues.length === 0`。以下任一情况阻断：HTTP 方法不匹配、路由未挂载/挂载链缺失、动态路径无法解析、参数无法追踪、业务参数未消费、关键业务参数不一致、handler/Service 无法确认、认证/角色权限未确认、未解决业务语义风险。普通无害告警单独列示于 `parameter_warnings`，当前为 0。

## 6. 真实仓库审计最终结果（集成分支 HEAD）
命令：`node .\scripts\audit-miniprogram-mobile-calls.cjs --json`，exit=0；输出 `evidence/wp-e/audit-integration-final.json`：
- schema `hse.miniprogram-mobile-contract-audit.v4`
- Express v1 路由 35；接口映射 35；小程序 v1 调用 56；未匹配调用 0；legacy 非 v1 调用 0
- `contract_violations` 0；`parameter_warnings` 0；`unresolved_business_issues` 0
- **`cutover_ready=true`**
包含：全量接口映射表（`interface_mapping`）、客户端动态参数映射（`dynamic_params/dynamic_param_mapping`）、服务端参数消费映射（`service_fields_consumed/handler_forwarding/path_param_trace`）、业务参数差异、未解决风险（空）。

## 7. 测试证据
- 命令：`node node_modules\jest\bin\jest.js __tests__\sprint07-fix05-miniprogram-contract-audit.unit.test.js __tests__\sprint07-fix04-miniprogram-contract-audit.unit.test.js __tests__\sprint07-integration-mobile-call-audit.unit.test.js --runInBand --no-cache`
- 结果：Test Suites 3 passed/3；Tests 27 passed/27；exit=0。
- 证据：`evidence/wp-e/layer1-2-contract-jest.log`；修复前失败/差异证据保留于 `evidence/wp-b/existing-audit-tests-before-update.log`、`evidence/wp-b/audit-before-fix.json`、`evidence/wp-b/audit-after-service-fix.json`（0 violations / 0 warnings / 0 unresolved / cutover true，35 routes / 56 calls）。
- 新增测试覆盖：动态路径模板字符串/encodeURIComponent/多段动态路径/对象属性、参数名不一致、路径参数未消费/未进入 Service、handler 丢弃/覆盖、Service 未消费、action/result 不一致阻断、DYNAMIC_UNRESOLVED、真实仓库全量审计；真实 reviewHazard 业务语义 6 例。

## 8. 边界
仅本地代码与隔离测试；未推送 HSE 业务代码、未改 main/PR#7、未改登录/JWT 核心架构和业务权限语义。
