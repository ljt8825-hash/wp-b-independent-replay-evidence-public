# A 线：小程序统一 Express v1 入口迁移盘点

## 结论

**BLOCKED_P0_NOT_MIGRATED**。本轮未完成 55 行/33 个旧接口路径的 Express v1 路由、Service、权限与页面切换；未做简单 URL 批量替换，未删除旧服务端文件，未删除或隐藏任何页面功能。

## 本轮复核命令与结果

- 命令：`node server/scripts/audit-miniprogram-mobile-calls.cjs --root <wt> --out evidence/mobile-call-inventory.json`
- 退出码：1（因 cutover 未完成）
- 结果：`non_v1_call_lines=55`、`distinct_non_v1_paths=33`、`migrated_lines=0`、`blocked_lines=55`、`cutover_ready=false`
- 证据：`evidence/mobile-call-inventory.json`

## 33 个旧路径（全部 disposition=blocked_missing_v1_route）

| 调用行数 | 旧路径 |
| --- | --- |
| 4 | `/api/mobile/inbox` |
| 4 | `/api/mobile/org/subordinates` |
| 3 | `/api/mobile/hazard/detail` |
| 3 | `/api/mobile/patrol/records` |
| 3 | `/api/mobile/training/detail` |
| 2 | `/api/mobile/dispatched` |
| 2 | `/api/mobile/hazard/list` |
| 2 | `/api/mobile/patrol/attach` |
| 2 | `/api/mobile/patrol/meta` |
| 2 | `/api/mobile/patrol/submit` |
| 2 | `/api/mobile/summary` |
| 2 | `/api/mobile/training/list` |
| 2 | `/api/mobile/training/submit` |
| 2 | `/api/mobile/training/summary` |
| 2 | `/api/mobile/training/todos` |
| 1 | `/api/mobile/assign` |
| 1 | `/api/mobile/assign/complete` |
| 1 | `/api/mobile/auth/password` |
| 1 | `/api/mobile/hazard/ai-fill` |
| 1 | `/api/mobile/hazard/assign` |
| 1 | `/api/mobile/hazard/assignable` |
| 1 | `/api/mobile/hazard/rectify` |
| 1 | `/api/mobile/hazard/review` |
| 1 | `/api/mobile/hazard/submit` |
| 1 | `/api/mobile/hazard/todos` |
| 1 | `/api/mobile/me` |
| 1 | `/api/mobile/photo` |
| 1 | `/api/mobile/roster` |
| 1 | `/api/mobile/training/inspect/candidates` |
| 1 | `/api/mobile/training/onboard/candidates` |
| 1 | `/api/mobile/training/onboard/submit` |
| 1 | `/api/mobile/training/review` |
| 1 | `/api/mobile/upload` |

合计 33 路径 / 55 行，与 Sprint-02 严格有效口径一致（Sprint-02 的 55 行不含注释、守卫常量、多行误报）。

## 现有 Express v1 路由（仍仅 5 个）

- `GET /api/mobile/v1/me`
- `GET /api/mobile/v1/menus`
- `POST /api/mobile/v1/attachments`
- `GET /api/mobile/v1/attachments/:id/url`
- `POST /api/mobile/v1/activities`

## 本轮缺口与下一步

1. 尚未补齐上述 33 个路径的 Express v1 路由、Service、参数校验、错误处理、当前登录用户校验与项目/乡镇/部门数据范围过滤。
2. 现有 `/api/mobile/v1/me` 返回 `{code:0,data:{employee}}` 与旧页面契约 `{success:true,employee}` 不兼容，尚未建立页面契约适配和测试。
3. 旧上传/照片仍使用飞书 `file_token` 契约，尚未切换到 PG 附件表与 COS 授权访问链路。
4. 登录、员工身份绑定（微信 OpenID 不直接等同 HSE 业务身份）、隐患上报/复核、三违及考核、培训、检查记录、事故、附件访问均未完成真实 v1 测试。
5. 不满足“全部实际可达业务调用均有真实 v1 实现和权限验证”的完成标准。