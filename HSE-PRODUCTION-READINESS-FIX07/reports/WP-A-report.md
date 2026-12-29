# WP-A 专项报告：候选代码独立获取方案与验证

## 1. 目标与结论

解决 FIX06 发现的“FIX05 候选提交仅存在本地本地仓库、HSE 远端无法获取”问题。本轮不推送 `main`、不修改 PR #7、不向 HSE 远端推送业务代码（用户安全边界），采用**完整 Git bundle + 受控 bare 仓库**方式交付全部 Git 对象、源码树和元数据。

| 项目 | 结果 | 状态 |
| --- | --- | --- |
| 原始候选坐标复核 | 已核对 FIX05/FIX06/本地仓库坐标一致 | PASS |
| 独立完整 Git bundle 生成/校验 | `git bundle verify` exit=0，记录完整历史 | PASS（本地执行方自检） |
| 受控 bare 仓库 + 独立 clone/checkout | 从 bundle → bare → verify-clone 检出最终 HEAD，工作区干净 | PASS（本地执行方自检） |
| 公网/GitHub 独立获取候选代码 | 受“不推送 HSE 业务代码到正式分支/公开仓库”边界限制，未上传 GitHub；需用户批准受控交付渠道 | EXTERNAL_APPROVAL_REQUIRED |

> 本报告中的 PASS 仅代表执行方本地自检（bundle 可验证、可 clone、可检出指定 SHA），不代表 ChatGPT 独立验收，也不代表 HSE 远端已获得代码。

## 2. 代码坐标

### 2.1 FIX05 基线（候选来源）

- 分支：`local/hse-production-readiness-fix05`
- Commit：`f9ad5a77940aee479c64a8ccf38a1f319bf550ba`
- Tree：`1bc707251a8a95b49b9a228a9dd7adb31dcac79f`
- Parent：`ec86abc300c0f6fdb3516081eba0485a570bb6f5`
- 本地受控 bare 仓库：`F:/hse-sprint07/repo.git`（151.3 MB，68 refs；remote `github https://github.com/ljt8825-hash/HSE.git`）
- FIX06 结论：该 commit 仅本地存在；GitHub HSE API 查询返回 422，HSE 远端无该候选。

### 2.2 FIX07 最终候选（本报告及交付对应）

- 本地分支：`local/hse-production-readiness-fix07`
- 最终 HEAD：`ba711fd0df7be366737e9bb7e4109f66c9fc9550`
- Tree：`1bc31c67b7f0f4fbaac08d5dc00b6cc70f721fc4`
- Parent：`303d093678f5050c57b8aa302f26f9f037a65560`
- 提交 1（业务守卫）：`303d093678f5050c57b8aa302f26f9f037a65560`，tree `51c4b107294eb63afc83cbadbd601315ea526188`，parent `f9ad5a77940aee479c64a8ccf38a1f319bf550ba`，`fix(fix07): harden legacy cloudflare worker feishu write shutdown guard`
- 提交 2（审计快照/行号契约同步）：`ba711fd0df7be366737e9bb7e4109f66c9fc9550`，`test(fix07): align audit snapshots and worker line evidence after legacy write guard`
- 基线..最终差异：7 files changed，194 insertions(+)，28 deletions(-)；未修改 main、PR #7、未推送任何远端。
- 工作区干净检出状态（最终检查）：`git status --porcelain` 为空。

## 3. 为什么候选只存在本地

1. FIX05/FIX07 全部整改提交都在本地独立分支 `local/hse-production-readiness-fix05` / `local/hse-production-readiness-fix07` 上完成；按既定安全边界未 push 到 HSE 正式远端（`github` remote），也未建 PR #7 变更。
2. HSE 远端默认分支不包含该本地分支对象；FIX06 通过 GitHub API 查该 SHA 返回 422（对象不存在），因此独立 reviewer 仅 clone HSE 远端无法获得候选。
3. 本轮仍未获得“向独立受控仓库推送 HSE 业务代码”的单独授权，因此不向 GitHub 上传全套源码/bundle；改为本地受控文件交付，待验收方获取后离线验证。

## 4. 独立获取交付物（受控交付，不放入公开证据仓库）

