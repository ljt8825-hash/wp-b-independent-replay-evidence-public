'use strict';

/**
 * P1-01 / A5-S3：WPS 反向写永久硬封禁（FROZEN WPS→PG 单向架构）全覆盖矩阵单测。
 *
 * 覆盖：
 *   - REVERSE_WRITE_ENABLED × WPS_GRID_DATA_SOURCE 20 组合矩阵 + 运行时动态修改 env；
 *   - wpsClient / gridDataSource / gridInspectionRepository / wpsDbsheetAdapter /
 *     gridInspectionService / siteMgmtService / wpsGridSyncService 全写入口 0 出站拒绝；
 *   - 只读拉取（GET、list_by_page、getSchema、wpsCreatorExtractor、filterOptions）与 PG 写不误伤；
 *   - 真实 authMiddleware + 路由挂载（复刻 app.js 顺序）下 401 / 403 / 410 分层；
 *   - t3 静态审计快照零漂移、源码不再读取 process.env.REVERSE_WRITE_ENABLED。
 *
 * 全程本地 Mock（fetch 与 DB 均 Mock，FEISHU_SYNC_ENABLED=false），绝不连真实 PG / WPS / 飞书 / 5876。
 */

const fs = require('fs');
const path = require('path');
const express = require('express');
const request = require('supertest');
const jwt = require('jsonwebtoken');

const mockPoolQuery = jest.fn();
const mockPoolConnect = jest.fn();
const mockIsConnected = jest.fn(() => true);
const mockResolveAuthenticatedEmployee = jest.fn();
const mockResolveCurrentEmployee = jest.fn();
const userRowsById = new Map();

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
  'REVERSE_WRITE_ENABLED',
  'WPS_GRID_SYNC',
  'WPS_APP_ID',
  'WPS_APP_SECRET',
  'WPS_DBSHEET_FILE_ID',
  'WPS_DBSHEET_SHEET_ID',
  'JWT_SECRET',
  'JWT_REFRESH_SECRET',
  'FEISHU_SYNC_ENABLED',
];
const savedEnv = {};
for (const k of ENV_KEYS) savedEnv[k] = process.env[k];

let fetchSpy;

function loadFresh({ wpsSource = 'false', reverseWrite, extraEnv = {} } = {}) {
  jest.resetModules();
  for (const k of ENV_KEYS) {
    if (savedEnv[k] === undefined) delete process.env[k];
    else process.env[k] = savedEnv[k];
  }
  process.env.JWT_SECRET = 'unit-test-jwt-secret-for-p1-01-hard-ban';
  process.env.JWT_REFRESH_SECRET = 'unit-test-refresh-secret-for-p1-01-hard-ban';
  process.env.FEISHU_SYNC_ENABLED = 'false';
  if (wpsSource === undefined) delete process.env.WPS_GRID_DATA_SOURCE;
  else process.env.WPS_GRID_DATA_SOURCE = wpsSource;
  process.env.WPS_APP_ID = 'test-app-id';
  process.env.WPS_APP_SECRET = 'test-app-secret';
  process.env.WPS_DBSHEET_FILE_ID = 'file_test_unit';
  process.env.WPS_DBSHEET_SHEET_ID = '12345';
  if (reverseWrite === undefined) delete process.env.REVERSE_WRITE_ENABLED;
  else process.env.REVERSE_WRITE_ENABLED = reverseWrite;
  for (const [k, v] of Object.entries(extraEnv)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }

  const authModule = require('../middleware/auth');
  return {
    wpsClient: require('../services/wpsClient'),
    gridDataSource: require('../services/wps/gridDataSource'),
    siteMgmtService: require('../services/siteMgmtService'),
    gridRepo: require('../services/wps/gridInspectionRepository'),
    gridService: require('../services/wps/gridInspectionService'),
    adapter: require('../services/wps/wpsDbsheetAdapter'),
    wpsCreatorExtractor: require('../services/wps/wpsCreatorExtractor'),
    pullEngine: require('../services/wpsGridPullEngine'),
    syncService: require('../services/wpsGridSyncService'),
    authModule,
    siteMgmtRoutes: require('../routes/site-mgmt'),
    wpsGridSyncRouter: require('../routes/wps-grid-sync'),
    wpsDbsheetRouter: require('../routes/wps-dbsheet'),
  };
}

