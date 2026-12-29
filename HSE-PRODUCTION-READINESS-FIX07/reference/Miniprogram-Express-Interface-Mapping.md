# 小程序 ↔ Express v1 全量接口映射表（FIX05 审计 v4 最终结果）

- schema: `hse.miniprogram-mobile-contract-audit.v4`
- Express v1 路由: 35；接口映射: 35；小程序 v1 调用: 56
- contract_violations: 0；parameter_warnings: 0；unresolved_business_issues: 0；legacy_calls: 0；unmatched_calls: 0
- **cutover_ready: true**

## 1. 路由契约映射（全部 35 条）

| # | Method | Path | 挂载 | 业务Handler | 认证链 | 权限码 | Service调用 | 路径参数追踪 | Service已消费业务字段 | 小程序调用数 |
|---|---|---|---|---|---|---|---|---|---|---|
| 1 | POST | `/api/mobile/v1/account/password` | true | true | app:/api:authMiddleware → app:/api/mobile/v1 -> routes/mobileV1 → mobileV1:mobileAuthGuard | - | mobileV1OpsService.changePassword, changePassword | - | - | 1 |
| 2 | POST | `/api/mobile/v1/activities` | true | true | app:/api:authMiddleware → app:/api/mobile/v1 -> routes/mobileV1 → mobileV1:mobileAuthGuard | hse:mobile:activity:submit-monthly, hse:mobile:activity:submit-town | getPermissionsForRole, hasAnyPermission, createActivityWithOutbox | - | actor, dbPool, input | 0 |
| 3 | POST | `/api/mobile/v1/assign` | true | true | app:/api:authMiddleware → app:/api/mobile/v1 -> routes/mobileV1 → mobileV1:mobileAuthGuard | - | mobileV1OpsService.createTask | - | assignee_code, assignee_id, assignee_name, clientRequestId, client_request_id, deadline, employee_code, note, patrol_record_id, record_id, town | 1 |
| 4 | POST | `/api/mobile/v1/assign/complete` | true | true | app:/api:authMiddleware → app:/api/mobile/v1 -> routes/mobileV1 → mobileV1:mobileAuthGuard | - | mobileV1OpsService.completeTask | - | id, note, photo_tokens, record_id | 1 |
| 5 | POST | `/api/mobile/v1/attachments` | true | true | app:/api:authMiddleware → app:/api/mobile/v1 -> routes/mobileV1 → mobileV1:mobileAuthGuard | - | uploadAttachment | - | actor, db, env, file, gcDb, slot, storage | 1 |
| 6 | GET | `/api/mobile/v1/attachments/:id/url` | true | true | app:/api:authMiddleware → app:/api/mobile/v1 -> routes/mobileV1 → mobileV1:mobileAuthGuard | - | getAttachmentDownloadUrl | id→handler:true→getAttachmentDownloadUrl:attachmentId(consumed:true) | attachmentId, db, employeeId, storage, user | 1 |
| 7 | GET | `/api/mobile/v1/dispatched` | true | true | app:/api:authMiddleware → app:/api/mobile/v1 -> routes/mobileV1 → mobileV1:mobileAuthGuard | - | mobileV1OpsService.listDispatched | - | employeeId | 2 |
| 8 | POST | `/api/mobile/v1/hazard/ai-fill` | true | true | app:/api:authMiddleware → app:/api/mobile/v1 -> routes/mobileV1 → mobileV1:mobileAuthGuard | - | mobileV1OpsService.hazardAiFill | - | image | 1 |
| 9 | POST | `/api/mobile/v1/hazard/assign` | true | true | app:/api:authMiddleware → app:/api/mobile/v1 -> routes/mobileV1 → mobileV1:mobileAuthGuard | - | mobileV1OpsService.assignHazard | - | assignee_code, assignee_id, assignee_name, deadline, employee_code, id, note, record_id | 1 |
| 10 | GET | `/api/mobile/v1/hazard/assignable` | true | true | app:/api:authMiddleware → app:/api/mobile/v1 -> routes/mobileV1 → mobileV1:mobileAuthGuard | - | mobileV1OpsService.listHazardAssignable | - | q | 1 |
| 11 | GET | `/api/mobile/v1/hazard/detail` | true | true | app:/api:authMiddleware → app:/api/mobile/v1 -> routes/mobileV1 → mobileV1:mobileAuthGuard | - | mobileV1OpsService.getHazardDetail | - | - | 3 |
| 12 | GET | `/api/mobile/v1/hazard/list` | true | true | app:/api:authMiddleware → app:/api/mobile/v1 -> routes/mobileV1 → mobileV1:mobileAuthGuard | - | mobileV1OpsService.listHazards | - | scope, status | 2 |
| 13 | POST | `/api/mobile/v1/hazard/rectify` | true | true | app:/api:authMiddleware → app:/api/mobile/v1 -> routes/mobileV1 → mobileV1:mobileAuthGuard | - | mobileV1OpsService.rectifyHazard | - | id, note, photo_tokens, record_id | 1 |
| 14 | POST | `/api/mobile/v1/hazard/review` | true | true | app:/api:authMiddleware → app:/api/mobile/v1 -> routes/mobileV1 → mobileV1:mobileAuthGuard | - | mobileV1OpsService.reviewHazard | - | action, comment, id, note, record_id, result, review_result | 1 |
| 15 | POST | `/api/mobile/v1/hazard/submit` | true | true | app:/api:authMiddleware → app:/api/mobile/v1 -> routes/mobileV1 → mobileV1:mobileAuthGuard | - | mobileV1OpsService.submitHazard | - | ai_raw, category, clientRequestId, client_request_id, description, find_time, hazard_date, latitude, level, location, longitude, major_hazard, photo_tokens, rectify_basis, rectify_suggestion, risk_level, source, three_violation, town, township | 1 |
| 16 | GET | `/api/mobile/v1/hazard/todos` | true | true | app:/api:authMiddleware → app:/api/mobile/v1 -> routes/mobileV1 → mobileV1:mobileAuthGuard | - | mobileV1OpsService.hazardTodos | - | employeeId | 1 |
| 17 | GET | `/api/mobile/v1/inbox` | true | true | app:/api:authMiddleware → app:/api/mobile/v1 -> routes/mobileV1 → mobileV1:mobileAuthGuard | - | mobileV1OpsService.listInbox | - | employeeId, employeeName | 4 |
| 18 | GET | `/api/mobile/v1/me` | true | true | app:/api:authMiddleware → app:/api/mobile/v1 -> routes/mobileV1 → mobileV1:mobileAuthGuard | - | resolveMobileCapabilities | - | - | 2 |
| 19 | GET | `/api/mobile/v1/menus` | true | true | app:/api:authMiddleware → app:/api/mobile/v1 -> routes/mobileV1 → mobileV1:mobileAuthGuard | - | resolveMobileCapabilities | - | - | 0 |
| 20 | GET | `/api/mobile/v1/org/subordinates` | true | true | app:/api:authMiddleware → app:/api/mobile/v1 -> routes/mobileV1 → mobileV1:mobileAuthGuard | - | mobileV1OpsService.listSubordinates | - | under | 4 |
| 21 | POST | `/api/mobile/v1/patrol/attach` | true | true | app:/api:authMiddleware → app:/api/mobile/v1 -> routes/mobileV1 → mobileV1:mobileAuthGuard | - | mobileV1OpsService.attachPatrol | - | id, kind, photo_tokens, record_id | 2 |
| 22 | GET | `/api/mobile/v1/patrol/meta` | true | true | app:/api:authMiddleware → app:/api/mobile/v1 -> routes/mobileV1 → mobileV1:mobileAuthGuard | - | mobileV1OpsService.getPatrolMeta | - | employeeCode, employeeId, employeeName | 2 |
| 23 | GET | `/api/mobile/v1/patrol/records` | true | true | app:/api:authMiddleware → app:/api/mobile/v1 -> routes/mobileV1 → mobileV1:mobileAuthGuard | - | mobileV1OpsService.getPatrolRecord, mobileV1OpsService.listPatrolRecords | - | limit, mine, month, offset | 3 |
| 24 | POST | `/api/mobile/v1/patrol/submit` | true | true | app:/api:authMiddleware → app:/api/mobile/v1 -> routes/mobileV1 → mobileV1:mobileAuthGuard | - | mobileV1OpsService.submitPatrol | - | assignee_name, clientRequestId, client_request_id, description, grid, inspection_date, inspection_time, inspection_time_local, is_violation, person_name, photo_taken, photo_tokens, problem_type, source, town, violation, violation_age, violation_desc, violation_job, violation_people, violation_sex | 2 |
| 25 | GET | `/api/mobile/v1/roster` | true | true | app:/api:authMiddleware → app:/api/mobile/v1 -> routes/mobileV1 → mobileV1:mobileAuthGuard | - | mobileV1OpsService.listRoster | - | limit, q | 1 |
| 26 | GET | `/api/mobile/v1/summary` | true | true | app:/api:authMiddleware → app:/api/mobile/v1 -> routes/mobileV1 → mobileV1:mobileAuthGuard | - | mobileV1OpsService.getSummary | - | employeeId | 2 |
| 27 | POST | `/api/mobile/v1/training/detail` | true | true | app:/api:authMiddleware → app:/api/mobile/v1 -> routes/mobileV1 → mobileV1:mobileAuthGuard | - | mobileV1OpsService.trainingDetail | - | id, kind, recordId, record_id | 3 |
| 28 | POST | `/api/mobile/v1/training/inspect/candidates` | true | true | app:/api:authMiddleware → app:/api/mobile/v1 -> routes/mobileV1 → mobileV1:mobileAuthGuard | - | mobileV1OpsService.inspectCandidates | - | month | 1 |
| 29 | POST | `/api/mobile/v1/training/list` | true | true | app:/api:authMiddleware → app:/api/mobile/v1 -> routes/mobileV1 → mobileV1:mobileAuthGuard | - | mobileV1OpsService.listTraining | - | kind, month, status, town | 2 |
| 30 | POST | `/api/mobile/v1/training/onboard/candidates` | true | true | app:/api:authMiddleware → app:/api/mobile/v1 -> routes/mobileV1 → mobileV1:mobileAuthGuard | - | mobileV1OpsService.onboardCandidates | - | month | 1 |
| 31 | POST | `/api/mobile/v1/training/onboard/submit` | true | true | app:/api:authMiddleware → app:/api/mobile/v1 -> routes/mobileV1 → mobileV1:mobileAuthGuard | - | mobileV1OpsService.submitOnboard | - | clientRequestId, client_request_id, employees, month | 1 |
| 32 | POST | `/api/mobile/v1/training/review` | true | true | app:/api:authMiddleware → app:/api/mobile/v1 -> routes/mobileV1 → mobileV1:mobileAuthGuard | - | mobileV1OpsService.reviewTraining | - | action, id, kind, note, reason, recordId, record_id, rejectReason, result | 1 |
| 33 | POST | `/api/mobile/v1/training/submit` | true | true | app:/api:authMiddleware → app:/api/mobile/v1 -> routes/mobileV1 → mobileV1:mobileAuthGuard | - | mobileV1OpsService.submitTraining | - | clientRequestId, client_request_id, items, month, note | 2 |
| 34 | POST | `/api/mobile/v1/training/summary` | true | true | app:/api:authMiddleware → app:/api/mobile/v1 -> routes/mobileV1 → mobileV1:mobileAuthGuard | - | mobileV1OpsService.trainingSummary | - | month | 2 |
| 35 | POST | `/api/mobile/v1/training/todos` | true | true | app:/api:authMiddleware → app:/api/mobile/v1 -> routes/mobileV1 → mobileV1:mobileAuthGuard | - | mobileV1OpsService.trainingTodos | - | employeeId | 2 |

