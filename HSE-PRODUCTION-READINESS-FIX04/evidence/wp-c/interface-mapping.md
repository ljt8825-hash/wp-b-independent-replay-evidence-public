# 小程序调用 ↔ Express v1 接口契约映射表（FIX04 WP-C）

- 审计 schema: hse.miniprogram-mobile-contract-audit.v3
- Express v1 路由: 35；小程序 v1 调用: 56；distinct paths: 33
- 非 v1 旧调用: 0
- 契约违规: 0；参数告警（客户端发送但 Service 未读取字段）: 9
- cutover_ready: true

## 一、Express v1 接口契约（按路径/方法）

| 方法 | 路径 | 已挂载 | 真实业务处理 | 认证/权限 | 路径参数 | Query 参数 | Body 参数 | Multipart | 业务 Service | 小程序调用数 |
|---|---|---|---|---|---|---|---|---|---|---|
| POST | /api/mobile/v1/account/password | true | true | auth_ok |  |  | confirmPassword, confirm_password, newPassword, new_password, oldPassword, old_password |  | mobileV1OpsService.changePassword<br>changePassword | 1 |
| POST | /api/mobile/v1/activities | true | true | auth_ok |  |  |  |  | getPermissionsForRole<br>hasAnyPermission<br>createActivityWithOutbox | 0 |
| POST | /api/mobile/v1/assign | true | true | auth_ok |  |  | assignee_code, assignee_id, assignee_name, clientRequestId, client_request_id, deadline, employee_code, note, patrol_record_id, record_id, town |  | mobileV1OpsService.createTask | 1 |
| POST | /api/mobile/v1/assign/complete | true | true | auth_ok |  |  | id, note, photo_tokens, record_id |  | mobileV1OpsService.completeTask | 1 |
| POST | /api/mobile/v1/attachments | true | true | auth_ok |  |  | file, slot | file | uploadAttachment | 1 |
| GET | /api/mobile/v1/attachments/:id/url | true | true | auth_ok | id |  |  |  | getAttachmentDownloadUrl | 1 |
| GET | /api/mobile/v1/dispatched | true | true | auth_ok |  | employeeId |  |  | mobileV1OpsService.listDispatched | 2 |
| POST | /api/mobile/v1/hazard/ai-fill | true | true | auth_ok |  |  |  |  | mobileV1OpsService.hazardAiFill | 1 |
| POST | /api/mobile/v1/hazard/assign | true | true | auth_ok |  |  | assignee_code, assignee_id, assignee_name, deadline, employee_code, id, note, record_id |  | mobileV1OpsService.assignHazard | 1 |
| GET | /api/mobile/v1/hazard/assignable | true | true | auth_ok |  | q |  |  | mobileV1OpsService.listHazardAssignable | 1 |
| GET | /api/mobile/v1/hazard/detail | true | true | auth_ok |  | id, record_id |  |  | mobileV1OpsService.getHazardDetail | 3 |
| GET | /api/mobile/v1/hazard/list | true | true | auth_ok |  | scope, status |  |  | mobileV1OpsService.listHazards | 2 |
| POST | /api/mobile/v1/hazard/rectify | true | true | auth_ok |  |  | id, note, photo_tokens, record_id |  | mobileV1OpsService.rectifyHazard | 1 |
| POST | /api/mobile/v1/hazard/review | true | true | auth_ok |  |  | comment, id, note, record_id, result, review_result |  | mobileV1OpsService.reviewHazard | 1 |
| POST | /api/mobile/v1/hazard/submit | true | true | auth_ok |  |  | category, clientRequestId, client_request_id, description, hazard_date, latitude, level, location, longitude, major_hazard, photo_tokens, rectify_basis, rectify_suggestion, risk_level, source, three_violation, town, township |  | mobileV1OpsService.submitHazard | 1 |
| GET | /api/mobile/v1/hazard/todos | true | true | auth_ok |  | employeeId |  |  | mobileV1OpsService.hazardTodos | 1 |
| GET | /api/mobile/v1/inbox | true | true | auth_ok |  | employeeId, employeeName |  |  | mobileV1OpsService.listInbox | 4 |
| GET | /api/mobile/v1/me | true | true | auth_ok |  |  |  |  | resolveMobileCapabilities | 2 |
| GET | /api/mobile/v1/menus | true | true | auth_ok |  |  |  |  | resolveMobileCapabilities | 0 |
| GET | /api/mobile/v1/org/subordinates | true | true | auth_ok |  | under |  |  | mobileV1OpsService.listSubordinates | 4 |
| POST | /api/mobile/v1/patrol/attach | true | true | auth_ok |  |  | id, kind, photo_tokens, record_id |  | mobileV1OpsService.attachPatrol | 2 |
| GET | /api/mobile/v1/patrol/meta | true | true | auth_ok |  | employeeCode, employeeId, employeeName |  |  | mobileV1OpsService.getPatrolMeta | 2 |
| GET | /api/mobile/v1/patrol/records | true | true | auth_ok |  | id, limit, mine, month, offset, record_id |  |  | mobileV1OpsService.getPatrolRecord<br>mobileV1OpsService.listPatrolRecords | 3 |
| POST | /api/mobile/v1/patrol/submit | true | true | auth_ok |  |  | assignee_name, clientRequestId, client_request_id, description, grid, inspection_date, inspection_time, inspection_time_local, is_violation, person_name, photo_taken, photo_tokens, problem_type, source, town, violation, violation_desc, violation_people |  | mobileV1OpsService.submitPatrol | 2 |
| GET | /api/mobile/v1/roster | true | true | auth_ok |  | limit, q |  |  | mobileV1OpsService.listRoster | 1 |
| GET | /api/mobile/v1/summary | true | true | auth_ok |  | employeeId |  |  | mobileV1OpsService.getSummary | 2 |
| POST | /api/mobile/v1/training/detail | true | true | auth_ok |  |  | id, recordId, record_id |  | mobileV1OpsService.trainingDetail | 3 |
| POST | /api/mobile/v1/training/inspect/candidates | true | true | auth_ok |  |  | month |  | mobileV1OpsService.inspectCandidates | 1 |
| POST | /api/mobile/v1/training/list | true | true | auth_ok |  |  | month, town |  | mobileV1OpsService.listTraining | 2 |
| POST | /api/mobile/v1/training/onboard/candidates | true | true | auth_ok |  |  | month |  | mobileV1OpsService.onboardCandidates | 1 |
| POST | /api/mobile/v1/training/onboard/submit | true | true | auth_ok |  |  | clientRequestId, client_request_id, employees, month |  | mobileV1OpsService.submitOnboard | 1 |
| POST | /api/mobile/v1/training/review | true | true | auth_ok |  |  | action, id, note, reason, recordId, record_id, rejectReason, result |  | mobileV1OpsService.reviewTraining | 1 |
| POST | /api/mobile/v1/training/submit | true | true | auth_ok |  |  | clientRequestId, client_request_id, items, month, note |  | mobileV1OpsService.submitTraining | 2 |
| POST | /api/mobile/v1/training/summary | true | true | auth_ok |  |  | month |  | mobileV1OpsService.trainingSummary | 2 |
| POST | /api/mobile/v1/training/todos | true | true | auth_ok |  |  | employeeId |  | mobileV1OpsService.trainingTodos | 2 |

