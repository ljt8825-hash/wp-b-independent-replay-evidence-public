# 05 · WP-E：真实 COS 与微信接入准备

**工作线状态：`EXTERNAL_BLOCKED`（COS：无独立测试桶与最小权限子账号凭据；微信：无独立测试 AppID/Secret 凭据；均未发起真实外部调用，未触碰生产 COS 桶，未修改 `D:\WeChatProjects\miniprogram-1` 原始小程序）**

## 1. 交付物

| 交付物 | 位置 | 说明 |
| --- | --- | --- |
| COS/微信接入准备文档 | `docs/HSE-SPRINT07-WP-E-COS-WECHAT-READINESS.md`；证据副本 `evidence/wp-e/` | COS 12 项核查 + 9 项验收矩阵 + 执行命令；微信 8 项链路核查 + 测试 AppID/Secret 接入说明 + 12 项真机清单 |
| COS 真实测试桶验证脚本 | `server/scripts/verify-cos-real-test-bucket.cjs` | 从 Sprint-06 复用到仓库并适配 `sprint07-cos-probe/<uuid>/`；fail-closed：缺 `ALLOW_REAL_COS_TEST=1`/凭据→ `EXTERNAL_BLOCKED` exit 3；拒绝含 `prod` 或与 `COS_BUCKET` 相同的桶、拒绝占位桶名；探针对象结束前删除 |
| COS 无凭据运行证据 | `evidence/wp-e/cos-real-verify.json` | `status=EXTERNAL_BLOCKED`、`realCosVerified=false`、exit 3（未发起任何真实 COS 调用） |
| 微信凭据探测参考 | `evidence/wp-e/wechat-credential-probe-sprint06.json` | Sprint-06 探测：`WX_MINIPROGRAM_APPID`/`WX_MINIPROGRAM_SECRET` 未设置；D 盘原始小程序只读；开发者工具 CLI 存在 |

## 2. COS 附件服务核查（12 项）

| # | 核查项 | 代码位置 | 核查结论 |
| --- | --- | --- | --- |
| 1 | 附件服务实现 | `server/services/attachmentStorage.js`（`CosXmlStorage` / `MockAttachmentStorage` / `createStorageFromEnv`）、`attachmentService.js`、`attachmentGcService.js`、`server/routes/mobileV1Attachments.js` | 已实现存储抽象、上传/绑定/下载签名/孤儿清理/GC 补偿（迁移 005 `attachment_storage_gc_tasks`） |
| 2 | COS 配置读取 | `attachmentStorage.js` 读 `COS_SECRET_ID`/`COS_SECRET_KEY`/`COS_BUCKET`/`COS_REGION`/`ATTACHMENT_STORAGE_DRIVER`；`attachmentService` 读 `COS_ORPHAN_CRITICAL` | 密钥仅来自环境变量，无硬编码；当前进程均未设置 → 真实 COS 未验证 |
| 3 | 私有桶要求 | `CosXmlStorage` 手写 COS XML 签名，`getSignedUrl` 生成短时签名 URL；`MockAttachmentStorage` 仅测试/本地；`createStorageFromEnv` 生产默认 COS，生产下 mock 被 fail-closed 拒绝（除非 `ALLOW_MOCK_STORAGE_IN_PROD=true`） | 设计面向私有桶；待真实私有测试桶验证 |
| 4 | 最小权限 | 仅对象级 Put/Get/Delete/Head 操作 | 运维需创建仅授予测试桶对象读写的 CAM 子账号（禁止主账号密钥） |
| 5 | 上传流程 | `uploadAttachment`：staging 写对象存储 → 落库 → 落库失败补偿删除 → 补偿失败写 `attachment_storage_gc_tasks` | 单测/Mock 覆盖；真实桶未验证 |
| 6 | 附件元数据保存 | `biz_attachments`（迁移 001）：biz_type/biz_id、object_key、uploader、size、mime、status(staging/bound)、时间戳 | 单测/PG 集成覆盖；真实桶未验证 |
| 7 | 短时签名 URL | `MAX_SIGNED_URL_SECONDS = 600`，`clampExpires` 钳制到 `[1, 600]` 秒；`GET /api/mobile/v1/attachments/:id/url` | 静态确认；真实签名/过期待测 |
| 8 | URL 过期 | 上限 600s；验证脚本构造 `nowMs - 3600s` 过期探测，预期 401/403 | 脚本已准备；真实桶未验证 |
| 9 | 越权访问 | `getAttachmentDownloadUrl` 校验登录、绑定与 `canViewBoundBusiness`；绑定/下载他人附件返回 403 `ATTACHMENT_FORBIDDEN` | 单测 `fix01-attachment-authz` + PG 集成覆盖；真实桶联调未验证 |
| 10 | 解绑、删除与孤儿清理 | `cleanupOrphanAttachments` 清理 staging 超期孤儿；GC 任务表含活跃对象唯一部分索引、租约 `locked_at/locked_by`、`attempts/next_retry_at/status(dead)`；`attachmentGcService` 幂等重试 | 隔离库 PG GC 测试 **6/6 通过**（Mock）；真实桶未验证 |
| 11 | 真实测试桶执行脚本 | `server/scripts/verify-cos-real-test-bucket.cjs` | 已交付并在无凭据模式验证 fail-closed（`cos-real-verify.json`） |
| 12 | 9 项验收矩阵 | 见第 3 节 | 状态均 `EXTERNAL_BLOCKED`（真实桶部分） |

