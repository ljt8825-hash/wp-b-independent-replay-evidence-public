# 02 候选代码 Git 坐标与差异

## Git 坐标

| 项 | 值 |
| --- | --- |
| 候选分支 | `local/hse-production-readiness-fix08` |
| 基线（FIXUP01 final） | `69d1bfc10a0234c0df5f4021c9e970f543839fd4` |
| 最终 HEAD | `cff96eaf72c390ea54f54c3c5724a1e19482e7c5` |
| 最终 Tree | `8823df2a0dac22434f75b9ac02fe4e73bfb9c798` |
| Parent | `69d1bfc10a0234c0df5f4021c9e970f543839fd4` |
| 提交标题 | `fix(fix08): support loopback mock storage base and preserve legacy voided status` |
| 工作区状态 | 干净（`git status --porcelain` 为空） |

FIX07（`ba711fd0df7be366737e9bb7e4109f66c9fc9550`）与 FIXUP01（`69d1bfc...`）分支/提交历史未被改写；未修改 GitHub main/PR #7，未推送生产。

## 相对 FIXUP01 的变化

| 文件 | 变化 |
| --- | --- |
| `server/services/attachmentStorage.js` | 修改：mock 驱动支持可选 `COS_MOCK_BASE_URL` 透传，默认值不变，生产禁 mock 保持 |
| `server/scripts/r04-legacy-migration.cjs` | 修改：历史作废状态识别与保留（voided/已作废 → voided；未知状态 fail-closed）；导出 `applyFormalActivity` 供专项单测；ON CONFLICT 同步 `record_status` |
| `server/__tests__/fix08-wp-g-fixes.unit.test.js` | 新增：WP-G 两项修复专项单测 |

统计：3 files changed，89 insertions(+)，4 deletions(-)。完整差异：`git/wp-g-code.diff`；Git 命令与日志：`evidence/wp-g/git-commit-fix08.log`、`evidence/wp-h/git-coordinates-fix08.txt`。

## 复现方式

源仓库为 `F:/hse-sprint07/repo.git` 的独立 worktree；本轮未创建/上传公开 GitHub 源码包。ChatGPT 独立复现可使用本机候选 worktree（F 盘）或本地受控 Git bundle（`F:\HSE-FIX08-LOCAL-TEST\code-delivery\HSE-CANDIDATE-FIX08.bundle`，若有生成则见最终回复说明；不放入公开证据仓库、不把源码压缩包冒充 Git 历史）。