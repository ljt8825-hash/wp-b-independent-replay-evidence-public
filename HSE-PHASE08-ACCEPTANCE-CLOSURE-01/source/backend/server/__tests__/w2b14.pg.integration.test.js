'use strict';

/**
 * W2-B14 PG 集成测试（仅 test_w2prep_b_w2b14 隔离库）。
 * 按 v64/v66 真实列最小 DDL 建表，实测 overdueRectifications / byLevelHazardResult SQL 可执行且同名两人不串号。
 */
const { pool } = require('../config/db');
const cockpit = require('../services/executiveCockpitService');

const EXPECTED_DB = 'test_w2prep_b_w2b14';

describe('W2-B14 PG 集成：执行驾驶舱去姓名关联', () => {
  beforeAll(async () => {
    const cur = await pool.query('SELECT current_database() AS db');
    expect(cur.rows[0].db).toBe(EXPECTED_DB);
    await pool.query(`
      DROP TABLE IF EXISTS rectification_task, hazard_record, hse_employee_risk_snapshot, accidents,
        employee_assignment, position, hse_org_unit, employee CASCADE;
      CREATE TABLE hse_org_unit (id integer PRIMARY KEY, org_name text, org_type text, is_deleted boolean NOT NULL DEFAULT false);
      CREATE TABLE position (id integer PRIMARY KEY, name text, is_deleted boolean NOT NULL DEFAULT false);
      CREATE TABLE employee (id integer PRIMARY KEY, name text, employee_code text, is_deleted boolean NOT NULL DEFAULT false);
      CREATE TABLE employee_assignment (employee_id integer, position_id integer, org_unit_id integer, is_current boolean, is_deleted boolean NOT NULL DEFAULT false);
      CREATE TABLE accidents (
        id serial PRIMARY KEY, title text, level text, accident_date date, personnel_id bigint,
        personnel_name text, loss_amount numeric, casualties integer, injuries integer,
        is_deleted boolean NOT NULL DEFAULT false
      );
      CREATE TABLE hse_employee_risk_snapshot (
        id serial PRIMARY KEY, employee_id integer, is_deleted boolean NOT NULL DEFAULT false,
        snapshot_date date, risk_level text, total_score numeric, risk_level_code text
      );
      CREATE TABLE hazard_record (
        id serial PRIMARY KEY, inspector_id bigint, is_deleted boolean NOT NULL DEFAULT false,
        discover_date date, description text
      );
      CREATE TABLE rectification_task (
        id bigserial PRIMARY KEY,
        task_code varchar(64) NOT NULL,
        hazard_id bigint NOT NULL,
        task_title varchar(128) NOT NULL,
        description text,
        responsible_id bigint NOT NULL,
        department_id bigint,
        deadline_date date NOT NULL,
        actual_completion_date date,
        status varchar(20) NOT NULL DEFAULT 'pending',
        progress integer DEFAULT 0,
        priority varchar(20) DEFAULT 'normal',
        created_by bigint,
        created_at timestamp NOT NULL DEFAULT NOW(),
        updated_at timestamp NOT NULL DEFAULT NOW(),
        is_deleted boolean NOT NULL DEFAULT false
      );
      INSERT INTO hse_org_unit (id, org_name, org_type, is_deleted) VALUES
        (11, '甲镇作业中心', 'center', false), (12, '乙镇作业中心', 'center', false);
      INSERT INTO position (id, name, is_deleted) VALUES (1, '一级网格长', false), (2, '三级网格长', false);
      INSERT INTO employee (id, name, employee_code, is_deleted) VALUES
        (101, '王铁民', 'E101', false), (202, '王铁民', 'E202', false);
      INSERT INTO employee_assignment (employee_id, position_id, org_unit_id, is_current, is_deleted) VALUES
        (101, 1, 11, true, false), (202, 2, 12, true, false);
      INSERT INTO hazard_record (id, inspector_id, is_deleted, discover_date, description) VALUES
        (1, 101, false, CURRENT_DATE, '甲镇隐患1'), (2, 202, false, CURRENT_DATE, '乙镇隐患2');
      INSERT INTO rectification_task
        (id, task_code, hazard_id, task_title, responsible_id, deadline_date, status, priority, created_by, created_at, is_deleted)
      VALUES
        (1, 'RT-001', 1, '甲镇整改', 101, CURRENT_DATE + 1, 'overdue', 'high', 101, NOW(), false),
        (2, 'RT-002', 2, '乙镇整改', 202, CURRENT_DATE + 2, 'overdue', 'normal', 202, NOW(), false);
    `);
  });

  afterAll(async () => {
    try {
      await pool.query(`
        DROP TABLE IF EXISTS rectification_task, hazard_record, hse_employee_risk_snapshot, accidents,
          employee_assignment, position, hse_org_unit, employee CASCADE;`);
    } finally {
      await pool.end();
    }
  });

  test('majorRiskWarning：overdueRectifications 可执行，同名两人各按 responsible_id 归属各自乡镇', async () => {
    const r = await cockpit.majorRiskWarning({ query: { year: String(new Date().getFullYear()) } });
    expect(r.body.code).toBe(0);
    const list = r.body.data.overdueRectifications;
    expect(list).toHaveLength(2);
    const byId = Object.fromEntries(list.map(x => [x.taskId, x]));
    expect(byId[1]).toMatchObject({ responsiblePerson: '王铁民', deptName: '甲镇作业中心', priorityLevel: 'high' });
    expect(byId[2]).toMatchObject({ responsiblePerson: '王铁民', deptName: '乙镇作业中心', priorityLevel: 'normal' });
    expect(byId[1].dueDate).not.toBe(byId[2].dueDate);
  });

  test('managementPerformance：byLevelHazardResult 按 hazard_id 外键关联，同名网格长按岗位层级各自统计不串号', async () => {
    const r = await cockpit.managementPerformance({ query: { days: 30 } });
    expect(r.body.code).toBe(0);
    const rows = r.body.data.byLevelPerformance;
    const byLevel = Object.fromEntries(rows.map(x => [x.gridLevel, x]));
    expect(byLevel['一级网格长']).toMatchObject({ inspectionCount: 1, hazardCount: 1 });
    expect(byLevel['三级网格长']).toMatchObject({ inspectionCount: 1, hazardCount: 1 });
  });
});