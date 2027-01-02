/**
 * HSE-CORE-FIVE-ACCEPTANCE-FINAL-FIX-01 / A 线
 * 事故写入口统一安全闸门 —— 真实 Express 路由链测试
 *
 * 证明：
 *   1. POST / PUT / PATCH / DELETE 在结构未就绪时统一 503 SCHEMA_NOT_READY；
 *   2. DELETE 覆盖：事故、整改记录、调查记录、附件；
 *   3. 拒绝写入时 controller 未执行、数据库无任何 DML；
 *   4. 结构探测抛错时 fail-closed（503，reason=SCHEMA_PROBE_FAILED）；
 *   5. GET 列表 / 详情不受影响。
 */
jest.mock('../config/db', () => ({
  __esModule: true,
  pool: { query: jest.fn(), connect: jest.fn() },
  isConnected: jest.fn(() => true),
  testConnection: jest.fn(),
}));

const express = require('express');
const request = require('supertest');
const { pool } = require('../config/db');

const CONTROLLER_METHODS = [
  'statsAll', 'statsYearly', 'unsettled', 'statsLegacy', 'exportCsv', 'list', 'teams',
  'personnelSearch', 'suggestTeam', 'categoryNature', 'suggestParty', 'detail', 'create',
  'update', 'remove', 'rectifications', 'createRectification', 'updateRectification',
  'deleteRectification', 'submitRectification', 'verifyRectification', 'listInvestigations',
  'createInvestigation', 'updateInvestigationRecord', 'deleteInvestigationRecord',
  'updateInvestigation', 'closeAccident', 'attachments', 'uploadAttachment',
  'deleteAttachment', 'versions',
];

const ctl = {};
CONTROLLER_METHODS.forEach((name) => {
  ctl[name] = jest.fn((req, res) => res.json({ success: true, code: 0, data: { id: req.params.id || null, list: [] } }));
});
jest.mock('../controllers/accidentController', () => ctl);

let app;
let sqlLog = [];
let schemaRows = [{ table_name: 'accidents', column_name: 'id' }];
let probeError = null;

beforeAll(() => {
  app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    req.user = { id: 1, username: 'admin', role: 'admin' };
    next();
  });
  app.use('/api/accidents', require('../routes/accidents'));
});

beforeEach(() => {
  sqlLog = [];
  probeError = null;
  schemaRows = [{ table_name: 'accidents', column_name: 'id' }];
  Object.values(ctl).forEach((fn) => fn.mockClear());
  pool.query.mockReset();
  pool.query.mockImplementation((sql) => {
    const s = String(sql);
    sqlLog.push(s);
    if (/information_schema\.columns/i.test(s)) {
      if (probeError) return Promise.reject(probeError);
      return Promise.resolve({ rows: schemaRows, rowCount: schemaRows.length });
    }
    return Promise.resolve({ rows: [], rowCount: 0 });
  });
});

const dml = () => sqlLog.filter((s) => /^\s*(INSERT|UPDATE|DELETE)\b/i.test(s));
const ddl = () => sqlLog.filter((s) => /^\s*(CREATE|ALTER|DROP|TRUNCATE)\b/i.test(s));
const controllerCalled = () => Object.values(ctl).some((fn) => fn.mock.calls.length > 0);

const WRITE_CASES = [
  ['POST', '/api/accidents', 'create'],
  ['PUT', '/api/accidents/159', 'update'],
  ['PATCH', '/api/accidents/159', null],
  ['DELETE', '/api/accidents/159', 'remove'],
  ['DELETE', '/api/accidents/159/rectifications/9', 'deleteRectification'],
  ['DELETE', '/api/accidents/159/investigations/9', 'deleteInvestigationRecord'],
  ['DELETE', '/api/accidents/159/attachments/9', 'deleteAttachment'],
];

describe('事故写入口统一 503（真实路由链）', () => {
  test.each(WRITE_CASES)('%s %s → 503 SCHEMA_NOT_READY，无 controller / DML / DDL', async (method, urlPath, ctlName) => {
    const res = await request(app)[method.toLowerCase()](urlPath).send({ reason: 'final-fix' });

    expect(res.status).toBe(503);
    expect(res.body.code).toBe('SCHEMA_NOT_READY');
    expect(res.body.success).toBe(false);

    expect(controllerCalled()).toBe(false);
    if (ctlName) expect(ctl[ctlName]).not.toHaveBeenCalled();
    expect(dml()).toEqual([]);
    expect(ddl()).toEqual([]);
  });

  test('结构探测异常 → fail-closed 503（SCHEMA_PROBE_FAILED），不进入 controller', async () => {
    probeError = new Error('information_schema unavailable');
    const res = await request(app).delete('/api/accidents/159');

    expect(res.status).toBe(503);
    expect(res.body.code).toBe('SCHEMA_NOT_READY');
    expect(res.body.data?.reason).toBe('SCHEMA_PROBE_FAILED');
    expect(controllerCalled()).toBe(false);
    expect(dml()).toEqual([]);
  });

  test('GET 列表不受闸门影响', async () => {
    const res = await request(app).get('/api/accidents');
    expect(res.status).toBe(200);
    expect(ctl.list).toHaveBeenCalledTimes(1);
  });

  test('GET 详情不受闸门影响', async () => {
    const res = await request(app).get('/api/accidents/159');
    expect(res.status).toBe(200);
    expect(ctl.detail).toHaveBeenCalledTimes(1);
  });
});
