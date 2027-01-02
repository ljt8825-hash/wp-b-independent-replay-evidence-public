/**
 * R04-T2 权限矩阵契约与现状证据单元测试（只新增测试，不修改任何业务规则）。
 *
 * 纯单元测试：不连接任何数据库、不发任何 HTTP、不监听端口。
 * - config/db 在模块加载前被 jest.mock 拦截，默认 pool.query/connect 直接抛错兜底。
 * - 所有 SQL 访问均通过显式注入的内存 fakeDb / mock client 完成。
 * - 标注「现状契约（不修改业务规则）」与「现状硬编码证据记录，不修改规则」的用例，
 *   断言的是当前源码真实行为/字面量证据，而非理想目标态；不一致点另行记录于交付 summary.json。
 */
'use strict';

process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-secret-key-for-unit-tests';
process.env.JWT_REFRESH_SECRET = process.env.JWT_REFRESH_SECRET || 'test-refresh-secret-key-for-unit-tests';

const fs = require('fs');
const path = require('path');

jest.mock('../config/db', () => ({
  pool: {
    query: jest.fn(async () => {
      throw new Error('UNIT_TEST_FORBID_DEFAULT_POOL_QUERY');
    }),
    connect: jest.fn(async () => {
      throw new Error('UNIT_TEST_FORBID_DEFAULT_POOL_CONNECT');
    }),
  },
  isConnected: jest.fn(() => false),
  testConnection: jest.fn(async () => false),
}));

jest.mock('../routes/audit', () => ({
  auditLog: jest.fn().mockResolvedValue(undefined),
}));

jest.mock('../services/inspectionCenterService', () => ({
  createInspectionRecord: jest.fn(),
  batchCreateInspectionRecords: jest.fn(),
  startInspectionTask: jest.fn(),
  completeInspectionTask: jest.fn(),
  completeHazardRecord: jest.fn(),
}));

jest.mock('../services/attachmentGcService', () => ({
  processTwoPhaseOrphanCleanup: jest.fn(),
  enqueueCompensationTask: jest.fn(),
}));

const jwt = require('jsonwebtoken');
const { pool: mockedPool, isConnected: mockedIsConnected } = require('../config/db');
const {
  MOBILE_PERMISSION_CODES,
  MOBILE_ROLE_DEFAULT_PERMISSIONS,
  ERRORS,
} = require('../constants/r03Contracts');
const {
  getPermissionsForRole,
  requirePermission,
} = require('../middleware/auth');
const { createMobileAuthGuard, mobileAuthGuard } = require('../middleware/mobileAuth');
const { MAX_FAILED_ATTEMPTS, LOCKOUT_MINUTES } = require('../services/wechatBindingService');
const {
  canViewBoundBusiness,
  getAttachmentDownloadUrl,
  GLOBAL_BUSINESS_ROLES,
} = require('../services/attachmentService');
const {
  reviewActivityInTx,
  reviewActivityWithOutbox,
} = require('../services/activityService');
const inspectionCenterCtl = require('../controllers/hse-inspection-center');
const inspectionCenterService = require('../services/inspectionCenterService');
const {
  resolveMobileCapabilities,
  hasMobilePermission,
} = require('../services/mobilePermissionService');

afterEach(() => {
  jest.clearAllMocks();
});

// ============================================================================
// 1. MOBILE_ROLE_DEFAULT_PERMISSIONS 完整角色×权限矩阵快照与关键边界
// ============================================================================
describe('T2-1 手机端角色默认权限矩阵快照与关键边界（r03Contracts）', () => {
  const EXPECTED_SORTED_SNAPSHOT = {
    admin: [
      'hse:mobile:activity:review',
      'hse:mobile:activity:submit-monthly',
      'hse:mobile:activity:submit-town',
      'hse:mobile:activity:view',
      'hse:mobile:hazard:assign',
      'hse:mobile:hazard:rectify',
      'hse:mobile:hazard:report',
      'hse:mobile:hazard:review',
      'hse:mobile:hazard:view',
      'hse:mobile:patrol:assign',
      'hse:mobile:patrol:rectify',
      'hse:mobile:patrol:review',
      'hse:mobile:patrol:submit',
      'hse:mobile:patrol:view',
    ],
    grid_inspector: [
      'hse:mobile:activity:view',
      'hse:mobile:hazard:rectify',
      'hse:mobile:hazard:view',
      'hse:mobile:patrol:rectify',
      'hse:mobile:patrol:submit',
      'hse:mobile:patrol:view',
    ],
    group_admin: [
      'hse:mobile:activity:view',
      'hse:mobile:hazard:view',
      'hse:mobile:patrol:view',
    ],
    hse_manager: [
      'hse:mobile:activity:review',
      'hse:mobile:activity:submit-monthly',
      'hse:mobile:activity:submit-town',
      'hse:mobile:activity:view',
      'hse:mobile:hazard:assign',
      'hse:mobile:hazard:rectify',
      'hse:mobile:hazard:report',
      'hse:mobile:hazard:review',
      'hse:mobile:hazard:view',
      'hse:mobile:patrol:assign',
      'hse:mobile:patrol:rectify',
      'hse:mobile:patrol:review',
      'hse:mobile:patrol:submit',
      'hse:mobile:patrol:view',
    ],
    manager: [
      'hse:mobile:activity:submit-monthly',
      'hse:mobile:activity:submit-town',
      'hse:mobile:activity:view',
      'hse:mobile:hazard:rectify',
      'hse:mobile:hazard:report',
      'hse:mobile:hazard:view',
      'hse:mobile:patrol:rectify',
      'hse:mobile:patrol:submit',
      'hse:mobile:patrol:view',
    ],
    production: [
      'hse:mobile:activity:submit-monthly',
      'hse:mobile:activity:view',
      'hse:mobile:hazard:rectify',
      'hse:mobile:hazard:view',
      'hse:mobile:patrol:rectify',
      'hse:mobile:patrol:submit',
      'hse:mobile:patrol:view',
    ],
    township_manager: [
      'hse:mobile:activity:submit-monthly',
      'hse:mobile:activity:submit-town',
      'hse:mobile:activity:view',
      'hse:mobile:hazard:rectify',
      'hse:mobile:hazard:report',
      'hse:mobile:hazard:view',
      'hse:mobile:patrol:assign',
      'hse:mobile:patrol:rectify',
      'hse:mobile:patrol:review',
      'hse:mobile:patrol:submit',
      'hse:mobile:patrol:view',
    ],
    viewer: [],
  };

  test('完整角色×权限矩阵 toEqual 显式字面量快照（各角色权限排序后比对）', () => {
    const actual = {};
    for (const role of Object.keys(MOBILE_ROLE_DEFAULT_PERMISSIONS).sort()) {
      actual[role] = [...MOBILE_ROLE_DEFAULT_PERMISSIONS[role]].sort();
    }
    expect(actual).toEqual(EXPECTED_SORTED_SNAPSHOT);
    expect(Object.isFrozen(MOBILE_ROLE_DEFAULT_PERMISSIONS)).toBe(true);
  });

  test('角色键集合精确为 8 个角色；system_admin 不在默认矩阵中；权限码均属于 MOBILE_PERMISSION_CODES 且无重复', () => {
    expect(Object.keys(MOBILE_ROLE_DEFAULT_PERMISSIONS).sort()).toEqual([
      'admin',
      'grid_inspector',
      'group_admin',
      'hse_manager',
      'manager',
      'production',
      'township_manager',
      'viewer',
    ]);
    expect(Object.prototype.hasOwnProperty.call(MOBILE_ROLE_DEFAULT_PERMISSIONS, 'system_admin')).toBe(false);
    for (const [role, perms] of Object.entries(MOBILE_ROLE_DEFAULT_PERMISSIONS)) {
      expect(Array.isArray(perms)).toBe(true);
      expect(new Set(perms).size).toBe(perms.length);
      for (const p of perms) {
        expect(MOBILE_PERMISSION_CODES).toContain(p);
      }
    }
  });

  test('admin 与 hse_manager 持有全部 14 个手机端权限码', () => {
    expect([...MOBILE_ROLE_DEFAULT_PERMISSIONS.admin].sort()).toEqual([...MOBILE_PERMISSION_CODES].sort());
    expect([...MOBILE_ROLE_DEFAULT_PERMISSIONS.hse_manager].sort()).toEqual([...MOBILE_PERMISSION_CODES].sort());
    expect(MOBILE_PERMISSION_CODES.length).toBe(14);
  });

  test('township_manager 边界：有 patrol:assign/review 与 hazard:report，缺 activity:review、hazard:assign、hazard:review', () => {
    const perms = MOBILE_ROLE_DEFAULT_PERMISSIONS.township_manager;
    expect(perms).toHaveLength(11);
    for (const p of [
      'hse:mobile:patrol:submit',
      'hse:mobile:patrol:view',
      'hse:mobile:patrol:assign',
      'hse:mobile:patrol:rectify',
      'hse:mobile:patrol:review',
      'hse:mobile:activity:submit-monthly',
      'hse:mobile:activity:submit-town',
      'hse:mobile:activity:view',
      'hse:mobile:hazard:view',
      'hse:mobile:hazard:report',
      'hse:mobile:hazard:rectify',
    ]) {
      expect(perms).toContain(p);
    }
    for (const p of [
      'hse:mobile:activity:review',
      'hse:mobile:hazard:assign',
      'hse:mobile:hazard:review',
    ]) {
      expect(perms).not.toContain(p);
    }
  });

  test('manager 边界：有 hazard:report 与 submit-town，缺 patrol:assign/review、activity:review、hazard:assign/review', () => {
    const perms = MOBILE_ROLE_DEFAULT_PERMISSIONS.manager;
    expect(perms).toHaveLength(9);
    expect(perms).toContain('hse:mobile:activity:submit-town');
    expect(perms).toContain('hse:mobile:hazard:report');
    for (const p of [
      'hse:mobile:patrol:assign',
      'hse:mobile:patrol:review',
      'hse:mobile:activity:review',
      'hse:mobile:hazard:assign',
      'hse:mobile:hazard:review',
    ]) {
      expect(perms).not.toContain(p);
    }
  });

  test('production 边界：缺 hazard:report（移动端隐患上报）、activity:submit-town 及各类 review/assign', () => {
    const perms = MOBILE_ROLE_DEFAULT_PERMISSIONS.production;
    expect(perms).toHaveLength(7);
    expect(perms).toContain('hse:mobile:activity:submit-monthly');
    expect(perms).toContain('hse:mobile:hazard:rectify');
    expect(perms).toContain('hse:mobile:patrol:submit');
    for (const p of [
      'hse:mobile:hazard:report',
      'hse:mobile:activity:submit-town',
      'hse:mobile:activity:review',
      'hse:mobile:patrol:assign',
      'hse:mobile:patrol:review',
      'hse:mobile:hazard:assign',
      'hse:mobile:hazard:review',
    ]) {
      expect(perms).not.toContain(p);
    }
  });

  test('grid_inspector 边界：6 个巡查/查看/整改码，缺 hazard:report 与培训提交；group_admin 仅 3 个 view；viewer 为空数组', () => {
    expect(MOBILE_ROLE_DEFAULT_PERMISSIONS.grid_inspector).toHaveLength(6);
    expect(MOBILE_ROLE_DEFAULT_PERMISSIONS.grid_inspector).not.toContain('hse:mobile:hazard:report');
    expect(MOBILE_ROLE_DEFAULT_PERMISSIONS.grid_inspector).not.toContain('hse:mobile:activity:submit-monthly');
    expect(MOBILE_ROLE_DEFAULT_PERMISSIONS.group_admin).toEqual([
      'hse:mobile:patrol:view',
      'hse:mobile:activity:view',
      'hse:mobile:hazard:view',
    ]);
    expect(MOBILE_ROLE_DEFAULT_PERMISSIONS.viewer).toEqual([]);
  });

  test('PC 合并现状（auth.js:519-525）：手机端码并入既有角色，system_admin 仍保持 [*] 通配，未扩大既有码', () => {
    expect(getPermissionsForRole('system_admin')).toEqual(['*']);
    for (const role of Object.keys(MOBILE_ROLE_DEFAULT_PERMISSIONS)) {
      const merged = getPermissionsForRole(role);
      for (const mp of MOBILE_ROLE_DEFAULT_PERMISSIONS[role]) {
        expect(merged).toContain(mp);
      }
    }
    // hse_manager 合并手机端码后仍不含 PC 用户/角色管理码
    expect(getPermissionsForRole('hse_manager')).not.toContain('hse:system:users:create');
    expect(getPermissionsForRole('hse_manager')).not.toContain('hse:system:roles:update');
    // 未知角色 fail-closed 返回空数组
    expect(getPermissionsForRole('unknown_dirty_role')).toEqual([]);
    expect(getPermissionsForRole('__proto__')).toEqual([]);
    expect(getPermissionsForRole(null)).toEqual([]);
  });
});

