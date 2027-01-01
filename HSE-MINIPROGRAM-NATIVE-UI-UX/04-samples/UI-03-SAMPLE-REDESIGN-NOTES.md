# UI-03 四类样板页面改造说明（SAMPLE REDESIGN NOTES）

- 代码分支：`feature/hse-miniprogram-native-ui-ux`（本地工作副本 `G:\hse-dashboard\.worktrees\miniprogram-1-native-uiux`）
- 基线提交：`c1f0b36cb635515dd904c7c980cb72efa3f8a60b`（原始项目快照，157 文件）
- 改造提交：`8a58be0e3504064165bbc680faf3092d1d19befe`（父提交 `c1f0b36`）
- 改造范围：14 个文件（1 全局 less + 3 个样板页四件套 + 1 个共用组件 + 1 个表单页），其余 26 页、全部 utils、app.json/app.ts/project.config.json 未改。
- 截图环境与真实性声明：所有截图由 **微信开发者工具（稳定版，基础库 2.32.3，模拟器 iPhone 12/13 (Pro)，窗口 390×671，底部安全区 34pt）** 通过 `miniprogram-automator` 自动化拍摄；为在无后端账号下渲染界面，脚本在**运行时** mock 了登录会话（storage `hse_mp_session`）与 4 个接口（`/summary`、`/inbox`、`/patrol/records`、`/patrol/records?id=`）与 `wx.downloadFile`，**未修改任何源码**；截图中的姓名、记录、数据为**合成演示数据**，照片为脚本生成的**合成占位图**，不代表生产数据。真机（Android/iOS）未测，见 `05-verification/DEVICE-TEST-RECORD.md`。

## 样板 A：首页 `pages/home/home`

**解决的问题**：UX-01/17/20/25（无按压反馈、失败态只有一行灰字、统计卡 3 张时右侧留白、硬编码颜色、无加载占位）。

**改动文件**：`pages/home/home.wxml`（重排结构，数据绑定/事件与原来一一对应）、`pages/home/home.less`（全部改用令牌/公共类）。`home.ts` **未改**。

| 区块 | 改造前 | 改造后 |
|---|---|---|
| 身份卡 | 渐变 hero，硬编码色值，末 2 字头像圆点 | 主色渐变（令牌）+ 圆角 20rpx + 88rpx 头像描边圆 |
| 主操作 | `button` 无按压态 | `.ui-btn-primary` 96rpx + `hover-class="ui-hover"` |
| 统计卡 | 固定 2 列、纯数字在上标签在下、无按压态、`#b45309/#15803d` 硬编码 | `.gcard` 24rpx 内边距/20rpx 圆角/轻阴影；标签在上（24rpx）+ 右侧 `›` + 数字 48rpx（语义色：月报蓝/待整改橙/已整改绿/已闭环深灰）；`grid-3` 首卡通栏解决经理角色 3 卡留白；整卡 `hover-class`；`data-drill` 与 `onDrill` 未变 |
| 加载中 | 显示 0 值 | 4 张静态骨架块 + “正在加载数据…” |
| 加载失败 | 统计卡 0 值 + 底部灰色小字“点击重试” | `ui-state`：warn 原生 `icon` + 接口错误原文 + 说明 + 80rpx 幽灵按钮“重新加载”（`bindtap="onPullDownRefresh"` 原方法） |
| 待办提醒 | 行高小、无按压态、箭头“查看 ›”为 `view` | `.ui-card` + 数量角标 + 行高 ≥84rpx + 可点行 `ui-hover-bg`，不可点行居中灰字 |
| 功能入口 | 纯文字两行卡 | 76rpx 图标底（“隐”蓝 / “培”橙）+ 标题 30rpx + 副标题 24rpx + `›`，整卡 `hover-class`；`isHazard / trainingEnabled / trainingTitle` 可见性与文案未变 |
| 提示 | 灰色 `.tip` | `.ui-notice-warn` 提示条 |

