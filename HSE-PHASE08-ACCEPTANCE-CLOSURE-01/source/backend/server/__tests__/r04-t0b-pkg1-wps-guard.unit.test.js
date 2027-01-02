'use strict';

/**
 * PKG-1 WPS 反向写旁路封堵单测：
 *   - REVERSE_WRITE_ENABLED !== 'true' 时：siteMgmtService / gridInspectionRepository /
 *     gridInspectionService / wpsClient / Express 路由全部拒绝且不发任何 WPS HTTP 请求（fetch 调用为 0 或仅只读）
 *   - REVERSE_WRITE_ENABLED === 'true' 时（测试 Mock fetch）：写请求按预期转发
 *   - WPS 只读拉取路径与正常 PG 写路径不受误伤
 * 不连接任何真实 PG、WPS 或外部网络。
 */

jest.mock('../config/db', () => ({
  pool: { query: jest.fn(), connect: jest.fn() },
  isConnected: jest.fn(() => true),
  testConnection: jest.fn(),
}));

jest.mock('../services/authenticatedEmployeeResolver', () => ({
  resolveAuthenticatedEmployee: jest.fn(async () => ({
    ok: true,
    employeeId: 100,
    employeeName: '测试巡查员',
  })),
}));

jest.mock('../routes/audit', () => ({
  auditLog: jest.fn(async () => {}),
}));

jest.mock('../services/currentEmployeeContext', () => ({
  resolveCurrentEmployee: jest.fn(async () => ({
    ok: true,
    context: {
      employeeId: 100,
      employeeName: '测试巡查员',
      operationUnit: '城关镇',
      position: '专员',
    },
  })),
}));

jest.mock('../services/gridScope', () => ({
  ...jest.requireActual('../services/gridScope'),
  deriveGridIdForEmployee: jest.fn(async () => ({ status: 'ok', gridId: 55 })),
}));

const express = require('express');
const request = require('supertest');

const ENV_KEYS = [
  'WPS_GRID_DATA_SOURCE',
  'REVERSE_WRITE_ENABLED',
  'WPS_APP_ID',
  'WPS_APP_SECRET',
  'WPS_DBSHEET_FILE_ID',
  'WPS_DBSHEET_SHEET_ID',
];
const savedEnv = {};
for (const k of ENV_KEYS) savedEnv[k] = process.env[k];

let fetchSpy;

function loadFresh({ wpsSource = 'false', reverseWrite } = {}) {
  jest.resetModules();
  for (const k of ENV_KEYS) {
    if (savedEnv[k] === undefined) delete process.env[k];
    else process.env[k] = savedEnv[k];
  }
  process.env.WPS_GRID_DATA_SOURCE = wpsSource;
  process.env.WPS_APP_ID = 'test-app-id';
  process.env.WPS_APP_SECRET = 'test-app-secret';
  process.env.WPS_DBSHEET_FILE_ID = 'file_test_unit';
  process.env.WPS_DBSHEET_SHEET_ID = '12345';
  if (reverseWrite === undefined) delete process.env.REVERSE_WRITE_ENABLED;
  else process.env.REVERSE_WRITE_ENABLED = reverseWrite;

  return {
    siteMgmtService: require('../services/siteMgmtService'),
    siteMgmtController: require('../controllers/siteMgmtController'),
    siteMgmtRoutes: require('../routes/site-mgmt/main'),
    wpsClient: require('../services/wpsClient'),
    gridRepo: require('../services/wps/gridInspectionRepository'),
    gridService: require('../services/wps/gridInspectionService'),
    gridDataSource: require('../services/wps/gridDataSource'),
    wpsDbsheetRouter: require('../routes/wps-dbsheet'),
    dbMock: require('../config/db'),
  };
}

