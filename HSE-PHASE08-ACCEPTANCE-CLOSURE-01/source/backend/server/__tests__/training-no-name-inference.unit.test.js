/**
 * P1-02 / A4-S2 + A4-S3：培训域去姓名推断 employee_id（trainingShared / trainingRecordService / trainingOcrService）
 */
jest.mock('../config/db', () => ({
  pool: { query: jest.fn(), connect: jest.fn() },
  isConnected: jest.fn(() => true),
  testConnection: jest.fn(async () => true),
}));
jest.mock('../services/signinAttribution', () => ({
  SigninAttribution: jest.fn().mockImplementation(() => ({})),
}));
jest.mock('../services/ai/visionService', () => ({
  recognizeTrainingImage: jest.fn(),
  getVisionProviderStatus: jest.fn(() => ({})),
}));

const express = require('express');
const request = require('supertest');
const { pool } = require('../config/db');
const { hashSensitive } = require('../utils/encryption');
const trainingShared = require('../services/trainingShared');
const trainingRecordService = require('../services/trainingRecordService');
const trainingOcrService = require('../services/trainingOcrService');

const quietLogger = { error: jest.fn(), warn: jest.fn(), log: jest.fn() };

let mockState;
let warnSpy;

function setupMockState() {
  mockState = {
    // users.id → { employee_id, is_active }
    users: {
      50: { employee_id: 101, is_active: true }, // production 角色，所属组织 [10]
      51: { employee_id: null, is_active: true }, // 未绑定 users.employee_id 的 production 账号
    },
    // 员工当前在职组织 employee_assignment
    empOrg: {
      101: [10],
      202: [99], // 同名另一员工在跨乡镇单位 99
      303: [10],
    },
    employees: {
      101: { id: 101, name: '张三', employee_code: 'E101' },
      202: { id: 202, name: '张三', employee_code: 'E202' }, // 与 101 同名！
      303: { id: 303, name: '李四', employee_code: 'E303' },
    },
    records: {
      7: { id: 7, employee_id: 303, personnel_id: 303, name: '李四', dept: '原部门', dept_id: 10, is_deleted: false },
    },
    ledgerNameRows: [], // confirmSigninMetrics 的在职正式员工候选
    allSql: [],
    inserts: [],
    updates: [],
    txInsertParams: [],
    txUpdateParams: [],
    txInsertsCount: 0,
  };
}

