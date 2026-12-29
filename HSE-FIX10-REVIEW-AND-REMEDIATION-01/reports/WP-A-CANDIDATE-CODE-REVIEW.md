# WP-A：FIX09 候选代码完整性与安全独立审查

## 0. 审查对象与结论

- 基线：`79bbfd77aeb70b1f60b1d41be84007f88efac3d0`
- FIX09 候选提交：`59d3a6760c5503574116e5c122ac876e2f48672c`（分支 `fix/fix09-remediation-audit`）
- FIX10 审查修复提交：`dd74bf386f39b4f7b4d219deb757cca37aa6d4b8`（分支 `fix/fix10-candidate-review`，仅追加 `server/r04-modules/isolated-test-db.cjs` 回调失败分支重复释放修复及 1 个单测文件）
- 完整 diff：`deliverables/FIX09-candidate.diff`（18649 bytes，SHA256 `fe9a8235d414665dbcf8773823bf28f4d087768fe358d55f5c90162cdd1b4fdf`）
- 可应用二进制补丁：`deliverables/FIX09-candidate.patch`（同内容同 SHA256；已在 FIX09 候选工作区执行 `git apply --check --reverse`，exit 0）
- FIX10 增量补丁：`deliverables/FIX10-fix.patch`（SHA256 `dfb9f1841ebdbad486aaaa5bbfdb3b27ab4f82e3af4845ae735a59eacfccdc66`）

**审查状态：`PASS_WITH_GAPS`**

理由：
1. B4 `employee_induction` 附件授权分支已按“所有身份先校验目标员工唯一有效权威乡镇映射，缺失即拒绝”实现，未发现本人/全局审核/普通审核在映射缺失时被放行的路径。
2. 连接池 FIX09 实现存在真实缺陷：回调身份核验失败分支先 `done()` 再 `client.release(verifyErr)`，会重复释放同一连接。FIX10 已在独立候选分支修复并新增正/负向回归测试，3/3 PASS。
3. 横向检查发现 `training_activity`、`patrol`、`hazard` 仍存在在查询权威乡镇映射前直接返回 `true` 的身份分支（上传者本人、受训对象本人、巡查员本人、全局审核者），未扩大为任意记录访问，但与 B4 “无权威映射即拒绝”的统一口径不一致，属于需业务确认的遗留差距，不宣称“附件全业务类型已完成权威映射强校验”。
4. 测试入口仍存在若干历史隐式 `5432`/`safety_dashboard_dev` 默认值，已逐项列出；未修改的入口按残余风险治理。

---

## 1. 11 个变更文件清单、原因、风险与测试对应

FIX09 候选相对基线：`11 files changed, 126 insertions(+), 58 deletions(-)`。执行 `git diff --check 79bbfd77..59d3a676` exit 0。

