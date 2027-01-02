'use strict';

/**
 * W2-B09 真实 PG 集成测试（仅 test_w2prep_b_w2b09）：
 * 安全文化台账员工身份仅按显式 employeeId/employeeCode 核验；
 * 库内存在同名员工时，仅传姓名/级别/部门仍返回 null，绝不按姓名匹配。
 */
const db = require('../config/db');
const { pool } = db;
const { matchEmployeeId } = require('../services/safetyCultureImport');

const EXPECTED_DB = 'test_w2prep_b_w2b09';

async function schema() {
  await pool.query(`
    DROP TABLE IF EXISTS employee CASCADE;
    DROP VIEW IF EXISTS v_employee_current CASCADE;
    CREATE TABLE employee (id integer PRIMARY KEY, employee_code text, name text, org_name text, org_unit_id integer, position_name text, is_deleted boolean DEFAULT false, id_card_hash text);
    INSERT INTO employee VALUES
      (1, 'E001', '张同名', '环卫一队', 1, '经理', false, NULL),
      (2, 'E002', '张同名', '环卫二队', 2, '经理', false, NULL);
    CREATE VIEW v_employee_current AS
      SELECT id AS employee_id, employee_code, name, org_name, org_unit_id, position_name,
             is_deleted AS employee_deleted, 'active'::text AS assignment_status FROM employee;
  `);
}

describe('W2-B09 PG：安全文化台账仅显式身份', () => {
  beforeAll(async () => {
    const cur = await pool.query('SELECT current_database() AS db');
    expect(cur.rows[0].db).toBe(EXPECTED_DB);
    await db.testConnection();
    await schema();
  });
  afterAll(async () => {
    try { await schema(); await pool.query('DROP TABLE IF EXISTS employee CASCADE; DROP VIEW IF EXISTS v_employee_current CASCADE;'); }
    finally { await pool.end(); }
  });

  test('仅姓名+岗位+部门：即便库内有两个同名员工也返回 null（零姓名 SQL 推断）', async () => {
    expect(await matchEmployeeId(pool, { name: '张同名', level: '乡镇作业中心经理', dept: '环卫一队' })).toBeNull();
  });

  test('显式 employeeId 与 employeeCode：经真实视图核验后返回正确员工 ID', async () => {
    expect(await matchEmployeeId(pool, { employeeId: 2 })).toBe(2);
    expect(await matchEmployeeId(pool, { employeeCode: 'E001' })).toBe(1);
    expect(await matchEmployeeId(pool, { employeeId: 999 })).toBeNull();
    expect(await matchEmployeeId(pool, { employeeCode: 'E999' })).toBeNull();
  });
});