# 前后端配套发布矩阵（HSE-PHASE08-ACCEPTANCE-CLOSURE-01）

## 1. 候选矩阵

| 部件 | 候选提交 | 必须配套的内容 | 当前状态 |
|---|---|---|---|
| 小程序前端 | repo: 本地 `miniprogram-1`；branch: `integration/hse-miniprogram-phase08-release-closure`；HEAD `17ff3f4dcb5d62cf2991ad3441395efea506edc8`（parent `dfefdfe5e362851fd57c2437ae16b5b3146bed8b`，tree `ea361f7b8e5a82a49f0345c8576918e18add16c6`） | 前端代码（WP01 下载认证隔离 + WP03 历史照片 v1 优先/404 回退）；独立验收 worktree branch `integration/hse-phase08-acceptance-closure-01` 未改源码 | 本地验证；未发布体验版/正式版 |
| 后端 | repo: `https://github.com/ljt8825-hash/HSE.git`；branch: `integration/hse-phase08-mobile-attachment-binding`；HEAD `770627940627fdfe307288320fc43b74111883a0`（parent `96f939f4e598bf52a2ceb89a0d7a7889a1358d1c`，tree `873c7cc75adad032989f08c8cae0fba5bc1f06f9`） | 附件绑定服务（`server/services/mobileV1OpsService.js`，7 类业务端点同事务绑定 + legacy v1 查询）；独立验收 worktree branch `integration/hse-phase08-acceptance-binding-closure-01` | 仅本地存在，未 push、未合并、未部署 |
| 对象存储 | 真实环境（非生产桶/凭据） | 真实桶配置、真实有效凭据、允许预签名域名、真实上传/下载与过期行为 | **NOT_RUN / EXTERNAL_DEPENDENCY**，当前测试仅 `ATTACHMENT_STORAGE_DRIVER=mock` |
| 网关 | 真实环境（非生产） | 正确代理及 R1–R6 路由映射、legacy `/api/mobile/photo?ft=` 兼容层、`Authorization` 仅转发到 HSE API 上游 | 静态 15/15 + 本地 Node 等效代理 16/16；**真实 Nginx NOT_RUN**，未操作生产网关 |

## 2. 只部署前端会出现什么问题？

1. **KI-01 仍存在**：旧后端业务端点（巡查/整改/任务完成/隐患登记/隐患整改/培训/入职培训）仍只把 `photo_tokens` 写入业务 JSON，不调用 `bindAttachments`，附件停留在 `staging`；跨角色审核人员读取附件时仍会得到 403，无法完成“上传→绑定→审核读取”闭环。
2. **新前端 legacy v1 查询落空**：新前端对历史非数字 token 会先请求 `/api/mobile/v1/attachments/legacy/:token/url`；旧后端没有该路由（在本地 Express 直接 404，经拟议 R4 转发后也是旧后端 404），前端只能按 404 回退旧 `/api/mobile/photo?ft=`。若网关未保留旧照片兼容层（或 adopted R5 直接 404），历史照片将不可读。
3. **前端 WP01 安全修复本身仍有效**：HSE Token 只发给 HSE API，预签名下载不带 Authorization；但仅靠前端无法修复附件业务绑定缺失与历史兼容网关依赖。
4. **不能以“只发前端”绕过配套审核**：后端绑定变更是本轮闭环的必要部分。

## 3. 只部署后端会出现什么问题？

1. **旧前端仍存在 P0 下载认证泄漏**：旧前端将含 HSE Session Token 的 Authorization 继续传给对象存储预签名 URL 下载；只部署后端会继续保留该 P0 风险。
2. 旧前端不会调用 `/api/mobile/v1/attachments/legacy/:token/url`，历史 token 仍走旧 `/api/mobile/photo?ft=`；若网关/旧兼容层变化，旧前端历史照片也会受影响。
3. 新后端对旧前端数字 token 的绑定在接口契约上向后兼容（见下），故“后端先行”技术上可兼容，但不解决旧前端 P0，因此**不应作为最终发布态**。

## 4. 前后端是否必须同时发布？

**必须作为同一发布批次配套发布（推荐后端先就绪并验证、前端与网关配置紧随原子切换，整体作为一个 release 验收）。**

- 小程序侧可做灰度，但在旧后端未上线的环境中不得放开提供新业务附件的跨角色审核，否则出现 staging 403 与 legacy v1 404 回退依赖。
- 后端与前端分属两个仓库且后端候选尚未合入/部署；发布前需由 ChatGPT/发布负责人独立验收后，统一纳入生产发布审批（本轮不执行部署）。

## 5. 是否需要数据库迁移？

**不需要新增数据库迁移。**

