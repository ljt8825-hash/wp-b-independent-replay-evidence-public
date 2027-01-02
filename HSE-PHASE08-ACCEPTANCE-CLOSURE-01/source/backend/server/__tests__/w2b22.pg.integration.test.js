'use strict';

/**
 * W2-B22 PG 集成测试（仅 test_w2prep_b_w2b22）：
 * 通过 child_process.execFileSync 调用 4 个真实脚本入口（强制只读），
 * 断言进程退出码 0 且运行前后所有夹具表 COUNT(*) 与关键字段逐行快照完全一致。
 */
const { execFileSync } = require('child_process');
const path = require('path');
const { pool } = require('../config/db');

const EXPECTED_DB = 'test_w2prep_b_w2b22';
const SERVER_DIR = path.join(__dirname, '..');
const SCRIPTS = [
  'scripts/backfillEmployeeId.cjs',
  'scripts/_accidents/backfill_party.js',
  'scripts/_reimport_june.js',
  'scripts/reconcile-grid-level.js',
];

async function snapshot() {
  const tables = ['employee', 'training_records', 'violation_records', 'hazards', 'accidents', 'emergency_plans', 'hse_training_ledger_monthly', 'grid_inspection_records', 'grid_areas'];
  const counts = {};
  for (const t of tables) {
    const r = await pool.query(`SELECT COUNT(*)::int AS c FROM ${t}`);
    counts[t] = r.rows[0].c;
  }
  const rows = {};
  rows.training_records = (await pool.query('SELECT id, employee_id, trainer, trainer_id FROM training_records ORDER BY id')).rows;
  rows.violation_records = (await pool.query('SELECT id, violator_id, violator_name FROM violation_records ORDER BY id')).rows;
  rows.hazards = (await pool.query('SELECT id, checker, checker_id, fixer, fixer_id FROM hazards ORDER BY id')).rows;
  rows.accidents = (await pool.query('SELECT id, involved_person, personnel_id, handler, handler_id, responsibility_team, party_dept, party_supervisor FROM accidents ORDER BY id')).rows;
  rows.emergency_plans = (await pool.query('SELECT id, responsible_person, responsible_person_id FROM emergency_plans ORDER BY id')).rows;
  rows.hse_training_ledger_monthly = (await pool.query('SELECT id, trainer_id, trainer_name, month FROM hse_training_ledger_monthly ORDER BY id')).rows;
  rows.grid_inspection_records = (await pool.query('SELECT id, personnel_name, grid_level, position FROM grid_inspection_records ORDER BY id')).rows;
  return { counts, rows: JSON.stringify(rows) };
}

