'use strict';

/**
 * W2-B10 真实 PG 集成测试（仅 test_w2prep_b_w2b10）：
 * 目标责任书签署人仅按显式 employeeId/employeeCode/idCard 统一解析并确认在职；
 * 纯姓名即使唯一也不允许匹配；员工查找响应不泄露完整身份证号。
 */
const db = require('../config/db');
const { pool } = db;
const objectiveService = require('../services/objectiveService');

const EXPECTED_DB = 'test_w2prep_b_w2b10';

async function schema() {
  await pool.query(`
    DROP TABLE IF EXISTS hse_target_contracts, employee CASCADE;
    DROP VIEW IF EXISTS v_employee_current CASCADE;
    CREATE TABLE employee (id integer PRIMARY KEY, employee_code text, name text, emp_no text, org_name text, org_unit_id integer, position_name text, is_deleted boolean DEFAULT false, id_card_hash text);
    INSERT INTO employee VALUES (1, 'E001', '王同名', 'W1', '环卫一队', 1, '经理', false, NULL);
    CREATE VIEW v_employee_current AS
      SELECT id AS employee_id, employee_code, emp_no, name, org_name, org_unit_id, position_name,
             is_deleted AS employee_deleted, 'active'::text AS assignment_status FROM employee;
  `);
}

describe('W2-B10 PG：责任书签署人显式身份', () => {
  beforeAll(async () => {
    const cur = await pool.query('SELECT current_database() AS db');
    expect(cur.rows[0].db).toBe(EXPECTED_DB);
    await db.testConnection();
    await schema();
  });
  afterAll(async () => {
    try { await schema(); await pool.query('DROP TABLE IF EXISTS hse_target_contracts, employee CASCADE; DROP VIEW IF EXISTS v_employee_current CASCADE;'); }
    finally { await pool.end(); }
  });

  test('employeeLookup：姓名关键词可查但 id_card 恒为 null（不返回完整身份证号）', async () => {
    const r = await objectiveService.employeeLookup({ keyword: '王' });
    expect(r.error).toBeUndefined();
    const rows = (r.payload !== undefined ? r.payload : r.data) || r.rows || [];
    expect(rows.length).toBe(1);
    expect(rows[0].employeeId).toBe(1);
    expect(rows[0].idCard).toBeNull();
  });

  test('rosterCreate：仅姓名不允许匹配（即使唯一），不产生责任书行', async () => {
    const r = await objectiveService.rosterCreate({ name: '王同名', title: '仅姓名' });
    expect(r.error && r.error.code).toBe(-2);
    const cnt = (await pool.query(`SELECT COUNT(*)::int AS c FROM hse_target_contracts`)).rows[0].c;
    expect(cnt).toBe(0);
  });

  test('rosterCreate：显式 employeeId 在真实 PG 中写入签署人外键', async () => {
    const r = await objectiveService.rosterCreate({ employeeId: 1, title: '显式签署人责任书', signDate: '2026-12-27' });
    expect(r.error).toBeUndefined();
    const row = (await pool.query(`SELECT signee_employee_id, signee_person_name, title FROM hse_target_contracts ORDER BY id DESC LIMIT 1`)).rows[0];
    expect(Number(row.signee_employee_id)).toBe(1);
    expect(row.signee_person_name).toBe('王同名');
    expect(row.title).toBe('显式签署人责任书');
  });
});