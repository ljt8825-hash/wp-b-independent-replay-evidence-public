# 真机测试记录（DEVICE TEST RECORD）

- 日期：2027-01-01
- 分支：`feature/hse-miniprogram-native-ui-ux`
- 事实说明：本轮**未连接任何 Android / iOS 真机**，未执行微信开发者工具“真机调试 / 预览”。下列真机项全部为 **NOT_RUN**，不得视为 PASS。

## 1. 设备矩阵

| 设备类型 | 型号/系统 | 微信版本 | 基础库 | 状态 |
|---|---|---|---|---|
| Android 真机 | 未连接 | — | — | **NOT_RUN** |
| iOS 真机 | 未连接 | — | — | **NOT_RUN** |
| 微信开发者工具模拟器 | iPhone 12/13 (Pro)，window 390×671，pixelRatio 3，safeArea 底部 34pt | devtools | 2.32.3 | 已执行（仅模拟器，非真机） |

模拟器原始系统信息：`05-verification/simulator-systeminfo.json`。

## 2. 真机测试项清单（全部 NOT_RUN）

| 编号 | 测试项 | 结果 | 备注 |
|---|---|---|---|
| D-01 | 微信开发者工具编译 | PASS（模拟器编译通过，见 TEST-REPORT §3） | 真机“预览”未执行 |
| D-02 | Android 常见机型页面预览 | NOT_RUN | — |
| D-03 | iOS 常见机型页面预览 | NOT_RUN | — |
| D-04 | Android 键盘弹起 / 输入遮挡（training/form、detail 补拍） | NOT_RUN | 代码层已加 `cursor-spacing="20"`，未实测 |
| D-05 | iOS 键盘弹起 / 输入遮挡 | NOT_RUN | 同上 |
| D-06 | Android 图片选择、上传、失败重试、预览 | NOT_RUN | 代码路径审查通过，未真机实测 |
| D-07 | iOS 图片选择、上传、失败重试、预览 | NOT_RUN | 同上 |
| D-08 | 全面屏底部安全区（刘海屏 / 手势条） | NOT_RUN | 模拟器 34pt 安全区表现正常 |
| D-09 | 微信顶部胶囊区域（原生导航栏） | NOT_RUN（真机） | 未改原生导航栏/胶囊行为，模拟器无遮挡 |
| D-10 | 长页面滚动 / 下拉刷新 / 触底加载（records、home） | NOT_RUN（真机） | 模拟器滚动验证通过 |
| D-11 | 弱网（4G/限速）加载、失败重试 | NOT_RUN | 模拟器通过 mock fail 验证失败态 UI |
| D-12 | 页面返回后表单状态保留 | NOT_RUN | 未改原表单 data 与存储逻辑 |

## 3. 结论

- 真机测试：**NOT_RUN**（无真机证据，不虚报 PASS）。
- 需要真机补测的清单即上表 D-02 ~ D-12；在样板审核通过、批量改造完成后的第六阶段统一执行并回填本表。