describe('W2-B22 PG：四个脚本 CLI 强制只读且数据零变化', () => {
  beforeAll(async () => {
    const cur = await pool.query('SELECT current_database() AS db');
    expect(cur.rows[0].db).toBe(EXPECTED_DB);
    await pool.query(`
      DROP TABLE IF EXISTS employee, training_records, violation_records, hazards, accidents,
        emergency_plans, hse_training_ledger_monthly, grid_inspection_records, grid_areas CASCADE;
      CREATE TABLE employee (id serial PRIMARY KEY, name text, is_deleted boolean NOT NULL DEFAULT false);
      CREATE TABLE training_records (id serial PRIMARY KEY, name text, employee_id integer, trainer text, trainer_id integer, is_deleted boolean NOT NULL DEFAULT false);
      CREATE TABLE violation_records (id serial PRIMARY KEY, violator_id integer, violator_name text, is_deleted boolean NOT NULL DEFAULT false);
      CREATE TABLE hazards (id serial PRIMARY KEY, checker text, checker_id integer, fixer text, fixer_id integer, is_deleted boolean NOT NULL DEFAULT false);
      CREATE TABLE accidents (
        id serial PRIMARY KEY, involved_person text, personnel_id integer, location text,
        responsibility_team text, responsibility_team_id integer, party_dept text, party_dept_id integer,
        party_supervisor text, party_supervisor_id integer, handler text, handler_id integer,
        is_deleted boolean NOT NULL DEFAULT false
      );
      CREATE TABLE emergency_plans (id serial PRIMARY KEY, responsible_person text, responsible_person_id integer, is_deleted boolean NOT NULL DEFAULT false);
      CREATE TABLE hse_training_ledger_monthly (id serial PRIMARY KEY, trainer_id integer, trainer_name text, month text);
      CREATE TABLE grid_inspection_records (
        id serial PRIMARY KEY, personnel_name text, grid_level text, position text, inspection_date date
      );
      CREATE TABLE grid_areas (id serial PRIMARY KEY, name text, grid_level text, position text, is_deleted boolean NOT NULL DEFAULT false);
      INSERT INTO employee (name, is_deleted) VALUES ('张三', false), ('张三', false), ('李四', false);
      INSERT INTO training_records (name, employee_id, trainer, trainer_id) VALUES ('张三', NULL, '张三', NULL), ('李四', NULL, '李四', NULL);
      INSERT INTO violation_records (violator_id, violator_name) VALUES (NULL, '张三'), (NULL, '李四');
      INSERT INTO hazards (checker, fixer) VALUES ('张三', '李四'), ('李四', NULL);
      INSERT INTO accidents (involved_person, personnel_id, responsibility_team, handler) VALUES ('张三', NULL, '一队', '张三'), ('李四', 3, '二队', '李四');
      INSERT INTO emergency_plans (responsible_person) VALUES ('张三'), ('李四');
      INSERT INTO hse_training_ledger_monthly (trainer_id, trainer_name, month) VALUES (NULL, '原记录', '2026-06');
      INSERT INTO grid_inspection_records (personnel_name, grid_level, position, inspection_date) VALUES
        ('张三', '三级', '网格长', '2026-06-10'), ('李四', '一级', '一级网格长', '2026-06-11');
      INSERT INTO grid_areas (name, grid_level, position) VALUES ('张三', '一级', '一级网格长'), ('李四', '一级', '一级网格长');
    `);
  });

  afterAll(async () => {
    try {
      await pool.query(`
        DROP TABLE IF EXISTS employee, training_records, violation_records, hazards, accidents,
          emergency_plans, hse_training_ledger_monthly, grid_inspection_records, grid_areas CASCADE;`);
    } finally {
      await pool.end();
    }
  });

  test('4 个脚本真实入口退出码 0，运行前后各表行数与关键字段快照逐行一致', async () => {
    const before = await snapshot();
    const env = {
      ...process.env,
      NODE_ENV: 'test',
      DB_HOST: '127.0.0.1',
      PGHOST: '127.0.0.1',
      DB_PORT: '5432',
      PGPORT: '5432',
      DB_USER: 'postgres',
      PGUSER: 'postgres',
      DB_PASSWORD: 'test_non_empty_placeholder',
      DB_NAME: EXPECTED_DB,
      PGDATABASE: EXPECTED_DB,
    };
    for (const rel of SCRIPTS) {
      const script = path.join(SERVER_DIR, rel);
      const out = execFileSync(process.execPath, [script], {
        cwd: SERVER_DIR,
        env,
        encoding: 'utf8',
        timeout: 30000,
      });
      expect(typeof out).toBe('string');
      expect(out).not.toContain('拒绝执行');
      expect(out).toContain('0 行被修改');
    }
    const after = await snapshot();
    expect(after).toEqual(before);
  });

  test('未设置 DB_NAME 时脚本拒绝执行（无默认库名回落）', () => {
    const env = { ...process.env };
    delete env.DB_NAME;
    let failed = false;
    try {
      execFileSync(process.execPath, [path.join(SERVER_DIR, SCRIPTS[0])], { cwd: SERVER_DIR, env: { ...env, DB_NAME: '' }, encoding: 'utf8', timeout: 15000, stdio: 'pipe' });
    } catch (e) {
      failed = true;
      expect(String(e.stdout || '') + String(e.stderr || '')).toContain('拒绝执行');
    }
    expect(failed).toBe(true);
  });
});