# ROLLBACK-PLAN — HSE-MINIPROGRAM-PHASE06

## 1. 本轮回滚范围

PHASE06 未修改任何小程序源码、未修改后端源码、未修改数据库 Schema、未改变生产环境。因此本轮无需代码回滚；如需撤回验证状态，仅需放弃新 worktree/分支或停止本地测试服务，不影响 PHASE05 基线。

## 2. 候选与分支回滚

- PHASE05 候选分支 `feature/hse-miniprogram-native-ui-ux` 未被改写，位于 `93c17cf3b4ba1840acc652300923ebd4462d6ae0`；任何后续发现问题可直接继续以该提交为准。
- PHASE06 分支 `integration/hse-miniprogram-phase06-verification` 与提交同一 HEAD（无新增提交）；如需撤销，可在不触碰主工作区的前提下删除临时 worktree/分支，但不删除已有证据（本轮遵守不清理/不删除证据）。
- main `c1f0b36cb635515dd904c7c980cb72efa3f8a60b` 未合并、未修改、未推送。

## 3. 本地隔离环境回滚

- 本地 Express 进程 PID 50168 已停止；日志与 PID 文件保留在 `01-environment/`。
- 本地测试库 `test_hse_phase06_mp_20270102`（55439）保留供复核；不得 DROP/覆盖。若未来需要清理，必须由用户/ChatGPT 明确授权并仅针对该唯一库。
- 借用只读后端目录 `F:\hse-preproduction-fix06\worktrees\code-fix06\server` 未被修改，无需回滚。
- 本地 `ATTACHMENT_STORAGE_DRIVER=mock` 未产生真实对象存储数据。

## 4. 证据与公开仓库

- PHASE05 历史证据目录 `HSE-MINIPROGRAM-NATIVE-UI-UX-PHASE05/` 未覆盖、未修改。
- PHASE06 证据上传至公开证据仓库新目录 `HSE-MINIPROGRAM-PHASE06/`；如需撤回仅可移除该新目录提交，不得改写 PHASE05 历史目录。
- 证据仓库上传不等于业务代码仓库推送；业务仓库未推送、未修改 PR、未发布小程序。

## 5. 未来若候选进入发布后的回滚原则（仅规划，未执行）

1. 小程序端：回退到上一已验证版本代码，保留用户数据与后端兼容接口。
2. 后端/数据库：本轮未改后端与 Schema，无迁移回滚动作；若后续另行变更，须独立备份与审批。
3. 网关：保留旧路由与新路由映射可回切配置，经审批后执行。
