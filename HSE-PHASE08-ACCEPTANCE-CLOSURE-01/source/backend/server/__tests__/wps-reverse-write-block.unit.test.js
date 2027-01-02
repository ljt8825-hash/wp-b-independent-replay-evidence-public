'use strict';

/**
 * P1-01 任务卡验收单测：封闭 WPS 反向写入逃生口（REVERSE_WRITE_ENABLED 不可复活）。
 *
 * 对应任务卡 acceptance：
 *   1. REVERSE_WRITE_ENABLED = true / false / 未设（及大小写/异常变形）下任何 WPS 写接口均拒绝，
 *      WPS HTTP 写与飞书 HTTP 写 mock 调用次数均为 0（且 token 请求也为 0）；
 *   2. WPS→PG 单向 pull 函数单测仍正常通过，只读拉取不被误伤；
 *   3. `/api/wps-grid-sync/push` 恒 410（仅本地 Express + supertest Mock 路由验证，绝不请求线上/5876）。
 *
 * 说明：b40 基线中本文件尚不存在（03 任务卡标 [拟新增]，附录 L 与 plan-reconciled augFiles 已纳入 P1-01）。
 */

const express = require('express');
const request = require('supertest');
const jwt = require('jsonwebtoken');

const mockPoolQuery = jest.fn();
const mockPoolConnect = jest.fn();
const mockIsConnected = jest.fn(() => true);
const mockResolveAuthenticatedEmployee = jest.fn();
const mockResolveCurrentEmployee = jest.fn();

jest.mock('../config/db', () => ({
  pool: {
    query: (...args) => mockPoolQuery(...args),
    connect: (...args) => mockPoolConnect(...args),
  },
  isConnected: (...args) => mockIsConnected(...args),
  testConnection: jest.fn(async () => true),
}));

jest.mock('../services/authenticatedEmployeeResolver', () => ({
  resolveAuthenticatedEmployee: (...args) => mockResolveAuthenticatedEmployee(...args),
}));

jest.mock('../services/currentEmployeeContext', () => ({
  resolveCurrentEmployee: (...args) => mockResolveCurrentEmployee(...args),
}));

jest.mock('../routes/audit', () => ({
  auditLog: jest.fn(async () => ({})),
}));

jest.mock('../services/gridScope', () => ({
  ...jest.requireActual('../services/gridScope'),
  deriveGridIdForEmployee: jest.fn(async () => ({ status: 'ok', gridId: 55 })),
}));

const ENV_KEYS = [
  'WPS_GRID_DATA_SOURCE',
  'WPS_GRID_SYNC',
  'REVERSE_WRITE_ENABLED',
  'WPS_APP_ID',
  'WPS_APP_SECRET',
  'WPS_DBSHEET_FILE_ID',
  'WPS_DBSHEET_SHEET_ID',
  'FEISHU_SYNC_ENABLED',
];
const savedEnv = {};
for (const k of ENV_KEYS) savedEnv[k] = process.env[k];

let fetchSpy;

function loadFresh({ wpsSource = 'false', reverseWrite, wpsGridSync } = {}) {
  jest.resetModules();
  for (const k of ENV_KEYS) {
    if (savedEnv[k] === undefined) delete process.env[k];
    else process.env[k] = savedEnv[k];
  }
  process.env.FEISHU_SYNC_ENABLED = 'false';
  if (wpsSource === undefined) delete process.env.WPS_GRID_DATA_SOURCE;
  else process.env.WPS_GRID_DATA_SOURCE = wpsSource;
  if (wpsGridSync === undefined) delete process.env.WPS_GRID_SYNC;
  else process.env.WPS_GRID_SYNC = wpsGridSync;
  process.env.WPS_APP_ID = 'test-app-id';
  process.env.WPS_APP_SECRET = 'test-app-secret';
  process.env.WPS_DBSHEET_FILE_ID = 'file_test_unit';
  process.env.WPS_DBSHEET_SHEET_ID = '12345';
  if (reverseWrite === undefined) delete process.env.REVERSE_WRITE_ENABLED;
  else process.env.REVERSE_WRITE_ENABLED = reverseWrite;

  return {
    wpsClient: require('../services/wpsClient'),
    gridDataSource: require('../services/wps/gridDataSource'),
    siteMgmtService: require('../services/siteMgmtService'),
    gridRepo: require('../services/wps/gridInspectionRepository'),
    gridService: require('../services/wps/gridInspectionService'),
    adapter: require('../services/wps/wpsDbsheetAdapter'),
    pullEngine: require('../services/wpsGridPullEngine'),
    syncService: require('../services/wpsGridSyncService'),
    siteMgmtRoutes: require('../routes/site-mgmt'),
    wpsGridSyncRouter: require('../routes/wps-grid-sync'),
    wpsDbsheetRouter: require('../routes/wps-dbsheet'),
    authModule: require('../middleware/auth'),
  };
}

