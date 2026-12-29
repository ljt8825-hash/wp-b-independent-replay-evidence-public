# FIX06 Git 提交坐标与证据索引

## 1. 代码候选坐标（本轮未创建业务提交）

- 候选分支：`local/hse-production-readiness-fix05`
- 候选 HEAD：`f9ad5a77940aee479c64a8ccf38a1f319bf550ba`
- 候选 Tree：`1bc707251a8a95b49b9a228a9dd7adb31dcac79f`
- 候选 Parent：`ec86abc300c0f6fdb3516081eba0485a570bb6f5`
- 本地 bare 仓库：`F:/hse-sprint07/repo.git`
- 本地集成 worktree：`F:\hse-production-readiness-fix05\worktrees\integration`（工作区干净）
- 远端 HSE 仓库：`ljt8825-hash/HSE`；候选提交不在远端（GitHub API 422），独立获取 FAIL。
- 本轮 HSE 代码提交：无（未修改代码、未推送）。
- 公开证据仓库：`ljt8825-hash/wp-b-independent-replay-evidence-public`；FIX06 目录 `HSE-PRODUCTION-READINESS-FIX06`；本次上传 commit/tree/parent 见交付根目录 `remote-upload-manifest.json` 与 `remote-verification/remote-verify.json`（上传后生成）。

## 2. 证据索引（交付目录 `HSE-PRODUCTION-READINESS-FIX06/` 内）

| 路径 | 内容 |
|---|---|
| `00-总体执行报告.md` | 总体结果、测试、风险、是否具备审批条件 |
| `01-上线门禁表.md` | 19 项门禁状态总表 |
| `02-风险阻断与外部审批清单.md` | 风险、阻断、待审批事项 |
| `10-生产上线最短路径及外部条件清单.md` | 外部资源 A/B/C 分级 |
| `reports/WP-A-report.md` | 代码来源/可获取性/可复现性 |
| `reports/WP-B-report.md` | 只读 SQL 审计、隔离干跑、生产阻断 |
| `reports/WP-C-report.md` | 隔离备份恢复/010 迁移/回滚/防误删演练 |
| `reports/WP-D-report.md` | Docker 环境盘点、静态检查、外部执行步骤 |
| `reports/WP-E-report.md` | 飞书直写入口清单、收口/对账/灰度/回滚方案 |
| `reports/WP-F-report.md` | D 盘小程序只读盘点、COS/微信用例矩阵 |
| `reports/WP-G-report.md` | 历史数据迁移、对账与监控方案 |
| `reports/WP-H-report.md` | 专项测试汇总、基线、干净检出说明 |
| `reference/WP-B-PRODUCTION-PG-READONLY-PRECHECK.sql` | FIX06 强化只读预检 SQL |
| `reference/tools-fix06/` | SQL 审计、Docker 静态检查、隔离演练、只读盘点脚本 |
| `reference/WP-D-DOCKER-VALIDATION.sh/.README.md` 等 | 沿用 FIX05 的 Docker/COS/微信/飞书参考手册（标注为参考） |
| `evidence/wp-b/` | 只读 SQL 静态审计 JSON、隔离干跑日志/退出码 |
| `evidence/wp-c/` | 隔离备份、恢复清单、演练日志/JSON |
| `evidence/wp-d/` | 容器静态检查 JSON/日志、3 suites/35 tests 日志 |
| `evidence/wp-e/` | 腾讯云旧飞书适配器及 Worker 写入调用点只读核验日志 |
| `evidence/wp-f/` | D 盘小程序只读盘点日志 |
| `evidence/wp-a/` | 候选坐标、worktree 状态、GitHub API 422 证据 |
| `evidence/local-runtime-check.log`、`tencent-readonly-check.log` | 本地/腾讯云只读环境检查 |
| `SHA256SUMS.txt`、`FILE_SIZES.txt` | 逐文件校验和与大小（不包含自身） |

## 3. 核验声明

- 本交付内自检由执行方完成；**独立验收尚未发生**，不得宣称 ChatGPT 已实际完成哈希复算、独立测试或验收通过。
- 逐文件远端/本地核验结果以 `remote-verification/remote-verify.json` 为准（上传后生成）。
