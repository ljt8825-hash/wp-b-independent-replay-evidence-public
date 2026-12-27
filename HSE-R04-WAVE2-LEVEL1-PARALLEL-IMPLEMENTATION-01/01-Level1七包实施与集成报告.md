# HSE-R04-WAVE2-LEVEL1-PARALLEL-IMPLEMENTATION-AND-ARCHITECTURE-CLOSURE-01 实施与集成报告

## 1. 基线与集成分支

- 第0层集成基线：`20294a56b2b27d855f2d9ee31a81bcdba83b5561`
- 集成分支：`local/w2-integration-level1`
- 集成 HEAD：`dd672bbc8a49e5e1535c67da76e07339793b8ee1`
- 集成 Tree：`e9dadcc83bb5a4ffa3a4d428df2f17b9f29e08d2`
- 集成顺序：`W2-B02 → W2-B03 → W2-B08 → W2-B09 → W2-B10 → W2-B11 → W2-C02`
- Cherry-pick 冲突：0；未修改 main、未推送任何分支、未修改 PR。
- 说明：D 盘空间耗尽导致新建独立集成 worktree 失败（checkout 中途 ENOSPC），已清理失败目录；集成在 `wt-w2-b02` 上创建 `local/w2-integration-level1` 完成，原包分支 `local/w2-w2-b02` 已恢复指向 B02 独立提交 `0aa5cdd`。其余 6 包 worktree/分支保持独立。

## 2. 工作包提交（实测 Git 对象）

| 工作包 | 分支 | Commit SHA | Tree | Parent |
|---|---|---|---|---|
| W2-B02 | local/w2-w2-b02 | 0aa5cdd684d08b90e3027218f2a11acbc193c669 | 580e647c1d3c756115ca1f53df6c712709fede03 | 20294a56b2b27d855f2d9ee31a81bcdba83b5561 |
| W2-B03 | local/w2-w2-b03 | 474bd6dcee9bea117aabb0d5c6549639a6eee4fa | 5bae1e67270338181312c38b02421ec7d00b5836 | 20294a56b2b27d855f2d9ee31a81bcdba83b5561 |
| W2-B08 | local/w2-w2-b08 | 2d6b7e0e12afef03ef0a88b5929ad08574f49665 | 35c1d7d5e7a960909a7f5627115dda7c4929b016 | 20294a56b2b27d855f2d9ee31a81bcdba83b5561 |
| W2-B09 | local/w2-w2-b09 | d50abc4c38b97f5ed067981e02242e4058993aaa | 65b57c17cabd0e9acd32d896cf0d2dcd47973980 | 20294a56b2b27d855f2d9ee31a81bcdba83b5561 |
| W2-B10 | local/w2-w2-b10 | c51c64bc3bd1900323a0e66eb3264666e6d7b598 | 642859fd84f12119dc5529f160aed2de4e679ad6 | 20294a56b2b27d855f2d9ee31a81bcdba83b5561 |
| W2-B11 | local/w2-w2-b11 | 31947c72ee679df33ff30908a648b6c8cc93681c | 9a7e3c95454ef88ad94bdc37b543f73bbb6ec4fd | 20294a56b2b27d855f2d9ee31a81bcdba83b5561 |
| W2-C02 | local/w2-c02 | 2711664caf27584e16e15ff8c438da7c6a19d161 | 8a141dddd5e1384372014a91c453c1dab11c1c2b | 20294a56b2b27d855f2d9ee31a81bcdba83b5561 |

## 3. 各包实际修改文件与实现摘要

### W2-B02（violationService）
- 修改 `server/services/violationService.js`；新增 `server/__tests__/w2-b-violation-identity.unit.test.js`。
- 去除按姓名反查/姓名关联（`emp.name = violator_name`），改用 `emp.employee_id = violator_id`。
- 显式 `violatorId/handlerId/punisherId/inspectorId` 经 `verifyExplicitEmployeeId` 核验，无效返回校验错误且不 INSERT/UPDATE。
- `checkerScope.ok=false` 时 `inspector_id/inspector_name` fail-closed 置 NULL；纯姓名不落 `violator_id`，仅 id_card 经统一 resolver 核验。

### W2-B03（gridViolationCandidateService + route）
- 修改 `server/services/gridViolationCandidateService.js`、`server/routes/hse-grid-violation-candidates.js`；新增 `server/__tests__/w2-b-grid-candidate-identity.unit.test.js`。
- 删除 `resolveViolatorIdByName`；confirm 新增可选显式 `violator_id`，事务内用事务 client 核验，失败 400 回滚、无部分 INSERT。
- 未传时写 NULL 并返回 `identity_pending_verification:true`；重复确认仍走原有状态/唯一约束错误分支。

