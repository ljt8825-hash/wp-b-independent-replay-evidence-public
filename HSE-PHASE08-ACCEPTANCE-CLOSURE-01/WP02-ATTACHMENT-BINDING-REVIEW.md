# WP02 后端附件绑定独立复核（HSE-PHASE08-ACCEPTANCE-CLOSURE-01）

## 1. 复核结论

**PASS（隔离 PG + 隔离 Express 实测通过；生产/真实飞书未接触）**

- 后端固定候选：branch `integration/hse-phase08-mobile-attachment-binding`，commit `770627940627fdfe307288320fc43b74111883a0`，parent `96f939f4e598bf52a2ceb89a0d7a7889a1358d1c`，tree `873c7cc75adad032989f08c8cae0fba5bc1f06f9`；提交标题 `fix(server): bind mobile business attachments transactionally for PHASE08 WP02`。
- 提交归属：本地后端仓库，remote `github=https://github.com/ljt8825-hash/HSE.git`；该候选分支仅本地存在，GitHub 查询分支为 HTTP 404（未 push）。
- 改动范围：仅 `server/services/mobileV1OpsService.js`，`+221/-73`；完整补丁 `BACKEND-COMMIT-DIFF.patch`，完整 `server/` 源码快照 `source/backend/server/` 及 `BACKEND-SOURCE-MANIFEST.json`（1631 文件）。
- 独立验收分支/worktree：`integration/hse-phase08-acceptance-binding-closure-01` @ `G:\hse-dashboard\.worktrees\server-phase08-acceptance-closure-01`，HEAD 与固定候选一致，产品源码未改；`server/node_modules` 仅以本地 Junction 指向既有依赖，不进入 Git。
- 测试环境：仅在 `127.0.0.1:5670` 从验收 worktree 启动隔离 Express（真实 PG 持久化、`ATTACHMENT_STORAGE_DRIVER=mock`），连接本机 `127.0.0.1:55439/test_hse_phase08_mp_20270102` 合成夹具库；未连接腾讯云生产 PG、生产网关或飞书。

## 2. 事务边界与绑定调用链

通用基础：

- `withPgTransaction`（`server/services/mobileV1OpsService.js:106-135`）：缺少 `db.connect` 或事务 client 时 fail-closed 抛 `DB_TRANSACTION_REQUIRED`；正常路径同一 `client` 执行 `BEGIN` → 业务写入/绑定/审计/Outbox → `COMMIT`；任一步抛错执行 `ROLLBACK` 并保留原始错误。
- `runServiceTransaction`（`:137-147`）：捕获附件绑定等 4xx 业务契约错误（`err.httpStatus` 4xx）转为受控失败响应；此时事务已经回滚，不会返回 500 或留下半成品。
- `bindNumericAttachments`（`:30-44`）复用现有 `bindAttachments`（`attachmentService`），仅绑定 `^[1-9]\d*$` 的数字附件 ID；历史非数字 file_token 保留 JSON 兼容，不进入统一绑定。
- 审核/读取补齐 `enrichTrainingRows`（`:54-84`）：按 `biz_attachments status='bound' biz_type='training_activity' biz_id=ANY(...)` 回填 sign/scene、`photoTokens`、六槽位 tokens。

逐端点源码与测试证据：