describe('T2-1b 运行时移动端 capabilities（mobilePermissionService.js，/me 与 /menus 实际下发口径）', () => {
  test('resolveMobileCapabilities 对默认矩阵 8 角色下发的 permissions 与 MOBILE_ROLE_DEFAULT_PERMISSIONS 一致', () => {
    for (const role of Object.keys(MOBILE_ROLE_DEFAULT_PERMISSIONS)) {
      const caps = resolveMobileCapabilities({ role });
      expect([...caps.permissions].sort()).toEqual([...MOBILE_ROLE_DEFAULT_PERMISSIONS[role]].sort());
    }
  });

  test('system_admin 通过 [*] 展开全部 14 个移动端码；viewer 权限与菜单为空但 personas 回落 EMPLOYEE', () => {
    const sys = resolveMobileCapabilities('system_admin');
    expect(sys.permissions).toEqual([...MOBILE_PERMISSION_CODES]);
    expect(sys.personas).toEqual(['EMPLOYEE', 'HSE_AUDITOR', 'PROJECT_MANAGER']);

    const viewer = resolveMobileCapabilities({ role: 'viewer' });
    expect(viewer.permissions).toEqual([]);
    expect(viewer.menus).toEqual([]);
    expect(viewer.personas).toEqual(['EMPLOYEE']); // DEFAULT_PERSONAS 回落（mobilePermissionService.js:23,46）

    const unknown = resolveMobileCapabilities({ role: 'unknown_role_xyz' });
    expect(unknown.permissions).toEqual([]);
    expect(unknown.menus).toEqual([]);
    expect(unknown.personas).toEqual(['EMPLOYEE']);
  });

  test('hasMobilePermission 与菜单 hasAnyPermission 现状：group_admin 仅持 view 码也会看到 4 个菜单项', () => {
    expect(hasMobilePermission('township_manager', 'hse:mobile:activity:review')).toBe(false);
    expect(hasMobilePermission('township_manager', 'hse:mobile:hazard:review')).toBe(false);
    expect(hasMobilePermission('hse_manager', 'hse:mobile:activity:review')).toBe(true);
    expect(hasMobilePermission('system_admin', 'hse:mobile:hazard:report')).toBe(true);
    expect(hasMobilePermission('unknown_role_xyz', 'hse:mobile:patrol:view')).toBe(false);

    const groupMenus = resolveMobileCapabilities({ role: 'group_admin' }).menus.map((m) => m.key);
    expect(groupMenus.sort()).toEqual(['hazard', 'patrol', 'records', 'training']);
  });
});

