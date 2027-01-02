# PHASE05 全量测试报告

- 候选分支：`feature/hse-miniprogram-native-ui-ux`
- 最终 HEAD：`93c17cf3b4ba1840acc652300923ebd4462d6ae0`（parent `5db505ec796e44a2f49af3671bdf1082c3622834`，tree `ef0e46948edd7c2c5027f4d3a833297c0ddfe53d`）
- 基线：`d9fa33683c79cb12107918f2866720ee27499a28`
- 说明：本报告区分实测（脚本/编译/自动化）、模拟器实测（微信开发者工具 + miniprogram-automator，运行时 mock 数据与合成占位图）和 `NOT_RUN` 项；模拟器结果不等同于真机结果。

## 汇总

| 检查项 | 结果 | 命令/依据 | 原始日志/产物 |
|---|---|---|---|
| 26 页逐页 UI 改造覆盖 | PASS（26/26） | `git diff --name-only d9fa336..93c17cf`：26 WXML + 26 Less + app.less | `06-delivery/CHANGED-FILES.txt`、`01-inventory/26-PAGES-INVENTORY.md` |
| 静态结构/事件绑定/范围审计 | PASS（107/107，exit 0） | `node phase05-audit.cjs <worktree> STATIC-AUDIT-FINAL.log` | `03-audit/STATIC-AUDIT-FINAL.log` |
| 49 项既有不变量回归 | PASS（校准后总 127/127，FAIL=0，exit 0） | `node tools/verify-invariants.cjs <baseline-worktree> <worktree> INVARIANTS-PHASE05.md` | `05-tests/INVARIANTS-PHASE05.log`、`INVARIANTS-PHASE05.md` |
| photo-grid S15 专项（FIX01-RECHECK 不回退） | PASS（15/15，FAIL=0，exit 0） | `node ...\FIX01-RECHECK\tools\photo-grid.test.cjs <worktree>\...\photo-grid.ts S15-test-result.json` | `05-tests/S15-PHOTO-GRID-TEST.log`、`S15-test-result.json` |
| FIX01 模拟器集成回归（详情页吸底 + photo-grid 真实组件交互） | PASS（27/27，FAIL=0） | `node ...\FIX01-RECHECK\tools\fix01-verify.cjs ...\FIX01-REGRESSION SIMULATOR-FIX01-VERIFY.json` | `05-tests/SIMULATOR-FIX01-VERIFY.log`、`.json`，10 张 `04-screenshots/FIX01-REGRESSION/*.png` |
| TypeScript `--skipLibCheck` | PASS（exit 0，0 行输出） | `npx -y -p typescript@5.4.5 tsc --noEmit --skipLibCheck -p tsconfig.json` | `05-tests/TYPECHECK-FINAL-SKIPLIBCHECK.log`、`TYPESCRIPT-REPORT.md` |
| TypeScript 全量（不跳过库检查） | PASS_WITH_BASELINE_DIFF（exit 2，仅基线既有 1 条错误） | `npx -y -p typescript@5.4.5 tsc --noEmit -p tsconfig.json` | `05-tests/TYPECHECK-FINAL-FULL.log` |
| 26 页改造前/后截图 | PASS（before 26 + after 26） | `phase05-shots.cjs`，WP00-before 351×760、WP01-after 355×769，全部 ≥14787 bytes | `04-screenshots/WP00-before/SHOTS.json`、`WP01-after/SHOTS.json` |
| 四类已验收样板回归截图 | PASS（11 张） | `node ...\FIX01-RECHECK\tools\shot.cjs feature ...\SAMPLES-REGRESSION` | `04-screenshots/SAMPLES-REGRESSION/`、`05-tests/SIMULATOR-SAMPLES-SHOTS.log` |
| 微信开发者工具编译 | PASS（模拟器成功渲染 26 页与全部回归页；无编译错误阻断） | 开发者工具 CLI/IDE 普通编译，automator 连接 `ws://127.0.0.1:9420` | 截图与自动化日志 |
| 原始 D 盘目录保护 | PASS（157/157 文件，0 diff / 0 missing / 0 extra） | 前后 SHA256 清单比对 | `01-inventory/ORIGINAL-PROTECTION-PHASE05.log` |
| 真实后端 API E2E | NOT_RUN | 本轮禁改后端/接口，且无隔离小程序测试后端；模拟器使用运行时 mock | — |
| 真机测试（交互/截图/网络） | **REAL_DEVICE_TEST=NOT_RUN** | 未连接真实手机/微信体验版 | — |

