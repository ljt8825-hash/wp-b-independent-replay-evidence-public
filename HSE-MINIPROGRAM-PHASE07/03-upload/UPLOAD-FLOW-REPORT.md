# UPLOAD-FLOW-REPORT — HSE-MINIPROGRAM-PHASE07（WP03 / WP04）

## 1. 上传契约修复（UPL-02 / UPL-03）

| 项目 | 修复内容 |
|---|---|
| 上传路径 | `miniprogram/utils/request.ts`：`POST API_BASE + '/api/mobile/v1/attachments'`（旧 `/api/mobile/upload` 不再由新客户端调用；旧客户端兼容交给 GW-01 网关精确映射） |
| multipart 字段 | `name: 'file'`（与后端 multer 单文件字段一致） |
| 认证头 | `Authorization: Bearer <session.token>`（无会话时为空，后端返回 401；不绕过认证） |
| 状态码/响应 | 接受 HTTP **200 或 201** 且 `body.success === true`；通过 `extractUploadToken` 读取 `data.attachmentId`（新 v1），兼容 `data.file_token`、顶层 `attachmentId/file_token`（历史响应） |
| 无效响应拒绝 | 缺 token / `'null'` / `'undefined'` / `'0'` / 空串 → reject `照片上传响应缺少附件编号`；HTTP 200 非 JSON → reject；不生成虚假 token |
| 错误状态 | 401 → 清会话并 reLaunch 登录页 + reject `登录态已失效`；400/403/404/413/500 使用后端 `message/errorCode`，无则中文回退文案 + `（HTTP xxx）`；`wx.uploadFile fail` → `照片上传失败，请检查网络` |
| 下载契约 | `downloadPhoto(token)`：纯数字 token（新 v1 附件编号）→ 先 `GET /api/mobile/v1/attachments/:id/url`，要求 `success===true` 且 `data.url` 非空，再 `wx.downloadFile` 下载；非数字 token 保留 `/api/mobile/photo?ft=...`（历史兼容，需网关映射） |
| 后端 DDL/路由改动 | **无**；未修改后端源码、未改变 `public.biz_attachments` 结构、未删除历史附件 |
| 已验收 photo-grid 业务契约 | **未修改** `photo-grid.ts`；S15 单测 15/15 PASS；FIX01 模拟器 27/27 PASS（其中 D-13 断言按 PHASE07 UPL-02 新契约更新，旧断言失败日志保留） |

## 2. 专项场景覆盖矩阵