## 2. 小程序调用映射（全部 56 条）

| # | 调用点 | Method | 路径 | 动态参数追踪 | 匹配 | 差异 | 参数告警 |
|---|---|---|---|---|---|---|---|
| 1 | `miniprogram/miniprogram/api/mobileV1.ts:148` | GET | `/api/mobile/v1/me` | - | true | - | - |
| 2 | `miniprogram/miniprogram/pages/check/check.ts:50` | GET | `/api/mobile/v1/patrol/meta` | - | true | - | - |
| 3 | `miniprogram/miniprogram/pages/check/check.ts:70` | GET | `/api/mobile/v1/summary` | - | true | - | - |
| 4 | `miniprogram/miniprogram/pages/check/check.ts:141` | POST | `/api/mobile/v1/patrol/submit` | - | true | - | - |
| 5 | `miniprogram/miniprogram/pages/confirm/confirm.ts:70` | POST | `/api/mobile/v1/patrol/submit` | - | true | - | - |
| 6 | `miniprogram/miniprogram/pages/detail/detail.ts:63` | GET | `/api/mobile/v1/patrol/records` | - | true | - | - |
| 7 | `miniprogram/miniprogram/pages/detail/detail.ts:134` | POST | `/api/mobile/v1/patrol/attach` | - | true | - | - |
| 8 | `miniprogram/miniprogram/pages/hazard/assign/assign.ts:55` | GET | `/api/mobile/v1/hazard/detail` | - | true | - | - |
| 9 | `miniprogram/miniprogram/pages/hazard/assign/assign.ts:82` | GET | `/api/mobile/v1/hazard/assignable` | - | true | - | - |
| 10 | `miniprogram/miniprogram/pages/hazard/assign/assign.ts:130` | POST | `/api/mobile/v1/hazard/assign` | - | true | - | - |
| 11 | `miniprogram/miniprogram/pages/hazard/detail/detail.ts:79` | GET | `/api/mobile/v1/hazard/detail` | - | true | - | - |
| 12 | `miniprogram/miniprogram/pages/hazard/detail/detail.ts:154` | POST | `/api/mobile/v1/hazard/review` | - | true | - | - |
| 13 | `miniprogram/miniprogram/pages/hazard/form/form.ts:97` | POST | `/api/mobile/v1/hazard/ai-fill` | - | true | - | - |
| 14 | `miniprogram/miniprogram/pages/hazard/form/form.ts:192` | POST | `/api/mobile/v1/hazard/submit` | - | true | - | - |
| 15 | `miniprogram/miniprogram/pages/hazard/list/list.ts:73` | GET | `/api/mobile/v1/hazard/list` | - | true | - | - |
| 16 | `miniprogram/miniprogram/pages/hazard/rectify/rectify.ts:40` | GET | `/api/mobile/v1/hazard/detail` | - | true | - | - |
| 17 | `miniprogram/miniprogram/pages/hazard/rectify/rectify.ts:75` | POST | `/api/mobile/v1/hazard/rectify` | - | true | - | - |
| 18 | `miniprogram/miniprogram/pages/hazard/review/review.ts:65` | GET | `/api/mobile/v1/hazard/list` | - | true | - | - |
| 19 | `miniprogram/miniprogram/pages/hazard/todos/todos.ts:63` | GET | `/api/mobile/v1/hazard/todos` | - | true | - | - |
| 20 | `miniprogram/miniprogram/pages/home/home.ts:135` | GET | `/api/mobile/v1/summary` | - | true | - | - |
| 21 | `miniprogram/miniprogram/pages/home/home.ts:136` | GET | `/api/mobile/v1/inbox` | - | true | - | - |
| 22 | `miniprogram/miniprogram/pages/me/me.ts:47` | GET | `/api/mobile/v1/inbox` | - | true | - | - |
| 23 | `miniprogram/miniprogram/pages/me/me.ts:71` | GET | `/api/mobile/v1/me` | - | true | - | - |
| 24 | `miniprogram/miniprogram/pages/password/password.ts:58` | POST | `/api/mobile/v1/account/password` | - | true | - | - |
| 25 | `miniprogram/miniprogram/pages/person/person.ts:74` | GET | `/api/mobile/v1/org/subordinates` | - | true | - | - |
| 26 | `miniprogram/miniprogram/pages/person/person.ts:110` | GET | `/api/mobile/v1/org/subordinates` | - | true | - | - |
| 27 | `miniprogram/miniprogram/pages/person/person.ts:130` | GET | `/api/mobile/v1/org/subordinates` | - | true | - | - |
| 28 | `miniprogram/miniprogram/pages/person/person.ts:165` | GET | `/api/mobile/v1/roster` | - | true | - | - |
| 29 | `miniprogram/miniprogram/pages/records/records.ts:106` | GET | `/api/mobile/v1/patrol/records` | - | true | - | - |
| 30 | `miniprogram/miniprogram/pages/records/records.ts:134` | GET | `/api/mobile/v1/dispatched` | - | true | - | - |
| 31 | `miniprogram/miniprogram/pages/records/records.ts:157` | GET | `/api/mobile/v1/inbox` | - | true | - | - |
| 32 | `miniprogram/miniprogram/pages/rectify/rectify.ts:69` | POST | `/api/mobile/v1/assign/complete` | - | true | - | - |
| 33 | `miniprogram/miniprogram/pages/rectify/rectify.ts:74` | POST | `/api/mobile/v1/patrol/attach` | - | true | - | - |
| 34 | `miniprogram/miniprogram/pages/rectify/rectify.ts:100` | GET | `/api/mobile/v1/org/subordinates` | - | true | - | - |
| 35 | `miniprogram/miniprogram/pages/rectify/rectify.ts:129` | POST | `/api/mobile/v1/assign` | - | true | - | - |
| 36 | `miniprogram/miniprogram/pages/stat/stat.ts:87` | GET | `/api/mobile/v1/patrol/records` | - | true | - | - |
| 37 | `miniprogram/miniprogram/pages/stat/stat.ts:102` | GET | `/api/mobile/v1/dispatched` | - | true | - | - |
| 38 | `miniprogram/miniprogram/pages/stat/stat.ts:117` | GET | `/api/mobile/v1/inbox` | - | true | - | - |
| 39 | `miniprogram/miniprogram/pages/training/admins/admins.ts:73` | POST | `/api/mobile/v1/training/list` | - | true | - | - |
| 40 | `miniprogram/miniprogram/pages/training/detail/detail.ts:76` | POST | `/api/mobile/v1/training/detail` | - | true | - | - |
| 41 | `miniprogram/miniprogram/pages/training/detail/detail.ts:217` | POST | `/api/mobile/v1/training/review` | - | true | - | - |
| 42 | `miniprogram/miniprogram/pages/training/form/form.ts:141` | POST | `/api/mobile/v1/training/detail` | - | true | - | - |
| 43 | `miniprogram/miniprogram/pages/training/form/form.ts:388` | POST | `/api/mobile/v1/training/submit` | - | true | - | - |
| 44 | `miniprogram/miniprogram/pages/training/home/home.ts:106` | POST | `/api/mobile/v1/training/summary` | - | true | - | - |
| 45 | `miniprogram/miniprogram/pages/training/home/home.ts:107` | POST | `/api/mobile/v1/training/todos` | - | true | - | - |
| 46 | `miniprogram/miniprogram/pages/training/inspect/inspect.ts:82` | POST | `/api/mobile/v1/training/inspect/candidates` | - | true | - | - |
| 47 | `miniprogram/miniprogram/pages/training/inspect/inspect.ts:196` | POST | `/api/mobile/v1/training/submit` | - | true | - | - |
| 48 | `miniprogram/miniprogram/pages/training/list/list.ts:94` | POST | `/api/mobile/v1/training/list` | - | true | - | - |
| 49 | `miniprogram/miniprogram/pages/training/onboard/onboard.ts:86` | POST | `/api/mobile/v1/training/onboard/candidates` | - | true | - | - |
| 50 | `miniprogram/miniprogram/pages/training/onboard/onboard.ts:103` | POST | `/api/mobile/v1/training/detail` | - | true | - | - |
| 51 | `miniprogram/miniprogram/pages/training/onboard/onboard.ts:216` | POST | `/api/mobile/v1/training/onboard/submit` | - | true | - | - |
| 52 | `miniprogram/miniprogram/pages/training/todos/todos.ts:43` | POST | `/api/mobile/v1/training/todos` | - | true | - | - |
| 53 | `miniprogram/miniprogram/pages/training/towns/towns.ts:56` | POST | `/api/mobile/v1/training/summary` | - | true | - | - |
| 54 | `miniprogram/miniprogram/pages/vio/vio.ts:20` | GET | `/api/mobile/v1/patrol/meta` | - | true | - | - |
| 55 | `miniprogram/miniprogram/utils/request.ts:340` | POST | `/api/mobile/v1/attachments` | - | true | - | - |
| 56 | `miniprogram/miniprogram/utils/request.ts:412` | GET | `/api/mobile/v1/attachments/:id/url` | id→:id (handler:true, service:getAttachmentDownloadUrl/attachmentId, consumed:true) | true | - | - |

## 3. 业务参数差异与未解决风险

- 业务参数差异：无（`parameter_warnings=0`、`parameter_warnings` 明细为空）。
- 未解决风险（`unresolved_business_issues`）：无（空数组）。
- 动态路径无法解析：无（`dynamic_unresolved` 全为 false）。

## 4. cutover_ready 最终判定

**cutover_ready = true**（全部实际调用的 HTTP 方法、路径、挂载、认证链、handler、Service 业务消费与参数映射均匹配，0 violations / 0 warnings / 0 unresolved，旧非 v1 调用 0）。
