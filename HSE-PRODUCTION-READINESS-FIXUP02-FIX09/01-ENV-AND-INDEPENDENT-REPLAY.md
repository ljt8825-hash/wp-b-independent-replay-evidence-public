# 01 独立复现与运行环境基线（WP-A）

## 1. 结论

- FIX08 候选代码可以仅凭受控 Git bundle 独立复现；没有以公开证据仓库报告替代源码，也没有发生 `CODE_INDEPENDENT_REPLAY_BLOCKED`。
- 本轮在独立候选工作线 `local/hse-production-readiness-fixup02-fix09` 上修改，未修改 main、PR #7、FIX07/FIXUP01/FIX08 既有提交。
- 本机测试全部在原专用隔离数据库 `hse_fixup02_test` 及独立恢复库 `hse_fixup02_restore_test` 进行；未连接腾讯云生产 PG、生产飞书、生产 COS，未使用生产微信 AppID。

## 2. FIX08 受控 bundle 独立复现

| 项目 | 结果 |
| --- | --- |
| 受控 bundle | `F:\HSE-FIX08-LOCAL-TEST\code-delivery\HSE-CANDIDATE-FIX08.bundle` |
| 大小 / SHA256 | 119,784,881 bytes / `ccaef4d941abe2048733a465ec144d11534b88c72b3d98e3f1916939fbebeea5` |
| `git bundle verify` | exit 0；`The bundle records a complete history.`；`is okay` |
| 全新 bare 导入 | `replay\bare.git`（`git init --bare` + `git fetch <bundle>`），exit 0 |
| 全新普通 clone | `replay\clone`，`--branch local/hse-production-readiness-fix08`，exit 0 |
| HEAD | `cff96eaf72c390ea54f54c3c5724a1e19482e7c5`（匹配基线） |
| Tree | `8823df2a0dac22434f75b9ac02fe4e73bfb9c798`（匹配基线） |
| Parent | `69d1bfc10a0234c0df5f4021c9e970f543839fd4`（匹配基线） |
| 受控文件数 | 9,041 |
| 工作区状态 | `git status --porcelain` 0 行 |

证据：`evidence/wp-a/independent-replay-summary.txt`、`bundle-verify.log`、`fetch-bundle.log`、`clone.log`、`diff-fixup01-to-fix08.*`。

### FIX08 相对 FIXUP01 差异独立审查

差异仅 3 个文件（+89 / -4）：

1. `server/scripts/r04-legacy-migration.cjs`：FIX08 保留了显式 `voided/已作废`；独立审查发现仍存在缺口——历史来源缺失状态字段时被当作 `active` 并 `ON CONFLICT DO UPDATE`，可覆盖 PG 已存在的 `voided`。该缺口已在本轮 FIXUP02 修复（见 02 文档）。
2. `server/services/attachmentStorage.js`：仅新增 mock driver 的可选 `COS_MOCK_BASE_URL` 透传，默认仍为 `https://mock-cos.local`，生产仍禁止 mock；未改变真实 COS 链路。
3. `server/__tests__/fix08-wp-g-fixes.unit.test.js`：新增上述两项的单元测试。

Outbox、Worker、培训作废、环境守卫、身份绑定在 FIX08 相对 FIXUP01 无代码差异；其核心路径在本轮以专项 Jest、契约审计和真实 Express/PG 路由回归复核（见 03 文档）。

## 3. 本轮本机环境基线

完整机器可读记录：`evidence/wp-a/environment-baseline.json`。

| 项目 | 实测 |
| --- | --- |
| 操作系统 | Windows 11 专业版 build 26300 |
| CPU / 内存 | Intel i5-12400 6C12T / 31.72 GB |
| F 盘可用 | 约 58.14 GB（所有测试、备份演练与交付均落 F 盘） |
| C 盘可用 | 约 0.87 GB（未向 C 盘写入测试数据） |
| Node / npm / Git | v22.23.2 / 10.9.8 / 2.54.0.windows.1 |
| PostgreSQL | 本机 PostgreSQL 17.10，监听 `127.0.0.1:5433`（未使用/修改任何其他已有数据库） |
| Docker Desktop | 不存在（未安装） |
| WSL 发行版 | 无可用的 Linux 发行版 |
| 微信开发者工具 | 已安装（开始菜单：微信开发者工具），本轮仅做代码/静态核验，未使用生产 AppID |

## 4. 隔离数据库与工程目录

- 测试库：`hse_fixup02_test`（新建，先确认不存在；最小基线表 `users/employee/login_attempts/token_blacklist` 后执行迁移 001–010 全部 applied，日志 `evidence/wp-a/migration-up.log`）。
- 恢复演练库：`hse_fixup02_restore_test`（新建，仅用于本机恢复演练，未删除）。
- 候选 worktree：`F:\HSE-FIXUP02-FIX09\worktrees\candidate`；依赖目录通过未跟踪 junction 复用已有 `node_modules`，未安装或新增 npm 依赖。
- 未读取生产 `.env`；测试脚本中的数据库密码仅使用本机测试口令，不进入交付证据（交付仅含脚本与脱敏日志）。
