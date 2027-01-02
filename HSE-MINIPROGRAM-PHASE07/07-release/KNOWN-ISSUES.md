# KNOWN-ISSUES — HSE-MINIPROGRAM-PHASE07

| 编号 | 问题 | 严重度/影响 | 当前状态 | 证据 | 建议处置 |
|---|---|---|---|---|---|
| KI-01 | legacy 业务端点（巡查/隐患/培训上报等）未调用 `bindAttachments`，附件在 `public.biz_attachments` 保持 `staging` | 上传者本人可读取/详情可读取 photo_tokens；**跨角色审核者读取 staging 附件 URL 会 403**；审核展示/导出可能无法取图 | **OPEN — 后端待修/待确认**（本轮后端只读借用，禁止改公共契约/DDL） | 真实本地 API：上传 token=3 提交隐患后 `biz_attachments.status=staging,biz_type=null,biz_id=null`；而 `/api/mobile/v1/activities` 实测 `status=bound,biz_type=training_activity,biz_id=1,slot=scene`（BIND-01..04 PASS） | 后端在 legacy 业务提交事务中调用 `bindAttachments`（biz_type/biz_id/slot），或明确 staging 同上传者审核可见的权限策略；由 ChatGPT/后端负责人决策 |
| KI-02 | 历史非数字 `file_token` 旧照片接口 `/api/mobile/photo?ft=` 当前后端无路由 | 历史附件照片在新环境不可直接读取；新上传数字 attachmentId 走 v1 正常 | **OPEN — EXTERNAL_DEPENDENCY** | 本地 Express 直连 404（GW-03）；等效代理 R5 返回 404 `GW_LEGACY_PHOTO_UNMAPPED`（GW-15） | 运维确认生产是否仍保留旧照片服务；若无，需历史 token 迁移到 `biz_attachments` 或后端提供兼容读取路由 |
| KI-03 | `GET /api/mobile/v1/attachments/legacy/:token/url` 对未迁移 token 返回 404 `LEGACY_ATTACHMENT_NOT_MIGRATED` | 历史 token 无法通过 v1 读取 | OPEN — 与 KI-02 同源 | UPL-11 实测 | 同 KI-02 |
| KI-04 | 无隔离对象存储桶/凭据，仅 Mock 驱动 | 真实上传成功/预签名下载/删除/大文件/并发对象存储行为未实测 | **BLOCKED_EXTERNAL_DEPENDENCY — REAL_OBJECT_STORAGE_TEST=NOT_RUN** | `ATTACHMENT_STORAGE_DRIVER=mock`，URL host `mock-cos.local` | 提供隔离测试桶、边界生命周期规则与测试凭据后再执行真实对象存储回归（禁止使用生产桶） |
| KI-05 | 无 Android/iOS 真机与多角色测试账号 | 真机布局/安全区/字体/相册/专网表现未验证 | **NOT_RUN — REAL_DEVICE_TEST=NOT_RUN** | `05-device/REAL-DEVICE-REPORT.md` | 按真机计划提供设备与账号后执行 |
| KI-06 | 本机无 `nginx.exe`，未做真实 Nginx 加载验证 | GW-01 配置可能在实际 Nginx 语法/上下文/上游配置上需调整；实际生产入口未验证 | **NOT_RUN（真实 Nginx）** | `04-gateway/GW-01-MAPPING.md`；等效代理 12/12 | 运维在非生产评审环境做 `nginx -t` 与回放，禁止直接用生产试验；生产变更另行审批 |
| KI-07 | 上传中退出页面再进入、真实弱网/断网切换未自动化 | 页面销毁时异步上传回调、草稿/状态恢复未实测 | **NOT_RUN** | `03-upload/UPLOAD-FLOW-REPORT.md` 矩阵 | 按 `REAL-DEVICE-REPORT.md` 第 4 节人工步骤执行并记录 |
| KI-08 | 旧 38 例回归中 2 项后端校验宽松（OBSERVATION） | CFM-02 空 `violation_people` 被后端接受；TIN-03 缺 `signTokens/sceneTokens` 被接受。前端页面会阻止，但直接调 API 可绕过 | **OBSERVATION — 非本轮前端阻断** | `02-contracts/seven-pages-api.log` | 建议后端补充必填/照片字段校验，另行排期 |
| KI-09 | `mock-cos.local` 预签名 URL 不可真实访问 | 模拟器/本地联调中图片展示可能使用预览 data URL/占位；真实对象存储阶段再验证下载字节 | 已知测试环境事实 | `phase07-api-integration-results.json` UPL-08 | 真机/真实对象存储阶段验证 `wx.downloadFile` 实际下载 |
| KI-10 | `/api/mobile/auth/*` 仅显式映射 login/password；若未来新增 auth 路径可能落入 R6 | 新 auth 路径会被改写到 `/v1/auth/*` | 设计提示（当前前端仅 login/password） | `04-gateway/nginx-phase07-gw01.conf` 备注 | 后续新增 auth 路由时同步更新 Nginx 精确 `location` |

## 关闭/已修复问题

- **HFM-06**：已修复（前端归一化 `recordIds[0]/record_id/hazardId/data/item`；空值不跳转；真实本地 API 通过）。
- **UPL-02**：已修复（上传改 `/api/mobile/v1/attachments` + field=file + 200/201 + `data.attachmentId`；错误状态受控）。
- **UPL-03**：已修复（兼容历史 `file_token`；数字 attachmentId 下载走 v1 `/attachments/:id/url`；错误不产生虚假 token）。
- **PHASE06 旧回归脚本 D-13 断言**：已按新契约更新并保留旧失败日志；非产品缺陷。

## 残余风险结论

- 代码层可控制缺陷均已修复并有实测证据；仍存在 4 类外部依赖/后端后续事项（KI-01/02/04/05/06）。这些不阻止进入正式发布审批材料审查，但**阻止宣布生产 READY**；需 ChatGPT 独立验收判定是否接受分批关闭。