## 3. COS 9 项验收矩阵

| # | 验证项 | 期望结果 | 现有自动化证据（Mock/隔离库/静态） | 真实测试桶状态 |
| --- | --- | --- | --- | --- |
| 1 | 真实上传 put + 元数据（ETag/大小/Content-Type） | 上传成功、对象存在 | 单测 Mock | `EXTERNAL_BLOCKED` |
| 2 | 下载回读字节一致（sha256/字节比较） | 完全一致 | 单测 Mock | `EXTERNAL_BLOCKED` |
| 3 | 签名 URL 有效（GET 200） | 有效期内 200 | 单测 Mock | `EXTERNAL_BLOCKED` |
| 4 | 签名 URL 过期拒绝 | 401/403 | 单测 + 脚本构造过期 | `EXTERNAL_BLOCKED` |
| 5 | 错误凭据访问拒绝 | 401/403 | 单测 Mock | `EXTERNAL_BLOCKED` |
| 6 | 未知 key / 跨桶访问拒绝 | 403/404，不泄露对象存在性 | 单测 Mock | `EXTERNAL_BLOCKED` |
| 7 | 跨部门/越权访问附件 URL | 403 `ATTACHMENT_FORBIDDEN` | 单测 + PG 隔离库 mobile-v1 13/13 | `EXTERNAL_BLOCKED` |
| 8 | 上传成功落库失败补偿删除 / GC 重试 | 补偿删除或写 GC 任务重试，无长期孤儿 | 单测 + 隔离库附件 GC 6/6（Mock） | `EXTERNAL_BLOCKED` |
| 9 | 删除/解绑/孤儿清理 + 日志脱敏 | 删除后不可读；解绑后 403；日志无 SecretKey、无 >600s 长签名 URL | 单测 + 静态检查（仅记录 objectKey/err.name/err.code） | `EXTERNAL_BLOCKED` |

执行命令（凭据就绪后，严禁指向生产桶）：
```bash
ALLOW_REAL_COS_TEST=1 COS_TEST_BUCKET=hse-attach-test-<random> COS_TEST_REGION=<地域> \
COS_TEST_SECRET_ID=<测试桶子账号> COS_TEST_SECRET_KEY=<子账号密钥> \
node server/scripts/verify-cos-real-test-bucket.cjs <repoRoot> <outJson>
```
仅当输出 `status=PASS` 且 `realCosVerified=true`，并在隔离 PG 上用真实桶补跑附件上传→绑定→下载→越权→GC 全链路后，真实 COS 才可标 `PASS`；Mock 不得作为真实 COS 通过证据。

