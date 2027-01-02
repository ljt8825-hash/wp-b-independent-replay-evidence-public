/**
 * 培训业务表结构契约（FIX-ACCEPTANCE-04 / B 线）
 *
 * 背景：FIX-ACCEPTANCE-03 之前 `trainingShared.ensureTables()` 在普通业务请求
 * 运行时隐式执行 20 条 DDL（CREATE TABLE / CREATE INDEX / ALTER TABLE ADD COLUMN，
 * 特别是 `training_records.dept_id` 的 ADD COLUMN）。这意味着一个普通 GET/POST
 * 就可能改动生产库结构，且业务请求所使用的数据库账号必须具备 DDL 权限。
 *
 * 本模块把「结构检查」与「结构迁移」彻底分离：
 *   1. assertTrainingSchemaReady() —— 只读检查（information_schema.columns），
 *      普通业务初始化唯一允许调用；缺列时抛可诊断错误，绝不执行 DDL。
 *   2. runTrainingSchemaMigration() —— 唯一允许执行 DDL 的入口，只能由独立
 *      CLI `server/migrate-training-schema.js` 在显式授权下调用。
 *
 * 授权门禁（三个条件必须同时满足，与 NODE_ENV 无关）：
 *   a) 环境变量 HSE_TRAINING_DDL_AUTHORIZATION 存在且符合严格格式；
 *   b) CLI 显式携带 --confirm-schema-ddl（人工确认，非应用启动 / 非业务请求）；
 *   c) CLI 显式携带 --target-db，且必须与 SELECT current_database() 完全一致。
 *
 * 幂等性：所有 DDL 均为 IF NOT EXISTS / ADD COLUMN IF NOT EXISTS；但重复执行
 * 仍需重新授权 —— 幂等性不是授权替代品。
 *
 * 本模块不读取、不写入任何凭据或 secret；不连接生产数据库；不自动执行。
 */

'use strict';

const AUTH_ENV = 'HSE_TRAINING_DDL_AUTHORIZATION';
/** 授权值格式：HSE-TRAINING-DDL-AUTHORIZED-<YYYYMMDD>-<8位大写字母数字> */
const AUTH_PATTERN = /^HSE-TRAINING-DDL-AUTHORIZED-\d{8}-[A-Z0-9]{8}$/;
const MIGRATION_COMMAND = 'node server/migrate-training-schema.js --confirm-schema-ddl --target-db <db>';

/** 运行必需结构：培训记录组织隔离所依赖的归属列（唯一硬性要求） */
const REQUIRED_COLUMNS = Object.freeze([
  Object.freeze({ table: 'training_records', column: 'dept_id' }),
]);

/**
 * 结构迁移 DDL 全集（逐字搬自基线 ensureTables，全部幂等）。
 * 只由 runTrainingSchemaMigration() 在显式授权后执行。
 */
