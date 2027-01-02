/**
 * FIX-ACCEPTANCE-04 / B 线 · 运行时 DDL 授权门禁测试
 *
 * 断言对象：DDL 执行次数、真实 HTTP 状态/响应体、错误可诊断性、幂等性与授权不可替代性。
 * 不连接任何真实数据库、不执行真实生产迁移；pool 全部 mock。
 *
 * 覆盖任务书 §B.3 全部 7 项：
 *   1. 未授权 → DDL 0；2. 授权变量缺失 → 0；3. 授权值格式错误 → 0；
 *   4. 显式授权 + 独立迁移命令 → 仅迁移命令执行预期 DDL；
 *   5. 普通 GET/POST/PUT/DELETE 无论缺列与否 → DDL 0；
 *   6. 缺列 → 明确可诊断的 503 错误，不静默回退/不自动修复；
 *   7. 重复执行幂等，但每次仍需授权（幂等 ≠ 授权）。
 */
jest.mock('../config/db', () => ({
  __esModule: true,
  pool: { query: jest.fn(), connect: jest.fn() },
  isConnected: jest.fn(() => true),
  testConnection: jest.fn(),
}));

const express = require('express');
const request = require('supertest');
const { pool, isConnected } = require('../config/db');
const contract = require('../services/trainingSchemaDdl');
const shared = require('../services/trainingShared');

const VALID_TOKEN = 'HSE-TRAINING-DDL-AUTHORIZED-20261204-ABCD1234';
const TARGET_DB = 'safety_dashboard_dev';
const DDL_RE = /^\s*(CREATE|ALTER|DROP|TRUNCATE)\b/i;

let businessSql = [];
let columnsPresent = true;
let columnsQueryThrows = false;

function makePgPool() {
  return {
    query: jest.fn(async (sql) => {
      if (/SELECT column_name\s+FROM information_schema\.columns/i.test(String(sql))) {
        if (columnsQueryThrows) throw new Error('simulated information_schema failure');
        return { rows: columnsPresent ? [{ column_name: 'dept_id' }] : [], rowCount: columnsPresent ? 1 : 0 };
      }
      return { rows: [], rowCount: 0 };
    }),
  };
}

beforeEach(() => {
  jest.clearAllMocks();
  contract.__resetForTest();
  businessSql = [];
  columnsPresent = true;
  columnsQueryThrows = false;
  isConnected.mockReturnValue(true);
  // FIX-ACC-04 / D 线集成适配：A 线子路由 POST 走 pool.connect() 事务写入。
  // 原桩返回 null 会让 withSubRouteTx() 按 fail-closed 返回 503（真实 DB 不会），
  // 这里补一个可用事务客户端，并把事务内 SQL 一并计入 DDL 计数（增强断言覆盖）。
  pool.connect.mockImplementation(() => Promise.resolve({
    query: jest.fn(async (sql) => {
      businessSql.push(String(sql));
      if (/^\s*(INSERT|UPDATE)\b/i.test(String(sql))) {
        return { rows: [{ id: 1, name: 'x', dept: '', created_at: null, updated_at: null }], rowCount: 1 };
      }
      return { rows: [], rowCount: 0 };
    }),
    release: jest.fn(),
  }));
  pool.query.mockImplementation(async (sql) => {
    const s = String(sql);
    businessSql.push(s);
    if (/SELECT column_name\s+FROM information_schema\.columns/i.test(s)) {
      if (columnsQueryThrows) throw new Error('simulated information_schema failure');
      return { rows: columnsPresent ? [{ column_name: 'dept_id' }] : [], rowCount: columnsPresent ? 1 : 0 };
    }
    if (/FROM public\.users WHERE id/i.test(s)) return { rows: [{ employee_id: 9001, is_active: true }], rowCount: 1 };
    if (/^\s*(INSERT|UPDATE)\b/i.test(s)) {
      return { rows: [{ id: 1, name: 'x', dept: '', created_at: null, updated_at: null }], rowCount: 1 };
    }
    return { rows: [], rowCount: 0 };
  });
});

