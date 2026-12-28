# 最终候选代码、Git 坐标与完整 Diff

## 一、坐标

| 项目 | 值 |
|---|---|
| 基线分支 | `local/prod-closure-sprint07-fix02` |
| 基线 HEAD | `c8fe0ff0ff51714cebcc47a1645905d41df88678` |
| 基线 Tree | `4cd31d86b6bfd2abaff4cfcf6b3faf7798e26bf8` |
| 基线 Parents | `b0d28bb1071b97a3f5f2eb17b4b2e4caf0457a04`、`8aa3f1ddd8db024310c49614dfb744f70067a1f1` |
| 统一候选分支 | `local/hse-production-readiness-integration` |
| 统一候选 HEAD | `f36962902c336a5821af90995058b80a94b1e6a0` |
| 统一候选 Tree | `005cb7b13980cd870dc00ffe8cbd286bbbddc445` |
| 统一候选 Parent | `c8fe0ff0ff51714cebcc47a1645905d41df88678` |
| FIX01 分支头 | `b1335100b3c7e3fff584018d2abd7086ef5149c0`（未改动） |
| FIX02 分支头 | `c8fe0ff0ff51714cebcc47a1645905d41df88678`（未改动） |
| 干净检出路径 | `F:\hse-production-readiness-integrated\worktrees\clean-final`（detached at `f369629...`） |
| 集成分支 worktree | `F:\hse-production-readiness-integrated\worktrees\integration` |
| 原始 Git 仓库 | `F:\hse-sprint07\repo.git` |
| 本仓库镜像中的 main | 不存在 `main` ref（未修改任何 main；未推送到远端） |

## 二、候选 diff 概要（`c8fe0ff..f369629`）

`git/candidate.diff` 完整保存；`git/candidate.diffstat.txt` 保存统计。变更 9 个文件（155 insertions / 33 deletions）：

| 文件 | 变更 | 说明 |
|---|---|---|
| `server/scripts/audit-miniprogram-mobile-calls.cjs` | 151 行变动 | 从源码解析 Express v1 实际路由，核对小程序 v1 调用路径覆盖；保留旧非 v1 调用阻断检查 |
| `server/__tests__/sprint07-integration-mobile-call-audit.unit.test.js` | +23 | 新增路由覆盖审计单测（1 个测试） |
| `server/db/audit/t3-schema-compat-audit.json` | 1 行 | T3 扫描文件数随新增测试 1086→1087 重算 |
| `server/scripts/_archive/_r6_cmp_api_sql.js`、`_r6_confirm_api.js`、`_r6_gen_token.js`、`_r6_probe_api.js`、`_r6_probe_bc.js`、`_r6_upload_api.js` | 各 1 行 | 移除硬编码 JWT 密钥字面量，改为 `process.env.JWT_SECRET` fail-closed |

候选代码快照副本位于 `code/`（保留相对路径，仅包含上述改动文件；完整工作树以 Git 仓库与 worktree 为准）。

## 三、提交与测试溯源

- 候选提交：`chore(sprint07-integration): harden mobile route audit and redact archived secrets`
- 测试前工作区：干净（`evidence/final/git-status-before-tests.txt` 0 字节）。
- 全量 Jest 后工作区：出现 1 个既有测试生成的 `fix09` 证据文件改动；已 `git checkout -- .` 恢复，恢复后 `git status` 干净（`evidence/final/git-status-after-tests.txt`、`git-status-after-restore.txt`）。
- 最终干净检出状态：`evidence/final/git-coordinates.json` 中 `clean_status=""`、`integration_status=""`。
- 未使用 main、未合并 PR #7、未推送 HSE 业务代码。