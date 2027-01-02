# PHASE06-BLOCKERS — HSE-MINIPROGRAM-PHASE06

## 1. 外部依赖型阻断（BLOCKED_EXTERNAL_DEPENDENCY）

| 编号 | 事项 | 影响 | 所需外部条件 |
|---|---|---|---|
| BLK-01 | 前端旧路径 `/api/mobile/*` 在本地 Express 返回 404 | 无法在本机通过前端原始路径验证网关转发；测试脚本已用本地重写验证 v1 真实接口 | 需正式/预发 Nginx 或网关按既有规则将 `/api/mobile/<rest>` 精确转发到 `/api/mobile/v1/<rest>`，并单独核验不误伤 `/api/mobile/auth` |
| BLK-02 | 上传接口契约差异（UPL-02 / UPL-03） | 前端 `request.ts uploadPhoto` 调 `/api/mobile/upload` 并期望 HTTP 200 + 顶层 `file_token`；本地 v1 附件上传为 `POST /api/mobile/v1/attachments`，返回 HTTP 201 且响应在 `data` 内，无顶层 `file_token` | 需 ChatGPT/后端确认由网关映射+响应适配，或后续前后端契约对齐；本轮禁止修改接口 |
| BLK-03 | `hazard/submit` 响应契约差异（HFM-06） | 后端返回顶层 `record_id/hazardId` 等，前端 `hazard/form.ts:200-203` 仅读取 `recordIds[0]`，导致 done 页 id 为空 | 需 ChatGPT 判定前端或后端责任方并安排后续修复；非本轮 UI 范围，未修改源码 |
| BLK-04 | `hazard/ai-fill` 返回 503 `AI_PROVIDER_NOT_CONFIGURED` | 本地无法验证 AI 自动填单真实链路；前端存在手动填写降级分支 | 需本地 AI Provider 配置或专门 mock/沙箱（不得调用生产 AI 服务） |
| BLK-05 | 真实对象存储上传未验证 | WP04 真实图片上传只能标记 `LOCAL_API_TESTED`（v1 + mock 存储）或 `NOT_RUN`（真实 COS/对象存储） | 需隔离的对象存储桶与凭据（非生产） |
| BLK-06 | 真机测试条件缺失 | 无可用测试微信账号/真机/权限数据 | 需 Android/iOS 真机、微信版本、测试账号、组织数据权限；当前 `REAL_DEVICE_TEST=NOT_RUN` |

## 2. 非阻断观察项（OBSERVATION）

| 编号 | 事项 | 说明 |
|---|---|---|
| OBS-01 | `confirm` 后端接受空 `violation_people` | 前端 `confirm.ts onShow` 已强制要求 `draft.person`，不构成本轮前端阻断；建议后端校验加固 |
| OBS-02 | `training/submit` 后端接受缺少 `signTokens/sceneTokens` 的提交 | 前端 `inspect.ts submitAll:160-170` 已强制照片校验，不构成本轮前端阻断；建议后端校验加固 |
| OBS-03 | `HRC-03` 的 409 为状态机拒绝 | `hazard/rectify` 在 HRC-02 已整改后再次调用返回 409 `INVALID_STATE`，证明不可重复整改；它不是独立的“缺少整改照片”参数校验用例，缺少照片的独立校验未作为单独通过项夸大 |

## 3. 本轮不存在或未使用的依赖

- 无 HSE 测试服务器；腾讯云服务器为生产服务器，本轮完全未接触。
- 本地 Express 借用既有只读后端代码与本地迁移工具；未修改后端、数据库 Schema、接口路径和业务字段。
- 本地附件驱动为 `mock`，不产生真实 COS 对象。
