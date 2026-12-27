# 02｜A 线：小程序统一 Express 入口迁移盘点

## 一、结论

**A 线未完成，仍为 P0 阻断。** 本轮没有简单替换 URL、没有删除页面或隐藏功能、没有修改 D 盘原始小程序目录，仅新增只读审计脚本与逐行证据。

## 二、盘点口径

- 脚本：`server/scripts/audit-miniprogram-mobile-calls.cjs`
- 证据：`evidence/mobile-call-inventory.json`
- 严格有效调用口径：排除注释、文档字符串及 `api/client.ts` 的路径守卫常量后，**55 行有效非 v1 `/api/mobile/*` 调用，覆盖 33 个不同路径**。
- 此前宽松正则口径约 58 行（含注释、守卫常量与多行拼接），因此与历史“58 行”存在口径差异；本轮已把每一行有效调用固化到 JSON，避免继续依赖模糊计数。

## 三、现有 Express v1 路由（5 个）

| 路由 | 说明 |
| --- | --- |
| `GET /api/mobile/v1/me` | 资料、员工绑定、能力菜单（统一 `{code:0,data:...}` 响应） |
| `GET /api/mobile/v1/menus` | 角色菜单与权限 |
| `POST /api/mobile/v1/attachments` | 附件上传 |
| `GET /api/mobile/v1/attachments/:id/url` | 授权访问 URL |
| `POST /api/mobile/v1/activities` | 培训/安全活动提交 |

## 四、未迁移路径分布（全部 blocked）

按调用行数排序，33 个路径全部标记 `blocked_missing_v1_route`：

- 4 行：`/api/mobile/inbox`、`/api/mobile/org/subordinates`
- 3 行：`/api/mobile/hazard/detail`、`/api/mobile/patrol/records`、`/api/mobile/training/detail`
- 2 行：`/api/mobile/dispatched`、`/api/mobile/hazard/list`、`/api/mobile/patrol/attach`、`/api/mobile/patrol/meta`、`/api/mobile/patrol/submit`、`/api/mobile/summary`、`/api/mobile/training/list`、`/api/mobile/training/submit`、`/api/mobile/training/summary`、`/api/mobile/training/todos`
- 1 行：`/api/mobile/assign`、`/api/mobile/assign/complete`、`/api/mobile/auth/password`、`/api/mobile/hazard/ai-fill`、`/api/mobile/hazard/assign`、`/api/mobile/hazard/assignable`、`/api/mobile/hazard/rectify`、`/api/mobile/hazard/review`、`/api/mobile/hazard/submit`、`/api/mobile/hazard/todos`、`/api/mobile/me`、`/api/mobile/photo`、`/api/mobile/roster`、`/api/mobile/training/inspect/candidates`、`/api/mobile/training/onboard/candidates`、`/api/mobile/training/onboard/submit`、`/api/mobile/training/review`、`/api/mobile/upload`

## 五、未直接替换的原因

1. `/api/mobile/v1/me` 响应为 `{code:0,data:{employee:{...}}}`，旧页面读取 `{success:true, employee:{employee_code,...}}`，结构不兼容。
2. 旧 Worker 接口覆盖巡查、隐患、培训、组织、附件、密码等完整业务语义，Express 目前无等价 Service 与 PG 正式表实现。
3. 旧 `/api/mobile/upload`、`/api/mobile/photo` 仍是飞书 `file_token` 契约，直接换成 v1 附件接口会破坏现有页面。
4. 必须先补齐 Express v1 的参数/响应/身份与乡镇数据范围权限，再逐页切换与真机回归；否则会造成功能回归或越权。

## 六、解除阻断所需工作

- 逐项实现 33 个路径对应 Express v1 路由与 Service、PG 查询/写入、权限过滤。
- 为每个页面建立契约测试（参数、响应结构、状态流转、越权 403）。
- 确认 55 行全部切换后，再清理旧路径引用；旧服务端文件暂不删除。
- 在微信开发者工具/真机完成登录绑定、资料、隐患、三违、培训、检查、事故、附件回归。