| # | 文件路径 | 变更原因 | 主要风险/审查意见 | 对应测试与结果 |
|---|---|---|---|---|
| 1 | `server/services/attachmentService.js` | B4：`employee_induction` 授权改为所有身份先做员工存在/未软删校验与权威乡镇映射校验，映射缺失 fail-closed | 风险低；严格解析依赖 `orgMapping` 的 `approved+active+有效期内唯一行`，缺表/冲突/查询异常均返回 null。横向其他业务类型未同步统一（见 §3） | `jest-b4-attachment-unit.log`：2 suites / 26 tests PASS；`jest-r03-pg-run2.log` 中 r03Fix02 附件授权真实 PG 用例 PASS |
| 2 | `server/scripts/integration-gate.js` | 固定数据目录白名单，移除 `HSE_TEST_DB_ALLOWED_DATA_DIR` 覆盖入口 | 低风险；仅改变测试门控，不影响生产运行时连接 | `db-security-gate.unit.test.js` 含新增负向用例；`gate-negative.log` 中 5432、非测试库、远程主机均拒绝 |
| 3 | `server/r04-modules/isolated-test-db.cjs` | 对连接池每条新物理连接在 Promise/回调两条获取路径做身份核验并缓存已核验连接 | FIX09 回调失败分支重复释放；FIX10 已修复：仅 `done(verifyErr)`，无 `done` 时才 `client.release(verifyErr)` | `jest-isolated-pool-unit.log`：3/3 PASS；六 r04 隔离库、Worker E2E、r03-pg 均经该入口实际连接通过 |
| 4 | `server/scripts/worker-e2e-isolated.cjs` | Worker E2E 改用共享 `createIsolatedTestPool`，不再自行 `new Pool` 与仅核验首连接 | 低风险；减少门控规则漂移 | `worker-e2e.log`：8/8 PASS（Mock 飞书，不代表真实飞书联调） |
| 5 | `server/test/fix07-statistics-scope-e2e.js` | 历史 dev E2E 接入共享门控，无隔离配置 exit 3 拒绝；首条 SQL 校验实际库名与门控库名一致 | 中低风险；文件头注释与 `DB_NAME` 常量仍保留旧 `safety_dashboard_dev` 字样，内部 gate 端口仍写 `process.env.DB_PORT || '5432'`，但默认被门控拒绝，无法隐式连接 | `gate-negative.log`：无环境 exit 3，`BLOCKED_BY_FIXTURE` |
| 6 | `server/__tests__/db-security-gate.unit.test.js` | 新增数据目录环境变量不可覆盖白名单的负向断言 | 仅测试 | 纳入全量 Jest 通过 |
| 7 | `server/__tests__/fix01-attachment-authz.unit.test.js` | 为 5030 员工补充权威映射夹具，匹配 B4 新口径 | 仅测试夹具 | 纳入 B4 单测通过 |
| 8 | `server/__tests__/r03-attachments.unit.test.js` | FakeDb 增加严格映射查询夹具，设置 `R04_ORG_MAPPING_TABLE=test_org_mapping` 并在 `afterAll` 恢复 | 仅测试夹具；测试表名仅在测试进程设置 | 纳入全量 Jest 通过 |
| 9 | `server/__tests__/r03-pg/r03Closure.integration.test.js` | 五类活动测试员工补 `测试镇片区` 部门，满足权威映射夹具 | 仅测试夹具 | `jest-r03-pg-run2.log` 中该套件通过 |
| 10 | `server/__tests__/r03-pg/r03Core.integration.test.js` | 附件绑定授权测试员工补 `测试镇片区` 部门 | 仅测试夹具；随机 outbox 夹具存在低概率碰撞（见 §5） | `jest-r03-pg-run2.log` 中该套件通过 |
| 11 | `server/__tests__/r03-pg/r03Fix02.integration.test.js` | 非全局审核者绑定权威映射员工，不再依赖 `users.department` 文字 | 仅测试夹具；保持跨乡镇与真实 PG 异常 fail-closed 断言 | `jest-r03-pg-run2.log` 中该套件通过 |

FIX10 追加（独立提交 `dd74bf38`）：`server/r04-modules/isolated-test-db.cjs`（+3/-2）、`server/__tests__/isolated-test-db.unit.test.js`（新增 +100）。新增单测覆盖：回调失败只 `done(err)` 不重复 release；Promise 失败 release(err) 恰好一次；同一已核验连接复用不重复核验、新连接重新核验。

---

## 2. B4 `employee_induction` 逐行安全审查（当前文件 `server/services/attachmentService.js`）

| 行 | 源码行为 | 审查结论 |
|---|---|---|
| 620-626 | 进入 `employee_induction` 分支；前置校验 `user` 存在、非禁用、`uid` 正整数、`permissions` 非空数组、`db.query` 存在、`biz_id` 正整数 | 第一层 fail-closed 守卫完整；无效登录身份/空权限不可进入 |
| 629-638 | 查询 `public.employee WHERE id=$1`；异常 `return false`；要求 `empRow.id === bizId` 且 `is_deleted` 非 true/'t' | 目标员工必须存在、ID 精确匹配、未软删；查询异常直接拒绝 |
| 640-643 | 对所有身份统一执行 `resolveMappedTownStrict(db, bizId, mappingResolver)`；返回空即 `return false` | **核心 B4 修复**：映射缺失、多条冲突、未审批、非 active、过期/未生效、查询异常全部拒绝 |
| 645-648 | 本人判断仅位于映射校验之后：`user.employeeId` 优先、缺失回退参数 `eid`，与 `bizId` 相等返回 true | 本人仅在目标员工有效映射存在时获准；无映射仍 false |
| 651-654 | 全局角色判断：`GLOBAL_BUSINESS_ROLES.has(user.role)` 后还必须 `hasAnyPermission(permissions, ACTIVITY_REVIEW_PERMISSIONS)` | 全局角色无培训审核权限仍 false；即使有权限也必须先通过 642 映射校验 |
| 656-660 | 非全局审核：先要求培训审核权限，再严格解析审核者本人权威乡镇映射，与 `empTown` 严格相等才 true | 无权限、无审核者映射、乡镇不一致均 false |

