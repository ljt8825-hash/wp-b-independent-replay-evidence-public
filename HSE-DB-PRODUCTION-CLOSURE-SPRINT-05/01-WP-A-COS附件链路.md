# WP-A：COS 私有附件真实链路

- 状态：`EXTERNAL_BLOCKED`
- 结论：代码路径、权限边界、生产 fail-closed 已通过自动化测试；缺少独立 COS 测试桶与测试凭据，未执行真实云端上传/签名访问验证，未用 Mock 结果冒充真实 COS 通过。

## 盘点

- 存储实现：`server/services/attachmentStorage.js`
  - `CosXmlStorage`：Cos XML 签名（`signCosAuthorization`）、`put/get/delete/getSignedUrl`、对象键路径校验、ETag/MD5 完整性校验、日志脱敏。
  - `MockAttachmentStorage`：仅测试用，带故障注入和 mock 签名 URL。
  - `createStorageFromEnv`：默认 driver=`cos`；生产环境（`NODE_ENV=production`）禁止 mock，除非显式 `ALLOW_MOCK_STORAGE_IN_PROD=true`。
- 配置项：`COS_SECRET_ID`、`COS_SECRET_KEY`、`COS_BUCKET`、`COS_REGION`；`ATTACHMENT_STORAGE_DRIVER` 默认 `cos`。
- 附件业务：`server/services/attachmentService.js`、`server/routes/mobileV1Attachments.js`；业务关联/归属/下载授权由 `biz_attachments` 与业务表校验。
- 本机环境扫描：无 `COS_*` / `TENCENT*` 环境变量；仓库根只有 `.env.example`，无可用 `.env`。因此无独立测试桶与有效凭据。

## 已验证（隔离、Mock/无凭据）

1. 附件单元/权限/上传安全 4 个 suite 共 66 tests 全部通过（exit 0）：
   - `r03-attachments.unit.test.js`
   - `fix01-attachment-authz.unit.test.js`
   - `fix01-upload-resource.unit.test.js`
   - `r03-closure-upload-static.unit.test.js`
   - 覆盖：缺凭据 fail-closed、非法对象键、上传类型/大小校验、附件绑定业务、下载业务权限、跨部门拒绝、错误对象 ID、Mock 存储故障时业务状态不被错误标记成功。
2. 运行检查（`evidence/wp-a/wp-a-runtime-check.json`）：
   - `envCosKeys=[]`
   - 默认生产配置：`failClosed=true`，错误 `COS 存储凭证未配置`
   - 显式 `cos` 生产配置：`cosFailClosed=true`
   - 生产 `mock` 配置：`mockProdBlocked=true`，错误 `生产环境默认禁止启用 mock 附件存储驱动`

## 未完成 / 外部阻断

- 未使用独立测试桶执行真实上传、对象元数据保存、签名 URL 有效期/过期访问、跨部门/错误对象真实云端权限。
- 未验证真实 COS 故障时的线上行为与日志脱敏原始云端响应（仅代码与单元测试覆盖）。
- 解除条件：提供独立测试桶、独立最小权限 CAM 测试凭据（仅测试桶）、允许测试期间出网访问 COS，并明确不触碰生产桶/生产数据。

## 证据

- `evidence/wp-a/wpa.summary.json`、`wpa.stdout.log`、`wpa.stderr.log`
- `evidence/wp-a/wp-a-runtime-check.json`