# tools 说明

本目录是 PHASE05 实际使用的脚本副本，便于独立复核；脚本不包含密钥或生产凭据。

| 文件 | 用途 |
|---|---|
| phase05-audit.cjs | 26 页静态审计：事件处理器存在性、根容器 ui-page、ui-* 使用、旧类清理、变更范围、TS/JSON 零改动、样板与 photo-grid 未触碰 |
| verify-invariants.cjs | 由 FIX01-RECHECK 工具复制的 PHASE05 校准副本（动态识别 wx:for-item / wx:for-index 循环别名） |
| phase05-migrate-wxml.cjs、phase05-wxml-wp03/04/05.cjs、phase05-less-wp02/03/04/05.cjs | 分页 WXML/Less 迁移与令牌化脚本（供追溯改动来源） |
| phase05-shots.cjs | 模拟器 26 页改造后截图脚本（运行时 mock，合成占位图） |
| upload-recheck.cjs、delta-recheck.cjs | 公开证据仓库上传/增量更新与匿名回读脚本（上一轮与 PHASE05 复用流程） |

S15 单测、FIX01 模拟器集成与样板截图脚本沿用 `HSE-MINIPROGRAM-NATIVE-UI-UX-FIX01-RECHECK/tools/` 原件，未修改：

- `photo-grid.test.cjs`（S15，15 项）
- `fix01-verify.cjs`（详情吸底 + photo-grid 27 项）
- `shot.cjs`（四类样板 11 张）

运行需 `NODE_PATH=G:\hse-dashboard\.worktrees\mp-uiux-tools\node_modules`（含 `miniprogram-automator`、`typescript@5.4.5`）。
