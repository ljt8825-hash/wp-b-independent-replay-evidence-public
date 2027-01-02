/**
 * FIX-04（HSE-RISK-MAP-WRITE-AUTH-FIX-04）风险管控写端点鉴权路由级单测
 *
 * 目的：验证 main.js 上所有写端点确实经过**真实** requireRole('admin','hse_manager')
 * 中间件，而非仅做源码文本匹配。仅 mock controller（避免加载真实 service/DB）与
 * upload（避免 multer 文件落盘）；requireRole 直接来自 server/middleware/auth.js。
 *
 * 覆盖：admin 放行 / hse_manager 放行 / 未登录 401 / viewer 403 / 角色缺失 403 /
 *       删除·导入·附件·generate-hazard 权限 / 附件鉴权先于上传 / 业务校验仍生效 /
 *       GET 读端点不被误锁 / API 拒绝码（success=false, code, message）。
 * 不连数据库、不产生落盘文件。
 */
const express = require('express');
const request = require('supertest');
const fs = require('fs');
const path = require('path');

const CONTROLLER_HANDLERS = [
  'statsAll', 'statsLevel', 'statsType', 'riskExport', 'list', 'detail', 'create', 'update',
  'remove', 'importRecords', 'attachments', 'uploadAttachment', 'deleteAttachment',
  'versions', 'assess', 'relatedHazards', 'generateHazard', 'ruleLevels',
  'ruleAssessmentMethods', 'ruleControlMeasures', 'ruleCategories',
  'ruleResponsibilityMatrix', 'ruleAssessmentScales', 'ruleAll',
];

// 仅 mock controller；返回统一 200 + handler 名，便于断言“确实进入了业务层”。
jest.mock('../../controllers/riskControlController', () => {
  const names = [
    'statsAll', 'statsLevel', 'statsType', 'riskExport', 'list', 'detail', 'create', 'update',
    'remove', 'importRecords', 'attachments', 'uploadAttachment', 'deleteAttachment',
    'versions', 'assess', 'relatedHazards', 'generateHazard', 'ruleLevels',
    'ruleAssessmentMethods', 'ruleControlMeasures', 'ruleCategories',
    'ruleResponsibilityMatrix', 'ruleAssessmentScales', 'ruleAll',
  ];
  const ctl = {};
  for (const name of names) {
    ctl[name] = jest.fn((req, res) => res.status(200).json({ success: true, handler: name }));
  }
  return ctl;
});

// mock 上传中间件，记录请求阶段 upload 中间件是否真正执行（用于证明鉴权先于文件上传）。
jest.mock('../../middleware/upload', () => {
  const state = { calls: 0 };
  const single = jest.fn(() => (req, res, next) => {
    state.calls += 1;
    req.__uploadInvoked = true;
    next();
  });
  return { uploadDocument: { single }, __state: state };
});

const router = require('./main');
const ctl = require('../../controllers/riskControlController');
const { __state: uploadState } = require('../../middleware/upload');

// 真实 requireRole 中间件来自 auth.js；此断言确保 mock 未误伤鉴权实现。
const { requireRole } = require('../../middleware/auth');
expect(typeof requireRole).toBe('function');

/** 模拟 app.js 全局 authMiddleware 已解析出 req.user；user=undefined 表示匿名。 */
function makeApp(user) {
  const app = express();
  app.use(express.json());
  app.use((req, res, next) => {
    if (user !== undefined) req.user = user;
    next();
  });
  app.use('/api/risk-control', router);
  return app;
}

const WRITE_CASES = [
  // HSE-P1-BUSINESS-WRITE-VALIDATION-CLOSURE-01：POST / 已加 validateBody，
  // 空对象会在进入 controller 前被 400 拦截，因此此用例需携带合法最小载荷。
  { name: '创建 POST /', method: 'post', route: '/', source: '/', handler: 'create', body: { name: '测试风险点', level: '四级', area: '城区', measures: '测试管控措施' } },
  { name: '更新 PUT /:id', method: 'put', route: '/R0001', source: '/:id', handler: 'update' },
  { name: '删除 DELETE /:id', method: 'delete', route: '/R0001', source: '/:id', handler: 'remove' },
  { name: '导入 POST /import', method: 'post', route: '/import', source: '/import', handler: 'importRecords' },
  { name: '附件上传 POST /:id/attachments', method: 'post', route: '/R0001/attachments', source: '/:id/attachments', handler: 'uploadAttachment' },
  { name: '附件删除 DELETE /:id/attachments/:aid', method: 'delete', route: '/R0001/attachments/A0001', source: '/:id/attachments/:aid', handler: 'deleteAttachment' },
  { name: '评估 PUT /:id/assess（既有）', method: 'put', route: '/R0001/assess', source: '/:id/assess', handler: 'assess' },
  { name: '生成隐患 POST /:id/generate-hazard', method: 'post', route: '/R0001/generate-hazard', source: '/:id/generate-hazard', handler: 'generateHazard' },
];

const ROLES_ALLOWED = [
  { label: 'admin', user: { id: 1, username: 'u_admin', role: 'admin' } },
  { label: 'hse_manager', user: { id: 2, username: 'u_safety', role: 'hse_manager' } },
];

beforeEach(() => {
  jest.clearAllMocks();
  uploadState.calls = 0;
});