### W2-B08（grid import + roster）
- 修改 `server/services/importExcelService.js`、`server/services/rosterImportService.js`（并导出 `syncGridAreasFromRoster` 供测试）；新增 `server/__tests__/w2-b-grid-import-identity.unit.test.js`。
- 删除 `_pickGridAreaByName`、编辑距离/姓名模糊匹配/片区+等级回退 SQL；网格导入仅接受显式数值 `grid_id` 并查真实 `grid_areas` 核验，不覆盖 `grid_level/position`。
- `syncGridAreasFromRoster` 仅按显式合法 `grid_id` 更新已有网格，不再按姓名推断或 INSERT 新网格；返回 `unmatchedGrids`/`unmatchedLeaders`。

### W2-B09（safety culture import + route + adapter）
- 修改 `server/services/safetyCultureImport.js`、`server/routes/hse-safety-culture.js`、`server/services/ruleEngine/adapters/safetyCultureAdapter.js`；新增 `server/__tests__/w2-b-safety-culture-identity.unit.test.js`。
- `matchEmployeeId` 仅显式 `employeeId`/`employeeCode` 核验；纯姓名返回 null。
- POST `/ledger` 伪造 employeeId 返回 400；未显式身份落 `employee_id=NULL` 并返回 `identityStatus=unlinked_no_verified_employee_id`；合法显式身份返回 `linked_verified_employee_id`。
- Adapter 删除姓名兜底，跳过原因明确为 `no-employee-id` / `not-assessment-target`。

### W2-B10（objectiveService）
- 修改 `server/services/objectiveService.js`；新增 `server/__tests__/w2-b-objective-signee-identity.unit.test.js`。
- `resolveSignee` 仅按 `employeeId/employeeCode/idCard` 经统一 resolver，并在 `v_employee_current` 确认在职当前任职；不按姓名匹配。
- `employeeLookup` 不再查询 `id_card` 明文列，不使用 `id_card ILIKE`；完整 15/18 位身份证号经 HMAC `id_card_hash` 精确子查询；`rosterCreate/rosterImport` 不传姓名。

### W2-B11（risk profile 真实表/真实列）
- 修改 `server/services/hseRiskProfileService.js`、`server/routes/hse-risk-profile-detail.js`、`server/sql/sprint61_risk_profile_migration.sql`、`server/services/riskScoreService.js`、`server/routes/hse-risk-profile-base.js`、`hse-employee-master-data-design-v1.1-final.md`、`server/sql/Sprint6.1员工风险画像开发设计说明.md`；新增 `server/__tests__/w2-b-risk-profile-identity.unit.test.js`。
- 修复 `fetchBaseProfile` 直接基于 `employee` + `employee_assignment(is_current,is_primary)` 等真实表产出 25 列，替代损坏视图依赖。
- 三违统一 `violation_records` + `v.violator_id` + `is_deleted=false`；事故 `accidents.personnel_id`；详情驾驶员扣分/三检/培训分别切 `license_demerit_records` / `hse_driver_inspection_records` / `training_records(employee_id)`；不执行 DDL。

### W2-C02（CF 认证运维工具契约）
- 修改 `grid-mobile-cloudflare/worker/tools/reset-password.mjs`、`worker/test/setup-feishu-tables.mjs`、`worker/test/seed-feishu-test-account.mjs`、`worker/test/verify-feishu-tables.mjs`、`worker/test/cfwps11-realtest.mjs`、`grid-mobile-cloudflare/docs/FEISHU_SCHEMA.md`；新增 `worker/test/cf-auth-tooling-contract.test.mjs`。
- reset 默认退役 exit 2；`--status --phone` 只读、手机号打码、不输出哈希，无写调用。
- setup/verify 身份表列清单改为真实 8 必需列（姓名/手机号/所属部门/职位/网格长等级/直接上级/分级/密码哈希）+ 可选列说明。
- seed 改为 PBKDF2 强哈希（`pbkdf2$100000$<salt>$<hash>`）、无硬编码口令、非生产门禁、不打印明文/哈希。
- cfwps11 改纯离线 `node:test`+mock fetch；文档纠正真实列、Session `sub=手机号`、WxPusher UID 仅推送绑定、删除初始口令/旧状态开关描述。

## 4. 来源区分

- **实测**：上述 Git commit/tree/parent、`git cherry-pick` 结果、Jest 集成专项 26/26、C02 离线 `node --test` 8/8、`node --check` 0 退出、静态扫描 CLEAN，均来自本轮实际命令与日志。
- **执行方报告性材料**：本报告与 JSON 为执行方汇总，不替代 ChatGPT 独立验收。
- **未实测/缺口**：6 个 B 包的 `*.pg.integration.test.js` 尚未落地，真实 PostgreSQL 隔离库集成测试 **NOT_VERIFIED**；全量 Jest 未完成；Node 24 构建/冒烟未执行（本机仅 Node v22.23.2，未找到 Node 24）；未做真实微信/飞书/COS/Cloudflare 联调。