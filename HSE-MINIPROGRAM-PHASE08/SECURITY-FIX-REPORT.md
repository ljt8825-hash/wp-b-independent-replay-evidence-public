# SECURITY-FIX-REPORT — PHASE08 WP01 下载认证隔离（P0）

## 1. 漏洞与影响

PHASE07 的 `miniprogram/utils/request.ts` 在数字 attachment ID 下载流程中：

1. 带 `Authorization: Bearer <HSE Session Token>` 调用 `/api/mobile/v1/attachments/:id/url` 获取预签名对象存储 URL；
2. 把同一份含 HSE Token 的 `headers` 传给 `wx.downloadFile({ url: presignedUrl, header: headers })`。

若预签名 URL 域名属于对象存储而非 HSE API，HSE Session Token 将被发送给对象存储目标域名，属于认证头跨域泄漏（P0）。同时未校验后端返回 URL 的协议与结构，异常 URL 可能被当作可信下载地址。

## 2. 修复内容

### 2.1 URL 白名单校验（`miniprogram/utils/contracts.ts`）

新增 `normalizePresignedDownloadUrl(value: unknown): string | null`（空值返回 null，非法返回 null）：

- 仅接受字符串且长度 `1..4096`；
- 拒绝任何空白、控制字符、反斜杠；
- 仅允许 `https:` 绝对 URL；
- 拒绝 userinfo（`username`/`password`）；
- 拒绝空主机、连续点、非法主机/端口（依赖 `new URL` 解析并检查协议与 hostname/port）；
- 拒绝 `http:`、协议相对 `//`、`javascript:`、`data:`、相对路径。

### 2.2 数字附件下载（`miniprogram/utils/request.ts`）

- 获取预签名地址请求仍使用 `API_BASE` + Bearer Token，继续受 HSE 认证与 401 会话清理逻辑保护；
- 对 `data.url` 或顶层 `url` 兜底值调用 `normalizePresignedDownloadUrl`；
- 校验通过后调用 `cacheDownloadedFile(url)`：**不传 headers/Authorization**；
- 401 走既有清会话/reLaunch，不下载；`success=false`、HTTP 错误、空 URL、畸形响应、超时/网络失败均受控 reject，不返回无效临时文件。

### 2.3 历史接口不误伤（WP03 协同）

- 非数字/`0` 的旧 token 优先走 `GET /api/mobile/v1/attachments/legacy/:token/url`（带 Bearer，统一鉴权）；
- 已迁移：校验后无认证下载预签名直链；
- 仅 HTTP 404 未迁移：回退 `API_BASE + '/api/mobile/photo?ft=' + encodeURIComponent(token)`，并保持原同源 Bearer 行为；
- 401/403/500/`success=false`/异常 URL 不回退；无 session 时不伪造 Authorization。

### 2.4 其他路径排查

自动化静态断言确认：

- 全仓仅 `miniprogram/utils/request.ts` 调用 `wx.downloadFile` 与 `wx.uploadFile`；
- 预签名下载调用未传入任何 `headers` 变量；
- 显式设置 `Authorization` 的位置仅为 HSE `wx.request`、`uploadPhoto` 和同源历史照片回退下载（共 3 处）；
- `wx.request`、`wx.uploadFile`、历史下载目标均固定 `API_BASE` 前缀；
- 未发现其他上传、下载、跳转路径将 Authorization 发往非 HSE API 域名的代码路径。

## 3. 验证结果

- 脚本：`tools/phase08-security.test.cjs`（Node `vm` 转译真实 TS 源，非测试桩替换产品逻辑）
- 结果：**46/46 PASS，exit 0**
- 日志：`logs/download-security.log`、`logs/download-security-results.json`

覆盖：合法 https（含非默认端口大主机名）、http/协议相对/javascript/data/userinfo/空白控制字符/反斜杠/相对路径/空值/超长/非法端口拒绝（DL-U01..14）；v1 取地址仍带 Bearer、预签名下载无 Authorization 且不含 Token（DL-U15..18）；历史已迁移/未迁移 404 回退/特殊字符编码/无 session 不伪造（DL-U19..22、DL-U40..46）；异常响应/失败不下载（DL-U23..34）；全仓静态检查（DL-U35..39）。

## 4. 残余风险

- 真实对象存储域名与真实 `wx.downloadFile` 行为未实测（`REAL_OBJECT_STORAGE_TEST=NOT_RUN`，mock 存储域 `mock-cos.local`）。
- 历史未迁移 `/api/mobile/photo?ft=` 仍由外部旧服务/网关承载，其生产可达性不由本轮验证。
- 代码级 P0 已关闭；无已知未修复代码级 P0/P1 安全问题。
