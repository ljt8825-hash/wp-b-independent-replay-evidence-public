'use strict';

/**
 * W2-B01 PG 集成测试（仅 test_w2prep_b_w2b01 隔离库）。
 * 最小 v_employee_current / employee 夹具验证精确匹配、跨键冲突、显式 ID 核验与事务 client。
 */
const { pool } = require('../config/db');
const { hashSensitive } = require('../utils/encryption');
const {
  resolveEmployee,
  verifyExplicitEmployeeId,
  getVerifiedEmployeeId,
  requireVerifiedEmployeeId,
} = require('../services/employeeResolver');

const EXPECTED_DB = 'test_w2prep_b_w2b01';

describe('W2-B01 PG 集成：employeeResolver', () => {
  const idCard = '110101199001011234';
  let cardHash;

  beforeAll(async () => {
    const cur = await pool.query('SELECT current_database() AS db');
    expect(cur.rows[0].db).toBe(EXPECTED_DB);
    cardHash = hashSensitive(idCard);
    await pool.query(`
      DROP TABLE IF EXISTS v_employee_current CASCADE;
      DROP TABLE IF EXISTS employee CASCADE;
      CREATE TABLE employee (
        id integer PRIMARY KEY,
        id_card_hash text,
        is_deleted boolean NOT NULL DEFAULT false
      );
      CREATE TABLE v_employee_current (
        employee_id integer PRIMARY KEY,
        employee_code text,
        name text,
        org_name text,
        org_unit_id integer,
        position_name text,
        employee_deleted boolean NOT NULL DEFAULT false
      );
      INSERT INTO employee (id, id_card_hash, is_deleted) VALUES
        (10, '${cardHash}', false),
        (11, 'hash-other', false);
      INSERT INTO v_employee_current (employee_id, employee_code, name, org_name, org_unit_id, position_name, employee_deleted) VALUES
        (10, 'E010', '张三', '安全部', 7, '驾驶员', false),
        (11, 'E011', '李四', '运输部', 8, '驾驶员', false),
        (12, 'DUP', '重名工号甲', '安全部', 7, '文员', false),
        (13, 'DUP', '重名工号乙', '安全部', 7, '文员', false),
        (14, 'E014', '已删除', '安全部', 7, '文员', true);
    `);
  });

  afterAll(async () => {
    try {
      await pool.query('DROP TABLE IF EXISTS v_employee_current CASCADE; DROP TABLE IF EXISTS employee CASCADE;');
    } finally {
      await pool.end();
    }
  });

  test('三键一致命中；跨键冲突；不存在/多候选/删除 fail-closed', async () => {
    const hit = await resolveEmployee({ employeeId: 10, employeeCode: 'E010', idCard });
    expect(hit.employee.employee_id).toBe(10);
    expect(hit.employee.name).toBe('张三');

    const conflict = await resolveEmployee({ employeeId: 10, employeeCode: 'E011' });
    expect(conflict).toEqual({ reason: 'id_code_conflict' });

    expect(await resolveEmployee({ employeeId: 999 })).toEqual({ reason: 'employee_not_found' });
    expect(await resolveEmployee({ employeeId: 14 })).toEqual({ reason: 'employee_not_found' });
    expect(await resolveEmployee({ employeeCode: 'DUP' })).toEqual({ reason: 'employee_multiple_candidates' });
  });

  test('verifyExplicitEmployeeId 规范核验 + 事务 client 透传 + 薄封装', async () => {
    const ok = await verifyExplicitEmployeeId({ employeeId: 10 });
    expect(ok).toEqual({
      ok: true,
      employee: { employee_id: 10, employee_code: 'E010', name: '张三', org_name: '安全部', org_unit_id: 7, position_name: '驾驶员' },
    });

    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const inTx = await verifyExplicitEmployeeId({ employeeId: '10', client });
      expect(inTx.ok).toBe(true);
      expect(inTx.employee.employee_id).toBe(10);
      await client.query('ROLLBACK');
    } finally {
      client.release();
    }

    expect(await verifyExplicitEmployeeId({ employeeId: 999 })).toEqual({ ok: false, reason: 'employee_not_found' });
    expect(await verifyExplicitEmployeeId({ employeeId: 14 })).toEqual({ ok: false, reason: 'employee_not_found' });
    expect(await verifyExplicitEmployeeId({ employeeId: 0 })).toEqual({ ok: false, reason: 'invalid_employee_id' });
    expect(await getVerifiedEmployeeId(10)).toBe(10);
    expect(await getVerifiedEmployeeId(999)).toBeNull();
    await expect(requireVerifiedEmployeeId(999, null, 'employeeId')).rejects.toMatchObject({
      statusCode: 400,
      code: 'INVALID_EMPLOYEE_ID',
    });
  });
});