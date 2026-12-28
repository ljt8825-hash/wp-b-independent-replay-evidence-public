# Sprint-07 WP-E：真实 COS 与微信接入准备

状态：
- COS：`EXTERNAL_BLOCKED`（无独立测试桶与最小权限子账号凭据；未发起任何真实 COS 请求，未触碰生产 COS 桶）
- 微信小程序：`EXTERNAL_BLOCKED`（无独立测试 AppID/Secret 凭据；未执行真实 `code2session` 登录；未修改 `D:\WeChatProjects\miniprogram-1` 原始项目）
- Mock/单元/隔离库测试结果仅作自动化证据，**不得**作为真实 COS 或真实微信登录通过证据。

## 一、COS 接入准备

### 1.1 附件服务实现核查（12 项）

| # | 核查项 | 代码位置 | 核查结论 |
| --- | --- | --- | --- |
| 1 | 附件服务实现 | `server/services/attachmentStorage.js`（`CosXmlStorage`/`MockAttachmentStorage`/`createStorageFromEnv`）、`server/services/attachmentService.js`、`server/services/attachmentGcService.js`、`server/routes/mobileV1Attachments.js` | 已实现存储抽象、上传/绑定/下载签名/孤儿清理与 GC 补偿任务（迁移 005 `attachment_storage_gc_tasks`） |
| 2 | COS 配置读取 | `attachmentStorage.js` 从环境读取 `COS_SECRET_ID`/`COS_SECRET_KEY`/`COS_BUCKET`/`COS_REGION`、`ATTACHMENT_STORAGE_DRIVER`；`attachmentService` 读取 `COS_ORPHAN_CRITICAL` | 配置来自环境变量，不在代码/仓库中硬编码密钥；当前进程均未设置 → 真实 COS 未验证 |
| 3 | 私有桶要求 | `attachmentStorage.js` 使用 COS XML 签名（`getSignedUrl`）生成短时签名 URL；Mock 仅在测试/本地 | 设计面向私有桶（短时签名访问）；需真实测试桶（私有读写）验证 |
| 4 | 最小权限 | 存储实现仅调用 PutObject/GetObject/DeleteObject/HeadObject 等对象级操作 | 运维需创建仅授予测试桶对象读写的 CAM 子账号（禁止主账号密钥） |
| 5 | 上传流程 | `attachmentService.uploadAttachment`：先写入 staging（对象存储）→ 落库 → 落库失败补偿删除 → 补偿失败写 GC 任务 | 静态/单测覆盖；真实桶未验证 |
| 6 | 附件元数据保存 | `biz_attachments`（迁移 001）：biz_type/biz_id、object_key、uploader、size、mime、status(staging/bound)、时间戳；非法/未绑定/越权返回 403 `ATTACHMENT_FORBIDDEN` | 单测/PG 集成覆盖；真实桶未验证 |
| 7 | 短时签名 URL | `MAX_SIGNED_URL_SECONDS = 600`，`clampExpires` 钳制 `[1, 600]` 秒；`GET /api/mobile/v1/attachments/:id/url` 返回短时 URL | 静态确认；真实签名 URL 生效与过期（403）待测试桶验证 |
| 8 | URL 过期 | `clampExpires` 上限 600s；验证脚本构造过期时间 `nowMs - 3600s` 预期 403 | 脚本已准备；真实桶未验证 |
| 9 | 越权访问 | `getAttachmentDownloadUrl` 校验登录、绑定与 `canViewBoundBusiness` 业务归属；绑定他人上传附件返回 403 | 单测/PG 集成覆盖；真实桶联调未验证 |
| 10 | 解绑、删除与孤儿附件清理 | `cleanupOrphanAttachments` 清理 staging 超期孤儿；`attachment_gc` 任务（活跃对象唯一部分索引、租约 `locked_at/locked_by`、`attempts/next_retry_at/status(dead)`） | 隔离 PG GC 测试覆盖；真实桶未验证 |
| 11 | 真实测试桶执行脚本 | `server/scripts/verify-cos-real-test-bucket.cjs`（Sprint-07 从 Sprint-06 复用到仓库；fail-closed：缺 `ALLOW_REAL_COS_TEST=1`/凭据即 `EXTERNAL_BLOCKED` exit 3；拒绝含 `prod` 或与 `COS_BUCKET` 相同的桶、拒绝 `test-private-bucket` 占位名；仅操作随机 `sprint07-cos-probe/<uuid>/` 前缀并清理） | 无凭据运行输出 `evidence/wp-e/cos-real-verify.json`（status=`EXTERNAL_BLOCKED`, realCosVerified=false） |
| 12 | 9 项验收矩阵 | 见 1.2 | 待真实测试桶凭据执行 |

### 1.2 COS 9 项验收矩阵

