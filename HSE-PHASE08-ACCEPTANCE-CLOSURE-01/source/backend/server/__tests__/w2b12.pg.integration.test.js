'use strict';

const express = require('express');
const request = require('supertest');
const { pool } = require('../config/db');
const route = require('../routes/hse-driver-risk-center');

const app = express();
app.use(express.json());
app.use('/api/hse/driver-risk-center', route);

const EXPECTED_DB = 'test_w2prep_b_w2b12';

describe('W2-B12 PG 集成：同名驾驶员事故精确按 personnel_id 隔离', () => {
  beforeAll(async () => {
    const cur = await pool.query('SELECT current_database() AS db');
    expect(cur.rows[0].db).toBe(EXPECTED_DB);
    await pool.query(`
      DROP TABLE IF EXISTS employee, employee_assignment, position, hse_org_unit, hse_operation_unit,
        hse_employee_risk_snapshot, risk_level_config, license_demerit_records, accidents,
        hse_driver_inspection_records, employee_training_status CASCADE;
      CREATE TABLE employee (id integer PRIMARY KEY, name text, employee_code text, gender text, is_deleted boolean NOT NULL DEFAULT false);
      CREATE TABLE position (id integer PRIMARY KEY, name text, is_deleted boolean NOT NULL DEFAULT false);
      CREATE TABLE employee_assignment (employee_id integer, position_id integer, org_unit_id integer, operation_unit_id integer, is_current boolean, is_deleted boolean NOT NULL DEFAULT false);
      CREATE TABLE hse_org_unit (id integer PRIMARY KEY, org_name text, is_deleted boolean NOT NULL DEFAULT false);
      CREATE TABLE hse_operation_unit (id integer PRIMARY KEY, unit_name text, unit_type text, is_deleted boolean NOT NULL DEFAULT false);
      CREATE TABLE hse_employee_risk_snapshot (employee_id integer, is_deleted boolean NOT NULL DEFAULT false, snapshot_date date, total_score numeric, risk_level text);
      CREATE TABLE risk_level_config (level_code text, level_name text, color_code text, is_enabled boolean, is_deleted boolean NOT NULL DEFAULT false, level_order integer);
      CREATE TABLE license_demerit_records (employee_id integer, is_deleted boolean NOT NULL DEFAULT false, demerit_points numeric, demerit_date date);
      CREATE TABLE accidents (personnel_id integer, involved_person text, accident_type text, is_deleted boolean NOT NULL DEFAULT false, responsibility_level text, level text, accident_date date);
      CREATE TABLE hse_driver_inspection_records (employee_id integer, is_deleted boolean NOT NULL DEFAULT false, result text);
      CREATE TABLE employee_training_status (employee_id integer, is_deleted boolean NOT NULL DEFAULT false, compliance_rate numeric);
      INSERT INTO position (id, name, is_deleted) VALUES (1, '驾驶员', false);
      INSERT INTO employee (id, name, employee_code, gender, is_deleted) VALUES
        (101, '张三', 'E101', '男', false),
        (202, '张三', 'E202', '男', false);
      INSERT INTO employee_assignment (employee_id, position_id, org_unit_id, operation_unit_id, is_current, is_deleted) VALUES
        (101, 1, 1, 1, true, false), (202, 1, 1, 1, true, false);
      INSERT INTO accidents (personnel_id, involved_person, accident_type, is_deleted, responsibility_level, level, accident_date) VALUES
        (101, '张三', '交通事故', false, '责任', '一般', CURRENT_DATE),
        (202, '张三', '交通事故', false, '责任', '一般', CURRENT_DATE),
        (202, '李四', '交通事故', false, '责任', '一般', CURRENT_DATE),
        (NULL, '张三', '交通事故', false, '责任', '一般', CURRENT_DATE);
    `);
  });

  afterAll(async () => {
    try {
      await pool.query(`
        DROP TABLE IF EXISTS employee, employee_assignment, position, hse_org_unit, hse_operation_unit,
          hse_employee_risk_snapshot, risk_level_config, license_demerit_records, accidents,
          hse_driver_inspection_records, employee_training_status CASCADE;`);
    } finally {
      await pool.end();
    }
  });

  test('事故统计：name-only 行不计、显式 personnel_id 计数、同名两人互不串', async () => {
    const res = await request(app).get('/api/hse/driver-risk-center/accident/statistics');
    expect(res.status).toBe(200);
    const { overall, responsibleDrivers } = res.body.data;
    expect(overall.accidentDriverCount).toBe(2);
    expect(overall.accidentTotalCount).toBe(3);
    expect(overall.responsibleCount).toBe(3);
    const byId = Object.fromEntries(responsibleDrivers.map((d) => [d.employeeId, d.accidentCount]));
    expect(byId[101]).toBe(1);
    expect(byId[202]).toBe(2);
  });

  test('驾驶员列表：同名两人各自事故计数隔离，name-only 行不归给任何人', async () => {
    const res = await request(app).get('/api/hse/driver-risk-center/drivers');
    expect(res.status).toBe(200);
    const byId = Object.fromEntries(res.body.data.list.map((d) => [d.employeeId, d.accidentCount]));
    expect(byId[101]).toBe(1);
    expect(byId[202]).toBe(2);
  });

  test('总览：事故统计仅显式外键（2 名驾驶员 / 3 起事故）', async () => {
    const res = await request(app).get('/api/hse/driver-risk-center/overview');
    expect(res.status).toBe(200);
    const s = res.body.data.accidentStatistics;
    expect(s.accidentDriverCount).toBe(2);
    expect(s.accidentTotalCount).toBe(3);
  });
});