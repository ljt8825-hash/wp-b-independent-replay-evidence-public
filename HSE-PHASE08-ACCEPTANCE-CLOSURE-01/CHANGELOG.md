# CHANGELOG — HSE-PHASE08-ACCEPTANCE-CLOSURE-01

## 本轮独立验收补证（未修改产品源码）

- 核对固定候选归属、HEAD/Parent/Tree 与远端存在性：前端本地仓库无远端、后端候选未 push；两候选 worktree 干净只读。
- 创建独立验收分支/worktree：前端 `integration/hse-phase08-acceptance-closure-01`；后端 `integration/hse-phase08-acceptance-binding-closure-01`；HEAD 均保持固定候选不变。
- WP01：独立复核下载认证隔离源码与完整 diff，在新验收 worktree 重跑 46/46 安全测试；确认真实 `wx.downloadFile` options 无 HSE Authorization/Token，历史同源下载认证保持。
- WP02：独立复核后端 `77062794…` 完整 diff，启动隔离 Express（5670）+ 隔离 PG 重跑 28/28 绑定测试、10/10 历史照片合成测试、32/32 API 集成、5 套件/80 Jest；新增 6/6 补充测试（Outbox/业务行回滚、匿名 401、审核员 200/viewer 403）。
- WP03：在解锁桌面窗口补跑模拟器回归；26 页渲染最终 26/26 截图（首次 12 页后锁屏超时，续跑 13–26 补齐）；26 页 85 项交互 26 页全通过（85/85）；FIX01 因 Windows 自动锁屏 automator 超时仍未完成（NOT_RUN），保留原始失败日志与锁屏截图。
- WP04：完成前后端配套发布矩阵；明确必须配套发布、无需新增 DB 迁移、向后兼容要求、成对回滚方案及后端未部署时的发布阻断门禁。
- WP05：导出前后端完整补丁 `FRONTEND-COMMIT-DIFF.patch`、`BACKEND-COMMIT-DIFF.patch`；导出完整 Git 跟踪源码快照 `source/frontend`（158 文件）、`source/backend/server`（1631 文件）；生成 `FRONTEND-SOURCE-MANIFEST.json`、`BACKEND-SOURCE-MANIFEST.json`；生成 WP/测试/问题/历史兼容/网关/回滚/最终报告。
- 验收工具适配（仅证据目录脚本）：隔离工作树与输出路径；契约测试 `UPL-U15` mock 适配 legacy v1 优先/404 回退；静态审计分支断言适配验收分支；新增补充测试与源码清单生成脚本。未删除/跳过失败用例，未改测试预期以伪造 PASS。
- 真实对象存储、真实历史数据、真实 Nginx、真实微信真机、FIX01 模拟器完整回归仍标 NOT_RUN / EXTERNAL_DEPENDENCY；不宣布 PRODUCTION_READY。