**未做**：未新增 GPS 功能（`home.ts` 遗留 `gpsText` 字段仍未接线，登记为 NOTE-02）；未改底部 tabBar（原生配置未动）。

## 样板 B：列表页 `pages/records/records`

**解决的问题**：UX-01/17/18/19/25/26（状态色 4 套并行且非逾期待整改用红、空态与错误态混用同一灰色文案且无重试、分段与筛选 chip 过小、加载更多状态不明确）。

**改动文件**：`pages/records/records.wxml`、`.less`、`.ts`（仅 data 增 `emptyText` 字段 + `onRetry()`；把原来“空数据文案写进 error”拆成 `error`（失败）与 `emptyText`（空数据），**请求参数 `offset/limit/mine/month`、PAGE_SIZE=20、并发守卫 `if (loading) return`、tab 分段与筛选逻辑、跳转参数完全未变**）。

| 区块 | 改造前 | 改造后 |
|---|---|---|
| 分段 tab | 26rpx 白底胶囊（高约 60rpx） | 高 72rpx、28rpx 字、选中主色蓝、`hover-class`；tabs 来源与 `onSwitchTab` 未变 |
| 筛选 chip | 高约 48rpx | 高 64rpx、选中 `@primary-soft`+`@primary` |
| 列表卡 | padding 24rpx/r20rpx/硬编码色；chip 4 套色 | padding 28rpx/圆角 20rpx/`@shadow-card`；状态用 `.ui-tag-{{item.tagType}}`（danger 红=三违、normal 蓝=普通巡查、warn 橙=待整改、done 绿=已完成）；标题 30rpx/600 `@text`，时间 24rpx `@muted`，副信息 24rpx `@text-sub`；整卡 `hover-class` |
| 首屏加载 | 列表下方“加载中…” | `.ui-loading` 居中“加载中…” |
| 失败态 | 灰色小字，无重试入口 | `ui-state`：warn 图标 + 原 `error` 文案 + “重新加载”按钮 → `onRetry()` → 原 `load(true)` |
| 空态 | 与失败态同款灰字 | `ui-state`：info 图标 + `emptyText`（“本月暂无记录/暂无记录/暂无派发记录/暂无待整改任务/整改提交即闭环，暂无待复查记录”，文案与原一致）+ “下拉可刷新当前列表” |
| 触底 | “上拉加载更多”/“加载中…”二态 | 四态：正在加载… / 加载失败，点击重试（`onRetry`）/ 上拉加载更多 / 没有更多了 |

**未做/已知风险**：`onSwitchTab` 在 `loading=true` 时触发 `load(true)` 会被原 `if (loading) return` 拦下（原项目既有逻辑，未改；见 UX-27 记录）。新 UI 在此情况下会回到空态块而非空白，但**未改变任何加载行为**，建议批量阶段与业务方确认是否修复。

## 样板 C：详情页 `pages/detail/detail`

**解决的问题**：UX-01/02/15/16/17/18/24/28/36（错误态无重试、照片加载失败与无照片同文案且两区共用 `photoLoading`、缩略图尺寸不一、主操作埋在页面最底）。

**改动文件**：`pages/detail/detail.wxml`、`.less`、`.ts`（data 增 `afterLoading`；新增 `onRetry()`、`retryScene()`、`retryAfter()`，分别重调原 `load(id)` / `loadPhotos(tokens)` / `loadAfterPhotos(tokens)`；`load`、`submitAttach`、`onContinue`、`preview` 等原方法与接口调用未改）。

