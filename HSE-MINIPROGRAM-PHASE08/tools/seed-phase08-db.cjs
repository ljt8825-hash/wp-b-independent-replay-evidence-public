#!/usr/bin/env node
/** PHASE08 本地隔离测试夹具：只写 test_hse_phase08_mp_20270102，创建管理员/审核员/无权查看员三个身份。 */
'use strict';
const path = require('path');
const SERVER = 'G:/hse-dashboard/.worktrees/server-phase08-binding/server';
const { Pool } = require(path.join(SERVER, 'node_modules/pg'));
const bcrypt = require(path.join(SERVER, 'node_modules/bcryptjs'));
const DB = { host: '127.0.0.1', port: 55439, user: 'postgres', database: 'test_hse_phase08_mp_20270102' };
const APPID = 'wx95fb0d2562b4e5a3';
const PASSWORD = 'Phase08!Test#2028';
const users = [
  { key: 'admin', code: 'P08ADMIN', name: 'PHASE08测试管理员', phone: '13800080001', username: 'phase08_test_admin', role: 'admin', openid: 'phase08_local_admin_openid', orgCode: 'P08-ORG-01', dept: '安环管理部' },
  { key: 'reviewer', code: 'P08REVIEW', name: 'PHASE08测试审核员', phone: '13800080002', username: 'phase08_test_reviewer', role: 'hse_manager', openid: 'phase08_local_reviewer_openid', orgCode: 'P08-ORG-01', dept: '安环管理部' },
  { key: 'viewer', code: 'P08VIEWER', name: 'PHASE08无权查看员', phone: '13800080003', username: 'phase08_test_viewer', role: 'viewer', openid: 'phase08_local_viewer_openid', orgCode: 'P08-ORG-02', dept: '后勤保障部' },
];
(async () => {
  const pool = new Pool({ ...DB, max: 1 });
  const c = await pool.connect();
  try {
    const who = await c.query("SELECT current_database() db, inet_server_addr()::text addr, inet_server_port() port");
    if (who.rows[0].db !== DB.database || !String(who.rows[0].addr).startsWith('127.0.0.1')) throw new Error('隔离校验失败，拒绝写入');
    await c.query('BEGIN');
    const hash = await bcrypt.hash(PASSWORD, 10);
    const out = [];
    for (const u of users) {
      const emp = await c.query(
        `INSERT INTO public.employee (employee_code, name, phone, person_category, person_type, is_deleted)
         VALUES ($1,$2,$3,'正式','正式',false) ON CONFLICT DO NOTHING RETURNING id`, [u.code, u.name, u.phone]);
      let empId = emp.rows[0] && emp.rows[0].id;
      if (!empId) empId = (await c.query('SELECT id FROM public.employee WHERE employee_code=$1 AND is_deleted=false LIMIT 1', [u.code])).rows[0].id;
      const user = await c.query(
        `INSERT INTO public.users (username, password_hash, real_name, role, department, phone, is_active, must_change_password, employee_id)
         VALUES ($1,$2,$3,$4,$5,$6,true,false,$7)
         ON CONFLICT (username) DO UPDATE SET password_hash=EXCLUDED.password_hash, real_name=EXCLUDED.real_name, role=EXCLUDED.role,
           department=EXCLUDED.department, phone=EXCLUDED.phone, is_active=true, employee_id=EXCLUDED.employee_id, is_deleted=false, is_locked=false
         RETURNING id`,
        [u.username, hash, u.name, u.role, u.dept, u.phone, empId]);
      const userId = user.rows[0].id;
      await c.query('UPDATE public.users SET failed_attempts=0 WHERE id=$1', [userId]);
      const org = await c.query(
        `INSERT INTO public.hse_org_unit (org_name, org_type, org_code, org_path, level, status)
         VALUES ($1,'operation_unit',$2,$3,1,'active') ON CONFLICT DO NOTHING RETURNING id`,
        [u.dept, u.orgCode, '/' + u.orgCode]);
      let orgId = org.rows[0] && org.rows[0].id;
      if (!orgId) orgId = (await c.query('SELECT id FROM public.hse_org_unit WHERE org_code=$1 LIMIT 1', [u.orgCode])).rows[0].id;
      const pos = await c.query("INSERT INTO public.position (position_code,name,status) VALUES ('P08-POS-01','PHASE08测试岗位','active') ON CONFLICT (position_code) DO UPDATE SET name=EXCLUDED.name RETURNING id");
      const asg = await c.query('SELECT id FROM public.employee_assignment WHERE employee_id=$1 AND is_current=true AND is_deleted=false LIMIT 1', [empId]);
      if (!asg.rowCount) {
        await c.query(
          `INSERT INTO public.employee_assignment (employee_id, org_unit_id, position_id, is_primary, is_current, status, dept_name)
           VALUES ($1,$2,$3,true,true,'active',$4)`, [empId, orgId, pos.rows[0].id, u.dept]);
      }
      await c.query('DELETE FROM public.wechat_user_bindings WHERE appid=$1 AND user_id=$2', [APPID, userId]);
      await c.query(
        `INSERT INTO public.wechat_user_bindings (appid, openid, user_id, employee_id, bind_status, bind_method, bound_at)
         VALUES ($1,$2,$3,$4,'active','admin_manual',NOW() - INTERVAL '1 hour')`, [APPID, u.openid, userId, empId]);
      out.push({ key: u.key, userId, empId, orgId, phone: u.phone, role: u.role, code: u.code, name: u.name });
    }
    await c.query('COMMIT');
    console.log(JSON.stringify({ status: 'SEEDED', database: DB.database, appid: APPID, appPassword: PASSWORD, users: out }, null, 2));
  } catch (e) {
    await c.query('ROLLBACK').catch(() => {});
    console.error('SEED_FAILED', e.stack || e.message);
    process.exitCode = 1;
  } finally { c.release(); await pool.end(); }
})();
