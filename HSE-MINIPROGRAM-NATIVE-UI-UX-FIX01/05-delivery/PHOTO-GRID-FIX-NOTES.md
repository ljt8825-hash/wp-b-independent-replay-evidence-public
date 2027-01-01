# photo-grid 失败照片删除与进度修复说明（FIX01-P0）

- 修复前：提交 `8a58be0e3504064165bbc680faf3092d1d19befe`
- 修复后：提交 `23384e59e3dfcbd12a335d2cd60d10b532935884`
- 代码差异：`01-diff/FIX01-FIX-DIFF.patch`
- 组件源码交付：`HSE-MINIPROGRAM-NATIVE-UI-UX-FIX01-SOURCE.zip` 内 `src/miniprogram/components/photo-grid/`

## 1. 修复点

| # | 修复前问题 | 修复后 |
|---|---|---|
| 1 | 失败项只有“点击重试”，无删除入口，永久占用 max 名额 | 失败项右上角独立 `×`（`.pg-del-pending`，`catchtap="onRemovePending"`，`data-id`），删除只移除组件内部 `pending` 中该项，不触发 `change`，父页面 `photos` 不变，名额立即释放 |
| 2 | 待处理项无唯一标识，`markPending`/删除按 `path` 或下标匹配，同路径重复选择会误改多项 | `PendingItem = { id, path, status }`，`id` 为模块内单调序号生成，`markPending/retryItem/onRemovePending` 全部按 `id` 操作；WXML `pending` 改为 `wx:key="id"` |
| 3 | 上传中项目也可被误操作 | 上传中（`uploading`）项只渲染“上传中…”遮罩，不渲染删除按钮；`onRemovePending` 再次校验 `status==='failed'`；`uploading` 期间 `onAdd/onRemove/retryItem/uploadAll` 重入均被忽略 |
| 4 | 进度只统计成功数：全部失败时一直显示“上传中 0/3”；重试无进度 | `uploadAll` 按“已处理张数（成功+失败）”计数到 `N/N`；重试显示 `上传中 0/1`；批次结束/重试结束清空 |
| 5 | 选图弹层返回时名额可能已变化 | `pick` 回调执行时按当刻 `disabled/uploading/remainCount()` 重新校验并截断路径数量 |
| 6 | 重试失败后失败项保留，但依赖 path 匹配；重复路径下可能误删多个 | 重试失败保持原 `id` 的 `failed` 项；成功按 `id` 过滤，`change` 追加以 `item.path` 与后端返回 token 组成的新项 |

**未改**：`photos` 属性、`max/tips/disabled` 属性、`change` 事件名与 `detail = { photos: [{ path, token }] }` 结构、`uploadPhoto` 调用方式与 `/api/mobile/upload` 接口、上传顺序（逐张顺序上传）。

## 2. 父页面数据契约不变
- 成功项：`triggerEvent('change', { photos: base.concat(added) })`，`base` 取父页面当前 `photos` 副本，`added = [{ path, token }]`，与基线一致。
- 重试成功：`triggerEvent('change', { photos: base.concat([{ path: item.path, token }]) })`，与基线成功路径同构。
- 删除失败项：**不触发 `change`**，父页面数组引用与内容不变。

## 3. 要求场景测试对照

测试命令（可独立复现，不修改项目、不向项目装依赖）：
```
set NODE_PATH=G:\hse-dashboard\.worktrees\mp-uiux-tools\node_modules
node tools/photo-grid.test.cjs <photo-grid.ts> <result.json>
```
脚本用 TypeScript 转译真实 `photo-grid.ts`，在 Node `vm` 中注入最小 `Component()/wx`，mock `utils/request.uploadPhoto`。

