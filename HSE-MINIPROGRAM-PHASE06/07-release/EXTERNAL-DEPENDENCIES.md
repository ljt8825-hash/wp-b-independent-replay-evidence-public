# EXTERNAL-DEPENDENCIES — HSE-MINIPROGRAM-PHASE06

| 编号 | 外部依赖 | 具体缺少项 | 当前可做/已完成 | 需要提供的资源/决策 | 当前状态 |
|---|---|---|---|---|---|
| EXT-01 | 隔离或预发网关/Nginx | 旧路径 `/api/mobile/*` 精确重写至 `/api/mobile/v1/*`，且不误伤 `/api/mobile/auth` | 本地脚本重写验证 v1 真实接口；未重写路径标记 404 | 预发 Nginx 路由配置与验证窗口；禁止直接改生产 | BLOCKED_EXTERNAL_DEPENDENCY |
| EXT-02 | 上传接口契约决策 | `/api/mobile/upload` 到 v1 `/attachments` 的 URL 映射、HTTP 状态码与 `file_token` 顶层字段对齐 | 本地 v1 multipart 上传成功（mock 存储）；差异已记录 | ChatGPT/后端/前端负责人判定修复归属并实施后复测 | CONTRACT_MISMATCH |
| EXT-03 | 隐患提交响应契约决策 | HFM-06 前端读取 `recordIds[0]` vs 后端 `record_id/hazardId` | 本地真实调用已复现并记录 | ChatGPT 判定修复责任方并安排后续修复 | CONTRACT_MISMATCH |
| EXT-04 | 隔离对象存储 | 非生产 COS/对象存储桶、访问凭据、回调配置 | 本地仅 `ATTACHMENT_STORAGE_DRIVER=mock`；UPL-01 仅证明路由/multipart | 隔离桶与凭据（禁止使用生产桶/生产数据） | NOT_RUN |
| EXT-05 | 隔离 AI Provider | `/hazard/ai-fill` 可用的测试 AI 配置 | 验证到受控 503 且前端有手动降级分支 | 隔离 AI Provider 或沙箱 mock | BLOCKED_EXTERNAL_DEPENDENCY |
| EXT-06 | 真机与测试账号 | Android/iOS 真机、微信版本、具备移动端权限的测试账号/组织数据 | 模拟器 26/26 渲染与 85/85 交互 checks、FIX01 27/27 | 设备、测试账号与隔离后端；按真机计划执行 | REAL_DEVICE_TEST=NOT_RUN |
| EXT-07 | 预发/生产验证环境 | 无 HSE 测试服务器；腾讯云服务器为生产服务器 | 所有验证限于本地隔离 Express/PG 与模拟器 | 正式上线前按审批流程另行安排，不在本轮自行操作 | 禁止接触 |

## 边界声明

本轮严格遵守：未连接生产 PostgreSQL、未使用生产账号/Token/真实业务数据、未访问生产域名、未修改生产服务器/Nginx/TLS/进程、未发布体验版/正式版、未合并 main、未推送业务代码远端。
