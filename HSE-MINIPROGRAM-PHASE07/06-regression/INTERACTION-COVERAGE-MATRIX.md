# 26页渲染与交互覆盖矩阵 — HSE-MINIPROGRAM-PHASE07（WP03 / WP07）

执行环境：微信开发者工具模拟器（基础库 2.32.3，自动化端口 9422，**运行时 mock，不改项目源码**）。
口径声明：以下全部为 **MOCK_TESTED**（模拟器运行时桩），不是真实 API 联调、不是真机。真实本地 API 结果见 `02-contracts/API-CONTRACT-MATRIX.md`（`LOCAL_API_TESTED`）。

## 1. 总览

| 项目 | 结果 | 证据 |
|---|---|---|
| 26 页渲染/截图 | **26/26 成功，missing=0** | `06-regression/render-26.log`、`screenshots/phase07-render/01..26-*.png` |
| 26 页交互自动化 | **26 页全部通过，85/85 checks PASS，0 FAIL** | `06-regression/interactions-26.log`、`interactions-26-results.json` |
| 页面打开/主要按钮/导航/输入/筛选/列表点击/详情/表单校验/取消返回/加载状态/重试 | 按下表逐页覆盖（85 项）；真实 loading/empty/error 网络态仅部分 mock 覆盖，真实网络错误分支见请求单测+本地 API | 下表 |
| 真机/真实账号/多角色数据权限 | **NOT_RUN** | `05-device/REAL-DEVICE-REPORT.md` |

## 2. 逐页覆盖明细（26/26）