| 区块 | 改造前 | 改造后 |
|---|---|---|
| 头部 | 小 tag + 时间 | `.ui-tag-danger`（三违）/.ui-tag-ok（现场正常）+ 24rpx 时间 |
| 卡片 | 全局 `.card`（24rpx 圆角），部分 card-head 无分区名 | `.ui-card` 20rpx 圆角 + 30rpx/600 标题；基本信息卡补标题“基本信息”（与其他分区一致）；kv 行沿用全局 `.kv`；三违/描述/照片/整改待办/补拍/整改后照片 分区清晰 |
| 整改待办状态 | kv 行“状态：待整改” | 标题右侧 `.ui-tag`（待整改橙 / 已完成绿），其余 kv 不变 |
| 现场照片 | 196rpx，加载中/不可用同文案，无重试 | 204rpx 圆角 16rpx；`photoLoading` 独立；`photoPaths.length < photo_count` 时显示“部分照片未加载，点击重试 / 照片暂不可用，点击重试”（`retryScene`）；点击预览 `preview` 未变 |
| 整改后照片 | 无 loading 态，不可用无重试 | 独立 `afterLoading` + 同样的失败重试（`retryAfter`） |
| 补拍上传按钮 | `.btn-primary` 仅 `loading` | `.ui-btn-primary`、`loading` + `disabled` 同为 `attaching`、文案“上传中…” |
| 继续整改 | 文档流末尾 `.btn-primary` | `.ui-action-bar` 吸底（sticky）+ 92rpx `.ui-btn-primary`，含安全区；`wx:if="{{record && canContinue}}"`、`bindtap="onContinue"` 未变 |
| 加载/失败 | `.loading-tip` / `.empty` 无重试 | `.ui-loading` / `ui-state` + “重新加载”（`onRetry` → `load(id)`） |

**未做**：未改 `canAttach`（`is_violation==='是' && !rectify_photo_count`）与 `canContinue`（接收人本人且未完成）判断，未改 `/api/mobile/patrol/attach` 提交参数。

## 样板 D：表单页 `pages/training/form/form`

**解决的问题**：UX-01/02/05/07/08/10/11/13/26/32/35（控件样式不统一、必填标识散乱、无字数反馈、picker 无箭头、提交按钮只有 disabled 无 loading、经 `photo-grid` 的图片上传进度/失败重试缺失）。

**改动文件**：`pages/training/form/form.wxml`、`.less`；`form.ts` **未改**（字段名、校验顺序、`submit`、参数、`onTab/onItemState/onItemDate/onWeekChange/onItemPhotos` 等全部原样）。共用组件 `components/photo-grid/*` 改造见下。

| 区块 | 改造前 | 改造后 |
|---|---|---|
| 页面容器 | `.page-body`（24/28/60） | `.ui-page .ui-page-safe`（底部安全区） |
| 加载中/无权限 | 灰字 / `.empty` | `.ui-loading` / `ui-state`（info 图标 + 标题 + 说明） |
| 月份 | `.pick` 无箭头（锁定仅文字） | `.ui-card` 内 `.ui-pick`（32rpx/600）+ 锁定 tag / 未锁定 `›`；仍为原生 `<picker>`，`disabled/onMonthChange` 未变 |
| 错误块 | `.card.error-box` 红字 + 按钮 | `ui-card` 内 `ui-state` + warn 图标 + 原按钮（`goInspect / retry`）改 `.ui-btn-ghost` |
| tabs | 高约 60rpx | 高 76rpx 胶囊、选中白底主色字、`hover-class` |
| 卡片 | `.card` + `.sub-label` + `req/opt` | `.ui-card` + `.ui-card-head` + 右侧必填/选填附注 + `.ui-field`/`.ui-label`/`.ui-req`/`.ui-opt` |
| 周次/培训日期 picker | `.pick` 无箭头、占位无区分 | `.ui-pick` + `›`；日期未选时占位灰（`.pick-placeholder`） |
| 状态分段 | 高约 72rpx、无按压态 | 高 ≥84rpx、选中绿（已上传）/橙（无此类培训/未开例会）、`hover-class` |
| 多行文本 | `.textarea` 160rpx、无字数 | `.ui-textarea`（min-height 168rpx、28rpx、行高 1.6、`cursor-spacing="20"`）+ 右下 `ui-counter`（原因 /100、培训内容 /120） |
| 输入框 | `.input` | `.ui-input` 88rpx/16rpx 圆角 + `cursor-spacing="20"` |
| 图片区 | `photo-grid` 旧样式 | 复用改造后的 `photo-grid`（见下） |
| 提交按钮 | `.btn-primary` 仅 `disabled` | `.ui-btn-primary` 92rpx，`loading` + `disabled` 同绑 `submitting`，文案“正在提交…” |

