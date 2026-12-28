# WP-E：COS 附件与微信准备中的 COS 部分报告

## 一、代码与隔离验证

- 私有桶访问与短时下载 URL：`server/services/attachmentStorage.js` 使用 COS XML 签名，`MAX_SIGNED_URL_SECONDS=600`、`clampExpires` 限制有效期；服务端上传授权与附件归属/权限检查由移动端 v1 真实 PG 测试覆盖（附件上传必须登录、真实写入 `biz_attachments`、上传者可取签名 URL、其他人被拒）。
- 上传 staging→落库→失败补偿删除/GC：附件 GC/补偿真实 PG 集成测试 **6/6 PASS**（`evidence/pg/pg-attachment-gc.*`），覆盖上传 DB 失败但 COS put 成功后的补偿任务落库/重试/dead、两阶段孤儿清理与并发绑定竞态不误删。
- 附件审计与删除/GC 安全：`r04-t0b-pkg4-gc-and-compensation.unit.test.js`、`r04-t0b-pkg4-authz-and-routes.unit.test.js` 等随全量 Jest 155 suites/2666 tests 通过。
- 详细准备清单与 9 项验收矩阵见参考文档 `reference/HSE-SPRINT07-WP-E-COS-WECHAT-READINESS.md`。

## 二、真实 COS 测试桶验证（fail-closed）

- 运行：`node server/scripts/verify-cos-real-test-bucket.cjs <repo> <out>`；未设置 `ALLOW_REAL_COS_TEST=1` 且无测试桶凭据。
- 结果：exit 3，`status: "EXTERNAL_BLOCKED"`，`realCosVerified: false`，未发起任何真实 COS 调用（`evidence/wp-e/cos-real-test-bucket.json`、`.log`）。
- 脚本安全边界：缺少显式开关/凭据、目标桶疑似生产桶（含 `prod` 或等于生产桶）或占位桶名时均拒绝执行。

## 三、未验证项

- 真实 COS 私有桶上传、签名下载、对象删除、失败补偿真实回调、跨账号/跨桶权限拒绝、大文件/网络异常等真实联调全部未执行。
- 未修改生产 COS 配置/桶/权限。

## 四、结论

- 本地代码/隔离验证：`CODE_COMPLETE` + `ISOLATED_VALIDATION_PASS`（逻辑与真实 PG 补偿链路）。
- 真实 COS：`EXTERNAL_BLOCKED`。
- 生产门禁：`PRODUCTION_NOT_READY`。