| # | 页面标识（route） | 渲染 | 自动化 checks | 覆盖的交互操作（日志原文） | 未自动化/缺口与可行人工步骤 |
|---|---|---|---|---|---|
| 01 | `check`（pages/home/home） | PASS | 6/6 | 输入问题描述；展开巡查表单；进入分类步骤；返回拍照步骤；查询角标数据；跳转三违页 | 未测真实相机选图/真实弱网；人工：真机拍照后走表单 |
| 02 | `me`（pages/me/me） | PASS | 4/4 | 刷新个人信息请求；跳转修改密码；跳转整改列表；打开关于弹层 | 无真实登录态过期场景；人工：清 token 后刷新看 401 |
| 03 | `login`（pages/login/login） | PASS | 4/4 | 输入手机号；输入密码；切换密码明文；提交登录走校验/请求（mock 返回账号或密码错误） | 未在模拟器走真实登录/网络超时；已有真实本地 API AUTH-01/02 PASS |
| 04 | `password`（pages/password/password） | PASS | 2/2 | 三项密码输入更新；提交修改密码请求 | 未传真实旧密码走成功改密；GW 映射已用空参数验证 R2 |
| 05 | `stat`（pages/stat/stat） | PASS | 2/2 | 下拉刷新统计请求；点击统计项跳转详情 | 无分页/空统计真实态；人工：断网下拉看出错提示 |
| 06 | `vio`（pages/vio/vio） | PASS | 3/3 | 失败重试重新加载；人员数据加载不抛错；选择人员事件可响应 | 未测大量人员搜索性能；人工：100+ 人员输入关键词 |
| 07 | `person`（pages/person/person） | PASS | 3/3 | 关键词输入；搜索触发请求；选择人员返回 | 未测无结果空态；人工：输入不存在姓名看空态 |
| 08 | `confirm`（pages/confirm/confirm） | PASS | 2/2 | 点击拨打电话；暂存后提交三违记录 | 未测草稿跨页恢复/拨号真机弹窗；人工：真机拨号取消返回 |
| 09 | `rectify`（pages/rectify/rectify） | PASS | 4/4 | 输入整改说明；接收整改照片；加载转派人员；提交整改照片 | 未测真实上传失败重试在本页；photo-grid S15/FIX01 已覆盖组件 |
| 10 | `done`（pages/done/done） | PASS | 2/2 | 返回首页；查看记录 | 无；真机导航栏返回需确认 |
| 11 | `noperm`（pages/noperm/noperm） | PASS | 2/2 | 重试返回上一页；退出登录清理会话 | 未测真实角色无权限跳转；真机/多角色账号人工验证 |
| 12 | `hazard-list`（pages/hazard/list/list） | PASS | 4/4 | 切换隐患范围；重新加载隐患列表；跳转隐患登记；打开隐患详情 | 未测长列表分页加载到底；人工：滚动加载 20+ 条 |
| 13 | `hazard/form`（pages/hazard/form/form） | PASS | 6/6 | 进入照片预览；返回拍照；跳过 AI 进入表单；输入隐患描述；选择类别级别地点；提交隐患登记请求 | **HFM-06 修复由 `contract-unit` HFM-U09..U14 + 真实 API HFM-07..13 验证**；模拟器 mock 返回 `recordIds` 不覆盖新字段，真实字段见 API 矩阵 |
| 14 | `hazard-detail`（pages/hazard/detail/detail） | PASS | 3/3 | 展开退回原因输入；跳转隐患指派；跳转隐患整改 | 未测验收通过/退回真实二次确认；人工用待验收详情走完整验收 |
| 15 | `hazard-assign`（pages/hazard/assign/assign） | PASS | 3/3 | 搜索整改候选人请求；输入指派说明；选择候选人 | 未测无候选人/搜索空态；人工：清空关键词看空列表 |
| 16 | `hazard-todos`（pages/hazard/todos/todos） | PASS | 2/2 | 切换待办页签并加载；打开待办详情 | 未测空待办/分页；人工：切到无数据账号/月份 |
| 17 | `hazard-rectify`（pages/hazard/rectify/rectify） | PASS | 2/2 | 整改照片与说明更新；提交隐患整改请求 | 同上，真实上传组件由 S15/FIX01 覆盖；真实整改 API 见 HRC-02/03 |
| 18 | `hazard-review`（pages/hazard/review/review） | PASS | 2/2 | 切换验收页签并加载；打开验收详情 | 未测退回原因必填校验失败路径；人工不填原因点退回 |
| 19 | `training-home`（pages/training/home/home） | PASS | 4/4 | 上一月切换；下一月还原；刷新培训首页；跳转培训统计 | 未测跨年月份边界；人工切到 2026-12 再回 2027-01（已部分覆盖） |
| 20 | `training-onboard`（pages/training/onboard/onboard） | PASS | 5/5 | 加载新员工候选；选择员工进入表单；检测照片上传中状态；上传未完成时阻止提交；返回候选列表 | 未测 6 拍照位全部必填提交成功；真实 API TON-03/04 已覆盖 |
| 21 | `training-towns`（pages/training/towns/towns） | PASS | 3/3 | 加载乡镇培训列表；查看全部单位；切换月份并加载 | 未测空单位/全部通过状态；人工切到无待审核月份 |
| 22 | `training-admins`（pages/training/admins/admins） | PASS | 3/3 | 加载管理员培训列表；切换月份；打开培训记录 | 同上 |
| 23 | `training-list`（pages/training/list/list） | PASS | 4/4 | 输入单位搜索词；清空/应用单位筛选；切换状态与类别筛选；打开列表详情 | 未测组合筛选无结果空态；人工：单位+状态无交集查看空态 |
| 24 | `training-detail`（pages/training/detail/detail） | PASS | 4/4 | 切换退回输入区；填写退回原因；重新加载详情；加载详情照片 | 未测退回原因空提交校验；人工直接点确认退回 |
| 25 | `training-todos`（pages/training/todos/todos） | PASS | 3/3 | 加载培训待审核；打开待审核详情；退回记录重新提交入口 | 未测空待审核状态；人工用无待办账号进入 |
| 26 | `training-inspect`（pages/training/inspect/inspect） | PASS | 3/3 | 选择检查结果状态；输入无三检表原因；批量提交经确认后提交 | 未测“已开展”状态多拍照位提交；真实 API TIN-01/02/03 覆盖；真机需复测 |

合计：`6+4+4+2+2+3+3+2+4+2+2+4+6+3+3+2+2+2+4+5+3+3+4+4+3+3 = 85`。

## 3. 覆盖口径与限制

- **已覆盖**：每页打开/渲染截图、主要按钮点击、页面跳转/导航参数、输入框输入、列表页筛选/搜索、列表项点击进详情、表单字段更新、部分必填校验/阻止提交、部分失败重试、加载中状态（如培训上报“照片上传中阻止提交”）。
- **未由本矩阵覆盖（需真实环境/真机/分页夹具补充）**：真实网络请求成功/失败/超时/空数据分页、真实多角色组织数据权限、真实相机/相册、系统返回键与手势、字体缩放、安全区、真实弱网切换。
- 没有用“事件绑定存在”替代交互验证：85 项均为实际调用页面方法/触发事件并断言状态或导航结果；每页明确列明未测项与人工步骤。
- PHASE06 基线对比：同为 26 页 / 85 checks PASS；PHASE07 未改 UI/WXML/LESS，仅 3 个契约文件改动。