beforeEach(() => {
  userRowsById.clear();
  mockPoolQuery.mockReset().mockImplementation(async (sql, params = []) => {
    const s = String(sql);
    if (s.includes('FROM token_blacklist')) return { rows: [], rowCount: 0 };
    if (s.includes('FROM users WHERE id')) {
      const row = userRowsById.get(Number(params[0]));
      return { rows: row ? [row] : [], rowCount: row ? 1 : 0 };
    }
    return { rows: [], rowCount: 0 };
  });
  mockPoolConnect.mockReset().mockRejectedValue(new Error('UNEXPECTED_POOL_CONNECT_IN_UNIT_TEST'));
  mockIsConnected.mockReset().mockReturnValue(true);
  mockResolveAuthenticatedEmployee.mockReset().mockResolvedValue({
    ok: true,
    employeeId: 100,
    employeeName: '测试巡查员',
  });
  mockResolveCurrentEmployee.mockReset().mockResolvedValue({
    ok: true,
    context: { employeeId: 100, employeeName: '测试巡查员', operationUnit: '城关镇', position: '专员' },
  });
  fetchSpy = jest.fn(async (url) => {
    throw new Error('UNEXPECTED_HTTP_FETCH: ' + String(url));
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

const ERR_410 = {
  code: 'REVERSE_WRITE_DISABLED',
  errorCode: 'REVERSE_WRITE_DISABLED',
  httpStatus: 410,
  statusCode: 410,
};
const MISLEADING_RE = /需显式 REVERSE_WRITE_ENABLED|REVERSE_WRITE_ENABLED 未设为 true|REVERSE_WRITE_ENABLED 未启用|REVERSE_WRITE_ENABLED !== 'true'/;

function expectSync410(fn, expectPermanentText = true) {
  let caught;
  try {
    fn();
  } catch (e) {
    caught = e;
  }
  expect(caught).toBeDefined();
  expect(caught).toMatchObject(ERR_410);
  if (expectPermanentText) expect(caught.message).toMatch(/永久封禁/);
  expect(caught.message).not.toMatch(MISLEADING_RE);
  return caught;
}

function buildRealAuthApp(m) {
  const app = express();
  app.use(express.json());
  // 精确复刻 app.js:253（全局 /api authMiddleware）与 app.js:420/426/438 挂载顺序
  app.use('/api', m.authModule.authMiddleware);
  app.use('/api/site-mgmt', m.siteMgmtRoutes);
  app.use('/api/wps-grid-sync', m.wpsGridSyncRouter);
  app.use('/api/wps/dbsheet', m.authModule.authMiddleware, m.authModule.requireRole('system_admin', 'admin'), m.wpsDbsheetRouter);
  return app;
}

function signTokenFor(role, id = 1) {
  userRowsById.set(Number(id), {
    id,
    username: role + '_' + id,
    role,
    real_name: '测试_' + role,
    is_active: true,
  });
  return jwt.sign(
    { type: 'access', id, username: role + '_' + id, role, realName: '测试_' + role },
    process.env.JWT_SECRET,
    { expiresIn: '10m', jwtid: 'jti-' + role + '-' + id + '-' + Math.random().toString(36).slice(2) }
  );
}

const REVERSE_VALUES = [
  { label: 'undefined(未设)', value: undefined },
  { label: "''(空串)", value: '' },
  { label: 'false', value: 'false' },
  { label: 'true', value: 'true' },
  { label: 'TRUE', value: 'TRUE' },
  { label: 'True', value: 'True' },
  { label: '1', value: '1' },
  { label: '0', value: '0' },
  { label: 'ture(拼写错误)', value: 'ture' },
  { label: 'yes', value: 'yes' },
];
const MATRIX_20 = REVERSE_VALUES.flatMap((rv) =>
  ['false', 'true'].map((ds) => [
    rv.value === undefined ? 'undefined' : (rv.value === '' ? '<empty-string>' : rv.value),
    ds,
    rv.value,
  ])
);

describe('A5 硬封禁 20 组合矩阵：REVERSE_WRITE_ENABLED × WPS_GRID_DATA_SOURCE 恒拒且 0 出站', () => {
  test.each(MATRIX_20)(
    'REVERSE_WRITE_ENABLED=%s × WPS_GRID_DATA_SOURCE=%s：开关恒 false、守卫恒 410、底层写与伪只读路径全拒且 fetch=0',
    async (_rvLabel, wpsSource, reverseWrite) => {
      const { wpsClient, gridDataSource } = loadFresh({ wpsSource, reverseWrite });
      expect(wpsClient.isReverseWriteEnabled()).toBe(false);
      expect(gridDataSource.isReverseWriteEnabled()).toBe(false);
      expect(gridDataSource.getGridDataSourceMode()).toBe(wpsSource === 'true' ? 'wps' : 'pg');

      const err1 = expectSync410(() => wpsClient.assertReverseWriteAllowed('matrix-check'));
      expect(err1.message).toContain('WPS→PG 单向架构');

      // 默认 message 走永久封禁文案；显式自定义 message 按原契约保留透传但同样抛 410
      const errDefault = expectSync410(() => gridDataSource.assertReverseWriteAllowed());
      expect(errDefault.message).toContain('环境变量 REVERSE_WRITE_ENABLED 不再生效');
      const errCustom = expectSync410(() => gridDataSource.assertReverseWriteAllowed('matrix-check'), false);
      expect(errCustom.message).toBe('matrix-check');
      expect(errCustom.safeMessage).toBe('matrix-check');

      const factoryErr = gridDataSource.createReverseWriteDisabledError();
      expect(factoryErr).toMatchObject(ERR_410);
      expect(factoryErr.safeMessage).toBe(factoryErr.message);
      expect(factoryErr.message).toContain('环境变量 REVERSE_WRITE_ENABLED 不再生效');

      await expect(wpsClient.createRecords([{ 编号: 'M1' }])).rejects.toMatchObject(ERR_410);
      await expect(wpsClient.updateRecords([{ id: 'm1', fields: { a: 1 } }])).rejects.toMatchObject(ERR_410);
      await expect(wpsClient.deleteRecords(['m1'])).rejects.toMatchObject(ERR_410);
      await expect(wpsClient.createRecords([])).rejects.toMatchObject(ERR_410);
      await expect(wpsClient.updateRecords([])).rejects.toMatchObject(ERR_410);
      await expect(wpsClient.deleteRecords([])).rejects.toMatchObject(ERR_410);

      const base = '/v7/coop/dbsheet/file_test_unit/sheets/12345/records';
      const badPaths = [
        `${base}/create`,
        `${base}/update`,
        `${base}/delete`,
        `${base}/batch_delete`,
        `${base}/CREATE`,
        `${base}/list_by_page_extra`,
        `${base}/list_by_page/delete`,
        `${base}/list_by_page/`,
        '/v7/coop/dbsheet/file_test_unit/schema/update',
      ];
      for (const p of badPaths) {
        await expect(wpsClient.request('POST', p, {})).rejects.toMatchObject(ERR_410);
      }
      for (const method of ['PUT', 'PATCH', 'DELETE', 'HEAD']) {
        await expect(wpsClient.request(method, `${base}/update`, {})).rejects.toMatchObject(ERR_410);
      }

      // 0 出站：连 access_token 请求都没有
      expect(fetchSpy).not.toHaveBeenCalled();
    }
  );

  test('运行时动态修改 process.env.REVERSE_WRITE_ENABLED（含 true/TRUE/1/ true ）也无法恢复反写', async () => {
    const { wpsClient, gridDataSource } = loadFresh({ wpsSource: 'false', reverseWrite: undefined });
    expect(wpsClient.isReverseWriteEnabled()).toBe(false);

    for (const val of ['true', 'TRUE', '1', ' true ', 'yes', 'on']) {
      process.env.REVERSE_WRITE_ENABLED = val;
      expect(wpsClient.isReverseWriteEnabled()).toBe(false);
      expect(gridDataSource.isReverseWriteEnabled()).toBe(false);
      expectSync410(() => wpsClient.assertReverseWriteAllowed('runtime'));
      await expect(wpsClient.createRecords([{ a: 1 }])).rejects.toMatchObject(ERR_410);
      await expect(wpsClient.updateRecords([{ id: 'r1', fields: { a: 1 } }])).rejects.toMatchObject(ERR_410);
      await expect(wpsClient.deleteRecords(['r1'])).rejects.toMatchObject(ERR_410);
    }
    delete process.env.REVERSE_WRITE_ENABLED;
    expect(wpsClient.isReverseWriteEnabled()).toBe(false);
    await expect(wpsClient.createRecords([{ a: 1 }])).rejects.toMatchObject(ERR_410);
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});

describe('多层写入口端到端 0 出站矩阵（REVERSE_WRITE_ENABLED=true 等）', () => {
  test('gridInspectionRepository 与 wpsDbsheetAdapter 各写入口在身份解析/HTTP 前恒 410 拒绝', async () => {
    const { gridRepo, adapter } = loadFresh({ wpsSource: 'false', reverseWrite: 'true' });

    await expect(gridRepo.create({ user: { id: 1 }, data: { areaTeam: 'A' } })).rejects.toMatchObject(ERR_410);
    await expect(gridRepo.update('r1', { areaTeam: 'B' })).rejects.toMatchObject(ERR_410);
    await expect(gridRepo.remove(['r1'])).rejects.toMatchObject(ERR_410);
    await expect(gridRepo.remove([])).rejects.toMatchObject(ERR_410);
    await expect(gridRepo.clearAll()).rejects.toMatchObject(ERR_410);

    // 仓储首行守卫即抛错：身份解析与任何 WPS 读/写均未触发
    expect(mockResolveCurrentEmployee).not.toHaveBeenCalled();

    await expect(adapter.createRecord([{ a: 1 }])).rejects.toMatchObject(ERR_410);
    await expect(adapter.createRecord([])).rejects.toMatchObject(ERR_410);
    await expect(adapter.createRecord({ a: 1 })).rejects.toMatchObject(ERR_410);
    await expect(adapter.updateRecord('r1', { a: 2 })).rejects.toMatchObject(ERR_410);
    await expect(adapter.deleteRecord(['r1'])).rejects.toMatchObject(ERR_410);
    await expect(adapter.deleteRecord('r1')).rejects.toMatchObject(ERR_410);

    expect(fetchSpy).not.toHaveBeenCalled();
    expect(mockPoolQuery).not.toHaveBeenCalled();
  });

  test('gridInspectionService integrationTest / cleanupTestRecords 恒 410 且错误文案无开关诱导', async () => {
    const { gridService } = loadFresh({ wpsSource: 'false', reverseWrite: 'true' });
    for (const call of [() => gridService.integrationTest(), () => gridService.cleanupTestRecords()]) {
      let caught;
      try {
        await call();
      } catch (e) {
        caught = e;
      }
      expect(caught).toMatchObject(ERR_410);
      expect(caught.message).toContain('PG→WPS 反向写入已永久封禁');
      expect(caught.message).not.toMatch(MISLEADING_RE);
      expect(caught.message).not.toContain('REVERSE_WRITE_ENABLED=true');
    }
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  test.each([
    ['true'],
    ['TRUE'],
    ['1'],
    ['false'],
    [undefined],
  ])('siteMgmtService 在 ds=wps 且 REVERSE_WRITE_ENABLED=%s 时四个写方法全部返回 410 描述符且 gridWps/PG 零调用', async (reverseWrite) => {
    const { siteMgmtService } = loadFresh({ wpsSource: 'true', reverseWrite });
    const gridWps = require('../services/wps/gridInspectionRepository');
    const spies = ['create', 'update', 'remove', 'clearAll'].map((m) => jest.spyOn(gridWps, m));
    const user = { id: 1, username: 'admin', role: 'admin' };

    const rs = [
      await siteMgmtService.gridRecordCreate({ areaTeam: '城关镇' }, { user }),
      await siteMgmtService.gridRecordUpdate('w1', { reportStatus: '已整改' }, { user }),
      await siteMgmtService.gridRecordDelete({ ids: ['w1'] }, {}, {}, { user }),
      await siteMgmtService.gridRecordPurge({ confirmText: '清空全部台账' }, { user }),
    ];
    for (const r of rs) {
      expect(r).toMatchObject({
        __t: 'json',
        httpStatus: 410,
        error: { code: 'REVERSE_WRITE_DISABLED', data: { code: 'REVERSE_WRITE_DISABLED' } },
      });
      expect(r.error.message).toContain('永久封禁');
      expect(r.error.message).not.toMatch(MISLEADING_RE);
    }
    for (const s of spies) expect(s).not.toHaveBeenCalled();
    expect(mockPoolQuery).not.toHaveBeenCalled();
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  test('ds=misconfigured（开 WPS 源但缺凭证）写入仍 fail-closed 拒绝，绝不静默回落 PG 或出站 WPS', async () => {
    const { siteMgmtService, gridDataSource } = loadFresh({
      wpsSource: 'true',
      reverseWrite: 'true',
      extraEnv: { WPS_APP_SECRET: '' },
    });
    expect(gridDataSource.getGridDataSourceMode()).toBe('misconfigured');
    const gridWps = require('../services/wps/gridInspectionRepository');
    const spies = ['create', 'update', 'remove', 'clearAll'].map((m) => jest.spyOn(gridWps, m));
    const r = await siteMgmtService.gridRecordCreate(
      { areaTeam: '城关镇' },
      { user: { id: 1, username: 'admin', role: 'admin' } }
    );
    // 真实代码调用点先调 guardNonPgReverseWrite(ds) 再判 isConfigErrorDescriptor(ds)，
    // 非 'pg' 一律返回 410 拒绝描述符（fail-closed，同样零 DB 写、零 WPS 出站）
    expect(r.httpStatus).toBe(410);
    expect(r.error.code).toBe('REVERSE_WRITE_DISABLED');
    for (const s of spies) expect(s).not.toHaveBeenCalled();
    expect(mockPoolQuery).not.toHaveBeenCalled();
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  test('wpsGridPullEngine 与 wpsGridSyncService 硬编码反向写常量恒 false，pushRow/挂钩均 no-op 不发 HTTP', async () => {
    const { pullEngine, syncService } = loadFresh({ wpsSource: 'false', reverseWrite: 'true' });
    expect(pullEngine.REVERSE_WRITE_ENABLED).toBe(false);
    expect(pullEngine.status().reverseWriteEnabled).toBe(false);
    expect(syncService.isReverseWriteEnabled()).toBe(false);

    const pushed = await syncService.pushRow({ id: 1, area_team: '城关镇' });
    expect(pushed).toMatchObject({ disabled: true, reason: 'REVERSE_WRITE_DISABLED' });
    syncService.onPgRowChanged({ id: 1 });
    await syncService.onPgRowsDeleted([1, 2]);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  test('静态兜底：server 非测试运行时代码 process.env.REVERSE_WRITE_ENABLED 读取点为 0，isReadOnlyRequestPath 未改', () => {
    const serverDir = path.resolve(__dirname, '..');
    const scanDirs = ['services', 'routes', 'controllers', 'workers'];
    const offenders = [];
    function walk(dir) {
      for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
        if (ent.name === 'node_modules' || ent.name === '__tests__') continue;
        const full = path.join(dir, ent.name);
        if (ent.isDirectory()) walk(full);
        else if (ent.isFile() && ent.name.endsWith('.js') && !ent.name.includes('.test.')) {
          const text = fs.readFileSync(full, 'utf8');
          if (/process\.env\.REVERSE_WRITE_ENABLED|\benv\.REVERSE_WRITE_ENABLED/.test(text)) {
            offenders.push(path.relative(serverDir, full));
          }
        }
      }
    }
    for (const d of scanDirs) walk(path.join(serverDir, d));
    expect(offenders).toEqual([]);

    const clientSrc = fs.readFileSync(path.join(serverDir, 'services', 'wpsClient.js'), 'utf8');
    expect(clientSrc).toContain(
      "function isReadOnlyRequestPath(method, path) {\n" +
      "  if (String(method).toUpperCase() === 'GET') return true;\n" +
      "  return /\\/records\\/list_by_page(?:\\?|$)/i.test(String(path || ''));\n" +
      "}"
    );
  });
});

describe('只读拉取与正常 PG 写路径零误伤（REVERSE_WRITE_ENABLED=true）', () => {
  test('GET / getSchema / list_by_page / listAllRecords / wpsCreatorExtractor 只读链路正常放行且无任何写 URL', async () => {
    const { wpsClient, wpsCreatorExtractor } = loadFresh({ wpsSource: 'false', reverseWrite: 'true' });
    const recPath = '/v7/coop/dbsheet/file_test_unit/sheets/12345/records';
    fetchSpy.mockImplementation(async (url, opts = {}) => {
      const u = String(url);
      if (u.includes('/oauth2/token')) {
        return { ok: true, status: 200, json: async () => ({ access_token: 'tok-ro-hard-ban', expires_in: 7200 }) };
      }
      if (u.endsWith('/schema')) {
        return { ok: true, status: 200, json: async () => ({ code: 0, data: { sheets: [{ id: '1', name: 'Sheet1', fields: [{ id: 'f1', name: '姓名', type: 'text' }] }] } }) };
      }
      if (u.endsWith('/fields')) {
        return { ok: true, status: 200, json: async () => ({ code: 0, data: { fields: [{ id: 'f1', name: '姓名' }] } }) };
      }
      if (u.includes('/list_by_page')) {
        expect(String(opts.method).toUpperCase()).toBe('POST');
        return {
          ok: true,
          status: 200,
          json: async () => ({
            code: 0,
            data: {
              records: [{
                id: 'r_ro_1',
                fields: { 姓名: '张三' },
                creator: 'wps_account_1',
                last_modified_by: 'wps_account_1',
                created_time: '2026-12-01 10:00:00',
              }],
            },
          }),
        };
      }
      throw new Error('只读测试意外命中非白名单 URL: ' + u);
    });

    const getRes = await wpsClient.request('GET', '/v7/coop/dbsheet/file_test_unit/fields');
    expect(getRes.fields).toHaveLength(1);

    const schema = await wpsClient.getSchema();
    expect(schema.sheets).toHaveLength(1);
    expect(schema.sheets[0].id).toBe('1');

    const page = await wpsClient.request('POST', `${recPath}/list_by_page?page_num=1`, { page_num: 1, page_size: 100 });
    expect(page.records).toHaveLength(1);

    const all = await wpsClient.listAllRecords({ pageSize: 100 });
    expect(all).toHaveLength(1);
    expect(all[0].id).toBe('r_ro_1');

    const creators = await wpsCreatorExtractor.fetchRecordCreators({ pageSize: 100, maxPages: 1 });
    expect(creators.ok).toBe(true);
    expect(creators.error).toBeNull();
    expect(creators.records).toEqual([
      expect.objectContaining({ wpsRecordId: 'r_ro_1', creator: 'wps_account_1' }),
    ]);

    const urls = fetchSpy.mock.calls.map(([u]) => String(u));
    expect(urls.length).toBeGreaterThan(0);
    expect(urls.some((u) => u.includes('list_by_page'))).toBe(true);
    expect(urls.some((u) => /records\/(create|update|delete|batch_delete)/.test(u))).toBe(false);
  });

  test('ds=wps 时只读 gridRecordFilterOptions 正常返回 WPS 数据且随后写仍 410', async () => {
    const { siteMgmtService } = loadFresh({ wpsSource: 'true', reverseWrite: 'true' });
    fetchSpy.mockImplementation(async (url) => {
      const u = String(url);
      if (u.includes('/oauth2/token')) {
        return { ok: true, status: 200, json: async () => ({ access_token: 'tok-ro-filter', expires_in: 7200 }) };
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
    const filterRes = await siteMgmtService.gridRecordFilterOptions();
    expect(filterRes.error).toBeUndefined();
    expect(filterRes.message).toBe('查询成功(WPS)');
    const callsAfterRead = fetchSpy.mock.calls.length;
    expect(callsAfterRead).toBeGreaterThan(0);

    const wRes = await siteMgmtService.gridRecordCreate({ areaTeam: '青山镇' }, { user: { id: 1, role: 'admin' } });
    expect(wRes.httpStatus).toBe(410);
    expect(fetchSpy.mock.calls.length).toBe(callsAfterRead);
    expect(fetchSpy.mock.calls.some(([u]) => /records\/(create|update|delete|batch_delete)/.test(String(u)))).toBe(false);
  });

  test.each([['false'], [undefined]])(
    'ds=pg（WPS_GRID_DATA_SOURCE=%s）且 REVERSE_WRITE_ENABLED=true 时 PG 增改删正常写 Mock PG 且 0 WPS 出站',
    async (wpsSource) => {
      const { siteMgmtService } = loadFresh({ wpsSource, reverseWrite: 'true' });
      const gridWps = require('../services/wps/gridInspectionRepository');
      const wpsSpies = ['create', 'update', 'remove', 'clearAll'].map((m) => jest.spyOn(gridWps, m));
      const sqlLog = [];
      mockPoolQuery.mockImplementation(async (sql) => {
        const s = String(sql).trim();
        sqlLog.push(s);
        if (s.startsWith('UPDATE grid_inspection_records')) {
          return { rows: [{ id: 7, area_team: '城关镇', report_status: '已整改' }], rowCount: 1 };
        }
        if (s.startsWith('INSERT INTO grid_inspection_records')) {
          return { rows: [{ id: 8, area_team: '城关镇' }], rowCount: 1 };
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

      expect(sqlLog.some((s) => s.startsWith('UPDATE grid_inspection_records'))).toBe(true);
      expect(sqlLog.some((s) => s.startsWith('INSERT INTO grid_inspection_records'))).toBe(true);
      expect(sqlLog.some((s) => s.startsWith('DELETE FROM grid_inspection_records'))).toBe(true);
      for (const s of wpsSpies) expect(s).not.toHaveBeenCalled();
      expect(fetchSpy).not.toHaveBeenCalled();
    }
  );
});

describe('真实 authMiddleware + 路由挂载分层验证（复刻 app.js 顺序）', () => {
  test.each([
    ['undefined(未设)', undefined],
    ['false', 'false'],
    ['true', 'true'],
    ['TRUE', 'TRUE'],
    ['1', '1'],
  ])('/api/wps-grid-sync/push 在 REVERSE_WRITE_ENABLED=%s 下无 token 401、admin token POST 恒 410', async (_label, reverseWrite) => {
    const m = loadFresh({ wpsSource: 'true', reverseWrite });
    const app = buildRealAuthApp(m);
    const adminToken = signTokenFor('admin', 1);

    const noToken = await request(app).post('/api/wps-grid-sync/push').send({});
    expect(noToken.status).toBe(401);
    expect(noToken.body.code).toBe(401);

    const adminRes = await request(app)
      .post('/api/wps-grid-sync/push')
      .set('Authorization', 'Bearer ' + adminToken)
      .send({});
    expect(adminRes.status).toBe(410);
    expect(adminRes.body.code).toBe(410);
    expect(adminRes.body.success).toBe(false);
    expect(adminRes.body.data).toMatchObject({ code: 'REVERSE_WRITE_DISABLED' });

    expect(fetchSpy).not.toHaveBeenCalled();
  });

  test('GET /api/wps-grid-sync/push 在真实路由表中未注册（404），仅 POST /push 注册为恒 410，均 0 WPS 出站', async () => {
    const m = loadFresh({ wpsSource: 'true', reverseWrite: 'true' });
    const app = buildRealAuthApp(m);
    const adminToken = signTokenFor('admin', 1);

    const getRes = await request(app)
      .get('/api/wps-grid-sync/push')
      .set('Authorization', 'Bearer ' + adminToken);
    expect(getRes.status).toBe(404);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  test.each([
    ['undefined', undefined],
    ['true', 'true'],
  ])('/api/wps/dbsheet integration-test 与 /cleanup 在 env=%s 下非管理员 403、管理员 410 且 0 出站', async (_label, reverseWrite) => {
    const m = loadFresh({ wpsSource: 'true', reverseWrite });
    const app = buildRealAuthApp(m);
    const inspectorToken = signTokenFor('grid_inspector', 2);
    const adminToken = signTokenFor('admin', 1);

    for (const p of ['/api/wps/dbsheet/integration-test', '/api/wps/dbsheet/cleanup']) {
      const forbidden = await request(app).post(p).set('Authorization', 'Bearer ' + inspectorToken).send({});
      expect(forbidden.status).toBe(403);
      expect(forbidden.body.code).toBe(403);

      const banned = await request(app).post(p).set('Authorization', 'Bearer ' + adminToken).send({});
      expect(banned.status).toBe(410);
      expect(banned.body.code).toBe('REVERSE_WRITE_DISABLED');
      expect(banned.body.errorCode).toBe('REVERSE_WRITE_DISABLED');
      expect(banned.body.data).toMatchObject({ code: 'REVERSE_WRITE_DISABLED' });
    }
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  test('site-mgmt 四个台账写端点在真实 authMiddleware + ds=wps + REVERSE_WRITE_ENABLED=true 下全部 HTTP 410', async () => {
    const m = loadFresh({ wpsSource: 'true', reverseWrite: 'true' });
    const app = buildRealAuthApp(m);
    const adminToken = signTokenFor('admin', 1);

    const responses = [
      await request(app).post('/api/site-mgmt/grid-records').set('Authorization', 'Bearer ' + adminToken).send({ areaTeam: '城关镇' }),
      await request(app).put('/api/site-mgmt/grid-records/wps1').set('Authorization', 'Bearer ' + adminToken).send({ areaTeam: '城关镇' }),
      await request(app).delete('/api/site-mgmt/grid-records').set('Authorization', 'Bearer ' + adminToken).send({ ids: ['wps1'] }),
      await request(app).delete('/api/site-mgmt/grid-records/all').set('Authorization', 'Bearer ' + adminToken).send({ confirmText: '清空全部台账' }),
    ];
    for (const res of responses) {
      expect(res.status).toBe(410);
      expect(res.body.code).toBe('REVERSE_WRITE_DISABLED');
      expect(res.body.data).toMatchObject({ code: 'REVERSE_WRITE_DISABLED' });
    }
    const nonAuthSql = mockPoolQuery.mock.calls
      .map(([sql]) => String(sql))
      .filter((s) => !s.includes('FROM token_blacklist') && !s.includes('FROM users WHERE id'));
    expect(nonAuthSql).toEqual([]);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  test('t3 SQL 零漂移核对：occurrences 等全部 SQL 审计段及 scannedJsFiles 与 committed 完全一致', () => {
    const { buildAudit } = require('../scripts/audit-t3-schema-compat.cjs');
    const rootDir = path.resolve(__dirname, '..', '..');
    const committed = JSON.parse(
      fs.readFileSync(path.join(rootDir, 'server', 'db', 'audit', 't3-schema-compat-audit.json'), 'utf8')
    );
    const regenerated = buildAudit({ rootDir });
    for (const key of [
      'schemaVersion', 'auditName', 'determinism', 'auditScope', 'targetTables',
      'occurrences', 'serviceSqlQueries', 'relatedJsPropertyUsages',
      'migrationGuarantees', 'hireDateColumnAudit', 'keyFindings',
    ]) {
      expect(regenerated[key]).toEqual(committed[key]);
    }
    // summary 中 SQL 统计不变；集成统一重生成快照后 scannedJsFiles 亦须与 committed 精确一致
    expect(regenerated.summary.totalOccurrences).toBe(committed.summary.totalOccurrences);
    expect(regenerated.summary.scannedSqlSourceFiles).toBe(committed.summary.scannedSqlSourceFiles);
    expect(regenerated.summary.distinctTargetTablesWithReferences).toEqual(committed.summary.distinctTargetTablesWithReferences);
    expect(regenerated.summary.tables).toEqual(committed.summary.tables);
    expect(regenerated.summary.scannedJsFiles).toBe(committed.summary.scannedJsFiles);
  }, 60000);
});
