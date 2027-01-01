# UI-02 原生 UI 视觉规范（NATIVE UI DESIGN SPEC v2）

- 适用：昼巡日课本 微信小程序（原生 WXML/WXSS/TS，基础库 2.32.3）
- 落地位置：`miniprogram/app.less` 顶部令牌 + 底部 “v2 原生 UI 规范层”；本规范只使用原生组件与原生 API，不引入任何第三方 UI 库/npm 运行时依赖/自研组件系统。
- 兼容策略：**既有令牌与公共类取值一律不改**（`@primary/@bg/@radius/@shadow`、`.card/.btn/.input/.tag-*/.kv/.empty` 等保持原样，保证未改造的 26 页零回归）；v2 通过**新增令牌 + `.ui-*` 公共类**叠加，先用于四类样板页，审核通过后批量迁移其余页面。

## 1. 颜色

### 1.1 品牌与基础

| 语义 | 令牌 | 色值 | 用途 |
|---|---|---|---|
| 主色（企业蓝） | `@primary` / `@info` | `#1D4ED8` | 主按钮、选中态、链接、进行中/处理中、导航栏（app.json 已一致） |
| 主色深 | `@primary-deep` | `#1E40AF` | 身份卡渐变起始 |
| 主色浅底 | `@primary-soft` | `#E8EEFF` | 处理中标签底、图标底、选中 chip |
| 页面背景 | `@bg` | `#F5F7FA` | 所有页面底色（浅灰白） |
| 卡片 | `@card-bg` | `#FFFFFF` | 卡片、输入控件外底 |
| 主文字 | `@text` | `#1F2D3D` | 标题、正文、数值 |
| 次文字 | `@text-sub` | `#5B667A` | 表单标签、辅助说明 |
| 辅助文字 | `@muted` | `#8A94A6` | 时间、提示、占位、箭头 |
| 分割/边框 | `@border` | `#E6EAF2` | 输入框边框、分隔线 |

### 1.2 状态色（唯一映射，全项目统一）

| 业务状态 | 语义 | 令牌 | 文字色 | 底色 | 类名 |
|---|---|---|---|---|---|
| 现场正常 / 已完成 / 已通过 / 已闭环 | 正常 | `@success` | `#16A34A` | `#E9F7EF` | `.ui-tag-ok` `.ui-text-ok` |
| 待整改 / 待处理 / 待审核 | 待处理 | `@warn` | `#D97706` | `#FFF6E5` | `.ui-tag-warn` `.ui-text-warn` |
| 处理中 / 已上传 / 普通巡查 / 选中 | 处理中/信息 | `@info` | `#1D4ED8` | `#E8EEFF` | `.ui-tag-info` `.ui-tag-normal` `.ui-text-info` |
| 三违 / 未通过 / 已逾期 / 异常 / 失败 / 必填 `*` | 异常 | `@danger` | `#E5484D` | `#FEECEC` | `.ui-tag-danger` `.ui-text-danger` `.ui-req` `.ui-err-text` |
| 禁用 / 不可用 / 中性 | 禁用 | `@disabled` | `#94A3B8` | `#E2E8F0`（`@disabled-bg`） | `.ui-btn[disabled]` `.ui-tag-muted` |

说明：
- 旧数据字段取值别名：`tagType=normal → .ui-tag-normal(蓝)`、`tagType=done → .ui-tag-done(绿)`，在 `app.less` 中定义别名类，页面无需改 TS 即可套用统一状态色。
- “待处理橙 / 异常逾期红” 需在批量阶段按 `hazard/*` 的逾期判断口径分别映射（本轮样板页面不含逾期状态字段，未触及该逻辑）。

### 1.3 文字用色优先级
标题/正文 `@text` → 标签与说明 `@text-sub` → 时间/提示/占位 `@muted` → 可点击次要操作 `@primary` → 危险操作 `@danger`。

## 2. 字体（rpx）

