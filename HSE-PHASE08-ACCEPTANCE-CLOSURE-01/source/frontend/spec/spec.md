# 网格巡查 · 微信小程序功能对齐 Spec

> 目标目录：`D:\WeChatProjects\miniprogram-1`（原生小程序，TS + Less，AppID `wx95fb0d2562b4e5a3`）
> 功能基准：`g:\hse-dashboard\grid-mobile-cloudflare\frontend\`（`check.html` + `check.app.js` + `train.app.js` + `app.js`）与 `worker/index.js`、`worker/training.js`
> 原则：**只复用现有 Worker HTTP 接口，不改动 Worker / 生产后端 / PG / WPS 任何代码与数据口径**（prod-boundary）。

---

## 1. 范围

### 1.1 必须复刻的 H5 功能（按 H5 视图 id 对照）

| H5 视图 | 功能 | 小程序落点 |
|---|---|---|
| `view-boot` / `login.html` | 会话校验、手机号+密码登录、记住我 | `pages/login/login` |
| `view-changepwd` | 首次登录强制改密 | `pages/password/password` |
| `view-home` | 身份卡、GPS 逆地理、4 张统计卡（可下钻）、待办提醒、隐患入口、培训入口、测试账号提示 | `pages/home/home` |
| `view-stat-detail` | 统计卡下钻明细 | `pages/stat/stat` |
| `view-photo` | 拍现场照片 / 相册 / 进入我的整改 / 派发 | `pages/check/check` |
| `view-classify` | 不是三违 / 是三违 | `pages/check/check`（同页第二步） |
| `view-patrol` | 普通巡查直接完成 | `pages/check/check`（提交） |
| `view-vio` | 三违行为宫格（服务端 20 条） | `pages/vio/vio` |
| `view-pick-admin` / `view-pick-person` / `view-co-search` / `view-transfer` | 经理两步选人 / 公司管理级联选人 / 转作业中心 / 姓名搜索 | `pages/person/person`（`mode` 区分） |
| `view-confirm` | 人员信息确认、拨号、现在整改 / 稍后整改 | `pages/confirm/confirm` |
| `view-rectify` | 拍整改后照片、转派下级、提交 | `pages/rectify/rectify` |
| `view-done` | 提交完成结果页 | `pages/done/done` |
| `view-my-checks` / `view-dispatch` / `view-my-rectify` / `view-my-review` / `view-sub-checks` | 台账五类列表 | `pages/records/records`（分段 tab） |
| `view-detail` | 三违 / 台账 / 派发详情（含照片、通话、补拍） | `pages/detail/detail` |
| `view-me` | 我的、待我复查、下属检查、派给我的隐患、退出 | `pages/me/me` |
| `view-hazard-list` / `-form` / `-detail` / `-assign` / `-todos` / `-rectify` / `-review` | 隐患排查全流程（含 AI 识图） | `pages/hazard/*` 7 页 |
| `view-training-*`（10 个） | 培训上报 / 新员工入职 / 审核 / 记录 / 详情 / 退回待办 / 三检表 / 管理员上报 | `pages/training/*` 9 页 |
| `view-noperm` | 无巡查权限降级页 | `pages/noperm/noperm` |

### 1.2 明确不做（平台差异，非功能缺失）

- PWA「添加到手机桌面」、ServiceWorker 离线缓存、`version.json` 热更新探针、ICP 备案号页脚。
- Windows/飞书 WPS 相关链路（H5 早已弃用）。
- 微信推送绑定（`/api/mobile/wx/status|bind` 是 Wpusher UID 体系，小程序内已有微信身份，不复刻；接口保留不调用）。

### 1.3 明确保留并强化

- 登录态：Worker Session JWT（`hse_mp_session`），401 统一回登录页。
- 首次登录强制改密（服务端 403 `PASSWORD_CHANGE_REQUIRED` + `must_change_password`）。
- 照片：先 `/api/mobile/upload` 换 `file_token`，再随业务提交；预览用 `/api/mobile/photo?ft=`（必须带 Authorization）。

---

## 2. 技术约束（决定项）

1. **原生重写**，不引入 TDesign / 不构建 npm；组件只用原生 `view/scroll-view/picker/textarea/button`。
2. 目录：页面一律四件套 `.ts/.wxml/.less/.json`，路径 `miniprogram/pages/<模块>/<页>/`。
3. 样式：`app.less` 设计令牌为唯一来源（`@primary:#1D4ED8`），新页面 Less 直接引用变量，不新增全局色值。
4. TS 严格模式（`strict`、`noUnusedLocals`、`noUnusedParameters`）：禁止 `any` 隐式；事件参数显式标 `any`；不得留未使用变量。
5. 请求：统一走 `utils/request.ts` 的 `request<T>()` / `uploadPhoto()` / `downloadPhoto()`；新增 `utils/api.ts` 提供 `apiGet/apiPost`（返回 `{ ok, status, body, message }`），页面不再各自 `try/catch` 拼文案。
6. 新增 `components/photo-grid`：照片选择（拍照/相册）、上传中态、删除、`wx.previewImage`，最多 3 张，供巡查、隐患、整改、培训复用。
7. tabBar 4 项：首页 `pages/home/home`、巡查 `pages/check/check`、台账 `pages/records/records`、我的 `pages/me/me`；其余页面 `navigateTo`。
8. API 域名：小程序后台需配置 `request` / `uploadFile` / `downloadFile` 合法域名 `https://njbkxxhpt.cn`（部署前置条件，非代码改动）。

---

## 3. 接口契约（只读复用，按 H5 调用原样搬运）

| 接口 | 方法 | 用途 | 关键入参 / 出参 |
|---|---|---|---|
| `/api/mobile/auth/login` | POST | 登录 | `{phone,password}` → `{token,expiresIn,must_change_password,employee}` |
| `/api/mobile/auth/password` | POST | 改密 | `{old_password,new_password}` → 新 `token` |
| `/api/mobile/me` | GET | 身份快照 | → `{must_change_password,env,features,employee}` |
| `/api/mobile/org/subordinates` | GET | 直接下级 | `?under=姓名` → 组织节点 |
| `/api/mobile/org/towns` | GET | 12 乡镇 | → `{towns:[{name,manager,...}]}` |
| `/api/mobile/org/teams` | GET | 乡镇班组 | `?town=` → `{teams:[{name,manager,...}]}` |
| `/api/mobile/roster` | GET | 花名册 | `?q=&area=&limit=` → 人员列表 |
| `/api/mobile/geo/regeo` | GET | 逆地理 | `?lat=&lng=` → `{town,address}` |
| `/api/mobile/patrol/meta` | GET | 巡查元数据 | → `{employee,grid_resolved,grid_mode,grids,problem_types,violation_types,message}` |
| `/api/mobile/patrol/submit` | POST | 提交巡查 | `{inspection_time,grid,problem_type,description,is_violation,violation_*,photo_taken,photo_tokens,client_request_id,assign_to?}` |
| `/api/mobile/patrol/attach` | POST | 事后补挂照片 | `{record_id,photo_tokens,kind}` |
| `/api/mobile/patrol/records` | GET | 台账/详情 | `?offset&limit&month&id` |
| `/api/mobile/assign` | POST | 派发/转派 | 按 `check.app.js` `syncRecordOnce` 原样 |
| `/api/mobile/assign/complete` | POST | 完成整改 | `{record_id,note,photo_tokens,violation_*}` |
| `/api/mobile/inbox` | GET | 我的待办/已整改 | → `{pending_count,monthly_done_count,todos[]}` |
| `/api/mobile/dispatched` | GET | 我派发的 | → `{records[]}` |
| `/api/mobile/summary` | GET | 首页统计 | → `{month_post,month_dispatch,pending,rectified,scopes}` |
| `/api/mobile/upload` | POST | 上传照片 | multipart → `{file_token}` |
| `/api/mobile/photo` | GET | 取图 | `?ft=file_token` |
| `/api/mobile/hazard/submit` | POST | 登记隐患 | 字段见 `check.app.js` `submitHazard` |
| `/api/mobile/hazard/ai-fill` | POST | AI 识图回填 | `{photo_token}`（timeout 60s） |
| `/api/mobile/hazard/list|detail|assignable|assign|todos|rectify|review` | GET/POST | 隐患闭环 | 同 H5 |
| `/api/mobile/training/summary|list|detail|submit|onboard/candidates|inspect/candidates|onboard/submit|review|todos` | GET/POST | 培训模块 | 同 `train.app.js` |

> 所有 `/api/mobile/*` 均需 `Authorization: Bearer <session token>`；401 → 清会话 + `reLaunch` 登录页。

---

## 4. 页面级规格（决定项）

### P0 公共与基建
1. `utils/api.ts`：`apiGet<T>(path)`, `apiPost<T>(path, body)` → `{ok,status,body,message}`；网络异常 message 固定「网络异常，请检查网络后重试」。
2. `components/photo-grid`：properties `photos[{path,token}]`、`max`；events `change`；内部完成上传并回传 token。
3. `app.json` 注册全部页面 + 4 tab；`app.ts` 不做自动登录（保持现状）。

### P1 首页与统计
4. `pages/home/home`
   - 数据：`GET /summary` + `GET /inbox` + `GET /me` + `wx.getLocation` → `GET /geo/regeo`。
   - 渲染：身份卡（姓名/角色/部门/GPS 地址）、4 卡（本月上报 / 已整改 / 待整改 / 已闭环）、待办提醒、隐患入口（`department` 含「安环管理部」才显示）、培训入口（`features.training`）、测试账号提示。
   - 交互：卡片点击 → `/pages/stat/stat?drill=month_post|rectified|pending|closed`；「网格巡查」→ `/pages/check/check`；下拉刷新。
   - 定位失败降级为「定位失败，点击重试」，不阻塞页面。
5. `pages/stat/stat`
   - 按 `drill` 映射：`month_post → /patrol/records?month=`，`pending|rectified → /inbox`，`closed → /patrol/records` 本地口径。
   - 列表项复用记录卡样式，点击进 `/pages/detail/detail?id=`。

### P2 巡查全流程
6. `pages/check/check`（重写现有表单为 H5 流程）
   - 第一步拍照（可跳过）→ 第二步分类「不是三违 / 是三违」。
   - 不是三违：选问题类型 + 描述（选填）→ 直接 `patrol/submit`（`is_violation=否`）→ `/pages/done/done`。
   - 是三违：跳 `/pages/vio/vio`。
   - 顶部入口：我的整改、派发（按角色显示角标）。
7. `pages/vio/vio`：宫格渲染 `violation_types`；点击后按角色跳 `person`（管理员）/ `person?mode=admin`（经理）/ `person?mode=co`（公司管理）。
8. `pages/person/person`：`mode=crew|admin|co|search`；数据源 `org/subordinates`、`org/towns`、`org/teams`、`roster`；选中回传姓名/工号/电话到上一页（`getApp().globalData.pickedPerson`）。
9. `pages/confirm/confirm`：只读人员信息 + `wx.makePhoneCall`；「现在整改」→ `rectify?now=1`；「稍后整改」→ 提交并 `assign_to` 派发 → `done`。
10. `pages/rectify/rectify`：照片网格 + 提交 `assign/complete`；经理身份显示「转派给本作业中心」列表 → `assign`。
11. `pages/done/done`：结果卡片 + 返回首页 / 查看台账。

### P3 台账与详情
12. `pages/records/records`：分段 `我的检查 / 派发 / 我的整改 / 我的复查 / 下属检查`；按角色显示分段；分页 `offset/limit`；下拉刷新、触底加载。
13. `pages/detail/detail`：按记录类型渲染；照片经 `downloadPhoto` 转本地临时路径后 `previewImage`；提供补拍（`patrol/attach`）。

### P4 隐患模块（仅安环管理部）
14. `pages/hazard/list/list`：登记入口、验收入口、我登记/全部隐患分段。
15. `pages/hazard/form/form`：三阶段（拍照 → 预览 → AI 结果表单）；`hazard/ai-fill` 回填类别/级别/描述/依据/建议/三违/重大/风险；位置网格 + 定位；现场照片 ≤3；整改后照片 ≤3；提交 `hazard/submit`。
16. `pages/hazard/detail/detail`：字段、照片、状态链、验收动作（通过/打回）。
17. `pages/hazard/assign/assign`：`assignable` 搜索 + 期限（默认 +7 天）+ `assign`。
18. `pages/hazard/todos/todos`：`hazard/todos` 列表 → 整改。
19. `pages/hazard/rectify/rectify`：照片 ≤3 + 说明 → `hazard/rectify`。
20. `pages/hazard/review/review`：待验收/已闭环分段 → `hazard/review`。

### P5 培训模块
21. `pages/training/home/home`：按角色渲染（提交人/审核人卡片、月度统计、入口）。
22. `pages/training/form/form`：日常培训（按周/类别、照片槽位）；`training/submit`。
23. `pages/training/onboard/onboard`：候选人列表 + 入职培训表单；`onboard/candidates` + `onboard/submit`。
24. `pages/training/towns/towns`、`pages/training/admins/admins`：审核入口分层。
25. `pages/training/list/list`、`pages/training/detail/detail`：记录列表/详情 + 审核动作。
26. `pages/training/todos/todos`：退回待办 + 重新提交。
27. `pages/training/inspect/inspect`：三检表逐人卡片上传。

### P6 我的与降级
28. `pages/me/me`：身份卡、待我复查、下属检查、派给我的隐患、改密、退出（去掉「添加到桌面」）。
29. `pages/noperm/noperm`：无巡查权限提示 + 退出登录。

---

## 5. 验收标准

1. 开发者工具编译 0 error / 0 warning（TS 严格模式通过）。
2. 模拟器账号「刘金涛」跑通：登录 → 首页统计 4 卡有值 → 巡查（含照片/不含照片、是三违/不是三违）→ 台账出现新记录 → 详情照片正常显示 → 我的 → 改密 → 退出。
3. 隐患流程用安环账号验证：登记（AI 识图可跳过）→ 指派 → 待办 → 整改 → 验收闭环。
4. 培训流程用对应角色账号验证：上报 → 审核 → 退回 → 重提。
5. 所有列表空态、网络异常态有明确文案，无白屏。
6. 边界：不启动/不触碰 5876，不读写生产 PG 表，不调用 WPS 写接口。
7. 交付后写 `g:\hse-dashboard\docs\191副\②交付报告\2026-11-11_小程序全功能对齐交付.md`。

---

## 6. 风险与前置

| 风险 | 处理 |
|---|---|
| 隐私保护指引审核中（摄像头/相册/手机号） | 模拟器先验全链路（不校验隐私协议）；真机拍照需待审核通过 |
| 服务器域名未配置 `njbkxxhpt.cn` | 需在小程序后台 request/uploadFile/downloadFile 添加；本轮代码不阻塞 |
| AI 识图接口耗时长 | `request` timeout 60s + loading 提示，失败可手动填写 |
| 现有 `pages/check` 重写会移除旧表单 | 旧表单能力被新流程完全覆盖（同接口同字段），不做双入口 |
| 页面数量多（约 30） | 按 P0→P6 分批提交，每批独立可验证 |

---

## 7. 影响文件清单

**新增**
- `miniprogram/utils/api.ts`
- `miniprogram/components/photo-grid/*`
- `miniprogram/pages/home/*`、`pages/stat/*`、`pages/vio/*`、`pages/person/*`、`pages/confirm/*`、`pages/rectify/*`、`pages/done/*`、`pages/noperm/*`
- `miniprogram/pages/hazard/{list,form,detail,assign,todos,rectify,review}/*`
- `miniprogram/pages/training/{home,form,onboard,towns,admins,list,detail,todos,inspect}/*`

**修改**
- `miniprogram/app.json`（页面注册 + tabBar）
- `miniprogram/pages/check/*`（改为 H5 流程入口）
- `miniprogram/pages/records/*`（扩展为五段台账）
- `miniprogram/pages/detail/*`（照片预览与补拍）
- `miniprogram/pages/me/*`（新增入口，移除「添加到桌面」）

**不改**
- `g:\hse-dashboard\grid-mobile-cloudflare\**`（H5 与 Worker 均冻结）