**三种身份在“无权威组织映射”时的结论：**

| 身份 | 结果 | 路径 |
|---|---|---|
| 目标员工本人 | **默认拒绝** | 行 642-643 在任何本人判断前返回 false |
| 全局审核者（即使有 `activity:review`） | **默认拒绝** | 行 642-643 在全局角色判断前返回 false |
| 普通审核者（同乡镇、有权限） | **默认拒绝** | 行 642-643 在审核者映射比较前返回 false |

**有效映射下原有合法授权是否误伤：**

| 有效映射场景 | 结果 | 说明 |
|---|---|---|
| 目标员工有唯一有效 approved+active 映射，本人访问 | 允许 | 行 646-648；与修复前一致 |
| 目标员工映射有效，全局角色且持培训审核权限 | 允许 | 行 652-653；若缺权限维持拒绝 |
| 目标员工映射有效，非全局审核者有权限且映射乡镇一致 | 允许 | 行 657-660；与修复前一致 |
| 目标员工映射有效，非全局审核者有权限但乡镇不一致 | 拒绝 | 行 660；不扩大权限 |
| 目标员工映射有效，非全局审核者无培训审核权限 | 拒绝 | 行 657 |

**严格映射解析实现（`server/services/orgMapping.js`）：** SQL 条件为 `employment_status='active' AND review_status='approved' AND record_status='active' AND valid_from<=asOfDate AND (valid_to IS NULL OR valid_to>asOfDate)`，并 `JOIN public.employee e ON e.id=m.employee_id AND e.is_deleted=false`，`LIMIT 2`；0 行或多行均返回 null（即使乡镇相同也不猜测），异常返回 null。因此 B4 的映射校验为真正 fail-closed，不依赖 `employee.department` 文本兜底。

---

## 3. 附件业务类型授权分支横向检查

`canViewBoundBusiness` 使用 `switch (row.biz_type)` 避免原型键误判。检查结果：

| 业务类型 | 映射前提前放行路径（行号） | 是否存在记录存在/有效校验 | 是否存在权威映射前置校验 | 审查结论 |
|---|---|---|---|---|
| `employee_induction` | 无；本人/全局/普通均由 642 映射前置 | 是（629-638） | **是** | B4 已修复 |
| `training_activity` | 595 提交人 user；596 提交人 employee；597 受训对象本人；600 全局角色+审核权限 | 是（588-593，记录不存在拒绝） | **否**：上述 4 条在 605 起乡镇映射逻辑之前直接 true | 遗留一致性差距：不扩大为任意记录访问（仍要求是记录提交人/受训对象/全局审核且具权限），但无映射仍可见，与 B4 口径不一致 |
| `patrol`（旧表分支） | 690 上传者+上传查看权限；691 全局角色+审核权限 | 是（688-689，`isActiveBusinessRecord`） | **否**：695 才解析用户映射 | 同上；仅限记录已存在有效且身份为上传者/全局审核 |
| `patrol`（R04 回退分支） | 708-709 巡查员本人+权限；711 上传者+权限；712 全局角色+审核权限 | 是（707） | **否**：716 才解析用户映射 | 同上 |
| `hazard` | 746 上传者+上传查看权限；747 全局角色+审核权限 | 是（744） | **否**：752 才解析用户映射 | 同上 |
| 其他未知类型 | `switch` 默认 false | 不适用 | 不适用 | 默认拒绝 |

**结论：** 未发现“新增的、先放行、后校验映射”的 B4 路径；但既有 `training_activity`/`patrol`/`hazard` 存在合法身份在映射前放行的设计。若业务要求“所有附件业务类型均须权威映射”，需另立业务裁决与专项改造，不能在本轮擅自扩大改动或改变角色权限。当前保持原逻辑，仅标记差距。