## 4. 微信小程序核查（8 项）

| # | 核查项 | 结论 |
| --- | --- | --- |
| 1 | 登录、绑定、刷新、解绑链路 | `server/routes/wechatAuth.js`：`POST /api/wechat-auth/login`（公开白名单，code→openid/unionid→绑定查询→已绑定签 token / 未绑定返回 5 分钟 bindTicket）、`/bind`（bcrypt 密码 + 事务 `FOR UPDATE` 锁绑定 + 一微信一账号/一账号一微信 409）、`/refresh`（旋转 refresh token，解绑/停用/员工不一致/早于绑定时间 401/409/403）、`/unbind`（需 JWT+当前密码，access/refresh jti 加入黑名单）、`/admin/unbind`（`requireRole('admin','system_admin')`） |
| 2 | `code2session` 调用 | `wechatBindingService.createDefaultWxCode2Session` 调微信 `jscode2session`；单测用 Mock 注入；真实 code2session 需测试 AppID/Secret |
| 3 | `WX_MINIPROGRAM_SECRET` 缺失 fail-closed | `wechatBindingService.js:47-49` 读取 `WX_MINIPROGRAM_SECRET \|\| WX_MINIPROGRAM_APPSECRET`，均缺失抛 `ContractError(503, WECHAT_CONFIG_MISSING, '微信小程序服务端密钥未配置')` → `/api/wechat-auth/login` 503，无回退 |
| 4 | 微信身份与 HSE 员工身份绑定 | `wechat_user_bindings` 持久化 openid/employee 绑定；`resolveAuthenticatedEmployee` 员工身份链；登录时绑定员工一致性校验 |
| 5 | 员工、网格长、管理人员权限边界 | `createMobileAuthGuard` 校验 JWT + 活跃绑定 + 员工身份；业务接口按角色/网格范围鉴权；PG 隔离库 mobile-v1 13/13 覆盖 401、/me、roster 范围、跨部门拒绝等 |
| 6 | 失效 Token、跨部门访问和越权操作 | 单测 `r03-closure-wechat-auth` / `r03-wechat-binding` + PG 隔离库 mobile-v1 13/13 覆盖；真实环境需真机复核 |
| 7 | 小程序统一入口 | `miniprogram/miniprogram/api/client.ts` 仅允许 `/api/mobile/v1/*`（`EXPRESS_V1_PREFIX`），本地拒绝旧 `/api/mobile/*` 非 v1；`miniprogram/miniprogram/utils/config.ts` 默认 `API_BASE='https://njbkxxhpt.cn'`；未发现直连 PG/飞书 |
| 8 | D 盘原始小程序保护 | `D:\WeChatProjects\miniprogram-1`（appid `wx95fb0d2562b4e5a3`）只读未改动；Sprint-07 未写入/覆盖/删除/重建；仓库工作副本为 `miniprogram/` |

## 5. 测试 AppID/Secret 接入说明与真机端到端清单