## 二、小程序实际调用逐项核对

| 位置 | 方法 | 路径 | 调用方式 | Query 参数 | Body 参数 | Multipart | 匹配路由 | Service | 结果 | 违规 | 参数告警 |
|---|---|---|---|---|---|---|---|---|---|---|---|
| miniprogram/miniprogram/api/mobileV1.ts:148 | GET | /api/mobile/v1/me | request |  |  | no | GET /api/mobile/v1/me | resolveMobileCapabilities | MATCH |  |  |
| miniprogram/miniprogram/pages/check/check.ts:50 | GET | /api/mobile/v1/patrol/meta | apiGet |  |  | no | GET /api/mobile/v1/patrol/meta | mobileV1OpsService.getPatrolMeta | MATCH |  |  |
| miniprogram/miniprogram/pages/check/check.ts:70 | GET | /api/mobile/v1/summary | apiGet |  |  | no | GET /api/mobile/v1/summary | mobileV1OpsService.getSummary | MATCH |  |  |
| miniprogram/miniprogram/pages/check/check.ts:141 | POST | /api/mobile/v1/patrol/submit | apiPost |  | inspection_time, grid, problem_type, description, is_violation, client_request_id, source, photo_taken, photo_tokens | no | POST /api/mobile/v1/patrol/submit | mobileV1OpsService.submitPatrol | MATCH |  |  |
| miniprogram/miniprogram/pages/confirm/confirm.ts:70 | POST | /api/mobile/v1/patrol/submit | apiPost |  | inspection_time, grid, problem_type, description, is_violation, violation_desc, violation_people, violation_sex, violation_age, violation_job, client_request_id, source, photo_taken, photo_tokens | no | POST /api/mobile/v1/patrol/submit | mobileV1OpsService.submitPatrol | MATCH |  | unused_body_parameter:violation_sex; unused_body_parameter:violation_age; unused_body_parameter:violation_job |
| miniprogram/miniprogram/pages/detail/detail.ts:63 | GET | /api/mobile/v1/patrol/records | request | id |  | no | GET /api/mobile/v1/patrol/records | mobileV1OpsService.getPatrolRecord<br>mobileV1OpsService.listPatrolRecords | MATCH |  |  |
| miniprogram/miniprogram/pages/detail/detail.ts:134 | POST | /api/mobile/v1/patrol/attach | apiPost |  | record_id, kind, photo_tokens | no | POST /api/mobile/v1/patrol/attach | mobileV1OpsService.attachPatrol | MATCH |  |  |
| miniprogram/miniprogram/pages/hazard/assign/assign.ts:55 | GET | /api/mobile/v1/hazard/detail | apiGet | id |  | no | GET /api/mobile/v1/hazard/detail | mobileV1OpsService.getHazardDetail | MATCH |  |  |
| miniprogram/miniprogram/pages/hazard/assign/assign.ts:82 | GET | /api/mobile/v1/hazard/assignable | apiGet | q |  | no | GET /api/mobile/v1/hazard/assignable | mobileV1OpsService.listHazardAssignable | MATCH |  |  |
| miniprogram/miniprogram/pages/hazard/assign/assign.ts:130 | POST | /api/mobile/v1/hazard/assign | apiPost |  | record_id, assignee_id, deadline, note | no | POST /api/mobile/v1/hazard/assign | mobileV1OpsService.assignHazard | MATCH |  |  |
| miniprogram/miniprogram/pages/hazard/detail/detail.ts:79 | GET | /api/mobile/v1/hazard/detail | apiGet | id |  | no | GET /api/mobile/v1/hazard/detail | mobileV1OpsService.getHazardDetail | MATCH |  |  |
| miniprogram/miniprogram/pages/hazard/detail/detail.ts:154 | POST | /api/mobile/v1/hazard/review | apiPost |  | record_id, action, comment | no | POST /api/mobile/v1/hazard/review | mobileV1OpsService.reviewHazard | MATCH |  | unused_body_parameter:action |
| miniprogram/miniprogram/pages/hazard/form/form.ts:97 | POST | /api/mobile/v1/hazard/ai-fill | apiPost |  | image | no | POST /api/mobile/v1/hazard/ai-fill | mobileV1OpsService.hazardAiFill | MATCH |  |  |
| miniprogram/miniprogram/pages/hazard/form/form.ts:192 | POST | /api/mobile/v1/hazard/submit | apiPost |  | category, level, description, location, find_time, client_request_id, ai_raw, rectify_basis, rectify_suggestion, three_violation, major_hazard, risk_level, latitude, longitude, photo_tokens | no | POST /api/mobile/v1/hazard/submit | mobileV1OpsService.submitHazard | MATCH |  | unused_body_parameter:find_time; unused_body_parameter:ai_raw |
| miniprogram/miniprogram/pages/hazard/list/list.ts:73 | GET | /api/mobile/v1/hazard/list | apiGet | scope |  | no | GET /api/mobile/v1/hazard/list | mobileV1OpsService.listHazards | MATCH |  |  |
| miniprogram/miniprogram/pages/hazard/rectify/rectify.ts:40 | GET | /api/mobile/v1/hazard/detail | apiGet | id |  | no | GET /api/mobile/v1/hazard/detail | mobileV1OpsService.getHazardDetail | MATCH |  |  |
| miniprogram/miniprogram/pages/hazard/rectify/rectify.ts:75 | POST | /api/mobile/v1/hazard/rectify | apiPost |  | record_id, note, photo_tokens | no | POST /api/mobile/v1/hazard/rectify | mobileV1OpsService.rectifyHazard | MATCH |  |  |
| miniprogram/miniprogram/pages/hazard/review/review.ts:65 | GET | /api/mobile/v1/hazard/list | apiGet | scope |  | no | GET /api/mobile/v1/hazard/list | mobileV1OpsService.listHazards | MATCH |  |  |
| miniprogram/miniprogram/pages/hazard/todos/todos.ts:63 | GET | /api/mobile/v1/hazard/todos | apiGet |  |  | no | GET /api/mobile/v1/hazard/todos | mobileV1OpsService.hazardTodos | MATCH |  |  |
| miniprogram/miniprogram/pages/home/home.ts:135 | GET | /api/mobile/v1/summary | apiGet |  |  | no | GET /api/mobile/v1/summary | mobileV1OpsService.getSummary | MATCH |  |  |
| miniprogram/miniprogram/pages/home/home.ts:136 | GET | /api/mobile/v1/inbox | apiGet |  |  | no | GET /api/mobile/v1/inbox | mobileV1OpsService.listInbox | MATCH |  |  |
| miniprogram/miniprogram/pages/me/me.ts:47 | GET | /api/mobile/v1/inbox | request |  |  | no | GET /api/mobile/v1/inbox | mobileV1OpsService.listInbox | MATCH |  |  |
| miniprogram/miniprogram/pages/me/me.ts:71 | GET | /api/mobile/v1/me | request |  |  | no | GET /api/mobile/v1/me | resolveMobileCapabilities | MATCH |  |  |
| miniprogram/miniprogram/pages/password/password.ts:58 | POST | /api/mobile/v1/account/password | request |  | old_password, new_password, confirm_password | no | POST /api/mobile/v1/account/password | mobileV1OpsService.changePassword<br>changePassword | MATCH |  |  |
| miniprogram/miniprogram/pages/person/person.ts:74 | GET | /api/mobile/v1/org/subordinates | apiGet |  |  | no | GET /api/mobile/v1/org/subordinates | mobileV1OpsService.listSubordinates | MATCH |  |  |
| miniprogram/miniprogram/pages/person/person.ts:110 | GET | /api/mobile/v1/org/subordinates | apiGet | under |  | no | GET /api/mobile/v1/org/subordinates | mobileV1OpsService.listSubordinates | MATCH |  |  |
| miniprogram/miniprogram/pages/person/person.ts:130 | GET | /api/mobile/v1/org/subordinates | apiGet |  |  | no | GET /api/mobile/v1/org/subordinates | mobileV1OpsService.listSubordinates | MATCH |  |  |
| miniprogram/miniprogram/pages/person/person.ts:165 | GET | /api/mobile/v1/roster | apiGet | limit, q |  | no | GET /api/mobile/v1/roster | mobileV1OpsService.listRoster | MATCH |  |  |
| miniprogram/miniprogram/pages/records/records.ts:106 | GET | /api/mobile/v1/patrol/records | request | limit, mine, month, offset |  | no | GET /api/mobile/v1/patrol/records | mobileV1OpsService.getPatrolRecord<br>mobileV1OpsService.listPatrolRecords | MATCH |  |  |
| miniprogram/miniprogram/pages/records/records.ts:134 | GET | /api/mobile/v1/dispatched | request |  |  | no | GET /api/mobile/v1/dispatched | mobileV1OpsService.listDispatched | MATCH |  |  |
| miniprogram/miniprogram/pages/records/records.ts:157 | GET | /api/mobile/v1/inbox | request |  |  | no | GET /api/mobile/v1/inbox | mobileV1OpsService.listInbox | MATCH |  |  |
| miniprogram/miniprogram/pages/rectify/rectify.ts:69 | POST | /api/mobile/v1/assign/complete | apiPost |  | record_id, note, photo_tokens | no | POST /api/mobile/v1/assign/complete | mobileV1OpsService.completeTask | MATCH |  |  |
| miniprogram/miniprogram/pages/rectify/rectify.ts:74 | POST | /api/mobile/v1/patrol/attach | apiPost |  | record_id, kind, photo_tokens | no | POST /api/mobile/v1/patrol/attach | mobileV1OpsService.attachPatrol | MATCH |  |  |
| miniprogram/miniprogram/pages/rectify/rectify.ts:100 | GET | /api/mobile/v1/org/subordinates | apiGet |  |  | no | GET /api/mobile/v1/org/subordinates | mobileV1OpsService.listSubordinates | MATCH |  |  |
| miniprogram/miniprogram/pages/rectify/rectify.ts:129 | POST | /api/mobile/v1/assign | apiPost |  | record_id, assignee_id, assignee_name, town, note | no | POST /api/mobile/v1/assign | mobileV1OpsService.createTask | MATCH |  |  |
| miniprogram/miniprogram/pages/stat/stat.ts:87 | GET | /api/mobile/v1/patrol/records | apiGet | limit, month, offset |  | no | GET /api/mobile/v1/patrol/records | mobileV1OpsService.getPatrolRecord<br>mobileV1OpsService.listPatrolRecords | MATCH |  |  |
| miniprogram/miniprogram/pages/stat/stat.ts:102 | GET | /api/mobile/v1/dispatched | apiGet |  |  | no | GET /api/mobile/v1/dispatched | mobileV1OpsService.listDispatched | MATCH |  |  |
| miniprogram/miniprogram/pages/stat/stat.ts:117 | GET | /api/mobile/v1/inbox | apiGet |  |  | no | GET /api/mobile/v1/inbox | mobileV1OpsService.listInbox | MATCH |  |  |
| miniprogram/miniprogram/pages/training/admins/admins.ts:73 | POST | /api/mobile/v1/training/list | apiPost |  | kind, month, status | no | POST /api/mobile/v1/training/list | mobileV1OpsService.listTraining | MATCH |  | unused_body_parameter:kind; unused_body_parameter:status |
| miniprogram/miniprogram/pages/training/detail/detail.ts:76 | POST | /api/mobile/v1/training/detail | apiPost |  | kind, recordId | no | POST /api/mobile/v1/training/detail | mobileV1OpsService.trainingDetail | MATCH |  | unused_body_parameter:kind |
| miniprogram/miniprogram/pages/training/detail/detail.ts:217 | POST | /api/mobile/v1/training/review | apiPost |  | kind, recordId, action, reason | no | POST /api/mobile/v1/training/review | mobileV1OpsService.reviewTraining | MATCH |  | unused_body_parameter:kind |
| miniprogram/miniprogram/pages/training/form/form.ts:141 | POST | /api/mobile/v1/training/detail | apiPost |  | kind, recordId | no | POST /api/mobile/v1/training/detail | mobileV1OpsService.trainingDetail | MATCH |  | unused_body_parameter:kind |
| miniprogram/miniprogram/pages/training/form/form.ts:388 | POST | /api/mobile/v1/training/submit | apiPost |  | month, client_request_id, note, items | no | POST /api/mobile/v1/training/submit | mobileV1OpsService.submitTraining | MATCH |  |  |
| miniprogram/miniprogram/pages/training/home/home.ts:106 | POST | /api/mobile/v1/training/summary | apiPost |  | month | no | POST /api/mobile/v1/training/summary | mobileV1OpsService.trainingSummary | MATCH |  |  |
| miniprogram/miniprogram/pages/training/home/home.ts:107 | POST | /api/mobile/v1/training/todos | apiPost |  |  | no | POST /api/mobile/v1/training/todos | mobileV1OpsService.trainingTodos | MATCH |  |  |
| miniprogram/miniprogram/pages/training/inspect/inspect.ts:82 | POST | /api/mobile/v1/training/inspect/candidates | apiPost |  | month | no | POST /api/mobile/v1/training/inspect/candidates | mobileV1OpsService.inspectCandidates | MATCH |  |  |
| miniprogram/miniprogram/pages/training/inspect/inspect.ts:196 | POST | /api/mobile/v1/training/submit | apiPost |  | month, client_request_id, items | no | POST /api/mobile/v1/training/submit | mobileV1OpsService.submitTraining | MATCH |  |  |
| miniprogram/miniprogram/pages/training/list/list.ts:94 | POST | /api/mobile/v1/training/list | apiPost |  | kind, month, town, status | no | POST /api/mobile/v1/training/list | mobileV1OpsService.listTraining | MATCH |  | unused_body_parameter:kind; unused_body_parameter:status |
| miniprogram/miniprogram/pages/training/onboard/onboard.ts:86 | POST | /api/mobile/v1/training/onboard/candidates | apiPost |  | month | no | POST /api/mobile/v1/training/onboard/candidates | mobileV1OpsService.onboardCandidates | MATCH |  |  |
| miniprogram/miniprogram/pages/training/onboard/onboard.ts:103 | POST | /api/mobile/v1/training/detail | apiPost |  | kind, recordId | no | POST /api/mobile/v1/training/detail | mobileV1OpsService.trainingDetail | MATCH |  | unused_body_parameter:kind |
| miniprogram/miniprogram/pages/training/onboard/onboard.ts:216 | POST | /api/mobile/v1/training/onboard/submit | apiPost |  | month, client_request_id, employees | no | POST /api/mobile/v1/training/onboard/submit | mobileV1OpsService.submitOnboard | MATCH |  |  |
| miniprogram/miniprogram/pages/training/todos/todos.ts:43 | POST | /api/mobile/v1/training/todos | apiPost |  |  | no | POST /api/mobile/v1/training/todos | mobileV1OpsService.trainingTodos | MATCH |  |  |
| miniprogram/miniprogram/pages/training/towns/towns.ts:56 | POST | /api/mobile/v1/training/summary | apiPost |  | month | no | POST /api/mobile/v1/training/summary | mobileV1OpsService.trainingSummary | MATCH |  |  |
| miniprogram/miniprogram/pages/vio/vio.ts:20 | GET | /api/mobile/v1/patrol/meta | apiGet |  |  | no | GET /api/mobile/v1/patrol/meta | mobileV1OpsService.getPatrolMeta | MATCH |  |  |
| miniprogram/miniprogram/utils/request.ts:340 | POST | /api/mobile/v1/attachments | wx.uploadFile |  | file, slot | yes | POST /api/mobile/v1/attachments | uploadAttachment | MATCH |  |  |
| miniprogram/miniprogram/utils/request.ts:412 | GET | /api/mobile/v1/attachments/:id/url | wx.request |  |  | no | GET /api/mobile/v1/attachments/:id/url | getAttachmentDownloadUrl | MATCH |  |  |
