'use strict';

/**
 * FIX05 WP-B 缺陷1：移动端隐患写入必须事务内完成业务写 + Outbox；
 * 缺少 connect/事务能力时失败关闭，不允许退回只做业务写。
 */
const svc = require('../services/mobileV1OpsService');

const ACTOR_ADMIN = { userId: 1, employeeId: 2, employeeName: '安环管理员', role: 'admin' };
const ACTOR_FIXER = { userId: 3, employeeId: 5, employeeName: '整改人', role: 'worker' };

function makeNoConnectDb({ hazardStatus = '待整改' } = {}) {
  const query = jest.fn(async (sql, params) => {
    if (/SELECT department FROM public.users/.test(sql)) return { rows: [{ department: '安环管理部' }] };
    if (/SELECT \* FROM public.hazards WHERE client_request_id/.test(sql)) return { rows: [] };
    if (/SELECT \* FROM public\.hazards WHERE id=\$1/.test(sql)) {
      return { rows: [{ id: 7, status: hazardStatus, assigned_to_employee_id: 5, is_deleted: false }] };
    }
    if (/FROM public\.employee e/.test(sql)) return { rows: [{ id: 5, employee_code: 'E005', name: '整改人', phone: '13800000005' }] };
    if (/SELECT e\.employee_code, e\.name, ou\.org_name AS department/.test(sql)) return { rows: [{ employee_code: 'E002', name: '安环管理员', department: '安环管理部' }] };
    return { rows: [] };
  });
  const db = { query };
  return { db, query };
}

