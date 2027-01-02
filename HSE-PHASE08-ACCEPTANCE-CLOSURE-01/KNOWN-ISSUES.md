# KNOWN-ISSUES — HSE-PHASE08-ACCEPTANCE-CLOSURE-01

## 1. 逐项复核 KI-01 至 KI-08 与 GW-01

| 编号 | 问题 | 本轮独立复核状态 | 分类 | 证据 / 说明 |
|---|---|---|---|---|
| KI-01 | 旧业务端点只写 `photo_tokens`，未 `bindAttachments`，审核员读 staging 附件 403 | **代码已修复并测试通过（后端伴生候选 `77062794…`）** | 本轮代码已修复并测试通过；仍需与前端配套发布 | 仅改 `mobileV1OpsService.js` +221/-73；7 类端点均同事务绑定；28/28 绑定测试 + 6/6 补充测试（含 Outbox 回滚、匿名 401）+ 5 套件/80 Jest；逐端点见 `WP02-ATTACHMENT-BINDING-REVIEW.md` |
| KI-02 | 旧 `/api/mobile/photo?ft=` Express 未挂载，历史照片读取依赖旧兼容层 | **前端兼容已复核并合成测试通过；真实历史数据/旧兼容层未验证** | 代码已修复但缺少真实环境验证 + 外部环境依赖 | 前端仅在同源路径维持 Bearer；真实历史 token/旧 CF Worker/网关兼容为 `NOT_RUN`；10/10 合成测试 |
| KI-03 | `v1/attachments/legacy/:token/url` 未迁移返回 404 | **代码已修复：前端 v1 优先、仅 404 回退旧接口；未迁移数据仍需外部兼容** | 代码已修复但缺少真实环境验证 + 外部环境依赖 | 401/403/500/异常 URL 不回退；未迁移返回 404 `LEGACY_ATTACHMENT_NOT_MIGRATED`；不删除/覆盖历史 token |
| KI-04 | 无隔离对象存储，仅 Mock | **BLOCKED_EXTERNAL_DEPENDENCY / NOT_RUN** | 外部环境或账号权限依赖 | 隔离测试使用 `ATTACHMENT_STORAGE_DRIVER=mock`；禁止使用生产桶；真实预签名下载/上传未验证 |
| KI-05 | 无 Android/iOS 真机与多角色真实账号 | **NOT_RUN** | 外部设备/账号依赖 | 本轮仅微信开发者工具模拟器，不能替代真机 |
| KI-06 | 无 `nginx.exe`，未真实 Nginx 加载验证 | **真实 Nginx NOT_RUN**；静态 15/15 + 本地等效代理 16/16 | 外部环境依赖 | 评审稿未应用生产；未执行 `nginx -t`；未操作生产网关 |
| KI-07 | 上传中退出再进入、真实弱网/断网切换未自动化 | **可安全覆盖部分已验证；真实弱网/退出重进仍 NOT_RUN** | 代码/测试层已覆盖；真实环境验证缺口 | 安全测试覆盖 401/403/500/超时/异常 URL；绑定测试覆盖重复提交/幂等/事务回滚；真实弱网/退出重进/真机 NOT_RUN |
| KI-08 | CFM-02/TIN-03 后端参数校验宽松 | **OBSERVATION — 可接受非阻断遗留（建议后端另行加固）** | 可接受非阻断遗留 | 七页联调仍为 31 PASS/3 BLOCKED/2 OBS/2 CONTRACT_MISMATCH；TIN-03 后端接受缺少 sign/scene tokens 的提交，前端 inspect 页面已强制校验 |
| GW-01 | 旧 `/api/mobile/*` 到 `/v1` 网关映射未在真实 Nginx 验证 | **静态映射与本地等效代理通过；真实 Nginx NOT_RUN** | 配置评审完成，外部 Nginx 依赖 | 36 条前端路径全覆盖 R1–R6，含 legacy v1 R4、R5 精确匹配、`photo-extra` 不误命中、Authorization 显式转发；生产未改 |

## 2. 本轮分类归纳

### 2.1 本轮代码已修复并测试通过

