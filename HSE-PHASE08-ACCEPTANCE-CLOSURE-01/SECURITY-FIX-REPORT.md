# SECURITY-FIX-REPORT — HSE-PHASE08-ACCEPTANCE-CLOSURE-01

本文件为 WP01 复核的简要安全回执，完整源码/行号/测试见 `WP01-SECURITY-REVIEW.md`。

## 状态

**PASS（代码级）；真实对象存储与真机 NOT_RUN。** 未修复代码级 P0/P1：无。原 P0 预签名 URL 下载泄漏 HSE Token 已在固定前端候选 `17ff3f4dcb5d62cf2991ad3441395efea506edc8` 中修复（WP01 提交 `dfefdfe5…`），本轮在独立验收 worktree 未改源码复核。

## 关键确认

- 获取数字附件预签名 URL：`request('/api/mobile/v1/attachments/:id/url')` 带 HSE Bearer（仅 HSE API）。
- 预签名 URL 下载：`cacheDownloadedFile(url)` 不传 headers，真实 `wx.downloadFile` options 无 `header`/`Authorization`/HSE Token（DL-U15..U18 直接捕获 options）。
- 历史非数字 token：先带 Bearer 查 legacy v1，仅 404 回退旧同源 `/api/mobile/photo?ft=` 并维持原认证（DL-U19..U22、U40..U46）。
- URL 校验：仅 https 绝对地址、拒绝 http/伪协议/userinfo/控制字符/反斜杠/相对路径/空值/超长等（DL-U01..U14、U23..U30）。
- 401 清会话并 reLaunch 不下载；403/500/异常响应/网络超时受控失败（DL-U31..U34、U40..U45）。
- 全仓静态扫描：仅 `request.ts` 使用 `wx.downloadFile`/`wx.uploadFile`；Authorization 仅 request/uploadPhoto/历史同源下载三处；目标固定 `API_BASE`（DL-U35..U39）。

## 残余风险

- `normalizePresignedDownloadUrl` 为语法校验，未做对象存储主机 allowlist，端口 `\d{1,5}` 未限制 1..65535；因下载不带 HSE 认证头，不构成 Token 泄漏，记 P3 后续加固。
- 真实对象存储预签名行为与真机下载未验证（NOT_RUN / EXTERNAL_DEPENDENCY）。

## 测试结果

`node <EV>/tools/phase08-security.test.cjs <FE> <EV>/logs/phase08-security-results.json` → exit 0，**46/46 PASS**；日志 `logs/phase08-security.log`。
