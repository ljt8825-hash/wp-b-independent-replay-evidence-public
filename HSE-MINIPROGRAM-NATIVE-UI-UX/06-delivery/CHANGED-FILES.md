# 改动文件清单（CHANGED FILES）

- 基线：`main` `c1f0b36cb635515dd904c7c980cb72efa3f8a60b`
- 改造：`feature/hse-miniprogram-native-ui-ux` `8a58be0e3504064165bbc680faf3092d1d19befe`
- 合计：**14 个文件，+1162 / -416**（原始日志：`05-verification/logs/GIT-DIFF-STAT.txt`、`GIT-DIFF-NUMSTAT.txt`、`GIT-DIFF-TS.patch`、`GIT-DIFF-WXML.patch`）
- 无新增文件、无删除文件、无重命名。

## 1. 全局样式（追加，不修改既有取值）

| 文件 | 改动 | 性质 |
|---|---|---|
| `miniprogram/app.less` | 文件末尾追加“v2 原生 UI 规范层”：新增令牌（`@info/@disabled/@disabled-bg/@neutral-bg/@fs-*/@page-x/@gap-card/@radius-card/@radius-ctl/@ctl-h/@btn-h/@shadow-card`）与公共类（`.ui-page/.ui-page-safe/.ui-hover/.ui-hover-bg/.ui-card*/.ui-btn*/.ui-tag*/.ui-text-*/.ui-loading/.ui-state*/.ui-skeleton/.ui-field/.ui-label/.ui-req/.ui-opt/.ui-input/.ui-textarea/.ui-err-*/.ui-counter/.ui-pick*/.ui-action-bar/.ui-notice*`）。既有令牌和 `.card/.btn/.input/.tag-*/.kv/.empty` 等 **0 行修改**（diff 仅新增行）。 | 追加 |

## 2. 样板页（四件套按需改动）

| 页面 | wxml | less | ts | json |
|---|---|---|---|---|
| 样板 A 首页 `pages/home/home` | 改（结构/类名，事件与绑定不变） | 改（全量令牌化） | 未改 | 未改 |
| 样板 B 列表页 `pages/records/records` | 改（三态 + 触底态 + 类名） | 改（全量令牌化） | 改（+`emptyText` data 字段、+`onRetry()`；请求参数/分页/防重守卫/跳转不变） | 未改 |
| 样板 C 详情页 `pages/detail/detail` | 改（分区卡片/重试/吸底） | 改（令牌化） | 改（+`afterLoading` data 字段、+`onRetry()/retryScene()/retryAfter()`；原方法未改） | 未改 |
| 样板 D 表单页 `pages/training/form/form` | 改（字段/计数器/picker/提交按钮） | 改（令牌化） | **未改** | 未改 |

## 3. 共用组件

| 文件 | 改动 | 性质 |
|---|---|---|
| `components/photo-grid/photo-grid.wxml` | 新增本次批次 pending 缩略图（上传中遮罩 / 失败“点击重试”遮罩）、进度文案、`hover-class`、添加区文案“添加照片” | UI 增强 |
| `components/photo-grid/photo-grid.less` | 令牌化、删除钮 48rpx、失败遮罩、进度样式 | UI 增强 |
| `components/photo-grid/photo-grid.ts` | +`pending[]`/`progress` 本地状态；`uploadAll` 逐张状态与批末汇总提示；+`markPending()`、`retryItem()`；properties 与 `change` 事件结构不变；仍顺序 `uploadPhoto` | UI 增强（不改接口/数据结构） |

## 4. 未改动清单（关键保护对象）

- `miniprogram/app.json`、`miniprogram/app.ts`、`project.config.json`、`project.private.config.json`、`miniprogram/sitemap.json`、`tsconfig.json`、`package.json`
- `miniprogram/utils/*`（8 个文件）、`pages/training/training-util.ts`
- `components/navigation-bar/*`（未启用组件，保持原样）
- 其余 26 个页面的全部四件套文件（111 个文件逐字节一致）
- 原始目录 `D:\WeChatProjects\miniprogram-1`（157 文件全量 SHA256 一致）

## 5. 改动性质汇总

| 类型 | 文件数 |
|---|---|
| WXML（结构/类名/状态展示） | 5 |
| Less（样式） | 6 |
| TS（仅 UI 状态字段 + 重试入口） | 3 |
| JSON / 配置 / utils / 其他页面 | 0 |

逐行审阅入口：`05-verification/logs/GIT-DIFF-TS.patch`（TS 全量 diff，8.2KB）、`GIT-DIFF-WXML.patch`（WXML 全量 diff）。
