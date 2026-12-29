# WP-F：COS 附件与微信小程序身份验证报告

## 1. 微信 D 盘原始项目只读盘点（未写入/未覆盖）

- 路径：`D:\WeChatProjects\miniprogram-1`；只读统计：**157 文件，1,329,792 bytes**（与上轮一致）。
- 文件类型：`.ts`=52、`.json`=38、`.less`=33、`.wxml`=32、`.md`=2；技术栈为 TypeScript + WXML + LESS + `miniprogram-api-typings`（`miniprogram-ts-less-quickstart` 模板）。
- 页面：`miniprogram/app.json` 共 30 个页面，tabBar 4 页（home/check/records/me），业务覆盖巡查、隐患（列表/提交/指派/整改/复核/待办）、培训（每日培训/入场/检查/管理员）、人员/统计/记录等。
- 运行配置：`utils/config.ts` 中 `API_BASE='https://njbkxxhpt.cn'`；`utils/request.ts` 统一 `wx.request` 并携带 `Authorization: Bearer <session.token>`，401 清会话并回登录页；上传/下载分别走 `/api/mobile/upload` 与 `/api/mobile/photo?ft=`。
- 登录与身份：`pages/login/login.ts` 为**手机号 + 密码**登录，调用 `/api/mobile/auth/login`，返回 token/expiresIn/employee；`app.ts` 明确“不做 wx.login 自动换 token，后续接入微信一键登录时补充 openid 绑定流程”。全项目 `/api/mobile/v1` 引用 0 次，旧 `/api/mobile/*` 引用大量存在。
- 关键结论：
  1. D 盘现有项目仍是旧接口 + 手机号密码登录，**未实现 OpenID 与 HSE 员工账号绑定**，未实现仅走 `/api/mobile/v1/*`。
  2. 上传接口返回 legacy `file_token`，注释明确为飞书 `file_token`；该 token 链路属于旧架构，不符合 PG `biz_attachments` + COS 新附件体系。
  3. 项目本身未直接 `wx.request` 飞书 API 或连 PG，业务请求均经 `https://njbkxxhpt.cn` 的旧移动接口；但是否间接写入飞书由服务端旧 Worker 决定（见 WP-E）。
  4. 会话 token/员工角色/禁用/离职处理无法仅靠本地静态确认，需服务端与测试账号联调验证。
- 原始项目未被修改，证据 `evidence/wp-f/wechat-original-inventory.log`。

## 2. 微信身份验证要求与用例矩阵（待测试环境执行）

| 场景 | 预期 | 当前状态 |
|---|---|---|
| `wx.login` 获取 code → 服务端 code2Session 获取 OpenID | 不凭 OpenID 直接授业务权限 | 未联调（无测试 AppID/Secret） |
| OpenID 绑定 HSE 员工账号 | 需员工存在、启用、绑定确认后才签发 HSE 会话 | 未实现/未验证（D 盘项目无绑定流程） |
| 角色权限（乡镇/部门/项目数据范围） | 后端按员工角色与数据范围鉴权，越权返回 403 | 待真实登录联调 |
| 账号禁用 | 禁用员工不能登录/既有会话失效 | 待测（需测试账号与接口） |
| 会话失效/过期 | token 过期/退出后 401，前端回登录页 | 前端 401 处理已静态确认；服务端待测 |
| 员工离职 | 离职禁用/解绑后不能访问业务数据 | 待测试账号验证 |
| API 仅走 HSE Express HTTPS | 所有请求到 Express `/api/mobile/v1/*`；不直连 PG/飞书 | D 盘旧项目为 `/api/mobile/*`，**不满足**；需在独立副本迁移并验证 |
| 真机登录与上传/下载 | 微信真机完成登录、绑定、业务提交、附件上传下载 | 无真机/测试 AppID，未执行 |

- 微信真实登录与员工绑定门禁：**`EXTERNAL_BLOCKED`**（缺测试 AppID、AppSecret、测试账号、真机）；同时存在静态差距：D 盘项目无 OpenID 绑定且仍用旧接口，需在独立副本改造，不得覆盖原项目。

## 3. COS 附件核验

### 3.1 静态审查（候选代码）

- 附件使用 `CosXmlStorage` / `MockAttachmentStorage` 存储抽象；`getSignedUrl` 生成带 `Expires/Signature` 的临时 URL，不泄露 SecretKey，TTL 封顶 600 秒；对象 key 做路径/非法字符校验。
- 附件元数据落 PG `biz_attachments`，业务记录通过附件 ID/业务类型绑定；存在 `attachment_storage_gc_tasks` 关联 GC 任务与重试/补偿状态；相关单测存在于候选仓库（Mock 存储，不代表真实 COS）。
- 设计为私有桶 + 授权签名访问；上传/下载需经移动端鉴权与业务权限校验。

### 3.2 用例矩阵（待测试桶与测试凭据执行）

| 用例 | 验证点 | 状态 |
|---|---|---|
| 私有桶策略 | 匿名 GET/List 被拒；仅签名 URL 或授权身份可读 | `EXTERNAL_BLOCKED` |
| 上传 | 鉴权后上传成功，PG `biz_attachments` 记录 bucket/key/owner/biz 关系；无权限/超大小/非法类型拒绝 | `EXTERNAL_BLOCKED` |
| 下载与过期 URL | 有效签名可下载；过期/篡改签名/越权用户被拒；TTL≤600s | `EXTERNAL_BLOCKED` |
| 附件权限隔离 | 用户 A 不能读取/删除用户 B 或跨乡镇业务附件 | `EXTERNAL_BLOCKED` |
| 附件 GC | 孤儿/补偿删除不误删已绑定业务对象；GC 任务重试/死信可观测 | `EXTERNAL_BLOCKED` |
| 公开访问风险 | 桶 ACL/策略无 public-read；对象 URL 不可匿名枚举 | `EXTERNAL_BLOCKED` |
| 元数据与业务一致性 | 业务提交/撤销时附件绑定/解绑与 PG 事务一致 | `EXTERNAL_BLOCKED`（隔离库有部分 Mock/集成证据，非真实 COS） |

- 参考清单 `reference/WP-D-COS-VALIDATION-CHECKLIST.md`；无测试 COS 桶/CAM 凭据，真实联调状态 **`EXTERNAL_BLOCKED`**。

## 4. 状态

- 微信原项目只读盘点：PASS（157 文件未改动）
- 微信真实登录与员工绑定（门禁12）：`EXTERNAL_BLOCKED`（且 D 盘旧项目静态不满足 OpenID 绑定/仅 `/api/mobile/v1`）
- COS 真实联调（门禁11）：`EXTERNAL_BLOCKED`