### 3.1 逻辑测试矩阵（14/14 PASS，修复前同矩阵 2/14）
| 用例 | 场景 | 断言要点 | 修复前 |
|---|---|---|---|
| S01 | max=3 全部成功 | 进度 0/3→3/3→清空；change 一次；`{photos:[{path,token}]}`；loading 配对 | PASS |
| S02 | max=3 全部失败 | 进度 0/3→**3/3**（失败也计数）；不触发 change；3 个失败项 id 唯一；批末一次 toast | FAIL（停在 0/3） |
| S03 | max=3 部分成功（第 2 张失败） | change 仅含成功 2 张；失败项保留；占用名额正确 | FAIL |
| S04 | **max=1** 失败占满名额 | 失败后 `remainCount=0`、点击添加无响应；删除失败项后 `remainCount=1`、添加区恢复、重新选图上传成功回传 1 张 | FAIL（无删除入口/remainCount） |
| S05 | 失败后删除（父页面已有成功照片） | 删除仅清内部失败项，不触发 change；父页面 2 张原样保留；名额=1 | FAIL |
| S06 | 上传中边界 | 上传中项不可删除；重复点击添加/重试/删除/再次 uploadAll 均被忽略且不并发；第 1 张完成后进度 1/2；两张成功后一次 change | FAIL（无 id 定位） |
| S07 | 失败后重试成功 | 仅清除目标 id；其余失败项保留；change 在父页面现有照片后追加成功项；loading 配对 | FAIL |
| S08 | 失败后重试再次失败 | 原 id 失败项保留；不触发 change；toast 显示具体原因；反复失败仍保留；之后重试成功可清除 | FAIL |
| S09 | 同一本地路径重复选择 | 同批次/跨批次同路径项 id 均唯一；删除只删目标；重试使用目标路径；失效 id 不触发上传；父页面累计 2 张 | FAIL（按 path 匹配） |
| S10 | 多张混合（失败/成功/失败/成功） | 成功项按原顺序回传；进度 0/4→4/4；删除首项后重试仍指向正确路径；父页面追加正确 | FAIL |
| S11 | disabled | 新增/重试/删除失败项/删除已传照片全部无响应 | FAIL |
| S12 | 选图弹层期间名额被占 | 回调按最新剩余名额截断，总数不超 max | FAIL |
| S13 | 新批次上传保留旧失败项 | 旧失败项不被覆盖、不重复上传；名额=4-2-1=1 | FAIL |
| W01 | WXML 静态结构 | `pending wx:key="id"`；`photos wx:key="path"` 未变；失败项删除 `catchtap`；重试按 `data-id`；仅 failed 分支渲染删除；保留原生 `view`+`bindtap` | FAIL |

日志：`02-tests/PHOTO-GRID-TEST.log`（修复后）、`02-tests/PHOTO-GRID-TEST-BEFORE-FIX.log`（修复前）、完整断言 `02-tests/photo-grid-test-result.json`。

### 3.2 模拟器真实组件集成（培训上报表单 `pages/training/form/form`，经理 王建军）
运行时仅 mock `wx.showActionSheet/chooseMedia/uploadFile`（原生选择器与上传服务端不可由自动化点击），组件与父页面代码全部为真实运行：

| 检查 | 结果 |
|---|---|
| D-01/D-02 展开后渲染 2 个 photo-grid，定位 max=3 签到表照片网格 | PASS |
| D-03 3 张部分失败：内部保留 1 个带唯一 id 的 failed，uploading=false，progress 清空 | PASS |
| D-04 父页面 `items[0].signPhotos` 收到 2 张 `{path,token}` | PASS（TK-PHOTO-1、TK-PHOTO-3） |
| D-05 失败项渲染 `.pg-del-pending` 与 `.pg-mask-fail` | PASS |
| D-06 点击 `×` 后对应 id 从 pending 移除 | PASS |
| D-07 父页面仍为原 2 张（深比较一致，删除未触发 change） | PASS |
| D-08 删除后添加区重新出现（2/3） | PASS |
| D-09 再选 1 张失败：新增 1 个 failed，父页面仍 2 张 | PASS |
| D-10 点击失败遮罩重试成功：失败项清除，uploading/progress 复位 | PASS |
| D-11 重试成功在原有 2 张后追加 1 张，共 3 张 | PASS |
| D-12 达到 max=3 后添加区隐藏 | PASS |
| D-13 上传调用仍为 `/api/mobile/upload`、`name=file`（5 次调用） | PASS |
| D-14/D-15 max=1 网格失败占位与释放 | SKIP：培训表单仅含 max=3 的网格，模拟器未覆盖；**max=1 由单元测试 S04（名额）与 S11（禁用）覆盖** |

原始记录：`02-tests/SIMULATOR-VERIFY.json`（含每次测量值、上传调用）。

## 4. 已知边界与说明
- `done` 项在批次结束前短暂保留在 `pending`（无遮罩、无删除），由原生 `wx.showLoading({mask:true})` 覆盖，批次结束统一交给父页面；与上轮一致，不影响父页面数据。
- 父页面 `photos` 仍以 `wx:key="path"` 渲染（父页面结构未改），若用户对同一路径重复成功上传，父级列表可能出现重复 key 警告，这是基线既有行为，本轮未改父页面数据结构。
- 共用组件被 8 个页面 12 处引用；未改这些页面，但其“失败照片可删除、进度准确”行为随组件自动生效，属于本轮 P0 修复的预期范围。
