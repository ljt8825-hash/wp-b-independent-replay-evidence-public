/**
 * 现场管理后端写接口授权闭环测试（2026-12-02）
 *
 * 目标：证明 /api/site-mgmt 下三违、消防设施、交通安全评估、驾驶员违章、
 * 驾驶员三违扣分、驾驶员月度考核、网格区域的写接口均在 controller/service 之前
 * 完成业务授权；无权限 403、未登录 401、未知角色 fail-closed，且拒绝时不触发写操作。
 *
 * 采用 mock DB + mock controller，真实经过 Express 路由与 requirePermission 中间件。
 */
jest.mock('../config/db', () => ({
  pool: { query: jest.fn() },
  isConnected: () => false,
  testConnection: jest.fn(),
}));

jest.mock('../controllers/siteMgmtController', () => {
  const ok = (req, res) =>
    res.json({ success: true, code: 0, data: { ok: true } });
  const names = [
    'violationList', 'violationDetail', 'violationCreate', 'violationUpdate', 'violationDelete',
    'fireEquipmentList', 'fireEquipmentDetail', 'fireEquipmentCreate', 'fireEquipmentUpdate', 'fireEquipmentDelete',
    'driverAssessmentList', 'driverAssessmentDetail', 'driverAssessmentCreate', 'driverAssessmentUpdate',
    'driverAssessmentDelete', 'driverAssessmentRenumber',
    'driverViolationList', 'driverViolationDetail', 'driverViolationCreate', 'driverViolationUpdate', 'driverViolationDelete',
    'driverThreeViolationList', 'driverThreeViolationDetail', 'driverThreeViolationCreate',
    'driverThreeViolationUpdate', 'driverThreeViolationDelete',
    'driverMonthlyList', 'driverMonthlyDetail', 'driverMonthlyCreate', 'driverMonthlyUpdate', 'driverMonthlyDelete',
    'gridAreaList', 'gridAreaFilterOptions', 'gridAreaDetail', 'gridAreaCreate', 'gridAreaUpdate', 'gridAreaDelete',
    'gridRecordList', 'gridRecordDetail', 'gridRecordFilterOptions', 'gridRecordUpdate', 'gridRecordCreate', 'gridRecordDelete', 'gridRecordPurge',
    'siteStats',
  ];
  const mod = {};
  names.forEach((n) => { mod[n] = jest.fn(ok); });
  return mod;
});

const request = require('supertest');
const jwt = require('jsonwebtoken');

const app = require('../app');
const { pool } = require('../config/db');
const ctl = require('../controllers/siteMgmtController');

function tokenFor(role) {
  return jwt.sign(
    { type: 'access', id: 100, username: 'qa_' + role, role },
    process.env.JWT_SECRET,
    { expiresIn: '1h', jwtid: 'site-auth-' + Math.random().toString(36).slice(2) },
  );
}

function userRow(role) {
  return {
    id: 100,
    username: 'qa_' + role,
    real_name: 'QA ' + role,
    role,
    department: 'QA',
    phone: '',
    email: '',
    avatar: null,
    is_active: true,
  };
}

/** authMiddleware：1) 黑名单查询 2) 当前用户查询 */
function authAs(role) {
  pool.query.mockResolvedValueOnce({ rows: [] });
  pool.query.mockResolvedValueOnce({ rows: [userRow(role)] });
}

const WRITE_CASES = [
  // 注：/api/site-mgmt/violations 为遗留内存实现，已统一返回 410（见下方废弃用例），
  // 不再参与写授权闭环；正式三违写接口为 /api/violations。
  { name: 'fire-equipment', method: 'post', path: '/api/site-mgmt/fire-equipment', fn: 'fireEquipmentCreate' },
  { name: 'fire-equipment', method: 'put', path: '/api/site-mgmt/fire-equipment/1', fn: 'fireEquipmentUpdate' },
  { name: 'fire-equipment', method: 'delete', path: '/api/site-mgmt/fire-equipment/1', fn: 'fireEquipmentDelete' },
  { name: 'driver-assessments', method: 'post', path: '/api/site-mgmt/driver-assessments', fn: 'driverAssessmentCreate' },
  { name: 'driver-assessments', method: 'put', path: '/api/site-mgmt/driver-assessments/1', fn: 'driverAssessmentUpdate' },
  { name: 'driver-assessments', method: 'delete', path: '/api/site-mgmt/driver-assessments/1', fn: 'driverAssessmentDelete' },
  { name: 'driver-assessments/renumber', method: 'post', path: '/api/site-mgmt/driver-assessments/renumber', fn: 'driverAssessmentRenumber' },
  { name: 'driver-violations', method: 'post', path: '/api/site-mgmt/driver-violations', fn: 'driverViolationCreate' },
  { name: 'driver-violations', method: 'put', path: '/api/site-mgmt/driver-violations/1', fn: 'driverViolationUpdate' },
  { name: 'driver-violations', method: 'delete', path: '/api/site-mgmt/driver-violations/1', fn: 'driverViolationDelete' },
  { name: 'driver-three-violations', method: 'post', path: '/api/site-mgmt/driver-three-violations', fn: 'driverThreeViolationCreate' },
  { name: 'driver-three-violations', method: 'put', path: '/api/site-mgmt/driver-three-violations/1', fn: 'driverThreeViolationUpdate' },
  { name: 'driver-three-violations', method: 'delete', path: '/api/site-mgmt/driver-three-violations/1', fn: 'driverThreeViolationDelete' },
  { name: 'driver-monthly', method: 'post', path: '/api/site-mgmt/driver-monthly', fn: 'driverMonthlyCreate' },
  { name: 'driver-monthly', method: 'put', path: '/api/site-mgmt/driver-monthly/1', fn: 'driverMonthlyUpdate' },
  { name: 'driver-monthly', method: 'delete', path: '/api/site-mgmt/driver-monthly/1', fn: 'driverMonthlyDelete' },
  { name: 'grid-areas', method: 'post', path: '/api/site-mgmt/grid-areas', fn: 'gridAreaCreate' },
  { name: 'grid-areas', method: 'put', path: '/api/site-mgmt/grid-areas/1', fn: 'gridAreaUpdate' },
  { name: 'grid-areas', method: 'delete', path: '/api/site-mgmt/grid-areas/1', fn: 'gridAreaDelete' },
];

