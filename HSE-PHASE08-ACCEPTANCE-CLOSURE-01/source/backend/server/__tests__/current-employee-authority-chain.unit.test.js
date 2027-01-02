/**
 * P1-02 / A4-S1：currentEmployeeContext 权威身份链（去姓名兜底）
 * 身份链唯一口径：req.user.id → users.employee_id → employee.id
 */
jest.mock('../config/db', () => ({
  pool: { query: jest.fn(), connect: jest.fn() },
  isConnected: jest.fn(() => true),
}));

const express = require('express');
const request = require('supertest');
const { pool } = require('../config/db');
const { resolveCurrentEmployee } = require('../services/currentEmployeeContext');
const { resolveAuthenticatedEmployee } = require('../services/authenticatedEmployeeResolver');
const currentEmployeeRouter = require('../routes/current-employee');

const quietLogger = { error: jest.fn(), warn: jest.fn(), log: jest.fn() };

let state;

function buildDefaultState() {
  // 两名同姓名员工，不同 employee.id、不同单位；另备真实名称干扰项
  return {
    users: {
      501: [{ id: 501, employee_id: 1001, is_active: true }],
      502: [{ id: 502, employee_id: 2002, is_active: true }],
      503: [{ id: 503, employee_id: null, is_active: true }],
      504: [{ id: 504, employee_id: 9999, is_active: true }],
      505: [{ id: 505, employee_id: 3003, is_active: true }],
      506: [{ id: 506, employee_id: 4004, is_active: true }],
      507: [{ id: 507, employee_id: 4004, is_active: true }],
      508: [{ id: 508, employee_id: 1001, is_active: false }],
    },
    employees: {
      1001: { id: 1001, name: '张伟', is_deleted: false, employee_code: 'E1001' },
      2002: { id: 2002, name: '张伟', is_deleted: false, employee_code: 'E2002' },
      3003: { id: 3003, name: '李静', is_deleted: true, employee_code: 'E3003' },
      4004: { id: 4004, name: '王芳', is_deleted: false, employee_code: 'E4004' },
    },
    snapshots: [
      { employee_id: 1001, employee_code: 'E1001', name: '张伟', assignment_id: 11, org_name: '甲公司', unit_name: '城东作业队', position_name: '网格长', assignment_status: 'active', employee_deleted: false },
      { employee_id: 2002, employee_code: 'E2002', name: '张伟', assignment_id: 22, org_name: '乙公司', unit_name: '城西作业队', position_name: '班组长', assignment_status: 'active', employee_deleted: false },
    ],
    failUsersQuery: false,
  };
}

beforeEach(() => {
  state = buildDefaultState();
  pool.query.mockReset();
  pool.query.mockImplementation(async (sql, params = []) => {
    const s = String(sql);
    // 红线：任何按姓名匹配 employee / v_employee_current 的 SQL 直接判失败
    if (/WHERE\s+(?:BTRIM\s*\(\s*)?(?:\w+\.)?name\s*\)?\s*=/i.test(s) || /name\s*=\s*ANY/i.test(s)) {
      throw new Error(`检测到姓名身份查询 SQL: ${s}`);
    }
    if (state.failUsersQuery && /FROM public\.users/i.test(s)) {
      throw new Error('simulated users table failure');
    }
    if (/FROM public\.users WHERE id = \$1/i.test(s)) {
      let rows = state.users[params[0]] || [];
      if (/is_active\s*=\s*true/i.test(s)) rows = rows.filter((r) => r.is_active === true);
      return { rows };
    }
    if (/SELECT id, name, is_deleted, employee_code FROM public\.employee WHERE id = \$1/i.test(s)) {
      const emp = state.employees[Number(params[0])];
      return { rows: emp ? [emp] : [] };
    }
    if (/SELECT id FROM public\.employee WHERE id = \$1 AND is_deleted = false/i.test(s)) {
      const emp = state.employees[Number(params[0])];
      return { rows: emp && !emp.is_deleted ? [{ id: emp.id }] : [] };
    }
    if (/FROM v_employee_current/i.test(s)) {
      return { rows: state.snapshots.filter((r) => Number(r.employee_id) === Number(params[0]) && !r.employee_deleted) };
    }
    return { rows: [] };
  });
});

function createHttpApp(getUser) {
  const app = express();
  app.use((req, res, next) => {
    req.user = getUser(req);
    req.logger = quietLogger;
    next();
  });
  app.use('/api/current-employee', currentEmployeeRouter);
  return app;
}

