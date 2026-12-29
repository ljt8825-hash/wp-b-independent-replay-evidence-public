# Git 坐标与证据索引（FIXUP01）

## 1. 代码坐标

| 项目 | 值 |
| --- | --- |
| 源 bare 仓库 | `F:/hse-sprint07/repo.git` |
| FIXUP01 分支 | `local/hse-production-readiness-fix07-fixup01` |
| FIXUP01 worktree | `F:\hse-production-readiness-fix07-fixup01\worktrees\integration` |
| 最终 HEAD | `69d1bfc10a0234c0df5f4021c9e970f543839fd4` |
| 最终 Tree | `767b91a641e4cb6284b3bf6b3202503a93fc0e4a` |
| 最终 Parent | `1cb58e440278f4c6c090691432108c6aa59aaac0` |
| 第一提交 | `1cb58e440278f4c6c090691432108c6aa59aaac0`（Tree `6aeebd4f93f34afff5945b0228e56493edca57eb`，Parent `ba711fd0df7be366737e9bb7e4109f66c9fc9550`） |
| 第二提交（最终 HEAD） | `69d1bfc10a0234c0df5f4021c9e970f543839fd4`（Tree `767b91a641e4cb6284b3bf6b3202503a93fc0e4a`，Parent `1cb58e44...`）：同步 T3 快照 `scannedJsFiles 1094` |
| FIX07 原分支/HEAD（保持不变） | `local/hse-production-readiness-fix07` @ `ba711fd0df7be366737e9bb7e4109f66c9fc9550`（Tree `1bc31c67b7f0f4fbaac08d5dc00b6cc70f721fc4`，Parent `303d093678f5050c57b8aa302f26f9f037a65560`） |
| FIX07 基线 | `f9ad5a77940aee479c64a8ccf38a1f319bf550ba` |
| 相对 FIX07 HEAD 变更 | 13 files changed, 917 insertions(+), 35 deletions(-) |
| 相对 FIX07 基线变更 | 18 files changed, 1110 insertions(+), 62 deletions(-) |
| 工作区状态 | 干净（`status --porcelain` 为空） |
| 独立 clone 追踪文件数 | 9040 |

### 变更文件清单（相对 FIX07 HEAD `ba711fd0`）

```
M miniprogram/miniprogram/api/client.ts
M miniprogram/miniprogram/pages/me/me.ts
M miniprogram/miniprogram/utils/config.ts
M miniprogram/miniprogram/utils/request.ts
A server/__tests__/fixup01-activity-void-audit.unit.test.js
A server/__tests__/fixup01-activity-void-route.unit.test.js
A server/__tests__/fixup01-miniprogram-env-isolation.unit.test.js
M server/__tests__/r04-t1-legacy-v1-matrix-contract.unit.test.js
M server/__tests__/r04-t4-miniprogram-mock-wx.unit.test.js
M server/config/legacyToV1MigrationMatrix.json
M server/db/audit/t3-schema-compat-audit.json
M server/routes/mobileV1Activities.js
M server/scripts/audit-miniprogram-mobile-calls.cjs
```

## 2. 受控完整 Git bundle（不公开上传）

| 项目 | 值 |
| --- | --- |
| Bundle 路径 | `F:\hse-production-readiness-fix07-fixup01\code-delivery\HSE-CANDIDATE-FIXUP01.bundle` |
| 大小 | `119,782,314` bytes |
| SHA256 | `59604313d40aac884e2cee07c42ea98954c9583c80c69cc3f41a3360a83e1af1` |
| SHA256 文件 | `HSE-CANDIDATE-FIXUP01.bundle.sha256` |
| Bundle refs | `refs/heads/local/hse-production-readiness-fix07-fixup01`、`refs/heads/local/hse-production-readiness-fix07` |
| 验证产物 | `verify-bare.git`、`verify-clone`（独立克隆，已 checkout 最终 HEAD，工作区干净） |
| 验证结果 | `bundle verify` / `bare clone` / 独立 clone / checkout 全部 exit=0 |
| 使用方式 | 用户通过当前对话安全提供 bundle 给 ChatGPT；`git bundle verify` → `git clone` / `git clone --bare` → `git checkout 69d1bfc10a0234c0df5f4021c9e970f543839fd4` |

## 3. 证据索引（`evidence/`）

