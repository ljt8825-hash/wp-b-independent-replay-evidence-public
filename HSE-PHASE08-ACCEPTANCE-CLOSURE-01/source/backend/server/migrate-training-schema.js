#!/usr/bin/env node
/**
 * 培训业务表结构迁移 —— 独立人工命令（FIX-ACCEPTANCE-04 / B 线）
 *
 * 本脚本是「唯一允许执行培训业务表 DDL」的入口，与应用启动、普通业务请求完全分离：
 *   - 不会被 app.js / 任何 route / 任何 service 自动调用；
 *   - 必须由人工显式执行并同时满足三项授权（详见 services/trainingSchemaDdl.js）。
 *
 * 用法（示例为本机 dev 测试库；生产迁移需外部授权）：
 *   HSE_TRAINING_DDL_AUTHORIZATION='HSE-TRAINING-DDL-AUTHORIZED-20261204-ABCD1234' \
 *     node server/migrate-training-schema.js --confirm-schema-ddl --target-db safety_dashboard_dev
 *
 * 环境变量：
 *   HSE_TRAINING_DDL_AUTHORIZATION  必填，格式 HSE-TRAINING-DDL-AUTHORIZED-<YYYYMMDD>-<8位大写字母数字>
 *   DB_NAME / DB_HOST / DB_PORT / DB_USER / DB_PASSWORD  由 config/db 读取（本脚本不写死任何凭据）
 *
 * ⚠️ 本轮 FIX-ACCEPTANCE-04 不执行真实生产迁移、不连接生产数据库。
 *    生产 DDL 与生产数据回填继续标注：
 *    EXTERNAL_APPROVAL_REQUIRED / PRODUCTION_AUTHORIZATION_REQUIRED。
 */
'use strict';

const path = require('path');
const contract = require('./services/trainingSchemaDdl');

function argValue(name) {
  const idx = process.argv.indexOf(name);
  if (idx === -1) return null;
  const v = process.argv[idx + 1];
  return v && !v.startsWith('--') ? v : null;
}

async function main() {
  const targetDb = argValue('--target-db');
  const cli = {
    confirm: process.argv.includes('--confirm-schema-ddl'),
    targetDb,
  };

  // 硬护栏：require config/db 之前锁定目标库；首条 SQL 再断言 current_database()。
  // 目标库必须由 CLI 显式给出，且与已有 DB_NAME 一致，避免误连默认生产库。
  if (!targetDb) {
    console.error('[Migration] REJECTED: 必须显式指定 --target-db <db>（禁止使用默认库）');
    process.exit(2);
  }
  if (process.env.DB_NAME && process.env.DB_NAME !== targetDb) {
    console.error(`[Migration] REJECTED: DB_NAME(${process.env.DB_NAME}) 与 --target-db(${targetDb}) 不一致`);
    process.exit(2);
  }
  process.env.DB_NAME = targetDb;

  const { pool } = require('./config/db');
  let currentDatabase;
  const guard = await pool.query('SELECT current_database() AS db');
  currentDatabase = guard.rows[0].db;
  if (currentDatabase !== targetDb) {
    console.error(`[Migration] GUARD FAIL: current_database()=${currentDatabase} ≠ ${targetDb}`);
    await pool.end();
    process.exit(2);
  }
  console.log(`[Migration] current_database() 断言通过：${currentDatabase}`);

  try {
    const result = await contract.runTrainingSchemaMigration({
      pgPool: pool, env: process.env, cli: { ...cli, currentDatabase },
    });
    console.log(`[Migration] DONE: executed=${result.executed}/${result.statements} database=${result.database}（全部幂等）`);
  } catch (err) {
    console.error(`[Migration] REJECTED: ${err.message}`);
    if (err.reasons) err.reasons.forEach((r) => console.error(`  - ${r}`));
    console.error('[Migration] 未执行任何 DDL。');
    process.exitCode = 1;
  } finally {
    try { await pool.end(); } catch (_) { /* ignore */ }
  }
}

main().catch((err) => {
  console.error('[Migration] FATAL: ' + (err && err.message));
  process.exit(1);
});
