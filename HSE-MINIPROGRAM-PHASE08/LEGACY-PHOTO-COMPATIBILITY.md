# LEGACY-PHOTO-COMPATIBILITY — PHASE08 WP03（KI-02 / KI-03）

## 1. 盘点结论

| 项目 | 实际情况 |
|---|---|
| 旧照片接口 | `/api/mobile/photo?ft=<token>` 仅存在于旧 Cloudflare Worker（`config/legacyToV1MigrationMatrix.json` 引用 `grid-mobile-cloudflare/worker/index.js`）；当前 Express 未挂载该路由，直连 404 |
| 历史 token 存储 | `public.biz_attachments.legacy_feishu_file_token varchar(64)`、`legacy_source_base varchar(32)`、`migration_batch_id varchar(40)` |
| 新版统一入口 | `GET /api/mobile/v1/attachments/legacy/:token/url`（鉴权后返回预签名 URL） |
| 已迁移 token | 后端通过统一鉴权查询返回预签名 URL；审核员/上传者按权限可读，无权 viewer 403，匿名 401 |
| 未迁移 token | v1 legacy 返回 404 `LEGACY_ATTACHMENT_NOT_MIGRATED` |
| 超长/异常 token | >200 字符返回受控 400 `INVALID_LEGACY_ATTACHMENT_TOKEN` |

## 2. 前端兼容策略（`miniprogram/utils/request.ts`）

`downloadPhoto` 对附件 token 分流：

1. **数字 attachmentId（`[1-9]\d*`）**：走 v1 `/attachments/:id/url`（WP01），预签名直链无认证下载。
2. **非数字 token（含 `0`）**：
   - 空 token：直接 reject；
   - 先带 HSE Bearer 请求 `GET /api/mobile/v1/attachments/legacy/:token/url`（统一鉴权）；
   - 成功且 URL 通过 `normalizePresignedDownloadUrl` → 不带 Authorization 下载预签名直链；
   - **仅 HTTP 404** → 回退旧 `API_BASE + /api/mobile/photo?ft=<encoded token>`，保持原同源 Bearer 行为；
   - 401：清会话并 reLaunch，不下载、不回退；
   - 403 / 500 / `success=false` / 异常 URL（http、javascript: 等）：拒绝且不回退，避免权限绕过或降级到不安全地址。

该策略不删除历史照片、不覆盖历史 token、不修改数据库结构或生产数据。

## 3. 验证结果

脚本：`tools/phase08-legacy-photo.test.cjs`（隔离 Express 5670 + 隔离库，**仅合成历史 token**）

**10/10 PASS**（`logs/legacy-photo.log`、`logs/legacy-photo-results.json`）：

- LEG-00：三角色登录与隔离库确认
- LEG-01：历史字段盘点
- LEG-02..05：已迁移 token 审核员 200、上传者 200、无权 viewer 403、匿名 401
- LEG-06：未迁移 token 404 `LEGACY_ATTACHMENT_NOT_MIGRATED`
- LEG-07：超长 token 400
- LEG-08：历史 token 仍处于 staging 时审核员 403、上传者 200（未放宽权限）
- LEG-09：Express 旧 `/api/mobile/photo?ft=` 未挂载 → 404

前端安全专项同时覆盖：已迁移/未迁移 404 回退、特殊字符编码、无 session 不伪造 Authorization、401/403/500/`success=false`/异常 URL 不回退（DL-U19..22、DL-U40..46），总计 46/46 PASS。

## 4. NOT_RUN 与遗留风险

| 项目 | 状态 | 说明 |
|---|---|---|
| 真实生产历史照片数据验证 | **NOT_RUN** | 无真实历史数据脱敏样本；禁止访问生产库/生产数据。仅使用隔离库合成 token |
| 旧 `/api/mobile/photo?ft=` 可达性 | **EXTERNAL_DEPENDENCY** | 依赖旧 CF Worker/生产网关保留兼容路由；当前 Express 无此路由 |
| 未迁移历史 token 读取 | **BLOCKED_EXTERNAL_DEPENDENCY** | v1 返回 404；需外部旧服务兼容或历史 token 迁移，本轮不改生产数据 |
| 历史 token 格式多样性 | 未穷尽 | 仅覆盖合成非数字、特殊字符、超长、迁移/未迁移路径；真实历史格式需脱敏样本复核 |

## 5. 建议

- 运维确认生产是否仍保留旧照片兼容服务；若保留，GW-01 R5 评审稿明确旧 `/api/mobile/photo` 直连返回 404、由前端先走 v1 legacy 再回退，避免误转发。
- 若旧服务不存在：另行立项迁移历史 token 至统一附件存储，属数据迁移任务，不在本轮授权范围。