// ============================================================================
// 2. mobileAuthGuard（中间件 mobileAuth.js:44-141）
// ============================================================================
describe('T2-2 mobileAuthGuard 身份链与微信绑定门禁', () => {
  const TEST_APPID = 'wx_unit_test_appid';
  const BOUND_AT_ISO = '2026-12-10T08:00:00.000Z';
  const BOUND_SEC = Math.floor(Date.parse(BOUND_AT_ISO) / 1000);

  function makeRes() {
    const res = { statusCode: null, body: undefined };
    res.status = jest.fn((code) => {
      res.statusCode = code;
      return res;
    });
    res.json = jest.fn((body) => {
      res.body = body;
      return res;
    });
    return res;
  }

  function bearerToken(iat, extra = {}) {
    const payload = { id: 42, username: 'zhangsan', type: 'access', ...extra };
    if (iat != null) payload.iat = iat;
    const opts = iat == null ? { noTimestamp: true, expiresIn: '1h' } : { expiresIn: '1h' };
    return 'Bearer ' + jwt.sign(payload, process.env.JWT_SECRET, opts);
  }

  function makeFakeDb(state = {}) {
    const s = {
      userRows: [{ id: 42, employee_id: 1007 }],
      empRows: [{ id: 1007, name: '张三', is_deleted: false, employee_code: '001007' }],
      failedCount: 0,
      bindingRows: [
        { id: 5, user_id: 42, employee_id: 1007, bind_status: 'active' },
      ],
      activeBindingRows: [
        { id: 5, user_id: 42, employee_id: 1007, bind_status: 'active', bound_at: BOUND_AT_ISO },
      ],
      throwOnBindingLookup: false,
      ...state,
    };
    const calls = [];
    const db = {
      query: jest.fn(async (sql, params) => {
        calls.push({ sql, params });
        if (sql.includes('SELECT id, employee_id FROM public.users WHERE id = $1 AND is_active = true')) {
          return { rows: s.userRows };
        }
        if (sql.includes('SELECT id, name, is_deleted, employee_code FROM public.employee WHERE id = $1')) {
          return { rows: s.empRows };
        }
        if (sql.includes('SELECT username FROM public.users WHERE id = $1')) {
          return { rows: [{ username: 'db_username' }] };
        }
        if (sql.includes('FROM login_attempts')) {
          return { rows: [{ failed_count: String(s.failedCount) }] };
        }
        if (sql.includes('FROM public.wechat_user_bindings')) {
          if (s.throwOnBindingLookup) throw new Error('simulated db connection drop');
          return { rows: s.bindingRows };
        }
        if (sql.includes('FROM wechat_user_bindings') && sql.includes('bind_status = \'active\'')) {
          return { rows: s.activeBindingRows };
        }
        throw new Error('Unexpected SQL in fakeDb: ' + sql);
      }),
    };
    return { db, calls };
  }

  async function runGuard(guard, req) {
    const res = makeRes();
    const next = jest.fn();
    await guard(req, res, next);
    return { res, next };
  }

  test('正常有效身份与 active 绑定放行：严格走 req.user.id → users.employee_id → employee.id 且设置正确 employeeId/actor', async () => {
    const { db, calls } = makeFakeDb();
    const guard = createMobileAuthGuard({ db, appid: TEST_APPID });
    const req = {
      // realName 故意与员工姓名不同：证明身份解析绝不按姓名推断
      user: { id: 42, username: 'zhangsan', realName: '李四（姓名不可信）', role: 'township_manager' },
      headers: { authorization: bearerToken(BOUND_SEC + 60) },
    };

    const { res, next } = await runGuard(guard, req);

    expect(next).toHaveBeenCalledTimes(1);
    expect(res.status).not.toHaveBeenCalled();
    expect(req.employeeIdentity).toEqual({
      ok: true,
      userId: 42,
      employeeId: 1007,
      employeeName: '张三',
      employeeCode: '001007',
    });
    expect(req.actor).toEqual({
      userId: 42,
      employeeId: 1007,
      employeeCode: '001007',
      employeeName: '张三',
      role: 'township_manager',
      username: 'zhangsan',
    });

    const userCall = calls.find((c) => c.sql.includes('FROM public.users WHERE id = $1 AND is_active = true'));
    const empCall = calls.find((c) => c.sql.includes('FROM public.employee WHERE id = $1'));
    expect(userCall.params).toEqual([42]);
    expect(empCall.params).toEqual([1007]); // 来自 users.employee_id=1007，而非 userId=42 或工号 '001007'
    const bindingCalls = calls.filter((c) => c.sql.includes('wechat_user_bindings'));
    expect(bindingCalls).toHaveLength(2);
    for (const bc of bindingCalls) expect(bc.params).toEqual([TEST_APPID, 42]);
    // 未触碰默认 config/db pool
    expect(mockedPool.query).not.toHaveBeenCalled();
  });

  test('未登录 / req.user 缺失 / req.user.id 缺失：401 且不查库', async () => {
    const { db } = makeFakeDb();
    const guard = createMobileAuthGuard({ db, appid: TEST_APPID });
    for (const user of [undefined, null, {}, { id: 0 }]) {
      const { res, next } = await runGuard(guard, { user, headers: {} });
      expect(res.status).toHaveBeenCalledWith(401);
      expect(res.body).toEqual({ code: 401, success: false, message: '未登录或令牌无效', data: null });
      expect(next).not.toHaveBeenCalled();
    }
    expect(db.query).not.toHaveBeenCalled();
  });

  test('导出的单例 mobileAuthGuard 同样对未登录返回 401 且不触达 pool', async () => {
    const res = makeRes();
    const next = jest.fn();
    await mobileAuthGuard({ headers: {} }, res, next);
    expect(res.status).toHaveBeenCalledWith(401);
    expect(res.body.code).toBe(401);
    expect(next).not.toHaveBeenCalled();
    expect(mockedPool.query).not.toHaveBeenCalled();
  });

  test('账号停用/删除（users.is_active=false 查无记录）→ 401 AUTH_USER_NOT_FOUND', async () => {
    const { db } = makeFakeDb({ userRows: [] });
    const guard = createMobileAuthGuard({ db, appid: TEST_APPID });
    const { res, next } = await runGuard(guard, {
      user: { id: 42, username: 'zhangsan', role: 'manager' },
      headers: { authorization: bearerToken(BOUND_SEC + 10) },
    });
    expect(res.status).toHaveBeenCalledWith(401);
    expect(res.body).toEqual({
      code: 401,
      success: false,
      message: '当前登录账号不存在或已停用，请联系管理员处理。',
      data: null,
      errorCode: 'AUTH_USER_NOT_FOUND',
    });
    expect(next).not.toHaveBeenCalled();
  });

  test('账号未绑定员工档案（users.employee_id 为 null）→ 403 EMPLOYEE_NOT_BOUND，拒绝且无姓名回退', async () => {
    const { db, calls } = makeFakeDb({ userRows: [{ id: 42, employee_id: null }] });
    const guard = createMobileAuthGuard({ db, appid: TEST_APPID });
    const { res, next } = await runGuard(guard, {
      user: { id: 42, username: 'zhangsan', realName: '张三', role: 'manager' },
      headers: { authorization: bearerToken(BOUND_SEC + 10) },
    });
    expect(res.status).toHaveBeenCalledWith(403);
    expect(res.body).toEqual({
      code: 403,
      success: false,
      message: '当前登录账号未绑定员工档案，请联系管理员完成绑定。',
      data: null,
      errorCode: 'EMPLOYEE_NOT_BOUND',
    });
    expect(next).not.toHaveBeenCalled();
    expect(calls.some((c) => c.sql.includes('FROM public.employee'))).toBe(false);
  });

  test('员工已软删（employee.is_deleted=true）→ 409 EMPLOYEE_DELETED', async () => {
    const { db } = makeFakeDb({
      empRows: [{ id: 1007, name: '张三', is_deleted: true, employee_code: '001007' }],
    });
    const guard = createMobileAuthGuard({ db, appid: TEST_APPID });
    const { res, next } = await runGuard(guard, {
      user: { id: 42, username: 'zhangsan', role: 'manager' },
      headers: { authorization: bearerToken(BOUND_SEC + 10) },
    });
    expect(res.status).toHaveBeenCalledWith(409);
    expect(res.body).toEqual({
      code: 409,
      success: false,
      message: '当前登录账号绑定的员工档案已失效，请联系管理员处理。',
      data: null,
      errorCode: 'EMPLOYEE_DELETED',
    });
    expect(next).not.toHaveBeenCalled();
  });

  test('员工档案不存在（employee 查无记录）→ 409 EMPLOYEE_NOT_FOUND', async () => {
    const { db } = makeFakeDb({ empRows: [] });
    const guard = createMobileAuthGuard({ db, appid: TEST_APPID });
    const { res, next } = await runGuard(guard, {
      user: { id: 42, username: 'zhangsan', role: 'manager' },
      headers: { authorization: bearerToken(BOUND_SEC + 10) },
    });
    expect(res.status).toHaveBeenCalledWith(409);
    expect(res.body.errorCode).toBe('EMPLOYEE_NOT_FOUND');
    expect(next).not.toHaveBeenCalled();
  });

  test('无微信绑定记录 → 401 WECHAT_BINDING_REQUIRED', async () => {
    const { db } = makeFakeDb({ bindingRows: [] });
    const guard = createMobileAuthGuard({ db, appid: TEST_APPID });
    const { res, next } = await runGuard(guard, {
      user: { id: 42, username: 'zhangsan', role: 'township_manager' },
      headers: { authorization: bearerToken(BOUND_SEC + 10) },
    });
    expect(res.status).toHaveBeenCalledWith(401);
    expect(res.body).toEqual({
      code: 401,
      success: false,
      message: '当前账号未绑定微信，请先完成微信绑定后再访问',
      data: null,
      errorCode: 'WECHAT_BINDING_REQUIRED',
    });
    expect(next).not.toHaveBeenCalled();
  });

  test('微信绑定非 active（bind_status=revoked）或二次复核 active 绑定不存在 → 401 WECHAT_BINDING_REVOKED', async () => {
    const guardState1 = makeFakeDb({
      bindingRows: [{ id: 5, user_id: 42, employee_id: 1007, bind_status: 'revoked' }],
    });
    const guard1 = createMobileAuthGuard({ db: guardState1.db, appid: TEST_APPID });
    const r1 = await runGuard(guard1, {
      user: { id: 42, username: 'zhangsan', role: 'township_manager' },
      headers: { authorization: bearerToken(BOUND_SEC + 10) },
    });
    expect(r1.res.status).toHaveBeenCalledWith(401);
    expect(r1.res.body.errorCode).toBe(ERRORS.WECHAT_BINDING_REVOKED);
    expect(r1.next).not.toHaveBeenCalled();

    const guardState2 = makeFakeDb({ activeBindingRows: [] });
    const guard2 = createMobileAuthGuard({ db: guardState2.db, appid: TEST_APPID });
    const r2 = await runGuard(guard2, {
      user: { id: 42, username: 'zhangsan', role: 'township_manager' },
      headers: { authorization: bearerToken(BOUND_SEC + 10) },
    });
    expect(r2.res.status).toHaveBeenCalledWith(401);
    expect(r2.res.body).toEqual({
      code: 401,
      success: false,
      message: '微信绑定已解绑或失效，请重新登录绑定',
      data: null,
      errorCode: ERRORS.WECHAT_BINDING_REVOKED,
    });
    expect(r2.next).not.toHaveBeenCalled();
  });

  test('iat < bound_at 旧 token → 401 WECHAT_TOKEN_BEFORE_BINDING；边界 iat == floor(bound_at/1000) 放行', async () => {
    const { db } = makeFakeDb();
    const guard = createMobileAuthGuard({ db, appid: TEST_APPID });

    const oldRes = await runGuard(guard, {
      user: { id: 42, username: 'zhangsan', role: 'township_manager' },
      headers: { authorization: bearerToken(BOUND_SEC - 1) },
    });
    expect(oldRes.res.status).toHaveBeenCalledWith(401);
    expect(oldRes.res.body).toEqual({
      code: 401,
      success: false,
      message: '登录令牌签发于当前微信绑定之前，请重新登录',
      data: null,
      errorCode: 'WECHAT_TOKEN_BEFORE_BINDING',
    });
    expect(oldRes.next).not.toHaveBeenCalled();

    const eqRes = await runGuard(guard, {
      user: { id: 42, username: 'zhangsan', role: 'township_manager' },
      headers: { authorization: bearerToken(BOUND_SEC) },
    });
    expect(eqRes.next).toHaveBeenCalledTimes(1);
    expect(eqRes.res.status).not.toHaveBeenCalled();
  });

  test('缺 Bearer 头或无 iat 的 token 按旧 token fail-closed：401 WECHAT_TOKEN_BEFORE_BINDING', async () => {
    const { db } = makeFakeDb();
    const guard = createMobileAuthGuard({ db, appid: TEST_APPID });

    const noHeader = await runGuard(guard, {
      user: { id: 42, username: 'zhangsan', role: 'township_manager' },
      headers: {},
    });
    expect(noHeader.res.status).toHaveBeenCalledWith(401);
    expect(noHeader.res.body.errorCode).toBe('WECHAT_TOKEN_BEFORE_BINDING');
    expect(noHeader.next).not.toHaveBeenCalled();

    const noIat = await runGuard(guard, {
      user: { id: 42, username: 'zhangsan', role: 'township_manager' },
      headers: { authorization: bearerToken(null) },
    });
    expect(noIat.res.status).toHaveBeenCalledWith(401);
    expect(noIat.res.body.errorCode).toBe('WECHAT_TOKEN_BEFORE_BINDING');
    expect(noIat.next).not.toHaveBeenCalled();
  });

  test('绑定员工快照与实时 employeeId 不一致 → 409 EMPLOYEE_MISMATCH', async () => {
    const { db } = makeFakeDb({
      bindingRows: [{ id: 5, user_id: 42, employee_id: 1008, bind_status: 'active' }],
    });
    const guard = createMobileAuthGuard({ db, appid: TEST_APPID });
    const { res, next } = await runGuard(guard, {
      user: { id: 42, username: 'zhangsan', role: 'township_manager' },
      headers: { authorization: bearerToken(BOUND_SEC + 10) },
    });
    expect(res.status).toHaveBeenCalledWith(409);
    expect(res.body).toEqual({
      code: 409,
      success: false,
      message: '微信绑定员工与当前账号员工不一致，请联系管理员核对后重新绑定',
      data: null,
      errorCode: ERRORS.EMPLOYEE_MISMATCH,
    });
    expect(next).not.toHaveBeenCalled();
  });

  test('近 15 分钟失败次数达到上限 → 423 ACCOUNT_LOCKED；查询异常 → 503 不放行', async () => {
    const lockState = makeFakeDb({ failedCount: MAX_FAILED_ATTEMPTS });
    const guardLock = createMobileAuthGuard({ db: lockState.db, appid: TEST_APPID });
    const lockRes = await runGuard(guardLock, {
      user: { id: 42, username: 'zhangsan', role: 'township_manager' },
      headers: { authorization: bearerToken(BOUND_SEC + 10) },
    });
    expect(lockRes.res.status).toHaveBeenCalledWith(423);
    expect(lockRes.res.body.errorCode).toBe(ERRORS.ACCOUNT_LOCKED);
    expect(lockRes.res.body.message).toContain(String(LOCKOUT_MINUTES));
    expect(lockRes.next).not.toHaveBeenCalled();

    const errState = makeFakeDb({ throwOnBindingLookup: true });
    const guardErr = createMobileAuthGuard({ db: errState.db, appid: TEST_APPID });
    const errRes = await runGuard(guardErr, {
      user: { id: 42, username: 'zhangsan', role: 'township_manager' },
      headers: { authorization: bearerToken(BOUND_SEC + 10) },
    });
    expect(errRes.res.status).toHaveBeenCalledWith(503);
    expect(errRes.res.body).toEqual({ code: 503, success: false, message: '身份校验服务暂不可用', data: null });
    expect(errRes.next).not.toHaveBeenCalled();
  });
});