| 层级 | 令牌 | 字号 | 字重 | 用途 |
|---|---|---|---|---|
| 页面主标题 | `@fs-page-title` | 36rpx | 600 | 页面级大标题（保留旧页 34–40 不强行改，批量阶段收敛到 36） |
| 卡片标题 | `@fs-card-title` | 30rpx | 600 | `.ui-card-head`、列表卡标题 |
| 正文 | `@fs-body` | 28rpx | 400 | 正文、列表副信息、表单输入（输入 30rpx） |
| 辅助文字 | `@fs-aux` | 24rpx | 400 | 时间、提示、说明、按钮小字 |
| 角标/标签 | `@fs-cap` | 22rpx | 400–600 | 状态标签、字数计数、tip |

- 行高：标题 1.4、正文 1.5–1.7；长文本 `word-break: break-all`，描述类 `white-space: pre-wrap`。
- 字体族：沿用 `page` 的 `-apple-system, BlinkMacSystemFont, 'PingFang SC', 'Microsoft YaHei', sans-serif`。

## 3. 间距与尺寸

| 项 | 令牌 | 值 |
|---|---|---|
| 页面左右边距 | `@page-x` | 28rpx（`.ui-page` padding: 24rpx 28rpx 48rpx） |
| 卡片间距 | `@gap-card` | 24rpx（`.ui-card` margin-bottom） |
| 卡片内边距 | — | 28rpx（`.ui-card` padding） |
| 卡片圆角 | `@radius-card` | 20rpx（建议 12–20rpx 上限） |
| 控件圆角 | `@radius-ctl` | 16rpx（按钮/输入框/picker/缩略图） |
| 标签圆角 | — | 100rpx 胶囊 |
| 控件高度 | `@ctl-h` | 88rpx（输入框、picker、分段最小高度 72–84rpx） |
| 主按钮高度 | `@btn-h` | 92rpx（首页 CTA 96rpx 例外为加强主操作） |
| 状态块内边距 | — | `.ui-state` 96rpx 40rpx；`.ui-loading` 96rpx 32rpx |
| 列表项间距 | — | 20rpx |
| 底部安全区 | — | 非 tab 页 `.ui-page-safe`：`padding-bottom: calc(48rpx + env(safe-area-inset-bottom))`；吸底操作条 `.ui-action-bar` 内置 `env(safe-area-inset-bottom)` |
| 卡片阴影 | `@shadow-card` | `0 4rpx 16rpx rgba(15,23,42,.05)`（轻量中性阴影） |

## 4. 统一视觉规则 → `.ui-*` 公共类清单（app.less）

