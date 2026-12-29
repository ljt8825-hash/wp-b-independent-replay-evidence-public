# 四工作线集成测试报告

总体状态：**PASS_WITH_GAPS**（WP-A PASS；WP-B PASS_WITH_GAPS；WP-C PASS；WP-D PASS_WITH_GAPS/BUSINESS_DECISION_REQUIRED；Docker Compose 仍未验收；HSE 生产准入保持阻断）。

## 1. 集成执行结果
| 检查项 | 命令/对象 | 结果 | 日志 |
|---|---|---|---|
| WP-A 门控单测 | `npx jest __tests__/db-security-gate.unit.test.js --runInBand` | 11/11 PASS | `logs/jest-wpa-gate.log` |
| WP-B 空库初始化 | `node db/bootstrap-test-schema.cjs --verify`（test_hse_baseline） | PASS，18 表/15 列/4 索引 | `logs/bootstrap-baseline-fresh.log` |
| WP-B 重复初始化 | 同库再次 bootstrap | PASS，already_applied | `logs/bootstrap-baseline-repeat.log` |
| WP-B 真实 PG 46 项 | `npx jest --config jest.r03-pg.config.js --runInBand` | 41 PASS / 5 FAIL | `logs/jest-r03-pg-baseline.log` |
| WP-C Worker E2E | `node scripts/worker-e2e-isolated.cjs`（test_hse_wpc） | 8/8 PASS | `logs/worker-e2e.log` |
| WP-D 全量 Jest | `npx jest --config jest.config.js --runInBand` | 2009 PASS / 1 FAIL（已知业务争议） | `logs/jest-full.log` |
| 构建 | `npm run build` | exit 0 | `logs/build.log` |
| 语法检查 | Worker/E2E `node --check` | exit 0 | 本报告记录 |

## 2. 依赖顺序执行说明
- 先完成 WP-A 门控加固，再进行任何连接隔离 PG 的测试；所有连接均指向 `127.0.0.1:55432` 的 `test_hse_*` 数据库。
- WP-B 完成空库可重复 bootstrap 后运行 r03-pg 46 项测试；测试前重建 `test_hse_baseline`，避免历史状态污染。
- WP-C 使用独立 `test_hse_wpc` 空库 bootstrap 后运行，使用本地 Mock 飞书。
- WP-D 静态/单元回归在清除集成环境变量后执行，未连接任何数据库。

## 3. 为什么不能宣告整体通过
- r03-pg 仍有 5 项失败，含测试夹具/旧口径与现行严格权威乡镇映射、校验顺序冲突，以及附件授权边界待排查项；
- WP-D 保留 1 项已知评分争议，业务尚未裁决；
- 六个 r04 脚本仅完成静态硬编码移除和门控接入，未逐一执行；
- 原始 Docker Compose 验收项未执行，原生进程测试不得替代；
- 生产数据库权威组织映射数据仍缺失，生产准入条件不具备。