// ============================================================================
// 3. requirePermission（middleware/auth.js:547-575）
// ============================================================================
describe('T2-3 requirePermission 权限码门禁', () => {
  function makeRes() {
    const res = { statusCode: null, body: undefined };
    res.status = jest.fn((code) => {
      res.statusCode = code;
      return res;
    });
    res.json = jest.fn((body) => {
      res.body = body;
      return res;
    });
    return res;
  }

  test('有权限角色调用 next() 放行（admin / hse_manager / system_admin 通配）', () => {
    for (const role of ['admin', 'hse_manager', 'system_admin']) {
      const res = makeRes();
      const next = jest.fn();
      requirePermission('hse:mobile:activity:review')({ user: { id: 1, role } }, res, next);
      expect(next).toHaveBeenCalledTimes(1);
      expect(res.status).not.toHaveBeenCalled();
    }
    // system_admin '*' 对任意码放行
    const nextAny = jest.fn();
    requirePermission('any:custom:permission')({ user: { id: 1, role: 'system_admin' } }, makeRes(), nextAny);
    expect(nextAny).toHaveBeenCalledTimes(1);
  });

  test('按手机端默认矩阵放行的细分角色权限（production / township_manager 正向用例）', () => {
    const cases = [
      ['production', 'hse:mobile:activity:submit-monthly'],
      ['production', 'hse:mobile:hazard:rectify'],
      ['township_manager', 'hse:mobile:patrol:assign'],
      ['township_manager', 'hse:mobile:hazard:report'],
      ['manager', 'hse:mobile:activity:submit-town'],
      ['grid_inspector', 'hse:mobile:patrol:submit'],
      ['group_admin', 'hse:mobile:hazard:view'],
    ];
    for (const [role, code] of cases) {
      const res = makeRes();
      const next = jest.fn();
      requirePermission(code)({ user: { id: 1, role } }, res, next);
      expect(next).toHaveBeenCalledTimes(1);
      expect(res.status).not.toHaveBeenCalled();
    }
  });

  test('无权限角色返回 403 与确切 message（不调用 next）', () => {
    const cases = [
      ['township_manager', 'hse:mobile:activity:review'],
      ['township_manager', 'hse:mobile:hazard:review'],
      ['township_manager', 'hse:mobile:hazard:assign'],
      ['manager', 'hse:mobile:activity:review'],
      ['manager', 'hse:mobile:patrol:assign'],
      ['production', 'hse:mobile:hazard:report'],
      ['production', 'hse:mobile:activity:submit-town'],
      ['grid_inspector', 'hse:mobile:hazard:report'],
      ['group_admin', 'hse:mobile:patrol:submit'],
      ['viewer', 'hse:mobile:patrol:view'],
      ['viewer', 'hse:hazard:create'],
      ['unknown_dirty_role', 'hse:mobile:patrol:view'],
    ];
    for (const [role, code] of cases) {
      const res = makeRes();
      const next = jest.fn();
      requirePermission(code)({ user: { id: 1, role } }, res, next);
      expect(res.status).toHaveBeenCalledWith(403);
      expect(res.body).toEqual({
        success: false,
        code: 403,
        message: '权限不足，缺少权限: ' + code,
      });
      expect(next).not.toHaveBeenCalled();
    }
  });

  test('未认证（req.user 为空）返回 401（按源码实际），不调用 next', () => {
    for (const user of [undefined, null]) {
      const res = makeRes();
      const next = jest.fn();
      requirePermission('hse:mobile:patrol:view')({ user }, res, next);
      expect(res.status).toHaveBeenCalledWith(401);
      expect(res.body).toEqual({ success: false, code: 401, message: '请先登录' });
      expect(next).not.toHaveBeenCalled();
    }
  });
});

