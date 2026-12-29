# FIX07 Git 坐标与证据索引

## 1. 候选代码坐标

- 分支：`local/hse-production-readiness-fix07`
- 初始基线（FIX05）：branch `local/hse-production-readiness-fix05`；commit `f9ad5a77940aee479c64a8ccf38a1f319bf550ba`；tree `1bc707251a8a95b49b9a228a9dd7adb31dcac79f`；parent `ec86abc300c0f6fdb3516081eba0485a570bb6f5`
- 提交 1（业务守卫）：`303d093678f5050c57b8aa302f26f9f037a65560`；tree `51c4b107294eb63afc83cbadbd601315ea526188`；parent `f9ad5a77940aee479c64a8ccf38a1f319bf550ba`；subject `fix(fix07): harden legacy cloudflare worker feishu write shutdown guard`
- 最终 HEAD（提交 2，快照/行号同步）：`ba711fd0df7be366737e9bb7e4109f66c9fc9550`；tree `1bc31c67b7f0f4fbaac08d5dc00b6cc70f721fc4`；parent `303d093678f5050c57b8aa302f26f9f037a65560`；subject `test(fix07): align audit snapshots and worker line evidence after legacy write guard`
- base..HEAD 差异：`f9ad5a77..ba711fd0`，7 files changed，194 insertions(+)，28 deletions(-)
- 最终工作区：`git status --porcelain` 为空；tracked files `9037`（独立 clone 验证结果见 `evidence/wp-a/wp-a-independent-clone-result.txt`）。

## 2. 关键文件 Git blob 坐标（`git ls-tree ba711fd0...`）

| 文件路径 | Git blob SHA | 字节大小 |
| --- | --- | --- |
| `grid-mobile-cloudflare/worker/index.js` | 629f21b8a6202785194868846b4f80cc84708a53 | 260751 |
| `grid-mobile-cloudflare/worker/legacy-write-guard.js` | 54e00f946f3b00d88bf2de7de743bb584466bd50 | 2256 |
| `grid-mobile-cloudflare/worker/storage/feishuAdapter.js` | 613905e68308dcbe1835b53b85dbd9bbb76dfb22 | 18157 |
| `server/__tests__/fix07-legacy-write-guard.unit.test.js` | 4b425ead5f582bf34766ed0b2565d69423de8ab1 | 5015 |
| `server/__tests__/r04-t2-permission-matrix-contract.unit.test.js` | 55529710eea6aee52ee9c19267675bfa85bc7fe7 | 66821 |
| `server/config/legacyToV1MigrationMatrix.json` | 3bad7d803bd39c13f52405ab675a307f457326bb | 37460 |
| `server/db/audit/t3-schema-compat-audit.json` | 08735e515940af2146860ed31201246359a397c9 | 2329213 |

## 3. 提交差异清单

| 文件 | +新增 | -删除 | 说明 |
| --- | --- | --- | --- |
| `grid-mobile-cloudflare/worker/index.js` | 6 | 0 | import 守卫；fetch 开头旧写 410 拒绝 |
| `grid-mobile-cloudflare/worker/legacy-write-guard.js` | 60 | 0 | 新守卫模块（旧前缀判定、只读白名单、410 body） |
| `grid-mobile-cloudflare/worker/storage/feishuAdapter.js` | 2 | 0 | `ensureField`、`uploadMedia` 补 `assertLegacyFeishuWriteEnabled` |
| `server/__tests__/fix07-legacy-write-guard.unit.test.js` | 98 | 0 | 新守卫专项测试 |
| `server/__tests__/r04-t2-permission-matrix-contract.unit.test.js` | 11 | 11 | hazardGate/整改人硬编码行号证据同步（+1） |
| `server/config/legacyToV1MigrationMatrix.json` | 16 | 16 | 16 条 Worker legacyEvidence 行号同步（+6） |
| `server/db/audit/t3-schema-compat-audit.json` | 1 | 1 | `scannedJsFiles` 1090→1091 |

## 4. 代码独立交付物（受控，不随公开证据包上传）

| 项 | 本地路径 | 大小/SHA256 |
| --- | --- | --- |
| 完整 Git bundle | `F:\hse-production-readiness-fix07\code-delivery\HSE-CANDIDATE-FIX07.bundle` | 119,765,261 bytes；SHA256 `ee09ec7e467d9bd13362206cfb12609bab29c98f1c27529c6169e0ccfa7e4cea` |
| 受控 bare 仓库 | `F:\hse-production-readiness-fix07\code-delivery\HSE-CANDIDATE-FIX07.git` | 由 bundle `git clone --bare` 得到（本地目录） |
| 独立验证 clone | `F:\hse-production-readiness-fix07\code-delivery\verify-clone-final` | 检出 `ba711fd0...`；status 空；9037 files |
| 验证日志 | `evidence/wp-a/wp-a-*` | bundle verify exit=0；clone/bare/checkout exit=0 |

## 5. 公开证据仓库对应关系

- 公开证据仓库：`ljt8825-hash/wp-b-independent-replay-evidence-public`
- 本轮交付目录：`HSE-PRODUCTION-READINESS-FIX07/`（本目录解压内容 + `HSE-PRODUCTION-READINESS-FIX07-deliverables.zip`）
- 公开证据仓库**不包含** HSE 业务源码、完整 Git bundle、生产凭据、生产数据；候选源码获取见 WP-A 报告受控交付渠道。
- 证据仓库上传前需重新查询远端最新 main，基于最新 main 追加 FIX07 目录，不覆盖历史 FIX06 目录；上传后的远端 commit/tree/parent、逐文件 SHA256/大小/Git blob 核验见 `FINAL-RECEIPT.md` 与 `remote-verification`（最终回执中以实际上传结果为准）。

## 6. 证据文件索引（交付目录内）

- WP-A：`evidence/wp-a/`
- WP-B：`evidence/wp-b/`（含 `wp-b-feishu-write-audit.json`、`wp-b-guard-jest.log`、`wp-b-outbox-jest.log`、`legacyToV1MigrationMatrix.json`、FIX06 腾讯云只读日志）
- WP-C：`evidence/wp-c/`（含 `wp-c-contract-audit-worktree.json`、`wp-c-miniprogram-jest.log`、`wp-c-tsc*.log`、D 盘原始 SHA256 清单与差异清单）
- WP-D：`evidence/wp-d/`（Docker 静态检查 JSON/log；`pg/` 下隔离 PG 演练 JSON/log/dump）
- WP-E：`evidence/wp-e/`（对账合成自检 JSON/log）
- WP-F：`evidence/wp-f/`（最终全绿 Jest 与首次失败原始日志/JSON/exit、定向复核日志、fixup 提交日志）


