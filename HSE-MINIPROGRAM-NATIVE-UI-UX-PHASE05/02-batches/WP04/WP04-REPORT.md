# WP04 隐患治理批次（7 页）

- 提交：`f4e5bf1de974b7db5f4f8cefe82d9212af4cfa29`（parent `f01b8fbf61e1f2835715b2da24633e1b142c2e83`）
- 修改文件：14（7 页 WXML+Less），+194 / -439。
- 页面：`hazard/list/list`（隐患排查）、`hazard/form/form`（登记隐患，photo-grid）、`hazard/detail/detail`（隐患详情）、`hazard/assign/assign`（指派整改）、`hazard/todos/todos`（派给我的隐患）、`hazard/rectify/rectify`（提交整改，photo-grid）、`hazard/review/review`（隐患验收）。
- 关键处理：列表页统一 `ui-page-head + ui-card + ui-row + ui-state/ui-loading`；form/rectify 统一标签、必填星标、输入与操作按钮，`app.less` 追加 `button.ui-btn` 满宽修正后重拍 `13-hazard-form.png` 确认“暂时无法拍照，直接填写”为单行满宽；photo-grid 组件、上传字段和提交参数未动。
- 测试：`05-tests/TYPECHECK-WP04.log`（exit 0）；最终全量见 `03-audit/STATIC-AUDIT-FINAL.log`、`05-tests/INVARIANTS-PHASE05.log`、`05-tests/S15-PHOTO-GRID-TEST.log`。
- 截图：`04-screenshots/WP00-before/12-hazard-list.png … 18-hazard-review.png`；`04-screenshots/WP01-after/` 同名 after。
- 遗留问题：无（仅真机测试 NOT_RUN）。
