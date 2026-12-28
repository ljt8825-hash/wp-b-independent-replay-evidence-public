# WP-B：6 个归档脚本 JWT_SECRET fail-closed 修复

## 结论

- 状态：`PASS`（本地代码修复 + 25 项单测/执行路径测试通过；未修改任何生产密钥）。
- 分支：`sprint07-fix04/wp-b`
- 提交：`0b3d557feb556d65fca417af43fa769fee48f92a`（Tree `f9766ccbebc7d9e28aa782c5a1f04d14d096bb05`，Parent `f36962902c336a5821af90995058b80a94b1e6a0`）。

## 修复清单（6 个文件）

| 文件（`server/scripts/_archive/`） | 修复 |
|---|---|
| `_r6_cmp_api_sql.js` | 顶部增加 `requireJwtSecret()`；并修正 `require('../../config/db')` 路径使脚本可实际加载执行 |
| `_r6_confirm_api.js` | 顶部增加 `requireJwtSecret()` |
| `_r6_gen_token.js` | 顶部增加 `requireJwtSecret()` |
| `_r6_probe_api.js` | 顶部增加 `requireJwtSecret()` |
| `_r6_probe_bc.js` | 顶部增加 `requireJwtSecret()` |
| `_r6_upload_api.js` | 顶部增加 `requireJwtSecret()` |

修复方式：统一从 `process.env.JWT_SECRET` 读取并赋值；缺失、空字符串、纯空白、占位符（匹配 `/__REQUIRED_|please_change_this|change[-_]?me|placeholder|^<.*>$/i`）时 fail-closed 直接抛出/退出，不进入业务逻辑、不建立 DB 连接；guard 位于 DB require 之前。错误信息、日志和报告中均不输出密钥内容，未恢复任何硬编码密钥。

## 测试证据

- Jest：`server/__tests__/sprint07-fix04-archive-jwt.unit.test.js`
  - 覆盖：6 文件守卫存在与 fail-closed（缺失/空串/空白/占位符）、有效密钥放行、执行路径（含 `_r6_upload_api.js` 用 preload fixture 注入同目录输入 xlsx 的测试替身）。
  - 结果：`evidence/wp-b/archive-jwt-jest.json` / `.log` / `.exit.txt`：**1 suite / 25 tests passed，exit=0**（另在 WP-A 组装的 `evidence/final/full-jest.*` 中随全量 Jest 复验）。
- 调用链审计：`evidence/wp-b/archive-caller-audit.txt`——除新增测试文件外，未发现这些归档脚本被其他脚本、任务或运维流程调用（无活跃调用方）。
- Git 历史：`evidence/wp-b/archive-git-history.txt`、`archive-secret-exposure-assessment.json`：
  - 历史提交 `31975ef` 中 6 文件均存在硬编码密钥赋值；
  - 基线 `f369629` 已移除了字面量，但错误地写成未赋值变量引用（`process.env.JWT_SECRET; if (!JWT_SECRET)`），导致引用错误/无法 fail-closed；
  - 未在日志/报告中输出任何密钥明文。

## 生产只读暴露影响评估

- 通过 SSH 只读核对腾讯云 `/opt/hse-readonly`：6 文件存在，但均**无** `JWT_SECRET` 引用/硬编码字面量/守卫（哈希与本地不同；详见 `evidence/wp-d/tencent-readonly-wp-b-exposure.log`）。
- 生产只读 Git 镜像历史只有 1 个提交，且不含字面量；因此未发现该硬编码密钥曾真实进入生产运行环境的证据（`archive-secret-exposure-assessment.json`）。
- **轮换清单（不擅自执行）**：若历史字面量曾与环境中的真实 `JWT_SECRET` 匹配，或曾被用于任何签发/验证 token 的环境，应将对应环境 JWT_SECRET 视为已暴露并纳入轮换：吊销旧 token、更新服务端 env、验证新旧切换。本轮未修改生产密钥。

## 运行前提与风险

- `_r6_upload_api.js` 真实执行依赖同目录 `_r6_backfill_zhangzhonghua.xlsx` 输入文件（仓库中缺失）；脚本现在能在正确配置 JWT_SECRET 时运行，但该文件缺失时会在文件读取阶段失败。测试仅用 fixture 覆盖执行路径，不伪造真实上传。
- 其余脚本运行还依赖各自原有环境变量/DB 配置，本轮不改变其业务行为。