beforeEach(() => {
  mockPoolQuery.mockReset().mockImplementation(async (sql) => {
    const s = String(sql);
    if (s.includes('FROM token_blacklist')) return { rows: [], rowCount: 0 };
    if (s.includes('FROM users WHERE id')) {
      return { rows: [{ id: 1, username: 'admin', role: 'admin', real_name: '管理员', is_active: true }], rowCount: 1 };
    }
    return { rows: [], rowCount: 0 };
  });
  mockPoolConnect.mockReset().mockRejectedValue(new Error('UNEXPECTED_POOL_CONNECT'));
  mockIsConnected.mockReset().mockReturnValue(true);
  mockResolveAuthenticatedEmployee.mockResolvedValue({ ok: true, employeeId: 100, employeeName: '测试员' });
  mockResolveCurrentEmployee.mockResolvedValue({
    ok: true,
    context: { employeeId: 100, employeeName: '测试员', operationUnit: '城关镇', position: '专员' },
  });
  fetchSpy = jest.fn(async (url) => {
    throw new Error('UNEXPECTED_NETWORK_EGRESS: ' + String(url));
  });
  global.fetch = fetchSpy;
});

afterEach(() => {
  jest.restoreAllMocks();
  delete global.fetch;
  for (const k of ENV_KEYS) {
    if (savedEnv[k] === undefined) delete process.env[k];
    else process.env[k] = savedEnv[k];
  }
});

const ERR_410 = { code: 'REVERSE_WRITE_DISABLED', httpStatus: 410, statusCode: 410 };
const REC = '/v7/coop/dbsheet/file_test_unit/sheets/12345/records';

function httpWriteCalls() {
  return fetchSpy.mock.calls.filter(([url, opts = {}]) => {
    const u = String(url);
    const method = String(opts.method || 'GET').toUpperCase();
    if (u.includes('/oauth2/token')) return false;
    if (/feishu|larksuite/i.test(u)) return method !== 'GET';
    if (/\/records\/list_by_page(?:\?|$)/i.test(u) || method === 'GET') return false;
    return true;
  });
}