目录：`F:\hse-production-readiness-fix07\code-delivery\`

| 文件/目录 | 说明 | 大小/SHA256 |
| --- | --- | --- |
| `HSE-CANDIDATE-FIX07.bundle` | 完整 Git bundle，ref `refs/heads/local/hse-production-readiness-fix07` @ `ba711fd0...`，记录完整历史 | 119,765,261 bytes（114.22 MB）；SHA256 `ee09ec7e467d9bd13362206cfb12609bab29c98f1c27529c6169e0ccfa7e4cea` |
| `HSE-CANDIDATE-FIX07.git/` | 由 bundle `git clone --bare` 得到的受控 bare Git 仓库（完整对象库） | 本地目录，可再次 clone |
| `verify-clone-final/` | 从受控 bare 仓库独立 clone 并检出 `ba711fd0...` 的验证副本（排除在证据包外） | 9037 tracked files，工作区干净（由 `wp-a-independent-clone-result.txt` 确认） |

> bundle 体积超过 GitHub 单文件 100MB 限制且含完整 HSE 源码/历史，按安全边界不提交到公开证据仓库 `wp-b-independent-replay-evidence-public`；仅将 bundle 的 SHA256、大小、验证结果和 clone 命令写入证据包。

## 5. 独立 reviewer 获取与验证步骤

获取受控 bundle（或受控 bare 仓库副本）后执行：

```bash
# 1) 校验 bundle 完整性与 ref
sha256sum HSE-CANDIDATE-FIX07.bundle
# 期望: ee09ec7e467d9bd13362206cfb12609bab29c98f1c27529c6169e0ccfa7e4cea
git bundle verify HSE-CANDIDATE-FIX07.bundle

# 2) 独立 clone 并检出最终候选
git clone HSE-CANDIDATE-FIX07.bundle HSE-CANDIDATE-FIX07
cd HSE-CANDIDATE-FIX07
git checkout ba711fd0df7be366737e9bb7e4109f66c9fc9550

# 3) 核验 commit/tree/parent/工作区
git rev-parse HEAD
git rev-parse 'HEAD^{tree}'
git rev-parse 'HEAD^'
git status --porcelain
git ls-files | wc -l
```

执行方已用受控 bare 仓库模拟独立 clone 并完成上述验证；原始日志与结果：

- `evidence/wp-a/wp-a-bundle-create.log`（空输出，exit=0）
- `evidence/wp-a/wp-a-bundle-verify.log`（`is okay`、ref、`complete history`）
- `evidence/wp-a/wp-a-bundle-sha256.txt`
- `evidence/wp-a/wp-a-bare-clone.log`、`evidence/wp-a/wp-a-verify-clone.log`、`evidence/wp-a/wp-a-verify-checkout.log`
- `evidence/wp-a/wp-a-independent-clone-result.txt`：
  - commit=`ba711fd0df7be366737e9bb7e4109f66c9fc9550`
  - tree=`1bc31c67b7f0f4fbaac08d5dc00b6cc70f721fc4`
  - parent=`303d093678f5050c57b8aa302f26f9f037a65560`
  - subject=`test(fix07): align audit snapshots and worker line evidence after legacy write guard`
  - status_porcelain=空
  - tracked_files=9037

## 6. 代码仓库与证据仓库对应关系

| 仓库 | 用途 | 本轮动作 |
| --- | --- | --- |
| 本地受控 HSE bare `F:/hse-sprint07/repo.git` | 源 Git 对象库，含 `local/hse-production-readiness-fix07` 分支 | 只读生成 bundle，未 push、未改远端 |
| 受控代码交付 bundle/bare 仓库 | 将完整 Git 对象和源码树交付独立 reviewer | 生成于 `code-delivery/`，不进入公开证据仓库 |
| 公开证据仓库 `ljt8825-hash/wp-b-independent-replay-evidence-public` | 保存 FIX07 报告、证据、脚本、校验清单 | 仅上传本交付目录与 ZIP，**不含 HSE 源码/bundle/生产凭据** |
| HSE 远端 `https://github.com/ljt8825-hash/HSE.git` | 正式业务仓库 | 未写入、未推送、未修改 main/PR #7 |

## 7. 状态与边界

- WP-A 代码独立获取方案及本地验证：**PASS（执行方自检）**。
- 公网可匿名/独立 reviewer 从 GitHub 直接获取候选源码：**EXTERNAL_APPROVAL_REQUIRED**（需用户批准受控交付渠道：私有受控仓库/对象存储/离线介质，或单独授权推送到非正式独立仓库；公开证据仓库不适合承载 114MB HSE 源码历史）。
- 未修改 HSE main、未修改/合并 PR #7、未推送 HSE 业务代码到任何远端、未部署生产。


