# WP-B r03-pg 五项失败逐项闭环报告

结论：**4/5 已闭环，1 项保留 BUSINESS_DECISION_REQUIRED**。  
修复后：**5 suites, 1 failed；46 tests, 45 passed / 1 failed**（唯一失败 B2）。日志 `logs/jest-r03-pg.log`。基线为 41 PASS / 5 FAIL。

## B1 乡镇管理员五类活动提交 403
- 根因：测试夹具 `r03Closure` 用 `users.department=安环管理部`、员工默认部门 `青山镇片区`，却提交 `town=测试镇`。现行 `activityService.resolveServerActivityFields` 对所有角色统一取 `orgMapping` 员工权威映射，不采信 `users.department`，故映射为青山镇而拒绝测试镇（403）。
- 判定：**测试夹具错误**，业务规则本身正确（权威映射唯一来源）。
- 修复：仅修改测试夹具 `r03Closure.integration.test.js`，为该管理员创建员工时显式指定 `测试镇片区`，使权威映射与测试预期乡镇一致；未改生产授权逻辑、未改断言。
- 修复前：FAIL 403；修复后：PASS。

## B2 跨乡镇幂等冲突 403 vs 测试期望 409
- 根因：`createActivityWithOutbox` 先按 `client_request_id` 查重，`assertReplayMatches` 先校验提交人归属（非本人直接 409，无跨用户信息泄露），再调用 `resolveServerActivityFields` 做权威乡镇/权限校验，最后比较请求指纹。同用户同键但把 `town` 改成跨乡镇值 `外坪乡` 时，乡镇范围校验先抛 `403 TOWN_SCOPE_FORBIDDEN`，测试期望 `409 CLIENT_REQUEST_ID_CONFLICT`。
- 安全分析：当前顺序对越权请求先拒绝，不泄露既有记录字段；跨用户探测在归属检查即返回统一 409，不泄露组织/内容。若把冲突判断提前到权限/范围校验前，可能对越权请求暴露“幂等键已存在/内容指纹不一致”的信息，需谨慎。
- 业务规则分析：这是“同键不同内容冲突判定”与“跨乡镇授权拒绝”的优先级规则冲突，非夹具错误。
- 可选方案：
  1. 保持当前安全优先顺序：将测试期望调整为跨乡镇 403（需业务/测试负责人批准，本轮未做）；
  2. 对“同提交人同键”仅比较非授权字段指纹并返回 409，再在重放/新建时做范围校验（需安全评审是否构成侧信道及是否改变既有业务规则）；
  3. 维持现状：跨乡镇 override 返回 403，其他同键冲突返回 409，并更新契约说明。
- 结论：**BUSINESS_DECISION_REQUIRED**，未直接改 403 为 409，未改测试期望，保留唯一 FAIL。

## B3 附件同事务测试失败
- 根因：`r03Core` 用 `users.department=测试镇片区`、员工 `eA/eB/eC` 默认部门 `运营一部`，而权威映射按员工部门解析，无法得到测试镇，导致业务提交 403，附件同事务用例未进入后续绑定/回滚断言。
- 判定：**测试夹具错误**。
- 修复：仅修改 `r03Core.integration.test.js` 夹具，为 `eA/eB/eC` 显式指定 `测试镇片区`；未改业务事务/附件绑定实现、未改断言。
- 修复前：FAIL 403；修复后：PASS（附件与业务同事务、失败无孤立/越权断言恢复通过）。

## B4 异常部门导致附件授权结果与预期不符（重点安全事项）
- 根因：`services/attachmentService.js` 的 `employee_induction` 分支在解析目标员工权威乡镇映射之前，就对“本人”和“全局审核角色（持 activity:review）”直接 `return true`。当员工 `department` 为异常值且测试映射视图无行时，本人/全局仍被放行，形成**组织映射缺失时的默认放行缺陷**；`users.department` 不参与该分支回退，未发现通过 `users.department` 回退绕过，但存在本人/全局路径绕过映射校验的 IDOR 风险面。
- 判定：**业务代码安全缺陷**（非夹具错误）。
- 修复（独立候选分支 `fix/fix09-remediation-audit`）：在 `employee_induction` 分支先执行 `resolveMappedTownStrict(db, bizId, mappingResolver)`；无有效映射直接 `return false`，然后才允许本人、全局审核（仍需 activity:review 权限）、非全局同乡镇审核。保持默认拒绝，未扩大任何角色权限。
- 回归：`__tests__/fix02-induction-and-st.unit.test.js` 15/15 PASS；新增/对齐测试夹具后 `__tests__/r03-attachments.unit.test.js`、`__tests__/fix01-attachment-authz.unit.test.js` 共 40/40 PASS；真实 PG `r03Fix02.integration.test.js` PASS（含 PG-A1 异常部门全部拒绝）。
- 修复前：PG-A1 FAIL（异常部门本人/管理员被放行）；修复后：PASS。

## B5 全局/非全局审核附件乡镇边界失败
- 根因：`r03Fix02` 中非全局审核者 `uRevQs` 的夹具 `employeeId:null`，却期望按 `users.department=青山镇片区` 允许同镇访问。现行严格规则要求非全局审核者必须通过 `users.employee_id -> 员工权威映射` 解析乡镇；空 `employee_id` 应 fail-closed，不能回退到部门文字。
- 判定：**测试夹具错误**（与现行权威映射规则不一致）；不是业务规则缺陷，不能为通过而放宽非全局审核或关闭附件权限校验。
- 修复：仅修改 `r03Fix02.integration.test.js` 夹具，创建青山镇员工并将审核者 `employeeId` 绑定到该员工（`department=青山镇片区`）；未改角色权限/授权服务/断言。
- 修复前：FAIL 403 `无权访问该附件`；修复后：PASS；全局审核 `adminFull` 权限边界断言保持一致，未扩大到普通乡镇角色。

## 修复文件
- `server/services/attachmentService.js`（B4 fail-closed 修复）
- `server/__tests__/r03-pg/r03Closure.integration.test.js`、`r03Core.integration.test.js`、`r03Fix02.integration.test.js`（B1/B3/B5 夹具）
- `server/__tests__/fix01-attachment-authz.unit.test.js`、`r03-attachments.unit.test.js`（补齐映射夹具，未改断言）