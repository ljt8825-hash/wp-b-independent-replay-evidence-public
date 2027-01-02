# 测试证据索引（FIX01-RECHECK）

| 证据 | 文件 | 关键结果 |
|---|---|---|
| 修复后 15 项组件逻辑测试日志 | `02-tests/PHOTO-GRID-TEST-RECHECK.log` | `SUMMARY total=15 passed=15 failed=0`，退出码 0 |
| 修复后 15 项测试结构化结果 | `02-tests/photo-grid-test-result.json` | 15 用例、逐断言 checks 与 durations |
| 修复前（23384e5）同一测试日志 | `02-tests/PHOTO-GRID-TEST-BEFORE-RECHECK.log` | `total=15 passed=13 failed=2`：S15、W01 失败，退出码 1 |
| 测试脚本（含 S15 源码） | `tools/photo-grid.test.cjs` | TypeScript 转译真实 `.ts` + Node `vm` 注入 Component/wx/uploadPhoto mock；读取真实 `.wxml` 做结构断言 |
| 修复前/后源码对照 | `01-diff/before-photo-grid.*`、`01-diff/after-photo-grid.*`、`01-diff/photo-grid.patch` | 唯一业务差异 2 文件 3+/2- |
| 49 项不变量报告 | `02-tests/INVARIANTS-RECHECK.md`、`02-tests/INVARIANTS-RECHECK.log` | PASS=49 FAIL=0，退出码 0 |
| TypeScript（skipLibCheck） | `03-verification/logs/TYPECHECK-RECHECK-SKIPLIBCHECK.log` | 空输出，退出码 0 |
| TypeScript（全量） | `03-verification/logs/TYPECHECK-RECHECK-FULL.log` | 退出码 2，仅基线既有 `typings/types/wx/lib.wx.app.d.ts(265,57) TS2344` |
| 开发者工具打开/自动端口 | `03-verification/logs/DEVTOOLS-OPEN-RECHECK.log`、`DEVTOOLS-COMPILE-AUTO-RECHECK.log`、`03-verification/COMPILE-RECHECK.md` | `cli open` 成功；`auto` 返回 autoPort 9420；手动“普通编译”后模拟器加载 `pages/login/login` |
| 模拟器 photo-grid 集成验证 | `03-verification/logs/SIMULATOR-PHOTOGRID-RECHECK.log`、`02-tests/SIMULATOR-VERIFY.json`、`04-screenshots/after-fix/*.png` | `SUMMARY total=27 passed=27 failed=0`，退出码 0；D-14/D-15 SKIP（无 max=1 网格） |
| 四类样板回归 | `03-verification/logs/REGRESSION-4PAGES-RECHECK.log`、`04-screenshots/regression/*.png` | 11 张截图，退出码 0 |
| 原始 D 盘目录保护 | `03-verification/logs/ORIGINAL-PROTECTION-RECHECK.log` | 157/157 SHA256 一致，0 diff / 0 missing / 0 extra，RESULT: PASS |

注：模拟器运行使用运行时 mock（会话/请求/图片下载/选择器/上传）与合成占位图，仅用于模拟器验证与截图；真机测试 NOT_RUN。