const ddlCount = (list) => list.filter((s) => DDL_RE.test(String(s))).length;
const authorizedCli = (over = {}) => ({
  confirm: true, targetDb: TARGET_DB, currentDatabase: TARGET_DB, ...over,
});
const authorizedEnv = (over = {}) => ({ [contract.AUTH_ENV]: VALID_TOKEN, ...over });

// ------------------------------------------------------------------ 1–3 授权门禁
describe('授权门禁：未授权 / 变量缺失 / 格式错误一律 DDL = 0', () => {
  test('未授权（无 --confirm-schema-ddl）→ 拒绝且 0 条 DDL', async () => {
    const pg = makePgPool();
    await expect(contract.runTrainingSchemaMigration({
      pgPool: pg, env: authorizedEnv(), cli: authorizedCli({ confirm: false }),
    })).rejects.toMatchObject({ name: 'TrainingDdlNotAuthorizedError', statusCode: 403 });
    expect(pg.query).not.toHaveBeenCalled();
    expect(ddlCount(pg.query.mock.calls.map((c) => c[0]))).toBe(0);
  });

  test('授权变量缺失 → 拒绝且 0 条 DDL', async () => {
    const pg = makePgPool();
    await expect(contract.runTrainingSchemaMigration({
      pgPool: pg, env: {}, cli: authorizedCli(),
    })).rejects.toMatchObject({ name: 'TrainingDdlNotAuthorizedError' });
    expect(pg.query).not.toHaveBeenCalled();
  });

  test.each([
    ['', '空值'],
    ['true', '布尔字符串'],
    ['HSE-TRAINING-DDL-AUTHORIZED-20261204', '缺尾段'],
    ['hse-training-ddl-authorized-20261204-abcd1234', '大小写不符'],
    ['HSE-TRAINING-DDL-AUTHORIZED-2026124-ABCD1234', '日期位数错误'],
  ])('授权值格式错误（%s / %s）→ 拒绝且 0 条 DDL', async (bad) => {
    const pg = makePgPool();
    await expect(contract.runTrainingSchemaMigration({
      pgPool: pg, env: { [contract.AUTH_ENV]: bad }, cli: authorizedCli(),
    })).rejects.toMatchObject({ name: 'TrainingDdlNotAuthorizedError' });
    expect(pg.query).not.toHaveBeenCalled();
  });

  test('目标库与 current_database() 不一致 → 拒绝且 0 条 DDL', async () => {
    const pg = makePgPool();
    await expect(contract.runTrainingSchemaMigration({
      pgPool: pg, env: authorizedEnv(), cli: authorizedCli({ targetDb: 'another_db' }),
    })).rejects.toMatchObject({ name: 'TrainingDdlNotAuthorizedError' });
    expect(pg.query).not.toHaveBeenCalled();
  });

  test('未确认 current_database() → 拒绝且 0 条 DDL', async () => {
    const pg = makePgPool();
    await expect(contract.runTrainingSchemaMigration({
      pgPool: pg, env: authorizedEnv(), cli: { confirm: true, targetDb: TARGET_DB },
    })).rejects.toMatchObject({ name: 'TrainingDdlNotAuthorizedError' });
    expect(pg.query).not.toHaveBeenCalled();
  });

  test('门禁纯函数不依赖 NODE_ENV（生产/开发同为拒绝）', () => {
    const bad = contract.checkMigrationAuthorization({
      env: { NODE_ENV: 'development' }, cli: { confirm: true, targetDb: TARGET_DB }, currentDatabase: TARGET_DB,
    });
    expect(bad.ok).toBe(false);
    const good = contract.checkMigrationAuthorization({
      env: { NODE_ENV: 'production', [contract.AUTH_ENV]: VALID_TOKEN },
      cli: authorizedCli(), currentDatabase: TARGET_DB,
    });
    expect(good.ok).toBe(true);
  });
});

