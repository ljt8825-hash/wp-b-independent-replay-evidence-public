# ROLLBACK — HSE-MINIPROGRAM-PHASE08

## 1. 回滚原则

- 不重写 PHASE05/PHASE06/PHASE07 固定基线，不 force push，不修改 main/PR #7。
- 只在 PHASE08 独立分支上使用 `git revert` 或放弃候选；不在只读 worktree 上操作。
- 无数据库结构变更（DDL），无历史附件删除，无生产配置修改；回滚不涉及数据清理。
- 原始目录 `D:\WeChatProjects\miniprogram-1` 全程未修改，无需回滚。

## 2. 小程序前端回滚

当前分支 `integration/hse-miniprogram-phase08-release-closure` 相对 PHASE07 有 2 个提交：

1. `dfefdfe5e362851fd57c2437ae16b5b3146bed8b`（WP01 下载认证 + URL 校验）
2. `17ff3f4dcb5d62cf2991ad3441395efea506edc8`（WP03 历史照片 v1 优先/404 回退）

回滚到 PHASE07 行为（仅在 PHASE08 分支）：

```powershell
git -C G:\hse-dashboard\.worktrees\miniprogram-1-phase08 revert 17ff3f4dcb5d62cf2991ad3441395efea506edc8
git -C G:\hse-dashboard\.worktrees\miniprogram-1-phase08 revert dfefdfe5e362851fd57c2437ae16b5b3146bed8b
```

注意：回滚 WP01 会重新引入 P0 认证头泄漏风险，**生产候选不应回滚 WP01**；如必须回退，应与安全审批同步并优先仅回滚 WP03。

## 3. 后端伴生修复回滚

```powershell
git -C G:\hse-dashboard\.worktrees\server-phase08-binding revert 770627940627fdfe307288320fc43b74111883a0
```

回滚影响：旧业务端点回到只写 `photo_tokens` 不绑定附件（KI-01 重现，审核员读取 staging 403）。因此前端上线必须与后端修复配套，不建议单独回滚后端。

## 4. Nginx 评审稿回滚

- 本轮评审稿 `reports/nginx-phase08-gw01.conf` **未应用任何环境**；生产无需回滚。
- 如后续按审批应用：恢复变更前 Nginx 配置并 `nginx -t` 后重载即可；不涉及数据变更。

## 5. 环境与测试数据

- 隔离 Express 已停止（PID 见 `01-environment/express-local.pid`；`port 5670` 已关闭）。
- 隔离 PostgreSQL `test_hse_phase08_mp_20270102` 保留未删（禁止清理已有本地数据库）；不影响生产。
- 后端 worktree 的 `server/node_modules` 是指向原 worktree 依赖的 Junction，未纳入提交；不在提交内。
- 所有候选提交均未推送远端；如后续推送或发布，按审批流程执行。
