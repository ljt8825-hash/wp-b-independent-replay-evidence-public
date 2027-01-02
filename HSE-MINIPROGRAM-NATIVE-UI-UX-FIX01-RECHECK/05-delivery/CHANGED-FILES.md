# 修改文件清单（业务代码仅 2 个文件）

| # | 文件 | 修改原因 | 改动 |
|---|---|---|---|
| 1 | `miniprogram/components/photo-grid/photo-grid.ts`（提交 `d9fa336`） | 修复 review 指出的并发边界：新批次/重试上传期间旧 failed 项仍可被删除 | `onRemovePending()` 入口 `if (this.properties.disabled) return` → `if (this.properties.disabled \|\| this.data.uploading) return`，加中文注释；+2/-1 |
| 2 | `miniprogram/components/photo-grid/photo-grid.wxml`（提交 `d9fa336`） | 上传期间交互层同步隐藏失败项删除按钮 | `wx:if="{{!disabled}}"` → `wx:if="{{!disabled && !uploading}}"`；+1/-1 |

提交统计：`2 files changed, 3 insertions(+), 2 deletions(-)`。

未修改：`photo-grid.json`、`photo-grid.less`、父页面（`pages/training/form/*` 等）、`utils/*`、后端、数据库、AppID、接口、认证、路由、表单字段、依赖清单。

证据侧变更（不进入业务提交）：新增 `G:\hse-dashboard\HSE-MINIPROGRAM-NATIVE-UI-UX-FIX01-RECHECK\tools\photo-grid.test.cjs` 中的 S15 用例与 W01 的 uploading 断言（测试脚本位于证据目录，不在小程序 `miniprogram/` 内）。
