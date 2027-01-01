# 修改文件清单（FIX01）

## 1. 本轮（8a58be0 → 23384e5）实际修改：5 个文件，+114 / −43

| 文件 | 增删 | 说明 |
|---|---|---|
| `miniprogram/components/photo-grid/photo-grid.ts` | +70 / −29 | P0 核心修复：稳定 id、失败项删除、上传中禁删、重试按 id、进度按已处理张数、并发守卫 |
| `miniprogram/components/photo-grid/photo-grid.wxml` | +17 / −9 | 失败项独立删除入口、`wx:key="id"`、上传中无删除 |
| `miniprogram/components/photo-grid/photo-grid.less` | +10 / −4 | 删除按钮触控区 56rpx、层级 z-index:2、失败删除入口配色 |
| `miniprogram/pages/detail/detail.wxml` | +1 / −1 | 根节点按 `record && canContinue` 追加 `ui-page-has-bar` |
| `miniprogram/pages/detail/detail.less` | +16 / −0 | 长/短页吸底布局与安全区只计一次 |

精确增删以 `01-diff/FIX01-FIX-STAT.txt` 与 `01-diff/FIX01-FIX-DIFF.patch` 为准。

## 2. 相对基线（c1f0b36 → 23384e5）累计：14 个文件，+1241 / −424

| 文件 | 阶段 |
|---|---|
| `miniprogram/app.less` | 上轮追加 v2 原生 UI 规范层 |
| `miniprogram/components/photo-grid/photo-grid.ts/.wxml/.less` | 上轮增强 + 本轮 P0 修复 |
| `miniprogram/pages/home/home.wxml/.less` | 上轮样板 A |
| `miniprogram/pages/records/records.ts/.wxml/.less` | 上轮样板 B |
| `miniprogram/pages/detail/detail.ts/.wxml/.less` | 上轮样板 C + 本轮 P1 完善 |
| `miniprogram/pages/training/form/form.wxml/.less` | 上轮样板 D |

完整差异：`01-diff/ALL14-VS-BASELINE-DIFF.patch`（另：`ALL14-TS-DIFF.patch`、`ALL14-WXML-DIFF.patch`、`ALL14-LESS-DIFF.patch`、`ALL14-VS-BASELINE-STAT.txt`）。
单文件源码包：`HSE-FIX01-CHANGED-14-FILES.zip`；完整可运行源码：`HSE-MINIPROGRAM-NATIVE-UI-UX-FIX01-SOURCE.zip`。

## 3. Git 信息

- 分支：`feature/hse-miniprogram-native-ui-ux`
- 本轮 HEAD：`23384e59e3dfcbd12a335d2cd60d10b532935884`
- HEAD parent：`8a58be0e3504064165bbc680faf3092d1d19befe`
- `main`：`c1f0b36cb635515dd904c7c980cb72efa3f8a60b`（未合并、未改动）
- 工作区：clean；无远端（本轮未获代码推送授权，仅证据仓库上传）
- 未新增/删除文件，项目文件总数保持 157。
