# RELEASE-GATE-MATRIX — HSE-MINIPROGRAM-PHASE06

| 门禁项 | 状态 | 证据等级 | 说明 |
|---|---|---|---|
| 固定基线未改写 | PASS | 实测 | PHASE05 候选 @ `93c17cf...` 保留只读；PHASE06 worktree HEAD/tree/parent 一致 |
| 26 页编译/渲染 | PASS | 模拟器 | 微信开发者工具逐页渲染 26/26，missing=0 |
| 26 页交互自动化 | PASS（模拟器 mock） | MOCK_TESTED | 26/26 页、85/85 checks；不代表真机/真实 API |
| 7 页本地真实 API 联调 | PASS_WITH_GAPS | LOCAL_API_TESTED | 38 例；31 PASS；3 BLOCKED；2 OBSERVATION；2 CONTRACT_MISMATCH |
| 生产/预发真实 API | NOT_RUN | 禁止接触生产 | 无 HSE 测试服务器；未访问生产域名 |
| 网关旧路径映射 | BLOCKED_EXTERNAL_DEPENDENCY | 本地探测 404 | `/api/mobile/*` 需 Nginx 精确转发到 `/api/mobile/v1/*` |
| 上传接口契约 | BLOCKED_EXTERNAL_DEPENDENCY / CONTRACT_MISMATCH | LOCAL_API_TESTED | UPL-02/UPL-03 需责任方确认与适配 |
| 真实对象存储上传 | NOT_RUN | — | 本地仅 mock 驱动，无隔离对象存储凭据 |
| 弱网/断网/恢复 | NOT_RUN | — | 未注入真实网络故障 |
| 大文件/非法类型 | NOT_RUN | — | 未执行真实文件测试 |
| photo-grid S15 | PASS | 单元测试 | 15/15（S15 24 checks） |
| FIX01 模拟器回归 | PASS | 模拟器 | 27/27 通过（干净会话） |
| 49 项不变量回归 | PASS | 脚本静态回归 | 实际枚举 127 checks，PASS 127 / FAIL 0 |
| TypeScript `--skipLibCheck` | PASS | 本地工具链 | 退出码 0 |
| TypeScript 全量基线差异 | PASS（仅既有错误） | 本地工具链 | 1 条现有 `lib.wx.app.d.ts` TS2344，与基线一致 |
| 原始项目 157 文件保护 | PASS | SHA256 前后比较 | diff_lines=0，IDENTICAL |
| 真机测试 | NOT_RUN | — | `REAL_DEVICE_TEST=NOT_RUN`，无设备/账号/隔离后端 |
| 生产安全边界 | PASS | 操作记录 | 未连接生产 PG/未改生产服务/未发布/未合并 main/未推送业务仓库 |
| 公开证据仓库上传与回读 | 待验收（见 REMOTE_VERIFY.json） | 远端回读 | 以最终 `REMOTE_VERIFY.json` 为准确认文件数与 SHA256 |

## 发布判定建议

- 进入正式发布审批前，需先关闭：网关路径映射、HFM-06、UPL-02/UPL-03、真实对象存储与真机验证。
- 当前只可作为待 ChatGPT 独立验收的验证候选，不得自行宣布生产 READY。
