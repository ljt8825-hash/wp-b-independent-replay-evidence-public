# WP-C：生产密钥校验一致性与只读审计报告

## 1. 审计范围与结论

本次 WP-C 以只读审计和必要的小范围注释修正为主，未扩大环境变量或认证体系重构，未新增密码强度/熵阈值，未输出任何真实密钥明文。

**核心结论：** 当前生产密钥校验实现会拒绝“环境变量未设置、空字符串或纯空白、仍包含 `__REQUIRED_` 的示例占位符、`POSTGRES_PASSWORD` 与 `DB_PASSWORD` 同时合法但不一致”；**该实现不计算密码熵、不评分、不校验最终字符随机性，不能仅凭上述规则证明密钥具有足够强随机性**。因此本报告和交付材料均不将“拒绝占位符”表述为“已经验证强随机性”。

审计工具：`evidence/scripts/wp-c-consistency-audit.cjs`，在最终 clean-checkout 运行结果为 **18/18 PASS，exit 0**；证据 `evidence/wp-c/wp-c-consistency-audit.json`、`wp-c-consistency-audit.log`。

## 2. 生产启动入口覆盖检查

| 入口 | 实际启动路径 | 密钥校验位置与行为 |
| --- | --- | --- |
| Express API（Docker） | `deploy/Dockerfile.backend` CMD `node app.js`；`package.json start = node app.js` | `server/app.js` 在模块顶层、创建 Express app/监听之前调用 `validateEnv()`；`validateEnv` require `./productionEnvGuard`，首先调用 `validateProductionSecrets(process.env)`，不合法 `process.exit(1)`；`server/routes/auth.js` 也调用 `validateEnv()` |
| Outbox Worker（Docker Compose） | `hse-outbox-worker` command `["node","scripts/run-outbox-worker.cjs"]`，`NODE_ENV=production`（来自共享 `x-backend-env` anchor） | `scripts/run-outbox-worker.cjs` 在 `NODE_ENV === 'production'` 时，先于 `dbPool = createOwnPool(env)` 与 `createConfiguredOutboxWorker(...)` 调用 `validateProductionSecrets(env)`，失败 `exitFn(1)` 并 return；不创建数据库连接 |
| API 进程内可选 Outbox | `server/app.js` 运行时启动逻辑 | 位于顶层 `validateEnv()` 之后，不绕过生产密钥校验 |
| `serve-frontend.cjs` | 静态托管/反向代理 | 不加载 `JWT_SECRET`/`DB_PASSWORD`，不属于业务 API/Worker 启动入口 |

结论：API 与 Outbox Worker 全部生产启动入口均已纳入 `validateProductionSecrets` 校验；API 进程内 Outbox 不会绕过。非 production 环境不做强密钥校验是 FIX01 既有设计边界（本地/dev trust 保留），本轮未改变。

## 3. Compose 配置与密码单一来源

检查 `deploy/docker-compose.production.yml`：

- `x-backend-env` 中 `DB_PASSWORD: ${POSTGRES_PASSWORD:?…}`；
- `hse-db.environment.POSTGRES_PASSWORD` 取自同一 `${POSTGRES_PASSWORD:?…}`；
- backup 服务 `PGPASSWORD` 取自同一 `${POSTGRES_PASSWORD:?…}`；
- 不存在 `${DB_PASSWORD:?}` 或 `${DB_PASSWORD:-}` 形式的独立必填/默认插值来源；
- API 与 Worker 共享同一 `x-backend-env` anchor 与同一 `env_file`（`../.env.production`），`environment` 中同名键覆盖 `env_file` 同名值；
- 静态插值检查确认：未设置/空字符串 `POSTGRES_PASSWORD` 时 Compose 必填插值失败；合法值下四处（API、Worker、DB、backup）数据库密码完全一致。

## 4. 环境变量模板检查

检查 `deploy/.env.production.example`：

- `POSTGRES_PASSWORD=`、`JWT_SECRET=`、`JWT_REFRESH_SECRET=` 三个强制密钥初始值为空；
- 不单独定义 `DB_PASSWORD`；
- 全文不含 `__REQUIRED_` 占位符；
- 模板注释明确要求配置强密钥、不得为空或使用占位符，同时不声称校验随机性；
- 真实 `.env.production` 被 Git 忽略且未被跟踪；候选仓库只有示例模板，不含真实 `.env.production`（检查 `deploy/.env.production` 与仓库根 `.env.production` 均不存在）。

## 5. 校验规则与实际覆盖测试

`server/utils/productionEnvGuard.js` 的 `validateProductionSecrets(env)` 行为：

| 场景 | 结果码/行为 |
| --- | --- |
| `POSTGRES_PASSWORD` / `JWT_SECRET` / `JWT_REFRESH_SECRET` 未设置 | `MISSING`，拒绝 |
| 值为空字符串或纯空白 | `EMPTY`，拒绝 |
| 值包含 `__REQUIRED_` 占位符 | `PLACEHOLDER`，拒绝 |
| `POSTGRES_PASSWORD` 与 `DB_PASSWORD` 同时合法但不相等 | `PASSWORD_MISMATCH`，拒绝 |
| `DB_PASSWORD` 未设置而 `POSTGRES_PASSWORD` 合法 | 按单一来源回退到 `POSTGRES_PASSWORD`（Compose 中二者同源） |
| 合法配置（缺失/空/占位符/不一致均不触发） | 返回 ok |
| 短合成值如 `{JWT_SECRET:'a',JWT_REFRESH_SECRET:'b',DB_PASSWORD:'c'}` | **也会返回 ok**；证明不是熵/随机性校验器 |
| 错误信息与结果 | 只含变量名与原因码，不回显任何密钥值明文 |