function commonQueryHandler(sql, params = []) {
  const s = String(sql);
  mockState.allSql.push(s);
  if (/information_schema\.columns/i.test(s)) {
    return Promise.resolve({ rows: [{ column_name: params[1] || 'dept_id' }] });
  }
  if (/SELECT employee_id, is_active FROM public\.users WHERE id = \$1/i.test(s)) {
    const u = mockState.users[params[0]];
    return Promise.resolve({ rows: u ? [u] : [] });
  }
  if (/WITH RECURSIVE sub/i.test(s)) {
    const baseIds = Array.isArray(params[0]) ? params[0] : [];
    return Promise.resolve({ rows: baseIds.map((id) => ({ id })) });
  }
  if (/FROM employee_assignment/i.test(s) && /WHERE employee_id = \$1/i.test(s)) {
    const orgIds = mockState.empOrg[Number(params[0])] || [];
    return Promise.resolve({ rows: orgIds.map((org_unit_id) => ({ org_unit_id })) });
  }
  if (/WHERE id_card_hash = \$1/i.test(s)) {
    const hash = params[0];
    // 撞库 hash：两个员工 id
    if (hash === hashSensitive('110101199001010000')) {
      return Promise.resolve({ rows: [{ id: 101 }, { id: 202 }] });
    }
    if (hash === hashSensitive('110101199001011011')) {
      return Promise.resolve({ rows: [{ id: 101 }] });
    }
    return Promise.resolve({ rows: [] });
  }
  if (/SELECT name FROM v_employee_org_full\s+WHERE employee_id = \$1/i.test(s)) {
    const e = mockState.employees[Number(params[0])];
    return Promise.resolve({ rows: e ? [{ name: e.name }] : [] });
  }
  if (/SELECT name FROM employee WHERE id = \$1/i.test(s)) {
    const e = mockState.employees[Number(params[0])];
    return Promise.resolve({ rows: e ? [{ name: e.name }] : [] });
  }
  if (/SELECT org_name, position_name FROM v_employee_org_full WHERE employee_id = \$1/i.test(s)) {
    const e = mockState.employees[Number(params[0])];
    return Promise.resolve({ rows: e ? [{ org_name: '单位' + e.id, position_name: '岗位' + e.id }] : [] });
  }
  if (/SELECT org_name FROM v_employee_org_full WHERE employee_id = \$1/i.test(s)) {
    const e = mockState.employees[Number(params[0])];
    return Promise.resolve({ rows: e ? [{ org_name: '单位' + e.id }] : [] });
  }
  if (/FROM v_employee_org_full v\s+JOIN employee e/i.test(s)) {
    return Promise.resolve({ rows: mockState.ledgerNameRows });
  }
  if (/SELECT \* FROM training_records WHERE id = \$1 AND is_deleted = false(?! FOR UPDATE)/i.test(s)) {
    const r = mockState.records[Number(params[0])];
    return Promise.resolve({ rows: r ? [r] : [] });
  }
  if (/INSERT INTO training_records/i.test(s)) {
    mockState.inserts.push({ sql: s, params });
    const row = buildReturnedRow(params);
    return Promise.resolve({ rows: [row] });
  }
  if (/UPDATE training_records SET/i.test(s)) {
    mockState.updates.push({ sql: s, params });
    return Promise.resolve({ rows: [{ id: Number(params[params.length - 1]), name: params[0] || '李四', personnel_id: params[1], employee_id: params[15], trainer_id: params[16], dept_id: 10 }] });
  }
  return Promise.resolve({ rows: [] });
}

function buildReturnedRow(params) {
  return {
    id: 9001,
    personnel_id: params[0],
    name: params[1],
    id_card: params[2],
    dept: params[3],
    position: params[4],
    training_type: params[7],
    training_date: params[8],
    duration_minutes: params[9],
    content: params[10],
    result: params[11],
    score: params[12],
    trainer: params[13],
    employee_id: params[15],
    trainer_id: params[16],
    dept_id: params[21] != null ? params[21] : (params[18] != null && params.length === 19 ? params[18] : null),
  };
}

function fakeTxClient() {
  return {
    query: jest.fn(async (sql, params = []) => {
      const s = String(sql);
      mockState.allSql.push(s);
      if (/^BEGIN|^COMMIT|^ROLLBACK/i.test(s.trim())) return { rows: [] };
      if (/SELECT \* FROM training_records WHERE id = \$1 AND is_deleted = false FOR UPDATE/i.test(s)) {
        const r = mockState.records[Number(params[0])];
        return { rows: r ? [r] : [] };
      }
      if (/INSERT INTO training_records/i.test(s)) {
        mockState.txInsertsCount++;
        mockState.txInsertParams.push(params);
        return { rows: [buildReturnedRow(params)] };
      }
      if (/UPDATE training_records SET/i.test(s)) {
        mockState.txUpdateParams.push(params);
        return { rows: [{ id: Number(params[18]), name: params[0], personnel_id: params[1], employee_id: params[15], trainer_id: params[16], dept_id: 10 }] };
      }
      return { rows: [] }; // 审计写入 sys_operation_log
    }),
    release: jest.fn(),
  };
}

function buildSubRouteApp(user) {
  const app = express();
  app.use(express.json());
  app.use((req, res, next) => {
    if (user) req.user = user;
    next();
  });
  const router = express.Router();
  trainingShared.createTrainingSubRoute(router, 'ledger', '安全培训', 'ledger');
  app.use('/', router);
  return app;
}

beforeEach(() => {
  setupMockState();
  pool.query.mockReset();
  pool.query.mockImplementation(commonQueryHandler);
  pool.connect.mockReset();
  pool.connect.mockImplementation(async () => fakeTxClient());
  warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});
  jest.spyOn(console, 'log').mockImplementation(() => {});
});

