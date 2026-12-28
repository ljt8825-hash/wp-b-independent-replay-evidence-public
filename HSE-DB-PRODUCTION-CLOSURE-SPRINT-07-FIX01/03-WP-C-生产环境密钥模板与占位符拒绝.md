# WP-C（Sprint-07-FIX01）· 生产环境密钥模板与占位符拒绝校验

**工作线状态：`PASS`（模板/配置/启动校验代码与单元测试通过；真实 Docker compose 运行仍受 Docker 环境缺失 `EXTERNAL_BLOCKED`，未写入任何真实密钥）**

## 1. 基线问题

- 基线 `deploy/.env.production.example` 使用非空占位符（`__REQUIRED_STRONG_DB_PASSWORD__` 等）。Compose `${VAR:?}` 只拒绝“未设置/空字符串”，占位符非空可直接通过插值并启动，存在用示例占位值启动生产容器的风险。
- `POSTGRES_PASSWORD`（`hse-db`）与 `DB_PASSWORD`（API/Worker/backup）是两套独立变量，模板/部署中需人工保持两值一致，容易配置不一致。

## 2. 修复内容（对照见 `evidence/wp-c/before-after.diff`、`evidence/wp-b/before-after.diff`）

### 2.1 模板初始值留空（`deploy/.env.production.example`）

- `POSTGRES_PASSWORD=`、`JWT_SECRET=`、`JWT_REFRESH_SECRET=` 初始值全部留空；
- 不再单独定义 `DB_PASSWORD`（由 compose 统一从 `POSTGRES_PASSWORD` 注入 API/Worker 的 `DB_PASSWORD` 与备份 `PGPASSWORD`）；
- 模板说明不得保留示例占位标记、不得写入真实密钥；模板全文不含 `__REQUIRED_`。

### 2.2 数据库密码统一单一来源（`deploy/docker-compose.production.yml`）

- `x-backend-env.DB_PASSWORD: ${POSTGRES_PASSWORD:?…}`（API 与 Worker 共用同一 anchor，同值）；
- `hse-db.environment`：`POSTGRES_PASSWORD=${POSTGRES_PASSWORD:?…}`；
- `backup.environment`：`PGPASSWORD=${POSTGRES_PASSWORD:?…}`；
- 移除所有 `${DB_PASSWORD:?}` / `${DB_PASSWORD:-}` 独立插值，四个使用点全部来自同一 `POSTGRES_PASSWORD`，避免两个值不一致。

### 2.3 启动校验拒绝未设置/空字符串/占位符/密码不一致

新增 `server/utils/productionEnvGuard.js`（纯函数，不记录/输出密钥明文，仅输出变量名与原因码）：

- 必须项：`JWT_SECRET`、`JWT_REFRESH_SECRET`、`DB_PASSWORD`；若提供 `POSTGRES_PASSWORD` 也校验；
- 未设置 → `MISSING`；空字符串/纯空白 → `EMPTY`；包含 `__REQUIRED_` → `PLACEHOLDER`；
- `POSTGRES_PASSWORD` 与 `DB_PASSWORD` 同时为合法非空值但字符串不同 → `PASSWORD_MISMATCH`；
- 合法强随机值 → `ok: true`。

接入点：
1. **API 启动** `server/utils/validateEnv.js`：启动 `validateEnv()` 先执行强制密钥校验，任何 `MISSING/EMPTY/PLACEHOLDER/PASSWORD_MISMATCH` 打印原因码后 `process.exit(1)`，不启动；
2. **Outbox Worker 生产启动** `server/scripts/run-outbox-worker.cjs`：`env.NODE_ENV === 'production'` 时在创建 PG Pool/Worker 前执行校验，不合法即 `errorLog`（只输出变量名:原因码）并 `exitFn(1)`，不会写入任何数据；开发/测试环境保留本地 trust 行为。

### 2.4 真实 `.env.production` 不入库