const ALLOWED = ['system_admin', 'admin'];
const DENIED = ['hse_manager', 'township_manager', 'manager', 'production', 'grid_inspector', 'viewer', 'unknown_role', 'auditor_typo'];

describe('现场管理写接口授权闭环', () => {
  beforeEach(() => {
    pool.query.mockReset();
    jest.clearAllMocks();
  });

  test('遗留内存三违端点 /api/site-mgmt/violations 全方法安全废弃（410 Gone）', async () => {
    const cases = [
      ['get', '/api/site-mgmt/violations'],
      ['get', '/api/site-mgmt/violations/1'],
      ['post', '/api/site-mgmt/violations'],
      ['put', '/api/site-mgmt/violations/1'],
      ['delete', '/api/site-mgmt/violations/1'],
    ];
    for (const [method, path] of cases) {
      pool.query.mockReset();
      authAs('admin');
      const res = await request(app)[method](path).set('Authorization', 'Bearer ' + tokenFor('admin')).send({});
      expect(res.statusCode).toBe(410);
      expect(res.body.code).toBe(410);
      expect(String(res.body.message)).toContain('/api/violations');
    }
    expect(ctl.violationList).not.toHaveBeenCalled();
    expect(ctl.violationCreate).not.toHaveBeenCalled();
    expect(ctl.violationUpdate).not.toHaveBeenCalled();
    expect(ctl.violationDelete).not.toHaveBeenCalled();
  });

  test('未登录访问任一写接口返回 401，且不触发写操作', async () => {
    for (const c of WRITE_CASES) {
      const res = await request(app)[c.method](c.path).send({});
      expect(res.statusCode).toBe(401);
      expect(ctl[c.fn]).not.toHaveBeenCalled();
    }
    expect(pool.query).not.toHaveBeenCalled();
  });

  test.each(DENIED)('角色 %s 访问全部写接口返回 403，且不触发写操作', async (role) => {
    for (const c of WRITE_CASES) {
      pool.query.mockReset();
      authAs(role);
      const res = await request(app)[c.method](c.path).set('Authorization', 'Bearer ' + tokenFor(role)).send({});
      expect(res.statusCode).toBe(403);
      expect(res.body.code).toBe(403);
      expect(ctl[c.fn]).not.toHaveBeenCalled();
    }
  });

  test.each(ALLOWED)('角色 %s 可进入全部写接口（controller 被调用）', async (role) => {
    for (const c of WRITE_CASES) {
      pool.query.mockReset();
      jest.clearAllMocks();
      authAs(role);
      const res = await request(app)[c.method](c.path).set('Authorization', 'Bearer ' + tokenFor(role)).send({});
      expect(res.statusCode).toBe(200);
      expect(ctl[c.fn]).toHaveBeenCalledTimes(1);
    }
  });

  test('不同业务模块权限不能相互替代：模块级 hse:site:create/update/delete 不覆盖子模块写接口', async () => {
    // township_manager / manager 持有模块级 hse:site:create/update/delete，但无子模块写码
    for (const role of ['township_manager', 'manager']) {
      for (const name of ['fire-equipment', 'driver-assessments', 'grid-areas']) {
        const c = WRITE_CASES.find((x) => x.name === name && x.method === 'post');
        pool.query.mockReset();
        authAs(role);
        const res = await request(app).post(c.path).set('Authorization', 'Bearer ' + tokenFor(role)).send({});
        expect(res.statusCode).toBe(403);
        expect(ctl[c.fn]).not.toHaveBeenCalled();
      }
    }
  });

  test('renumber 独立校验：无 update 权限的角色被拒，有权限角色可执行', async () => {
    authAs('township_manager');
    const denied = await request(app)
      .post('/api/site-mgmt/driver-assessments/renumber')
      .set('Authorization', 'Bearer ' + tokenFor('township_manager'))
      .send({});
    expect(denied.statusCode).toBe(403);
    expect(ctl.driverAssessmentRenumber).not.toHaveBeenCalled();

    pool.query.mockReset();
    authAs('admin');
    const ok = await request(app)
      .post('/api/site-mgmt/driver-assessments/renumber')
      .set('Authorization', 'Bearer ' + tokenFor('admin'))
      .send({});
    expect(ok.statusCode).toBe(200);
    expect(ctl.driverAssessmentRenumber).toHaveBeenCalledTimes(1);
  });

  test('FIX-01：hse_manager 不持有七类现场管理生产执行写权限，但仍保留监督类权限', () => {
    const { getPermissionsForRole } = require('../middleware/auth');
    const hsePerms = getPermissionsForRole('hse_manager');
    for (const c of WRITE_CASES) {
      // 22 个写接口对应的权限码（renumber 复用 driver-assessment:update）
      const codeByModule = {
        violations: 'hse:site:violations',
        'fire-equipment': 'hse:site:fire',
        'driver-assessments': 'hse:site:driver-assessment',
        'driver-assessments/renumber': 'hse:site:driver-assessment',
        'driver-violations': 'hse:site:driver-violation',
        'driver-three-violations': 'hse:site:driver-three-violation',
        'driver-monthly': 'hse:site:driver-monthly',
        'grid-areas': 'hse:site:grid-area',
      };
      const suffix = c.method === 'post' ? 'create' : c.method === 'put' ? 'update' : 'delete';
      const code = codeByModule[c.name] + ':' + suffix;
      expect(hsePerms).not.toContain(code);
    }
    // 原有合法权限不受影响
    expect(hsePerms).toEqual(expect.arrayContaining([
      'hse:overview:view',
      'hse:hazard:view',
      'hse:hazard:statistics:view',
      'hse:hazard:review',
      'hse:hazard:close',
      'hse:site:violations:view',
      'hse:site:inspection:view',
      'hse:inspection:task:execute',
    ]));
    // 模块级旧站点写码仍保留（未在本轮范围内改动）
    expect(hsePerms).toContain('hse:site:create');
  });

  test('FIX-01：admin 显式持有全部 21 个现场管理写权限码，system_admin 保持通配', () => {
    const { getPermissionsForRole, ROLE_PERMISSIONS_MAP } = require('../middleware/auth');
    const adminPerms = getPermissionsForRole('admin');
    for (const c of WRITE_CASES) {
      const codeByModule = {
        violations: 'hse:site:violations',
        'fire-equipment': 'hse:site:fire',
        'driver-assessments': 'hse:site:driver-assessment',
        'driver-assessments/renumber': 'hse:site:driver-assessment',
        'driver-violations': 'hse:site:driver-violation',
        'driver-three-violations': 'hse:site:driver-three-violation',
        'driver-monthly': 'hse:site:driver-monthly',
        'grid-areas': 'hse:site:grid-area',
      };
      const suffix = c.method === 'post' ? 'create' : c.method === 'put' ? 'update' : 'delete';
      expect(adminPerms).toContain(codeByModule[c.name] + ':' + suffix);
    }
    expect(ROLE_PERMISSIONS_MAP.system_admin).toEqual(['*']);
  });

  test('缺失角色上下文（role=null）fail-closed 403', async () => {
    pool.query.mockReset();
    pool.query.mockResolvedValueOnce({ rows: [] });
    pool.query.mockResolvedValueOnce({ rows: [{ ...userRow('viewer'), role: null }] });
    const res = await request(app)
      .post('/api/site-mgmt/fire-equipment')
      .set('Authorization', 'Bearer ' + tokenFor(null))
      .send({});
    expect(res.statusCode).toBe(403);
    expect(ctl.fireEquipmentCreate).not.toHaveBeenCalled();
  });

  test('grid-records 原有权限边界不回退', async () => {
    authAs('viewer');
    const denied = await request(app)
      .post('/api/site-mgmt/grid-records')
      .set('Authorization', 'Bearer ' + tokenFor('viewer'))
      .send({});
    expect(denied.statusCode).toBe(403);

    pool.query.mockReset();
    authAs('grid_inspector');
    const allowed = await request(app)
      .post('/api/site-mgmt/grid-records')
      .set('Authorization', 'Bearer ' + tokenFor('grid_inspector'))
      .send({});
    expect(allowed.statusCode).toBe(200);
    expect(ctl.gridRecordCreate).toHaveBeenCalledTimes(1);
  });

  test('grid-records/all purge 仍要求 grid:purge + admin 角色（不会因本次改动放宽）', async () => {
    authAs('grid_inspector');
    const denied = await request(app)
      .delete('/api/site-mgmt/grid-records/all')
      .set('Authorization', 'Bearer ' + tokenFor('grid_inspector'))
      .send({});
    expect(denied.statusCode).toBe(403);
    expect(ctl.gridRecordPurge).not.toHaveBeenCalled();
  });
});
