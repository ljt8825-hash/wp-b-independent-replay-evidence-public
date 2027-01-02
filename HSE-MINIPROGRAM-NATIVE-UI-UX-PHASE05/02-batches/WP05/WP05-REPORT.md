# WP05 培训管理批次（8 页）

- 提交：`5db505ec796e44a2f49af3671bdf1082c3622834`（parent `f4e5bf1de974b7db5f4f8cefe82d9212af4cfa29`）
- 修改文件：16（8 页 WXML+Less），+310 / -682。
- 页面：`training/home/home`（安全培训）、`training/onboard/onboard`（新员工入职培训，photo-grid）、`training/towns/towns`（待审核乡镇）、`training/admins/admins`（待审核管理员）、`training/list/list`（培训记录）、`training/detail/detail`（培训详情）、`training/todos/todos`（退回待办）、`training/inspect/inspect`（三检表上报，photo-grid）。
- 关键处理：角色概览、待办分组、列表/详情、审核操作、三检与入职培训照片采集全部统一到 `ui-*`；循环别名（`g/it/tab/p/pi/si`）保持不变；`?kind=` 与 `?id=` 页面参数、审核/提交逻辑零改动。
- 测试：`05-tests/TYPECHECK-WP05.log`（exit 0）；最终全量见 `03-audit/STATIC-AUDIT-FINAL.log`、`05-tests/INVARIANTS-PHASE05.log`、`05-tests/S15-PHOTO-GRID-TEST.log`。
- 截图：`04-screenshots/WP00-before/19-training-home.png … 26-training-inspect.png`；`04-screenshots/WP01-after/` 同名 after（其中 `24-training-detail.png` 使用 `?kind=daily&id=T20270105-001` 加载成功，显示培训详情与照片列表）。
- 遗留问题：无（仅真机测试 NOT_RUN）。
