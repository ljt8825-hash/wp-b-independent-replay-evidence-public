/**
 * HSE-PREPRODUCTION-FIX01 WP-D：手机号/账号绑定解析与员工身份解析负向测试（零网络、零数据库连接）。
 */
'use strict';

const { resolveBindUserByIdentifier } = require('../routes/wechatAuth');
const { resolveAuthenticatedEmployee } = require('../services/authenticatedEmployeeResolver');

function user(id, username, employeeId, phone) {
  return { id, username, password_hash: 'hash', real_name: '测试', role: 'viewer', department: null, is_active: true, employee_id: employeeId, phone };
}

function makeDb(handler) {
  return { query: jest.fn(async (sql, params) => handler(sql, params)) };
}

describe('FIX01 WP-D 员工绑定映射', () => {
  test('现有账号 username 即手机号时精确匹配唯一账号', async () => {
    const db = makeDb((sql, params) => {
      if (sql.includes('WHERE username = $1')) return { rows: [user(1, '13800138000', 10, '13800138000')] };
      if (sql.includes('SELECT employee_id FROM users WHERE id = $1')) return { rows: [{ employee_id: 10 }] };
      if (sql.includes('FROM users WHERE phone = $1')) return { rows: [{ id: 1 }] };
      if (sql.includes('FROM employee WHERE phone = $1')) return { rows: [{ id: 10 }] };
      throw new Error('unexpected sql: ' + sql);
    });
    const r = await resolveBindUserByIdentifier(db, '13800138000');
    expect(r.ok).toBe(true);
    expect(r.user.id).toBe(1);
  });

  test('username 非手机号但 employee.phone / users.employee_id 可解析唯一账号', async () => {
    const db = makeDb((sql) => {
      if (sql.includes('WHERE username = $1')) return { rows: [] };
      if (sql.includes('FROM employee WHERE phone = $1')) return { rows: [{ id: 10 }] };
      if (sql.includes('FROM users WHERE phone = $1')) return { rows: [] };
      if (sql.includes('FROM users WHERE employee_id = $1')) return { rows: [user(1, 'zhangsan', 10, null)] };
      throw new Error('unexpected sql: ' + sql);
    });
    const r = await resolveBindUserByIdentifier(db, '13900139000');
    expect(r.ok).toBe(true);
    expect(r.user.username).toBe('zhangsan');
  });

  test('员工手机号重复：拒绝（employee_phone_conflict）', async () => {
    const db = makeDb((sql) => {
      if (sql.includes('WHERE username = $1')) return { rows: [] };
      if (sql.includes('FROM employee WHERE phone = $1')) return { rows: [{ id: 10 }, { id: 11 }] };
      throw new Error('unexpected sql: ' + sql);
    });
    await expect(resolveBindUserByIdentifier(db, '13900139000')).resolves.toEqual({ ok: false, reason: 'employee_phone_conflict' });
  });

  test('账号手机号重复或用户名账号与手机号账号冲突：拒绝（account_conflict）', async () => {
    const db = makeDb((sql) => {
      if (sql.includes('WHERE username = $1')) return { rows: [] };
      if (sql.includes('FROM employee WHERE phone = $1')) return { rows: [{ id: 10 }] };
      if (sql.includes('FROM users WHERE phone = $1')) return { rows: [user(1, 'a', 10, '13900139000'), user(2, 'b', 11, '13900139000')] };
      if (sql.includes('FROM users WHERE employee_id = $1')) return { rows: [] };
      throw new Error('unexpected sql: ' + sql);
    });
    await expect(resolveBindUserByIdentifier(db, '13900139000')).resolves.toEqual({ ok: false, reason: 'account_conflict' });
  });

  test('非手机号且 username 不存在：not_found；不按姓名匹配', async () => {
    const db = makeDb((sql) => {
      if (sql.includes('WHERE username = $1')) return { rows: [] };
      throw new Error('unexpected sql: ' + sql);
    });
    await expect(resolveBindUserByIdentifier(db, '张三')).resolves.toEqual({ ok: false, reason: 'not_found' });
  });

  test('员工停用（employee.is_deleted=true）由身份解析器拒绝', async () => {
    const dbDeleted = makeDb((sql) => {
      if (sql.includes('FROM public.users')) return { rows: [{ id: 1, employee_id: 10 }] };
      if (sql.includes('FROM public.employee')) return { rows: [{ id: 10, name: '张三', is_deleted: true, leave_date: null, employee_code: 'E1' }] };
      throw new Error('unexpected sql: ' + sql);
    });
    const r1 = await resolveAuthenticatedEmployee(1, { client: dbDeleted, logger: { error() {} } });
    expect(r1).toMatchObject({ ok: false, code: 'EMPLOYEE_DELETED', httpStatus: 409 });
  });

  test('账户未绑定员工（employee_id NULL）拒绝', async () => {
    const db = makeDb((sql) => {
      if (sql.includes('FROM public.users')) return { rows: [{ id: 1, employee_id: null }] };
      throw new Error('unexpected sql: ' + sql);
    });
    const r = await resolveAuthenticatedEmployee(1, { client: db, logger: { error() {} } });
    expect(r).toMatchObject({ ok: false, code: 'EMPLOYEE_NOT_BOUND', httpStatus: 403 });
  });
});