### 共用组件 `components/photo-grid`（8 页 12 处引用，接口/数据结构不变）

- properties（`photos/max/tips/disabled`）与 `change` 事件（`{photos:[{path,token}]}`）**完全不变**，父页面零改动即可受益。
- 新增本地 `pending[{path,status}]` 与 `progress` 仅用于展示：① 逐张“上传中…”遮罩；② 批次进度“上传中 n/m”；③ 失败缩略图整块红色遮罩“上传失败 · 点击重试”（`retryItem` 重新调用同一 `uploadPhoto`，成功后同样 `triggerEvent('change')` 追加到 `photos`）；④ 新批次开始时保留未处理的失败项；⑤ 删除钮 40→48rpx 并加 `hover-class`；添加区加 `hover-class`、文案“添加照片”；⑥ 颜色改用令牌（`@border/@muted/@primary`）。
- 上传仍为顺序循环（未改并发模型）与 `wx.showLoading({title:'照片上传中',mask:true})`；唯一提示差异：失败时由逐张 toast 改为批末一次 toast“有照片上传失败，点击重试” + 缩略图重试入口。

## 四类样板前后截图索引（`04-samples/screenshots/`）

| 样板 | 改造前（before/） | 改造后（after/） |
|---|---|---|
| A 首页 | `baseline-A-home.png`、`baseline-A-home-error.png` | `feature-A-home.png`、`feature-A-home-error.png` |
| B 列表页 | `baseline-B-records.png`、`baseline-B-records-error.png` | `feature-B-records.png`、`feature-B-records-error.png` |
| C 详情页 | `baseline-C-detail.png`、`-detail-photos.png`、`-detail-error.png` | `feature-C-detail.png`、`-detail-photos.png`、`-detail-error.png` |
| D 表单页 | `baseline-D-training-form.png`、`-form-filled.png`、`-weekly.png` | `feature-D-training-form.png`、`-form-filled.png`、`-weekly.png` |

- “filled / weekly / photos” 截图由 automator 真实点击/滚动模拟器得到（`page.$$('.seg-item')[0].tap()`、`.tab` 切换、`wx.pageScrollTo`），用于验证交互与滚动后布局。
- `baseline-C-detail-bottom.png` 与 `-photos.png` 相同（页面已滚到底），保留不删。

## 提交审核关注点（请 ChatGPT 重点审）

1. `app.less` 只做**追加**（新增 v2 令牌 + `.ui-*`），既有类未改——是否接受此渐进式策略（相对“一次性改全局 `.card/.btn`”可回滚性更好）。
2. `records.ts` / `detail.ts` / `photo-grid.ts` 的少量 TS 改动是否仍属“仅在原有提交/加载逻辑上增加 UI 状态与重试入口”：见 `05-verification/logs/GIT-DIFF-TS.patch`（共 8.2KB，可直接审阅）。
3. `photo-grid` 失败提示由“每张失败一次 toast”变为“整批结束一次 toast + 缩略图失败遮罩可重试”，是否可接受。
4. 详情页主操作改为 `position: sticky` 吸底（未改 DOM 归属与事件），在审核通过后批量阶段推广到 `hazard/detail`、`training/detail` 等。
5. 批量阶段计划（第五阶段，待审核通过后执行）：剩余 26 页按本文档与 `UI-02` 规范迁移（优先 `check`、`rectify`、`confirm`、`hazard/*`、`training/*`），并统一 `@radius/@page-x` 旧类或保留 `.ui-*` 并存。