describe('P1-01 验收 1：REVERSE_WRITE_ENABLED=true/false/未设及异常变形，任何 WPS 写接口均拒绝且 HTTP 写=0', () => {
  test.each([
    ['true', 'true'],
    ['false', 'false'],
    ['undefined(未设)', undefined],
    ['TRUE', 'TRUE'],
    ['1', '1'],
    [' true ', ' true '],
    ['yes', 'yes'],
    ['空串', ''],
  ])('REVERSE_WRITE_ENABLED=%s：底层/适配层/仓储/演练全部写入口拒绝且 WPS/飞书 HTTP 写均为 0', async (_label, reverseWrite) => {
    const { wpsClient, gridDataSource, adapter, gridRepo, gridService } = loadFresh({
      wpsSource: 'false',
      reverseWrite,
    });

    expect(wpsClient.isReverseWriteEnabled()).toBe(false);
    expect(gridDataSource.isReverseWriteEnabled()).toBe(false);

    await expect(wpsClient.createRecords([{ a: 1 }])).rejects.toMatchObject(ERR_410);
    await expect(wpsClient.updateRecords([{ id: 'r1', fields: { a: 2 } }])).rejects.toMatchObject(ERR_410);
    await expect(wpsClient.deleteRecords(['r1'])).rejects.toMatchObject(ERR_410);
    await expect(wpsClient.request('POST', `${REC}/create`, {})).rejects.toMatchObject(ERR_410);
    await expect(wpsClient.request('POST', `${REC}/batch_delete`, { records: ['r1'] })).rejects.toMatchObject(ERR_410);
    await expect(wpsClient.request('PUT', `${REC}/update`, {})).rejects.toMatchObject(ERR_410);

    await expect(adapter.createRecord([{ a: 1 }])).rejects.toMatchObject(ERR_410);
    await expect(adapter.updateRecord('r1', { a: 2 })).rejects.toMatchObject(ERR_410);
    await expect(adapter.deleteRecord(['r1'])).rejects.toMatchObject(ERR_410);

    await expect(gridRepo.create({ user: { id: 1 }, data: { areaTeam: 'A' } })).rejects.toMatchObject(ERR_410);
    await expect(gridRepo.update('r1', { areaTeam: 'B' })).rejects.toMatchObject(ERR_410);
    await expect(gridRepo.remove(['r1'])).rejects.toMatchObject(ERR_410);
    await expect(gridRepo.clearAll()).rejects.toMatchObject(ERR_410);

    await expect(gridService.integrationTest()).rejects.toMatchObject(ERR_410);
    await expect(gridService.cleanupTestRecords()).rejects.toMatchObject(ERR_410);

    // token 请求也是 0，因此 WPS HTTP 写、飞书 HTTP 写与任何出站请求全为 0
    expect(fetchSpy).toHaveBeenCalledTimes(0);
    expect(httpWriteCalls()).toHaveLength(0);
    expect(mockPoolConnect).not.toHaveBeenCalled();
  });

  test.each([
    ['true', 'true'],
    ['false', 'false'],
    ['undefined(未设)', undefined],
  ])('ds=wps 且 REVERSE_WRITE_ENABLED=%s 时 HTTP 路由 6 个写端点全部 410，WPS/飞书写 mock=0', async (_label, reverseWrite) => {
    const { siteMgmtRoutes, wpsDbsheetRouter } = loadFresh({ wpsSource: 'true', reverseWrite });
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      req.user = { id: 1, username: 'admin', role: 'admin' };
      next();
    });
    app.use('/api/site-mgmt', siteMgmtRoutes);
    app.use('/api/wps/dbsheet', wpsDbsheetRouter);

    const responses = [
      await request(app).post('/api/site-mgmt/grid-records').send({ areaTeam: 'A' }),
      await request(app).put('/api/site-mgmt/grid-records/w1').send({ areaTeam: 'B' }),
      await request(app).delete('/api/site-mgmt/grid-records').send({ ids: ['w1'] }),
      await request(app).delete('/api/site-mgmt/grid-records/all').send({ confirmText: '清空全部台账' }),
      await request(app).post('/api/wps/dbsheet/integration-test').send({}),
      await request(app).post('/api/wps/dbsheet/cleanup').send({}),
    ];
    for (const r of responses) {
      expect(r.status).toBe(410);
      expect(r.body.code).toBe('REVERSE_WRITE_DISABLED');
    }
    expect(fetchSpy).toHaveBeenCalledTimes(0);
    expect(httpWriteCalls()).toHaveLength(0);
  });
});

