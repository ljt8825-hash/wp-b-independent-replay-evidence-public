# TEST-RESULTS — HSE-MINIPROGRAM-PHASE08

## 1. 测试环境

| 项目 | 值 |
|---|---|
| OS | Windows 10/11 本机（用户工作机） |
| Node | v22.23.2 |
| npm | 10.9.8 |
| PostgreSQL | psql 17.10（本机隔离实例 127.0.0.1:55439） |
| 隔离数据库 | `test_hse_phase08_mp_20270102`（新建，未改动其他库） |
| 隔离 Express | 后端伴生 worktree 启动于 `127.0.0.1:5670`，已停止 |
| 存储驱动 | `mock`（`mock-cos.local`），非真实对象存储 |
| 小程序自动化 | 微信开发者工具原生 CLI / miniprogram-automator，端口 9422（本轮受锁屏阻塞） |

## 2. 自动化结果总表

| # | 测试 | 命令（工作目录/脚本） | 退出码 | 结果 | 日志 |
|---|---|---|---|---:|---|
| 1 | 下载认证安全 + 历史边界 + 静态扫描 | `node tools/phase08-security.test.cjs <phase08-worktree> logs/download-security-results.json` | 0 | **46/46 PASS** | `logs/download-security.log` |
| 2 | 附件绑定闭环隔离集成 | `node tools/phase08-binding.test.cjs`（隔离 Express 5670） | 0 | **28/28 PASS** | `logs/attachment-binding.log` |
| 3 | 后端相关既有 Jest | 后端 worktree 5 个测试文件 | 0 | **5 suites / 80 tests PASS** | `logs/backend-related-jest.log` |
| 4 | 历史照片兼容（合成 token） | `node tools/phase08-legacy-photo.test.cjs` | 0 | **10/10 PASS** | `logs/legacy-photo.log` |
| 5 | GW-01 静态映射/安全审计 | `node tools/phase08-gw-static.cjs` | 0 | **15/15 PASS** | `logs/gateway-static.log` |
| 6 | GW-01 本地等效 Node 代理（非真实 Nginx） | `node tools/phase08-gw01-proxy-verify.cjs` | 0 | **16/16 PASS** | `logs/gateway-proxy.log` |
| 7 | PHASE07 既有 33 项契约回归 | `node tools/phase07-contract.test.cjs <phase08-worktree> logs/phase07-contract-results.json` | 0 | **33/33 PASS** | `logs/phase07-contract.log` |
| 8 | 既有 32 项隔离 API 集成 | `node tools/phase08-api-integration.cjs`（5670/隔离库/PHASE08 夹具） | 0 | **32/32 PASS** | `logs/phase08-api-integration.log`、`logs/phase08-api-integration-results.json` |
| 9 | 7 个重点页面 API 回归（38 例） | `node tools/phase08-seven-pages-api.cjs` | 0 | **31 PASS / 3 BLOCKED_EXTERNAL_DEPENDENCY / 2 OBSERVATION / 2 CONTRACT_MISMATCH（与 PHASE07 完全持平）** | `logs/seven-pages-api.log`、`logs/seven-pages-api/api-integration-results.json` |
| 10 | photo-grid FIX01/S15 单元回归 | `node tools/photo-grid.test.cjs <worktree>/miniprogram/components/photo-grid/photo-grid.ts logs/photo-grid-s15.json` | 0 | **15/15 PASS**（含 S15） | `logs/photo-grid-s15.log`、`logs/photo-grid-s15.json` |
| 11 | 范围/AppID/认证/依赖/路径静态审计 | `node tools/phase08-regression-audit.cjs` | 0 | **20/20 PASS** | `logs/static-audit.log`、`logs/static-audit.json` |
| 12 | TypeScript 跳过库检查 | `node <typescript>/bin/tsc --noEmit --skipLibCheck`（phase08 worktree） | 0 | **PASS** | `logs/tsc-skipLibCheck.log` |
| 13 | TypeScript 全量 | `node <typescript>/bin/tsc --noEmit` | 2 | 仅既有 `typings/types/wx/lib.wx.app.d.ts(265,57) TS2344`（与 PHASE07 基线一致；本轮 TS7006 已修复） | `logs/tsc-full.log` |
| 14 | 26 页渲染回归 | `node tools/phase06-render-26.cjs screenshots/phase08-render` | 1 | **NOT_RUN（阻塞）** automator `timeout waiting for automator response` | `logs/render-26.log`、`logs/render-26.retry1.log`、`logs/devtools-diagnostic.png` |
| 15 | 26 页 85 项交互回归 | `node tools/phase06-interactions-26.cjs` | — | **NOT_RUN（同上锁屏阻塞）** | 未生成结果，不冒充通过 |
| 16 | FIX01 模拟器集成回归 | `node tools/fix01-verify-9421.cjs`（端口 9422） | — | **NOT_RUN（同上锁屏阻塞）** | 未生成结果，不冒充通过 |

> #14–16 阻塞说明：尝试冷启动/重开微信开发者工具后，连接 9422 成功但调用模拟器方法超时；桌面截图 `logs/devtools-diagnostic.png` 显示 Windows 处于锁屏界面（20:38）。未将静态/PHASE07 历史结果冒充 PHASE08 本轮模拟器通过。