// ============================================================================
// 4. 乡镇数据范围过滤（attachmentService.canViewBoundBusiness / getAttachmentDownloadUrl + activityService）
// ============================================================================
describe('T2-4 乡镇数据范围过滤（已导出函数 + mock db 预置行）', () => {
  function makeActivityScopeDb({ participants, town, userDepartment, throwOnParticipants = false }) {
    const calls = [];
    const db = {
      query: jest.fn(async (sql, params) => {
        calls.push({ sql, params });
        if (sql.startsWith('SELECT submitter_user_id, submitter_employee_id, subject_employee_id')) {
          if (throwOnParticipants) throw new Error('db down');
          return { rows: participants ? [participants] : [] };
        }
        if (sql.startsWith('SELECT town, submitter_dept FROM public.training_activity_records')) {
          return { rows: town ? [town] : [] };
        }
        if (sql === 'SELECT department FROM public.users WHERE id = $1') {
          return { rows: userDepartment != null ? [{ department: userDepartment }] : [] };
        }
        throw new Error('Unexpected SQL in activity scope db: ' + sql);
      }),
    };
    return { db, calls };
  }

  const NON_PARTICIPANT_RECORD = {
    submitter_user_id: 999,
    submitter_employee_id: 9001,
    subject_employee_id: 9002,
  };

  test('canViewBoundBusiness(training_activity)：非全局角色同乡镇允许（true），跨乡镇拒绝（false）且以库内 users.department 为准', async () => {
    const baseUser = { id: 501, role: 'township_manager', is_active: true, department: '柴胡店镇' };

    const same = makeActivityScopeDb({
      participants: NON_PARTICIPANT_RECORD,
      town: { town: '城关镇', submitter_dept: '城关镇' },
      userDepartment: '城关镇',
    });
    const sameOk = await canViewBoundBusiness({
      db: same.db,
      user: baseUser,
      employeeId: 5001,
      row: { biz_type: 'training_activity', biz_id: 501 },
    });
    expect(sameOk).toBe(true);
    // 确认传入 SQL 的乡镇/记录参数：town 查询按 biz_id=501，users 部门查询按 uid=501
    const townQuery = same.calls.find((c) => c.sql.startsWith('SELECT town, submitter_dept'));
    const deptQuery = same.calls.find((c) => c.sql === 'SELECT department FROM public.users WHERE id = $1');
    expect(townQuery.params).toEqual([501]);
    expect(deptQuery.params).toEqual([501]);

    // 库内 users.department=柴胡店镇，即使前端 user.department 伪造为城关镇，跨乡镇仍 false
    const cross = makeActivityScopeDb({
      participants: NON_PARTICIPANT_RECORD,
      town: { town: '城关镇', submitter_dept: '城关镇' },
      userDepartment: '柴胡店镇',
    });
    const crossOk = await canViewBoundBusiness({
      db: cross.db,
      user: { ...baseUser, department: '城关镇' },
      employeeId: 5001,
      row: { biz_type: 'training_activity', biz_id: 501 },
    });
    expect(crossOk).toBe(false);

    // 部门后缀「1班」归一化为乡镇名后同乡镇放行
    const suffix = makeActivityScopeDb({
      participants: NON_PARTICIPANT_RECORD,
      town: { town: '城关镇', submitter_dept: '城关镇' },
      userDepartment: '城关镇1班',
    });
    expect(await canViewBoundBusiness({
      db: suffix.db,
      user: baseUser,
      employeeId: 5001,
      row: { biz_type: 'training_activity', biz_id: 501 },
    })).toBe(true);
  });

  test('canViewBoundBusiness(training_activity)：参与者本人可查看；全局角色（admin/hse_manager/system_admin）跨乡镇允许；异常 fail-closed', async () => {
    const selfDb = makeActivityScopeDb({
      participants: { submitter_user_id: 501, submitter_employee_id: 5001, subject_employee_id: null },
      town: { town: '城关镇' },
      userDepartment: '柴胡店镇',
    });
    expect(await canViewBoundBusiness({
      db: selfDb.db,
      user: { id: 501, role: 'viewer', is_active: true },
      employeeId: 5001,
      row: { biz_type: 'training_activity', biz_id: 501 },
    })).toBe(true);

    for (const role of ['admin', 'hse_manager', 'system_admin']) {
      expect(GLOBAL_BUSINESS_ROLES.has(role)).toBe(true);
      const gDb = makeActivityScopeDb({
        participants: NON_PARTICIPANT_RECORD,
        town: { town: '柴胡店镇' },
        userDepartment: '城关镇',
      });
      const ok = await canViewBoundBusiness({
        db: gDb.db,
        user: { id: 88, role, is_active: true },
        employeeId: 8801,
        row: { biz_type: 'training_activity', biz_id: 501 },
      });
      expect(ok).toBe(true);
      // 全局角色凭 activity:review 权限在乡镇比对前放行（attachmentService.js:423-424）
      expect(gDb.calls.some((c) => c.sql === 'SELECT department FROM public.users WHERE id = $1')).toBe(false);
    }

    // 业务查询异常 / 用户部门无法规范化 → fail-closed false
    const errDb = makeActivityScopeDb({ throwOnParticipants: true });
    expect(await canViewBoundBusiness({
      db: errDb.db,
      user: { id: 501, role: 'township_manager' },
      employeeId: 5001,
      row: { biz_type: 'training_activity', biz_id: 501 },
    })).toBe(false);

    const badTownDb = makeActivityScopeDb({
      participants: NON_PARTICIPANT_RECORD,
      town: { town: '城关镇' },
      userDepartment: 'A',
    });
    expect(await canViewBoundBusiness({
      db: badTownDb.db,
      user: { id: 501, role: 'township_manager' },
      employeeId: 5001,
      row: { biz_type: 'training_activity', biz_id: 501 },
    })).toBe(false);
  });

  test('canViewBoundBusiness(patrol)：非全局上传者跨乡镇同样拒绝（false），同乡镇允许；全局审核角色允许', async () => {
    function makePatrolDb(recordTown, userDept) {
      const calls = [];
      return {
        calls,
        query: jest.fn(async (sql, params) => {
          calls.push({ sql, params });
          if (sql.startsWith('SELECT * FROM public.grid_inspection_records WHERE id = $1')) {
            return {
              rows: [{
                id: 701,
                town: recordTown,
                is_deleted: false,
                deleted_at: null,
              }],
            };
          }
          if (sql === 'SELECT department FROM public.users WHERE id = $1') {
            return { rows: [{ department: userDept }] };
          }
          throw new Error('Unexpected SQL in patrol db: ' + sql);
        }),
      };
    }

    const mgr = { id: 501, role: 'manager', is_active: true };
    const row = { biz_type: 'patrol', biz_id: 701, uploader_user_id: 501 };

    const crossDb = makePatrolDb('柴胡店镇', '城关镇');
    expect(await canViewBoundBusiness({ db: crossDb, user: mgr, employeeId: 5001, row })).toBe(false);

    const sameDb = makePatrolDb('城关镇', '城关镇');
    expect(await canViewBoundBusiness({ db: sameDb, user: mgr, employeeId: 5001, row })).toBe(true);

    const hseDb = makePatrolDb('柴胡店镇', '城关镇');
    expect(await canViewBoundBusiness({
      db: hseDb,
      user: { id: 601, role: 'hse_manager', is_active: true },
      employeeId: 6001,
      row: { ...row, uploader_user_id: 999 },
    })).toBe(true);
  });

  test('getAttachmentDownloadUrl：跨乡镇访问 bound 附件抛 403 ATTACHMENT_FORBIDDEN 且不签发 COS URL；同乡镇放行', async () => {
    function makeDownloadDb(userDept) {
      return {
        query: jest.fn(async (sql, params) => {
          if (sql === 'SELECT * FROM public.biz_attachments WHERE id = $1') {
            expect(params).toEqual(['601']);
            return {
              rows: [{
                id: 601,
                status: 'bound',
                biz_type: 'training_activity',
                biz_id: 501,
                bucket: 'hse-private',
                object_key: 'unit-test/key.png',
                mime_type: 'image/png',
                sha256: 'a'.repeat(64),
              }],
            };
          }
          if (sql.startsWith('SELECT submitter_user_id, submitter_employee_id, subject_employee_id')) {
            return { rows: [NON_PARTICIPANT_RECORD] };
          }
          if (sql.startsWith('SELECT town, submitter_dept FROM public.training_activity_records')) {
            return { rows: [{ town: '城关镇', submitter_dept: '城关镇' }] };
          }
          if (sql === 'SELECT department FROM public.users WHERE id = $1') {
            return { rows: [{ department: userDept }] };
          }
          throw new Error('Unexpected SQL in download db: ' + sql);
        }),
      };
    }

    const storageCross = { getSignedUrl: jest.fn().mockResolvedValue('https://example.invalid/signed') };
    let caught = null;
    try {
      await getAttachmentDownloadUrl({
        db: makeDownloadDb('柴胡店镇'),
        storage: storageCross,
        user: { id: 501, role: 'township_manager', is_active: true },
        employeeId: 5001,
        attachmentId: 601,
      });
    } catch (e) {
      caught = e;
    }
    expect(caught).not.toBeNull();
    expect(caught.httpStatus).toBe(403);
    expect(caught.errorCode).toBe(ERRORS.ATTACHMENT_FORBIDDEN);
    expect(caught.message).toBe('无权访问该附件');
    expect(storageCross.getSignedUrl).not.toHaveBeenCalled();

    const storageSame = { getSignedUrl: jest.fn().mockResolvedValue('https://example.invalid/signed-ok') };
    const ok = await getAttachmentDownloadUrl({
      db: makeDownloadDb('城关镇'),
      storage: storageSame,
      user: { id: 501, role: 'township_manager', is_active: true },
      employeeId: 5001,
      attachmentId: 601,
    });
    expect(ok.url).toBe('https://example.invalid/signed-ok');
    expect(ok.attachmentId).toBe('601');
    expect(ok.expiresInSeconds).toBe(600);
    expect(storageSame.getSignedUrl).toHaveBeenCalledTimes(1);
  });

  function makeReviewClient(activityRow) {
    const calls = [];
    const client = {
      release: jest.fn(),
      query: jest.fn(async (sql, params) => {
        calls.push({ sql, params });
        const trimmed = sql.trim();
        if (trimmed === 'BEGIN' || trimmed === 'COMMIT' || trimmed === 'ROLLBACK') {
          return { rows: [] };
        }
        if (trimmed === 'SELECT * FROM public.training_activity_records WHERE id = $1 FOR UPDATE') {
          expect(params).toEqual([501]);
          return { rows: activityRow ? [activityRow] : [] };
        }
        if (trimmed.startsWith('UPDATE public.training_activity_records')) {
          const updated = {
            ...activityRow,
            id: params[0],
            review_status: params[1],
            reviewer_employee_id: params[2],
            reviewer_name: params[3],
            reject_reason: params[4],
            review_note: params[5],
            sync_revision: Number(activityRow.sync_revision || 1) + 1,
          };
          return { rows: [updated] };
        }
        throw new Error('Unexpected SQL in review client: ' + sql);
      }),
    };
    return { client, calls };
  }

  const REVIEW_BASE_ROW = {
    id: 501,
    record_status: 'active',
    review_status: 'pending',
    town: '城关镇',
    activity_kind: 'monthly_training',
    submitter_user_id: 999,
    submitter_employee_id: 9001,
    submitter_name: '原提交人',
    submitter_dept: '城关镇',
    biz_uuid: 'biz-uuid-501',
    record_no: 'TR202612-0001',
    sync_revision: 2,
  };

  test('reviewActivityInTx 乡镇范围（assertActivityRowScope）：非全局跨镇 403 TOWN_SCOPE_FORBIDDEN、同镇允许；全局角色 allowedTowns 默认不限制', async () => {
    const enqueueFn = jest.fn().mockResolvedValue({ id: 1, status: 'pending' });
    const perm = ['hse:mobile:activity:review'];

    // 跨乡镇拒绝
    const cross = makeReviewClient({ ...REVIEW_BASE_ROW, town: '柴胡店镇' });
    let crossErr = null;
    try {
      await reviewActivityInTx(cross.client, {
        activityId: 501,
        actor: { userId: 77, employeeId: 7001, employeeName: '镇主管', role: 'township_manager', permissions: perm },
        reviewStatus: 'approved',
        allowedTowns: ['城关镇'],
        enqueueFn,
      });
    } catch (e) {
      crossErr = e;
    }
    expect(crossErr).not.toBeNull();
    expect(crossErr.httpStatus).toBe(403);
    expect(crossErr.errorCode).toBe('TOWN_SCOPE_FORBIDDEN');
    expect(cross.calls.some((c) => c.sql.trim().startsWith('UPDATE public.training_activity_records'))).toBe(false);
    expect(enqueueFn).not.toHaveBeenCalled();

    // 同乡镇允许
    const same = makeReviewClient({ ...REVIEW_BASE_ROW, town: '城关镇' });
    const sameRes = await reviewActivityInTx(same.client, {
      activityId: 501,
      actor: { userId: 77, employeeId: 7001, employeeName: '镇主管', role: 'township_manager', permissions: perm },
      reviewStatus: 'approved',
      allowedTowns: ['城关镇'],
      enqueueFn,
    });
    expect(sameRes.ok).toBe(true);
    expect(sameRes.reviewStatus).toBe('approved');

    // 全局角色 hse_manager 即使传了 allowedTowns:['城关镇'] 也默认跨镇放行（applyAllowedTownsToGlobal 未开）
    const globalClient = makeReviewClient({ ...REVIEW_BASE_ROW, town: '柴胡店镇' });
    const globalRes = await reviewActivityInTx(globalClient.client, {
      activityId: 501,
      actor: { userId: 1, employeeId: 1001, employeeName: '安环', role: 'hse_manager', permissions: getPermissionsForRole('hse_manager') },
      reviewStatus: 'approved',
      allowedTowns: ['城关镇'],
      enqueueFn,
    });
    expect(globalRes.ok).toBe(true);
  });

  test('现状契约（不修改业务规则）：非全局审核角色未显式给 allowedTowns/rowScopeFilter 时 fail-closed 抛 400 BUSINESS_DECISION_REQUIRED（GBD-16 未裁决）', async () => {
    const { client, calls } = makeReviewClient(REVIEW_BASE_ROW);
    let err = null;
    try {
      await reviewActivityInTx(client, {
        activityId: 501,
        actor: {
          userId: 77,
          employeeId: 7001,
          employeeName: '镇主管',
          role: 'township_manager',
          permissions: ['hse:mobile:activity:review'],
        },
        reviewStatus: 'approved',
      });
    } catch (e) {
      err = e;
    }
    expect(err).not.toBeNull();
    expect(err.httpStatus).toBe(400);
    expect(err.errorCode).toBe('BUSINESS_DECISION_REQUIRED');
    expect(err.gbd).toEqual(['GBD-16', 'GBD-06']);
    expect(calls.some((c) => c.sql.trim().startsWith('UPDATE public.training_activity_records'))).toBe(false);
  });
});

