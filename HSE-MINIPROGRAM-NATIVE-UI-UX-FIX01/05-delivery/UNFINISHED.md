# 修复项目与未完成事项清单（FIX01）

## 1. 本轮已修复 / 已完成
| ID | 类型 | 项 | 状态 | 证据 |
|---|---|---|---|---|
| FIX01-P0-01 | 缺陷 | 失败照片无删除入口、永久占 max 名额 | 已修复 | `FIX01-FIX-DIFF.patch`、单元 S04/S05/S09、模拟器 D-05–D-08 |
| FIX01-P0-02 | 缺陷 | 待处理项按 path/index 定位，同路径重复选择会误删/误改多项 | 已修复（稳定 id） | 单元 S09/S10、W01 |
| FIX01-P0-03 | 缺陷 | 上传中未禁止删除/重入 | 已修复 | 单元 S06/S11 |
| FIX01-P0-04 | 缺陷 | 进度只计成功数，失败时停在 0/N；重试无进度 | 已修复（按已处理张数） | 单元 S01/S02/S06/S10、模拟器 `fix01-pg-uploading.png` |
| FIX01-P0-05 | 健壮性 | 选图弹层返回时名额变化 | 已修复（回调内重新校验截断） | 单元 S12 |
| FIX01-P1-01 | 样板完善 | 详情页短页操作栏悬空、长页底部安全区双重留白 | 已修复 | `DETAIL-STICKY-VERIFY.md`、模拟器 C-01–C-12 |
| FIX01-P2-01 | 证据 | 差异、测试、截图、编译、TS、不变量、原项目保护、源码包 | 已补齐 | `README.md` 索引 |

## 2. 未完成事项（明确不做或待后续阶段）

| ID | 项 | 状态 | 说明 |
|---|---|---|---|
| U-01 | 第五阶段其余 26 页批量 UI 改造 | **NOT_STARTED** | 按任务书须等待 ChatGPT 明确批准四类样板后另行启动；本轮未触碰任何非样板页 |
| U-02 | 真机测试（Android/iOS 真机、键盘、图片选择、上传、滚动、安全区） | **NOT_RUN** | 本轮仅有模拟器与 Node 运行时证据；`DEVICE_TEST_STATUS=NOT_RUN` |
| U-03 | 模拟器中 photo-grid 的 max=1 网格流程 | SKIPPED（非缺陷） | 培训上报表单仅有 max=3 网格；max=1 的名额占用/释放/禁用由单元测试 S04、S11 覆盖；后续真机可在 `training/inspect`、`training/onboard` 的 max=1 网格补测 |
| U-04 | 代码分支推送至代码远端 | NOT_DONE | 原始目录无远端、本轮仅授权证据仓库；独立 Git 分支仅存在于本机工作副本，源码已随 `HSE-MINIPROGRAM-NATIVE-UI-UX-FIX01-SOURCE.zip`（含 git bundle）交付 |
| U-05 | 父页面 `photos` 列表 `wx:key="path"` 在重复路径成功上传时的 key 告警 | 登记不改 | 基线既有；修改会触及父页面数据结构，超出本轮范围 |
| U-06 | 上轮遗留待审核/待拍板项（追加式 v2 规范层、TS 小改边界、photo-grid 批末单次 toast、吸底是否推广、chip 高度、首页 GPS 未接线、`navigation-bar` 未启用等） | 仍待 ChatGPT 审核意见 | 本轮未自行扩大范围；详见上轮 `HSE-MINIPROGRAM-NATIVE-UI-UX/06-delivery/UNFINISHED.md` |
| U-07 | 详情页吸底方案推广到 `hazard/detail`、`training/detail` 等其他详情页 | NOT_STARTED | 任务书明确本轮不得推广 |

## 3. 未验证/风险提示
- 真机上 `position: sticky` 在旧版基础库/部分 Android WebView 的兼容性未实测；如真机异常，可回退为固定底栏 + 页面等高底部占位（仍为原生 WXSS，不引入依赖）。
- 运行时 mock 的 `wx.uploadFile` 仅模拟 `{statusCode:200,data:{success:true,file_token}}` 与 HTTP 500 失败两种返回；真实弱网超时、401 登录失效走的是 `utils/request.uploadPhoto` 既有逻辑（本轮未改）。
- 模拟器截图与测量为合成数据，不代表真实生产数据。
