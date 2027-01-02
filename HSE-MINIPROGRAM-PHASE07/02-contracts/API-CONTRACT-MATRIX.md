# API-CONTRACT-MATRIX — HSE-MINIPROGRAM-PHASE07（WP02 / WP07）

- 接口测试环境：本地隔离 Express `127.0.0.1:5667` + 本地测试库 `127.0.0.1:55439/test_hse_phase07_mp_20270102`（迁移 000–011 applied，合成夹具）。
- 证据分级：`LOCAL_API_TESTED`（真实本地 HTTP + PG 实测）、`MOCK_TESTED`（模拟器/单元 mock，不冒充真实 API）、`STATIC_ONLY`、`BLOCKED_EXTERNAL_DEPENDENCY`、`NOT_RUN`。
- 复测报告：
  - PHASE07 专项真实本地 API：`02-contracts/phase07-api-integration-results.json`（**32/32 PASS**，`LOCAL_API_TESTED`）
  - 7 个重点页面 PHASE06 口径回归：`02-contracts/seven-pages-api/api-integration-results.json`（38 例：31 PASS / 3 BLOCKED_EXTERNAL_DEPENDENCY / 2 OBSERVATION / 2 旧契约口径 CONTRACT_MISMATCH，见第 3 节解释）
  - 契约单元测试：`02-contracts/contract-unit-results.json`（**33/33 PASS**，Node vm 转译真实 TS）

## 1. HFM-06 隐患提交响应契约（已修复）

| 项目 | 内容 |
|---|---|
| 修复位置 | 新增 `miniprogram/utils/contracts.ts`；修改 `miniprogram/pages/hazard/form/form.ts` |
| 后端真实响应（实测） | HTTP 200 `{code:0,success:true,message:'操作成功',idempotent:false,record_id:'3',hazardId:'3',item:{...},data:{record_id:'3',hazardId:'3',item:{...}}}`；**顶层无 `recordIds` 数组** |
| 前端归一化顺序 | `body.recordIds[0]` → `body.record_id` → `body.hazardId` → `data.recordIds[0]` → `data.record_id` → `data.hazardId` → `item.recordId` → `data.item.recordId` |
| 空值/异常值 | `null/undefined/''/'null'/'undefined'/'0'/全零` 均返回空串，不伪造编号；空响应时提示“提交成功但未返回记录编号，请在记录列表查看”，**不跳转空 id** |
| 类型兼容 | 数字 `record_id:108` / `hazardId:109` 归一化为字符串 `'108'/'109'` |
| 成功跳转 | `wx.redirectTo('/pages/done/done?title=%E9%9A%90%E6%82%A3%E5%B7%B2%E7%99%BB%E8%AE%B0&id=' + encodeURIComponent(recordId))` |
| 重复提交/幂等 | 相同 `client_request_id` 重复提交返回同一 id，`idempotent=true`，DB `hazards` 行数=1；前端只取单 id，不拼接 |
| 失败重试 | 缺 `description` 首次 HTTP 400 `DESCRIPTION_REQUIRED` 未落库；补齐后重试成功返回新 id；前端失败提示并复位 `submitting` |
| 历史兼容 | `recordIds[0]` 仍兼容；巡查提交 `patrol/submit` 仍返回 `recordIds=["3"]`（REG-01 PASS，未被破坏） |
| 测试结果 | 单测 HFM-U01..U14 全 PASS；真实隔离 API HFM-07..HFM-13 全 PASS（`LOCAL_API_TESTED`）；7 页回归 HFM-02/03/04/05 PASS |
| 后端是否修改 | **否**（采用前端响应归一化，避免改动后端公共接口；后端源码只读 clean） |

## 2. 7 个重点页面逐页 API 联调状态（PHASE07 实测）