afterEach(() => {
  warnSpy.mockRestore();
  console.log.mockRestore();
});

describe('resolveTrainingPersonId / resolveTrainerEmployeeId 单元契约', () => {
  test('纯姓名（即使姓名唯一）返回 null 且 0 次 SQL；显式正整数 employee_id 直接返回', async () => {
    expect(await trainingShared.resolveTrainingPersonId('张三', null, null)).toBeNull();
    expect(pool.query).not.toHaveBeenCalled();

    expect(await trainingShared.resolveTrainingPersonId('张三', null, 8888)).toBe(8888);
    expect(await trainingShared.resolveTrainingPersonId('李四', null, '8888')).toBe(8888);
    expect(pool.query).not.toHaveBeenCalled();

    for (const bad of [0, -5, 'abc', NaN, Infinity]) {
      expect(await trainingShared.resolveTrainingPersonId('张三', null, bad)).toBeNull();
    }
  });

  test('唯一身份证 hash 命中返回员工 id（LIMIT 2 校验）；撞库 2 行或查询异常返回 null，绝不回退姓名', async () => {
    pool.query.mockClear();
    const ok = await trainingShared.resolveTrainingPersonId('张三', '110101199001011011', null);
    expect(ok).toBe(101);
    expect(String(pool.query.mock.calls[0][0])).toContain('LIMIT 2');
    expect(String(pool.query.mock.calls[0][0])).not.toContain('name');

    pool.query.mockClear();
    const dup = await trainingShared.resolveTrainingPersonId('张三', '110101199001010000', null);
    expect(dup).toBeNull();
    expect(pool.query).toHaveBeenCalledTimes(1); // 未发生姓名二次查询

    pool.query.mockRejectedValueOnce(new Error('db down'));
    const failClosed = await trainingShared.resolveTrainingPersonId('张三', '110101199001011011', null);
    expect(failClosed).toBeNull();
  });

  test('resolveTrainerEmployeeId：姓名文本返回 null 且 0 SQL；显式数字 trainer_id 正常返回', () => {
    for (const nm of ['王老师', '张三', '', '   ', null, undefined, '12abc']) {
      expect(trainingShared.resolveTrainerEmployeeId(nm)).toBeNull();
    }
    expect(pool.query).not.toHaveBeenCalled();
    expect(trainingShared.resolveTrainerEmployeeId(4321)).toBe(4321);
    expect(trainingShared.resolveTrainerEmployeeId('4321')).toBe(4321);
    expect(pool.query).not.toHaveBeenCalled();
  });
});

