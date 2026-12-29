# WP-E：生产权威组织映射准备

> 状态：**BLOCKED / NOT_READY**。测试视图 `test_org_mapping` 和测试镇/虚构员工均不得用于生产。真实组织数据须由业务负责人提供、核对并批准后才能写入生产；本轮未写入任何生产数据。

## 1. 当前字段需求盘点

运行时严格解析（`server/services/orgMapping.js`）与 B4 授权、培训活动提交、移动数据权限需要的字段：

| 来源表 | 字段 | 用途 |
|---|---|---|
| `public.employee` | `id`（主键）、`is_deleted` | 映射被引用员工必须存在且未软删；B4 还会读取 `id/department/is_deleted` 做存在性/软删校验，但乡镇归属不得采信 `department` 文本 |
| `public.users` | `id`、`employee_id`、`role`、`department`、`is_active` | 用户绑定员工、角色、审核权限与登录状态；审核者权威乡镇由 `users.employee_id -> 映射表` 推导，不采信 `department` 文本 |
| 组织映射表 | `employee_id`、`township_code`、`project_code`、`grid_code`、`org_unit_id`、`valid_from`、`valid_to`、`employment_status`、`review_status`、`record_status` | 严格解析条件：`employment_status='active'`、`review_status='approved'`、`record_status='active'`、`valid_from <= asOfDate < valid_to`，且员工 `is_deleted=false`；0 行或多行都拒绝 |
| 乡镇/项目/网格主数据 | 乡镇 canonical 编码、项目编码、网格/组织单元 ID | `township_code` 必须使用统一 canonical 编码（不是自由文本简称）；项目/网格编码需与主数据字典对齐 |

**明确边界：** `employee.department` 只作展示/历史字段；`users.department` 不能作为乡镇授权依据；测试 `test_org_mapping` 是测试夹具，不是生产映射表。

## 2. 处理规则

| 场景 | 规则 |
|---|---|
| 员工唯一归属 | 每名在职员工在任一时刻**仅允许一条** `record_status='active'` 且 `review_status='approved'`、`employment_status='active'` 的有效映射；默认只认主所属乡镇 |
| 跨乡镇人员 | 不允许同一员工同时存在两条 active 乡镇映射；如业务确有跨乡镇兼任/专项授权，应另建独立、带有效期和审批的授权表/授权流程，由业务另立制度，不得用重复映射绕过 |
| 离职人员 | 软删员工或写入离职关闭：active 映射在同事务置 `valid_to=离职生效日`、`record_status='archived'`、`employment_status='left'`；立即失效相关会话；映射关闭即时生效，历史保留 |
| 调岗人员 | 同一事务关闭旧记录（`valid_to=调岗生效日`，`record_status='archived'`，`employment_status='transferred'`）并插入新乡镇 approved active 记录；变更间隙查询即拒绝，禁止回退部门文本 |
| 历史记录 | 只归档不删除；保留 `valid_from/valid_to`、审批人、审批时间、来源与备注；更正错误采用新增记录+说明并审计，禁止篡改历史 |
| 未生效/已过期 | `valid_from > 当前日期` 或 `valid_to <= 当前日期` 均不可用，默认拒绝 |
| 重复/冲突映射 | 任一员工存在 ≥2 条满足运行时条件的有效行时，解析器返回 null，全部拒绝；必须先由业务清理冲突再开放 |
| 审批状态 | 仅 `review_status='approved' AND approved_by IS NOT NULL AND approved_at IS NOT NULL` 可用；pending/rejected 一律拒绝 |
| 多项目 | 若业务要求按项目细分，优先通过 `project_code` 在映射行中明确，不在本表制造多 active 行；无法唯一确定时拒绝 |

## 3. 正式表结构与约束（候选 DDL）

完整 DDL 见 `deliverables/candidate_ddl/WP-E-001-org-employee-township-mapping.DRAFT.sql`：

- 表：`public.org_employee_township_mapping`
- 主键：`id BIGSERIAL`
- 外键：`employee_id -> public.employee(id) ON DELETE RESTRICT`
- 字段：`township_code`、`project_code`、`grid_code`、`org_unit_id`、`valid_from`、`valid_to`、`employment_status`、`review_status`、`record_status`、`source`、`created_by`、`approved_by`、`approved_at`、`created_at`、`updated_at`、`remark`
- 唯一性约束：`ux_oetm_employee_active` 部分唯一索引 `(employee_id) WHERE record_status='active'`，确保同一员工仅一条 active 映射
- 索引：`idx_oetm_employee_effective (employee_id, valid_from, valid_to)`、`idx_oetm_township_active (township_code, employee_id)`，匹配运行时严格解析与按乡镇查询
- 校验约束：乡镇编码非空且 ≤64；`valid_to IS NULL OR valid_to > valid_from`；状态枚举；approved 必须带审批人/审批时间
- 审计字段：创建/审批/更新时间与人员、来源、备注