beforeEach(() => {
  fetchSpy = jest.fn(async () => {
    throw new Error('UNEXPECTED_REAL_HTTP_FETCH');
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

describe('PKG-1 WPS 直写旁路：开关关闭（REVERSE_WRITE_ENABLED !== true）一律拒绝且不发 HTTP 写', () => {
  test.each(['undefined', 'false', '1', 'TRUE', 'true', 'True', 'yes', ''])('REVERSE_WRITE_ENABLED=%s：siteMgmtService 四个写函数在 ds=wps 下返回 410 拒绝，gridWps 零调用', async (val) => {
    const reverseWrite = val === 'undefined' ? undefined : val;
    const { siteMgmtService, dbMock } = loadFresh({ wpsSource: 'true', reverseWrite });
    const { getGridDataSourceMode } = require('../services/wps/gridDataSource');
    expect(getGridDataSourceMode()).toBe('wps');

    const user = { id: 1, username: 'admin', role: 'admin' };
    const r1 = await siteMgmtService.gridRecordCreate({ areaTeam: '城关镇' }, { user });
    const r2 = await siteMgmtService.gridRecordUpdate('abc-wps-id', { reportStatus: '已整改' }, { user });
    const r3 = await siteMgmtService.gridRecordDelete({ ids: ['abc-wps-id'] }, {}, {}, { user });
    const r4 = await siteMgmtService.gridRecordPurge({ confirmText: '清空全部台账' }, { user });

    for (const r of [r1, r2, r3, r4]) {
      expect(r.httpStatus).toBe(410);
      expect(r.error.code).toBe('REVERSE_WRITE_DISABLED');
      expect(r.error.data.code).toBe('REVERSE_WRITE_DISABLED');
    }
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(dbMock.pool.query).not.toHaveBeenCalled();
  });

  test('Express HTTP 路由实证：PUT/POST/DELETE /grid-records 与 purge、wps-dbsheet integration-test/cleanup 均拒绝且 fetch=0', async () => {
    const { siteMgmtRoutes, wpsDbsheetRouter } = loadFresh({ wpsSource: 'true', reverseWrite: 'false' });
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      req.user = { id: 1, username: 'admin', role: 'admin', permissions: ['*'] };
      next();
    });
    app.use('/api/site-mgmt', siteMgmtRoutes);
    app.use('/api/wps/dbsheet', wpsDbsheetRouter);

    const responses = [
      await request(app).post('/api/site-mgmt/grid-records').send({ areaTeam: 'A' }),
      await request(app).put('/api/site-mgmt/grid-records/wps1').send({ areaTeam: 'B' }),
      await request(app).delete('/api/site-mgmt/grid-records').send({ ids: ['wps1'] }),
      await request(app).delete('/api/site-mgmt/grid-records/all').send({ confirmText: '清空全部台账' }),
      await request(app).post('/api/wps/dbsheet/integration-test').send({}),
      await request(app).post('/api/wps/dbsheet/cleanup').send({}),
    ];
    for (const res of responses) {
      expect(res.status).toBe(410);
      expect(res.body.code).toBe('REVERSE_WRITE_DISABLED');
    }
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  test('底层 wpsClient 写方法与 request 直写端点硬阻断，且连 access_token 都不请求；只读 list_by_page/schema 正常放行', async () => {
    const { wpsClient, gridRepo, gridService } = loadFresh({ wpsSource: 'false', reverseWrite: undefined });

    await expect(wpsClient.createRecords([{ a: 1 }])).rejects.toMatchObject({ code: 'REVERSE_WRITE_DISABLED' });
    await expect(wpsClient.updateRecords([{ id: 'r1', fields: { a: 2 } }])).rejects.toMatchObject({ code: 'REVERSE_WRITE_DISABLED' });
    await expect(wpsClient.deleteRecords(['r1'])).rejects.toMatchObject({ code: 'REVERSE_WRITE_DISABLED' });
    await expect(wpsClient.request('POST', '/v7/coop/dbsheet/file_test_unit/sheets/12345/records/create', {})).rejects.toMatchObject({ code: 'REVERSE_WRITE_DISABLED' });
    await expect(wpsClient.request('POST', '/v7/coop/dbsheet/file_test_unit/sheets/12345/records/batch_delete', { records: ['r1'] })).rejects.toMatchObject({ code: 'REVERSE_WRITE_DISABLED' });
    // 绕过 adapter 直接调 repository / integrationTest / cleanup 同样拦截
    await expect(gridRepo.create({ user: { id: 1 }, data: { areaTeam: 'A' } })).rejects.toMatchObject({ code: 'REVERSE_WRITE_DISABLED' });
    await expect(gridRepo.update('r1', { areaTeam: 'B' })).rejects.toMatchObject({ code: 'REVERSE_WRITE_DISABLED' });
    await expect(gridRepo.remove(['r1'])).rejects.toMatchObject({ code: 'REVERSE_WRITE_DISABLED' });
    await expect(gridRepo.clearAll()).rejects.toMatchObject({ code: 'REVERSE_WRITE_DISABLED' });
    await expect(gridService.integrationTest()).rejects.toMatchObject({ code: 'REVERSE_WRITE_DISABLED' });
    await expect(gridService.cleanupTestRecords()).rejects.toMatchObject({ code: 'REVERSE_WRITE_DISABLED' });

    expect(fetchSpy).not.toHaveBeenCalled();

    // 只读拉取不受影响：listAllRecords 的 POST list_by_page 是只读接口，允许执行
    fetchSpy.mockImplementation(async (url) => {
      if (String(url).includes('/oauth2/token')) {
        return { ok: true, status: 200, json: async () => ({ access_token: 'tok-read-only', expires_in: 7200 }) };
      }
      if (String(url).includes('/list_by_page')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({ code: 0, data: { records: [{ id: 'r_read', fields: { 编号: 'NO-1' } }] } }),
        };
      }
      throw new Error('未预期的 URL: ' + url);
    });
    const records = await wpsClient.listAllRecords({ pageSize: 100 });
    expect(records).toHaveLength(1);
    expect(records[0].id).toBe('r_read');
    expect(fetchSpy.mock.calls.some(([u]) => String(u).includes('list_by_page'))).toBe(true);
    expect(fetchSpy.mock.calls.some(([u]) => /records\/(create|update|batch_delete)/.test(String(u)))).toBe(false);

    // ds='wps' 时 siteMgmtService 只读拉取（filterOptions / list）同样不被误伤
    const { siteMgmtService: freshService } = loadFresh({ wpsSource: 'true', reverseWrite: 'false' });
    fetchSpy.mockClear();
    fetchSpy.mockImplementation(async (url) => {
      const u = String(url);
      if (u.includes('/oauth2/token')) {
        return { ok: true, status: 200, json: async () => ({ access_token: 'tok-ro2', expires_in: 7200 }) };
      }
      if (u.includes('/list_by_page')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            code: 0,
            data: { records: [{ id: 'r_wps_ro', fields: JSON.stringify({ 分组名称: '青山镇', 上报状态: '已上报' }) }] },
          }),
        };
      }
      throw new Error('只读拉取意外命中写接口: ' + u);
    });
    const filterRes = await freshService.gridRecordFilterOptions();
    expect(filterRes.error).toBeUndefined();
    expect(filterRes.message).toBe('查询成功(WPS)');
    expect(fetchSpy.mock.calls.some(([u]) => String(u).includes('list_by_page'))).toBe(true);
    expect(fetchSpy.mock.calls.some(([u]) => /records\/(create|update|batch_delete)/.test(String(u)))).toBe(false);
  });

  test('正常 PG 写路径绝不误伤：WPS_GRID_DATA_SOURCE 未开启时 gridRecordCreate/Update/Delete 正常走 PG 且不发 WPS HTTP', async () => {
    const { siteMgmtService, dbMock } = loadFresh({ wpsSource: 'false', reverseWrite: 'false' });
    dbMock.pool.query.mockImplementation(async (sql) => {
      const s = String(sql);
      if (s.startsWith('UPDATE grid_inspection_records')) {
        return { rows: [{ id: 7, area_team: '城关镇', report_status: '已整改' }] };
      }
      if (s.startsWith('INSERT INTO grid_inspection_records')) {
        return { rows: [{ id: 8, area_team: '城关镇' }] };
      }
      if (s.startsWith('DELETE FROM grid_inspection_records')) {
        return { rows: [], rowCount: 1 };
      }
      return { rows: [], rowCount: 0 };
    });

    const ctx = { user: { id: 1, role: 'admin' }, userId: 1, username: 'admin' };
    const upd = await siteMgmtService.gridRecordUpdate(7, { report_status: '已整改' }, ctx);
    expect(upd.error).toBeUndefined();
    expect(upd.message).toBe('更新成功');

    const cre = await siteMgmtService.gridRecordCreate({ areaTeam: '城关镇', reportStatus: '待整改' }, ctx);
    expect(cre.error).toBeUndefined();
    expect(cre.message).toBe('新增成功');

    const del = await siteMgmtService.gridRecordDelete({ ids: [7] }, {}, {}, ctx);
    expect(del.error).toBeUndefined();
    expect(del.message).toContain('删除成功');

    expect(fetchSpy).not.toHaveBeenCalled();
  });
});

