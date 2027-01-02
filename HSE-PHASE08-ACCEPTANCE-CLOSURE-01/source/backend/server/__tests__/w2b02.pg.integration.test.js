'use strict';

/**
 * W2-B02 真实 PG 集成测试（仅 test_w2prep_b_w2b02）：
 * 三违创建的身份字段通过真实 v_employee_current 核验；纯姓名不反查 violator_id，
 * 显式无效外键不落库，显式有效 handler_id 真实写入 violation_records。
 */
const db = require('../config/db');
const { pool } = db;
const violationService = require('../services/violationService');

const EXPECTED_DB = 'test_w2prep_b_w2b02';

async function reset() {
  await pool.query(`
    DROP TABLE IF EXISTS violation_records CASCADE;
    DROP TABLE IF EXISTS employee CASCADE;
    DROP VIEW IF EXISTS v_employee_current CASCADE;
    DROP VIEW IF EXISTS v_employee_org_full CASCADE;
    CREATE TABLE employee (
      id integer PRIMARY KEY,
      employee_code text,
      name text,
      gender text,
      org_name text,
      org_unit_id integer,
      position_name text,
      is_deleted boolean NOT NULL DEFAULT false
    );
    INSERT INTO employee VALUES (1, 'E001', '张三', '男', '环卫一队', 1, '保洁员', false);
    CREATE VIEW v_employee_current AS
      SELECT id AS employee_id, employee_code, name, org_name, org_unit_id, position_name,
             is_deleted AS employee_deleted, 'active'::text AS assignment_status
      FROM employee;
  `);
}

describe('W2-B02 PG：三违创建身份外键与纯姓名不推断', () => {
  beforeAll(async () => {
    const cur = await pool.query('SELECT current_database() AS db');
    expect(cur.rows[0].db).toBe(EXPECTED_DB);
    await db.testConnection();
    expect(db.isConnected()).toBe(true);
    await reset();
  });

  afterAll(async () => {
    try {
      await reset();
      await pool.query('DROP TABLE IF EXISTS violation_records, employee CASCADE; DROP VIEW IF EXISTS v_employee_current, v_employee_org_full CASCADE;');
    } finally {
      await pool.end();
    }
  });

  test('纯姓名与库内员工同名：不反查 violator_id，inspector 无法解析时为 NULL，显式 handler 落真实外键', async () => {
    const r = await violationService.create({
      violationType: '违章作业', violationLevel: '一般', checkSource: '自查自纠',
      violatorName: '张三', handlerId: 1,
    }, { user: null, ip: '127.0.0.1' });
    expect(r.error).toBeUndefined();
    const row = (await pool.query('SELECT violator_id, violator_name, inspector_id, handler_id, handler_name FROM violation_records ORDER BY id DESC LIMIT 1')).rows[0];
    expect(row.violator_id).toBeNull();
    expect(row.violator_name).toBe('张三');
    expect(row.inspector_id).toBeNull();
    expect(Number(row.handler_id)).toBe(1);
    expect(row.handler_name).toBe('张三');
  });

  test('显式 violator_id 不存在：返回校验错误，零新增记录', async () => {
    const before = (await pool.query('SELECT COUNT(*)::int AS c FROM violation_records')).rows[0].c;
    const r = await violationService.create({
      violationType: '违章作业', violationLevel: '一般', checkSource: '自查自纠',
      violatorName: '张三', violatorId: 999,
    }, { user: null, ip: '127.0.0.1' });
    expect(r.error && r.error.code).toBe(-1);
    const after = (await pool.query('SELECT COUNT(*)::int AS c FROM violation_records')).rows[0].c;
    expect(after).toBe(before);
  });
});