**注意：** 该 DDL 为 DRAFT，未进入正式迁移编号，未执行于生产；需 WP-D 的正式迁移治理与独立审查后由受控执行器发布。

## 4. 缺失/重复/失效映射的默认拒绝规则

| 条件 | 解析结果 | 授权结果 |
|---|---|---|
| 映射表不存在 / 查询异常 / SQL 错误 | `resolveMappedTownStrict` 返回 null | 全部拒绝（B4 返回 false；活动提交 403 `TOWNSHIP_SCOPE_UNMAPPED`） |
| 0 条有效映射（缺失、pending、rejected、未生效、过期、员工软删、状态非 active） | null | 全部拒绝 |
| ≥2 条满足条件（重复/重叠/冲突） | null（解析器 LIMIT 2 发现多行即拒绝，不猜） | 全部拒绝 |
| `township_code` 非法（空/超长/非字符串） | `normalizeMappedTown` 返回 null | 全部拒绝 |
| 映射有效但请求乡镇/目标员工乡镇与映射不一致 | 解析成功但比较不通过 | 拒绝（403 或 false） |
| 映射有效且身份/权限/乡镇均满足 | 返回 canonical 乡镇编码 | 按原合法授权放行 |

## 5. 生产初始化数据模板与流程

模板文件：`deliverables/org-mapping-production-template.csv`（仅表头，无数据；真实数据由业务提供，禁止用测试数据填充）。

列定义：

| 列名 | 必填 | 说明 |
|---|---|---|
| `employee_id` | 是 | 生产 `public.employee.id`，必须存在且未软删 |
| `employee_code` | 是 | 员工工号（用于业务核对，不写入映射表，导入前校验 employee_id 与工号一致） |
| `employee_name` | 是 | 员工姓名（核对用，不写入映射表） |
| `township_code` | 是 | 统一 canonical 乡镇编码；须与组织主数据字典一致 |
| `project_code` | 否 | 项目编码；无则留空 |
| `grid_code` | 否 | 网格编码；无则留空 |
| `org_unit_id` | 否 | 组织单元 ID；无则留空 |
| `valid_from` | 是 | `YYYY-MM-DD`，生效日（不得晚于批准上线日用于初始化） |
| `valid_to` | 否 | 一般为空；离职/调岗关闭时填写 |
| `employment_status` | 是 | `active`（初始化仅允许 active） |
| `review_status` | 是 | `approved`（初始化仅允许已审批） |
| `approved_by` | 是 | 审批人（业务负责人/授权审批人） |
| `approved_at` | 是 | ISO 时间 |
| `source` | 是 | 来源文件编号/版本（如“2026年度员工花名册-第X版”） |
| `remark` | 否 | 备注/核对说明 |

初始化流程：业务导出完整员工名单 → 对照乡镇主数据字典逐人确认唯一归属 → 业务负责人签字批准 → 用校验 SQL 做只读预检（员工存在且未删、无重复、编码合法、无测试标记、人数与名单一致）→ 在受控窗口由 DBA/授权执行人事务写入 → 复核 `ux_oetm_employee_active` 与只读统计 → 再次签字归档。

## 6. 业务核对清单（签字项）

- [ ] 员工名单与生产 `employee` 表核对：ID、工号、姓名逐条一致；软删/离职人员已排除
- [ ] 每名员工仅选择一个主所属乡镇；跨乡镇/兼任情况已单独说明并由业务确认处理方式（不得重复映射）
- [ ] `township_code` 全部使用批准的 canonical 编码，不使用“测试镇”等测试数据、同音简称或部门文本
- [ ] 调岗/离职历史已按生效日关闭，无两条 active 映射
- [ ] 初始化模板行数 = 业务确认在职员工数；无重复 `employee_id`
- [ ] 审批人、审批时间、来源文件版本已填写
- [ ] 测试视图 `test_org_mapping`、测试镇、虚构员工、DRAFT 表数据均未进入生产
- [ ] 业务负责人签字批准；生产写入另行授权

**业务负责人：____________  日期：____________  批准意见：____________________**

**生产映射状态：`BLOCKED`（待真实组织数据提供、核对、审批与正式迁移发布）。**