**接入说明（凭据受控注入，不入库、不写日志）**
1. 推荐方案 A：公司主体下独立测试小程序 AppID + 测试 AppSecret；后端以 `WX_MINIPROGRAM_APPID=<test appid>`、`WX_MINIPROGRAM_SECRET=<test secret>`、`WECHAT_BIND_TICKET_SECRET=<独立随机值>` 启动于**隔离库**（如 `test_sprint07_wx_01`）与隔离端口（`PORT=3106`、`NODE_ENV=development`、`FEISHU_SYNC_ENABLED=false`、`ATTACHMENT_STORAGE_DRIVER=mock`）。
2. 方案 B：使用现有 AppID `wx95fb0d2562b4e5a3` 的**测试环境**密钥，仅隔离后端/预发联调，不得在生产后端直接联调，不得将真实 openid 写入生产库。
3. 微信公众平台后台：开发管理 → 开发设置 → 服务器域名配置隔离/预发 API 域名；测试 AppID 可见范围设为「企业内」体验版，仅公司内部员工、网格长与项目管理人员使用，不开放公众注册。
4. 开发者工具/真机：可复制仓库 `miniprogram/` 到独立临时目录构建；**禁止覆盖/删除/重建 `D:\WeChatProjects\miniprogram-1`**；真机使用体验版二维码且仅授权内部体验成员。
5. 测试完成后清理隔离库测试绑定；任何真实 AppSecret/openid/token 不得写入仓库、证据或日志。

**真机端到端测试清单（12 项，具备凭据后执行）**

| # | 步骤 | 通过标准 | 当前状态 |
| --- | --- | --- | --- |
| 1 | 真机体验版打开小程序，触发 `wx.login` | 仅请求 `/api/wechat-auth/login`，无旧 `/api/mobile/*` 非 v1 | `EXTERNAL_BLOCKED` |
| 2 | 首次登录未绑定 | 返回 `bound:false` + 5 分钟 bindTicket | `EXTERNAL_BLOCKED` |
| 3 | 输入员工账号密码绑定 | 200 返回 token+员工信息；`sys_operation_log` 记录登录/绑定；`last_login_at` 更新 | `EXTERNAL_BLOCKED` |
| 4 | 一微信重复绑他账号 / 一账号绑他微信 | 409，绑定关系不破坏 | 单测通过；真机待测 |
| 5 | 隐患提交/整改/复查、巡查提交、派发任务、培训提交 | 全部成功且请求前缀 `/api/mobile/v1/*`；PG+Outbox 同事务 | 隔离 PG 测试通过（种子会话）；真机待测 |
| 6 | 附件上传与下载（真机，Mock 或测试桶） | 上传成功、取得 ≤600s 签名 URL、越权 403 | `EXTERNAL_BLOCKED` |
| 7 | 失效/篡改 token、解绑后旧 token | 401；解绑后刷新/业务请求拒绝 | 单测/PG 集成通过；真机待测 |
| 8 | 跨部门/越权访问他部门 roster/隐患/附件 | 403，无数据泄露 | 单测/PG 集成通过；真机待测 |
| 9 | 角色边界（员工/网格长/项目管理人员） | 仅授权操作；未授权写接口 403 | 单测/PG 集成通过；真机待测 |
| 10 | 抓包与服务端日志复核 | 0 条直连 PG、0 条直调飞书、0 条旧 `/api/mobile/*` 非 v1；日志无 token/secret | 静态通过；真机待测 |
| 11 | 刷新与解绑 | refresh 旋转成功；unbind 后旧 access/refresh 均失效 | 单测通过；真机待测 |
| 12 | 原始 D 盘小程序未改动 | 文件清单/hash 前后一致（只读核对） | 通过（本轮未写入 D 盘） |

## 6. 状态与解除条件

- **COS**：提供独立测试桶 + 最小权限子账号凭据 → 运行 `server/scripts/verify-cos-real-test-bucket.cjs` 得 `realCosVerified=true` 且隔离 PG 真实桶链路全通过 → 升级 `PASS`；当前 `EXTERNAL_BLOCKED`。
- **微信**：提供独立/授权测试 AppID 的 `WX_MINIPROGRAM_SECRET` → 在隔离后端完成真实 `code2session` 登录/绑定/业务/负向与真机 12 项清单并留存日志 → 升级 `PASS`；当前 `EXTERNAL_BLOCKED`。
- 任何生产 COS 桶或生产微信 Secret 变更需另行审批（`EXTERNAL_APPROVAL_REQUIRED`），本轮不执行。