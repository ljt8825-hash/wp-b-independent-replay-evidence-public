'use strict';

/**
 * W2-B08 真实 PG 集成测试（仅 test_w2prep_b_w2b08）：
 * 网格同步只按导入行显式 grid_id 更新已有网格、不新建；
 * 无 grid_id 的行即使姓名/网格长姓名与库内一致也只记 unmatchedGrids，不改动网格。
 */
const db = require('../config/db');
const { pool } = db;
const rosterImportService = require('../services/rosterImportService');

const EXPECTED_DB = 'test_w2prep_b_w2b08';

async function schema() {
  await pool.query(`
    DROP TABLE IF EXISTS grid_areas, employee CASCADE;
    DROP VIEW IF EXISTS v_employee_current CASCADE;
    CREATE TABLE employee (id integer PRIMARY KEY, employee_code text, name text, org_name text, org_unit_id integer, position_name text, is_deleted boolean DEFAULT false);
    INSERT INTO employee VALUES (1, 'E001', '李网格', '环卫一队', 1, '网格长', false);
    CREATE VIEW v_employee_current AS
      SELECT id AS employee_id, employee_code, name, org_name, org_unit_id, position_name,
             is_deleted AS employee_deleted, 'active'::text AS assignment_status FROM employee;
    CREATE TABLE grid_areas (
      id integer PRIMARY KEY, grid_name text, grid_level text, position text, patrol_frequency text,
      personnel_id integer, area text, township text, is_deleted boolean DEFAULT false, updated_at timestamptz
    );
    INSERT INTO grid_areas (id, grid_name, grid_level, position, patrol_frequency, personnel_id, area, township)
      VALUES (10, '一网格', '旧级别', '旧岗位', '旧频率', NULL, '老区', '老镇');
  `);
}

describe('W2-B08 PG：网格同步显式 grid_id 与不新建', () => {
  beforeAll(async () => {
    const cur = await pool.query('SELECT current_database() AS db');
    expect(cur.rows[0].db).toBe(EXPECTED_DB);
    await db.testConnection();
    await schema();
  });
  afterAll(async () => {
    try { await schema(); await pool.query('DROP TABLE IF EXISTS grid_areas, employee CASCADE; DROP VIEW IF EXISTS v_employee_current CASCADE;'); }
    finally { await pool.end(); }
  });

  test('显式 grid_id 命中：更新该网格并用显式工号解析负责人；无 grid_id 同名行被列为未匹配且不新建', async () => {
    const before = (await pool.query('SELECT COUNT(*)::int AS c FROM grid_areas')).rows[0].c;
    const r = await rosterImportService.syncGridAreasFromRoster(pool, [
      { row_index: 2, name: '李网格', employee_code: 'E001', grid_level: '二级', grid_role: '网格长', inspection_frequency: '2天1次', grid_id: 10, org_name: '新镇作业中心', raw_team: '新区' },
      { row_index: 3, name: '李网格', employee_code: 'E001', grid_level: '二级', grid_role: '网格长' },
      { row_index: 4, name: '无此人', employee_code: 'E999', grid_level: '三级', grid_id: 9999 },
    ]);
    expect(r.created).toBe(0);
    expect(r.updated).toBe(1);
    expect(r.unmatchedGrids.map((x) => x.row)).toEqual([3, 4]);
    expect(r.unmatchedGrids.find((x) => x.row === 4).reason).toBe('grid_not_found');
    expect(r.unmatchedLeaders.map((x) => x.row)).toEqual([4]);
    const after = (await pool.query('SELECT COUNT(*)::int AS c FROM grid_areas')).rows[0].c;
    expect(after).toBe(before);
    const g = (await pool.query('SELECT grid_level, position, patrol_frequency, personnel_id, area, township FROM grid_areas WHERE id=10')).rows[0];
    expect(g.grid_level).toBe('二级');
    expect(g.position).toBe('网格长');
    expect(g.patrol_frequency).toBe('2天1次');
    expect(Number(g.personnel_id)).toBe(1);
    expect(g.area).toBe('新区');
    expect(g.township).toBe('新镇');
  });
});