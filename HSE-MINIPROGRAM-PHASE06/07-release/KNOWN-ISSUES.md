# KNOWN-ISSUES — HSE-MINIPROGRAM-PHASE06

| 编号 | 级别 | 问题 | 影响 | 当前处理/建议 |
|---|---|---|---|---|
| KI-01 | 契约差异（需判定） | HFM-06：`POST /hazard/submit` 后端返回顶层 `record_id/hazardId` 等字段，前端 `hazard/form.ts:200-203` 仅读取 `resBody.recordIds[0]`，提交后 done 页 id 为空 | 隐患登记完成后跳转 done 页缺少业务 id 回显/后续查看可能受影响 | 未改源码；提交 ChatGPT 判定前端读取兼容还是后端响应统一，并补测 |
| KI-02 | 契约差异（需判定） | UPL-02：前端 `request.ts uploadPhoto` 调 `/api/mobile/upload`，期望 HTTP 200 + 顶层 `file_token`；v1 为 `POST /api/mobile/v1/attachments`，返回 HTTP 201、响应在 `data` 内无顶层 `file_token` | 真实上传到 v1 环境可能解析失败 | 未改源码；需网关映射+响应适配或前后端契约对齐后复测 |
| KI-03 | 外部依赖 | GW-01/UPL-03：前端旧路径 `/api/mobile/*` 在本地 Express 404；本地无 Nginx 重写 | 本地无法以原始路径走通全部前端请求 | 仅在测试脚本内重写验证 v1；真实网关需预发/生产验证（本轮禁触生产） |
| KI-04 | 外部依赖 | HFM-01：本地 `/hazard/ai-fill` 返回 503 `AI_PROVIDER_NOT_CONFIGURED` | AI 自动填单真实链路未验证 | 前端有手动填写降级；需隔离 AI Provider 环境验证 |
| KI-05 | 观察项 | CFM-02：后端接受空 `violation_people`；TIN-03：后端接受缺 `signTokens/sceneTokens` | 前端已有校验，不构成本轮前端阻断；后端校验偏宽 | 建议后续后端加固 |
| KI-06 | 覆盖缺口 | 上传专项：网络中断/恢复、文件过大、非法类型、上传中退出重进未自动化；真实对象存储未验证 | 真实网络/客户端异常行为未知 | 需隔离对象存储与弱网注入环境后补测 |
| KI-07 | 覆盖缺口 | 真机测试未执行（`REAL_DEVICE_TEST=NOT_RUN`） | 真机选图/相机/字体缩放/安全区/真实网络未验证 | 按 `05-device/REAL-DEVICE-TEST-PLAN.md` 条件具备后执行 |
| KI-08 | 文档/注意 | 交互自动化运行时 mock 覆盖 `wx.navigateTo` 等，复用同一模拟器会话跑 FIX01 会造成 C-07 假失败 | 测试环境串扰，不是产品缺陷 | 已通过重启干净模拟器会话复跑 27/27 PASS；后续脚本应恢复原桩或独立会话 |
| KI-09 | 观察项 | HRC-03 返回 409 为已整改状态不可重复整改，不是独立缺照片参数校验 | 缺照片独立校验未被该用例证明 | 已在矩阵/报告保守标注，未冒充缺照片校验通过 |

## 生产前必须关闭

- KI-01、KI-02、KI-03 的责任方判定与修复验证；
- KI-06 中与正式发布相关的真实上传/异常路径验证；
- KI-07 真机验证（至少覆盖核心页面与上传流程）。