describe('FIX05 WP-B 移动端隐患写入 fail-closed', () => {
  test('submitHazard：db 无 connect() → DB_TRANSACTION_REQUIRED，且不执行 INSERT/LIST', async () => {
    const { db, query } = makeNoConnectDb();
    await expect(svc.submitHazard(db, ACTOR_ADMIN, { client_request_id: 'no-tx-001', description: '测试隐患', location: '路口' }))
      .rejects.toMatchObject({ code: 'DB_TRANSACTION_REQUIRED', errorCode: 'DB_TRANSACTION_REQUIRED', status: 503 });
    expect(query.mock.calls.some(([sql]) => /INSERT INTO public\.hazards|INSERT INTO public\.pg_sync_outbox/i.test(sql))).toBe(false);
  });

  test('assignHazard：db 无 connect() → DB_TRANSACTION_REQUIRED，不执行 UPDATE', async () => {
    const { db, query } = makeNoConnectDb();
    await expect(svc.assignHazard(db, ACTOR_ADMIN, { record_id: 7, assignee_id: 'E005' }))
      .rejects.toMatchObject({ errorCode: 'DB_TRANSACTION_REQUIRED' });
    expect(query.mock.calls.some(([sql]) => /^UPDATE public\.hazards/i.test(String(sql).trim()))).toBe(false);
  });

  test('rectifyHazard：db 无 connect() → DB_TRANSACTION_REQUIRED，不执行 UPDATE', async () => {
    const { db, query } = makeNoConnectDb();
    await expect(svc.rectifyHazard(db, ACTOR_FIXER, { record_id: 7, note: '已整改', photo_tokens: ['cos://a.jpg'] }))
      .rejects.toMatchObject({ errorCode: 'DB_TRANSACTION_REQUIRED' });
    expect(query.mock.calls.some(([sql]) => /^UPDATE public\.hazards/i.test(String(sql).trim()))).toBe(false);
  });

  test('reviewHazard：db 无 connect() → DB_TRANSACTION_REQUIRED，不执行 UPDATE', async () => {
    const { db, query } = makeNoConnectDb({ hazardStatus: '待验收' });
    await expect(svc.reviewHazard(db, ACTOR_ADMIN, { record_id: 7, action: 'pass', comment: '通过' }))
      .rejects.toMatchObject({ errorCode: 'DB_TRANSACTION_REQUIRED' });
    expect(query.mock.calls.some(([sql]) => /^UPDATE public\.hazards/i.test(String(sql).trim()))).toBe(false);
  });

  test('Outbox 写入失败：assignHazard 在真实 connect 事务路径内 ROLLBACK、不 COMMIT、释放连接', async () => {
    const sqls = [];
    const release = jest.fn();
    const client = {
      query: jest.fn(async (sql) => {
        sqls.push(String(sql).trim().split(/\s+/).slice(0, 4).join(' '));
        if (/SELECT department FROM public\.users/.test(sql)) return { rows: [{ department: '安环管理部' }] };
        if (/FROM public\.employee e/.test(sql)) return { rows: [{ id: 5, employee_code: 'E005', name: '整改人' }] };
        if (/SELECT \* FROM public\.hazards WHERE id=\$1/.test(sql)) return { rows: [{ id: 7, status: 'discovered', is_deleted: false }] };
        if (/^UPDATE public\.hazards SET/.test(String(sql).trim())) return { rows: [{ id: 7 }], rowCount: 1 };
        if (/INSERT INTO public\.pg_sync_outbox/.test(sql)) throw new Error('simulated outbox failure');
        return { rows: [] };
      }),
      release,
    };
    const query = jest.fn(async (sql) => {
      if (/SELECT department FROM public\.users/.test(sql)) return { rows: [{ department: '安环管理部' }] };
      if (/SELECT \* FROM public\.hazards WHERE id=\$1/.test(sql)) return { rows: [{ id: 7, status: '待整改', is_deleted: false }] };
      if (/FROM public\.employee e/.test(sql)) return { rows: [{ id: 5, employee_code: 'E005', name: '整改人' }] };
      return { rows: [] };
    });
    const db = { query, connect: jest.fn(async () => client) };
    await expect(svc.assignHazard(db, ACTOR_ADMIN, { record_id: 7, assignee_id: 'E005' })).rejects.toThrow('simulated outbox failure');
    expect(sqls).toContain('BEGIN');
    expect(sqls.some((s) => /^UPDATE public\.hazards/.test(s))).toBe(true);
    expect(sqls.some((s) => /^INSERT INTO public\.pg_sync_outbox/.test(s))).toBe(true);
    expect(sqls).toContain('ROLLBACK');
    expect(sqls).not.toContain('COMMIT');
    expect(release).toHaveBeenCalledTimes(1);
    expect(query.mock.calls.some(([sql]) => /^UPDATE public\.hazards/i.test(String(sql).trim()))).toBe(false);
  });

  test('并发重复提交：INSERT 唯一冲突 23505 后回滚，并返回已存在记录的幂等结果', async () => {
    let txInserted = false;
    const sqls = [];
    const release = jest.fn();
    const client = {
      query: jest.fn(async (sql) => {
        const s = String(sql).trim().split(/\s+/).slice(0, 4).join(' ');
        sqls.push(s);
        if (/^INSERT INTO public\.hazards/.test(s)) {
          txInserted = true;
          const e = new Error('duplicate key'); e.code = '23505'; throw e;
        }
        return { rows: [] };
      }),
      release,
    };
    const existingRow = { id: 99, client_request_id: 'dup-001', status: '待整改', submitter_name: '安环管理员', submitter_dept: '安环管理部' };
    const query = jest.fn(async (sql) => {
      if (/SELECT department FROM public\.users/.test(sql)) return { rows: [{ department: '安环管理部' }] };
      if (/WHERE h\.client_request_id = \$1/.test(sql)) return { rows: txInserted ? [existingRow] : [] };
      if (/SELECT e\.employee_code, e\.name, ou\.org_name AS department/.test(sql)) return { rows: [{ employee_code: 'E002', name: '安环管理员', department: '安环管理部' }] };
      if (/SELECT h\.\*, e\.employee_code/.test(sql) && /WHERE h\.id=\$1/.test(sql)) return { rows: [] };
      return { rows: [] };
    });
    const db = { query, connect: jest.fn(async () => client) };
    const out = await svc.submitHazard(db, ACTOR_ADMIN, { client_request_id: 'dup-001', description: '重复隐患', location: '路口' });
    expect(out.ok).toBe(true);
    expect(out.data.idempotent).toBe(true);
    expect(out.data.record_id).toBe('99');
    expect(sqls).toContain('ROLLBACK');
    expect(sqls).not.toContain('COMMIT');
    expect(release).toHaveBeenCalledTimes(1);
    expect(sqls.some((s) => /^INSERT INTO public\.pg_sync_outbox/.test(s))).toBe(false);
  });
});
