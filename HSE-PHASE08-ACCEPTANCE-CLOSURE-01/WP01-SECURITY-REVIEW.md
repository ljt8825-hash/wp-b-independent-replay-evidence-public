# WP01 下载认证安全独立复核（HSE-PHASE08-ACCEPTANCE-CLOSURE-01）

## 1. 复核结论

**PASS（代码级 P0 已修复并复核通过；真实对象存储与真机验证 NOT_RUN）**

- 小程序固定候选：branch `integration/hse-miniprogram-phase08-release-closure`，commit `17ff3f4dcb5d62cf2991ad3441395efea506edc8`，parent `dfefdfe5e362851fd57c2437ae16b5b3146bed8b`，tree `ea361f7b8e5a82a49f0345c8576918e18add16c6`。
- 独立验收分支：`integration/hse-phase08-acceptance-closure-01`，worktree `G:\hse-dashboard\.worktrees\miniprogram-1-phase08-acceptance-closure-01`；产品源码未改，HEAD 与固定候选相同。
- 相对 PHASE07 基线 `f3c93821bd4fd6ef4ac77481a40d0aa75738895d` 的完整改动为 2 文件 +58/-13：`miniprogram/utils/contracts.ts`、`miniprogram/utils/request.ts`；完整补丁见 `FRONTEND-COMMIT-DIFF.patch`。
- WP01 改动提交为 `dfefdfe5e362851fd57c2437ae16b5b3146bed8b`；后续 `17ff3f4…` 为 WP03 历史照片兼容，但两者共同构成当前下载路径，已合并复核。

## 2. 关键源码与调用链

| 检查点 | 源码位置（验收 worktree） | 复核结果 |
|---|---|---|
| 预签名 URL 语法校验 | `miniprogram/utils/contracts.ts:15` `normalizePresignedDownloadUrl` | 仅接受字符串 `https://` 绝对地址；trim 后限长 4096；拒绝 `\u0000-\u0020\u007f` 与反斜杠；拒绝空 authority、authority>255、userinfo `@`、非 `[A-Za-z0-9.-]+(?::\d{1,5})?`、开头/结尾点、连续点 `..`。 |
| HSE API 请求认证 | `miniprogram/utils/request.ts:36-40` `request()` | `opt.auth !== false && session` 时仅向 `API_BASE + path` 设置 `Authorization: Bearer <HSE token>`。 |
| 数字附件取地址 | `request.ts:143-161` `downloadPhoto` | 先调用 `request('/api/mobile/v1/attachments/' + encodeURIComponent(token) + '/url')`，此请求带 HSE Bearer；成功返回后先过 `normalizePresignedDownloadUrl`，再调用 `cacheDownloadedFile(url)`，未传 headers。 |
| 预签名 URL 下载 | `request.ts:111-125` `cacheDownloadedFile(url, headers?)` | 仅当 `headers !== undefined` 才写 `options.header = headers`；预签名调用不传第二参数，因此传给 `wx.downloadFile` 的 options 根本没有 `header` 键。 |
| 历史 token 新路径 | `request.ts:163-171` | 非数字 token 先带 HSE Bearer 调 `/api/mobile/v1/attachments/legacy/:token/url`；仅 HTTP 404 时回退旧接口；401/403/500、`success:false`、异常 URL 均不回退。 |
| 历史同源照片回退 | `request.ts:127-132` `legacyPhotoDownload` | 仅回退到 `API_BASE + '/api/mobile/photo?ft=' + encodeURIComponent(token)`，有 session 时按原逻辑设置 `Authorization: Bearer <token>`；无 session 时为 `{}`，不伪造认证头。 |
| 全仓其他路径 | DL-U35..U39 静态扫描 | 全仓仅 `request.ts` 使用 `wx.downloadFile` / `wx.uploadFile`；显式 `Authorization` 仅出现在 request、uploadPhoto、历史同源下载三处；三处目标均固定 `API_BASE` 前缀。未发现其他上传、下载或跳转泄漏认证头。 |

## 3. 独立测试验证（实际捕获 wx.downloadFile options）

执行命令（PowerShell）：

```text
node <EV>/tools/phase08-security.test.cjs <FE-WORKTREE> <EV>/logs/phase08-security-results.json
```

实际结果：**exit 0，46/46 PASS**；日志 `logs/phase08-security.log`，JSON `logs/phase08-security-results.json`。

重点用例：

- `DL-U15`：`/api/mobile/v1/attachments/301/url` 请求带 HSE Authorization；请求 URL 为 HSE API。
- `DL-U16` / `DL-U17` / `DL-U18`：直接捕获真实传入 `wx.downloadFile` 的完整 options，断言没有 `Authorization` 键、无 `header`、整个 options 序列化不含 HSE Session Token；下载 URL 为对象存储预签名地址。
- `DL-U19`：已迁移历史 token 先查 legacy v1（带 Bearer），随后下载预签名 URL 不带 Authorization。
- `DL-U20` / `DL-U21`：未迁移历史 token（legacy v1 返回 404）回退 `/api/mobile/photo?ft=`，仍按原逻辑带同源 Bearer；特殊字符保持原编码。
- `DL-U22`：无 session 时历史回退不伪造 Authorization。
- `DL-U01..U14`：HTTPS、userinfo、控制字符、反斜杠、相对路径、空值、超长、非法端口/空主机/连续点等校验生效；`http` / `//` / `javascript:` / `data:` 被拒绝。
- `DL-U23..U34` 与 `DL-U40..U46`：HTTP 401 清会话并 reLaunch 且不下载；403、500、空 data、缺少 url、畸形响应、下载 403/过期、网络超时均受控拒绝；legacy v1 的 401/403/500/`success:false`/异常 URL 不回退；数字 `0` 按历史链路处理。
- `DL-U35..U39`：全仓扫描确认无第二处下载/上传点与额外认证头泄漏。

## 4. 主机/端口校验的残余风险判断

`normalizePresignedDownloadUrl` 进行的是**语法级安全校验**，不是对象存储主机白名单：

- 接受任意合法形式的 `https://` 主机，不要求固定为某个 COS/CDN 域名；原因：小程序前端当前没有正式对象存储域名 allowlist，隔离测试使用 `mock-cos.local`，且真实桶/域名属于外部环境配置。
- 端口正则 `\d{1,5}` 未限制在 1..65535（如 `:99999` 语法可通过，交由运行时拒绝）；主机标签未做首尾连字符/DNS 细粒度校验。
- 该残余点**不构成本轮 P0/P1**：预签名下载请求不携带任何 HSE 认证头，HSE Token 不会被发送给该主机；下载结果只作为本地图片临时文件使用。记为 P3 加固建议（后续如引入对象存储域名配置，可加 allowlist 与 `new URL` 端口范围校验）。

## 5. 真实环境边界

- 真实对象存储（真实预签名 URL、真实桶鉴权、真实过期行为）：**NOT_RUN / EXTERNAL_DEPENDENCY**。
- 真实微信真机下载：**NOT_RUN / EXTERNAL_DEPENDENCY**。
- 本报告仅证明真实源码在 Node vm 中直接转译执行并真实捕获 `wx.downloadFile` 传入参数，不等于真实微信客户端/对象存储联调。
