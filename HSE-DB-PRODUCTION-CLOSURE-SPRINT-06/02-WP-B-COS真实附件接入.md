# 02 · WP-B COS 真实附件接入

**最终状态：`EXTERNAL_BLOCKED`**（缺独立测试桶与最小权限凭据；未发起任何真实 COS 请求；未触碰生产 COS 桶）
**分支**：`sprint06/wp-b`（HEAD=`3ba1763`，无代码改动；仅新增证据脚本与检查清单，不入业务库）

## 1. 做了什么

1. 盘点附件链路：`server/services/attachmentStorage.js`（`CosXmlStorage`/`MockAttachmentStorage`/`createStorageFromEnv`，`MAX_SIGNED_URL_SECONDS=600` 且 `clampExpires` 钳制到 600s 内；`NODE_ENV=production` 默认禁 mock，需显式 `ALLOW_MOCK_STORAGE_IN_PROD=true`，fail-closed）、`server/services/attachmentService.js`（staging 上传 → 落库失败补偿删除 → 补偿失败写 `attachment_storage_gc_tasks`；绑定他人附件 403；下载 URL 校验业务归属；`cleanupOrphanAttachments` 两阶段清理）、`server/services/attachmentGcService.js`、路由 `server/routes/mobileV1Attachments.js`（`POST /api/mobile/v1/attachments`、`GET /api/mobile/v1/attachments/:id/url`）。
2. 环境探测（`evidence/wp-b/cos-verify-attempt.json`）：`COS_SECRET_ID/COS_SECRET_KEY/COS_BUCKET/COS_REGION/COS_ORPHAN_CRITICAL` 均未设置 → 脚本运行返回 `EXTERNAL_BLOCKED`，exit 3。
3. 准备真实 COS 验证脚本 `evidence/scripts/wp-b-cos-real-verify.cjs`（需 `ALLOW_REAL_COS_TEST=1` + `COS_TEST_*` 独立测试桶凭据，拒绝含 prod 或与 `COS_BUCKET` 同名的桶）。
4. 编写配置校验与测试清单 `evidence/wp-b/config-validation-and-test-checklist.md`（环境变量缺口、9 项真实验收矩阵、解除条件）。

## 2. 静态安全结论

- 错误日志（静态扫描）：`attachmentService.js` 仅记录 objectKey / err.message / err.name / err.code；`mobileV1Attachments.js` 仅记录 err.name / err.code；未发现打印 `COS_SECRET_KEY`、`COS_SECRET_ID` 或带签名的完整 URL。
- 签名有效期上限硬编码 600 秒，无"长期有效地址"生成路径（静态）。
- 附件 GC：迁移 005 `attachment_storage_gc_tasks` 活跃对象唯一部分索引 + 租约 `locked_at/locked_by` + `attempts/next_retry_at/status(dead)`。
- Mock/单元测试（**不作为真实 COS 通过证据**）：`fix01-attachment-authz.unit.test.js`、`r03-attachments.unit.test.js` 在最终候选通过；`r03-pg/r04-t0b-pkg4-attachment-gc.test.js` 在隔离库 `test_sprint06_gc_01` **6/6 通过**（`evidence/final/pg-attachment-gc.json`）。

## 3. 缺口（全部因外部凭据）

- 真实上传/下载/签名 URL/过期控制/无权访问/跨部门/错误对象 ID/已解绑/真实故障注入/孤儿清理 均**未真实执行**（Mock 结果不代表真实 COS）。
- 解除需要：独立测试桶 + 仅授该桶 `GetObject/PutObject/DeleteObject/HeadObject` 的子账号凭据（受控通道注入），按 `evidence/wp-b/config-validation-and-test-checklist.md` §5 执行 `wp-b-cos-real-verify.cjs` 并留存 `cos-real-verify.json`。

## 4. 证据

`evidence/wp-b/cos-verify-attempt.json`、`evidence/wp-b/config-validation-and-test-checklist.md`、`evidence/scripts/wp-b-cos-real-verify.cjs`、`evidence/final/pg-attachment-gc.json`、`evidence/final/unit-attachment-identity-auth.json`。