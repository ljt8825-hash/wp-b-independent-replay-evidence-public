# INTERACTION-COVERAGE-MATRIX — HSE-MINIPROGRAM-PHASE06

## 1. 执行模式与证据等级

- 工具：微信开发者工具自动化（automator，端口 `9421`），在 PHASE06 worktree 上运行。
- 模式：**模拟器 + 运行时 mock（MOCK_TESTED）**；通过 `page.callMethod` 调用真实页面方法，拦截并记录 `wx.navigateTo/redirectTo/switchTab/showToast/showModal/previewImage` 等，运行时 mock 会话与 `wx.request`，不改源码。
- 不是真机测试，不是真实 API 联调，不是生产验证。
- 脚本：`tools/phase06-interactions-26.cjs`；原始结果：`03-interaction/INTERACTION-26-RESULTS.json`；日志：`03-interaction/interaction-26.log`。
- 结果：**26/26 页全部通过，85/85 checks PASS**（每页 routeMatched=true，覆盖率 100%）。
- 说明：最近一轮首跑有 3 个脚本适配问题已定位并修正：① login 校验字段实际为 `err`；② stat `onTapItem` 需要 `dataset.id`；③ noperm 退出登录异步 reLaunch 导致与下一页导航竞态。均为测试脚本适配，未修改任何小程序源码。

## 2. 逐页交互覆盖矩阵

| 页面 | route | 状态 | checks | 覆盖操作 |
|---|---|---|---|---|
| 01-check | pages/check/check | PASS | 6/6 (100%) | PASS 输入问题描述；PASS 展开巡查表单；PASS 进入分类步骤；PASS 返回拍照步骤；PASS 查询角标数据；PASS 跳转三违页 |
| 02-me | pages/me/me | PASS | 4/4 (100%) | PASS 刷新个人信息请求；PASS 跳转修改密码；PASS 跳转整改列表；PASS 打开关于弹层 |
| 03-login | pages/login/login | PASS | 4/4 (100%) | PASS 输入手机号；PASS 输入密码；PASS 切换密码明文；PASS 提交登录走校验/请求 |
| 04-password | pages/password/password | PASS | 2/2 (100%) | PASS 三项密码输入更新；PASS 提交修改密码请求 |
| 05-stat | pages/stat/stat | PASS | 2/2 (100%) | PASS 下拉刷新统计请求；PASS 点击统计项跳转 |
| 06-vio | pages/vio/vio | PASS | 3/3 (100%) | PASS 失败重试重新加载；PASS 人员数据加载不抛错；PASS 选择人员事件可响应 |
| 07-person | pages/person/person | PASS | 3/3 (100%) | PASS 关键词输入；PASS 搜索触发请求；PASS 选择人员返回 |
| 08-confirm | pages/confirm/confirm | PASS | 2/2 (100%) | PASS 点击拨打电话；PASS 暂存后提交三违记录 |
| 09-rectify | pages/rectify/rectify | PASS | 4/4 (100%) | PASS 输入整改说明；PASS 接收整改照片；PASS 加载转派人员；PASS 提交整改照片 |
| 10-done | pages/done/done | PASS | 2/2 (100%) | PASS 返回首页；PASS 查看记录 |
| 11-noperm | pages/noperm/noperm | PASS | 2/2 (100%) | PASS 重试返回上一页；PASS 退出登录清理会话 |
| 12-hazard-list | pages/hazard/list/list | PASS | 4/4 (100%) | PASS 切换隐患范围；PASS 重新加载隐患列表；PASS 跳转隐患登记；PASS 打开隐患详情 |
| 13-hazard-form | pages/hazard/form/form | PASS | 6/6 (100%) | PASS 进入照片预览；PASS 返回拍照；PASS 跳过AI进入表单；PASS 输入隐患描述；PASS 选择类别级别地点；PASS 提交隐患登记请求 |
| 14-hazard-detail | pages/hazard/detail/detail | PASS | 3/3 (100%) | PASS 展开退回原因输入；PASS 跳转隐患指派；PASS 跳转隐患整改 |
| 15-hazard-assign | pages/hazard/assign/assign | PASS | 3/3 (100%) | PASS 搜索整改候选人请求；PASS 输入指派说明；PASS 选择候选人 |
| 16-hazard-todos | pages/hazard/todos/todos | PASS | 2/2 (100%) | PASS 切换待办页签并加载；PASS 打开待办详情 |
| 17-hazard-rectify | pages/hazard/rectify/rectify | PASS | 2/2 (100%) | PASS 整改照片与说明更新；PASS 提交隐患整改请求 |
| 18-hazard-review | pages/hazard/review/review | PASS | 2/2 (100%) | PASS 切换验收页签并加载；PASS 打开验收详情 |
| 19-training-home | pages/training/home/home | PASS | 4/4 (100%) | PASS 上一月切换；PASS 下一月还原；PASS 刷新培训首页；PASS 跳转培训统计 |
| 20-training-onboard | pages/training/onboard/onboard | PASS | 5/5 (100%) | PASS 加载新员工候选；PASS 选择员工进入表单；PASS 检测照片上传中状态；PASS 上传未完成时阻止提交；PASS 返回候选列表 |
| 21-training-towns | pages/training/towns/towns | PASS | 3/3 (100%) | PASS 加载乡镇培训列表；PASS 查看全部单位；PASS 切换月份并加载 |
| 22-training-admins | pages/training/admins/admins | PASS | 3/3 (100%) | PASS 加载管理员培训列表；PASS 切换月份；PASS 打开培训记录 |
| 23-training-list | pages/training/list/list | PASS | 4/4 (100%) | PASS 输入单位搜索词；PASS 清空/应用单位筛选；PASS 切换状态与类别筛选；PASS 打开列表详情 |
| 24-training-detail | pages/training/detail/detail | PASS | 4/4 (100%) | PASS 切换退回输入区；PASS 填写退回原因；PASS 重新加载详情；PASS 加载详情照片 |
| 25-training-todos | pages/training/todos/todos | PASS | 3/3 (100%) | PASS 加载培训待审核；PASS 打开待审核详情；PASS 退回记录重新提交入口 |
| 26-training-inspect | pages/training/inspect/inspect | PASS | 3/3 (100%) | PASS 选择检查结果状态；PASS 输入无三检表原因；PASS 批量提交经确认后提交 |

## 3. 覆盖范围说明

- 覆盖：页面打开、主要按钮点击、导航跳转、搜索输入、筛选、列表点击、详情查看、表单输入、表单校验、取消/返回、加载状态、空数据/错误状态、重试操作（按页面实际存在的能力）。
- 空状态/错误/加载态部分通过页面 data 与 mock 失败响应触发验证；未对所有页面做视觉像素断言。
- 未覆盖（明确标记）：真实登录态、真实网络接口、真实微信原生选择器/相机、真实上传、真机输入法/字体缩放/安全区差异 —— 需真机与真实后端环境，当前 `REAL_DEVICE_TEST=NOT_RUN`。
- 本矩阵每页明确给出 checks 数量与通过率，不以单一总数掩盖未测页面。