| 文件/目录 | 内容 |
| --- | --- |
| `fixup01-wpab-unit-run1.log/.json` | 新增 WP-A/B 专项首次运行（1 测试失败，原始保留） |
| `fixup01-wpab-unit-run2.log/.json` | 新增 WP-A/B 专项最终通过：3 suites / 16 tests，exit=0 |
| `fixup01-related-suite-run1.log/.json` | 相关契约/回归首次运行（2 失败：审计器包装/业务调用识别，原始保留） |
| `fixup01-related-suite-run2.log/.json` | 相关契约/回归最终通过：8 suites / 73 tests，exit=0 |
| `fixup01-related-suite2-run1.log/.json` | 相关路由/静态首次运行（1 失败：T3 scannedJsFiles 1091→1094，原始保留） |
| `fixup01-related-suite2-run2.log/.json` | 相关路由/静态最终通过：5 suites / 97 tests，exit=0 |
| `git-commit.log`、`git-commit2.log` | 两次提交原始输出 |
| `wp-b/wp-b-contract-audit-worktree.json`、`audit-miniprogram-mobile-calls.stdout.json` | 小程序契约审计最终 JSON（exit=0、cutover_ready=true、24/24、gaps=0） |
| `wp-c/branch-refs-before-bundle.log` | bundle 前分支 refs（FIX07 `ba711fd0`、FIXUP01 `69d1bfc1`） |
| `wp-c/bundle-create.log`、`bundle-verify.log`、`bundle-verify-in-bare.log` | 完整 bundle 创建/校验日志（exit=0） |
| `wp-c/bare-clone.log`、`independent-clone.log`、`checkout.log` | bare clone/独立 clone/checkout 日志（exit=0） |
| `wp-c/wp-c-bundle-verify.json` | bundle SHA256/大小/HEAD/Tree/Parent/FIX07 保留/状态/追踪文件数 |
| `wp-c/diff-fixup01-vs-fix07-head.stat`、`diff-fixup01-vs-fix07-baseline.stat` | Diff 统计 |
| `wp-c/D-original-sha256.txt` | D 盘原始 157 文件 SHA256（与 FIX07 基线 Compare-Object diff=0） |
| `wp-c/fixup01-miniprogram-wechat-jest.log/.json` | 5 suites / 71 tests PASS（exit=0） |
| `wp-c/fixup01-tsc.log`、`fixup01-tsc-skipLibCheck.log` | 完整 tsc exit=2（仅 wx 库声明错误）；skipLibCheck exit=0 |
| `wp-d/local-env-check.json` | 本机环境只读检查（OS/CPU/内存/磁盘/工具/PG/微信开发者工具/目录/D盘统计/环境变量名） |
| `wp-d/wp-d-env-guard-test.log` | FIX08 环境守卫自测（safe ok；bad 12 违规） |
| `wp-d/wp-d-pg-drill.log`、`wp-d/pg/wp-d-pg-backup-restore-migration-drill.json`、`.../backup-restore-migration-drill.log` | 隔离 PG 演练结果（exit=0） |
| `wp-d/pg/fixup01-backup-source.dump`（74,234 bytes）、`fixup01-backup-restore-list.txt` | 隔离备份与恢复清单（非生产数据） |
| `wp-d/pg-migration-up.log`、`pg-migration-status.log`、`pg-smoke-counts.log` | 空库直接迁移失败观察原始日志（已清理该测试库，不宣称通过） |

## 4. 交付目录与公开证据

- 本地交付目录：`F:\hse-production-readiness-fix07-fixup01\delivery\HSE-PRODUCTION-READINESS-FIX07-FIXUP01\`
- 原始 ZIP：`F:\hse-production-readiness-fix07-fixup01\delivery\HSE-PRODUCTION-READINESS-FIX07-FIXUP01-deliverables.zip`
- 公开证据仓库：`ljt8825-hash/wp-b-independent-replay-evidence-public`，目录 `HSE-PRODUCTION-READINESS-FIX07-FIXUP01`
- 上传/核验结果：`04-公开证据上传与远端核验.md`、`remote-upload-manifest.json`、`remote-verification/remote-verify.json`（上传完成后生成）
- 公开上传范围：解压交付目录内全部报告/evidence/reference 工具与原始 ZIP、`SHA256SUMS.txt`、`FILE_SIZES.txt`；**不包含** HSE 源码或 `HSE-CANDIDATE-FIXUP01.bundle`。