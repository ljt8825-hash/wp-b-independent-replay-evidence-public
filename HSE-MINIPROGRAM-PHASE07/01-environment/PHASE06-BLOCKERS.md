# PHASE06-BLOCKERS（PHASE07 阻断与外部依赖清单；文件名沿用任务书 WP01 输出约定）

- 任务：HSE-MINIPROGRAM-PHASE07
- 证据口径：以下为 WP01 识别、并在 WP02–WP07 过程中持续核实的阻断/外部依赖。技术验证能做的部分已全部执行，未把外部依赖伪装为通过。

| 编号 | 阻断/缺口 | 影响 | 状态 | 证据/说明 |
|---|---|---|---|---|
| BLK-01 | 没有隔离对象存储桶与测试凭据（仅有本地 Mock 驱动） | 无法执行真实 COS 写入/预签名读取/删除；真实对象存储测试无法通过 | **BLOCKED_EXTERNAL_DEPENDENCY / REAL_OBJECT_STORAGE_TEST=NOT_RUN** | `ATTACHMENT_STORAGE_DRIVER=mock`，返回 `mock-cos.local` URL；`UPLOAD-FLOW-REPORT.md` |
| BLK-02 | 没有 Android/iOS 真机、微信测试账号/组织权限 | 真机布局、安全区、字体缩放、真实选图/上传/弱网无法实测 | **NOT_RUN** | 无 `adb.exe`、无设备；`05-device/REAL-DEVICE-REPORT.md` |
| BLK-03 | 本机无 `nginx.exe`，且禁止修改生产 Nginx | 无法执行真实 Nginx `nginx -t` / 加载与转发验证；GW-01 仅完成规则设计与 Node 等效代理验证 | **NOT_RUN（真实 Nginx）；LOCAL_EQUIVALENT_PROXY_TESTED 12/12** | `04-gateway/GW-01-MAPPING.md`、`gateway-proxy-results.json` |
| BLK-04 | 后端只读借用，legacy 业务端点（巡查/隐患/培训 submit 等）未调用 `bindAttachments`，附件记录在 `biz_attachments` 中保持 `staging` | 业务详情 JSON 能读到 `photo_tokens` 附件编号，上传者本人可读取 URL；**跨角色审核者读取 staging 附件会被 403**；`/api/mobile/v1/activities` 已真实验证 `bindAttachments` 闭环（bound + biz_type/biz_id） | **KNOWN GAP（需后端后续在 legacy 业务提交事务中绑定或迁移）** | `02-contracts/phase07-api-integration-results.json`（HFM-09/BIND-01..04）；`07-release/KNOWN-ISSUES.md` |
| BLK-05 | 后端无旧 `/api/mobile/photo?ft=` 路由，当前也没有 `nginx` 本机验证环境 | 历史非数字 `file_token` 的照片读取路径无法在新后端直接服务；新上传的数字 attachmentId 走 v1 `/attachments/:id/url` 正常 | **EXTERNAL_DEPENDENCY / KNOWN GAP** | `gateway-proxy.log` GW-15；`07-release/KNOWN-ISSUES.md` KI-02 |
| BLK-06 | 生产环境为唯一腾讯云服务器，无 HSE 测试服务器 | 所有真实写入/上传/迁移/测试均只能在本地隔离环境完成，不能在生产复现 | 已遵守，非阻断 | 全流程未连接生产 |

## 已解除的 PHASE06 阻断

- **HFM-06 已修复并验证**：`normalizeHazardRecordId` 兼容 `recordIds[0]` / `record_id` / `hazardId` / `data`/`item` 嵌套字段；真实隔离 API 32/32 中包含 HFM-07..13 全通过。
- **UPL-02 / UPL-03 已修复并验证**：上传改用 `POST /api/mobile/v1/attachments`（field=`file`，HTTP 200/201 + `success=true` + `data.attachmentId` 或历史 `file_token`），错误码受控、失败不产生虚假 token；下载优先数字 attachmentId 走 v1 URL，历史非数字 token 保留旧路径。
- **26 页渲染与 85 项交互回归已执行**：模拟器 mock 测试 `26/26` 页、`85/85` checks（`06-regression/`）。
