# 08 生产准入总门禁矩阵（WP-G）

> 状态只使用：`PASS / PASS_WITH_GAPS / BLOCKED / EXTERNAL_APPROVAL_REQUIRED / NOT_VERIFIED`。未验证不得写成 PASS；本矩阵完成不代表生产准入通过。**生产准入状态：NOT_READY。**

| 门禁 | 上线要求 | 当前状态 | 证据/说明 |
| --- | --- | --- | --- |
| FIX08 代码独立复现（bundle/bare/clone） | 必须 | **PASS** | WP-A：bundle verify、全新 bare 导入、普通 clone HEAD/Tree/Parent 匹配，工作区干净 |
| 候选代码独立验收（ChatGPT） | 必须 | **EXTERNAL_APPROVAL_REQUIRED** | 本轮最终状态等待 ChatGPT 独立验收；不得自判通过 |
| FIXUP02 变更独立审查（本轮修复） | 必须 | **EXTERNAL_APPROVAL_REQUIRED** | 已提供 bundle、diff、真实 PG 日志；待 ChatGPT 复核 |
| 身份绑定和后端权限 | 必须 | **PASS** | FIX08 真实 PG 23/23 + FIXUP02 定向 118 tests/审计通过；未绑定/越权/伪造身份被拒；本轮 PC 作废路由 401/403 实测 |
| PG 正式保存链路 | 必须 | **PASS** | Express 真实 API 写入 PG、业务与 Outbox 同事务、失败回滚；本轮 PC 作废 200 实写 PG |
| 事务一致性 | 必须 | **PASS** | 真实 PG 提交/回滚/并发幂等/行锁/Outbox 注入失败回滚；本轮迁移并发与状态变更同事务实测 |
| Outbox 和 Worker | 必须 | **PASS_WITH_GAPS** | 真实 PG + Mock 飞书 12/12 通过；真实飞书租户未验证（EXTERNAL_BLOCKED）；真实环境验证前不得当作真实集成通过 |
| 历史迁移状态保护 | 必须 | **PASS** | WP-B 真实 PG 7/7：作废不复活、缺失状态不覆盖、active→voided 单向、未知 fail-closed、幂等/中断/并发；仅合成数据 |
| 历史迁移生产数据迁移与对账 | 必须（按迁移范围） | **NOT_VERIFIED** | 仅合成数据真实 PG；未读取/迁移生产数据；需生产迁移审批与对账 |
| 备份与恢复 | 必须 | **NOT_VERIFIED** | 本机隔离库 dump/restore-list/restore 与行数对账通过（`evidence/wp-e/`）；**生产备份恢复演练未做**，不可等同 |
| 生产环境隔离与配置 | 必须 | **NOT_VERIFIED** | 本机隔离与守卫通过；未访问生产，未核对 Tencent 云 Node/PG/Nginx/环境变量实际值；生产配置准备文档不等于配置验证通过 |
| 真实飞书验证 | 按实际切流方案确认 | **EXTERNAL_APPROVAL_REQUIRED** | 无真实飞书测试租户与最小权限凭据；若切流启用飞书同步则必须验证 |
| 真实 COS 验证 | 使用 COS 作为正式附件存储时必须 | **EXTERNAL_APPROVAL_REQUIRED** | 本轮仅 Mock 对象存储真实 HTTP 验证；无独立测试桶/凭据；采用本地存储旁路方案需业务批准但不影响 PG 主链 |
| 微信测试与真机验证 | 小程序作为正式入口时必须 | **EXTERNAL_APPROVAL_REQUIRED** | 无测试 AppID/测试账号/真机验证；本轮仅代码/静态/本机 API 验证 |
| PC 管理端培训作废可用入口 | 必须（已补齐最小入口） | **PASS** | 新增 `POST /api/training/activities/:id/void` + 受控 CLI，真实 Express/PG/CLI 8/8；不绕过权限/事务/Outbox/审计 |
| 小程序培训作废页面 | 若业务要求小程序自助作废则必须 | **NOT_VERIFIED** | 已评估延期；前提：业务确认由 PC 管理端受控入口完成作废；若否定则该门禁升级为上线前必须实现 |
| 小程序非关键页面优化 | 可延期 | **NOT_VERIFIED**（延期，不阻断） | 列入 09 上线后迭代清单 |
| 非关键报表和交互 | 可延期 | **NOT_VERIFIED**（延期，不阻断） | 列入 09 上线后迭代清单 |
| 生产部署手册/回滚手册/检查表 | 必须准备 | **PASS** | 04/05/06 文档已交付；属于准备材料，不代表生产配置或演练通过 |
| 生产上线窗口、冻结与回滚授权 | 必须 | **EXTERNAL_APPROVAL_REQUIRED** | 需用户/业务/运维另行书面授权 |
| 生产备份恢复演练签字 | 必须 | **NOT_VERIFIED** | 待生产隔离恢复实例演练 |
| 业务规则确认（作废/迁移/权限） | 必须 | **EXTERNAL_APPROVAL_REQUIRED** | 迁移 `voided` 不复活策略和历史缺失状态语义已按最保守规则实现，需业务确认；作废原因仅入 Outbox payload/审计，未持久化独立列 |

## 当前不能进入生产的原因（摘要）

1. ChatGPT 尚未独立验收本轮候选代码与证据；
2. 真实飞书、真实 COS、微信测试/真机未获授权验证；
3. 生产备份恢复演练、生产环境配置核对未做；
4. 生产上线窗口、冻结/回滚授权与业务规则确认未取得；
5. 生产数据库迁移/回填未审批执行。

因此生产准入保持 **NOT_READY**；本轮任务状态仅表示技术工作线完成并等待独立验收。