describe('currentEmployeeContext：权威链解析与防串档', () => {
  test('同名 2 名员工：按各自 users.employee_id 绑定精确解析，零串档', async () => {
    const r1 = await resolveCurrentEmployee({ id: 501, realName: '张伟' }, { logger: quietLogger });
    const r2 = await resolveCurrentEmployee({ id: 502, realName: '张伟' }, { logger: quietLogger });
    expect(r1.ok).toBe(true);
    expect(r1.context.employeeId).toBe(1001);
    expect(r1.context.userId).toBe(501);
    expect(r1.context.organization).toBe('甲公司');
    expect(r2.ok).toBe(true);
    expect(r2.context.employeeId).toBe(2002);
    expect(r2.context.organization).toBe('乙公司');
    // 所有 SQL 参数中绝不出现姓名文本
    for (const call of pool.query.mock.calls) {
      expect(call[1] || []).not.toContain('张伟');
    }
  });

  test('user.realName 为空/缺失/伪造为他人姓名/与绑定不符时均不影响解析结果', async () => {
    for (const u of [
      { id: 501 },
      { id: 501, realName: '' },
      { id: 501, realName: '李静' },
      { id: 501, realName: '王芳', employeeName: '王芳', name: '王芳', employeeId: 2002 },
    ]) {
      const r = await resolveCurrentEmployee(u, { logger: quietLogger });
      expect(r.ok).toBe(true);
      expect(r.context.employeeId).toBe(1001);
    }
  });

  test('兼容调用方传旧 resolver 参数时忽略其姓名解析函数（0 次调用）', async () => {
    const legacyResolver = { resolveEmployeeByName: jest.fn(() => 2002) };
    const r = await resolveCurrentEmployee({ id: 501, realName: '张伟' }, { resolver: legacyResolver, logger: quietLogger });
    expect(r.ok).toBe(true);
    expect(r.context.employeeId).toBe(1001);
    expect(legacyResolver.resolveEmployeeByName).not.toHaveBeenCalled();
  });

  test('无 user.id（仅有 realName / null / 空 id）→ not_authenticated，零 SQL', async () => {
    for (const u of [null, undefined, { realName: '张伟' }, { id: '' }, { id: '   ' }]) {
      const r = await resolveCurrentEmployee(u, { logger: quietLogger });
      expect(r.ok).toBe(false);
      expect(r.reason).toBe('not_authenticated');
      expect(r.message).toBe('当前登录用户未绑定有效员工档案，请联系管理员处理。');
    }
    expect(pool.query).not.toHaveBeenCalled();
  });

  test('未绑定 users.employee_id：拒绝且不返回他人 employee_id；底层 resolver 业务码 403 / EMPLOYEE_NOT_BOUND', async () => {
    const r = await resolveCurrentEmployee({ id: 503, realName: '张伟' }, { logger: quietLogger });
    expect(r.ok).toBe(false);
    expect(r.reason).toBe('employee_not_found');
    expect(r.code).toBe('EMPLOYEE_NOT_BOUND');
    expect(r.context).toBeUndefined();
    expect(r.message).not.toMatch(/SELECT|SQL|users|employee_id/);

    const direct = await resolveAuthenticatedEmployee(503, { client: { query: pool.query }, logger: quietLogger });
    expect(direct.ok).toBe(false);
    expect(direct.code).toBe('EMPLOYEE_NOT_BOUND');
    expect(direct.httpStatus).toBe(403);
  });

  test('账号不存在 / 账号停用 → not_authenticated', async () => {
    const missing = await resolveCurrentEmployee({ id: 88888, realName: '张伟' }, { logger: quietLogger });
    expect(missing.ok).toBe(false);
    expect(missing.reason).toBe('not_authenticated');
    const inactive = await resolveCurrentEmployee({ id: 508 }, { logger: quietLogger });
    expect(inactive.ok).toBe(false);
    expect(inactive.reason).toBe('not_authenticated');
  });

  test('employee 不存在或已删除 → employee_not_found；存在但无有效任职 → no_current_assignment', async () => {
    const notFound = await resolveCurrentEmployee({ id: 504 }, { logger: quietLogger });
    expect(notFound).toMatchObject({ ok: false, reason: 'employee_not_found' });

    const deleted = await resolveCurrentEmployee({ id: 505 }, { logger: quietLogger });
    expect(deleted).toMatchObject({ ok: false, reason: 'employee_not_found' });

    const noAssign = await resolveCurrentEmployee({ id: 506 }, { logger: quietLogger });
    expect(noAssign).toMatchObject({ ok: false, reason: 'no_current_assignment' });
    expect(noAssign.message).toBe('当前员工没有有效任职关系，暂不能提交网格长巡查记录。');

    // assignment_id 为 NULL 的行同样视为无当前有效任职
    state.snapshots.push({ employee_id: 4004, employee_code: 'E4004', name: '王芳', assignment_id: null, org_name: null, unit_name: null, position_name: null, assignment_status: null, employee_deleted: false });
    const nullAssign = await resolveCurrentEmployee({ id: 507 }, { logger: quietLogger });
    expect(nullAssign).toMatchObject({ ok: false, reason: 'no_current_assignment' });
  });

  test('数据库查询异常 → lookup_failed（不抛栈、不泄露 SQL）', async () => {
    state.failUsersQuery = true;
    const r = await resolveCurrentEmployee({ id: 501 }, { logger: quietLogger });
    expect(r.ok).toBe(false);
    expect(r.reason).toBe('lookup_failed');
    expect(r.message).toBe('身份解析服务暂不可用，请稍后重试。');
  });

  test('快照返回 employee_id 与绑定不符或返回多行 → lookup_failed（防御性拒绝）', async () => {
    pool.query.mockImplementationOnce(() => ({ rows: state.users[501] }))
      .mockImplementationOnce(() => ({ rows: [{ id: 1001, name: '张伟', is_deleted: false, employee_code: 'E1001' }] }))
      .mockImplementationOnce(() => ({ rows: [{ ...state.snapshots[1], employee_id: 2002 }] }));
    const mismatch = await resolveCurrentEmployee({ id: 501 }, { logger: quietLogger });
    expect(mismatch).toMatchObject({ ok: false, reason: 'lookup_failed' });

    pool.query.mockReset();
    pool.query
      .mockResolvedValueOnce({ rows: state.users[501] })
      .mockResolvedValueOnce({ rows: [{ id: 1001, name: '张伟', is_deleted: false, employee_code: 'E1001' }] })
      .mockResolvedValueOnce({ rows: [state.snapshots[0], { ...state.snapshots[0], assignment_id: 999 }] });
    const multi = await resolveCurrentEmployee({ id: 501 }, { logger: quietLogger });
    expect(multi).toMatchObject({ ok: false, reason: 'lookup_failed' });
  });
});