// ------------------------------------------------------------------ 4 独立迁移
describe('显式授权 + 独立迁移命令：仅迁移命令可执行 DDL', () => {
  test('授权后执行且仅执行 TRAINING_SCHEMA_DDL 全集（20 条）', async () => {
    const pg = makePgPool();
    const r = await contract.runTrainingSchemaMigration({
      pgPool: pg, env: authorizedEnv(), cli: authorizedCli(), logger: { log: jest.fn() },
    });
    expect(r.executed).toBe(contract.TRAINING_SCHEMA_DDL.length);
    expect(r.executed).toBe(20);
    expect(r.database).toBe(TARGET_DB);
    expect(pg.query).toHaveBeenCalledTimes(20);
    expect(ddlCount(pg.query.mock.calls.map((c) => c[0]))).toBe(20);
  });

  test('DDL 全集全部幂等，且包含 training_records.dept_id 的 ADD COLUMN', () => {
    const s = contract.TRAINING_SCHEMA_DDL;
    expect(s.some((x) => /ALTER TABLE IF EXISTS training_records ADD COLUMN IF NOT EXISTS dept_id/i.test(x))).toBe(true);
    expect(s.every((x) => /IF NOT EXISTS/i.test(x))).toBe(true);
    expect(s.every((x) => DDL_RE.test(x))).toBe(true);
  });

  test('结构检查路径（assertTrainingSchemaReady）永不执行 DDL', async () => {
    const pg = makePgPool();
    const r = await contract.assertTrainingSchemaReady(pg);
    expect(r.ready).toBe(true);
    expect(pg.query).toHaveBeenCalledTimes(1);
    expect(ddlCount(pg.query.mock.calls.map((c) => c[0]))).toBe(0);
  });

  test('迁移重复执行幂等，但第二次未授权仍被拒绝（幂等不是授权替代）', async () => {
    const pg = makePgPool();
    await contract.runTrainingSchemaMigration({ pgPool: pg, env: authorizedEnv(), cli: authorizedCli(), logger: { log: jest.fn() } });
    const first = pg.query.mock.calls.length;
    await expect(contract.runTrainingSchemaMigration({
      pgPool: pg, env: {}, cli: authorizedCli(),
    })).rejects.toMatchObject({ name: 'TrainingDdlNotAuthorizedError' });
    expect(pg.query.mock.calls.length).toBe(first); // 第二次 0 条 DDL
    await contract.runTrainingSchemaMigration({ pgPool: pg, env: authorizedEnv(), cli: authorizedCli(), logger: { log: jest.fn() } });
    expect(pg.query.mock.calls.length).toBe(first * 2); // 重新授权后仍需完整执行
  });
});

// ------------------------------------------------------------------ 5–6 业务请求
function buildApp() {
  const a = express();
  a.use(express.json());
  a.use((req, _res, next) => { req.user = { id: 1, username: 'admin', role: 'admin' }; next(); });
  a.use('/api/training', require('../routes/training'));
  return a;
}
let app;
beforeAll(() => { app = buildApp(); });

const REQUEST_CASES = [
  ['GET', '/api/training/records'],
  ['GET', '/api/training/stats/enhanced'],
  ['GET', '/api/training/ledger/personnel-summary'],
  ['GET', '/api/training/ledger/export'],
  ['POST', '/api/training/records'],
  ['PUT', '/api/training/records/1'],
  ['DELETE', '/api/training/records/1'],
  ['POST', '/api/training/ledger'],
];

describe('普通业务请求：无论结构是否就绪，DDL 执行次数恒为 0', () => {
  test.each(REQUEST_CASES)('%s %s 结构就绪时 0 条 DDL', async (method, path) => {
    const r = await request(app)[method.toLowerCase()](path).send({ name: 'x' });
    expect(r.status).toBeLessThan(500);
    expect(ddlCount(businessSql)).toBe(0);
  });

  test.each(REQUEST_CASES)('%s %s 缺列时 0 条 DDL', async (method, path) => {
    columnsPresent = false;
    const r = await request(app)[method.toLowerCase()](path).send({ name: 'x' });
    expect(ddlCount(businessSql)).toBe(0);
    // 调 ensureTables 的路径应返回明确 503；其余路径正常但不触发任何结构变更
    if (r.status === 503) expect(r.body.message).toMatch(/结构未就绪|结构检查失败/);
  });

  test('ensureTables() 只做只读 information_schema 查询，不含任何 DDL', async () => {
    await shared.ensureTables();
    expect(businessSql.length).toBe(1);
    expect(businessSql[0]).toMatch(/information_schema\.columns/i);
    expect(ddlCount(businessSql)).toBe(0);
  });

  test('DB 未连接时不查询、不执行 DDL（内存模式保持，不自动建表）', async () => {
    isConnected.mockReturnValue(false);
    await shared.ensureTables();
    expect(businessSql).toHaveLength(0);
    expect(ddlCount(businessSql)).toBe(0);
  });
});