describe('PKG-1 WPS 反向写永久封禁：即便 REVERSE_WRITE_ENABLED=true 也一律拒绝且 0 出站写', () => {
  test('wpsClient.createRecords/updateRecords/deleteRecords 在 REVERSE_WRITE_ENABLED=true 时仍抛 REVERSE_WRITE_DISABLED 且 0 HTTP 请求', async () => {
    const { wpsClient } = loadFresh({ wpsSource: 'false', reverseWrite: 'true' });
    const expected = { code: 'REVERSE_WRITE_DISABLED', errorCode: 'REVERSE_WRITE_DISABLED', httpStatus: 410, statusCode: 410 };

    await expect(wpsClient.createRecords([{ 编号: 'T1' }])).rejects.toMatchObject(expected);
    await expect(wpsClient.updateRecords([{ id: 'new_wps_1', fields: { 编号: 'T1-u' } }])).rejects.toMatchObject(expected);
    await expect(wpsClient.deleteRecords(['new_wps_1'])).rejects.toMatchObject(expected);

    // 空数组同样在守卫处直接拒绝，不静默成功
    await expect(wpsClient.createRecords([])).rejects.toMatchObject(expected);
    await expect(wpsClient.updateRecords([])).rejects.toMatchObject(expected);
    await expect(wpsClient.deleteRecords([])).rejects.toMatchObject(expected);

    // 直接绕过封装调用非只读 request 路径同样拒绝（含近似 list_by_page 的伪装路径）
    const base = '/v7/coop/dbsheet/file_test_unit/sheets/12345/records';
    for (const p of [`${base}/create`, `${base}/update`, `${base}/delete`, `${base}/batch_delete`, `${base}/list_by_page_extra`, `${base}/list_by_page/delete`]) {
      await expect(wpsClient.request('POST', p, {})).rejects.toMatchObject(expected);
    }
    await expect(wpsClient.request('PUT', `${base}/update`, {})).rejects.toMatchObject(expected);
    await expect(wpsClient.request('DELETE', `${base}/batch_delete`, {})).rejects.toMatchObject(expected);

    // 连 /oauth2/token 都未请求
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  test('siteMgmtService 在 ds=wps 且 REVERSE_WRITE_ENABLED=true 时仍返回 410 描述符且不发 WPS HTTP', async () => {
    const { siteMgmtService, dbMock } = loadFresh({ wpsSource: 'true', reverseWrite: 'true' });
    const gridWps = require('../services/wps/gridInspectionRepository');
    const spies = ['create', 'update', 'remove', 'clearAll'].map((m) => jest.spyOn(gridWps, m));

    const res = await siteMgmtService.gridRecordCreate(
      { areaTeam: '城关镇', serialNo: 'PC-1' },
      { user: { id: 1, username: 'admin', role: 'admin' } }
    );
    expect(res.__t).toBe('json');
    expect(res.httpStatus).toBe(410);
    expect(res.error.code).toBe('REVERSE_WRITE_DISABLED');
    expect(res.error.data.code).toBe('REVERSE_WRITE_DISABLED');

    const user = { id: 1, username: 'admin', role: 'admin' };
    const others = [
      await siteMgmtService.gridRecordUpdate('wps_fwd_1', { reportStatus: '已整改' }, { user }),
      await siteMgmtService.gridRecordDelete({ ids: ['wps_fwd_1'] }, {}, {}, { user }),
      await siteMgmtService.gridRecordPurge({ confirmText: '清空全部台账' }, { user }),
    ];
    for (const r of others) {
      expect(r.httpStatus).toBe(410);
      expect(r.error.code).toBe('REVERSE_WRITE_DISABLED');
      expect(r.error.data.code).toBe('REVERSE_WRITE_DISABLED');
    }
    for (const s of spies) expect(s).not.toHaveBeenCalled();
    expect(dbMock.pool.query).not.toHaveBeenCalled();
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  test.each(['true', 'TRUE', 'True', '1', ' true ', 'yes'])(
    '反向写取值 %s 下底层 wpsClient 与 gridDataSource 守卫恒拒绝',
    async (val) => {
      const { wpsClient, gridDataSource } = loadFresh({ wpsSource: 'false', reverseWrite: val });
      expect(wpsClient.isReverseWriteEnabled()).toBe(false);
      expect(gridDataSource.isReverseWriteEnabled()).toBe(false);
      for (const fn of [
        () => wpsClient.assertReverseWriteAllowed('x'),
        () => gridDataSource.assertReverseWriteAllowed('x'),
      ]) {
        let caught;
        try { fn(); } catch (e) { caught = e; }
        expect(caught).toMatchObject({ code: 'REVERSE_WRITE_DISABLED', httpStatus: 410, statusCode: 410 });
      }
      await expect(wpsClient.createRecords([{ a: 1 }])).rejects.toMatchObject({ code: 'REVERSE_WRITE_DISABLED', httpStatus: 410 });
      await expect(wpsClient.updateRecords([{ id: 'r1', fields: { a: 1 } }])).rejects.toMatchObject({ code: 'REVERSE_WRITE_DISABLED', httpStatus: 410 });
      await expect(wpsClient.deleteRecords(['r1'])).rejects.toMatchObject({ code: 'REVERSE_WRITE_DISABLED', httpStatus: 410 });
      expect(fetchSpy).not.toHaveBeenCalled();
    }
  );

  test.each([
    ['true', 'true'],
    ['TRUE', 'true'],
  ])('HTTP 路由在 reverseWrite=%s、wpsSource=%s 下 6 个写端点均 HTTP 410 且 fetch=0', async (reverseWrite, wpsSource) => {
    const { siteMgmtRoutes, wpsDbsheetRouter } = loadFresh({ wpsSource, reverseWrite });
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      req.user = { id: 1, username: 'admin', role: 'admin', permissions: ['*'] };
      next();
    });
    app.use('/api/site-mgmt', siteMgmtRoutes);
    app.use('/api/wps/dbsheet', wpsDbsheetRouter);

    const responses = [
      await request(app).post('/api/site-mgmt/grid-records').send({ areaTeam: 'A' }),
      await request(app).put('/api/site-mgmt/grid-records/wps1').send({ areaTeam: 'B' }),
      await request(app).delete('/api/site-mgmt/grid-records').send({ ids: ['wps1'] }),
      await request(app).delete('/api/site-mgmt/grid-records/all').send({ confirmText: '清空全部台账' }),
      await request(app).post('/api/wps/dbsheet/integration-test').send({}),
      await request(app).post('/api/wps/dbsheet/cleanup').send({}),
    ];
    for (const res of responses) {
      expect(res.status).toBe(410);
      expect(res.body.code).toBe('REVERSE_WRITE_DISABLED');
    }
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});
