# PHASE05 未解决问题、风险与上线前剩余条件

## 阻断项分级

### P0（已知产品缺陷）

- 无。本轮静态审计、不变量、S15、FIX01 模拟器回归与 26 页渲染均未发现阻断展示或破坏业务契约的问题。

### P1（验证缺口，非已证实产品缺陷）

1. **REAL_DEVICE_TEST=NOT_RUN**：未在真实 iOS/Android 手机或微信体验版上验证，当前截图全部来自微信开发者工具模拟器，且数据为运行时 mock、图片为合成占位图。需补充真机检查：不同屏幕/安全区/字体缩放、真实上传选图与失败重试、真实登录与组织数据权限。
2. **真实后端/API E2E 未运行**：本轮以运行时 mock 验证页面渲染与 photo-grid 交互，未与 HSE Express 隔离预发环境做真实接口联调（尤其 7 个含表单提交/上传的页面：check、confirm、rectify、hazard/form、hazard/rectify、training/onboard、training/inspect）。
3. **非 photo-grid 页面交互自动化覆盖有限**：26 页均完成渲染截图，但只有详情吸底与 photo-grid 流程执行了 27 项自动交互断言；其余页面表单输入、校验提示、提交调用、导航返回列为人工代码审查 + 事件绑定存在性静态审计，建议在真机/接口联调阶段补测。

### P2（基线既有/建议关注）

1. 全量 `tsc` 存在基线既有的 1 条第三方类型声明错误（`typings/types/wx/lib.wx.app.d.ts(265,57)`），`--skipLibCheck` 为 0；非本轮引入，不建议在本 UI 轮次修改。
2. 模拟器 after 截图尺寸为 355×769、before 为 351×760（截图接口/设备工具栏状态差异），仅影响像素级对比，不影响布局验收；如需像素严格对比，应在同一工具栏状态下重拍。
3. 截图脚本 `24-training-detail` 使用 `?kind=daily&id=T20270105-001`（与 `detail.ts` 读取 `options.id` 一致）；`phase05-shots.cjs` 中该 URL 已更新，需保留脚本一起复核，避免后续误用 `recordId`。

## 尚未解除的上线前条件

1. ChatGPT 对候选分支 `feature/hse-miniprogram-native-ui-ux` @ `93c17cf3b4ba1840acc652300923ebd4462d6ae0`、完整 diff、测试日志、52 张前后截图与源码 ZIP 的独立验收。
2. 在隔离测试环境将微信开发者工具/体验版指向 HSE Express 测试环境（非生产），不得直连生产数据库或正式域名，补充真实登录、数据权限、表单提交与上传联调。
3. 真机测试（至少 iOS + Android 各一台）并记录结果；在此之前不得把模拟器结果写成真机通过。
4. 用户/ChatGPT 明确授权后再进行业务仓库推送、main 合并、体验版上传与后续发布步骤；本轮未执行且未申请任何生产权限。

## 本轮未触碰事项（保持原状）

- 反向代理/后端/数据库/AppID/认证/接口/业务字段/权限/审批规则未动；HSE 双数据底座、HSE-PREPRODUCTION-FIX06、飞书同步、H5 旧系统、Vben、生产服务器/Nginx/TLS/systemd/Cloudflare 等均未在本轮处理。
- 未进入"第五阶段"之后的新阶段；未合并 main；未推送业务代码远端；未上传体验版或发布小程序。
- 原始目录 `D:\WeChatProjects\miniprogram-1` 未写入；旧证据目录 `HSE-MINIPROGRAM-NATIVE-UI-UX/`、`HSE-MINIPROGRAM-NATIVE-UI-UX-FIX01/`、`HSE-MINIPROGRAM-NATIVE-UI-UX-FIX01-RECHECK/` 未覆盖。