describe('trainingRecordService.createRecord / updateRecord 去姓名推断', () => {
  test('仅填姓名（同名张三在库中存在）→ employee_id 为 null，不以 personnel_id 冒充，不空查 org', async () => {
    const r = await trainingRecordService.createRecord(
      { name: '张三', trainer: '王老师', personnel_id: 999 },
      { id: 1, role: 'admin' }
    );
    expect(r.error).toBeUndefined();
    expect(mockState.inserts.length).toBe(1);
    const p = mockState.inserts[0].params;
    expect(p[15]).toBeNull();  // $16 employee_id
    expect(p[0]).toBe(999);    // $1 personnel_id 保留独立语义
    expect(p[16]).toBeNull();  // $17 trainer_id 不按讲师姓名推断
    // 没有对 employee_id = NULL 的 org 查询
    const nullOrgQuery = pool.query.mock.calls.some(([sql, params]) => /v_employee_org_full/.test(String(sql)) && params && params[0] == null);
    expect(nullOrgQuery).toBe(false);
  });

  test('显式 employee_id（含 camelCase employeeId）正常落键；personnel_id 不冒充 employee_id', async () => {
    const r = await trainingRecordService.createRecord(
      { name: '张三', personnel_id: 777, employeeId: 202, trainer: '张老师' },
      { id: 1, role: 'admin' }
    );
    expect(r.error).toBeUndefined();
    const p = mockState.inserts[0].params;
    expect(p[15]).toBe(202); // employee_id = 202，而非 personnel_id 777
    expect(r.payload.employeeId).toBe(202);

    mockState.inserts = [];
    const r2 = await trainingRecordService.createRecord({ name: '张三', personnel_id: 888 }, { id: 1, role: 'admin' });
    expect(mockState.inserts[0].params[15]).toBeNull();
    expect(r2.payload.employeeId).toBeNull();
  });

  test('跨乡镇权限边界：production 角色改挂其他单位同名员工 202 被 403 拒绝且零写入；本单位员工 101 放行', async () => {
    const prodUser = { id: 50, role: 'production' }; // users[50].employee_id=101, empOrg[101]=[10]
    const cross = await trainingRecordService.createRecord(
      { name: '张三', employee_id: 202, dept_id: 99 },
      prodUser
    );
    expect(cross.error).toBeTruthy();
    expect(cross.error.code).toBe(403);
    expect(mockState.inserts.length).toBe(0);

    const own = await trainingRecordService.createRecord(
      { name: '张三', employee_id: 101, dept_id: 99 },
      prodUser
    );
    expect(own.error).toBeUndefined();
    expect(mockState.inserts.length).toBe(1);
    expect(mockState.inserts[0].params[21]).toBe(10); // dept_id 服务端派生为 10，不取客户端 99
  });

  test('未绑定 users.employee_id 的 production 账号：createRecord 403 拒绝且零写入', async () => {
    const r = await trainingRecordService.createRecord(
      { name: '张三', employee_id: 101 },
      { id: 51, role: 'production' }
    );
    expect(r.error).toBeTruthy();
    expect(r.error.code).toBe(403);
    expect(mockState.inserts.length).toBe(0);
  });

  test('updateRecord：未传 employee_id 时 $16 为 null（COALESCE 保留原值），personnel_id 不写入 employee_id', async () => {
    const r = await trainingRecordService.updateRecord(7, { name: '张三', personnel_id: 888 }, { id: 1, role: 'admin' });
    expect(r.error).toBeUndefined();
    expect(mockState.updates.length).toBe(1);
    const p = mockState.updates[0].params;
    expect(p[15]).toBeNull(); // $16 employee_id 不是 888
    expect(p[1]).toBe(888);   // $2 personnel_id 按自身语义更新

    mockState.updates = [];
    await trainingRecordService.updateRecord(7, { employee_id: 202, trainer: '王老师' }, { id: 1, role: 'admin' });
    const p2 = mockState.updates[0].params;
    expect(p2[15]).toBe(202);
    expect(p2[16]).toBeNull(); // trainer 姓名不推断 trainer_id
  });
});

describe('createTrainingSubRoute 子路由 POST/PUT 去 personnel_id→employee_id 回退', () => {
  test('POST 纯姓名 + personnel_id 落 employee_id=NULL；显式 employee_id 正常落键', async () => {
    const app = buildSubRouteApp({ id: 1, username: 'admin', role: 'admin' });
    const res1 = await request(app).post('/ledger').send({ name: '张三', personnel_id: 999, trainer: '王老师' });
    expect(res1.status).toBe(200);
    expect(res1.body.code).toBe(0);
    expect(mockState.txInsertParams.length).toBe(1);
    expect(mockState.txInsertParams[0][15]).toBeNull(); // $16 employee_id
    expect(mockState.txInsertParams[0][0]).toBe(999);   // $1 personnel_id
    expect(mockState.txInsertParams[0][16]).toBeNull(); // $17 trainer_id

    const res2 = await request(app).post('/ledger').send({ name: '张三', personnel_id: 999, employee_id: 202 });
    expect(res2.status).toBe(200);
    expect(mockState.txInsertParams[1][15]).toBe(202);
  });

  test('POST 越权：restricted 用户伪造组织字段或改挂外单位同名员工 202 均 403 且事务回滚零写入', async () => {
    const app = buildSubRouteApp({ id: 50, username: 'prod', role: 'production' });
    const forgedOrg = await request(app).post('/ledger').send({ name: '张三', employee_id: 101, dept_id: 99 });
    expect(forgedOrg.status).toBe(403);

    const crossEmp = await request(app).post('/ledger').send({ name: '张三', employee_id: 202 });
    expect(crossEmp.status).toBe(403);

    expect(mockState.txInsertsCount).toBe(0);
  });

  test('PUT 未传 employee_id 时仅传 personnel_id=888 不改写 employee_id（$16 为 null）', async () => {
    const app = buildSubRouteApp({ id: 1, username: 'admin', role: 'admin' });
    const res = await request(app).put('/ledger/7').send({ name: '张三', personnel_id: 888 });
    expect(res.status).toBe(200);
    expect(mockState.txUpdateParams.length).toBe(1);
    expect(mockState.txUpdateParams[0][15]).toBeNull();
  });
});

