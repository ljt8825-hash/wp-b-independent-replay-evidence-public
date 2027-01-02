'use strict';

/**
 * W2-B03 真实 PG 集成测试（仅 test_w2prep_b_w2b03）：
 * 网格三违候选确认事务内仅接受显式且经 v_employee_current 核验的 violator_id；
 * 无效 ID 整事务回滚；未传 ID 时 violator_id=NULL 且返回 identity_pending_verification=true。
 */
const db = require('../config/db');
const { pool } = db;
const svc = require('../services/gridViolationCandidateService');

const EXPECTED_DB = 'test_w2prep_b_w2b03';
const operator = { userId: 1, username: 'tester' };

async function schema() {
  await pool.query(`
    DROP TABLE IF EXISTS audit_record, violation_records, grid_violation_candidates, grid_inspection_records, sanwei_behavior_dict, employee CASCADE;
    DROP VIEW IF EXISTS v_employee_current CASCADE;
    CREATE TABLE employee (id integer PRIMARY KEY, employee_code text, name text, org_name text, org_unit_id integer, position_name text, is_deleted boolean DEFAULT false);
    INSERT INTO employee VALUES (1, 'E001', '张三', '环卫一队', 1, '保洁员', false);
    CREATE VIEW v_employee_current AS
      SELECT id AS employee_id, employee_code, name, org_name, org_unit_id, position_name,
             is_deleted AS employee_deleted, 'active'::text AS assignment_status FROM employee;
    CREATE TABLE sanwei_behavior_dict (id integer PRIMARY KEY, behavior_code text, behavior_name text, behavior_type text, enabled boolean DEFAULT true);
    INSERT INTO sanwei_behavior_dict VALUES (5, 'V01', '未戴安全帽', '违反劳动纪律', true);
    CREATE TABLE grid_inspection_records (
      id bigint PRIMARY KEY, violator_name text, inspection_date date, personnel_name text, area_team text,
      grid_level text, position text, image_content text, upload_time timestamptz, serial_no text,
      grid_id integer, inspector_employee_id integer
    );
    INSERT INTO grid_inspection_records VALUES (10, '张三', '2026-12-20', '巡查员甲', '一队', '一级', '保洁员', '', NULL, 'SN-1', 1, 1);
    CREATE TABLE grid_violation_candidates (
      id bigserial PRIMARY KEY, grid_record_id bigint NOT NULL, behavior_id integer NOT NULL,
      candidate_status text NOT NULL DEFAULT 'pending', inspection_source text, candidate_type text,
      behavior_text text, raw_violation_behavior text, confirmed_violation_id bigint,
      confirmed_by integer, confirmed_at timestamptz, created_at timestamptz DEFAULT NOW(), updated_at timestamptz DEFAULT NOW()
    );
    CREATE TABLE violation_records (
      id bigserial PRIMARY KEY, violation_type text, risk_level text, description text, violation_date date,
      violator_name text, violator_id bigint, inspector_name text, status text, remark text, area_team text,
      upload_time timestamptz, grid_level text, position text, image_content text, violation_behavior text,
      violation_type_result text, check_source text, source_type text, source_record_id bigint, candidate_id bigint,
      confirmed_by integer, confirmed_at timestamptz
    );
    CREATE TABLE audit_record (
      id bigserial PRIMARY KEY, operation_log_id bigint, user_id integer, username text, module text,
      table_name text, record_id text, action text, old_value jsonb, new_value jsonb, changed_fields text[], ip_address text
    );
  `);
  await pool.query(`INSERT INTO grid_violation_candidates (grid_record_id, behavior_id, candidate_status, inspection_source, candidate_type, behavior_text, raw_violation_behavior) VALUES (10, 5, 'pending', 'company', '违反劳动纪律', '未戴安全帽', '未戴安全帽')`);
}

describe('W2-B03 PG：候选确认显式身份与事务回滚', () => {
  beforeAll(async () => {
    const cur = await pool.query('SELECT current_database() AS db');
    expect(cur.rows[0].db).toBe(EXPECTED_DB);
    await db.testConnection();
    await schema();
  });
  afterAll(async () => {
    try { await schema(); await pool.query('DROP TABLE IF EXISTS audit_record, violation_records, grid_violation_candidates, grid_inspection_records, sanwei_behavior_dict, employee CASCADE; DROP VIEW IF EXISTS v_employee_current CASCADE;'); }
    finally { await pool.end(); }
  });

  test('无效显式 violator_id：返回 INVALID_VIOLATOR_ID，候选保持 pending 且零正式记录（事务回滚）', async () => {
    const r = await svc.confirmCandidate({ candidate_id: 1, violator_id: 999, operator, ip: '127.0.0.1' });
    expect(r.code).toBe('INVALID_VIOLATOR_ID');
    expect((await pool.query('SELECT candidate_status FROM grid_violation_candidates WHERE id=1')).rows[0].candidate_status).toBe('pending');
    expect((await pool.query('SELECT COUNT(*)::int AS c FROM violation_records')).rows[0].c).toBe(0);
  });

  test('未传 violator_id：不按姓名推断，落 NULL 并标记待核验', async () => {
    const r = await svc.confirmCandidate({ candidate_id: 1, operator, ip: '127.0.0.1' });
    expect(r.ok).toBe(true);
    expect(r.violator_id).toBeNull();
    expect(r.identity_pending_verification).toBe(true);
    const vr = (await pool.query('SELECT violator_id, violator_name FROM violation_records WHERE id=$1', [r.violation_record_id])).rows[0];
    expect(vr.violator_id).toBeNull();
    expect(vr.violator_name).toBe('张三');
  });

  test('显式有效 violator_id：事务内核验通过并落真实外键', async () => {
    await pool.query(`INSERT INTO grid_violation_candidates (grid_record_id, behavior_id, candidate_status, inspection_source, candidate_type, behavior_text, raw_violation_behavior) VALUES (10, 5, 'pending', 'company', '违反劳动纪律', '未戴安全帽', '未戴安全帽')`);
    const cid = (await pool.query('SELECT MAX(id)::int AS id FROM grid_violation_candidates')).rows[0].id;
    const r = await svc.confirmCandidate({ candidate_id: cid, violator_id: 1, operator, ip: '127.0.0.1' });
    expect(r.ok).toBe(true);
    expect(r.violator_id).toBe(1);
    const vr = (await pool.query('SELECT violator_id FROM violation_records WHERE id=$1', [r.violation_record_id])).rows[0];
    expect(Number(vr.violator_id)).toBe(1);
  });
});