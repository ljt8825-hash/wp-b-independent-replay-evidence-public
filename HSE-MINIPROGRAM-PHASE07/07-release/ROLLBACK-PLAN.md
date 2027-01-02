# ROLLBACK-PLAN — HSE-MINIPROGRAM-PHASE07

## 0. 本轮执行边界

- 本轮**未部署、未合并 main、未推送业务代码、未上传体验版/正式版、未修改生产环境**，因此当前无需执行生产回滚。
- 本计划用于：若 ChatGPT 验收不通过需撤回 PHASE07 候选；或后续审批上线后出现问题时回滚到安全版本。

## 1. 候选代码回滚（本地/仓库层）

PHASE07 仅 1 个提交：
- 候选 HEAD：`f3c93821bd4fd6ef4ac77481a40d0aa75738895d`
- 父提交/PHASE06 固定基线：`93c17cf3b4ba1840acc652300923ebd4462d6ae0`
- 分支：`integration/hse-miniprogram-phase07-release-closure`（独立 worktree `G:\hse-dashboard\.worktrees\miniprogram-1-phase07`）

回滚操作（仅在需要撤销候选时由授权人执行，禁止影响 main/PHASE05/PHASE06）：

```powershell
# 方式 A：保留历史，revert 单个提交（推荐，若分支后续有提交）
git -C G:\hse-dashboard\.worktrees\miniprogram-1-phase07 revert --no-edit f3c93821bd4fd6ef4ac77481a40d0aa75738895d

# 方式 B：丢弃该候选分支自身提交（仅在该分支未推送、无后续依赖时）
# 先确认分支与提交；不要在主工作区/PHASE05/PHASE06 worktree 操作
git -C G:\hse-dashboard\.worktrees\miniprogram-1-phase07 reset --hard 93c17cf3b4ba1840acc652300923ebd4462d6ae0
```

回滚影响：
- 撤销 `miniprogram/utils/contracts.ts`（新增）、`miniprogram/utils/request.ts`、`miniprogram/pages/hazard/form/form.ts` 改动；
- 回退后 HFM-06、UPL-02、UPL-03 将重新暴露为 PHASE06 已知缺陷（隐患提交空 id 跳转、上传旧路径/字段不匹配）；
- 不影响 PHASE05/PHASE06 分支、不改变 AppID/认证/权限/后端源码/数据库结构。

## 2. 本地隔离测试环境回滚

- 本地 Express 已停止（PID 46392/49444 与第二轮 47276/49260 已停，5667 不可达），无需回滚。
- 本地测试库 `test_hse_phase07_mp_20270102` 是唯一新建库，本轮**故意保留**供独立复核，不自动清理；如需清理（仅经授权后）：仅能精确删除该库，禁止触碰 55439 上的 `postgres`、`test_hse_phase06_mp_20270102`、`test_hse_t0b_e_schema_01` 等其他库。
- Node 等效代理脚本每次运行后自动关闭 5668，无持久配置。
- 微信开发者工具 PHASE07 项目会话已关闭。

## 3. 若后续审批上线后需回滚（预案，未执行）

1. **前端版本回滚**：停止 PHASE07 体验版/正式版发布流程，重新提交上一已批准版本代码包（需保留上一已发布版本号与代码归档）；因本轮仅改请求契约与隐患表单解析，回滚后需确认上传与隐患提交与旧后端兼容（旧上传路径/字段依赖当时网关/后端兼容层）。
2. **网关映射回滚**：若已应用 `04-gateway/nginx-phase07-gw01.conf`，移除新增 location 块，执行 `nginx -t` 后平滑 reload；验证旧 `/api/mobile/*` 与 `/api/mobile/auth/password` 回到原网关行为。
3. **后端回滚**：本轮后端未改；若后续补齐 KI-01 绑定逻辑，需按该后端变更自身的回滚脚本执行（不属本轮范围）。
4. **数据兼容**：本轮未修改 `public.biz_attachments`/`hazards` 等表结构，也无生产迁移；本地测试库数据不回写生产。若后续执行历史 token 迁移，需独立备份校验与回退方案。
5. **回滚验证门禁**：回滚后必须重新执行 26 页渲染/85 项交互/FIX01/S15/7 页 API/TS 检查并记录结果；禁止以“回滚即安全”跳过验证。

## 4. 禁止事项

- 禁止对 main、PHASE05/06 分支执行 reset/force push；禁止修改 GitHub 远端业务仓库。
- 禁止在未审批情况下清理生产数据库、附件对象或 Nginx 配置。
- 禁止将本地测试用 Mock 存储对象/合成数据当作生产数据迁移。