**其他入口核对：** HTTP 路由使用的 `req.actor.employeeId` 由服务端移动端认证中间件构造，不是客户端 query/body 直接传入；`user.employeeId` 来源为服务端用户对象；未发现客户端可伪造 `employeeId` 绕过 B4 的入口。

---

## 4. 连接池门控路径审查（`server/r04-modules/isolated-test-db.cjs`）

| 路径 | FIX09 候选行为 | FIX10 结论 |
|---|---|---|
| 创建池前 | 先调用 `checkIntegrationGate(env)`，检查 `ALLOW_INTEGRATION_TESTS=true`、`NODE_ENV=test`、本机回环、55432、test_* 库名 | PASS |
| Promise 获取新连接 | `originalConnect().then` 中对新 client 执行 `assertConnectedTestDatabase(client, env)`；失败 `client.release(verifyErr)` 后抛出；成功加入 `WeakSet` 并返回 | PASS；失败只释放一次 |
| Promise 复用连接 | `verifiedClients.has(client)` 直接返回，不再重复查询 | PASS；身份已在本池首次获取时核验 |
| 回调获取新连接 | FIX09：`originalConnect` 回调内对未核验 client 执行身份核验；失败 `done(); client.release(verifyErr); cb(verifyErr)` | **FIX09 缺陷**：回调式 `done` 已归还底层连接，再次 `release` 导致重复释放/异常释放 |
| 回调获取已核验连接 | `verifiedClients.has(client)` 直接 `cb(null, client, done)` | PASS |
| 回调身份核验失败（FIX10） | 改为 `if (typeof done === 'function') done(verifyErr); else client.release(verifyErr); cb(verifyErr)` | PASS：有 `done` 时仅通过 `done(err)` 归还，不再 `release` |
| 连接失败（`err || !client`） | 原样 `cb(err, client, done)`，不进入核验 | PASS；不误标记已核验 |
| 构造期首次核验 | `await pool.connect()`，失败则 `pool.end()` 清理并抛出；成功 `client.release()` | PASS |
| 释放失败 | `pool.end().catch(() => {})` 仅在构造失败清理时吞掉；单连接 `client.release(err)` 由 pg 处理 | 未发现新增吞错；残余风险：`release(verifyErr)` 本身的异常未额外捕获（Promise 路径会随原 verifyErr 抛出前中断，建议后续观测，不影响安全拒绝） |

新增单测 `server/__tests__/isolated-test-db.unit.test.js` 用 mock `pg`/`integration-gate` 验证了上述关键分支，3/3 PASS（日志 `logs/jest-isolated-pool-unit.log`）。

---

## 5. `HSE_TEST_DB_ALLOWED_DATA_DIR` 绕过检查

- `server/scripts/integration-gate.js`：`getApprovedDataDirs()` 已无参数，固定返回 `DEFAULT_APPROVED_DATA_DIRS.map(normalizeDataDir)`；`checkConnectedIdentity` 调用 `getApprovedDataDirs()`，不再读取环境变量。
- 全仓（排除 `node_modules`）搜索 `HSE_TEST_DB_ALLOWED_DATA_DIR`：仅剩 `server/__tests__/db-security-gate.unit.test.js` 的测试输入，一处断言恶意路径被拒、一处固定白名单正常通过；无业务/脚本入口消费该变量。
- 门控负向实测（`logs/gate-negative.log`）：设置 `ALLOW_INTEGRATION_TESTS=true`、`HSE_TEST_DB_ALLOWED_DATA_DIR=C:\Windows` 时，`DB_PORT=5432`、`DB_NAME=safety_dashboard`、远程 `DB_HOST=10.0.0.5` 均 exit 1 被拒。
- 结论：**未发现其他环境变量入口可绕过固定数据目录白名单**。

---

## 6. 测试入口隐式回落 5432 / 开发库 / 默认连接配置盘点

