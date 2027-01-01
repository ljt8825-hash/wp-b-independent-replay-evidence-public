# API 未改变核验（API UNCHANGED VERIFY）

- 核验方式：`05-verification/tools/verify-invariants.cjs` 逐文件对比基线 `main` 与 `feature/hse-miniprogram-native-ui-ux`，原始结果见 `05-verification/INVARIANTS-VERIFY.md`（**49 PASS / 0 FAIL**）。
- 结论：**PASS — 本轮 UI/UX 专项未改动任何接口路径、请求方法与参数、上传/下载封装。**

## 1. 接口路径集合（全项目 `/api/mobile/*` 字面量）逐文件一致

| 改动文件 | 基线接口 | 特性分支接口 | 结果 |
|---|---|---|---|
| `pages/detail/detail.ts` | `/api/mobile/patrol/records`、`/api/mobile/patrol/attach` | 同左 | 一致 |
| `pages/records/records.ts` | `/api/mobile/patrol/records`、`/api/mobile/dispatched`、`/api/mobile/inbox` | 同左 | 一致 |
| `components/photo-grid/photo-grid.ts` | 无接口字面量（使用 `uploadPhoto`） | 同左 | 一致 |
| 其余 26 页 + 8 个 utils + training-util | 未改动（逐字节一致） | — | 一致 |
| 全项目去重集合 | 与基线完全相同 | — | PASS |

## 2. 请求调用点

- `request<…>(…)` 调用（方法名+路径）在全部改动 TS 文件中与基线逐项一致（`verify-invariants` §4 全部 PASS）。
- `uploadPhoto`（`/api/mobile/upload`）、`downloadPhoto`（`/api/mobile/photo?ft=`）实现位于 `utils/request.ts`，**文件未改**；`photo-grid` 仍只通过 `uploadPhoto(path)` 上传，`detail` 仍只通过 `downloadPhoto(token)` 下载。
- `records.ts` 的查询参数构造 `offset/limit/mine/month` 与 `PAGE_SIZE = 20` 未改（diff 仅涉及 `setData` 的 `error/emptyText` 展示字段与新增 `onRetry`）。
- `detail.ts` 的 POST `/api/mobile/patrol/attach` 请求体 `{record_id, kind:'rectify', photo_tokens}` 未改。

## 3. 未改变的字段/数据结构

| 对象 | 核验 |
|---|---|
| `photo-grid` properties | `photos[{path,token}]`、`max`、`tips`、`disabled` 均未改 |
| `photo-grid` 事件 | 仍为 `change`，payload 仍为 `{photos:[{path,token}]}` |
| 培训表单字段 | `extra.people/count/place/content`、`item.{state,reason,trainDate,signPhotos,scenePhotos}`、`week.{state,reason,signPhotos,scenePhotos}` 绑定与提交构造（`form.ts` 未改）一致 |
| 记录详情字段 | `record.*` 绑定字段全部保留（`record.scene_photo_tokens`、`rectify_photo_tokens`、`todo_status`、`assignee_name`、`record_id` 等） |
| 存储键 | `hse_mp_session`、`hse_mp_records_tab` 等未改；未新增任何 storage 键 |

## 4. 新增 TS 代码的性质（仅 UI 状态与重试入口）

| 文件 | 新增 | 说明 |
|---|---|---|
| `pages/records/records.ts` | `data.emptyText`；`onRetry()` | 把原“空数据文案写入 `error`”拆为 `emptyText`，`error` 只表示失败；`onRetry` 仅调用原 `load(true)` |
| `pages/detail/detail.ts` | `data.afterLoading`；`onRetry()/retryScene()/retryAfter()` | 独立整改后照片加载态；三个方法分别只重调原 `load(id)` / `loadPhotos(tokens)` / `loadAfterPhotos(tokens)` |
| `components/photo-grid/photo-grid.ts` | `data.pending[]/progress`；`markPending()/retryItem()` | 本地上传状态与失败重试；上传仍循环调用原 `uploadPhoto`；成功后触发原 `change` 事件 |

逐行 diff：`05-verification/logs/GIT-DIFF-TS.patch`。