- 根 `.gitignore` 既有 `.env.production` 规则继续生效；测试验证 `git check-ignore .env.production` 返回 0 且 `git ls-files --error-unmatch .env.production` 非 0（未被跟踪）；
- `deploy/.env.production.example` 未被忽略且已纳入版本控制（模板只有空值，无真实密钥）。

## 3. 测试结果

### 3.1 WP-C 专项 Jest（最终候选 clean-checkout；11/11 PASS）

- 命令：`node node_modules/jest/bin/jest.js --runInBand --ci --no-cache --config jest.config.js __tests__/sprint07-fix01-production-env-guard.unit.test.js --json --outputFile=...`
- 证据：`evidence/wp-c/production-env-guard-jest.json`、`.log`（exit 0，1 suite / 11 tests 全通过）。

| # | 测试项 | 结果 |
| --- | --- | --- |
| 1 | 合法强随机密钥配置通过 | PASS |
| 2 | 环境变量未设置 → 拒绝（JWT/JWT_REFRESH/DB_PASSWORD 均 `MISSING`） | PASS |
| 3 | 环境变量为空字符串 → 拒绝（`EMPTY`） | PASS |
| 4 | 仍为示例占位符（包含 `__REQUIRED_`）→ 全部拒绝（`PLACEHOLDER`） | PASS |
| 5 | 两个数据库密码不一致 → 拒绝（`PASSWORD_MISMATCH`） | PASS |
| 6 | 错误结果不泄露真实密钥明文 | PASS |
| 7 | `validateEnv` 启动校验：未设置/空值/占位符子进程均 exit 1；占位符明文不出现在输出 | PASS |
| 8 | Worker 生产启动：空/占位符/密码不一致在创建连接前 exit 1 | PASS |
| 9 | 模板强制项留空、无 `__REQUIRED_`、不单独定义 `DB_PASSWORD` | PASS |
| 10 | compose 中 API/Worker/备份/DB 密码统一取自 `POSTGRES_PASSWORD`，无独立 `DB_PASSWORD` 插值 | PASS |
| 11 | 真实 `.env.production` 被 Git 忽略且未跟踪；模板未忽略且已跟踪 | PASS |

### 3.2 Docker/密钥静态校验合并脚本（最终候选 clean-checkout；38/38 PASS）

- 脚本 `evidence/scripts/wp-b-docker-check.cjs`，证据 `evidence/wp-b/docker-worker-healthcheck-check.json` / `.log`；其中 C01-C18 为 WP-C 相关：
  - 模板留空、无独立 DB_PASSWORD、无 `__REQUIRED_`；
  - compose 单源密码（API/Worker/DB/backup 四处一致）；
  - 密钥校验 6 项（未设置/空/占位符/不一致/合法/模板空值）；
  - compose 静态插值模拟：未设置/空字符串失败、合法通过、占位符由应用校验拒绝（不依赖 `:?`）；
  - 合法插值后 YAML 可解析且四处数据库密码值完全一致；
  - Git 忽略/跟踪状态 2 项。
- 说明：静态插值模拟与纯函数测试/单元测试不等同于真实 `docker compose config`/容器运行；真实运行仍因无 Docker 环境标 `EXTERNAL_BLOCKED`。

### 3.3 全量 Jest

- 最终候选全量 Jest：154 suites / 2665 tests 全通过（较 Sprint-07 基线 153/2654 新增 1 suite / 11 tests，即本 WP-C 新测试文件；新增失败 0）。

## 4. 约束与结论

- 仓库与证据包未写入任何真实密钥；测试仅使用合成字符串。
- 未执行生产启动/部署；真实 `.env.production` 未创建、未读取、未上传。
- 代码层已满足：缺少密码、密码为空、密码为占位符、JWT 密钥为空、JWT 密钥为占位符、两数据库密码不一致均拒绝启动；合法强随机密钥配置通过。