| # | 验证项 | 期望结果 | 现有自动化证据（Mock/隔离库/静态） | 真实测试桶状态 |
| --- | --- | --- | --- | --- |
| 1 | 真实上传 put + 元数据（ETag/大小/Content-Type） | 上传成功，Head/回读对象存在 | 单测 Mock | `EXTERNAL_BLOCKED` |
| 2 | 下载回读字节一致（sha256/字节比较） | 完全一致 | 单测 Mock | `EXTERNAL_BLOCKED` |
| 3 | 签名 URL 有效（GET 200） | 有效期内 200 | 单测 Mock | `EXTERNAL_BLOCKED` |
| 4 | 签名 URL 过期拒绝 | 过期返回 401/403 | 单测 + 脚本构造过期 | `EXTERNAL_BLOCKED` |
| 5 | 错误凭据签名/访问拒绝 | 返回 401/403 | 单测 Mock | `EXTERNAL_BLOCKED` |
| 6 | 未知对象 key / 跨桶访问拒绝 | 返回 403/404，不泄露对象存在性 | 单测 Mock | `EXTERNAL_BLOCKED` |
| 7 | 跨部门/越权访问附件 URL | 返回 403 `ATTACHMENT_FORBIDDEN` | 单测 `fix01-attachment-authz` + PG 集成 | `EXTERNAL_BLOCKED` |
| 8 | 上传后落库失败补偿删除 / GC 重试 | staging 对象被补偿删除或写入 GC 任务重试，无孤儿长期残留 | 单测 + 隔离库 GC 测试（Mock） | `EXTERNAL_BLOCKED` |
| 9 | 删除/解绑/孤儿清理 + 日志脱敏 | 删除后不可读；解绑后 403；日志无 SecretKey/无 >600s 长签名 URL | 单测 + 静态检查 | `EXTERNAL_BLOCKED` |

执行命令（凭据就绪后，不得指向生产桶）：
```bash
ALLOW_REAL_COS_TEST=1 \
COS_TEST_BUCKET=hse-attach-test-<random> COS_TEST_REGION=<地域> \
COS_TEST_SECRET_ID=<测试桶子账号> COS_TEST_SECRET_KEY=<子账号密钥> \
node server/scripts/verify-cos-real-test-bucket.cjs <repoRoot> <outJson>
```
脚本输出 `realCosVerified=true` 且 `status=PASS` 才可作为真实 COS 通过证据；同时需在隔离 PG 上用真实桶补跑附件上传→绑定→下载→越权→GC 全链路（Mock 不能替代）。

## 二、微信小程序接入准备

### 2.1 现有链路核查（8 项）

| # | 核查项 | 代码位置/结论 |
| --- | --- | --- |
| 1 | 登录、绑定、刷新、解绑链路 | `server/routes/wechatAuth.js`：`POST /api/wechat-auth/login`（公开白名单，code→openid/unionid→绑定查询→已绑定签 token / 未绑定返回 5 分钟 bindTicket）、`/bind`（密码 bcrypt + 事务锁绑定 + 一微信一账号/一账号一微信 409）、`/refresh`（旋转 refresh token）、`/unbind`（需 JWT+当前密码，旧 jti 黑名单）、`/admin/unbind`（admin/system_admin） |
| 2 | `code2session` 调用 | `wechatBindingService.createDefaultWxCode2Session` 调用微信 `jscode2session`；单测用 Mock 注入；真实调用需测试 AppID/Secret |
| 3 | `WX_MINIPROGRAM_SECRET` 缺失时 fail-closed | `wechatBindingService.js:47-49`：`WX_MINIPROGRAM_SECRET || WX_MINIPROGRAM_APPSECRET` 均缺失时抛 `ContractError(503, WECHAT_CONFIG_MISSING, '微信小程序服务端密钥未配置')` → `/api/wechat-auth/login` 503，无回退/无绕过 |
| 4 | 微信身份与 HSE 员工身份绑定 | `wechat_user_bindings` 表持久化 openid/employee；`resolveAuthenticatedEmployee` 员工身份链；绑定员工与微信绑定必须一致 |
| 5 | 员工、网格长、管理人员权限边界 | `createMobileAuthGuard` 校验 JWT+活跃绑定+员工身份；业务接口按角色/网格范围鉴权；PG 集成 13 tests 覆盖 401、/me、roster 范围、跨部门拒绝等（隔离库） |
| 6 | 失效 Token、跨部门访问和越权操作 | 单测 `r03-closure-wechat-auth`/`r03-wechat-binding` + PG 集成覆盖；真实环境需真机复核 |
| 7 | 小程序统一入口 | `miniprogram/miniprogram/api/client.ts` 仅允许 `/api/mobile/v1/*`（本地拒绝旧 `/api/mobile/*` 非 v1）；`miniprogram/miniprogram/utils/config.ts` 默认 `API_BASE='https://njbkxxhpt.cn'` |
| 8 | 原始 D 盘项目保护 | `D:\WeChatProjects\miniprogram-1`（appid `wx95fb0d2562b4e5a3`）只读未改动；Sprint-07 未写入 D 盘小程序目录；仓库工作副本为 `miniprogram/` |

### 2.2 测试 AppID 与 Secret 接入说明（受控注入，不入库、不写入证据）

