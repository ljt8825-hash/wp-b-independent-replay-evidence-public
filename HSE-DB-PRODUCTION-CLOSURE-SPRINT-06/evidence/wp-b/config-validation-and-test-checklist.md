# WP-B · COS 真实附件接入 · 配置校验与测试清单（待外部凭据）

状态：`EXTERNAL_BLOCKED`（无独立测试桶与最小权限凭据；未发起任何真实 COS 调用，未触碰生产桶）

## 1. 环境变量缺口（实测）

| 变量 | 当前状态 | 说明 |
|---|---|---|
| `ATTACHMENT_STORAGE_DRIVER` | 未设置（默认 `cos`） | 生产默认走 COS；`mock` 在 `NODE_ENV=production` 下被 `createStorageFromEnv` fail-closed 拒绝（除非 `ALLOW_MOCK_STORAGE_IN_PROD=true`） |
| `COS_BUCKET` / `COS_REGION` / `COS_SECRET_ID` / `COS_SECRET_KEY` | 进程环境均未设置 | 需独立测试桶 + 仅授予该桶读写权限的子账号（禁止主账号密钥） |
| `COS_ORPHAN_CRITICAL` | 未设置 | 孤儿补偿告警级别开关（见 attachmentService 日志 `[COS_ORPHAN_CRITICAL]`） |

## 2. 代码盘点（静态）

- 存储抽象：`server/services/attachmentStorage.js`
  - `CosXmlStorage`：`put / get / delete / getSignedUrl`（COS XML 签名，手写签名无 SDK 依赖）
  - `MockAttachmentStorage`：仅测试/本地；`createStorageFromEnv` 生产禁 mock（fail-closed）
  - 签名 URL：`MAX_SIGNED_URL_SECONDS = 600`，`clampExpires` 强制钳制到 `[1, 600]` 秒（无长期有效 URL）
- 业务服务：`server/services/attachmentService.js`
  - `uploadAttachment`（staging → 落库失败补偿删除 → 补偿失败写 `attachment_storage_gc_tasks`）
  - `bindAttachments`（绑定他人上传附件 → 403 `ATTACHMENT_FORBIDDEN`）
  - `getAttachmentDownloadUrl`（记录不存在/未绑定/越权均 403；`canViewBoundBusiness` 做业务归属可见性校验）
  - `cleanupOrphanAttachments`（staging 超期孤儿清理）
  - 孤儿补偿与重试：`server/services/attachmentGcService.js` + 迁移 005 `attachment_storage_gc_tasks`
- 接口：`server/routes/mobileV1Attachments.js`（挂载于 `/api/mobile/v1/attachments`）
  - `POST /api/mobile/v1/attachments`（上传）
  - `GET /api/mobile/v1/attachments/:id/url`（取短期签名 URL，内部异常只记录 err.name/err.code，不打印签名 URL/密钥）
- 错误日志脱敏（静态）：`attachmentService.js` 仅记录 objectKey / err.message；`mobileV1Attachments.js` 仅记录 err.name / err.code；未发现打印 `COS_SECRET_KEY` 或带签名 query 的日志语句。
- 迁移 005 表：`attachment_storage_gc_tasks`（活跃对象唯一部分索引 + 租约 `locked_at/locked_by` + `attempts/next_retry_at/status(dead)`）。

## 3. 已有 Mock / 单元测试覆盖（不能替代真实 COS）

- `server/__tests__/r03-attachments.unit.test.js`
- `server/__tests__/fix01-attachment-authz.unit.test.js`
- `server/__tests__/r03-pg/r04-t0b-pkg4-attachment-gc.test.js`
- Sprint-05 证据：附件/权限/上传安全 4 suites / 66 tests 通过（`HSE-DB-PRODUCTION-CLOSURE-SPRINT-05/evidence/wp-a/`）
- Sprint-06 最终候选全量 Jest 含以上用例（见 `evidence/final/full-jest.json`）

## 4. 已准备的真实测试脚本（本轮未运行）

`evidence/scripts/wp-b-cos-real-verify.cjs`（fail-closed：缺 `ALLOW_REAL_COS_TEST=1` 或凭据 → 写 `EXTERNAL_BLOCKED` 并 exit 3；拒绝含 prod 的桶名/与 `COS_BUCKET` 相同的桶）。

运行前提：
1. 申请独立测试桶（如 `hse-attach-test-<random>`，私有读写，地域建议与生产同区）。
2. 创建 CAM 子账号，仅授予该测试桶的 `cos:GetObject/PutObject/DeleteObject/HeadObject`，生成子账号 SecretId/SecretKey。
3. 执行：
   ```
   ALLOW_REAL_COS_TEST=1 COS_TEST_BUCKET=<测试桶> COS_TEST_REGION=<地域> \
   COS_TEST_SECRET_ID=<子账号> COS_TEST_SECRET_KEY=<子账号密钥> \
   node evidence/scripts/wp-b-cos-real-verify.cjs <repoRoot> evidence/wp-b/cos-real-verify.json
   ```

## 5. 真实环境需逐项验证的清单（对应任务书 WP-B 1-9）

| # | 验证项 | 预期 | 现状 |
|---|---|---|---|
| 1 | 真实上传 put + 元数据（ETag/大小/Content-Type） | 201/200，对象可 Head | 未验证（外部凭据） |
| 2 | 下载回读与上传字节一致（sha256） | 完全一致 | 未验证 |
| 3 | 签名 URL 有效（GET 200）与过期控制 | ≤600s 有效；过期 403 | 未验证（脚本已含过期探测） |
| 4 | 无权访问（错误凭据/错误桶/未知 key） | 403/404，不泄露对象存在性 | 未验证 |
| 5 | 跨部门访问 `/attachments/:id/url` | 403 `ATTACHMENT_FORBIDDEN` | 单测已覆盖；真实桶联调未验证 |
| 6 | 错误对象 ID / 已解绑对象 | 403/404 | 单测已覆盖；真实桶联调未验证 |
| 7 | COS 故障时业务与附件元数据一致性 | 上传成功落库失败 → 补偿删除；补偿失败 → GC 任务持久化重试 | 单测/Mock 故障注入已覆盖；真实故障未验证 |
| 8 | 删除/解绑/孤儿清理策略 | staging 过期清理、活跃唯一索引防重、租约防重复认领 | 单测已覆盖；真实桶未验证 |
| 9 | 日志不泄露密钥与长期 URL | 无 SecretKey / 无 >600s 签名 URL | 静态通过；真实运行日志待复核 |

## 6. 解除条件

提供独立测试桶 + 最小权限子账号凭据（通过受控通道注入，不写入仓库/证据），运行上述脚本并将 `cos-real-verify.json` 中 `realCosVerified=true` 作为真实 COS 通过证据；在此之前 WP-B 保持 `EXTERNAL_BLOCKED`，不得用 Mock 结果冒充。