## 3. 与 PHASE07 基线对比（新增/修复/回归失败）

| 测试 | PHASE07 | PHASE08 | 变化 |
|---|---|---|---|
| 下载认证安全 | PHASE07 无此专项（该漏洞为 PHASE07 独立审查发现） | 46/46 PASS | **新增专项** |
| 附件绑定闭环 | 仅 activities 4 项（PHASE07 32 项 API 中 BIND-01..04） | 28/28 专项 + API BIND 仍通过 | **新增全面闭环，修复 KI-01** |
| 历史照片兼容 | 无专项（UPL-11 仅未迁移 404） | 10/10 PASS | **新增专项** |
| GW-01 | 静态 + 等效代理 12/12 | 静态 15/15 + 等效代理 16/16 | 覆盖 36 条路径与 legacy v1/冲突防护 |
| 既有 33 项契约 | 33/33 | 33/33 | 持平 |
| 既有 32 项 API 集成 | 32/32 | 32/32 | 持平（夹具适配，未放宽断言） |
| 7 重点页面 38 例 | 31 PASS/3 BLOCKED/2 OBS/2 MISMATCH | 完全相同分布 | 持平，无新增回归失败 |
| photo-grid S15 | 15/15 | 15/15 | 持平 |
| 后端相关 Jest | 未在本轮专项范围或既有 PASS | 5 suites / 80 tests PASS | 新增伴生后端验证 |
| 26 页渲染 | 26/26 | NOT_RUN | 环境阻塞（锁屏），非代码失败 |
| 85 项交互 | 85/85 | NOT_RUN | 环境阻塞（锁屏），非代码失败 |
| FIX01 模拟器 | 27/27 | NOT_RUN | 环境阻塞（锁屏），非代码失败 |
| TypeScript skipLibCheck | PASS（历史记录） | PASS | 持平 |
| TypeScript 全量 | 仅既有 lib.wx TS2344 | 仅既有 lib.wx TS2344 | 持平 |

**本轮断言总通过数（不含七页状态统计/静态审计）**：46+28+80+10+15+16+33+32+15 = **275**；静态审计 20 项另计。**本轮新增代码导致的自动化失败：0。**

## 4. 基线失败与本轮新增失败

### 基线既有（PHASE07 已存在）

- 七页回归 2 项 `CONTRACT_MISMATCH`：HFM-06 旧断言期望 `recordIds`（前端已归一化兼容），UPL-02 旧断言期望上传响应键不同（v1 新契约已实现）——PHASE07 报告中已记录为旧断言差异，非产品缺陷。
- 七页 3 项 `BLOCKED_EXTERNAL_DEPENDENCY`：旧 `/api/mobile/*` 未映射路径、hazard AI Provider 未配置、旧 upload。
- 七页 2 项 `OBSERVATION`：CFM-02、TIN-03 后端校验较宽松（前端已拦截）。
- 全量 tsc 既有 `lib.wx.app.d.ts` 类型声明错误（非本项目源码错误）。

### 本轮新增失败（已保留日志，未删改失败记录）

1. `logs/phase08-api-integration.fixture-dept-mismatch-fail.log`：适配 API 集成脚本时 PHASE08 admin 夹具部门为 `安环管理部`，脚本仍用 PHASE07 的 `安全管理部门` → 活动绑定 403；改夹具后通过。
2. `logs/phase08-api-integration.bind02-type-strict-fail.log`：BIND-02 附件 ID 严格类型比较（字符串/数字）导致断言失败；另早期一次运行还暴露 HFM-10/BIND-01 复用已绑定附件被正确拒绝（WP02 强化后旧测试输入不再合法），改为为不同业务场景上传独立 staging 附件并统一字符串比较后 32/32。
3. `logs/seven-pages-api.fixture-missing-employee-fail.log`：PHASE07 工号 `P07TEST001` 在 PHASE08 隔离库不存在（`ASSIGNEE_NOT_FOUND`/`EMPLOYEE_MAP_NOT_FOUND`）；切换为隔离库已存在的 `P08ADMIN` 夹具后与 PHASE07 基线一致。
4. `logs/photo-grid-s15.incomplete-14cases.log/.json`：首次误用无 S15 用例旧脚本副本（14/14）；改用含 S15 脚本后 15/15。
5. `logs/tsc-skipLibCheck.log` 首跑因 `options: any` 失去上下文类型产生 `request.ts(116,17) TS7006`；新增 `res: any` 并修订提交后 exit 0。

以上均为测试夹具/类型标注问题，无产品契约放宽或降低测试标准；最终日志与中间失败日志均保留。

## 5. 模拟器/外部边界声明

- 所有本地 API 测试均访问 `127.0.0.1:5670` 隔离 Express 与 `test_hse_phase08_mp_20270102` 隔离库；未访问生产域名/生产 PG/生产账号。
- Mock 存储与真实对象存储分别标记；真实对象存储 **NOT_RUN**。
- Node 等效代理不是真实 Nginx；真实 Nginx **NOT_RUN**。
- 模拟器自动化本轮 **NOT_RUN**，未用模拟器冒充真机；真实设备 **NOT_RUN**。
