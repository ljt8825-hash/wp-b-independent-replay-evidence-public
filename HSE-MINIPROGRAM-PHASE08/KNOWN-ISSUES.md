# KNOWN-ISSUES — HSE-MINIPROGRAM-PHASE08

## 1. PHASE07 KI-01..KI-08 + GW-01 逐项复核

| 编号 | PHASE07 问题 | PHASE08 状态 | 分类 | 证据/说明 |
|---|---|---|---|---|
| KI-01 | 旧业务端点只写 photo_tokens 未 bindAttachments，审核员读 staging 403 | **代码已修复并测试通过（后端伴生分支）** | 本轮代码已修复并测试通过；仍需审批纳入后端发布 | 后端 `77062794…`；28/28 绑定闭环；审核员 200/无权 403/失败回滚/幂等 |
| KI-02 | 旧 `/api/mobile/photo?ft=` 当前 Express 无路由 | **前端兼容已实现并测试；真实旧服务/真实历史数据未验证** | 代码已修复但缺少真实环境验证 + 外部环境依赖 | 仅 404 回退旧同源接口；10/10 合成 token；真实历史数据 NOT_RUN |
| KI-03 | `v1/attachments/legacy/:token/url` 未迁移返回 404 | **已实现前端 v1 优先 + 404 回退；未迁移数据仍依外部方案** | 代码已修复但缺少真实环境验证 + 外部环境依赖 | 10/10；未迁移 token 仍 404 `LEGACY_ATTACHMENT_NOT_MIGRATED`；不删除/覆盖历史 token |
| KI-04 | 无隔离对象存储，仅 Mock | **BLOCKED_EXTERNAL_DEPENDENCY** | 外部环境或账号权限依赖 | `REAL_OBJECT_STORAGE_TEST=NOT_RUN`，`ATTACHMENT_STORAGE_DRIVER=mock`；禁止使用生产桶 |
| KI-05 | 无 Android/iOS 真机与多角色账号 | **NOT_RUN** | 外部设备/账号依赖 | `REAL_DEVICE_TEST=NOT_RUN` |
| KI-06 | 无 `nginx.exe`，未真实 Nginx 加载验证 | **真实 Nginx NOT_RUN**；静态 15/15 + 本地等效代理 16/16 已做 | 外部环境依赖 | 评审稿未应用未 `nginx -t`；未操作生产网关 |
| KI-07 | 上传中退出再进入、真实弱网/断网切换未自动化 | **部分可做已验证；真实弱网/退出重进仍未验证** | 代码/单元层已覆盖可安全覆盖部分；真实环境验证缺口 | P0 下载认证 46 项覆盖 401/403/500/超时/异常 URL/网络失败；WP02 覆盖重复提交/重试/并发幂等/事务回滚；真实断网、退出重进 NOT_RUN |
| KI-08 | CFM-02/TIN-03 后端校验宽松 | **OBSERVATION — 非阻断遗留** | 可接受的非阻断遗留问题（建议后端另行加固） | 七页回归 31 PASS/3 BLOCKED/2 OBSERVATION/2 CONTRACT_MISMATCH 与 PHASE07 持平；前端表单已拦截 |
| GW-01 | 旧 `/api/mobile/*` 到 `/v1` 网关映射未在真实 Nginx 验证 | **前缀/精确映射方案完成；真实 Nginx NOT_RUN** | 代码/配置评审稿已完成，外部 Nginx 依赖 | 36 条路径映射，R1–R6，冲突防护，Authorization 显式转发；生产未改 |

## 2. 分类归纳

### 2.1 本轮代码已修复并测试通过

- WP01 预签名 URL 下载认证隔离（P0）：46/46，含静态全仓检查。
- WP02 附件业务绑定闭环（KI-01）：后端伴生提交 `77062794…`，28/28 + 后端 Jest 80/80。
- WP03 前端历史照片双路径兼容（已迁移/未迁移 404 回退/401/403/500/异常 URL 不回退）：10/10 + 安全测试 46/46 中相关用例。

### 2.2 代码已修复但缺少真实环境验证

- 真实对象存储下载/上传、历史已迁移 token 在真实对象存储的预签名行为（KI-04、KI-02 环境侧）。
- 真实 Nginx 语法、上下文、上游与旧兼容服务（KI-06、GW-01）。
- 真实 Android/iOS 设备布局、相册、断网恢复、退出重进（KI-05、KI-07）。
- 本轮模拟器 26 页渲染、85 项交互、FIX01 因 Windows 锁屏阻塞未运行。

### 2.3 仍需外部代码/数据工作的遗留

- KI-02/KI-03：未迁移历史 token 需旧 CF Worker/网关兼容服务保留，或另立数据迁移任务。
- 后端伴生提交 `77062794…` 尚需合并/部署到后端发布线，否则 KI-01 在生产仍生效。
- KI-08 后端直接 API 参数校验宽松为 OBSERVATION，建议另行排期，不影响本轮前端。

### 2.4 外部环境/账号权限依赖

- 隔离对象存储桶/凭据（禁止生产桶）。
- 非生产 Nginx 环境与运维执行权限。
- Android/iOS 真机、微信测试账号、三角色组织权限。
- 解锁 Windows 桌面并允许开发者工具前台渲染（补跑模拟器回归）。
- 后端负责人/ChatGPT 审批后端伴生提交。

## 3. 其他已知事实（继承 PHASE07 KI-09/KI-10）

- **KI-09**：`mock-cos.local` 预签名 URL 不可真实访问，模拟器/本地联调图片展示为 mock；真实下载字节待在对象存储环境验证。
- **KI-10**：`/api/mobile/auth/*` 仅显式映射 login/password；未来新增 auth 路径若直接走 R6 会被改写到 `/v1/auth/*`，需同步更新 Nginx 精确规则。

## 4. P0/P1 风险结论

- **未修复代码级 P0：无。** 已知 P0 已修复并有自动化证据。
- **未修复代码级 P1：无已确认项。**
- **发布级阻断缺口（非代码缺陷）**：真实环境验证与后端伴生合入未完成。因此 `TECHNICAL_STATUS=PASS_WITH_GAPS`、`RELEASE_STATUS=EXTERNAL_APPROVAL_REQUIRED`，不得宣布 `PRODUCTION_READY`。