describe('GET /api/current-employee 路由契约', () => {
  test('权威绑定成功：HTTP 200 且 data.context 来自绑定 employee_id（忽略伪造 realName）', async () => {
    const app = createHttpApp(() => ({ id: 502, realName: '张伟' }));
    const res = await request(app).get('/api/current-employee');
    expect(res.status).toBe(200);
    expect(res.body.code).toBe(0);
    expect(res.body.data.resolved).toBe(true);
    expect(res.body.data.context.employeeId).toBe(2002);
  });

  test('未绑定/无登录/无任职/异常：统一 HTTP 422 + { resolved:false, reason } 安全提示', async () => {
    const cases = [
      { user: null, reason: 'not_authenticated' },
      { user: { id: 503, realName: '张伟' }, reason: 'employee_not_found' },
      { user: { id: 504, realName: '张伟' }, reason: 'employee_not_found' },
      { user: { id: 506, realName: '王芳' }, reason: 'no_current_assignment' },
    ];
    for (const c of cases) {
      const app = createHttpApp(() => c.user);
      const res = await request(app).get('/api/current-employee').query({ name: '张伟', employeeName: '王芳' });
      expect(res.status).toBe(422);
      expect(res.body.code).toBe(-1);
      expect(res.body.success).toBe(false);
      expect(res.body.data).toEqual({ resolved: false, reason: c.reason });
      expect(JSON.stringify(res.body)).not.toMatch(/SELECT|stack|at Object/);
    }

    state.failUsersQuery = true;
    const appErr = createHttpApp(() => ({ id: 501 }));
    const resErr = await request(appErr).get('/api/current-employee');
    expect(resErr.status).toBe(422);
    expect(resErr.body.data.reason).toBe('lookup_failed');
    expect(resErr.body.message).toBe('身份解析服务暂不可用，请稍后重试。');
  });
});