| 文件/行 | 现状 | 风险等级 | 说明 |
|---|---|---|---|
| `server/test/setup.js:8-9` | `DB_PORT='5432'`、`DB_NAME='test_database'` | 中低 | 单元测试 setup 占位；当前单测 mock `config/db`，全量 Jest 未触库；但字面隐式 5432，建议后续改占位端口或改为不可连接占位 |
| `server/tests/e2e/e2e-data-fixture.js:27,41-42` | 默认 `safety_dashboard_dev` 并硬断言 dev 库 | **高（历史脚本）** | 未接入共享门控，若直接运行且环境缺省，可能连接本机开发库；不在 FIX07/09/10 执行范围，列为历史运维脚本直连治理阻断项 |
| `server/config/dbPoolOptions.js:72` | 未设置 DB_PORT/PGPORT 时默认 `5432` | 中（运行时配置） | 生产运行时默认值；上线前应以环境显式固定端口并由配置审计约束，不能依赖默认值 |
| `server/app.js:411,419`、`routes/auth.js:54`、`workers/feishuOutboxWorker.js:1163` | 生产代码存在 `5432` 默认端口 | 中（运行时配置） | 不是测试入口；列入运行时默认配置治理清单 |
| `server/db/migrations/run-migrations.cjs:12` | 头部注释示例写 `DB_PORT=5432` | 低 | 仅注释误导；代码本体已含显式门控，建议修正文档示例 |
| `server/test/fix07-statistics-scope-e2e.js:5,8,21,68` | 文件头和 `DB_NAME` 常量仍写 `safety_dashboard_dev`；gate 入参 `DB_PORT || '5432'` | 低（已门控） | 未显式提供隔离环境时 exit 3，已实测无隐式连接；注释/常量待清理 |
| 其余 `server/test/*.cjs`（d-training、fix05 等） | 多个历史脚本仍引用 `safety_dashboard_dev` | 高（历史脚本） | 未纳入本轮候选 diff，直接执行可用旧开发库；必须由后续“历史运维脚本直连治理”统一处理，本轮不擅自改业务范围 |

**结论：** 当前 FIX09/FIX10 实际执行的测试入口（r03-pg、六 r04、Worker E2E、statistics E2E）均受共享门控和连接后身份核验保护，未发生隐式 5432/开发库连接；但全仓仍存在历史脚本和默认值，不能宣称“已彻底消除隐式 5432”。

---

## 7. 本轮 WP-A 回归实测摘要

| 项目 | 命令/日志 | 结果 |
|---|---|---|
| 门控负向 | `logs/gate-negative.log` | 无授权 check-integration-gate exit 1；statistics E2E exit 3；5432/dev/远程主机均 exit 1 |
| 连接池单测 | `logs/jest-isolated-pool-unit.log` | 3/3 PASS |
| B4 附件单测 | `logs/jest-b4-attachment-unit.log` | 2 suites / 26 tests PASS |
| r03-pg 第 2 次 | `logs/jest-r03-pg-run2.log` | 45/46 PASS，唯一失败 B2 跨乡镇冲突期望 409 实际 403（保留 `BUSINESS_DECISION_REQUIRED`） |
| r03-pg 第 1 次 | `logs/jest-r03-pg.log` | 43/46；额外两项为测试夹具不稳定（见 §8），未宣称通过 |
| 六 r04 | `logs/r04-test_hse_fix10_r04_wp*.log` | 12/8/9/10/8/10，共 57/57 PASS |
| Worker E2E | `logs/worker-e2e.log` | Mock 飞书 8/8 PASS |

## 8. 审查发现但未在本轮修改的问题

1. **r03Core outbox 并发夹具随机碰撞**：`r03Core.integration.test.js:481` 使用 `900000 + i + Math.floor(Math.random()*1000)` 插入 12 行，存在唯一键 `ux_pg_sync_outbox_active_dedup` 碰撞概率；首次运行因此失败，第二次通过。属于测试夹具不稳定，不是生产代码回归。
2. **r03Closure 6 路并发同键偶发 503**：首次运行 `r03Closure.integration.test.js:373` 出现一个 503；第二次运行通过。该路径当前行为属于 B2 幂等并发语义范围，建议在 B2 裁决/后续专项中用重复压力测试确认，不作为已修复项。
3. **其余附件业务类型映射前置一致性**：见 §3，待业务决定是否推广 B4 口径。