| 规则 | 公共类 | 说明 |
|---|---|---|
| 页面容器 | `.ui-page`（tab 页）/ `.ui-page-safe`（非 tab 页追加安全区） | 替代各页自定义 `min-height:100vh; padding:24rpx 24rpx 60rpx` |
| 卡片 | `.ui-card` `.ui-card-head` `.ui-card-extra` | 标题 30rpx/600，右侧附注 24rpx muted |
| 按钮（原生 `button`） | `.ui-btn` + `.ui-btn-primary` / `.ui-btn-ghost` / `.ui-btn-danger`；禁用 `.ui-btn[disabled]`、`.ui-btn.is-disabled` | 高 92rpx、圆角 16rpx、`button::after{border:none}`；提交类按钮同时绑定 `loading` 与 `disabled`（同一布尔数据） |
| 点击反馈 | `hover-class="ui-hover"`（透明 0.72）/ `hover-class="ui-hover-bg"`（浅灰底） | 仅用于 `view`/`image` 容器与 `button`，纯透明度变化、无动画、无 JS |
| 状态标签 | `.ui-tag` + `.ui-tag-ok/warn/info/danger/muted/normal/done` | 高 40rpx 胶囊，22rpx 字 |
| 空/失败/加载 | `.ui-loading`（加载中）｜`.ui-state` + `.ui-state-icon`（原生 `<icon type="warn|info">` 图标在 96rpx 圆底内）+ `.ui-state-title` + `.ui-state-desc` + `.ui-state-btn`（重试按钮调用页面既有加载方法） | 三态结构统一、失败必有“重新加载”按钮 |
| 骨架占位 | `.ui-skeleton`（静态色块 `#E9EEF5`，无动画） | 首页首屏加载用 |
| 表单字段 | `.ui-field` > `.ui-label`（+ `.ui-req` 必填 `*` / `.ui-opt` 选填）> `.ui-input` / `.ui-textarea` / `.ui-pick`（+ `.ui-pick-value` `.ui-pick-arrow`）> `.ui-counter` / `.ui-err-text` / `.ui-err-border` | 标签在上、控件在下；picker 用原生 `<picker>` 包裹 `.ui-pick` 呈现 `›` 箭头；输入 `cursor-spacing="20"` |
| 分段/标签页 | 页内 `.tabs/.tab/.tab-on`、`.seg/.seg-item/.seg-on/.seg-none`（按令牌重写，最小高度 72–84rpx） | 仍为原生 `view` 组合，未引入第三方组件 |
| 吸底操作 | `.ui-action-bar`（`position: sticky; bottom: 0`，含安全区） | 不改变按钮原有事件与提交顺序，仅视觉吸底 |
| 提示条 | `.ui-notice` + `.ui-notice-warn` / `.ui-notice-info` | — |
| 图片/缩略图 | `photo-grid` 组件（184rpx/16rpx 圆角）+ 详情缩略图 204rpx | 统一 `mode="aspectFill"`、点击 `wx.previewImage` |

## 5. 页面模板规范

### 5.1 首页（样板 A：`pages/home/home`）
1. 身份卡（主色渐变 + 姓名 40rpx + 角色·部门 24rpx + 末两字头像 88rpx）；2. 主操作按钮（96rpx）；3. 统计卡 2 列网格（4 卡 2×2；3 卡时首卡通栏，避免右侧留白）；4. 待办提醒卡（标题 + 数量角标 + 行列表，行高 ≥84rpx，可点行右侧“查看 ›”）；5. 角色入口卡（图标底 76rpx + 标题 30rpx + 副标题 24rpx + `›`）；6. 提示条。加载态为骨架 + 文案，失败态为 `ui-state` + 重新加载按钮。**未新增任何入口、未改下钻参数、未新增 GPS 业务功能。**

### 5.2 列表页（样板 B：`pages/records/records`）
1. 分段 tab（横向 `scroll-view`，高 72rpx 胶囊）；2. 筛选 chip（高 64rpx）；3. 首屏加载 `ui-loading`；4. 失败 `ui-state`（图标 + `error` 原文 + 重试按钮 `onRetry` → 原 `load(true)`）；5. 空数据 `ui-state`（`emptyText`，与失败态分离）；6. 列表卡（标签 + 时间一行，标题 30rpx/600，副信息 24rpx，整卡 `hover-class`）；7. 触底状态（正在加载… / 加载失败点击重试 / 上拉加载更多 / 没有更多了）。查询参数、分页大小 20、排序、数据范围、`onSwitchTab/onFilter*` 行为均保持原样。

### 5.3 详情页（样板 C：`pages/detail/detail`）
1. 顶部状态标签（`.ui-tag-danger` 三违 / `.ui-tag-ok` 现场正常）+ 时间；2. 基本信息、三违信息、问题描述、现场照片、整改待办、整改后照片、补拍整改照片 分区卡片（`ui-card`，`ui-card-extra` 显示张数/状态标签）；3. 照片 204rpx 网格，独立 `photoLoading/afterLoading`，失败/部分失败给“点击重试”（`retryScene/retryAfter` 重调既有 `loadPhotos`）；4. 主操作“继续整改”吸底（`ui-action-bar` + 92rpx 主按钮）；5. 上传按钮 `loading+disabled` 同步 `attaching`。状态流转、`canContinue/canAttach` 判断、接口参数、图片接口均未变。