describe('P1-01 验收 2：WPS→PG 单向 pull 函数与只读拉取仍正常通过', () => {
  test('pullWpsToPg(dryRun) 在 REVERSE_WRITE_ENABLED=true 下正常从 WPS 拉取并统计，PG 只读 SELECT、0 WPS 写', async () => {
    const { pullEngine, syncService } = loadFresh({ wpsSource: 'false', reverseWrite: 'true', wpsGridSync: 'true' });
    expect(pullEngine.isEnabled()).toBe(true);
    expect(pullEngine.REVERSE_WRITE_ENABLED).toBe(false);

    mockPoolQuery.mockImplementation(async (sql) => {
      const s = String(sql);
      if (s.includes('to_regclass')) {
        return { rows: [{ a: 'grid_inspection_records', b: 'grid_record_sync_map' }], rowCount: 1 };
      }
      if (s.includes('pg_indexes')) {
        return { rows: [{ indexdef: 'CREATE UNIQUE INDEX ux_wps ON grid_record_sync_map (wps_record_id, wps_file_id)' }], rowCount: 1 };
      }
      return { rows: [], rowCount: 0 };
    });

    const wpsRecords = [
      { id: 'w_pull_1', fields: { 编号: 'L9001', 姓名: '张三', 日期: '2026-09-03', 三违行为: '未戴安全帽' } },
      { id: 'w_pull_2', fields: { 编号: 'L9002', 姓名: '李四', 日期: '2026-09-04', 三违行为: '无三违行为' } },
    ];
    fetchSpy.mockImplementation(async (url, opts = {}) => {
      const u = String(url);
      if (u.includes('/oauth2/token')) {
        return { ok: true, status: 200, json: async () => ({ access_token: 'tok-pull-ok', expires_in: 7200 }) };
      }
      if (u.includes('/list_by_page')) {
        expect(String(opts.method).toUpperCase()).toBe('POST');
        return { ok: true, status: 200, json: async () => ({ code: 0, data: { records: wpsRecords } }) };
      }
      throw new Error('Pull 意外命中非只读 URL: ' + u);
    });

    const report = await pullEngine.pullWpsToPg({ dryRun: true });
    expect(report.direction).toBe('wps->pg');
    expect(report.dryRun).toBe(true);
    expect(report.skipped).toBeFalsy();
    expect(report.ok).toBe(true);
    expect(report.errors).toEqual([]);
    expect(report.totalWps).toBe(2);
    expect(report.pulled).toBe(2);
    expect(report.pgDeleted).toBe(0);
    expect(report.wpsDeleted).toBe(0);

    // facade 转发同样走单向 pull
    const viaFacade = await syncService.pullFromWps({ dryRun: true, limit: 1 });
    expect(viaFacade.direction).toBe('wps->pg');
    expect(viaFacade.totalWps).toBe(2);
    expect(viaFacade.pulled).toBe(1);
    expect(viaFacade.ok).toBe(true);

    // PG 侧只发出 SELECT，无 INSERT/UPDATE/DELETE，也未开启写事务 client
    const allSql = mockPoolQuery.mock.calls.map(([sql]) => String(sql).trim());
    expect(allSql.length).toBeGreaterThan(0);
    for (const sql of allSql) expect(sql.toUpperCase().startsWith('SELECT')).toBe(true);
    expect(mockPoolConnect).not.toHaveBeenCalled();

    // WPS 侧仅有 token 与 list_by_page，无任何写端点
    const urls = fetchSpy.mock.calls.map(([u]) => String(u));
    expect(urls.some((u) => u.includes('list_by_page'))).toBe(true);
    expect(urls.some((u) => /records\/(create|update|delete|batch_delete)/.test(u))).toBe(false);
  });
});

describe('P1-01 验收 3：/api/wps-grid-sync/push 恒 410（仅本地 Mock 路由）', () => {
  test.each([
    ['true', 'true'],
    ['false', 'false'],
    ['undefined(未设)', undefined],
  ])('REVERSE_WRITE_ENABLED=%s：本地挂载路由 POST /api/wps-grid-sync/push 恒 410（无 token 先被 authMiddleware 拦 401）', async (_label, reverseWrite) => {
    const { wpsGridSyncRouter, authModule } = loadFresh({ wpsSource: 'false', reverseWrite });
    const app = express();
    app.use(express.json());
    app.use('/api', authModule.authMiddleware);
    app.use('/api/wps-grid-sync', wpsGridSyncRouter);

    const token = jwt.sign(
      { type: 'access', id: 1, username: 'admin', role: 'admin' },
      authModule.JWT_SECRET,
      { expiresIn: '10m', jwtid: 'jti-push-ban-' + String(reverseWrite) }
    );

    const noAuth = await request(app).post('/api/wps-grid-sync/push').send({});
    expect(noAuth.status).toBe(401);

    const authed = await request(app)
      .post('/api/wps-grid-sync/push')
      .set('Authorization', 'Bearer ' + token)
      .send({});
    expect(authed.status).toBe(410);
    expect(authed.body.code).toBe(410);
    expect(authed.body.data).toMatchObject({ code: 'REVERSE_WRITE_DISABLED' });
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(httpWriteCalls()).toHaveLength(0);
  });
});