## 关键细节

### TypeScript
- 每批提交后均运行 `tsc --noEmit --skipLibCheck`，WP02–WP05 四次退出码均 0（`TYPECHECK-WP02.log`…`TYPECHECK-WP05.log`）。
- 最终 HEAD 重跑：`--skipLibCheck` 退出码 0、空日志；全量 `tsc` 退出码 2，只输出 `typings/types/wx/lib.wx.app.d.ts(265,57): error TS2344: Type 'T' does not satisfy the constraint 'IAnyObject'.` 与本轮基线已有的唯一错误一致；本轮新增 TS 错误 0（本轮未改任何 TS 文件）。

### 不变量校准说明（保留原始失败事实）
- 首次运行 PHASE05 副本不变量脚本时，4 个培训页出现字段保留字误报（自定义 `wx:for-item` 别名 `g,it,p,pi,si,tab` 未识别），详见 `INVARIANTS-PHASE05.md` 及摘要。校准仅在 PHASE05 副本中动态收集 `wx:for-item`/`wx:for-index` 别名加入保留字，未删除、跳过或放宽其他检查；重跑 `PASS=127 FAIL=0`。原 FIX01-RECHECK 工具未改动。
- 首轮静态审计因 login/done/noperm 使用类集合过窄误报 6 条，扩充审计脚本匹配集合后 `pass=107 fail=0`，属审计脚本覆盖修正，未改页面代码。

### 模拟器截图与过程问题（留痕）
- before 截图：在 detached 对照 worktree `miniprogram-1-phase05-before`（`d9fa336`）编译后拍摄 26 页，尺寸 351×760，最小 14523 bytes。
- after 截图：在候选 worktree 最终代码上拍摄 26 页，最终统一 355×769，最小 14787 bytes。
- 过程问题（均已解决，不涉及业务代码）：
  1. 原生 `<button class="ui-btn">` 在 WXML 中默认半宽：`app.less` 追加 `button.ui-btn { width:100% !important; margin-left:0; margin-right:0; }`，重编译后 `13-hazard-form.png` 满宽单行。
  2. `vio` 两列选项初版 flex+calc 宽度在模拟器仍换行：`vio.less` 改为 CSS Grid `repeat(2, minmax(0,1fr))`，重编译重拍 `06-vio.png` 确认为两列（4 项 2×2）。
  3. `24-training-detail.png` 首次使用 `recordId` 参数显示“缺少培训记录 ID”：确认 `detail.ts` 读取 `options.id`，截图脚本 URL 修正为 `?kind=daily&id=T20270105-001` 后重拍，成功显示“1月份月度培训”详情与照片。
  4. 模拟器 automator 偶发超时/失焦：将微信开发者工具窗口前置后按页或小批次重拍，最终全部产出；未修改被用户 D 盘原始工程或业务源码以适配截图。
- 截图脚本仅在运行时注入 mock 会话/接口并生成合成 PNG 占位图，不写入项目源码；`SHOTS.json` 含每张截图宽高、字节数与 SHA256。

### FIX01 模拟器回归（实测）
- 覆盖详情页吸底操作栏：长页顶部/中部/底部、短页、安全区、不遮挡最后卡片、`onContinue` 跳转并携带 `rid/from` 参数、显示条件（非待办接收人/已完成不显示）。
- 覆盖 photo-grid：添加→部分失败→删除失败项→重试成功→结果回传父页面；`/api/mobile/upload`、`name=file` 未变；达到 `max=3` 后隐藏添加区。
- `SUMMARY total=27 passed=27 failed=0`。

### 未执行项与限制
- 真机测试未执行，`REAL_DEVICE_TEST=NOT_RUN`；无真机截图、真机日志或真实网络验证。
- 本轮不连接生产环境、不连接任何后端服务、不推送业务远端、不合并 main、不发布体验版。