const TRAINING_SCHEMA_DDL = Object.freeze([
  `CREATE TABLE IF NOT EXISTS training_attachments (
        id            BIGSERIAL PRIMARY KEY,
        record_id     BIGINT NOT NULL,
        filename      VARCHAR(255) NOT NULL,
        original_name VARCHAR(255) NOT NULL,
        file_type     VARCHAR(64) NOT NULL DEFAULT 'document',
        file_size     BIGINT NOT NULL DEFAULT 0,
        file_url      VARCHAR(512) NOT NULL,
        version       VARCHAR(32) NOT NULL DEFAULT '1.0',
        uploaded_by   VARCHAR(64),
        is_latest     BOOLEAN NOT NULL DEFAULT TRUE,
        is_deleted    BOOLEAN NOT NULL DEFAULT FALSE,
        created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at    TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )`,
  `CREATE INDEX IF NOT EXISTS idx_training_attachments_record ON training_attachments(record_id)`,
  `CREATE TABLE IF NOT EXISTS training_versions (
        id             BIGSERIAL PRIMARY KEY,
        record_id      BIGINT NOT NULL,
        version        VARCHAR(32) NOT NULL,
        change_type    VARCHAR(32) NOT NULL DEFAULT 'update',
        change_summary TEXT,
        changed_by     VARCHAR(64),
        created_at     TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )`,
  `CREATE INDEX IF NOT EXISTS idx_training_versions_record ON training_versions(record_id)`,
  `ALTER TABLE IF EXISTS training_records ADD COLUMN IF NOT EXISTS employee_id BIGINT`,
  `ALTER TABLE IF EXISTS training_records ADD COLUMN IF NOT EXISTS trainer_id BIGINT`,
  `ALTER TABLE IF EXISTS training_records ADD COLUMN IF NOT EXISTS training_plan_id BIGINT`,
  `CREATE INDEX IF NOT EXISTS idx_training_records_plan ON training_records(training_plan_id)`,
  `CREATE INDEX IF NOT EXISTS idx_training_records_employee ON training_records(employee_id)`,
  `ALTER TABLE IF EXISTS training_records ADD COLUMN IF NOT EXISTS dept_id BIGINT`,
  `CREATE INDEX IF NOT EXISTS idx_training_records_dept_id ON training_records(dept_id)`,
  `CREATE TABLE IF NOT EXISTS training_requirements (
        id BIGSERIAL PRIMARY KEY,
        position_id BIGINT NOT NULL,
        position_name VARCHAR(128) NOT NULL,
        training_name VARCHAR(255) NOT NULL,
        training_cycle VARCHAR(32) NOT NULL,
        is_required BOOLEAN NOT NULL DEFAULT TRUE,
        duration_minutes INT NOT NULL DEFAULT 60,
        remark TEXT,
        is_deleted BOOLEAN NOT NULL DEFAULT FALSE,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )`,
  `CREATE INDEX IF NOT EXISTS idx_training_requirements_position ON training_requirements(position_id)`,
  `CREATE TABLE IF NOT EXISTS training_plans (
        id BIGSERIAL PRIMARY KEY,
        title VARCHAR(255) NOT NULL,
        plan_type VARCHAR(32) NOT NULL DEFAULT 'annual',
        training_type VARCHAR(64) NOT NULL,
        target_audience VARCHAR(255),
        trainer_name VARCHAR(64),
        trainer_id BIGINT,
        planned_attendees INT DEFAULT 0,
        actual_attendees INT DEFAULT 0,
        start_date DATE NOT NULL,
        end_date DATE NOT NULL,
        location VARCHAR(255),
        duration_hours DECIMAL(5,1) DEFAULT 4,
        content TEXT,
        exam_required BOOLEAN DEFAULT FALSE,
        pass_score INT DEFAULT 60,
        status VARCHAR(32) DEFAULT 'draft',
        remark TEXT,
        is_deleted BOOLEAN NOT NULL DEFAULT FALSE,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )`,
  `CREATE INDEX IF NOT EXISTS idx_training_plans_status ON training_plans(status)`,
  `CREATE INDEX IF NOT EXISTS idx_training_plans_plan_type ON training_plans(plan_type)`,
  `ALTER TABLE training_plans ADD COLUMN IF NOT EXISTS training_time VARCHAR(255)`,
  `ALTER TABLE training_plans ADD COLUMN IF NOT EXISTS responsible_dept VARCHAR(255)`,
  `CREATE TABLE IF NOT EXISTS hse_training_ledger_monthly (
        id SERIAL PRIMARY KEY,
        trainer_id INT,
        trainer_name TEXT NOT NULL,
        month CHAR(7) NOT NULL,
        expected_count INT NOT NULL DEFAULT 0,
        actual_count INT NOT NULL DEFAULT 0,
        missing_count INT NOT NULL DEFAULT 0,
        incomplete_count INT NOT NULL DEFAULT 0,
        source TEXT DEFAULT 'excel-import',
        created_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP,
        updated_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP,
        UNIQUE (trainer_id, month)
      )`,
  `CREATE INDEX IF NOT EXISTS idx_hse_training_ledger_monthly_month ON hse_training_ledger_monthly(month)`,
]);

class TrainingSchemaNotReadyError extends Error {
  constructor(message) {
    super(message);
    this.name = 'TrainingSchemaNotReadyError';
    this.statusCode = 503;
    this.code = -1;
  }
}

class TrainingDdlNotAuthorizedError extends Error {
  constructor(message, reasons = []) {
    super(message);
    this.name = 'TrainingDdlNotAuthorizedError';
    this.statusCode = 403;
    this.code = -1;
    this.reasons = reasons;
  }
}

/** 进程内缓存：只在检查成功后置位；失败不缓存，避免一次抖动永久降级 */
let schemaReady = false;

/**
 * 普通业务初始化唯一允许的结构检查（只读，零 DDL）。
 * @param {{query: Function}} pgPool
 * @returns {Promise<{ready: boolean, checked: boolean}>}
 * @throws {TrainingSchemaNotReadyError} 缺列 / 无法确认结构（明确可诊断错误）
 */