- **WP01 下载认证隔离（原 P0）**：HSE Bearer 只用于 HSE API 取地址请求；`wx.downloadFile` 预签名 URL options 实测不含 Authorization/header/Token；历史同源 `/api/mobile/photo?ft=` 维持原认证；46/46 通过（真实捕获 `wx.downloadFile` 参数 + 全仓扫描）。
- **WP02 附件业务绑定（KI-01）**：后端候选 `77062794…` 将巡查提交、巡查整改追加、任务完成、隐患登记、隐患整改、培训 sign/scene、入职六槽位全部置于同一 PG 事务；28/28 + 6/6 + 80 Jest 通过。
- **WP03 历史照片双路径兼容（KI-02/KI-03 前端部分）**：legacy v1 优先，仅 404 回退旧同源接口；非 404 不回退；10/10 合成测试通过。
- **WP04 网关静态/本地代理**：静态 15/15、本地等效代理 16/16；36 条路径映射与冲突防护通过。
- **模拟器补跑**：26 页渲染全部截图（首次超时后分段补齐，26/26，0 缺失）；26 页 85 项交互 26 页全通过（85/85）。属于模拟器结果，不等于真机。

### 2.2 代码已修复但缺少真实环境验证

- 真实对象存储（隔离桶/凭据、真实预签名 URL 下载与过期）— KI-04、KI-02 环境侧。
- 真实历史生产数据兼容性与旧兼容层（旧 `/api/mobile/photo?ft=` / CF Worker / 网关）— KI-02、KI-03。
- 真实 Nginx 路由、`nginx -t`、上游与旧兼容服务 — KI-06、GW-01。
- 真实 Android/iOS 真机布局、相册、网络切换、断网恢复、上传中退出重进 — KI-05、KI-07。
- 真实飞书 Outbox Worker 消费与异常恢复 — 未连接生产/测试飞书，`EXTERNAL_DEPENDENCY`。

### 2.3 仍需代码/配置工作的遗留（非本轮已修复）

- **KI-08（P2 非阻断）**：`TIN-03` 后端直接 API 仍接受缺少 signTokens/sceneTokens 的培训检查提交；前端表单已拦截，但建议后端增加显式参数校验。
- **KI-02/KI-03 数据侧**：未迁移历史 token 仍需保留旧照片兼容层，或另立独立数据迁移任务（不得删除/覆盖历史 token，不得放宽鉴权）。
- **WP01 加固建议（P3 非阻断）**：`normalizePresignedDownloadUrl` 为语法校验而非对象存储域名 allowlist；端口 `\d{1,5}` 未限制 1..65535。因预签名下载不带 HSE 认证头，不构成 Token 泄漏；后续若前端引入对象存储域名配置，可补 allowlist 与端口范围校验。
- **后端候选尚未 push/合并/部署**：仓库 `ljt8825-hash/HSE` 上该分支当前 HTTP 404，需发布负责人审批与配套发布；本轮不上传业务代码、不合并 main。

### 2.4 外部环境或账号权限依赖

- 隔离对象存储桶与凭据（禁止生产桶）。
- 非生产 Nginx 环境与运维执行权限。
- Android/iOS 真机、微信测试账号、多角色组织权限账号。
- 生产发布审批、后端候选合入后端发布线、DBA 对目标库 schema 的只读核验。
- Windows 桌面保持解锁以运行开发者工具 automator；本轮 21:07/21:17 两次锁屏导致首轮渲染中断与 FIX01 完整回归无法完成。

### 2.5 可接受的非阻断遗留

- TypeScript 全量 `lib.wx.app.d.ts(265,57) TS2344` 为既有类型声明库问题，`--skipLibCheck` 通过，非本轮源码引入。
- 七页联调 3 项外部依赖阻断、2 项 OBSERVATION、2 项既有 CONTRACT_MISMATCH，与 PHASE07/PHASE08 基线持平。
- FIX01 模拟器完整回归本轮 `NOT_RUN`（环境锁屏/超时），未发现产品代码失败证据；photo-grid 独立逻辑测试 15/15 通过，但不冒充模拟器通过。

## 3. 安全风险与 P0/P1 结论

- **未修复代码级 P0：无。** 原 P0 下载认证 Token 泄漏已由 WP01 修复并在真实源码上以 46 项测试复核。
- **未修复代码级 P1：无已确认项。**
- **发布阻断缺口（非代码 P0/P1）：** 后端伴生尚未部署/合入、真实对象存储/真机/真实 Nginx/真实历史数据未验证、FIX01 模拟器回归未完成。
- 结论：`TECHNICAL_STATUS = PASS_WITH_GAPS`；`RELEASE_STATUS = EXTERNAL_APPROVAL_REQUIRED`；**不得宣布 PRODUCTION_READY / PRODUCTION_RELEASE_READY / 真实微信真机通过 / 真实对象存储通过 / 真实 Nginx 通过**。
