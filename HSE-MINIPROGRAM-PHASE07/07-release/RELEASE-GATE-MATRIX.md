# RELEASE-GATE-MATRIX — HSE-MINIPROGRAM-PHASE07

> 技术候选完成 ≠ 生产上线。以下门禁用于 ChatGPT 独立验收与正式发布审批决策；未通过/未验证项不得由本轮自行判定生产 READY。

| 门禁 ID | 门禁条件 | 当前结果 | 状态 | 证据 | 责任/下一步 |
|---|---|---|---|---|---|
| G-01 | 基线未被覆盖：从 PHASE06 `93c17cf3...` 新建独立分支/worktree；PHASE05/06 只读 | HEAD 父=`93c17cf3...`；PHASE05/06 干净未变 | **PASS** | `static-audit.json` ST-01..05 | 已完成 |
| G-02 | 修改范围受控：只改必要文件，无 UI/认证/AppID/依赖/后端污染 | 3 文件 +116/-13；AppID、app.json、认证文件、package deps、后端 clean | **PASS** | ST-06..15 | 已完成 |
| G-03 | HFM-06 修复：响应字段归一化、空响应不跳转、幂等/重试/详情 | 单测 33/33 含 HFM；本地 API HFM-07..13 全 PASS | **PASS** | `API-CONTRACT-MATRIX.md` | 已完成 |
| G-04 | UPL-02/UPL-03 修复：v1 上传、200/201、attachmentId、错误受控、下载兼容 | 单测 UPL、本地 API UPL-01..12 全 PASS；FIX01 27/27 | **PASS** | `UPLOAD-FLOW-REPORT.md` | 已完成 |
| G-05 | 附件绑定/详情读取闭环 | `/api/mobile/v1/activities` 绑定→bound→URL 200→重复绑定拒绝 PASS；隐患详情读到 photo_tokens | **PASS_WITH_GAP**：legacy 业务端点不置 bound（KI-01） | BIND-01..04、HFM-09；`KNOWN-ISSUES.md` KI-01 | 后端补齐 legacy 绑定或审批接受 |
| G-06 | 上传异常/可靠性专项 | S15 15/15、FIX01 27/27、单测 33/33、本地 API 32/32；退出重进/真实弱网未自动化 | **PASS_WITH_GAPS**（NOT_RUN 项见报告） | `03-upload/UPLOAD-FLOW-REPORT.md` | 真机阶段人工补测 |
| G-07 | 真实对象存储 | 无隔离桶/凭据；仅 mock-cos.local | **BLOCKED_EXTERNAL_DEPENDENCY / NOT_RUN** | `EXTERNAL-DEPENDENCIES.md` EXT-01 | 提供测试桶后重跑 |
| G-08 | GW-01 旧路径映射 | 34 条旧路径映射表 + Nginx 建议稿 + Node 等效代理 12/12 PASS；真实 Nginx 未验证；旧 photo 后端缺失 | **PASS_WITH_GAPS / 真实 Nginx NOT_RUN** | `04-gateway/GW-01-MAPPING.md` | 运维非生产环境验证；确认旧照片服务 |
| G-09 | 26 页渲染/85 项交互回归 | 26/26、85/85 PASS（模拟器 mock） | **PASS（MOCK_TESTED）** | `06-regression/INTERACTION-COVERAGE-MATRIX.md` | 真机视觉/交互补测 |
| G-10 | 7 个重点页面 API 回归 | 本地真实 API PHASE07 32/32 PASS；旧 38 例回归 31 PASS + 外部/旧断言/OBS | **PASS_WITH_GAPS**（2 后端 OBSERVATION、AI/旧网关外部依赖） | `API-CONTRACT-MATRIX.md` | 后端可选加固/审批确认 |
| G-11 | 127 项既有不变量 | 126 PASS / 5 expected FAIL（新增 contracts.ts + request 契约变更） | **PASS_WITH_EXPECTED_DELTAS** | `06-regression/invariants-127-raw.md` | 验收方确认 5 项批准变更 |
| G-12 | TypeScript | skipLibCheck exit 0；full exit 2 仅既有 wx 库 1 条错误（与基线一致） | **PASS（无新增错误）** | `tsc-skipLibCheck.log`、`tsc-full.log` | 无需阻断；库 typings 后续升级 |
| G-13 | 原始 D 盘目录保护 | 157/157 文件前后 SHA256 逐项一致 | **PASS** | `ORIGINAL-SHA256-BEFORE/AFTER.txt` | 已完成 |
| G-14 | 生产环境零接触 | 无生产 PG/域名/腾讯云/Nginx/TLS/凭据操作；无生产测试/迁移/上传 | **PASS（合规声明+操作边界）** | 全证据日志仅本地 127.0.0.1 | 已完成 |
| G-15 | 真机 Android/iOS | 无设备/账号/测试入口 | **NOT_RUN** | `05-device/REAL-DEVICE-REPORT.md` | 提供设备/账号后补测或审批豁免 |
| G-16 | 独立验收与发布审批 | 本轮停止，等待 ChatGPT 独立验收；不自行宣布上线 | **WAITING** | 本证据包 | ChatGPT 审查 → 项目所有者 Go/No-Go |

## 发布审批状态判定建议

- **TECHNICAL_STATUS：PASS_WITH_GAPS**（代码修复与本地隔离验证通过；外部资源/legacy 绑定/真机等 gap 明确）
- **RELEASE_STATUS：RELEASE_CANDIDATE_READY**（可作为正式发布审批候选提交；**不是生产 READY，不是发布批准**）
- **REAL_DEVICE_TEST：NOT_RUN**
- **REAL_OBJECT_STORAGE_TEST：NOT_RUN（BLOCKED_EXTERNAL_DEPENDENCY）**
- **当前是否具备进入正式发布审批条件**：**是（仅进入审批材料审查）**；正式上线前需对 G-05/G-07/G-08/G-15 逐项给出关闭证据或明确审批豁免。
