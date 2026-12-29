# FIX10 变更清单

## 1. 代码提交（仅独立候选分支 `fix/fix10-candidate-review`）

| 提交 | 分支 | 说明 |
|---|---|---|
| `59d3a6760c5503574116e5c122ac876e2f48672c` | FIX09 候选（只读审查对象） | FIX09 11 文件 +126/-58；未修改该提交，未推送 |
| `dd74bf386f39b4f7b4d219deb757cca37aa6d4b8` | `fix/fix10-candidate-review` | FIX10 修复 `server/r04-modules/isolated-test-db.cjs` 回调身份核验失败重复释放；新增 `server/__tests__/isolated-test-db.unit.test.js`；+103/-2（2 文件） |

基线 `79bbfd77aeb70b1f60b1d41be84007f88efac3d0` → FIX10 HEAD `dd74bf386f39b4f7b4d219deb757cca37aa6d4b8`：12 文件，+227/-58（含重叠行合并统计；FIX09 单独为 11 文件 +126/-58）。未修改 `main`、PR #7、G 盘原始工作区、D 盘微信小程序、生产数据库或生产迁移文件；未推送 HSE 业务代码。

## 2. FIX10 交付文件

### 审查/裁决/治理报告（`reports/`）
- `WP-A-CANDIDATE-CODE-REVIEW.md`：候选完整 diff/补丁说明、11 文件清单、B4 逐行、横向分支、连接池门控、环境变量绕过、隐式 5432/开发库盘点
- `WP-B-B2-DECISION-READINESS-AND-FORM.md`：四类请求路径、403/409 信息泄露分析、三方案矩阵、推荐意见、业务裁决单
- `WP-C-SCORING-DECISION-READINESS-AND-FORM.md`：E-08-08 代码/测试/迁移证据、1/5/配置驱动矩阵、正式裁决单
- `WP-D-PRODUCTION-MIGRATION-BASELINE.md`：迁移资产/账本/依赖矩阵、字段差异、顺序/回滚/风险
- `WP-E-PRODUCTION-ORG-MAPPING-READINESS.md`：映射字段、人员规则、默认拒绝、初始化流程与核对清单
- `WP-F-COMPOSE-WORKER-READINESS.md`：Compose/Dockerfile 盘点、目标架构、验收矩阵、Worker 监控处置、外部批准
- `WP-G-EVIDENCE-INTEGRITY-REPAIR.md`：FIX09 证据包缺陷核对与 R1 修复
- `WP-H-REGRESSION-AND-ADMISSION.md`：综合回归日志索引、生产准入矩阵、最终状态
- `RISKS-AND-OPEN-ITEMS.md`、`CHANGE-LIST.md`
- `UPLOAD-RECEIPT.md`（上传后生成）：公开证据分支/提交/文件数/回读结果

### 候选补丁与 DDL（`deliverables/`）
- `FIX09-candidate.diff`：基线→FIX09 候选完整 11 文件 diff
- `FIX09-candidate.patch`：`git diff --binary` 可应用补丁（同哈希）
- `FIX10-fix.patch`：FIX09 候选→FIX10 修复增量补丁
- `candidate_ddl/WP-E-001-org-employee-township-mapping.DRAFT.sql`
- `candidate_ddl/WP-D-001-ledger-and-preflight.DRAFT.sql`
- `org-mapping-production-template.csv`（仅表头模板）
- `verify-compose-readiness.ps1`：Compose 静态验收脚本（动态项 NOT_TESTED）

### 证据（`evidence/`）
- `FIX09-remote-file-verification.json`：本轮从远端实际下载重算的 FIX09 64 文件校验报告
- `FIX09-checksum-relationships.json`：原 ZIP/解压文件/补丁/diff/R1 校验关系
- `pg-isolation-identity.txt`、`regression-summary.json`、`worker-e2e-result.json`
- `fix09-r1/HSE-FIX09-REMEDIATION-AUDIT-01-R1/`：FIX09 修复包（含真实 verification JSON 与重算 SHA256SUMS）

### 原始日志（`logs/`）
- 门控、连接池单测、B4 单测、r03-pg 两次运行、六 r04、Worker E2E、全量 Jest、语法/构建、Compose 静态验收、仓库卫生检查、建库/bootstrap/DDL 日志

### 根目录
- `README.md`、`SHA256SUMS`、FIX10 原始 ZIP 及 `.zip.sha256`

## 3. 明确未做事项

- 未修改或裁决 B2、未修改评分实现/期望/删除失败测试。
- 未执行生产迁移、未创建生产组织映射表、未写入生产数据。
- 未安装 Docker/WSL/软件、未执行 Compose 构建/启动、未真实飞书联调。
- 未修改证据仓库 `main`；未修改原 FIX09 远端分支/目录。