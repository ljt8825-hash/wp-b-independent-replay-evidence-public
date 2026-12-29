# WP-A 专项报告：小程序 API 环境隔离（FIXUP01）

## 1. 结论

- 候选代码实际修复：**PASS**（候选 worktree `F:\hse-production-readiness-fix07-fixup01\worktrees\integration`，分支 `local/hse-production-readiness-fix07-fixup01`，最终 HEAD `69d1bfc10a0234c0df5f4021c9e970f543839fd4`）
- 离线专项测试：**PASS**（Mock wx / TypeScript transpile，无网络、无真实微信/生产 API）
- 真实微信小程序真机/测试 AppID 联调：**EXTERNAL_BLOCKED**
- D 盘原始小程序：**未修改**（157 文件 / 1,329,792 bytes，SHA256 与 FIX07 基线逐文件一致，diff=0）

## 2. 修复内容

1. `miniprogram/miniprogram/utils/config.ts`
   - 移除默认硬编码 `API_BASE = 'https://njbkxxhpt.cn'`。
   - 新增 `MP_BUILD_CONFIG`（默认 `env: 'local'`、`productionEnabled: false`，`localApiBase='http://127.0.0.1:3000'`、`testApiBase='http://127.0.0.1:3100'`、生产基址仅作为 production 配置常量）。
   - 新增 `resolveApiBaseForConfig()`：环境必须为 `local|test|production`；必须读取到运行时 `wx.getAccountInfoSync().miniProgram.envVersion`；映射 `local→develop`、`test→develop|trial`、`production→release`；生产必须显式 `productionEnabled === true`、HTTPS、精确匹配 `https://njbkxxhpt.cn`；local/test 只允许回环或 RFC1918 私网（localhost/127.0.0.1/::1、10/8、172.16-31、192.168/16），禁止生产域名（含子域）及任何公网地址；任一缺失/未知/不匹配在模块加载即抛 `MpApiConfigError`（fail-closed）。
   - 新增 `buildApiUrl()`：仅接受 `/api/` 开头站内路径，拒绝绝对 URL、协议相对 URL、反斜杠、空白/控制字符、`.`/`..`/`%2e%2e` 路径穿越。
   - 新增 `assertDownloadUrlAllowed()`：下载短时 URL 仅允许 http/https 且禁止 userinfo/控制字符；local/test 仅允许回环/私网 Mock COS，禁止生产域名/公网；production 必须公网 HTTPS。
2. `miniprogram/miniprogram/utils/request.ts`
   - 所有 URL 统一走环境配置：刷新 `/api/wechat-auth/refresh`、请求 `buildApiUrl(path)`、上传 `buildApiUrl('/api/mobile/v1/attachments')`、下载授权地址 `buildApiUrl('/api/mobile/v1/attachments/'+id+'/url')`；下载短时 URL 先用 `assertDownloadUrlAllowed()` 校验后再 `wx.downloadFile`。
3. `miniprogram/miniprogram/api/client.ts`
   - 附件上传改走 `buildApiUrl(V1_ATTACHMENT_PATH)`；保留 `classifyApiPath` 对旧 `/api/mobile/*`、绝对 URL、`..` 的拒绝。
4. `miniprogram/miniprogram/pages/me/me.ts`
   - “关于/服务端”不再显示硬编码 `njbkxxhpt.cn`，改为 `getApiDisplayLabel()`（环境 · 当前配置主机）。
5. 测试同步：`r04-t4-miniprogram-mock-wx.unit.test.js` 的 wxMock 增加 `getAccountInfoSync → develop`，生产 URL 断言改为 local 环境 URL；新增 `fixup01-miniprogram-env-isolation.unit.test.js`。

## 3. 测试证据

| 命令/证据 | 结果 |
| --- | --- |
| `fixup01-miniprogram-env-isolation.unit.test.js`（含于 8-suite batch） | PASS（8 tests：默认 local、fail-closed 分支、local/test 禁生产/公网、运行时未知、路径限制、下载 URL 限制、源码统一入口、真实 request 入口拒绝外链） |
| 8-suite batch（run2）`evidence/fixup01-related-suite-run2.log/.json` | 8 suites / 73 tests PASS，exit=0 |
| 首次失败日志（保留）`evidence/fixup01-wpab-unit-run1.*`、`fixup01-related-suite-run1.*` | 测试用例自身断言顺序问题/审计器未解包 `buildApiUrl` 导致初始失败，后修复测试与审计器，未降低门禁 |
| 5-suite 小程序/微信回归 `evidence/wp-c/fixup01-miniprogram-wechat-jest.log/.json` | 5 suites / 71 tests PASS，exit=0 |
| `tsc -p tsconfig.json --noEmit --skipLibCheck` | exit=0；完整 `tsc` exit=2，仅 `typings/types/wx/lib.wx.app.d.ts(265,57)` 库声明错误（同 FIX07 既有现象，非业务代码） |

## 4. 三端地址配置方法

- **微信开发者工具**：保持 `env:'local'` 与默认 `http://127.0.0.1:3000`；详情 → 本地设置勾选“不校验合法域名、web-view（业务域名）、TLS 版本以及 HTTPS 证书”。
- **本地模拟器/Node 单测**：`env` 传 `local` 或 `test`，mock `wx.getAccountInfoSync()` 返回 `{ miniProgram: { envVersion: 'develop' } }`（test 也可 `trial`）。
- **真机调试**：`env` 保持 `local`（或 `test`），把 `localApiBase`（或 `testApiBase`）改为电脑局域网私网地址（如 `http://192.168.1.20:3000`）；手机与电脑同局域网，真机调试开启调试；仅允许回环/RFC1918。
- **生产**：仅 production 构建配置 `env:'production'`、`productionEnabled:true`、`productionApiBase:'https://njbkxxhpt.cn'`，且微信后台下发的 `envVersion` 为 `release`；develop/trial 运行时加载生产配置直接抛错。

## 5. 限制

- 未在真实微信开发者工具/真机运行页面，未使用真实测试 AppID 登录；以上为候选代码 + Mock/离线测试结果。
- 生产配置需由发布构建显式切换，当前候选默认 local，不会访问生产域名。