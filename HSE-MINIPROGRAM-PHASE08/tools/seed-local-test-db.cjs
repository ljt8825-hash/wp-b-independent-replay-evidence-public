#!/usr/bin/env node
/**
 * PHASE07 本地隔离测试夹具：仅在唯一测试库 test_hse_phase07_mp_20270102 写入最小身份夹具。
 * 不读取 server/.env，不连接任何非 127.0.0.1 地址，不改动任何已有数据库。
 */
'use strict';
const path = require('path');
const SERVER = 'F:/hse-preproduction-fix06/worktrees/code-fix06/server';
const { Pool } = require(path.join(SERVER, 'node_modules/pg'));
const bcrypt = require(path.join(SERVER, 'node_modules/bcryptjs'));

const DB = { host: '127.0.0.1', port: 55439, user: 'postgres', database: 'test_hse_phase07_mp_20270102' };
const APPID = 'wx95fb0d2562b4e5a3';

(async () => {
  const pool = new Pool({ ...DB, max: 1 });
  const c = await pool.connect();
  try {
    const who = await c.query("SELECT current_database() db, inet_server_addr()::text addr, inet_server_port() port");
    console.log('connected', who.rows[0]);
    if (who.rows[0].db !== DB.database || !String(who.rows[0].addr).startsWith('127.0.0.1')) throw new Error('隔离校验失败，拒绝写入');
    await c.query('BEGIN');
    // 幂等：仅处理本库内的固定测试标记
    const emp = await c.query(
      `INSERT INTO public.employee (employee_code, name, phone, person_category, person_type, is_deleted)
       VALUES ('P07TEST001', 'PHASE07测试员工', '13800070007', '正式', '正式', false)
       ON CONFLICT DO NOTHING RETURNING id`
    );
    let empId = emp.rows[0] && emp.rows[0].id;
    if (!empId) {
      const r = await c.query("SELECT id FROM public.employee WHERE employee_code='P07TEST001' AND is_deleted=false LIMIT 1");
      empId = r.rows[0].id;
    }
    const hash = await bcrypt.hash('Phase07!Test#2027', 10);
    const user = await c.query(
      `INSERT INTO public.users (username, password_hash, real_name, role, department, phone, is_active, must_change_password, employee_id)
       VALUES ('phase07_test_admin', $1, 'PHASE07测试管理员', 'admin', '安全管理部门', '13800070007', true, false, $2)
       ON CONFLICT (username) DO UPDATE SET password_hash=EXCLUDED.password_hash, phone=EXCLUDED.phone, is_active=true, employee_id=EXCLUDED.employee_id, is_deleted=false, is_locked=false
       RETURNING id`,
      [hash, empId]
    );
    const userId = user.rows[0].id;
    await c.query("UPDATE public.users SET failed_attempts=0 WHERE id=$1", [userId]);
    const org = await c.query(
      `INSERT INTO public.hse_org_unit (org_name, org_type, org_code, org_path, level, status)
       VALUES ('PHASE07测试作业单元', 'operation_unit', 'P07-ORG-01', '/P07-ORG-01', 1, 'active')
       ON CONFLICT DO NOTHING RETURNING id`
    );
    let orgId = org.rows[0] && org.rows[0].id;
    if (!orgId) {
      const r = await c.query("SELECT id FROM public.hse_org_unit WHERE org_code='P07-ORG-01' LIMIT 1");
      orgId = r.rows[0].id;
    }
    const pos = await c.query(
      `INSERT INTO public.position (position_code, name, status)
       VALUES ('P07-POS-01', 'PHASE07测试岗位', 'active')
       ON CONFLICT (position_code) DO UPDATE SET name=EXCLUDED.name RETURNING id`
    );
    const posId = pos.rows[0].id;
    const asg = await c.query("SELECT id FROM public.employee_assignment WHERE employee_id=$1 AND is_current=true AND is_deleted=false LIMIT 1", [empId]);
    if (!asg.rowCount) {
      await c.query(
        `INSERT INTO public.employee_assignment (employee_id, org_unit_id, position_id, is_primary, is_current, status, dept_name)
         VALUES ($1,$2,$3,true,true,'active','安全管理部门')`,
        [empId, orgId, posId]
      );
    }
    await c.query('DELETE FROM public.wechat_user_bindings WHERE appid=$1 AND user_id=$2', [APPID, userId]);
    await c.query(
      `INSERT INTO public.wechat_user_bindings (appid, openid, user_id, employee_id, bind_status, bind_method, bound_at)
       VALUES ($1, 'phase06_local_openid', $2, $3, 'active', 'admin_manual', NOW() - INTERVAL '1 hour')`,
      [APPID, userId, empId]
    );
    await c.query('COMMIT');
    console.log(JSON.stringify({ userId, empId, orgId, posId, appid: APPID, loginPhone: '13800070007' }));
  } catch (e) {
    await c.query('ROLLBACK').catch(() => {});
    console.error('SEED_FAILED', e.message);
    process.exitCode = 1;
  } finally {
    c.release();
    await pool.end();
  }
})();