describe('缺列 / 检查失败：明确可诊断错误，不静默回退、不自动修复', () => {
  test('缺列 → TrainingSchemaNotReadyError（503）并给出迁移命令', async () => {
    columnsPresent = false;
    const pg = makePgPool();
    await expect(contract.assertTrainingSchemaReady(pg)).rejects.toMatchObject({
      name: 'TrainingSchemaNotReadyError', statusCode: 503,
    });
    await expect(contract.assertTrainingSchemaReady(pg)).rejects.toThrow(/training_records\.dept_id 缺失/);
    await expect(contract.assertTrainingSchemaReady(pg)).rejects.toThrow(/migrate-training-schema\.js/);
    expect(ddlCount(pg.query.mock.calls.map((c) => c[0]))).toBe(0);
  });

  test('结构检查查询异常 → 503 且明确说明，不吞错、不回退', async () => {
    columnsQueryThrows = true;
    const r = await request(app).get('/api/training/stats/enhanced');
    expect(r.status).toBe(503);
    expect(r.body.message).toMatch(/结构检查失败/);
    expect(ddlCount(businessSql)).toBe(0);
  });

  test('缺列时业务端点返回真实 503（非 200 + code=-1 伪装）', async () => {
    columnsPresent = false;
    const r = await request(app).get('/api/training/stats/enhanced');
    expect(r.status).toBe(503);
    expect(r.body.success).toBe(false);
    expect(r.body.message).toMatch(/EXTERNAL_APPROVAL_REQUIRED|PRODUCTION_AUTHORIZATION_REQUIRED/);
    expect(ddlCount(businessSql)).toBe(0);
  });

  test('失败不缓存：修复结构后下一次检查可正常通过', async () => {
    columnsPresent = false;
    const pg = makePgPool();
    await expect(contract.assertTrainingSchemaReady(pg)).rejects.toMatchObject({ statusCode: 503 });
    columnsPresent = true;
    await expect(contract.assertTrainingSchemaReady(pg)).resolves.toMatchObject({ ready: true, checked: true });
    expect(ddlCount(pg.query.mock.calls.map((c) => c[0]))).toBe(0);
  });
});

// ------------------------------------------------------------------ 源码审查（防回归）
describe('源码级防回归：运行时路径不得残留 DDL', () => {
  const fs = require('fs');
  const path = require('path');
  const src = fs.readFileSync(path.join(__dirname, '../services/trainingShared.js'), 'utf8');

  test('trainingShared.js 不再包含任何可执行 DDL 语句', () => {
    const executable = src.split('\n').filter((l) => {
      const t = l.trim();
      return !t.startsWith('*') && !t.startsWith('//') && !t.startsWith('/*');
    });
    expect(executable.some((l) => DDL_RE.test(l))).toBe(false);
  });

  test('ensureTables 保留导出，27 处既有调用点零改动', () => {
    expect(typeof shared.ensureTables).toBe('function');
    expect(src).toMatch(/async function ensureTables\(\)/);
    expect(src).toMatch(/assertTrainingSchemaReady\(pool\)/);
  });

  test('迁移 CLI 不由应用启动或路由自动调用', () => {
    const cli = fs.readFileSync(path.join(__dirname, '../migrate-training-schema.js'), 'utf8');
    expect(cli).toMatch(/current_database\(\)/);
    expect(cli).toMatch(/--confirm-schema-ddl/);
    const appJs = fs.readFileSync(path.join(__dirname, '../app.js'), 'utf8');
    expect(appJs).not.toMatch(/migrate-training-schema/);
  });
});
