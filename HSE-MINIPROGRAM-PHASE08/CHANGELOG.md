# CHANGELOG — HSE-MINIPROGRAM-PHASE08

## 小程序候选（`integration/hse-miniprogram-phase08-release-closure`）

### `dfefdfe5e362851fd57c2437ae16b5b3146bed8b` — WP01 下载认证隔离（P0）

- `miniprogram/utils/contracts.ts`：新增 `normalizePresignedDownloadUrl`，仅接受绝对 `https://` URL；拒绝 `http:`、协议相对、`javascript:`、`data:`、userinfo、空白/控制字符、反斜杠、非法主机/端口、超过 4096 字符的地址。
- `miniprogram/utils/request.ts`：
  - 数字 attachment ID 仍先带 `Authorization: Bearer <HSE Token>` 请求 `/api/mobile/v1/attachments/:id/url`。
  - 校验返回的预签名 URL 后调用 `cacheDownloadedFile(url, session ? { Authorization ... } : {})`。
  - 保留历史非数字 token 路径的认证语义（由 WP03 提交继续调整为 v1 优先/404 回退）。
  - `cacheDownloadedFile` 增加显式 `res: any` 类型标注，保持 `tsc --skipLibCheck` 零错误。

### `17ff3f4dcb5d62cf2991ad3441395efea506edc8` — WP03 历史照片兼容

- `miniprogram/utils/request.ts`：
  - 非数字或 `0` 的附件 token 先带 HSE Bearer 请求 `/api/mobile/v1/attachments/legacy/:token/url`。
  - 成功且 URL 通过 `normalizePresignedDownloadUrl`：不带 Authorization 下载预签名直链。
  - 仅 HTTP 404 时回退 `API_BASE + /api/mobile/photo?ft=<encoded>` 并保持原同源 Bearer 行为。
  - 401 清会话并 reLaunch；403/500/`success=false`/异常 URL 一律拒绝且不回退。
  - 空 token 直接拒绝。

相对 PHASE07：2 文件，+58 / -13；未修改 AppID、`app.json`、认证/登录/权限/API_BASE 配置、第三方依赖，未修改任何页面文件。

## 后端伴生候选（独立仓库 `integration/hse-phase08-mobile-attachment-binding`）

### `770627940627fdfe307288320fc43b74111883a0` — WP02 附件业务绑定闭环

- `server/services/mobileV1OpsService.js`（+221 / -73）：
  - 新增 `numericAttachmentIds`（仅 `[1-9]\d*` 去重；历史非数字 token 保留 JSON，不做绑定）、`bindNumericAttachments`、`runServiceTransaction`（事务内 `ContractError` 先回滚再转受控 4xx，避免 500）。
  - 在事务内调用现有 `bindAttachments`：
    - `submitPatrol`：`patrol/scene`
    - `attachPatrol`：仅新增 token 绑定 `patrol/rectify` 或 `scene`，重复 token 幂等
    - `completeTask`：任务行 `FOR UPDATE` 后绑定 `patrol/rectify`
    - `submitHazard`：`hazard/scene`，重复提交幂等跳过绑定
    - `rectifyHazard`：`hazard/rectify`
    - `submitTraining`：`signTokens→sign`、`sceneTokens→scene`
    - `submitOnboard`：六个拍照位逐槽位绑定 `duty/companyExam/deptExam/teamExam/threeViol/induction`
  - `enrichTrainingRows` 从 `biz_attachments(status='bound', biz_type='training_activity')` 回填各槽位 token，接入培训提交/详情/列表/审核/待办读取。
  - 未修改后端公共响应契约、未改数据库结构、未改认证或权限边界。

## 证据与测试资产（不计入产品源码）

- 新增/适配 PHASE08 测试脚本与日志（`tools/`、`logs/`），详见 `TEST-RESULTS.md`。
- 新增 Nginx 评审稿 `reports/nginx-phase08-gw01.conf`（未应用）。
