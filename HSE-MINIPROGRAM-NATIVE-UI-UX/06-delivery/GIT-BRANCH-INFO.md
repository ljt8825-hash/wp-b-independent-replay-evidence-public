# 代码分支与提交信息（GIT BRANCH INFO）

## 1. 原始目录状态（只读保护对象）

- 路径：`D:\WeChatProjects\miniprogram-1`
- 是否 Git 仓库：**否**（`git status` → `fatal: not a git repository`）
- 保护方式：全量 157 文件 SHA256 基线清单（`01-baseline/ORIGINAL_BASELINE_SHA256.txt`，清单 SHA256 `947c47ad8c80304589dec9fcd50844f0038673ba35616dfa4288b16e8352ce8e`），本轮结束复核与基线**完全一致**（`06-delivery/PROTECTION-VERIFY.md`）。

## 2. 独立工作副本与分支

| 项 | 值 |
|---|---|
| 工作副本（改造） | `G:\hse-dashboard\.worktrees\miniprogram-1-native-uiux` |
| 基线对照副本（只读用于截图） | `G:\hse-dashboard\.worktrees\miniprogram-1-baseline`（`git worktree` @ `main`） |
| 仓库 | 在改造副本内 `git init` 的本地仓库（未关联远端） |
| 分支 | `feature/hse-miniprogram-native-ui-ux`（已检出） |
| `main`（基线） | `c1f0b36cb635515dd904c7c980cb72efa3f8a60b` — `baseline: snapshot of D:\WeChatProjects\miniprogram-1 (157 files, unmodified)` |
| `feature/hse-miniprogram-native-ui-ux`（改造） | `8a58be0e3504064165bbc680faf3092d1d19befe`（parent `c1f0b36`）— `feat(uiux): native UI/UX sample redesign for home/records/detail/training-form` |
| 工作区状态 | `git status --porcelain` 为空（`05-verification/logs/GIT-STATUS.txt` 0 字节） |
| 行尾 | 仓库本地 `core.autocrlf=false`，与原始 LF 文件一致 |
| 是否推送 | **未推送**（原始项目无远端；未向 `HSE` 等业务仓库写入；证据目录另行上传到公开证据仓库） |

## 3. 原始日志

- `05-verification/logs/GIT-LOG.txt`、`GIT-REVS.txt`、`GIT-STATUS.txt`
- `05-verification/logs/GIT-DIFF-STAT.txt`、`GIT-DIFF-NUMSTAT.txt`
- `05-verification/logs/GIT-DIFF-TS.patch`、`GIT-DIFF-WXML.patch`

## 4. 复现命令

```powershell
# 复核原始目录未改（应输出相同 SHA256）
# 清单位于 01-baseline/ORIGINAL_BASELINE_SHA256.txt
# 复核不变量
node 05-verification/tools/verify-invariants.cjs <baselineCopy> <featureCopy> out.md
# 类型检查（不安装项目依赖）
npx -y -p typescript@5.4.5 tsc --noEmit --skipLibCheck -p tsconfig.json
```
