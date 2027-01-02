# ATTACHMENT-BINDING-REPORT — PHASE08 WP02（KI-01 闭环）

## 1. 问题复核

PHASE07 确认：`/api/mobile/v1/activities` 已将附件从 `staging` 绑定为 `bound`，但旧业务移动端 v1 端点仍只把 token 写入业务 JSON，不调用 `bindAttachments`。结果：

- `public.biz_attachments` 长期 `status='staging'`，`biz_type/biz_id` 为空；
- `getAttachmentDownloadUrl` 对 staging 仅允许上传者本人读取，跨角色审核人员（如 `hse_manager`）读取返回 403；
- 不能通过放宽权限/取消鉴权解决，必须在业务事务内建立正确绑定。

## 2. 实施位置与环境

- 独立后端 worktree：`G:\hse-dashboard\.worktrees\server-phase08-binding`
- 分支：`integration/hse-phase08-mobile-attachment-binding`
- 提交：`770627940627fdfe307288320fc43b74111883a0`
- 修改：仅 `server/services/mobileV1OpsService.js`（+221 / -73）
- 未修改公共响应契约、DDL、认证/权限中间件；未删除历史兼容逻辑。

## 3. 逐业务端点绑定闭环

| 业务端点/服务 | 绑定动作 | 事务/幂等/失败处理 | 验证 |
|---|---|---|---|
| 巡查提交 `submitPatrol` | 新增 `patrol/scene` 绑定 | `runServiceTransaction` 同事务；同 `client_request_id` 重复提交幂等，不重复绑定/不报错 | PAT-02、PAT-03 |
| 巡查整改追加 `attachPatrol` | 仅对本次新增 token 绑定 `patrol/rectify` 或 `scene` | 事务；重复 token 幂等 | PAT-04、PAT-05 |
| 派发任务完成 `completeTask` | 任务行 `FOR UPDATE` 后绑定 `patrol/rectify` | 已完成任务重复提交幂等 | PAT-06、PAT-07 |
| 隐患登记 `submitHazard` | 新增 `hazard/scene` 绑定 | 事务；重复提交幂等跳过绑定 | HAZ-01、HAZ-02 |
| 隐患整改 `rectifyHazard` | 新增 `hazard/rectify` 绑定 | 事务；失败整单回滚 | HAZ-03、ROLL-01/02 |
| 日常培训上报 `submitTraining` | `signTokens→sign`、`sceneTokens→scene` | 事务；重复提交幂等；读取 `enrichTrainingRows` 回填已绑定 token | TRN-01/02/03/07 |
| 新员工入职培训 `submitOnboard` | `duty`、`companyExam`、`deptExam`、`teamExam`、`threeViol`、`induction` 六槽位逐槽绑定 | 事务；重复提交幂等；详情返回六槽 token | TRN-04/05/06 |

关键实现：

- `numericAttachmentIds`：仅接受 `[1-9]\d*` 并去重；历史非数字 file_token 继续保留在业务 JSON，不参与数值 ID 绑定，不破坏历史兼容。
- `bindNumericAttachments`：复用现有 `bindAttachments` 能力，按槽位生成绑定映射。
- `runServiceTransaction`：基于 `withPgTransaction`；事务内捕获 `ContractError`（如他人附件 403、不存在 404、附件非法状态 400）时先回滚，再抛出受控 4xx，避免未捕获异常变成 500。
- 绑定失败不产生业务关联或误绑定；部分有效 + 部分无效时整批回滚，有效附件仍保持 staging。
- 未修改权限边界：绑定后审核角色可读，无权 viewer 仍 403，匿名仍 401。

## 4. 隔离环境与测试

- 隔离数据库：本机 PostgreSQL `127.0.0.1:55439` / `test_hse_phase08_mp_20270102`（新建唯一测试库；未覆盖、清理或改动已有 postgres/phase06/phase07 测试库）
- 迁移：000–011 全部 applied（`logs/migrate-test-db.log`）
- 测试夹具：admin/hse_manager/viewer 三个本地合成账号（`tools/seed-phase08-db.cjs`，`logs/seed-test-db.log`）
- 隔离 Express：`127.0.0.1:5670`，`ATTACHMENT_STORAGE_DRIVER=mock`，`mock-cos.local`，scheduler/outbox/飞书/WPS 关闭；已停止并记录
- 集成测试：`tools/phase08-binding.test.cjs` **28/28 PASS**（`logs/attachment-binding.log`、`logs/attachment-binding-results.json`）

覆盖摘要：

- BIND-00/01：隔离环境与三角色登录确认
- PAT-01..07：巡查上传 staging → 提交绑定 → 重复幂等 → 整改追加 → 任务完成
- HAZ-01..03：隐患登记/幂等/整改绑定
- TRN-01..07：培训 sign/scene、六槽位、审核员读取 token、失败回滚
- ROLL-01..03：他人附件 403 整单回滚且无业务/Outbox 残留；混合有效+无效全回滚且有效附件仍 staging；巡查失败整条回滚
- PERM-*：patrol/hazard/training-sign/training-onboard-duty 均验证审核员 200、无权 viewer 403、上传者 200；预签名 URL host 为 `mock-cos.local`
- 后端既有相关 Jest：5 suites / 80 tests PASS（`logs/backend-related-jest.log`）

## 5. 交付与剩余依赖

- 后端修复在独立伴生分支 `77062794…`，**未合并 main、未部署**。小程序发布必须同时纳入该后端提交，否则 KI-01 在生产仍存在。
- 真实对象存储未验证（`REAL_OBJECT_STORAGE_TEST=NOT_RUN`）。
- 未改数据库结构、未删除历史附件。
