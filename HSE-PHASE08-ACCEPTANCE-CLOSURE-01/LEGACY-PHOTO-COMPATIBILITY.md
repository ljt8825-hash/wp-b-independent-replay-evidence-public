# LEGACY-PHOTO-COMPATIBILITY — HSE-PHASE08-ACCEPTANCE-CLOSURE-01

## 1. 结论

**PASS_WITH_GAPS：合成历史 token 兼容测试 10/10 通过；真实历史生产数据验证 NOT_RUN。**

- 未删除历史照片、未覆盖历史 token、未修改任何生产数据。
- 不通过放宽权限解决历史附件 403/401。

## 2. 历史 token 形态与存储盘点

- 前端历史非数字 `file_token`：以字符串形式存在于历史业务 JSON（如 `photo_tokens`）及旧照片接口 `/api/mobile/photo?ft=<token>`。
- 统一附件表 `public.biz_attachments` 具备历史字段：`legacy_feishu_file_token varchar(64)`、`legacy_source_base`、`migration_batch_id`（`LEG-01` 在隔离库核对）。
- 新版数字附件 ID 为 `^[1-9]\d*$`，绑定流程仅处理数字 ID；历史非数字 token 继续保留 JSON 兼容，不强制进入绑定（`numericAttachmentIds` 跳过非数字）。

## 3. 新旧路径兼容逻辑

- 新前端 `downloadPhoto(token)`：
  - 数字 token：请求 `/api/mobile/v1/attachments/:id/url`（HSE Bearer）→ 校验 https 预签名 URL → 下载不带 HSE Authorization。
  - 历史非数字 token：先带 HSE Bearer 请求 `/api/mobile/v1/attachments/legacy/:token/url`；仅当响应 404 时回退旧同源 `/api/mobile/photo?ft=<encoded>`（维持原 Bearer 认证）；401/403/500、`success:false`、异常 URL 不回退。
  - `0` 视为历史链路。
- 后端 legacy v1 路由对未迁移 token 返回受控 `404 LEGACY_ATTACHMENT_NOT_MIGRATED`；超长/异常 token 返回 400 `INVALID_LEGACY_ATTACHMENT_TOKEN`；已绑定/已迁移 token 按业务权限读取，不绕权。
- 旧 `/api/mobile/photo?ft=` 未挂载在 Express 中，由真实网关/旧 CF Worker 兼容层提供（本地 Express 返回 404 属 `EXTERNAL_DEPENDENCY`）。

## 4. 隔离测试结果

命令：`node <EV>/tools/phase08-legacy-photo.test.cjs`；退出码 0；**10/10 PASS**（`logs/phase08-legacy-photo.log`、`logs/legacy-photo-results.json`）。

- LEG-00：admin / hse_manager / viewer 三角色隔离登录。
- LEG-01：历史字段存储盘点（`legacy_feishu_file_token` varchar(64) 等 3 字段）。
- LEG-02/03：已迁移历史 token 上传者/有权限角色可读 200。
- LEG-04：无权 viewer 读取已迁移历史 token 仍 403。
- LEG-05：匿名请求仍 401。
- LEG-06：未迁移历史 token 返回 404 `LEGACY_ATTACHMENT_NOT_MIGRATED`。
- LEG-07：超长/异常历史 token 受控 400。
- LEG-08：未绑定 staging 历史 token 审核员 403、上传者本人 200（权限未放宽）。
- LEG-09：本地 Express 未挂载旧 `/api/mobile/photo?ft=` 返回 404，确认为外部兼容层依赖。
- 安全测试 `DL-U19..U22`、`DL-U40..U46` 同时覆盖已迁移/未迁移/401/403/500/异常 URL 回退边界。

## 5. 历史数据风险与遗留清单

1. **真实历史 token 数据分布未验证（NOT_RUN）**：未读取生产或真实历史数据，无法确认真实历史 token 数量、长度、字符集与是否全部合规迁移。
2. **旧兼容层依赖（EXTERNAL_DEPENDENCY）**：未迁移历史 token 仍依赖旧 CF Worker/网关旧 `/api/mobile/photo?ft=` 路由；若生产切换网关时直接关闭该路由将导致历史照片不可读。需网关变更评审保留兼容。
3. **历史 token 超 64 字符/异常格式**：`legacy_feishu_file_token` 字段上限 64，但接口对 >200 等异常值已返回 400；真实历史非常规 token 需数据盘点后另立迁移任务，不得覆盖/删除。
4. **对象存储真实字节（NOT_RUN）**：mock 预签名 URL 未真实访问对象存储，真实历史附件迁移后的字节可用性未验证。
5. **迁移方案建议（未执行）**：先只读盘点历史 token/引用位置与合法性，再分批迁移为统一附件记录并保留 legacy 字段映射；迁移脚本必须可回滚、幂等、不删除旧 token；生产执行需单独审批，本轮未改数据。