// ============================================================================
// 5. submitter / reviewer 防自审现状（activityService.js:917-1033）
// ============================================================================
describe('T2-5 submitter/reviewer 防自审现状契约（不修改业务规则）', () => {
  function makeSelfReviewClient(activityRow) {
    const calls = [];
    const client = {
      release: jest.fn(),
      query: jest.fn(async (sql, params) => {
        calls.push({ sql, params });
        const trimmed = sql.trim();
        if (trimmed === 'BEGIN' || trimmed === 'COMMIT' || trimmed === 'ROLLBACK') return { rows: [] };
        if (trimmed === 'SELECT * FROM public.training_activity_records WHERE id = $1 FOR UPDATE') {
          return { rows: [{ ...activityRow }] };
        }
        if (trimmed.startsWith('UPDATE public.training_activity_records')) {
          return {
            rows: [{
              ...activityRow,
              review_status: params[1],
              reviewer_employee_id: params[2],
              reviewer_name: params[3],
              reject_reason: params[4],
              review_note: params[5],
              sync_revision: Number(activityRow.sync_revision || 1) + 1,
            }],
          };
        }
        throw new Error('Unexpected SQL: ' + sql);
      }),
    };
    return { client, calls };
  }

  const OWN_ROW = {
    id: 801,
    record_status: 'active',
    review_status: 'pending',
    town: '城关镇',
    activity_kind: 'daily_training',
    submitter_user_id: 1007,
    submitter_employee_id: 2007,
    submitter_name: '自审人',
    submitter_dept: '城关镇',
    biz_uuid: 'self-uuid-801',
    record_no: 'TR-SELF-801',
    sync_revision: 1,
  };

  test('现状契约（不修改业务规则）：reviewActivityInTx 不拦截 submitter_employee_id === actor.employeeId，自提交自审核可通过', async () => {
    const { client, calls } = makeSelfReviewClient(OWN_ROW);
    const enqueueFn = jest.fn().mockResolvedValue({ id: 9, status: 'pending' });
    // 使用 hse_manager 真实默认权限（含 hse:mobile:activity:review）
    const actor = {
      userId: 1007,
      employeeId: 2007,
      employeeName: '自审人',
      role: 'hse_manager',
      permissions: getPermissionsForRole('hse_manager'),
    };
    expect(OWN_ROW.submitter_employee_id).toBe(actor.employeeId);

    const result = await reviewActivityInTx(client, {
      activityId: 801,
      actor,
      reviewStatus: 'approved',
      enqueueFn,
    });

    expect(result.ok).toBe(true);
    expect(result.reviewStatus).toBe('approved');
    expect(Number(result.row.submitter_employee_id)).toBe(2007);
    expect(Number(result.row.reviewer_employee_id)).toBe(2007);
    expect(Number(result.row.submitter_employee_id)).toBe(Number(result.row.reviewer_employee_id));
    const updateCall = calls.find((c) => c.sql.trim().startsWith('UPDATE public.training_activity_records'));
    expect(updateCall.params).toEqual([801, 'approved', 2007, '自审人', null, null]);
    expect(enqueueFn).toHaveBeenCalledTimes(1);
  });

  test('现状契约（不修改业务规则）：reviewActivityWithOutbox 独立事务入口同样无防自审拦截，自审通过并 COMMIT/release', async () => {
    const { client } = makeSelfReviewClient(OWN_ROW);
    const dbPool = { connect: jest.fn().mockResolvedValue(client) };
    const enqueueFn = jest.fn().mockResolvedValue({ id: 10, status: 'pending' });
    const actor = {
      userId: 1007,
      employeeId: 2007,
      employeeName: '自审人',
      role: 'admin',
      permissions: getPermissionsForRole('admin'),
    };

    const result = await reviewActivityWithOutbox({
      dbPool,
      actor,
      activityId: 801,
      reviewStatus: 'approve',
      enqueueFn,
    });

    expect(result.ok).toBe(true);
    expect(result.reviewStatus).toBe('approved');
    expect(Number(result.row.reviewer_employee_id)).toBe(2007);
    expect(dbPool.connect).toHaveBeenCalledTimes(1);
    expect(client.query).toHaveBeenCalledWith('BEGIN');
    expect(client.query).toHaveBeenCalledWith('COMMIT');
    expect(client.query).not.toHaveBeenCalledWith('ROLLBACK');
    expect(client.release).toHaveBeenCalledTimes(1);
  });

  test('现状契约（不修改业务规则）：非全局角色若显式被授予 activity:review 权限且同乡镇，自审同样不被拦截（非全局角色豁免导致）', async () => {
    const { client } = makeSelfReviewClient(OWN_ROW);
    const enqueueFn = jest.fn().mockResolvedValue({ id: 11, status: 'pending' });
    const actor = {
      userId: 1007,
      employeeId: 2007,
      employeeName: '自审人',
      role: 'township_manager',
      permissions: ['hse:mobile:activity:review'], // 显式注入权限码；默认矩阵并无此码
    };
    const result = await reviewActivityInTx(client, {
      activityId: 801,
      actor,
      reviewStatus: 'approved',
      allowedTowns: ['城关镇'],
      enqueueFn,
    });
    expect(result.ok).toBe(true);
    expect(Number(result.row.reviewer_employee_id)).toBe(2007);
  });

  test('现状权限边界：township_manager 默认矩阵无 activity:review 会在审核前 403 FORBIDDEN（零 SQL）；reviewer_employee_id 只取 actor.employeeId', async () => {
    const { client, calls } = makeSelfReviewClient(OWN_ROW);
    const enqueueFn = jest.fn();
    let err = null;
    try {
      await reviewActivityInTx(client, {
        activityId: 801,
        actor: {
          userId: 77,
          employeeId: 7001,
          employeeName: '镇主管',
          role: 'township_manager',
          permissions: getPermissionsForRole('township_manager'),
        },
        reviewStatus: 'approved',
        allowedTowns: ['城关镇'],
        enqueueFn,
      });
    } catch (e) {
      err = e;
    }
    expect(err).not.toBeNull();
    expect(err.httpStatus).toBe(403);
    expect(err.errorCode).toBe('FORBIDDEN');
    expect(calls).toHaveLength(0);
    expect(enqueueFn).not.toHaveBeenCalled();

    // 即使顶层传入伪造 reviewerEmployeeId，审核人也仅取 actor.employeeId（auth/身份口径现状）
    const forged = makeSelfReviewClient(OWN_ROW);
    const r = await reviewActivityInTx(forged.client, {
      activityId: 801,
      actor: {
        userId: 88,
        employeeId: 2088,
        employeeName: '真实审核人',
        role: 'hse_manager',
        permissions: getPermissionsForRole('hse_manager'),
      },
      reviewStatus: 'approved',
      reviewerEmployeeId: 99999,
      enqueueFn,
    });
    expect(Number(r.row.reviewer_employee_id)).toBe(2088);
    expect(r.row.reviewer_employee_id).not.toBe(99999);
  });

  test('现状契约（不修改业务规则）：reviewActivityInTx 源码段（:917-1024）不含 submitter 与 reviewer 的防自审比对', () => {
    const src = fs.readFileSync(path.resolve(__dirname, '../services/activityService.js'), 'utf8').replace(/\r\n/g, '\n');
    const start = src.indexOf('async function reviewActivityInTx(');
    const end = src.indexOf('async function reviewActivityWithOutbox(');
    expect(start).toBeGreaterThan(0);
    expect(end).toBeGreaterThan(start);
    const body = src.slice(start, end);
    expect(body).toContain('assertReviewerIdentityAndPermission(actor, opts)');
    expect(body).toContain('assertActivityRowScope(client, row, actor, opts)');
    expect(body).not.toContain('submitter_employee_id');
    expect(body).not.toContain('submitterEmployeeId');
    expect(body).not.toContain('submitter_user_id');
    expect(body).not.toMatch(/SELF_REVIEW|自审/);

    // 全 server 非测试 JS 源码不存在防自审错误码/文案字面量
    const serviceDir = path.resolve(__dirname, '../services');
    const hits = [];
    for (const name of fs.readdirSync(serviceDir)) {
      if (!name.endsWith('.js')) continue;
      const text = fs.readFileSync(path.join(serviceDir, name), 'utf8');
      if (/SELF_REVIEW|FORBIDDEN_SELF_REVIEW|不能审核本人|不得审核本人/.test(text)) hits.push(name);
    }
    expect(hits).toEqual([]);
  });
});