describe('trainingOcrService.confirm：OCR 入库与签到场次汇总去姓名猜测', () => {
  test('OCR confirm：纯姓名 + personnel_id 落 employee_id=NULL；显式 employee_id 正常落键（不受 personnel_id 干扰）', async () => {
    const res = await trainingOcrService.confirm({
      body: {
        rows: [
          { name: '张三', personnel_id: 777, trainer: '王老师', training_date: '2026-12-20' },
          { name: '张三', employee_id: 202, personnel_id: 999, training_date: '2026-12-20' },
        ],
      },
    });
    expect(res.error).toBeUndefined();
    expect(res.payload.inserted).toBe(2);
    expect(mockState.inserts.length).toBe(2);

    const p1 = mockState.inserts[0].params;
    expect(p1[15]).toBeNull(); // 第一行 employee_id 不是 personnel_id 777，也不按姓名猜 101/202
    expect(p1[0]).toBe(777);   // personnel_id 独立保留

    const p2 = mockState.inserts[1].params;
    expect(p2[15]).toBe(202); // 第二行用显式 employee_id 202，不是 personnel_id 999
    expect(p2[0]).toBe(202);
  });

  test('OCR 签到完整性汇总：同名正式员工多人时不取第一条猜人，trainer_id 留空并列入待核验名单', async () => {
    mockState.ledgerNameRows = [
      { employee_id: 101, name: '王经理' },
      { employee_id: 202, name: '王经理' },
    ];
    const res = await trainingOcrService.confirm({
      body: {
        month: '2026-12',
        rows: [{ trainer: '王经理', missing_signature_count: 2, expected_count: 10, actual_count: 8 }],
      },
    });
    expect(res.error).toBeUndefined();
    expect(mockState.ledgerNameRows.length).toBe(2);
    // txClient 内 INSERT hse_training_ledger_monthly
    const txClientFactory = pool.connect.mock.results[0];
    const txClient = await txClientFactory.value;
    const ledgerInsert = txClient.query.mock.calls.find(([sql]) => /INSERT INTO hse_training_ledger_monthly/i.test(String(sql)));
    expect(ledgerInsert).toBeTruthy();
    expect(ledgerInsert[1][0]).toBeNull(); // $1 trainer_id 留空
    expect(res.payload.ambiguousNames).toContain('王经理');
    expect(res.payload.unmatched).toContain('王经理');
  });

  test('OCR 签到完整性汇总：唯一正式员工命中时才落 trainer_id', async () => {
    mockState.ledgerNameRows = [{ employee_id: 303, name: '王经理' }];
    const res = await trainingOcrService.confirm({
      body: {
        month: '2026-12',
        rows: [{ trainer: '王经理', missing_signature_count: 1, expected_count: 5, actual_count: 4 }],
      },
    });
    expect(res.error).toBeUndefined();
    const txClient = await pool.connect.mock.results[0].value;
    const ledgerInsert = txClient.query.mock.calls.find(([sql]) => /INSERT INTO hse_training_ledger_monthly/i.test(String(sql)));
    expect(ledgerInsert[1][0]).toBe(303);
    expect(res.payload.unmatched).toEqual([]);
  });
});
