'use strict';

/**
 * W2-B11 真实 PG 集成测试（仅 test_w2prep_b_w2b11）：
 * fetchBaseProfile 在最小真实表结构上运行完整 25 列查询；
 * 三违/事故/隐患/网格全部按显式员工外键关联，同名不同 ID 的数据不串入。
 */
const db = require('../config/db');
const { pool } = db;
const { fetchBaseProfile } = require('../services/hseRiskProfileService');

const EXPECTED_DB = 'test_w2prep_b_w2b11';

async function schema() {
  await pool.query(`
    DROP TABLE IF EXISTS grid_areas, hazard_record, accidents, employee_training_status, violation_records,
      hse_responsibility, position, hse_operation_unit, hse_org_unit, employee_assignment, employee CASCADE;
    CREATE TABLE employee (id integer PRIMARY KEY, employee_code text, name text, gender text, is_deleted boolean DEFAULT false);
    INSERT INTO employee VALUES (1, 'E001', '张同名', '男', false), (2, 'E002', '张同名', '男', false);
    CREATE TABLE employee_assignment (employee_id integer, is_current boolean, is_primary boolean, is_deleted boolean, org_unit_id integer, operation_unit_id integer, position_id integer);
    INSERT INTO employee_assignment VALUES (1, true, true, false, 10, 20, 30);
    CREATE TABLE hse_org_unit (id integer PRIMARY KEY, org_name text, is_deleted boolean DEFAULT false);
    INSERT INTO hse_org_unit VALUES (10, '环卫一队', false);
    CREATE TABLE hse_operation_unit (id integer PRIMARY KEY, unit_name text, unit_type text, is_deleted boolean DEFAULT false);
    INSERT INTO hse_operation_unit VALUES (20, '宁津项目', 'project', false);
    CREATE TABLE position (id integer PRIMARY KEY, name text, is_deleted boolean DEFAULT false);
    INSERT INTO position VALUES (30, '保洁员', false);
    CREATE TABLE hse_responsibility (employee_id integer, is_deleted boolean DEFAULT false, status text, responsibility_type text, grid_level text, grid_role text, inspection_frequency text);
    INSERT INTO hse_responsibility VALUES (1, false, 'active', '网格责任', '二级', '网格员', '1天1次');
    CREATE TABLE violation_records (violator_id integer, violation_type text, violation_date date, is_deleted boolean DEFAULT false);
    INSERT INTO violation_records VALUES (1, '违章作业', '2026-12-01', false), (2, '违反劳动纪律', '2026-12-01', false);
    CREATE TABLE employee_training_status (employee_id integer, is_deleted boolean DEFAULT false, compliance_rate numeric, pending_count integer, expired_count integer);
    INSERT INTO employee_training_status VALUES (1, false, 0.85, 1, 2);
    CREATE TABLE accidents (personnel_id integer, is_deleted boolean DEFAULT false, responsibility_level text);
    INSERT INTO accidents VALUES (1, false, '责任'), (2, false, '责任');
    CREATE TABLE hazard_record (responsible_id text, employee_id text, is_deleted boolean DEFAULT false, status text);
    INSERT INTO hazard_record VALUES ('1', NULL, false, 'open'), ('2', NULL, false, 'open');
    CREATE TABLE grid_areas (personnel_id integer, is_deleted boolean DEFAULT false, completion_rate numeric);
    INSERT INTO grid_areas VALUES (1, false, 0.9);
  `);
}

describe('W2-B11 PG：风险画像底座真实表与显式外键', () => {
  beforeAll(async () => {
    const cur = await pool.query('SELECT current_database() AS db');
    expect(cur.rows[0].db).toBe(EXPECTED_DB);
    await db.testConnection();
    await schema();
  });
  afterAll(async () => {
    try {
      await schema();
      await pool.query(`DROP TABLE IF EXISTS grid_areas, hazard_record, accidents, employee_training_status, violation_records,
        hse_responsibility, position, hse_operation_unit, hse_org_unit, employee_assignment, employee CASCADE;`);
    } finally { await pool.end(); }
  });

  test('返回 25 列底座；同名员工 id=2 的三违/事故/隐患不串入 id=1', async () => {
    const p = await fetchBaseProfile(1, pool);
    expect(p).not.toBeNull();
    expect(Object.keys(p)).toHaveLength(25);
    expect(Number(p.employee_id)).toBe(1);
    expect(p.employee_code).toBe('E001');
    expect(p.org_name).toBe('环卫一队');
    expect(p.unit_name).toBe('宁津项目');
    expect(p.position_name).toBe('保洁员');
    expect(p.responsibility_type).toBe('网格责任');
    expect(Number(p.violation_count_12m)).toBe(1);
    expect(p.violation_types).toEqual(['违章作业']);
    expect(Number(p.accident_count)).toBe(1);
    expect(Number(p.accident_responsible_count)).toBe(1);
    expect(Number(p.hazard_responsible_count)).toBe(1);
    expect(Number(p.hazard_open_count)).toBe(1);
    expect(Number(p.training_compliance_rate)).toBeCloseTo(0.85, 4);
    expect(Number(p.patrol_completion_rate)).toBeCloseTo(0.9, 4);
  });
});