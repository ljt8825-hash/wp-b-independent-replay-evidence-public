# 集成回归与质量门禁报告

总体技术状态：**PASS_WITH_GAPS**  
生产准入状态：**NOT_READY / BLOCKED**（单独报告，不等同于本轮技术任务状态）

## 1. 执行顺序与结果
| 顺序 | 门禁 | 命令/对象 | 结果 | 日志/证据 |
|---|---|---|---|---|
| 1 | WP-C 门控源码审计 | 7 个核心文件 + new Pool/Client 盘点 | 完成；发现 2 项门控薄弱点并修复 | `WP-C-GATE-SCHEMA-AUDIT.md` |
| 2 | WP-C 门控负向测试 | `npx jest __tests__/db-security-gate.unit.test.js --runInBand` | 12/12 PASS（exit 0） | `logs/jest-wpa-gate.log` |
| 3 | Schema 初始化/验证 | `bootstrap-test-schema.cjs --verify`（r03 与 wpc 独立空库） | PASS，18 表/15 列/4 索引 | `logs/bootstrap-fix09-r03.log`、`logs/bootstrap-fix09-wpc.log` |
| 4 | 六个 r04 真实执行 | 6 个脚本分别独立 DB（55432） | 6/6 PASS，57 断言全过，清理后测试残留 0 | `logs/r04-test_hse_r04_wp*.log`、`logs/r04-cleanup.txt` |
| 5 | r03-pg 复测 | `npx jest --config jest.r03-pg.config.js --runInBand`（`test_hse_fix09_r03`） | 45 PASS / 1 FAIL（B2 业务裁决），基线 41/5 | `logs/jest-r03-pg.log` |
| 6 | Worker E2E | `node scripts/worker-e2e-isolated.cjs`（`test_hse_fix09_wpc`） | 8/8 PASS（exit 0） | `logs/worker-e2e.log`、`evidence/worker-e2e-result.json` |
| 7 | WP-E 评分规则审计 | 追溯 E-08-08、迁移脚本、夹具 | 完成；状态 `BUSINESS_DECISION_REQUIRED`，未改实现/期望 | `WP-E-SCORING-ADJUDICATION.md` |
| 8 | 全量 Jest | `npx jest --config jest.config.js --runInBand` | Suites: 1 failed / 109 passed / 110 total；Tests: 1 failed / 2010 passed / 2011 total；跳过 0；唯一失败为已知 `violationAdapter` 评分争议；无新增失败 | `logs/jest-full.log` |
| 9 | 前端构建 | `npm run build` | exit 0 | `logs/build.log` |
| 10 | 语法检查 | `node --check` Worker、worker-e2e、legacy statistics e2e、bootstrap | 全部 exit 0 | 命令输出/报告 |
| 11 | diff/行尾/锁文件/新增依赖 | `git diff --stat`、`package-lock.json` 内容差异 | 11 文件，126 insertions/58 deletions；无新增依赖；package-lock 仅既有 CRLF/LF 差异（fix09 与基线内容 diff 为空），未改锁文件 | `CHANGE-LIST.md` |

## 2. 全量 Jest 明细
- Test Suites：110 total，109 passed，1 failed。
- Tests：2011 total，2010 passed，1 failed，0 skipped。
- 已知失败：`services/ruleEngine/__tests__/violationAdapter.unit.test.js:143`（公司查处期望 5 / 实际 1）。
- 新增失败：0。首次修复 B4 后曾出现 2 个附件单测夹具失败，已通过补齐测试夹具映射（未改断言）消除；最终全量日志为 1 failed。

## 3. 其他检查
- 历史脚本 `server/test/fix07-statistics-scope-e2e.js`：默认无显式隔离配置时 exit 3 拒绝连接（负向证据 `logs/legacy-statistics-e2e-negative.log`）。
- 六个 r04 脚本：未跳过、未静态替代，均真实执行；完整日志保留。
- 测试环境隔离：所有真实 PG 测试均 `127.0.0.1:55432` + `test_*` 库；连接后身份/主机/端口/数据目录核验；未读取真实 `.env`，无真实生产密钥。