async function assertTrainingSchemaReady(pgPool) {
  if (schemaReady) return { ready: true, checked: false };
  const { table, column } = REQUIRED_COLUMNS[0];
  let rows;
  try {
    const r = await pgPool.query(
      `SELECT column_name
         FROM information_schema.columns
        WHERE table_schema = ANY (current_schemas(false))
          AND table_name = $1 AND column_name = $2`,
      [table, column]
    );
    rows = r && r.rows;
  } catch (err) {
    throw new TrainingSchemaNotReadyError(
      `培训业务表结构检查失败（无法读取 information_schema.columns）：${err && err.message}。` +
      `普通业务请求禁止自动执行 DDL；请执行独立迁移命令：${MIGRATION_COMMAND}`
    );
  }
  if (!rows || rows.length === 0) {
    throw new TrainingSchemaNotReadyError(
      `培训业务表结构未就绪：${table}.${column} 缺失。普通业务请求禁止自动执行 DDL（` +
      `ALTER TABLE ADD COLUMN / CREATE INDEX / CREATE TABLE）；请由获授权人员执行独立迁移命令：${MIGRATION_COMMAND}。` +
      `生产环境：EXTERNAL_APPROVAL_REQUIRED / PRODUCTION_AUTHORIZATION_REQUIRED。`
    );
  }
  schemaReady = true;
  return { ready: true, checked: true };
}

/**
 * 独立迁移授权校验（纯函数，便于单测）。不使用 NODE_ENV 作为生产判据。
 * @returns {{ok: boolean, reasons: string[]}}
 */
function checkMigrationAuthorization({ env = process.env, cli = {}, currentDatabase = null } = {}) {
  const reasons = [];
  if (!cli.confirm) reasons.push('缺少 --confirm-schema-ddl 显式人工确认');
  const token = env && env[AUTH_ENV];
  if (token === undefined || token === null || token === '') {
    reasons.push(`${AUTH_ENV} 缺失`);
  } else if (!AUTH_PATTERN.test(String(token))) {
    reasons.push(`${AUTH_ENV} 格式不合法（须匹配 ${AUTH_PATTERN}）`);
  }
  if (!cli.targetDb) {
    reasons.push('缺少 --target-db 显式目标库');
  } else if (currentDatabase && String(cli.targetDb) !== String(currentDatabase)) {
    reasons.push(`--target-db 与 current_database() 不一致（${cli.targetDb} ≠ ${currentDatabase}）`);
  }
  return { ok: reasons.length === 0, reasons };
}

/**
 * 唯一允许执行培训业务表 DDL 的入口。
 * 未授权 / 变量缺失 / 值格式错误 / 目标库不一致 → 抛出，DDL 执行次数 = 0。
 * @returns {Promise<{executed: number, statements: number, database: string}>}
 */
async function runTrainingSchemaMigration({ pgPool, env = process.env, cli = {}, logger = console } = {}) {
  if (!pgPool || typeof pgPool.query !== 'function') {
    throw new TrainingDdlNotAuthorizedError('未提供可用数据库连接池，已拒绝迁移', ['POOL_MISSING']);
  }
  const currentDatabase = cli.currentDatabase;
  if (!currentDatabase) {
    throw new TrainingDdlNotAuthorizedError('未确认 current_database()，已拒绝迁移', ['CURRENT_DB_UNVERIFIED']);
  }
  const auth = checkMigrationAuthorization({ env, cli, currentDatabase });
  if (!auth.ok) {
    throw new TrainingDdlNotAuthorizedError(
      `培训业务表 DDL 未获授权，已拒绝执行（0 条 DDL）：${auth.reasons.join('；')}`, auth.reasons);
  }
  let executed = 0;
  for (const sql of TRAINING_SCHEMA_DDL) {
    await pgPool.query(sql);
    executed += 1;
  }
  if (logger && typeof logger.log === 'function') {
    logger.log(`[TrainingSchemaMigration] 已执行 ${executed} 条幂等 DDL，目标库=${currentDatabase}`);
  }
  return { executed, statements: TRAINING_SCHEMA_DDL.length, database: currentDatabase };
}

/** 仅测试使用：清除「结构已就绪」缓存 */
function __resetForTest() { schemaReady = false; }

module.exports = {
  AUTH_ENV,
  AUTH_PATTERN,
  MIGRATION_COMMAND,
  REQUIRED_COLUMNS,
  TRAINING_SCHEMA_DDL,
  TrainingSchemaNotReadyError,
  TrainingDdlNotAuthorizedError,
  assertTrainingSchemaReady,
  checkMigrationAuthorization,
  runTrainingSchemaMigration,
  __resetForTest,
};
