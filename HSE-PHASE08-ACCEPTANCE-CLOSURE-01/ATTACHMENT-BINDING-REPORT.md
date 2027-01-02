# ATTACHMENT-BINDING-REPORT — HSE-PHASE08-ACCEPTANCE-CLOSURE-01

本文件为 WP02 复核的简要回执，完整逐端点源码/测试见 `WP02-ATTACHMENT-BINDING-REVIEW.md`。

## 状态

**PASS（隔离 Express + 真实隔离 PG）；生产/真实飞书未接触。** 后端固定候选 `770627940627fdfe307288320fc43b74111883a0`（parent `96f939f4e598bf52a2ceb89a0d7a7889a1358d1c`，tree `873c7cc75adad032989f08c8cae0fba5bc1f06f9`），仅改 `server/services/mobileV1OpsService.js` `+221/-73`。

## 逐端点绑定闭环

| 端点 | 绑定位置 | 结果 |
|---|---|---|
| 巡查提交 | `:363` `patrol/scene`，同事务 INSERT + 绑定 + 幂等查重 | PAT-02 成功；PAT-03 count=1；ROLL-03 失败回滚 |
| 巡查整改追加 | `:390` `patrol` 的 `rectify`/`scene`，`FOR UPDATE` + 仅新增 tokens | PAT-04 成功；PAT-05 幂等 boundRows=2 |
| 任务完成 | `:521` `patrol/rectify` 与 task done/记录更新同事务 | PAT-06 成功；PAT-07 重复完成 idempotent=true |
| 隐患登记 | `:747` `hazard/scene`，同事务审计 `:748` + Outbox `:749`；23505 回滚后幂等读 | HAZ-01 成功；HAZ-02 幂等；ROLL-01/02 回滚；SUP-01 hazards 22→22、outbox 50→50 |
| 隐患整改 | `:860` `hazard/rectify`，先绑定后更新/审计/Outbox `:866` | HAZ-03 成功且 pending_review |
| 培训 sign/scene | `:1037` `bindAttachments`，`:1045` Outbox，同事务逐 item | TRN-01 sign/scene bound；TRN-02 同 recordId；TRN-03 审核员读取成功；TRN-07/SUP-02 失败回滚 training 18→18、outbox 50→50 |
| 入职六槽位 | `:1092` 绑定 `duty/companyExam/deptExam/teamExam/threeViol/induction`（`:15`），`:1100` Outbox | TRN-04 六槽位 bound；TRN-05 count=1；TRN-06 六槽位可读 |

## 事务/权限确认

- 所有业务 INSERT/UPDATE、附件绑定、审计、Outbox 均在同一 `withPgTransaction` 的同一 `client` 内，无先提交后异步绑定窗口；绑定错误由 `runServiceTransaction` 回滚后转受控 4xx。
- 审核角色 `hse_manager` 可读已绑定附件 200；无权 viewer 403；上传者 200；匿名访问预签名接口 401；未绑定 staging 他人读取 403；未通过放宽权限解决 403。

## 测试结果

- 附件绑定测试：`node <EV>/tools/phase08-binding.test.cjs` → exit 0，**28/28 PASS**。
- 补充测试：`node <EV>/tools/acceptance-supplement.test.cjs` → exit 0，**6/6 PASS**。
- 后端相关 Jest：**5 suites / 80 tests PASS**。
- 日志：`logs/phase08-binding.log`、`logs/acceptance-supplement.log`、`logs/backend-related-jest.log`。