1. **推荐方案 A（独立测试小程序）**：在公司主体下创建/使用独立测试小程序 AppID，获取测试 AppSecret；后端以
   `WX_MINIPROGRAM_APPID=<test appid>`、`WX_MINIPROGRAM_SECRET=<test secret>`、`WECHAT_BIND_TICKET_SECRET=<独立随机值>`
   启动在**隔离库**（如 `test_sprint07_wx_01`）与隔离端口（如 `PORT=3106`，`NODE_ENV=development`，`FEISHU_SYNC_ENABLED=false`，`ATTACHMENT_STORAGE_DRIVER=mock`）。
2. **方案 B（现有 AppID 的测试环境密钥）**：仅允许在隔离后端/预发环境联调，不得在生产后端直接联调，不得将真实 openid 写入生产库。
3. 微信公众平台后台配置：开发管理 → 开发设置 → 服务器域名（request 合法域名指向隔离/预发 API 域名）；测试 AppID 可见范围设为「企业内」体验版，仅内部员工/网格长/项目管理人员使用；**不开放公众注册**。
4. 开发者工具侧：可复制仓库 `miniprogram/` 到独立临时目录构建，**禁止覆盖/删除/重建 `D:\WeChatProjects\miniprogram-1`**；真机测试使用体验版二维码，仅限授权内部体验成员。
5. 任何真实 AppSecret/openid/token 不得写入仓库、证据包或日志；测试完成后在隔离库清理测试绑定。

### 2.3 真机端到端测试清单（具备凭据后执行）

| # | 步骤 | 通过标准 | 当前状态 |
| --- | --- | --- | --- |
| 1 | 真机打开测试小程序（体验版），触发 `wx.login` | 请求仅发往 `/api/wechat-auth/login`，无旧 `/api/mobile/*`（非 v1） | `EXTERNAL_BLOCKED` |
| 2 | 首次登录未绑定 | 返回 `bound:false` + bindTicket（5 分钟有效） | `EXTERNAL_BLOCKED` |
| 3 | 输入员工账号密码绑定 | 200 返回 access/refresh token + 员工信息；`sys_operation_log` 记录 `wechat_login`/`wechat_bind` | `EXTERNAL_BLOCKED` |
| 4 | 同一微信重复绑定另一账号 / 同一账号绑定另一微信 | 409，绑定关系不被破坏 | 单测通过；真机待测 |
| 5 | 业务主流程：隐患提交/整改/复查、巡查提交、派发任务、培训提交 | 全部成功且请求前缀 `/api/mobile/v1/*`；PG 落库+Outbox 同事务 | 隔离库 PG 集成通过（种子会话）；真机待测 |
| 6 | 附件上传与下载（真机，Mock 或测试桶） | 上传成功、获取短时签名 URL、越权访问 403 | `EXTERNAL_BLOCKED` |
| 7 | 失效/被篡改 token、解绑后旧 token | 401；解绑后刷新/业务请求拒绝 | 单测/PG 集成通过；真机待测 |
| 8 | 跨部门/越权：普通员工访问他部门 roster/隐患/附件 | 403 拒绝，无数据泄露 | 单测/PG 集成通过；真机待测 |
| 9 | 角色边界：员工 / 网格长 / 项目管理人员 | 仅可执行授权操作；未授权角色写接口 403 | 单测/PG 集成通过；真机待测 |
| 10 | 抓包/服务端日志复核 | 0 条直连 PG、0 条直调飞书、0 条旧 `/api/mobile/*`（非 v1）；日志无 token/secret | 静态通过；真机待测 |
| 11 | 刷新与解绑链路 | refresh 旋转成功；unbind 后旧 access/refresh 均失效 | 单测通过；真机待测 |
| 12 | 原始 D 盘小程序未改动 | 文件清单/hash 前后一致（只读核对） | 通过（本轮未写入 D 盘） |

执行参考命令（隔离环境）：
```bash
# 隔离库 + 隔离后端（凭据通过受控环境注入，不写入命令行历史/仓库）
DB_NAME=test_sprint07_wx_01 R03_TEST_PG_DBNAME=test_sprint07_wx_01 ALLOW_INTEGRATION_TESTS=true \
WX_MINIPROGRAM_APPID=<test appid> WX_MINIPROGRAM_SECRET=<test secret> PORT=3106 NODE_ENV=development \
FEISHU_SYNC_ENABLED=false ATTACHMENT_STORAGE_DRIVER=mock node app.js
# 真机/体验版操作后留存请求日志与结果；真实 code 由小程序 wx.login 动态获取，不手工伪造。
```

## 三、解除条件

- **COS**：提供独立测试桶 + 仅该桶对象读写权限的子账号凭据 → 运行 `verify-cos-real-test-bucket.cjs` 得 `realCosVerified=true` + 隔离 PG 真实桶链路测试通过 → 升级为 `PASS`；否则保持 `EXTERNAL_BLOCKED`。
- **微信**：提供独立/授权测试 AppID 的 `WX_MINIPROGRAM_SECRET` → 在隔离后端完成真实 `code2session` 登录/绑定/业务/负向与真机清单全部通过并留存日志 → 升级为 `PASS`；否则保持 `EXTERNAL_BLOCKED`。
- 任何生产 COS 桶/生产微信 Secret 的变更需另行审批（`EXTERNAL_APPROVAL_REQUIRED`），本轮不执行。