# WP-A：FIX05 候选代码可复现性与可获取性报告

- 执行时间：2026-12-29
- 代码基线：`local/hse-production-readiness-fix05` @ `f9ad5a77940aee479c64a8ccf38a1f319bf550ba`
- Tree：`1bc707251a8a95b49b9a228a9dd7adb31dcac79f`
- Parent：`ec86abc300c0f6fdb3516081eba0485a570bb6f5`
- 本轮未修改任何 HSE 业务代码、未创建提交、未推送 HSE 代码。

## 1. 核查结果

| 检查项 | 结果 | 证据 |
|---|---|---|
| 本地 bare 仓库 `F:/hse-sprint07/repo.git` 存在候选提交 | PASS | `git show -s` 返回完整 commit/tree/parent；`refs/heads/local/hse-production-readiness-fix05` 指向同一 SHA |
| 集成 worktree 独立检出候选 | PASS | `F:\hse-production-readiness-fix05\worktrees\integration` HEAD=`f9ad5a7...`，Tree/Parent 一致，`git status --porcelain` 为空 |
| GitHub HSE 远端存在该分支 | FAIL | `git ls-remote --heads github` 共 672 个 heads，无 fix05 / production-readiness 分支 |
| GitHub HSE API 可按 SHA 获取该提交 | FAIL | `gh api repos/ljt8825-hash/HSE/commits/f9ad5a7...` 返回 HTTP 422 `No commit found for SHA` |
| 公开证据仓库包含完整代码仓库 | 否 | `ljt8825-hash/wp-b-independent-replay-evidence-public` 只保存报告、日志、补丁副本等证据，不是 HSE 完整代码仓库；补丁文件不能替代 Git 提交对象 |
| FIX05 补丁能否证明候选提交存在 | 不能 | 补丁仅表达文本差异，不能证明 commit/tree/parent 与构建环境可重建 |

## 2. 结论

**候选代码可独立获取状态：FAIL。** 候选提交真实存在于本地 bare 仓库和 FIX05 集成 worktree，Tree/Parent/分支与任务书一致，工作区干净；但该提交从未推送到 GitHub HSE 远端，独立 reviewer 无法通过 HSE 仓库 URL 或 GitHub API 拉取该 SHA。此结果符合上轮“未经授权不推送 HSE 业务代码”的边界，但意味着“代码候选可独立获取”上线门禁尚未满足。

公开证据仓库中的补丁和报告仅作为证据，**不得**表述为完整代码提交可独立获取，也不得据此推断远端存在该代码。

## 3. 后续可复现交付流程（建议，未经单独授权不执行）

1. 代码仓库：固定候选 commit SHA + tree SHA + parent SHA，建立不可变分支或 tag（例如 `release-candidate/hse-production-readiness-fix06-<date>`）；由有权限方推送到受控 HSE 远端或受控私有镜像。
2. 证据仓库：只保存报告、测试日志、SQL/演练脚本、校验和与说明；不得冒充代码仓库。
3. ZIP 交付包：只打包报告、证据、补丁/差异和校验清单；必须同时注明完整代码的仓库地址、分支、commit/tree 与拉取命令。
4. 独立复现步骤：`git init` → `git fetch <repo> <sha>` → `git checkout --detach <sha>` → `git rev-parse HEAD^{tree}` 验证 Tree，再运行干净检出测试；公开凭据、生产数据、密钥不得进入交付包。
5. 每次候选变更须重新生成 `commit/tree/parent` 坐标清单和逐文件 SHA256，并由独立验收方实算哈希与测试，不以执行方自检替代。

## 4. 状态

- WP-A 报告/盘点：完成
- 代码候选独立可获取（门禁1）：`FAIL`
- 原因：候选仅存在本地仓库/worktree，未获授权推送 HSE 远端；需要受控代码托管或单独授权推送。
