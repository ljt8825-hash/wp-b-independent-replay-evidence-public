'use strict';

/**
 * W2-B21 PG 只读验证（仅 test_w2prep_b_w2b21）：
 * 不执行两份迁移 SQL 文件；仅抽取替换后的 8 条只读 SELECT COUNT INTO 统计语句在最小夹具上执行，
 * 断言执行前后所有表行数与字段快照零变化。夹具含重名员工两人以证明统计不写回。
 */
const fs = require('fs');
const path = require('path');
const { pool } = require('../config/db');

const EXPECTED_DB = 'test_w2prep_b_w2b21';
const v68Path = path.join(__dirname, '..', 'sql', 'hse_employee_master_v68_extension.sql');

function extractReadOnlyCounts() {
  const sql = fs.readFileSync(v68Path, 'utf8');
  return sql.match(/SELECT COUNT\([hap]\.id\) INTO v_l[34][\s\S]*?;/g) || [];
}

async function snapshot() {
  const tables = ['employee', 'hazards', 'accidents', 'emergency_plans', 'training_records'];
  const out = {};
  for (const t of tables) {
    const r = await pool.query(`SELECT COUNT(*)::int AS c FROM ${t}`);
    out[t] = r.rows[0].c;
  }
  const h = await pool.query('SELECT id, checker_id, fixer_id FROM hazards ORDER BY id');
  const a = await pool.query('SELECT id, handler_id FROM accidents ORDER BY id');
  const e = await pool.query('SELECT id, responsible_person_id FROM emergency_plans ORDER BY id');
  const tr = await pool.query('SELECT id, trainer_id, trainer FROM training_records ORDER BY id');
  out.rows = JSON.stringify({ h: h.rows, a: a.rows, e: e.rows, tr: tr.rows });
  return out;
}

describe('W2-B21 PG：只读统计块行数零变化', () => {
  beforeAll(async () => {
    const cur = await pool.query('SELECT current_database() AS db');
    expect(cur.rows[0].db).toBe(EXPECTED_DB);
    await pool.query(`
      DROP TABLE IF EXISTS employee, hazards, accidents, emergency_plans, training_records CASCADE;
      CREATE TABLE employee (id serial PRIMARY KEY, name text, is_deleted boolean NOT NULL DEFAULT false);
      CREATE TABLE hazards (id serial PRIMARY KEY, checker text, checker_id integer, fixer text, fixer_id integer);
      CREATE TABLE accidents (id serial PRIMARY KEY, handler text, handler_id integer);
      CREATE TABLE emergency_plans (id serial PRIMARY KEY, responsible_person text, responsible_person_id integer);
      CREATE TABLE training_records (id serial PRIMARY KEY, trainer text, trainer_id integer, is_deleted boolean NOT NULL DEFAULT false);
      INSERT INTO employee (name, is_deleted) VALUES ('张三', false), ('张三', false), ('李四', false);
      INSERT INTO hazards (checker, fixer) VALUES ('张三', '李四'), ('张三（未戴）', '张三（甲）'), ('无名', '');
      INSERT INTO accidents (handler) VALUES ('张三'), ('李四（丙）');
      INSERT INTO emergency_plans (responsible_person) VALUES ('李四'), ('张三');
      INSERT INTO training_records (trainer, trainer_id) VALUES ('张三', NULL), ('李四', NULL);
    `);
  });

  afterAll(async () => {
    try {
      await pool.query('DROP TABLE IF EXISTS employee, hazards, accidents, emergency_plans, training_records CASCADE;');
    } finally {
      await pool.end();
    }
  });

  test('抽取的 8 条只读 SELECT COUNT INTO 可执行，且表行数与字段快照完全一致', async () => {
    const stmts = extractReadOnlyCounts();
    expect(stmts).toHaveLength(8);
    const before = await snapshot();
    for (const stmt of stmts) {
      const varName = /INTO\s+(v_l[34])/.exec(stmt)[1];
      const block = `DO $$ DECLARE ${varName} integer; BEGIN ${stmt} RAISE NOTICE 'readonly count % = %', '${varName}', ${varName}; END $$;`;
      await pool.query(block);
    }
    const after = await snapshot();
    expect(after).toEqual(before);
    // 确认快照值仍为未回填态（无任何写入）
    const h = JSON.parse(after.rows).h;
    expect(h.every(r => r.checker_id === null && r.fixer_id === null)).toBe(true);
  });

  test('两份 SQL 文件本身不被执行：sprint 文件无 UPDATE 文本', () => {
    const sprint = fs.readFileSync(path.join(__dirname, '..', 'sql', 'sprint_ledger_trainer_summary_migration.sql'), 'utf8');
    expect(sprint).not.toMatch(/\bUPDATE\s+training_records\b/i);
  });
});