describe('FIX-04 写端点权限矩阵（真实 requireRole 中间件）', () => {
  for (const { label, user } of ROLES_ALLOWED) {
    test(`${label}：全部写端点放行并进入业务层`, async () => {
      const app = makeApp(user);
      for (const c of WRITE_CASES) {
        const res = await request(app)[c.method]('/api/risk-control' + c.route).send(c.body || {});
        expect(res.status).toBe(200);
        expect(res.body).toMatchObject({ success: true, handler: c.handler });
        expect(ctl[c.handler]).toHaveBeenCalledTimes(1);
      }
    });
  }

  test('viewer：全部写端点 403 且业务层未被调用', async () => {
    const app = makeApp({ id: 3, username: 'u_viewer', role: 'viewer' });
    for (const c of WRITE_CASES) {
      const res = await request(app)[c.method]('/api/risk-control' + c.route).send({});
      expect(res.status).toBe(403);
      expect(res.body).toMatchObject({
        success: false,
        code: 403,
        message: '权限不足，无法执行此操作',
      });
      expect(ctl[c.handler]).not.toHaveBeenCalled();
    }
  });

  test('未登录（无 req.user）：全部写端点 401，拒绝码 401', async () => {
    const app = makeApp(undefined);
    for (const c of WRITE_CASES) {
      const res = await request(app)[c.method]('/api/risk-control' + c.route).send({});
      expect(res.status).toBe(401);
      expect(res.body).toMatchObject({ success: false, code: 401, message: '请先登录' });
      expect(ctl[c.handler]).not.toHaveBeenCalled();
    }
  });

  test('角色缺失（req.user 无 role 字段）：全部写端点 403', async () => {
    const app = makeApp({ id: 4, username: 'u_no_role' });
    for (const c of WRITE_CASES) {
      const res = await request(app)[c.method]('/api/risk-control' + c.route).send({});
      expect(res.status).toBe(403);
      expect(res.body.code).toBe(403);
      expect(ctl[c.handler]).not.toHaveBeenCalled();
    }
  });

  test('GET 读端点不被误锁：viewer 仍可访问规则字典', async () => {
    const app = makeApp({ id: 3, username: 'u_viewer', role: 'viewer' });
    const res = await request(app).get('/api/risk-control/rules/levels');
    expect(res.status).toBe(200);
    expect(res.body.handler).toBe('ruleLevels');
    expect(ctl.ruleLevels).toHaveBeenCalledTimes(1);
  });
});

describe('FIX-04 鉴权顺序与业务逻辑保持', () => {
  test('附件上传：鉴权先于文件上传，未授权不触发 upload', async () => {
    const viewerApp = makeApp({ id: 3, username: 'u_viewer', role: 'viewer' });
    const denied = await request(viewerApp)
      .post('/api/risk-control/R0001/attachments')
      .send({});
    expect(denied.status).toBe(403);
    expect(uploadState.calls).toBe(0);
    expect(ctl.uploadAttachment).not.toHaveBeenCalled();

    const adminApp = makeApp({ id: 1, username: 'u_admin', role: 'admin' });
    const ok = await request(adminApp)
      .post('/api/risk-control/R0001/attachments')
      .send({});
    expect(ok.status).toBe(200);
    expect(uploadState.calls).toBe(1);
    expect(ctl.uploadAttachment).toHaveBeenCalledTimes(1);
  });

  test('业务校验仍生效：授权用户进入 controller 后返回的业务 400 原样透出', async () => {
    ctl.create.mockImplementationOnce((req, res) =>
      res.status(400).json({ success: false, code: 400, message: '业务校验：缺少必填字段' })
    );
    const app = makeApp({ id: 1, username: 'u_admin', role: 'admin' });
    const res = await request(app)
      .post('/api/risk-control/')
      .send({ name: '测试风险点', level: '四级', area: '城区', measures: '测试管控措施' });
    expect(res.status).toBe(400);
    expect(res.body).toMatchObject({ success: false, code: 400, message: '业务校验：缺少必填字段' });
    expect(ctl.create).toHaveBeenCalledTimes(1);
  });

  // HSE-P1-BUSINESS-WRITE-VALIDATION-CLOSURE-01：空载荷必须在进入 controller 前被 400 拒绝
  test('POST / 空对象：validateBody 先行拦截（400，未进入 controller）', async () => {
    const app = makeApp({ id: 1, username: 'u_admin', role: 'admin' });
    const res = await request(app).post('/api/risk-control/').send({});
    expect(res.status).toBe(400);
    expect(res.body).toMatchObject({ success: false, code: 400, message: '请求参数校验失败' });
    expect(Array.isArray(res.body.errors)).toBe(true);
    expect(ctl.create).not.toHaveBeenCalled();
  });
});

describe('FIX-04 静态结构核验（绑定完整性）', () => {
  test('全部写端点均绑定 requireRole，读端点未被误加', () => {
    const src = fs.readFileSync(path.join(__dirname, 'main.js'), 'utf8');
    const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    for (const c of WRITE_CASES) {
      const re = new RegExp(
        `router\\.${c.method}\\(\\s*'${escapeRe(c.source)}'\\s*,\\s*requireRole\\('admin',\\s*'hse_manager'\\)`
      );
      expect(src).toMatch(re);
    }
    // 7 个新增写端点 + 1 个既有 assess 端点 = 8 处同样策略。
    const hits = src.match(/requireRole\('admin', 'hse_manager'\)/g) || [];
    expect(hits).toHaveLength(8);
    // GET 读端点保持无角色门禁。
    expect(src).toMatch(/router\.get\('\/rules\/levels', ctl\.ruleLevels\)/);
  });
});