| 场景 | 测试方式 | 证据/用例 | 结果 | 状态口径 |
|---|---|---|---|---|
| 正常选择图片/单张上传 | 模拟器 + 真实本地 API | FIX01 D-01..D-13；UPL-05/06/07（201 + `data.attachmentId='3'` + DB 行） | 通过 | MOCK_TESTED（模拟器）+ LOCAL_API_TESTED（真实本地 API） |
| 多图选择/多张上传 | photo-grid 单测 | S01（max=3 全成功 9 checks）、S10（4 张混合 6 checks）、FIX01 D-03/04/11 | 通过 | MOCK_TESTED |
| 上传成功回传父页面 | photo-grid 单测 + FIX01 | S01/S07/S10；D-04 父页面 `len=2 tokens=TK-PHOTO-1,TK-PHOTO-3`；D-11 共 3 张 | 通过 | MOCK_TESTED |
| 上传失败后重试 | 真实本地 API + 单测 + 模拟器 | UPL-12 损坏 PNG 400 不落库 → 合法 PNG 重试 201 仅净增 1；S07/S08；FIX01 D-09/D-10/D-11 | 通过 | LOCAL_API_TESTED + MOCK_TESTED |
| 删除待上传/失败图片 | photo-grid 单测 + FIX01 | S05（删失败项不动父页面成功照片）、S06；FIX01 D-06/D-07/D-08 | 通过 | MOCK_TESTED |
| 上传中禁止删除/重试/新增 | photo-grid 单测 | S06（9 checks 全部忽略）、W01（上传中无删除入口） | 通过 | MOCK_TESTED |
| 连续快速点击/重复提交 | photo-grid 单测 + 真实本地 API 幂等 | S06；HFM-08 同 `client_request_id` 返回同 id `idempotent=true` DB 1 行；BIND-03 同 `clientRequestId` 返回同活动 id DB 1 行；表单 `submitting` 锁 | 通过 | MOCK_TESTED + LOCAL_API_TESTED |
| 网络中断/恢复重试 | 请求单测 + photo-grid 单测 | UPL-U12 `wx.uploadFile fail(timeout)` → reject `照片上传失败，请检查网络`；S02/S07 失败重试恢复 | 通过（模拟网络失败） | MOCK_TESTED（未做真实断网硬件操作） |
| 弱网/超时 | 代码审查 + 失败模拟 | `uploadPhoto` 设置 `timeout: 60000`，超时走 `fail` 受控提示；UPL-U12 模拟 fail/timeout | 部分覆盖；真实弱网仅真机可测 | MOCK_TESTED / 真机 NOT_RUN |
| 文件大小超限 | 真实本地 API + 单测状态映射 | UPL-04 5MB+ 返回 HTTP 413 `ATTACHMENT_TOO_LARGE`；UPL-U10-413 文案映射 | 通过 | LOCAL_API_TESTED |
| 非法文件类型 | 真实本地 API + 单测 | UPL-03 `text/plain` 返回 400 `ATTACHMENT_INVALID_TYPE`；UPL-U10-400 | 通过 | LOCAL_API_TESTED |
| 文件损坏 | 真实本地 API | UPL-12 损坏内容以 PNG 上传返回 400 不落库（服务端内容校验生效） | 通过 | LOCAL_API_TESTED |
| 上传返回异常（200非JSON/201无token） | 请求单测 | UPL-U08/U09 reject，不返回虚假 token | 通过 | MOCK_TESTED |
| 各 HTTP 错误状态（400/401/403/404/413/500） | 请求单测 + 本地 API 部分 | UPL-U10-400/403/404/413/500、UPL-U11 401 清会话重新登录；本地实测 401/400/413/404 | 通过 | MOCK_TESTED + LOCAL_API_TESTED（403/500 仅 mock） |
| token 过期/无效 | 本地 API（认证接口）+ 请求单测 | AUTH-04 无效 token 401；HFM-12 无效 token 401；UPL-U11 401 清会话并 reLaunch；上传无效 token 单测同走 401 分支 | 通过 | LOCAL_API_TESTED + MOCK_TESTED |
| 服务端拒绝 | 本地 API | UPL-02/03/04、UPL-10、UPL-12 首次 400、BIND-04 400 `ATTACHMENT_INVALID_STATE` | 通过 | LOCAL_API_TESTED |
| 上传中退出页面/退出后重新进入/页面重建状态恢复 | **未自动化** | 需在模拟器/真机人工步骤验证；当前未执行 | **NOT_RUN** | NOT_RUN |
| 附件绑定业务记录 | 本地 API | BIND-01 活动创建 201 → DB `status=bound,biz_type=training_activity,biz_id=1,slot=scene`；BIND-02 绑定后 URL 200；BIND-03 重复提交同活动；BIND-04 重复绑定 400 原绑定不变 | 通过 | LOCAL_API_TESTED |
| 业务详情读取附件 | 本地 API | HFM-09 `/hazard/detail?id=3` 200 `item.recordId=3` 且 `photoTokens` 含附件 `3`；HRC-01 详情 200 | 通过 | LOCAL_API_TESTED |
| 重试不产生重复绑定/记录 | 本地 API | BIND-03 同 clientRequestId 活动行数=1；UPL-12 失败重试净新增=1；HFM-08/07 隐患 DB 1 行 | 通过 | LOCAL_API_TESTED |
| 并发上传保护 | 单测 + photo-grid | S06 上传中重复添加/重试/删除全部忽略 | 通过（逻辑级） | MOCK_TESTED（未做多进程并发压测） |
| 真实对象存储写入/预签名读取/删除 | 无隔离对象存储桶/凭据 | 本地仅 `ATTACHMENT_STORAGE_DRIVER=mock`，URL host `mock-cos.local` | **NOT_RUN** | **BLOCKED_EXTERNAL_DEPENDENCY / REAL_OBJECT_STORAGE_TEST=NOT_RUN** |
| FIX01 回归 | 微信开发者工具模拟器 | `06-regression/fix01.log`：**27/27 PASS**；旧断言失败保留于 `fix01.pre-upl-assert-update.log` | 通过 | MOCK_TESTED（模拟器） |
| S15 回归 | Node vm 转译真实 photo-grid.ts | `06-regression/photo-grid-s15.log` / `.json`：**15/15 PASS** | 通过 | MOCK_TESTED（单元 mock） |
| 契约单元测试 | Node vm 转译真实 TS | `02-contracts/contract-unit.log`：**33/33 PASS**（含 UPL-U01..U15、HFM-U01..U14） | 通过 | MOCK_TESTED（单测） |

## 3. 关键未决缺口（必须如实上报）

1. **KI-01（legacy 业务绑定 status）**：`/api/mobile/v1/activities` 已验证完整 `bindAttachments` 闭环（bound + 业务外键）。但巡查/隐患/培训等 legacy 业务端点只把 `photo_tokens` 字符串数组写入业务 JSON 字段，不更新 `biz_attachments.status`（仍为 `staging`）。上传者本人可读 URL；跨角色审核人读取 staging 附件会被服务端拒绝（staging 仅上传者本人访问）。这是后端 legacy 端点绑定逻辑缺口，不是前端上传契约问题；本轮只读借用后端，**未修改后端**，列为发布前需后端补齐/确认的事项。
2. **KI-02（历史非数字 file_token 照片读取）**：旧 `/api/mobile/photo?ft=` 在当前后端无路由；历史 token 展示依赖外部旧照片服务或迁移。新上传附件已使用数字 attachmentId + v1 `/attachments/:id/url`，不受影响。
3. **KI-03**：真实对象存储、真实弱网/断网硬件切换、上传中退出重进页面状态恢复未验证（外部资源/真机依赖）。

## 4. 测试证据索引

- 源码 diff：`07-release/GIT-DIFF.patch`
- 上传/下载单测：`02-contracts/contract-unit.log`、`contract-unit-results.json`
- 本地 API：`02-contracts/phase07-api-integration.log`、`phase07-api-integration-results.json`
- S15：`06-regression/photo-grid-s15.log`、`photo-grid-s15.json`
- FIX01：`06-regression/fix01.log`、`03-upload/fix01-screenshot-results.json`、`screenshots/phase07-fix01/*.png`
- 失败保留：`06-regression/fix01.pre-upl-assert-update.log`（D-13 旧断言 `/api/mobile/upload` 失败原始日志）
- 手册化未自动化步骤：`05-device/REAL-DEVICE-REPORT.md` 第 4 节“上传中退出/重进与弱网人工步骤”。
