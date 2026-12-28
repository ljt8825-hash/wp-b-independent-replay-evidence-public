# WP-D COS 真实联调材料与阻断清单（FIX05）

> 状态：`EXTERNAL_BLOCKED`（无真实测试 bucket 与凭据；未以 Mock 冒充真实联调）。

## 所需最小测试条件
- 腾讯云 COS 独立**私有**测试桶（例如 `hse-fix05-test-<env>-125xxxxxxx`，与生产桶隔离，建议独立 CAM 子账号）。
- CAM 子账号最小权限：仅测试桶 `PutObject/GetObject/HeadObject/DeleteObject/GetBucketLocation`（按实际 SDK 动作名审核），禁止生产桶权限；凭据通过受控环境变量/密钥管理注入，不写仓库、不进日志。
- 配置注入：`COS_SECRET_ID`、`COS_SECRET_KEY`、`COS_BUCKET`、`COS_REGION`、`COS_PREFIX=hse-fix05-test/`（或仓库实际环境变量名；执行前按 `server/services/attachmentStorage.js` 核对）。设置 `ATTACHMENT_STORAGE_DRIVER=cos`（以实际实现为准，禁止默认 mock）。
- 测试租户/测试库：隔离 PG + 测试 Express 实例（或 Docker 测试编排），使用测试员工与被测业务记录。
- 小程序/客户端或 curl 测试脚本凭证：测试账号 JWT（不得使用生产账号）。

## 测试矩阵（全部在隔离测试桶执行）
| # | 场景 | 操作步骤 | 期望结果 | 证据 |
| --- | --- | --- | --- | --- |
| 1 | 私有桶上传 | 通过 `/api/mobile/v1/attachments` 上传真实小图片（multipart `file` + `slot`） | 201，返回附件 ID/元数据；对象在测试桶 `COS_PREFIX` 下，bucket 保持私有 | 接口响应、HeadObject、桶 ACL/Policy 只读输出 |
| 2 | 鉴权下载/短时 URL | 调 `GET /api/mobile/v1/attachments/:id/url`，校验收到的短时签名 URL 可直接下载，过期后拒绝 | 仅业务有权用户可获取；URL 短时有效；过期后 403 | 接口响应、签名 URL 过期验证、匿名访问原对象被拒 |
| 3 | 权限隔离 | 用无权员工/不同部门账号访问同一附件 ID | 404/403，不泄露对象存在性或签名 URL | 多账号响应日志 |
| 4 | 元数据关联 | 上传后创建/关联业务记录（隐患/巡查/整改），查询详情附件字段 | PG 元数据与 COS 对象键一致，详情可读取附件 | PG 查询、接口详情、对象 key 对照 |
| 5 | 删除与引用 | 删除/解绑业务附件（按现有接口/服务路径），再请求下载 | 按业务规则处理；不可越权删除他人/已引用附件 | 接口响应、PG 记录、对象 HeadObject |
| 6 | GC | 触发/执行附件 GC 脚本（按仓库实际脚本名），包含孤儿对象、过期未绑定上传、已删除记录对象 | 只清理测试前缀内无引用对象；不删活跃引用；可审计、可重试、幂等 | GC 日志/JSON、清理前后对象清单 |
| 7 | 失败补偿 | 模拟 COS 超时/5xx/权限拒绝（测试桶临时策略或 mock 故障注入仅限隔离测试） | 上传失败返回错误且不写半条元数据；补偿/重试有记录；不泄漏密钥 | 故障日志、PG 无残留、重试结果 |
| 8 | 凭据日志脱敏 | 扫描测试日志/错误响应 | 不含 `COS_SECRET_KEY`/签名 URL 长期值/敏感原图 base64 | `grep` 扫描结果（0 命中） |

## 执行后记录
- 保存原始命令、原始日志、接口响应 JSON、对象清单（key/size/ETag/LastModified）、桶策略只读快照、PG 元数据快照、SHA256 与执行时间。
- 失败项保留首次失败记录后修复重试，不能只交成功汇总。
- 未提供测试桶/凭据前：状态保持 `EXTERNAL_BLOCKED`，不得生成“PASS”结论。
