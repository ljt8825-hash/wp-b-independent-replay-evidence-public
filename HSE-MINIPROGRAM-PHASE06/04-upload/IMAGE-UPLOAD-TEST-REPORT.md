# IMAGE-UPLOAD-TEST-REPORT — HSE-MINIPROGRAM-PHASE06（WP04）

## 1. 测试范围与证据等级划分

本轮上传专项覆盖三层：
1. **组件单元测试**（`photo-grid.test.cjs`，15 项，含 S15 24 checks）：验证 photo-grid 稳定 ID、并发删除保护、上传中禁用删除、失败重试与删除、change 契约。
2. **模拟器集成测试**（FIX01 回归，27/27 PASS + 页面交互自动化）：运行时 mock 上传接口，验证真实页面/组件事件与状态（`MOCK_TESTED`）。
3. **本地真实 API 测试**（本地隔离 Express + 独立 PG，附件 `mock` 存储）：`POST /api/mobile/v1/attachments` 验证 multipart 上传；旧 `/api/mobile/upload` 契约差异另记（`LOCAL_API_TESTED` / `BLOCKED_EXTERNAL_DEPENDENCY` / `CONTRACT_MISMATCH`）。

真实对象存储（COS）上传、真实弱网/断网、真机相册/相机选图：**NOT_RUN**。

## 2. 场景矩阵

| 场景 | 覆盖方式 | 证据 | 结果/状态 |
|---|---|---|---|
| 正常选择图片 | 模拟器 mock 选择 3 张 | FIX01 D-03/D-13；photo-grid 单测 | MOCK_TESTED PASS |
| 多图选择（首批 3 张部分失败） | 模拟器 mock 3 张，1 失败 | FIX01 D-03/D-04；photo-grid 单测 | MOCK_TESTED PASS |
| 上传成功 | 模拟器 mock 成功，父页面收到照片 | FIX01 D-04/D-11（{path,token} 结构不变） | MOCK_TESTED PASS |
| 上传失败 | 模拟器 mock 失败，生成 failed 项 | FIX01 D-03/D-05/D-09；photo-grid 单测 | MOCK_TESTED PASS |
| 失败重试 | 点击失败遮罩重试成功 | FIX01 D-09~D-12 | MOCK_TESTED PASS |
| 删除待上传失败项 | 点击 `.pg-del-pending` 删除 | FIX01 D-05~D-08；photo-grid 单测 | MOCK_TESTED PASS |
| 上传中禁止删除 | 组件单测 S15：旧失败项在新批次上传期间禁止删除；上传期间隐藏删除按钮 | `06-regression/photo-grid-s15.json`（total=15, passed=15，S15 24 checks） | PASS（单元测试） |
| 连续快速点击 / 重复提交 | 页面交互自动化在表单/提交路径做调用次数断言（如 confirm/training/inspect 批量提交 calls=1），但未对上传按钮做专门高频连点压测 | `03-interaction/INTERACTION-26-RESULTS.json` | 部分 MOCK_TESTED；上传高频连点 NOT_RUN |
| 重复提交保护 | 真实本地 API：`/patrol/submit`、`/hazard/submit` 同 `client_request_id` 幂等，DB count=1 | API CHK-04/05、HFM-03/04 | LOCAL_API_TESTED PASS |
| 网络中断 / 网络恢复 | 未执行真实断网注入 | — | NOT_RUN |
| 文件过大 | 未执行真实大文件上传 | — | NOT_RUN |
| 非法文件类型 | 未执行真实非法 MIME 上传 | — | NOT_RUN |
| 上传返回异常 | 模拟器 mock 失败/异常回调（FIX01 D-03、D-09）；真实 HTTP 异常响应未全覆盖 | FIX01；API UPL-01~03 | MOCK_TESTED PASS；真实异常响应部分 NOT_RUN |
| 页面退出再进入 | 未做专门上传中退出重进自动化 | — | NOT_RUN |
| 上传状态与父页面数据一致性 | 模拟器 mock 验证成功回传、删除失败项不影响父页面、重试成功追加 | FIX01 D-04/D-07/D-11；photo-grid 单测 | MOCK_TESTED PASS |
| 真实图片上传接口 | 本地 v1 multipart 上传 HTTP 201 成功（mock 存储，返回 data.attachmentId 等）；前端旧 uploadPhoto 契约不一致 | API UPL-01/02/03 | UPL-01 LOCAL_API_TESTED PASS；UPL-02 CONTRACT_MISMATCH；UPL-03 BLOCKED_EXTERNAL_DEPENDENCY；真实对象存储 NOT_RUN |

## 3. 关键结论

- **photo-grid S15 已通过**：15/15 项 PASS（含 S15 24 checks），稳定 ID、上传中并发删除保护、上传期间隐藏删除按钮、失败重试/删除、change 契约未回退。
- **FIX01 模拟器回归 27/27 PASS**：详情页吸底操作区安全区及 photo-grid 真实表单上传流程（添加→部分失败→删除失败项→重试成功→结果回传父页面）通过。
- **模拟器运行注意**：交互自动化脚本在页面运行时覆盖了 `wx.navigateTo` 等桩方法；随后同一模拟器会话直接跑 FIX01 会出现 C-07 假失败。已通过 `cli close` + `cli auto` 重启干净会话后重跑，FIX01 为 27/27 PASS（详见 `06-regression/fix01-verify.log`）。
- **未伪造真实上传**：UPL-01 使用本地 `ATTACHMENT_STORAGE_DRIVER=mock`，仅证明本地真实 Express 路由/multipart 处理成功；不代表生产对象存储或生产上传通过。
- **接口契约差异未修改源码**：`/api/mobile/upload` 旧路径缺失、HTTP 状态码与 `file_token` 顶层字段差异列为 `KNOWN-ISSUES`/`EXTERNAL-DEPENDENCIES`，需 ChatGPT 判定后续修复归属。

## 4. 需要的补充测试条件

1. 隔离对象存储桶与凭据（非生产）以验证真实上传、过大文件、非法 MIME。
2. 可注入弱网/断网/超时的模拟器或真机环境。
3. Android/iOS 真机与测试微信账号，用于真实选图/相机/权限测试（当前 `REAL_DEVICE_TEST=NOT_RUN`）。