| 页面 | 关键接口（前端路径经 v1 重写/真实调用） | 覆盖内容与结果 | 状态 |
|---|---|---|---|
| `check` | `GET /api/mobile/v1/patrol/meta`、`GET /api/mobile/v1/summary`、`POST /api/mobile/v1/patrol/submit` | CHK-01 200 grids/problem_types；CHK-02 200 统计字段；CHK-03 提交成功 `recordIds=["3"]`；CHK-04 重复提交同 id；CHK-05 DB 仅 1 行；CHK-06 缺字段 400；REG-01 PASS；AUTH-03/04 未认证/无效 token 401 | **LOCAL_API_TESTED — PASS** |
| `confirm` | `POST /api/mobile/v1/patrol/submit`（三违） | CFM-01 200 `recordIds=["4"]`；CFM-02 空 `violation_people` 后端接受 → **OBSERVATION**（前端 confirm.ts 强制校验人员，非前端阻断，记录后端加固建议） | **LOCAL_API_TESTED — PASS（1 OBSERVATION）** |
| `rectify` | `GET /api/mobile/v1/org/subordinates`、`POST /api/mobile/v1/patrol/attach`、`POST /api/mobile/v1/assign`、`POST /api/mobile/v1/assign/complete` | REC-01 200 三类人员数组；REC-02 绑定附件 200；REC-03 空 `photo_tokens` 400 `PHOTO_REQUIRED`；REC-04 转派 200 `task_id=1`；REC-05 完成 200；GW-03 旧 `/api/mobile/photo` 本地 404（外部网关依赖） | **LOCAL_API_TESTED — PASS** |
| `hazard/form` | `POST /api/mobile/v1/hazard/ai-fill`、`POST /api/mobile/v1/hazard/submit`、`POST /api/mobile/v1/attachments` | HFM-01 AI fill 503 `AI_PROVIDER_NOT_CONFIGURED`（外部 AI 依赖，前端手动降级）；HFM-02 200 `hazardId/record_id=6`；HFM-03 重复提交同 id；HFM-04 DB 1 行；HFM-05 缺字段 400；HFM-06 旧脚本期望 `recordIds` 得顶层 `record_id/hazardId` → 由 PHASE07 前端归一化修复并通过 HFM-U09..U14、HFM-07..13 验证；上传 UPL-05 201 + token=`3`；带 `photo_tokens=[3]` 提交 HFM-07 成功；HFM-08 幂等；HFM-10 失败重试；HFM-11/12 401；HFM-13 不存在详情 404 | **LOCAL_API_TESTED — PASS（HFM-06 已修复；AI fill 外部依赖）** |
| `hazard/rectify` | `POST /api/mobile/v1/hazard/assign`、`GET /api/mobile/v1/hazard/detail`、`POST /api/mobile/v1/hazard/rectify` | HRC-00 指派 200 `record_id=6`；HRC-01 详情 200 item 含 `category/description/photoTokens`；HRC-02 整改提交 200 状态 `pending_review`；HRC-03 缺整改照片 409 `INVALID_STATE`；HRC-04 不存在 404 `HAZARD_NOT_FOUND`；HFM-09 由归一化 id 查详情成功且 `photoTokens` 含附件 `3`；HFM-13 404；GW-04 旧路径 404（网关依赖） | **LOCAL_API_TESTED — PASS** |
| `training/onboard` | `POST /api/mobile/v1/training/onboard/candidates`、`POST /api/mobile/v1/training/detail`、`POST /api/mobile/v1/training/onboard/submit` | TON-01 200 candidates；TON-02 不存在详情 404 `TRAINING_NOT_FOUND`；TON-03 完整 6 拍照位提交 200 `created[0].recordId=3`；TON-04 缺照片 400 `EMPLOYEE_MAP_NOT_FOUND` | **LOCAL_API_TESTED — PASS** |
| `training/inspect` | `POST /api/mobile/v1/training/inspect/candidates`、`POST /api/mobile/v1/training/submit` | TIN-01 200 candidates=1；TIN-02 提交 200 `created[0].recordId=4`；TIN-03 缺 `signTokens/sceneTokens` 后端接受 → **OBSERVATION**（前端 inspect.ts 强制校验照片，非前端阻断） | **LOCAL_API_TESTED — PASS（1 OBSERVATION）** |