### 5.4 表单页（样板 D：`pages/training/form/form`）
1. 月份 picker 卡片（`ui-pick` + `›`，`disabled=monthLocked` 原逻辑）；2. 无权限用 `ui-state`（图标 + 标题 + 说明）；3. 页面错误用 `ui-card` 内 `ui-state` + 原按钮（去三检表 / 重新加载）；4. 日常培训/周例会分段 tab（高 76rpx）；5. 每张卡片：标题 + 必填/选填角标；字段 `ui-label`（`ui-req` 红 `*` / `ui-opt` 选填）→ 原生 `picker`/`textarea`/`input` → 字数 `ui-counter`（`reason.length/100`、`content.length/120`）；6. 状态分段 `seg`（已上传=绿 / 无此类培训、未开例会=橙）；7. 图片区 `photo-grid`（上传进度、失败重试、48rpx 删除钮）；8. 提交按钮 `loading+disabled={{submitting}}` + 文案“正在提交…”。字段名、校验规则、提交参数与顺序全部未改。

## 6. 人机交互规则

| 规则 | 落地 |
|---|---|
| 点击反馈 | 所有可点击 `view`/卡片/标签/菜单/入口加 `hover-class="ui-hover"` 或 `ui-hover-bg`；原生 `button` 用 `hover-class="ui-hover"`；不添加动画 |
| 防重复提交 | 提交/上传按钮 `loading` 与 `disabled` 绑定同一布尔，并保留原 TS 守卫（`if (submitting) return`）；不改事务与业务结果 |
| 失败可恢复 | 失败态必带“重新加载/重新加载照片/重试”入口，调用原加载方法；失败不清空已填表单（沿用原 data 保留） |
| 表单 | 标签在上、必填 `*`、选填角标、picker 统一 `ui-pick`；输入控件高 88rpx、圆角 16rpx；textarea `cursor-spacing="20"`；字数 counter 仅展示原 `maxlength` |
| 图片 | 仅用 `wx.chooseMedia` + `wx.uploadFile` + `wx.previewImage`（既有 `photo-grid` 能力）；上传中逐张显示“上传中…/上传失败·点击重试”与“上传中 n/m”；删除钮 48rpx+按压态；不改变 `{path,token}` 结构与 `/api/mobile/upload` |
| 弱网 | 加载中文案明确（正在加载数据…/加载中…/照片加载中…）；失败原因直接展示接口 `message` 或统一网络文案；分页失败在列表底部提示可点击重试 |
| 三态一致 | 加载=`.ui-loading`；空=`.ui-state` + info 图标 + `emptyText`；失败=`.ui-state` + warn 图标 + 重试按钮 |
| 屏幕适配 | rpx 弹性布局；非 tab 页 `ui-page-safe` + `ui-action-bar` 安全区；沿用系统原生导航栏（不自定义胶囊区）；不改 `adjust-position` 默认值 |
| 可访问性（原生） | 状态用“颜色 + 文字”双编码（标签带文字，不单靠颜色）；触控目标：按钮 ≥80–92rpx、分段 ≥72rpx、pick 行 ≥88rpx |

## 7. 禁止事项自查

- 未引入 TDesign / Vant / uView 或任何 npm UI 依赖（`package.json` dependencies 为空，项目内无 `node_modules`）。
- 未新建任何自定义组件（组件数仍为 2，`navigation-bar` 未启用、未修改）。
- 未修改 `app.json`（路由/tabBar/导航栏色/AppID 均未动）、未修改 `app.ts`、未修改 `utils/*` 与 `training-util.ts`。
- 未新增动画、未新增 JS 定时器/复杂逻辑；新增 TS 代码仅为 UI 状态字段（`emptyText`、`afterLoading`、`pending/progress`）与重试入口方法。
- 未新增业务功能（首页 GPS 缺口仅登记，未实现）。