补充：`validateEnv` 对 JWT 另有 `validateSecretStrength`，仅对已知弱默认值/长度不足 32 做 `console.warn`（不阻断）；`DB_PASSWORD` 无独立强度阈值。

### 5.1 单元测试结果

证据：`evidence/final/wp-c-and-t3-jest.json`、`wp-c-and-t3-jest.log`（与 T3 测试合并运行，2 suites / 33 tests PASS，exit 0；其中生产密钥套件 11 用例全部通过）：

1. 合法强随机密钥配置通过校验；
2. 环境变量未设置：拒绝（MISSING）；
3. 环境变量为空字符串：拒绝（EMPTY）；
4. 仍是示例占位符（包含 `__REQUIRED_`）：全部拒绝（PLACEHOLDER）；
5. 两个数据库密码不一致：拒绝（PASSWORD_MISMATCH）；
6. 校验错误信息/结果不包含真实密钥明文；
7. `validateEnv` 启动校验：占位符/空值/未设置时进程 `exit 1` 且不打印密钥值；
8. Worker 生产启动：空/占位符/密码不一致在创建连接前即拒绝（exit 1），合法配置不在此处被拒绝；
9. 生产模板：强制密钥初始值留空、无 `__REQUIRED_` 占位符、不单独定义 `DB_PASSWORD`；
10. 生产 Compose：API/Worker/备份/DB 的数据库密码统一取自 `POSTGRES_PASSWORD`，无独立 `DB_PASSWORD` 必填占位；
11. 真实 `.env.production` 不会被 Git 跟踪/匹配忽略规则；示例模板保持可跟踪。

## 6. 一致性审计 18 项结果（C01–C18）

| ID | 审计项 | 结果 |
| --- | --- | --- |
| C01 | API 生产入口：Dockerfile CMD=`node app.js` 且 package.json start=`node app.js` | PASS |
| C02 | API `app.js` 在模块顶层、创建 Express app/监听前调用 `validateEnv()` | PASS |
| C03 | API `validateEnv` 先调用 `validateProductionSecrets(process.env)`，不合法立即 `process.exit(1)` | PASS |
| C04 | Worker 生产入口：compose command=`node scripts/run-outbox-worker.cjs` 且 `NODE_ENV=production` | PASS |
| C05 | Worker 脚本在生产模式、创建 Pool/Worker 之前调用校验并 exit 1 | PASS |
| C06 | API 进程内 Outbox 位于顶层 validateEnv 之后，不绕过校验 | PASS |
| C07 | API 启动入口无遗漏：server 非测试代码 `listen` 仅 `app.js` 与 `serve-frontend.cjs`；后者不加载 DB/JWT 密钥 | PASS |
| C08 | 缺失/空值/占位符（含纯空白）均拒绝 | PASS |
| C09 | 两个数据库密码同时合法但不同 → PASSWORD_MISMATCH | PASS |
| C10 | 校验实现不计算熵/强度/随机性；短合成值可返回 ok（证明不是随机性校验） | PASS |
| C11 | 错误信息不包含密钥明文（仅 key/code/message，不拼值） | PASS |
| C12 | `validateEnv` 仅 JWT 弱默认/长度告警（不阻断），DB_PASSWORD 无独立强度阈值；报告不得把占位符拒绝称为强随机性验证 | PASS |
| C13 | Compose `DB_PASSWORD` 与 `POSTGRES_PASSWORD` 真正同源 | PASS |
| C14 | Compose `hse-db` 的 `POSTGRES_PASSWORD` 与 backup `PGPASSWORD` 同源 | PASS |
| C15 | Compose 注释引用现行 `server/utils/productionEnvGuard.js`，不再引用不存在的 `productionSecrets.js` | PASS |
| C16 | 模板强制密钥初始留空、无 `DB_PASSWORD`、无 `__REQUIRED_`、注释不声称验证随机性 | PASS |
| C17 | 真实 `.env.production` 被 Git 忽略且未被跟踪 | PASS |
| C18 | 候选仓库不含真实 `.env.production`，只有示例模板 | PASS |

## 7. 小范围修正清单

| 文件 | 修正 |
| --- | --- |
| `deploy/docker-compose.production.yml` | 注释旧引用 `server/utils/productionSecrets.js` 改为现行 `server/utils/productionEnvGuard.js`，并注明“只拒绝缺失/空串/占位符/密码不一致，不评估熵值” |
| `server/utils/productionEnvGuard.js` | 模块头部补充边界说明：只做缺失/空值/占位符/两库密码一致校验，不计算熵、不评分、不声称验证强随机性、不自行设定未评审阈值 |
| `server/utils/validateEnv.js` | 注释同步说明不评估熵/不证明强随机性，与 guard 行为一致 |

全仓 `productionSecrets` 引用已归零（仅保留历史注释修正后的现行文件名）。本轮未改动 `validateProductionSecrets` 的运行逻辑、未新增阈值或兼容范围。

## 8. 关于随机性强化的处理

任务明确要求“如果要增加随机性校验，必须先明确安全策略、兼容范围和测试依据，不得自行编造密码强度阈值”。本轮没有获得经评审的安全策略、兼容范围和阈值依据，因此**未新增随机性校验**。建议在正式生产准入前，由安全责任方明确以下事项后再单独立项：最小熵/长度策略、字符集要求、是否允许现有部署密钥兼容、密钥生成与轮换流程、失败告警与审计要求；本轮风险清单已将其列为外部审批/后续项，不把现状误报为已具备强随机性保证。