> 说明：PHASE06 口径回归脚本中 2 个 `CONTRACT_MISMATCH` 是旧断言仍按修复前后端/上传响应格式判断：HFM-06 期望 `Array.isArray(recordIds)`，UPL-02 期望 200 顶层 `attachmentId`；PHASE07 已由前端 `contracts.ts` 按真实响应归一化并通过 33 项单测与 32 项真实本地 API 验证，**未修改测试桩伪造通过**。UPL-03 旧 `/api/mobile/upload` 404 属预期网关依赖（旧客户端由 Nginx 映射，见 GW-01）。GW-01 旧前缀 404 同属外部网关依赖。

## 3. 认证与错误分支实测（PHASE07 专项）

| 用例 | 请求 | 实测 | 判定 |
|---|---|---|---|
| AUTH-01 | `POST /api/mobile/auth/login` 错误密码 | 401 `success=false` | PASS |
| AUTH-02 | 测试账号登录 | 200 取得 token（不落日志明文） | PASS |
| AUTH-03 | `GET /api/mobile/v1/patrol/meta` 无 Authorization | 401 | PASS |
| AUTH-04 | 无效 token | 401 | PASS |
| UPL-01 | 上传无 token | 401 | PASS |
| UPL-02 | 空 multipart 缺 `file` | 400 `ATTACHMENT_INVALID_TYPE` | PASS |
| UPL-03 | `text/plain` 非图片 | 400 `ATTACHMENT_INVALID_TYPE` | PASS |
| UPL-04 | 5MB+ 文件 | 413 `ATTACHMENT_TOO_LARGE` | PASS |
| UPL-05/06/07 | 1×1 PNG `file` 上传 | 201 `success=true`、`data.attachmentId='3'`（字符串）、`status=staging`、`sha256` 匹配；DB 新增 1 行 `size_bytes=68`、`mime_type=image/png` | PASS |
| UPL-08/09/10/11 | 附件地址读取 | 本人 200 预签名 URL(host=`mock-cos.local`, `expiresInSeconds=600`)；无 token 401；不存在 404 `ATTACHMENT_NOT_FOUND`；历史非数字 token 404 `LEGACY_ATTACHMENT_NOT_MIGRATED` | PASS |
| UPL-12 | 损坏 PNG 上传失败后合法 PNG 重试 | 首次 400 不落库；重试 201 token=`4`；净新增 1 | PASS |
| HFM-07..13 | 隐患提交/幂等/详情/重试/未认证/无效 token/不存在详情 | 均按第 1 节实测通过 | PASS |
| BIND-01..04 | 附件绑定闭环 | `/api/mobile/v1/activities` 201 创建活动 id=1；`biz_attachments` status=`bound`, `biz_type=training_activity`, `biz_id=1`, `slot=scene`；绑定后 URL 200；重复提交同 clientRequestId 返回同一活动 id 且 DB 活动行数=1；换 clientRequestId 重复绑定返回 400 `ATTACHMENT_INVALID_STATE`，原绑定不变 | PASS |
| GW-02/03/04 | 旧路径直连本地 Express | 404（本地仅挂 `/api/mobile/auth` 与 `/api/mobile/v1`；旧前缀需 Nginx 精确映射，见 GW-01） | BLOCKED_EXTERNAL_DEPENDENCY（设计内） |

## 4. 契约文件与证据索引

- 修复源码：`miniprogram/utils/contracts.ts`（新增 51 行）、`miniprogram/utils/request.ts`（+58/-12）、`miniprogram/pages/hazard/form/form.ts`（+7/-1）
- 提交：`f3c93821bd4fd6ef4ac77481a40d0aa75738895d`（父 `93c17cf3b4ba1840acc652300923ebd4462d6ae0`）
- 单测：`02-contracts/contract-unit.log` / `contract-unit-results.json`
- 真实本地 API：`02-contracts/phase07-api-integration.log` / `phase07-api-integration-results.json`
- 7 页回归：`02-contracts/seven-pages-api.log` / `seven-pages-api/api-integration-results.json`
- 静态审计：`06-regression/static-audit.log` / `static-audit.json`（19/19 PASS）
- 未决缺口：见 `07-release/KNOWN-ISSUES.md`（KI-01 legacy 业务绑定 status、KI-02 旧照片路径、KI-03 真实对象存储/真机/真实 Nginx 未验证）。