- 后端候选 `77062794…` 仅改 `server/services/mobileV1OpsService.js`，未新增/修改 `server/db/migrations/*` SQL 文件；其绑定依赖现有 `public.biz_attachments` 表/字段（`status/biz_type/biz_id/slot/sort_no`）与 `public.pg_sync_outbox`、`public.hazards`、`public.grid_inspection_records`、`public.mobile_dispatch_tasks`、`public.training_activity_records` 等既有结构。
- 发布前仍应由 DBA/后端负责人基于目标库既有迁移账本做只读结构核验；本轮未接触生产库，不能代替生产 schema 核验。

## 6. 向后兼容要求

- **API DTO 兼容**：保留 `recordIds`/`record_id`/`hazardId`/`idempotent` 等既有响应字段与状态码；历史非数字 `file_token` 继续以 JSON 保留，不强制转成附件 ID，不删除或覆盖历史 token。
- **数字 token**：旧前端上传返回的数字 `attachmentId` 仍可被新后端绑定；新前端上传/预签名/历史 legacy v1 路径均要求 HSE Bearer，且不把 HSE Authorization 传给预签名 URL。
- **网关兼容**：R1 登录、R2 密码、R3 旧上传→v1 attachments、R4 v1 原样透传、R5 旧 photo 精确规则（与 `/api/mobile/photo-extra` 区分）、R6 旧业务前缀 rewrite→v1；所有 HSE 上游显式转发 Authorization；`/api/mobile/v1/attachments/legacy/:token/url` 命中 R4。
- **历史照片兼容层**：未迁移历史 token 仍返回受控 404 `LEGACY_ATTACHMENT_NOT_MIGRATED`，展示层需保留旧 CF Worker / 旧同源 `/api/mobile/photo?ft=` 兼容层或另立迁移任务；不可通过放宽鉴权/取消认证解决。

## 7. 如何回滚前后端版本？

| 回滚对象 | 目标版本 | 操作建议 |
|---|---|---|
| 小程序前端 | PHASE07 候选 `f3c93821bd4fd6ef4ac77481a40d0aa75738895d`（或发布前已验证的上一稳定版本） | 微信后台回退版本/重新提交审核需按微信发布流程；不得在仍有 P0 的旧版本上长期停留。 |
| 后端 | 父提交 `96f939f4e598bf52a2ceb89a0d7a7889a1358d1c`（`integration/hse-preproduction-fix06-release-hardening`） | 重新部署上一后端构建；只回滚后端会使新前端 legacy v1 404 回退并重新暴露 KI-01 staging 绑定缺失，应尽量与前端成对回滚。 |
| 网关 | 发布前评审通过的旧 Nginx 配置快照 | 运维按变更单回滚配置并 `nginx -t` + 重载；本轮未改生产配置。 |
| 数据库 | 无本轮新增迁移，无需数据库回滚 | 若发布同时包含其他迁移，按该迁移的独立回滚方案执行。 |

**成对回滚原则：** 由于新前端依赖后端 legacy v1 路由与绑定语义、旧前端存在 P0 Token 泄漏风险，建议前后端与网关配置作为一个 release 成对回滚；若发生故障而只能暂时回滚部分，优先保证不恢复旧前端的 P0 下载认证泄漏，并停止跨角色附件审核功能。

## 8. 后端尚未部署时如何阻止错误发布？

发布门禁（在执行任何前端体验版/正式版或生产网关变更前逐项确认）：

1. **提交门禁**：核对后端生产构建来源 commit/tree 确为 `770627940627fdfe307288320fc43b74111883a0` 或经批准的后继提交；核对前端构建确为 `17ff3f4dcb5d62cf2991ad3441395efea506edc8` 或经批准后继；不允许只部署前端。
2. **后端只读探活门禁**：用非生产或受控只读请求验证新后端路由已生效——对不存在/未迁移 token 请求 `/api/mobile/v1/attachments/legacy/__probe__/url` 应返回受控 `404` 且 `errorCode=LEGACY_ATTACHMENT_NOT_MIGRATED`（区别于旧后端无此路由的通用 404）；并确认未认证访问返回 401。
3. **绑定闭环冒烟门禁**：在隔离/预发环境执行 7 类端点（巡查/整改/任务完成/隐患登记/隐患整改/培训 sign/scene/入职六槽位）的一次上传-绑定-审核读取-无权拒绝冒烟，确认审核员 200、viewer 403、匿名 401、绑定失败回滚且无 Outbox 残留。
4. **网关门禁**：在非生产 Nginx 环境执行 `nginx -t` 与 R1–R6/Authorization/legacy 回退验证；真实 Nginx 未通过前不得切生产网关。
5. **前端门禁**：前端发布包必须包含 WP01 下载认证隔离；确认历史 token 404 回退路径和旧照片兼容层可用；真机验证未完成前不得宣称真机通过。
6. **审批门禁**：以上任一未满足即阻止发布，状态保持 `EXTERNAL_APPROVAL_REQUIRED` / `NOT_READY`，不得宣布 `PRODUCTION_READY`。

本轮未接触生产数据库、生产网关或执行生产部署，以上为发布执行清单而非本轮已执行动作。
