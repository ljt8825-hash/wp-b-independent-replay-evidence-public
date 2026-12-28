# WP-I：安全、备份与生产门禁报告

## 一、生产密钥校验一致性与边界

运行 FIX02 提供的只读一致性审计脚本（静态 + 纯函数，不输出真实密钥、不连接数据库）：`evidence/wp-c/wp-c-consistency-audit.json`、`wp-c-consistency-audit.log`。

- 结果：**18/18 PASS，exit 0**。
- 已确认实现语义：
  1. API 入口 `server/app.js` 在创建 Express app/监听前调用 `validateEnv()`；`validateEnv` 首先调用 `validateProductionSecrets(process.env)`，不合法立即 `process.exit(1)`。
  2. Worker 生产入口 `server/scripts/run-outbox-worker.cjs` 在 `NODE_ENV=production`、创建 Pool/Worker 之前调用 `validateProductionSecrets(env)` 并 `exitFn(1)`。
  3. 校验拒绝：缺失 `MISSING`、空值/纯空白 `EMPTY`、`__REQUIRED_`/示例占位符 `PLACEHOLDER`；同时提供 `POSTGRES_PASSWORD` 与 `DB_PASSWORD` 且不一致时 `PASSWORD_MISMATCH`。
  4. **校验不计算熵/强度/随机性**：guard 模块无 entropy/strength/score/randomBytes 评判逻辑；仅占位符/空值规则通过即可返回 ok。`validateEnv` 中 JWT 长度/默认示例值仅为 `console.warn`，不阻断。
  5. 错误信息只返回 key/code/message，不包含密钥值明文。
- 表述约束：**不得把“拒绝占位符/空值”表述为“已经验证强随机性”**；本轮未自行编造密码强度阈值，也未扩大环境变量/认证体系重构。
- Compose/模板：
  - `deploy/docker-compose.production.yml` 中 `DB_PASSWORD: ${POSTGRES_PASSWORD:?...}`，POSTGRES_PASSWORD 与 DB_PASSWORD 真正同源；hse-db 与 backup 的 PGPASSWORD 同样来自 `${POSTGRES_PASSWORD:?...}`；
  - `deploy/.env.production.example` 中 POSTGRES_PASSWORD/JWT_SECRET/JWT_REFRESH_SECRET 初始留空、无 DB_PASSWORD、无 `__REQUIRED_`；不包含真实 `deploy/.env.production`。
  - 静态项 C10 的脚本文本名为“合法强随机密钥配置通过”，仅指合成短值通过占位符规则；按上述实现语义，不将其解读为随机性验证。
- 真实密钥：本轮未读取 `/etc/h5-mobile/h5-mobile.env`，未输出任何真实密钥明文。

## 二、仓库硬编码密钥清理

- 发现并清理 6 个归档脚本（`server/scripts/_archive/_r6_cmp_api_sql.js`、`_r6_confirm_api.js`、`_r6_gen_token.js`、`_r6_probe_api.js`、`_r6_probe_bc.js`、`_r6_upload_api.js`）中的 JWT 密钥字面量：改为 `process.env.JWT_SECRET`，未设置则抛错拒绝运行。
- 清理后运行自建 secret-scan（`evidence/final/secret-scan.json`）：
  - 命中 3 处，均为 `security/` 文档示例（2 处数据库 URL 示例、1 处 JWT 赋值示例），非生产可用密钥；
  - 工作树不再存在 `hse_prod_jwt_` 字面量。
- **残余风险**：旧字面量仍存在于历史 Git 提交中（未重写历史）；如该值曾用于真实环境，必须按密钥轮换流程轮换，并在单独批准后评估历史清理。见 `02-风险阻断与外部审批清单.md`。

## 三、PG 备份与恢复演练（隔离环境）

- 使用本地 PostgreSQL 17 隔离库（5433）执行 `pg_dump --format=custom --no-owner --no-privileges`，恢复到新隔离库 `test_prod_readiness_restore_20261228`：
  - `pg_dump` exit 0，`pg_restore -l` exit 0，恢复 exit 0；
  - 源/恢复库对象计数一致：18 表、293 列、70 索引、75 约束、15 外键；
  - 结构对象集合（表/列/索引名/约束名/外键定义）逐项一致；
  - `pg_get_indexdef`/`pg_get_constraintdef` 在 dump/restore 往返后存在语义等价的 cast 文本格式差异（已在 `backup-restore-compare.json` 说明），因此生产恢复验证应采用结构级对比并补充抽样数据核对，不能仅凭文本指纹。
- 证据：`evidence/wp-i/isolated-pg-backup.dump`、`pg-dump.log`、`pg-restore.log`、`restored-schema-inventory.json`、`backup-restore-compare.json`。
- 现有生产备份脚本 `deploy/backup-db.sh`、`deploy/cron-backup.sh`、`server/scripts/backup-verify.sh` 存在并纳入 Runbook；**生产备份/恢复未执行、未验证**（无生产权限/授权）。

## 四、安全与门禁其他缺口

- 生产 PG 最小权限、密钥轮换执行、操作审计/异常告警真实通道、生产数据迁移失败恢复、Outbox 积压真实监控与恢复：未做生产实测，门禁状态 `NOT_VERIFIED` / `EXTERNAL_APPROVAL_REQUIRED`。
- 数据库最小权限/附件访问控制/API 访问控制在代码与隔离测试层有覆盖，但生产账号/网络策略未验证。
- 部署/回滚方案已具备文档与脚本（`reference/PRODUCTION_READINESS_RUNBOOK.md`），但受无 Docker、Node 版本差异、旧 H5 直写等阻断，不能直接执行生产部署。

## 五、结论

- 本地安全一致性/归档清理/隔离备份恢复：`CODE_COMPLETE` + `ISOLATED_VALIDATION_PASS` / `PASS_WITH_GAPS`。
- 生产备份恢复、密钥轮换、监控告警、生产准入：`EXTERNAL_APPROVAL_REQUIRED` / `EXTERNAL_BLOCKED`。
- 生产门禁：`PRODUCTION_NOT_READY`。