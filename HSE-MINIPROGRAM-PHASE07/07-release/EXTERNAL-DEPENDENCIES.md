# EXTERNAL-DEPENDENCIES — HSE-MINIPROGRAM-PHASE07

本清单只列本轮无法在本机隔离环境关闭、需要外部资源/审批/后端改动的事项；不将外部依赖伪装为通过。

| 编号 | 依赖/资源 | 为什么需要 | 当前状态 | 需要谁提供/做什么 | 影响的上线门禁 |
|---|---|---|---|---|---|
| EXT-01 | 隔离对象存储测试桶 + 测试凭据（AK/SK/ bucket/endpoint，仅测试） | 真实对象上传、预签名下载/过期、删除、大文件/并发、CORS/域名白名单验证 | **BLOCKED_EXTERNAL_DEPENDENCY**；当前 mock 驱动 | 云/运维提供独立测试桶与受限凭据；禁止生产桶；配置测试环境 `ATTACHMENT_STORAGE_DRIVER` 后重跑 | 发布审批前需关闭或明确以 Mock 边界审批 |
| EXT-02 | Android 真机 ≥1、iPhone 真机 ≥1、测试微信账号（管理员/乡镇经理/员工多角色） | 真机布局/安全区/字体/相册权限/弱网/真实登录与权限范围 | **NOT_RUN**；无 adb/设备 | 项目所有者提供设备、微信测试账号、隔离测试入口；执行 `05-device/REAL-DEVICE-REPORT.md` 清单 | 真机门禁未完成，需审批方接受或补测 |
| EXT-03 | 非生产环境真实 Nginx（或权威运维评审） | 验证 GW-01 配置 `nginx -t`、location 优先级、旧路径映射、TLS/域名不改动 | **NOT_RUN（真实 Nginx）**；仅 Node 等效代理 12/12 | 运维在非生产评审/预发环境验证 `04-gateway/nginx-phase07-gw01.conf`；生产配置变更必须另行审批，本轮禁改 | 发布前网关配置审批 |
| EXT-04 | 后端 legacy 业务端点附件绑定逻辑（KI-01） | 让巡查/隐患/培训等 legacy 提交把附件从 `staging` 绑定为 `bound`，跨角色详情/审核可读取 | **OPEN — 需后端代码改动/审批**；本轮后端只读 | 后端负责人在 legacy 提交事务中调用 `bindAttachments` 或在审批中明确 staging 权限策略；提供专项测试/迁移说明 | 影响附件审核展示闭环 |
| EXT-05 | 历史 `file_token` 照片服务/迁移方案（KI-02/03） | 旧 `/api/mobile/photo?ft=` 在当前后端无路由；历史记录照片可能不可读 | **OPEN — EXTERNAL_DEPENDENCY** | 运维确认生产旧照片服务是否存在；若存在提供内网兼容地址；若不存在制定历史 token→biz_attachments 迁移计划 | 历史数据兼容门禁 |
| EXT-06 | AI Provider 配置（可选） | HFM-01 隐患 AI 识图在本地返回 503 `AI_PROVIDER_NOT_CONFIGURED`；前端已有手动填写降级 | BLOCKED_EXTERNAL_DEPENDENCY（不影响手动流程） | 如需线上 AI 识图，由后端配置隔离测试 AI 凭据后再测；本轮未调用生产 AI | 非阻塞（有降级） |
| EXT-07 | 正式发布审批与上线授权 | 生产部署、体验版/正式版上传、main 合并、业务代码推送均需审批 | 未申请、未执行 | ChatGPT 独立验收 → 项目所有者/发布审批人授权；本轮按停止条件不合并 main/不推送/不发布 | 最终 Go/No-Go |

## 本轮已具备、无需外部的验证条件

- 本地隔离 PostgreSQL 17.10（55439）+ 独立测试库 `test_hse_phase07_mp_20270102` + 合成夹具
- 本地隔离 Express（5667，已停止） + Node 等效 GW 代理（5668 临时）
- 微信开发者工具模拟器（9422）+ 现有 26 页自动化脚本
- 固定基线 worktree（PHASE05/06 只读）+ PHASE07 独立 worktree/分支
- 公开证据仓库 `ljt8825-hash/wp-b-independent-replay-evidence-public` 上传能力（`gh` 已登录）
