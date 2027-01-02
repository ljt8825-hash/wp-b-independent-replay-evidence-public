# API-INTEGRATION-MATRIX — HSE-MINIPROGRAM-PHASE06（7 个重点页面）

## 1. 测试环境与分级

- 目标：`http://127.0.0.1:5667`（本地隔离 Express）
- 数据库：`127.0.0.1:55439 / test_hse_phase06_mp_20270102`（独立 PHASE06 测试库）
- 证据等级：所有成功与失败的真实本地调用均为 **LOCAL_API_TESTED**；不是生产 REAL_API_TESTED。
- 本地重写规则：前端 `/api/mobile/<rest>` → 本地 `/api/mobile/v1/<rest>`（因本地无 Nginx；未重写路径单独探测并记为 `BLOCKED_EXTERNAL_DEPENDENCY`）。
- 脚本：`tools/phase06-api-integration.cjs`
- 原始结果：`02-api-integration/api-integration-results.json`、`02-api-integration/api-integration.log`
- 总用例：**38**；PASS **31**；BLOCKED_EXTERNAL_DEPENDENCY **3**；OBSERVATION **2**；CONTRACT_MISMATCH **2**。

## 2. 逐页联调矩阵

| 页面 | 前端接口（原始路径） | 本地映射路径 | 覆盖用例 | 结果摘要 | 状态 |
|---|---|---|---|---|---|
| 登录（公共） | `POST /api/mobile/auth/login` | 同路径 | AUTH-01~03 | 错误密码 401；测试账号登录 200 返回 token；无 token 调 v1 401 | LOCAL_API_TESTED PASS |
| check | `GET /api/mobile/patrol/meta`、`GET /summary`、`POST /patrol/submit` | `/api/mobile/v1/*` | GW-01、CHK-01~06 | 未重写路径 404（缺 Nginx，BLOCKED）；meta 200（grids=1, problem_types=6）；summary 200；提交成功 recordIds=["4"]；同 client_request_id 重复提交返回同一 id，DB count=1；缺必填 400 | PASS_WITH_GAPS（GW 外部依赖） |
| confirm | `POST /api/mobile/patrol/submit`（三违） | `/api/mobile/v1/patrol/submit` | CFM-01~02 | 提交成功 recordIds=["5"]；CFM-02 OBSERVATION：后端接受空 `violation_people`，前端 onShow 强制 `draft.person` | PASS_WITH_GAPS（观察项） |
| rectify | `/org/subordinates`、`/patrol/attach`、`/assign`、`/assign/complete` | `/api/mobile/v1/*` | REC-01~05 | 人员 200（admins=0, managers=0, others=1）；附件绑定 record_id=5 成功；空 tokens 400 PHOTO_REQUIRED；转派 task_id=2；完成成功 | LOCAL_API_TESTED PASS |
| hazard/form | `POST /hazard/ai-fill`、`POST /hazard/submit` | `/api/mobile/v1/*` | HFM-01~06 | ai-fill 503 `AI_PROVIDER_NOT_CONFIGURED`（BLOCKED，前端有手动降级）；submit 成功 hazardId/record_id=2；幂等 DB count=1；缺必填 400；**HFM-06 CONTRACT_MISMATCH**：响应顶层 `record_id/hazardId`，前端只读 `recordIds[0]` | BLOCKED / CONTRACT_MISMATCH |
| hazard/rectify | `/hazard/assign`、`/hazard/detail?id=2`、`/hazard/rectify` | `/api/mobile/v1/*` | HRC-00~04 | 夹具指派成功 state processing；详情 200 含 item；整改 200 转 pending_review；HRC-03 返回 409 为状态机拒绝（非独立缺照片校验，已注明 OBS-03）；不存在隐患 404 | LOCAL_API_TESTED PASS（附状态说明） |
| training/onboard | `/training/onboard/candidates`、`/training/detail`、`/training/onboard/submit` | `/api/mobile/v1/*` | TON-01~04 | 候选 200 candidates=1；不存在记录 404 TRAINING_NOT_FOUND；提交成功 recordId=4；缺照片位 400 EMPLOYEE_MAP_NOT_FOUND | LOCAL_API_TESTED PASS |
| training/inspect | `/training/inspect/candidates`、`/training/submit` | `/api/mobile/v1/*` | TIN-01~03 | 候选 200 candidates=1；提交成功 recordId=5；TIN-03 OBSERVATION：后端接受缺少 signTokens/sceneTokens，前端 submitAll 强制照片校验 | LOCAL_API_TESTED PASS（观察项） |
| 附件上传（公共） | 前端 `uploadPhoto` `/api/mobile/upload`；v1 `/attachments` | `/api/mobile/v1/attachments` | UPL-01~03 | UPL-01 v1 multipart 上传 HTTP 201 成功（mock 存储，返回 data.attachmentId 等）；**UPL-02 CONTRACT_MISMATCH**：前端期望 200 且顶层 file_token；UPL-03 未重写旧路径 404（缺网关，BLOCKED） | BLOCKED / CONTRACT_MISMATCH |

## 3. 重点发现（未改源码）

1. **HFM-06（CONTRACT_MISMATCH）**：`hazard/submit` 后端返回 `code,success,message,idempotent,record_id,hazardId,item,data`，前端 `miniprogram/pages/hazard/form/form.ts:200-203` 仅读取 `resBody.recordIds[0]`，导致提交后 done 页 id 为空。需 ChatGPT 判定责任方并安排后续修复；本轮禁止修改接口/业务。
2. **UPL-02/UPL-03（CONTRACT_MISMATCH / BLOCKED）**：`miniprogram/utils/request.ts` 的 `uploadPhoto` 调 `/api/mobile/upload`，要求 HTTP 200、`body.success` 与顶层 `body.file_token`；Express v1 为 `POST /api/mobile/v1/attachments`，返回 201 且数据在 `data` 内。本地无 Nginx/旧上传路由，属外部网关+协议对齐问题；本轮未修改前端或后端。
3. 所有 7 个重点页面均已在本地真实 Express + 独立 PG 测试库上完成至少一轮 `LOCAL_API_TESTED` 联调；未调用生产服务。

## 4. 未测/不可测项

- 生产真实 API、生产 Nginx 路径转发、生产对象存储上传：**NOT_RUN / 禁止接触**。
- `hazard/ai-fill` 真实 AI 填单：**BLOCKED_EXTERNAL_DEPENDENCY**（本地无 AI Provider）。
- 真实图片对象存储上传：**NOT_RUN**（本地仅 mock 驱动 + v1 mock 存储）。