// ============================================================================
// 6. 安环部门中文硬编码门禁现状（行为测试 + 只读源码现状证据测试）
// ============================================================================
describe('T2-6 安环部门中文硬编码门禁现状', () => {
  function makeCtlRes() {
    const res = { statusCode: null, body: undefined, statusCalls: [] };
    res.status = jest.fn((code) => {
      res.statusCalls.push(code);
      res.statusCode = code;
      return res;
    });
    res.json = jest.fn((body) => {
      res.body = body;
      return res;
    });
    return res;
  }

  test('行为验证：检查中心执行门禁按 role === hse_manager 拦截（403），提示文案硬编码「安环管理部」但与实际 department 无关', async () => {
    const NOT_CONNECTED_BODY = { code: -2, success: false, message: '数据库未连接', data: null };
    const BATCH_NOT_CONNECTED_BODY = {
      code: 0,
      success: true,
      message: '批量创建完成',
      data: { total: 0, success: 0, failed: 0, errors: [] },
    };
    const handlers = [
      ['createInspectionRecord', inspectionCenterCtl.createInspectionRecord, 'createInspectionRecord', NOT_CONNECTED_BODY],
      ['batchCreateInspectionRecords', inspectionCenterCtl.batchCreateInspectionRecords, 'batchCreateInspectionRecords', BATCH_NOT_CONNECTED_BODY],
      ['startInspectionTask', inspectionCenterCtl.startInspectionTask, 'startInspectionTask', NOT_CONNECTED_BODY],
      ['completeInspectionTask', inspectionCenterCtl.completeInspectionTask, 'completeInspectionTask', NOT_CONNECTED_BODY],
      ['completeHazardRecord', inspectionCenterCtl.completeHazardRecord, 'completeHazardRecord', NOT_CONNECTED_BODY],
    ];
    const EXPECTED_MSG = '安环管理部负责监督、协调、检查与复核，不得替代生产单位录入现场检查记录、开始/完成任务或提交整改';

    for (const [label, fn, svcName, notConnectedBody] of handlers) {
      // hse_manager 即使 department 不是安环管理部，仍被 403 拒绝
      for (const dept of ['生产管理部', '安环管理部', undefined]) {
        const res = makeCtlRes();
        await fn({ user: { id: 10, role: 'hse_manager', department: dept }, params: { id: '1' }, body: {} }, res);
        expect(res.statusCalls).toEqual([403]);
        expect(res.body).toEqual({ success: false, code: 403, message: EXPECTED_MSG });
      }
      // 非 hse_manager（如 production 非安环部 或 admin 在安环管理部）不被该纵深门禁拦截，继续走到 isConnected() 分支
      for (const [role, dept] of [['production', '生产管理部'], ['admin', '安环管理部']]) {
        const res = makeCtlRes();
        await fn({ user: { id: 11, role, department: dept }, params: { id: '1' }, body: {} }, res);
        expect(res.statusCalls).not.toContain(403);
        expect(res.body).toEqual(notConnectedBody);
      }
      expect(inspectionCenterService[svcName]).not.toHaveBeenCalled();
      expect(label).toBeTruthy();
    }
  });

  test('现状硬编码证据记录，不修改规则：server 非测试源码中含「安环」的可执行字符串字面量仅 hse-inspection-center.js:13 一处（且判定用 role 而非中文 dept）', () => {
    const serverDir = path.resolve(__dirname, '..');
    const roots = ['middleware', 'controllers', 'services', 'routes', 'utils', 'config', 'schemas'];
    const files = [];
    function walk(dir) {
      for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, ent.name);
        if (ent.isDirectory()) {
          if (ent.name === '__tests__' || ent.name === 'node_modules') continue;
          walk(full);
        } else if (
          ent.isFile() &&
          ent.name.endsWith('.js') &&
          !ent.name.includes('.test.') &&
          !ent.name.includes('.spec.')
        ) {
          files.push(full);
        }
      }
    }
    for (const r of roots) walk(path.join(serverDir, r));
    expect(files.length).toBeGreaterThan(50);

    const literalHits = [];
    for (const file of files) {
      const lines = fs.readFileSync(file, 'utf8').replace(/\r\n/g, '\n').split('\n');
      lines.forEach((line, idx) => {
        const t = line.trim();
        if (t.startsWith('//') || t.startsWith('*') || t.startsWith('/*')) return;
        if (/['"`][^'"`\n]*安环/u.test(line)) {
          literalHits.push({
            file: path.relative(serverDir, file).replace(/\\/g, '/'),
            line: idx + 1,
            text: t,
          });
        }
      });
    }

    expect(literalHits).toEqual([
      {
        file: 'controllers/hse-inspection-center.js',
        line: 13,
        text: "const EXECUTION_DENIED_MESSAGE = '安环管理部负责监督、协调、检查与复核，不得替代生产单位录入现场检查记录、开始/完成任务或提交整改';",
      },
    ]);

    // 同时固定门禁判定行源码证据：denyHseManagerExecution 第 16 行是 req.user.role === 'hse_manager'
    const ctlSrc = fs.readFileSync(path.resolve(serverDir, 'controllers/hse-inspection-center.js'), 'utf8').replace(/\r\n/g, '\n').split('\n');
    expect(ctlSrc[14].trim()).toBe('function denyHseManagerExecution(req, res) {');
    expect(ctlSrc[15].trim()).toBe("if (req.user && req.user.role === 'hse_manager') {");
  });

  test('现状硬编码证据记录，不修改规则：PC /api/hazards 使用 PC 权限码 requirePermission，无「安环管理部」部门门禁', () => {
    const mainSrc = fs.readFileSync(path.resolve(__dirname, '../routes/hazards/main.js'), 'utf8').replace(/\r\n/g, '\n');
    const indexSrc = fs.readFileSync(path.resolve(__dirname, '../routes/hazards.js'), 'utf8').replace(/\r\n/g, '\n');
    expect(mainSrc).not.toContain('安环');
    expect(indexSrc).not.toContain('安环');
    // FIX-09 高危权限码分离的路由字面量证据（routes/hazards/main.js:60-69）
    expect(mainSrc).toContain("router.put('/:id/review', requirePermission('hse:hazard:review'), ctl.review);");
    expect(mainSrc).toContain("router.put('/:id/close', requirePermission('hse:hazard:close'), ctl.close);");
    expect(mainSrc).toContain("router.post('/', requirePermission('hse:hazard:create'), validateBody(createHazardSchema), ctl.create);");
  });

  test('现状硬编码证据记录，不修改规则：旧 CF Worker index.js hazardGate（:3104-3112）硬编码 department === \'安环管理部\'，且不校验 role', () => {
    const workerPath = path.resolve(__dirname, '../../grid-mobile-cloudflare/worker/index.js');
    const src = fs.readFileSync(workerPath, 'utf8').replace(/\r\n/g, '\n');
    const lines = src.split('\n');

    // 精确行号证据：:3104 function hazardGate，:3107 硬编码 deptOk（FIX07 在文件顶部新增 legacy-write-guard import 后整体下移 1 行）
    expect(lines[3103]).toBe('function hazardGate(env, payload, origin) {');
    expect(lines[3106].trim()).toBe("const deptOk = String((payload && payload.department) || '').trim() === '安环管理部';");
    expect(lines[3108].trim()).toBe("return errRes('FORBIDDEN_NOT_HAZARD_DEPT', '隐患整改闭环功能仅对安环管理部人员开放', 403, corsHeaders(origin));");

    const start = src.indexOf('function hazardGate(');
    const end = src.indexOf('\n}', start) + 2;
    expect(start).toBeGreaterThan(0);
    const gateBlock = src.slice(start, end);
    expect(gateBlock).toBe([
      'function hazardGate(env, payload, origin) {',
      "  if (!env.WORKER_SESSION_SECRET) return errRes('SESSION_NOT_CONFIGURED', '会话密钥未配置', 503, corsHeaders(origin));",
      "  if (!payload) return errRes('UNAUTHORIZED', '未认证或登录态失效', 401, corsHeaders(origin));",
      "  const deptOk = String((payload && payload.department) || '').trim() === '安环管理部';",
      '  if (!deptOk) {',
      "    return errRes('FORBIDDEN_NOT_HAZARD_DEPT', '隐患整改闭环功能仅对安环管理部人员开放', 403, corsHeaders(origin));",
      '  }',
      '  return null;',
      '}',
    ].join('\n'));
    // 注释声称 role=公司管理 且 department=安环管理部（:2879，FIX07 import 后 +1），但函数体不含 role 判定
    expect(lines[2878]).toContain('role=公司管理 且 department=安环管理部');
    expect(gateBlock).not.toMatch(/\brole\b/);

    // 候选整改人过滤与指派校验同样硬编码「安环管理部」（FIX07 import 后 +1：:3614、:3688-3689）
    expect(lines[3613]).toContain("String(r.department || '').trim() === '安环管理部'");
    expect(lines[3687].trim()).toBe("if (String(person.department || '').trim() !== '安环管理部') {");
    expect(lines[3688].trim()).toBe("return errRes('FORBIDDEN_NOT_HAZARD_DEPT', '整改人必须属于安环管理部', 403, corsHeaders(origin));");
  });

  test('现状硬编码证据记录，不修改规则：历史保全证据夹具 training.js isAuditor（原:159-162）硬编码「安环管理部」+ 角色双校验（与 hazardGate 口径不一致）', () => {
    // 该证据来自外部未纳入 git 的历史保全文件 training.js；测试只读取仓内显式标注的夹具 JSON，绝不读取任何外部盘路径
    const fixture = require('./__fixtures__/historical-cf-worker-training-isAuditor.fixture.json');
    expect(fixture.fixtureKind).toBe('HISTORICAL_PRESERVATION_EVIDENCE');
    expect(fixture.isHistoricalPreservationEvidence).toBe(true);
    expect(fixture.isCurrentGitTrackedSource).toBe(false);
    expect(fixture.provenance.originalFileGitTracked).toBe(false);
    expect(fixture.provenance.originalRelativePath).toBe('grid-mobile-cloudflare/worker/training.js');
    expect(fixture.provenance.originalFileSha256).toMatch(/^[0-9a-f]{64}$/);

    const crypto = require('crypto');
    const sha256Text = (s) => crypto.createHash('sha256').update(Buffer.from(s, 'utf8')).digest('hex');
    const block159To162 = [159, 160, 161, 162].map((n) => fixture.lines1Based[String(n)]).join('\n');
    expect(sha256Text(block159To162)).toBe(fixture.provenance.isAuditorBlockSha256);
    expect(sha256Text(fixture.lines1Based['1297'])).toBe(fixture.provenance.auditEntranceLineSha256);

    expect(fixture.lines1Based['159']).toBe('function isAuditor(session) {');
    expect(fixture.lines1Based['160'].trim()).toBe("return String((session && session.department) || '').trim() === '安环管理部'");
    expect(fixture.lines1Based['161'].trim()).toBe("&& ['管理员', '公司管理'].includes(String((session && session.role) || ''));");

    const auditorBlock = block159To162;
    expect(auditorBlock).toBe([
      'function isAuditor(session) {',
      "  return String((session && session.department) || '').trim() === '安环管理部'",
      "    && ['管理员', '公司管理'].includes(String((session && session.role) || ''));",
      '}',
    ].join('\n'));

    // 审核入口非 isAuditor 拒绝 403 FORBIDDEN_NOT_AUDITOR（历史保全文件原 :1297）
    expect(fixture.lines1Based['1297']).toContain("if (!isAuditor(session)) return errRes('FORBIDDEN_NOT_AUDITOR', '培训审核仅对安环管理部开放', 403, corsHeaders(origin));");

    // 测试源自身静态守卫：本测试文件不得包含外部盘回退路径字面量，也不得运行时读取外部 training.js 文件
    const selfSrc = fs.readFileSync(__filename, 'utf8');
    expect(selfSrc).not.toContain(['G:', 'hse-dashboard'].join('/'));
    expect(selfSrc).not.toContain(['G:', 'hse-dashboard'].join('\\'));
    expect(selfSrc).not.toMatch(/existsSync\([^)]*training\.js/);
    expect(selfSrc).not.toMatch(/readFileSync\([^)]*training\.js/);

    // 行为等价推演（仅依据上述字面量条件做纯布尔求值，不导入 ESM Worker、不读外部源文件）：
    // isAuditor 要求 department === '安环管理部' 且 role ∈ {管理员, 公司管理}；经理 + 安环管理部为 false，而 hazardGate 对任意 role 放行。
    const isAuditorExpr = (s) =>
      String((s && s.department) || '').trim() === '安环管理部' &&
      ['管理员', '公司管理'].includes(String((s && s.role) || ''));
    expect(isAuditorExpr({ department: '安环管理部', role: '公司管理' })).toBe(true);
    expect(isAuditorExpr({ department: '安环管理部', role: '经理' })).toBe(false);
    expect(isAuditorExpr({ department: '城关镇', role: '公司管理' })).toBe(false);
  });
});
