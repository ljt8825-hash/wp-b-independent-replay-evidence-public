# WP-C：微信小程序实际构建与页面运行

- 状态：`PASS_WITH_GAPS`
- 工具：微信开发者工具 2.02.2609250（`C:\Program Files (x86)\Tencent\微信web开发者工具\cli.bat`）；`miniprogram-automator@0.13.0`；AppID `wx95fb0d2562b4e5a3`。
- 工作副本：`D:\hse-temp-cache\wave2-closure-sprint-05\mp-runtime-copy`（独立副本，未覆盖 D 盘原始小程序；仅将副本内 `miniprogram/utils/config.ts` 的 API_BASE 指向本地 `http://127.0.0.1:3105`，并设置 `urlCheck:false` 以联调本机 HTTP）。

## 构建

- `cli islogin`：`{"login":true}`。
- `cli open --project <runtime-copy>`：成功。
- `cli preview --project <runtime-copy> --qr-format base64 --info-output preview-info.json`：exit 0，日志 `√ preview`；总包 **309873 bytes（302.6 KB）**，`preview-info.json` 已保存。
- 说明：preview 使用微信开发者工具真实编译构建，不是仅 TypeScript 编译。

## 页面运行验证

本地启动最终候选代码的真实 Express 服务（端口 3105，隔离库 `test_sprint05_mp_01`，`ATTACHMENT_STORAGE_DRIVER=mock`，`FEISHU_SYNC_ENABLED=false`）。种子测试管理员 `employee_code=S05MP001` / `username=s05_mp_admin` / `role=admin`，使用测试 AppID `wx_test_appid` 绑定；会话写入 `hse_mp_session` 后由自动化驱动核心页面。

自动化结果（`evidence/wp-c/automation-results.json`，0 exception）：

| 页面 | 路径 | 结果 |
|---|---|---|
| 首页 home | `pages/home/home` | 加载成功，employee/统计/待办数据渲染 |
| 我的 me | `pages/me/me` | 员工身份、姓名、部门、角色加载成功 |
| 隐患列表 | `pages/hazard/list/list` | `loading=false`、`error=""`，列表接口 200/304 |
| 培训首页 | `pages/training/home/home` | 待审/通过/退回统计加载成功 |
| 巡查记录 | `pages/records/records` | 接口 200，本月无记录时正确显示空态 |
| 巡查/检查页 | `pages/check/check` | 页面加载，调用 `patrol/meta` 与 `summary` 成功 |
| 人员页 | `pages/person/person` | 加载成功，调用 `org/subordinates` 成功 |
| 异常场景 | 失效 token 打开 me | 后端 `/api/mobile/v1/me`、`inbox` 返回 401；本地会话被清除 `sessionCleared=true`，未静默成功 |

截图：`evidence/wp-c/shot-*.png`（8 张，含失效 token 截图）。

## 请求统一入口核验

`evidence/wp-c/wp-c-request-summary.json` 汇总页面自动化期间 Express 实际日志（61 次请求，9 个不同 URL）：

- 业务 URL 全部为 `/api/mobile/v1/*`：`me`、`inbox`、`summary`、`hazard/list`、`org/subordinates`、`patrol/meta`、`patrol/records`。
- 仅有的非 v1 URL：`/api/wechat-auth/login`（微信认证入口，本机无真实微信凭据返回 503，不影响已建会话业务验证）与 `/api/health`（服务健康检查）。
- 遗留旧业务 URL `/api/mobile/*`（非 v1）：**0**。
- 小程序代码静态扫描：存在 `miniprogram/api/client.ts` 对旧路径的本地拒绝逻辑；未发现直连飞书 open/bitable、PostgreSQL/`postgresql://`/`pg.Client` 代码。

## 缺口 / 外部依赖

- 未使用真实微信登录完成 openid/unionid 绑定回归：本地无真实微信服务/AppSecret，`/api/wechat-auth/login` 返回 503；使用种子管理员会话验证页面运行。
- 未真机扫码测试；仅开发者工具模拟器（iPhone 12/13 Pro，SDKVersion 2.32.3）。
- 上传/拍照等需要真实文件选择的交互未做端到端 UI 操作，仅后端附件接口与页面调用路径已覆盖（见 WP-A 与 Sprint-04 PG 测试）。

## 证据

- `evidence/wp-c/preview-info.json`、`devtools-*.log`
- `evidence/wp-c/automation-results.json`、`shot-*.png`、`run-automation.cjs`
- `evidence/wp-c/wp-c-request-summary.json`