| 业务端点 | 服务函数与源码行 | 绑定/事务边界 | 幂等与失败回滚证据 | 实际结果 |
|---|---|---|---|---|
| 巡查提交 | `submitPatrol` `:317-367` | `runServiceTransaction` `:342` 内先插入巡查记录，随后 `:363` 绑定 `patrol/scene`；绑定失败回滚整条巡查记录 | 起始按 `client_request_id` 查已有记录返回幂等 `:344-348`；`PAT-01..03`、`ROLL-03` | PAT-02 绑定成功；PAT-03 重复提交 count=1；ROLL-03 绑定失败记录 15→15 回滚 |
| 巡查整改追加 | `attachPatrol` `:369-397` | `:376` 事务；`:378` `FOR UPDATE` 锁记录；仅对本次新增 tokens `:385` 绑定 `patrol/rectify` 或 `scene` `:390` | 相同 token 重复追加 `newTokens=[]` 幂等；`PAT-04/05` | PAT-04 绑定成功；PAT-05 重复追加 boundRows=2 无重复绑定 |
| 派发任务完成 | `completeTask` `:498-529` | `:502` 事务；`:503-505` `FOR UPDATE` 锁任务；`:521` 绑定 `patrol/rectify`，同事务更新任务 done 与巡查照片 `:522-526` | `task.status==='done'` 直接返回幂等 `:511-513`；`PAT-06/07` | PAT-06 task=done 且附件 bound；PAT-07 重复完成 idempotent=true |
| 隐患登记 | `submitHazard` `:707-771` | `:733` 事务；`:735-739` 幂等查重；新建隐患后 `:747` 绑定 `hazard/scene`，再写审计 `:748` 与 Outbox `:749`，全部同一 client/事务 | 重复 `client_request_id` 返回已有记录；并发唯一冲突 23505 时事务已回滚再读取已提交行 `:758-767`；`HAZ-01/02`、`ROLL-01/02`、`SUP-01` | HAZ-01 绑定成功；HAZ-02 idempotent=true；ROLL-01/02 失败回滚且附件仍 staging；SUP-01 hazards 22→22、outbox 50→50 |
| 隐患整改 | `rectifyHazard` `:848-875` | `:852` 事务；锁隐患并校验整改人/状态；`:860` 先绑定 `hazard/rectify`，再更新隐患 `:861-862`、写审计 `:864`、写 Outbox `:866` | 非整改人 403、非可整改状态 409 均回滚；`HAZ-03`、`PERM-hazard` | HAZ-03 提交整改后绑定成功且状态 pending_review；审核员读取 200 / viewer 403 / 上传者 200 |
| 日常培训 sign/scene | `submitTraining` `:988-1051` | `:999` 事务；逐 item 查幂等/插入 `:1015`；收集 signTokens/sceneTokens `:1027-1042`，`:1037` 调 `bindAttachments`，再写 Outbox `:1045`，最后 enrich `:1048` | 已有 `client_request_id` 直接复用原记录 `:1016-1017`；多 item 整批事务；`TRN-01..03`、`TRN-07`、`SUP-02` | TRN-01 sign/scene 均 bound；TRN-02 重复提交同一 recordId count=1；TRN-03 审核员详情返回 sign/scene；TRN-07 绑定失败培训记录 count=0；SUP-02 training 18→18、outbox 50→50 |
| 入职培训六槽位 | `submitOnboard` `:1053-1110` | `:1061` 事务；逐员工按 `TRAINING_ONBOARD_SLOT_KEYS=['duty','companyExam','deptExam','teamExam','threeViol','induction']`（`:15`、`:1087-1093`）收集，`:1092` 调 `bindAttachments`，再写 Outbox `:1100`，最后 enrich `:1103` | 已有 `client_request_id` 复用；内层 `txResult` 抛错先回滚再由外层返回受控 4xx `:1106-1109`；`TRN-04..06` | TRN-04 六槽位全部 bound；TRN-05 重复提交 count=1；TRN-06 审核员详情返回六槽位 tokens |

**是否存在“先提交业务记录、后异步绑定”窗口：未发现。** 上述所有写入端点的 `bindNumericAttachments` / `bindAttachments`、业务行 INSERT/UPDATE、审计与 Outbox 入队都在同一个 `withPgTransaction` 的同一 `client` 内按顺序执行；绑定抛错会触发 ROLLBACK，随后由 `runServiceTransaction` 转为受控 4xx。未发现异步绑定或 post-commit 绑定调用。

## 3. 权限边界实测

- 绑定前他人 staging 附件：审核员读取 403（`PERM-01`，未放宽权限）。
- 绑定后（patrol / hazard / training-sign / training-onboard-duty）：审核角色 `hse_manager` 200、上传者 admin 200、无权 viewer 403（`PERM-patrol`、`PERM-hazard`、`PERM-training-sign`、`PERM-training-onboard-duty`）。
- 补充权限核验（`SUP-03..05`）：新附件预签名接口匿名访问 **401**；审核员读已绑定隐患附件 **200**；viewer **403 ATTACHMENT_FORBIDDEN**。
- 历史未迁移 token：本人/审核规则仍按原权限，viewer 403、匿名 401（见 `LEGACY-PHOTO-COMPATIBILITY` 测试，不通过放宽权限解决 403）。

## 4. 测试结果与命令

| 测试 | 命令 | 退出码 | 结果 | 日志 |
|---|---|---|---|---|
| 附件绑定闭环集成（28 项） | `node <EV>/tools/phase08-binding.test.cjs <EV>/logs/attachment-binding-results.json` | 0 | **28/28 PASS** | `logs/phase08-binding.log`、`logs/attachment-binding-results.json` |
| 独立补充（Outbox 回滚/匿名 401/角色读取） | `node <EV>/tools/acceptance-supplement.test.cjs <EV>/logs/acceptance-supplement-results.json` | 0 | **6/6 PASS** | `logs/acceptance-supplement.log`、`logs/acceptance-supplement-results.json` |
| 后端相关既有 Jest | 后端验收 worktree 5 个套件 `--runInBand --forceExit` | 0 | **5 suites / 80 tests PASS** | `logs/backend-related-jest.log` |

说明：未仅凭 80 个 Jest 断言六槽位闭环；已使用隔离 Express + 真实 PG 逐端点验证上述 7 类业务流，并对 Outbox/业务行回滚与匿名 401 做了补充实测。

## 5. 残留风险与边界

- 真实后端尚未部署，真实飞书同步/队列 Worker 消费不在本轮验证范围：`EXTERNAL_DEPENDENCY / NOT_RUN`。
- 真实生产历史数据、真实对象存储附件字节与真实 Nginx 路由未验证：`NOT_RUN`。
- 仅有本地合成夹具库的真实 PG 事务证据；未接触生产数据库。
- 未发现未修复的 P0/P1 代码缺陷；KI-01 在代码级已闭环，发布侧仍需前后端配套部署。
