'use strict';

/**
 * W2-B17 PG 集成测试（仅 test_w2prep_b_w2b17 隔离库）。
 * 创建最小 employee / employee_assignment / position / v_employee_current 夹具，
 * 验证同名辞职甲不会把在职乙误过滤，且共享 hash/code 的脏主数据不串用离职状态。
 */
const { pool } = require('../config/db');
const { getProfileList } = require('../services/employeeProfileService');

const EXPECTED_DB = 'test_w2prep_b_w2b17';

describe('W2-B17 PG 集成：同名/同码驾驶员身份隔离', () => {
  beforeAll(async () => {
    const cur = await pool.query('SELECT current_database() AS db');
    expect(cur.rows[0].db).toBe(EXPECTED_DB);
    await pool.query(`
      DROP TABLE IF EXISTS v_employee_current CASCADE;
      DROP TABLE IF EXISTS employee_assignment CASCADE;
      DROP TABLE IF EXISTS position CASCADE;
      DROP TABLE IF EXISTS employee CASCADE;

      CREATE TABLE employee (
        id integer PRIMARY KEY,
        employee_code text,
        name text,
        is_deleted boolean NOT NULL DEFAULT false,
        employment_relation text,
        id_card_hash text,
        gender text,
        birth_date date,
        leave_date date,
        roster_department text,
        roster_position text,
        roster_work_area text,
        phone text,
        id_card text
      );
      CREATE TABLE position (
        id integer PRIMARY KEY,
        name text,
        position_code text,
        is_deleted boolean NOT NULL DEFAULT false
      );
      CREATE TABLE employee_assignment (
        id serial PRIMARY KEY,
        employee_id integer NOT NULL,
        is_current boolean NOT NULL DEFAULT true,
        is_deleted boolean NOT NULL DEFAULT false,
        is_primary boolean NOT NULL DEFAULT true,
        org_unit_id integer,
        dept_name text,
        position_id integer,
        start_date date
      );
      CREATE TABLE v_employee_current (
        employee_id integer,
        employee_code text,
        name text,
        org_name text,
        org_type text,
        org_code text,
        operation_unit_id integer,
        unit_name text,
        unit_type text,
        position_name text,
        position_code text,
        assignment_status text,
        start_date date
      );

      INSERT INTO position (id, name, position_code) VALUES (1, '驾驶员', 'DRV');
      INSERT INTO employee (id, employee_code, name, employment_relation, id_card_hash, gender) VALUES
        (101, 'EMP-101', '同名驾驶员', '辞职', 'hash-shared-1', '男'),
        (202, 'EMP-202', '同名驾驶员', '在职', 'hash-shared-2', '男'),
        (303, 'EMP-303', '同码已离职', '辞职', 'hash-shared-1', '男'),
        (404, 'EMP-404', '同码在职', '在职', 'hash-shared-1', '男'),
        (505, 'EMP-505', '关系为空驾驶员', NULL, 'hash-505', '男'),
        (606, 'EMP-606', '非驾驶员', '在职', 'hash-606', '女');
      INSERT INTO employee_assignment (employee_id, org_unit_id, dept_name, position_id, start_date) VALUES
        (101, 1, '安全部', 1, '2020-01-01'),
        (202, 2, '运输部', 1, '2021-01-01'),
        (303, 1, '安全部', 1, '2019-01-01'),
        (404, 2, '运输部', 1, '2022-01-01'),
        (505, 1, '安全部', 1, '2023-01-01'),
        (606, 2, '运输部', NULL, '2023-01-01');
      INSERT INTO v_employee_current (employee_id, employee_code, name, org_name, org_type, org_code, operation_unit_id, unit_name, unit_type, position_name, position_code, assignment_status, start_date) VALUES
        (101, 'EMP-101', '同名驾驶员', '一队', 'unit', 'U1', 1, '一队', 'unit', '驾驶员', 'DRV', 'active', '2020-01-01'),
        (202, 'EMP-202', '同名驾驶员', '二队', 'unit', 'U2', 2, '二队', 'unit', '驾驶员', 'DRV', 'active', '2021-01-01'),
        (303, 'EMP-303', '同码已离职', '一队', 'unit', 'U1', 1, '一队', 'unit', '驾驶员', 'DRV', 'active', '2019-01-01'),
        (404, 'EMP-404', '同码在职', '二队', 'unit', 'U2', 2, '二队', 'unit', '驾驶员', 'DRV', 'active', '2022-01-01'),
        (505, 'EMP-505', '关系为空驾驶员', '一队', 'unit', 'U1', 1, '一队', 'unit', '驾驶员', 'DRV', 'active', '2023-01-01'),
        (606, 'EMP-606', '非驾驶员', '二队', 'unit', 'U2', 2, '二队', 'unit', '文员', 'CLK', 'active', '2023-01-01');
    `);
  });

  afterAll(async () => {
    try {
      await pool.query('DROP TABLE IF EXISTS v_employee_current CASCADE; DROP TABLE IF EXISTS employee_assignment CASCADE; DROP TABLE IF EXISTS position CASCADE; DROP TABLE IF EXISTS employee CASCADE;');
    } finally {
      await pool.end();
    }
  });

  test('同名辞职甲(101)不会导致在职乙(202)被过滤；共享 hash 的已离职 303 不串用在职 404', async () => {
    const r = await getProfileList({ page: 1, pageSize: 50, is_driver: 'true' });
    const ids = r.list.map((x) => x.id).sort((a, b) => a - b);
    expect(ids).toEqual([202, 404]);
    expect(r.total).toBe(2);
    expect(r.list.every((x) => x.is_driver === true)).toBe(true);
    const row202 = r.list.find((x) => x.id === 202);
    expect(row202.name).toBe('同名驾驶员');
    expect(row202.dept_name).toBe('运输部');
    expect(row202.status).toBe('active');
    expect(Object.keys(r)).toEqual(['list', 'total', 'page', 'pageSize']);
  });

  test('employment_relation 为 NULL 的驾驶员按 NOT IN 语义被过滤，非驾驶员不进入驾驶员筛选', async () => {
    const r = await getProfileList({ page: 1, pageSize: 50, is_driver: 'true' });
    const ids = r.list.map((x) => x.id);
    expect(ids).not.toContain(505);
    expect(ids).not.toContain(606);
  });
});