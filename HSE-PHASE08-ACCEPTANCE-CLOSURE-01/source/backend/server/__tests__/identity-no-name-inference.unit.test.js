/**
 * P1-02 横向防姓名推断验证：
 *   - 授权服务静态源码护栏（不存在按 name/violator_name 匹配 employee 推断身份 SQL）
 *   - Excel 纯姓名行拒绝（带行号）、显式 employee_id / 工号 / 唯一身份证 hash 正常解析、同名不误匹配
 *   - insurancePersonnelService 导入 fail-closed 不回退姓名
 *   - gridInspectionRepository 身份由后端解析且不可被前端参数覆盖
 */
jest.mock('xlsx', () => {
  const actual = jest.requireActual('xlsx');
  return { ...actual, readFile: jest.fn() };
});
jest.mock('../config/db', () => ({
  pool: { query: jest.fn(), connect: jest.fn() },
  isConnected: jest.fn(() => true),
  testConnection: jest.fn(async () => true),
}));
jest.mock('../services/importShared', () => {
  const actual = jest.requireActual('../services/importShared');
  return {
    ...actual,
    attachViolationImages: jest.fn(async () => ({ attached: 0, skipped: true })),
    attachGridImages: jest.fn(async () => ({ attached: 0 })),
  };
});
jest.mock('../middleware/upload', () => {
  const noop = (req, res, next) => next();
  const uploader = { single: () => noop, array: () => noop };
  return { uploadExcel: uploader, uploadImage: uploader, uploadDocument: uploader, uploadInsurance: uploader, uploadHazard: uploader, createUploader: jest.fn(() => uploader), ensureDir: jest.fn(), deleteFile: jest.fn(), validateUploadedFile: jest.fn(), fixFilenameEncoding: jest.fn((n) => n) };
});
jest.mock('../routes/audit', () => ({ auditLog: jest.fn() }));
jest.mock('../services/gridCompletionService', () => ({}));
jest.mock('../services/gridUncheckedDeductionService', () => ({ syncGridUncheckedDeductions: jest.fn() }));

// gridInspectionRepository 的 WPS 适配层 mock（避免真实外部 WPS 连接）
jest.mock('../services/wpsGridSyncService', () => ({ FIELD_MAP: [] }));
jest.mock('../services/wps/wpsFieldMap', () => ({
  byBiz: (k) => ({ mode: 'readwrite', wps: k, pg: k }),
  byPg: (k) => ({ mode: 'readwrite', wps: k, pg: k }),
}));
jest.mock('../services/wps/wpsDbsheetAdapter', () => ({
  createRecord: jest.fn(async (arr) => [{ id: 'rec-1', fields: arr[0] }]),
  getRecord: jest.fn(),
  updateRecord: jest.fn(),
  deleteRecord: jest.fn(),
  normalizeAttachments: jest.fn((v) => (Array.isArray(v) ? v : [])),
}));
jest.mock('../services/wps/gridDataSource', () => ({ assertReverseWriteAllowed: jest.fn() }));

const fs = require('fs');
const path = require('path');
const XLSX = require('xlsx');
const { pool } = require('../config/db');
const { hashSensitive } = require('../utils/encryption');
const { confirmImportNative } = require('../services/importExcelService');
const { importPersonnel } = require('../services/insurancePersonnelService');
const { personnelImportRowSchema } = require('../schemas/insurance');
const adapter = require('../services/wps/wpsDbsheetAdapter');
const gridInspectionRepository = require('../services/wps/gridInspectionRepository');

const EMPLOYES = [
  { employee_id: 101, employee_code: 'E101', name: '张三', org_name: '甲单位', position_name: '驾驶员', employee_deleted: false, hash: hashSensitive('110101199001011011') },
  { employee_id: 202, employee_code: 'E202', name: '张三', org_name: '乙单位', position_name: '保洁员', employee_deleted: false, hash: hashSensitive('110101199001019999') },
  { employee_id: 303, employee_code: 'E303', name: '李四', org_name: '甲单位', position_name: '安全员', employee_deleted: false, hash: hashSensitive('110101198802028888') },
];

let dupHashSet;
let inserts;
let updates;
let usersById;
let snapshots;

function installMockDb() {
  dupHashSet = new Set();
  inserts = [];
  updates = [];
  usersById = {
    501: [{ id: 501, employee_id: 101, is_active: true }],
    502: [{ id: 502, employee_id: null, is_active: true }],
  };
  snapshots = [
    { employee_id: 101, employee_code: 'E101', name: '张三', assignment_id: 11, org_name: '甲单位', unit_name: '甲班组', position_name: '驾驶员', assignment_status: 'active', employee_deleted: false },
  ];

  pool.query.mockReset();
  pool.query.mockImplementation(async (sql, params = []) => {
    const s = String(sql);
    // 全局红线：出现 employee/v_employee_org_full 按姓名 WHERE 条件直接失败
    if (/WHERE\s+(?:BTRIM\s*\(\s*)?(?:\w+\.)?name\s*\)?\s*(?:=|ANY\s*\()/i.test(s)) {
      throw new Error(`严禁姓名匹配员工 SQL: ${s}`);
    }
    if (/FROM\s+public\.users\s+WHERE\s+id\s*=\s*\$1/i.test(s)) {
      return { rows: usersById[params[0]] || [] };
    }
    if (/SELECT id, name, is_deleted, employee_code FROM public\.employee WHERE id = \$1/i.test(s)) {
      const emp = EMPLOYES.find((e) => e.employee_id === Number(params[0]));
      return { rows: emp ? [{ id: emp.employee_id, name: emp.name, is_deleted: false, employee_code: emp.employee_code }] : [] };
    }
    if (/SELECT id FROM public\.employee WHERE id = \$1 AND is_deleted = false/i.test(s)) {
      const emp = EMPLOYES.find((e) => e.employee_id === Number(params[0]));
      return { rows: emp ? [{ id: emp.employee_id }] : [] };
    }
    if (/em\.id_card_hash\s*=\s*\$1/i.test(s)) {
      const hash = params[0];
      let matched = [];
      if (hash === hashSensitive('110101199001010000')) {
        matched = [EMPLOYES[0], EMPLOYES[1]];
      } else {
        const emp = EMPLOYES.find((e) => e.hash === hash);
        if (emp) matched = [emp];
      }
      return { rows: matched.map((e) => ({ employee_id: e.employee_id, employee_code: e.employee_code, name: e.name, org_name: e.org_name, position_name: e.position_name })) };
    }
    if (/FROM v_employee_current/i.test(s)) {
      if (/SELECT employee_id, employee_code, name, assignment_id/i.test(s)) {
        // currentEmployeeContext 快照查询
        const row = snapshots.find((r) => Number(r.employee_id) === Number(params[0]));
        return { rows: row ? [row] : [] };
      }
      const toView = (e) => ({ employee_id: e.employee_id, employee_code: e.employee_code, name: e.name, org_name: e.org_name, position_name: e.position_name });
      if (/WHERE employee_id = \$1/i.test(s)) {
        return { rows: EMPLOYES.filter((e) => e.employee_id === Number(params[0])).map(toView) };
      }
      if (/WHERE employee_code = \$1/i.test(s)) {
        return { rows: EMPLOYES.filter((e) => e.employee_code === params[0]).map(toView) };
      }
    }
    if (/SELECT filepath, original_name FROM file_records/i.test(s)) {
      return { rows: [{ filepath: '/tmp/p1-02-in-mem.xlsx', original_name: 'mock.xlsx' }] };
    }
    if (/information_schema\.columns/i.test(s)) {
      return { rows: [{ '?column?': 1 }] };
    }
    if (/SELECT \* FROM training_records WHERE/i.test(s) || /SELECT \* FROM violation_records WHERE/i.test(s)) {
      return { rows: [] }; // 默认无既有冲突记录
    }
    if (/INSERT INTO training_records|INSERT INTO violation_records/i.test(s)) {
      inserts.push({ sql: s, params });
      return { rows: [], rowCount: 1 };
    }
    if (/UPDATE training_records|UPDATE violation_records/i.test(s)) {
      updates.push({ sql: s, params });
      return { rows: [], rowCount: 1 };
    }
    if (/UPDATE file_records/i.test(s)) {
      return { rows: [] };
    }
    if (/FROM personnel_insurance p/i.test(s)) {
      return { rows: [] };
    }
    if (/INSERT INTO personnel_insurance/i.test(s)) {
      inserts.push({ sql: s, params });
      return { rows: [], rowCount: 1 };
    }
    return { rows: [] };
  });
}

beforeEach(() => {
  jest.spyOn(console, 'log').mockImplementation(() => {});
  jest.spyOn(console, 'warn').mockImplementation(() => {});
  installMockDb();
});

afterEach(() => {
  console.log.mockRestore();
  console.warn.mockRestore();
});

function mockWorkbook(headers, rows) {
  const ws = XLSX.utils.aoa_to_sheet([headers, ...rows]);
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, ws, 'Sheet1');
  XLSX.readFile.mockReturnValue(wb);
}

function extractInsertRows(sql, params) {
  // 从单批或单条 INSERT 中按列切分（每行一个元素数组）
  const m = sql.match(/INSERT INTO \w+ \(([^)]+)\) VALUES /i);
  const cols = m[1].split(',').map((c) => c.trim());
  const rowCount = params.length / cols.length;
  const out = [];
  for (let r = 0; r < rowCount; r++) {
    const obj = {};
    cols.forEach((c, i) => { obj[c] = params[r * cols.length + i]; });
    out.push(obj);
  }
  return out;
}

describe('授权文件静态护栏：不存在姓名推断员工 ID 的 SQL', () => {
  const servicesDir = path.join(__dirname, '..', 'services');
  test('currentEmployeeContext / trainingShared / employeeService / importExcelService 均无姓名匹配员工 SQL', () => {
    const contextSrc = fs.readFileSync(path.join(servicesDir, 'currentEmployeeContext.js'), 'utf8');
    expect(contextSrc).not.toContain("require('./employeeResolver')");
    expect(contextSrc).not.toMatch(/WHERE\s+name\s*=/i);
    expect(contextSrc).not.toMatch(/BTRIM\(name\)/i);

    const trainingSharedSrc = fs.readFileSync(path.join(servicesDir, 'trainingShared.js'), 'utf8');
    expect(trainingSharedSrc).not.toMatch(/WHERE\s+name\s*=\s*\$1/i);

    const empServiceSrc = fs.readFileSync(path.join(servicesDir, 'employeeService.js'), 'utf8');
    expect(empServiceSrc).not.toMatch(/\bFROM\s+(?:public\.)?violations\b/i);
    expect(empServiceSrc).not.toMatch(/name\s*=\s*\$1|name\s*=\s*\(SELECT\s+name/i);

    const importSrc = fs.readFileSync(path.join(servicesDir, 'importExcelService.js'), 'utf8');
    expect(importSrc).not.toMatch(/WHERE\s+name\s*=\s*ANY\(\$1\)/i);

    const trainingOcrSrc = fs.readFileSync(path.join(servicesDir, 'trainingOcrService.js'), 'utf8');
    expect(trainingOcrSrc).not.toContain('employeeId || r.personnel_id');
  });
});

describe('importExcelService：纯姓名拒绝 + 显式身份解析 + 同名不误匹配', () => {
  test('f1: 纯姓名行被拒绝并返回带行号错误（第1行/第2行），零 INSERT', async () => {
    mockWorkbook(
      ['姓名', '部门', '培训类型', '培训日期', '培训内容'],
      [
        ['张三', '甲单位', '安全培训', '2026-12-20', '纯姓名第1行'],
        ['李四', '甲单位', '安全培训', '2026-12-20', '纯姓名第2行'],
      ]
    );
    const r = await confirmImportNative(99, 'training', { id: 1, role: 'admin' });
    expect(r.success).toBe(true);
    expect(r.outcome).toBe('failed');
    expect(r.inserted).toBe(0);
    expect(r.updated).toBe(0);
    expect(r.skipped).toBe(2);
    expect(inserts.length).toBe(0);
    expect(r.rowErrors.length).toBe(2);
    expect(r.rowErrors.map((e) => e.row)).toEqual([1, 2]);
    expect(r.rowErrors[0].message).toContain('第1行');
    expect(r.rowErrors[1].message).toContain('第2行');
  });

  test('f2: 显式 employee_id 存在时正常解析落键（同名另一员工 101 不被误选），伪造姓名/不存在 ID 拒绝并带行号', async () => {
    mockWorkbook(
      ['姓名', '员工ID', '培训类型', '培训日期', '培训内容'],
      [
        ['张三', 202, '安全培训', '2026-12-20', '显式202行'],
        ['王五', 202, '安全培训', '2026-12-20', '伪造姓名行'],
        ['张三', 99999, '安全培训', '2026-12-20', '不存在ID行'],
      ]
    );
    const r = await confirmImportNative(99, 'training', { id: 1, role: 'admin' });
    expect(r.inserted).toBe(1);
    expect(r.skipped).toBe(2);
    expect(r.outcome).toBe('partial');

    const written = inserts.flatMap((x) => extractInsertRows(x.sql, x.params));
    expect(written.length).toBe(1);
    expect(written[0].employee_id).toBe(202);
    expect(written[0].name).toBe('张三');
    expect(written[0].trainer_id).toBeNull();
    expect('employee_code' in written[0]).toBe(false);

    expect(r.rowErrors.map((e) => e.row)).toEqual([2, 3]);
    expect(r.rowErrors[0].reason).toBe('name_mismatch');
    expect(r.rowErrors[1].reason).toBe('employee_not_found');
  });

  test('f3: 工号路径解析同名员工 202；身份证 hash 唯一命中可落键；hash 撞库（2 行）拒绝猜测', async () => {
    const card202 = '110101199001019999';
    const cardDup = '110101199001010000';
    mockWorkbook(
      ['姓名', '工号', '身份证号', '培训类型', '培训日期'],
      [
        ['张三', 'E202', '', '安全培训', '2026-12-21'],
        ['张三', '', card202, '安全培训', '2026-12-21'],
        ['张三', '', cardDup, '安全培训', '2026-12-21'],
      ]
    );

    const r = await confirmImportNative(99, 'training', { id: 1, role: 'admin' });
    expect(r.inserted).toBe(2);
    expect(r.skipped).toBe(1);
    const written = inserts.flatMap((x) => extractInsertRows(x.sql, x.params));
    expect(written.map((w) => w.employee_id).sort()).toEqual([202, 202]);
    const failedRows = r.rowErrors.filter((e) => typeof e === 'object');
    expect(failedRows.length).toBe(1);
    expect(failedRows[0].row).toBe(3);
    expect(failedRows[0].reason).toBe('employee_multiple_candidates');
  });

  test('f4: 同名不同人的冲突判定以人员 ID 区分，不因姓名相同被吞并', async () => {
    // 模拟库中已有员工 101 在同日期同类型的培训记录
    pool.query.mockImplementation(async (sql, params = []) => {
      const s = String(sql);
      if (/SELECT \* FROM training_records WHERE/i.test(s)) {
        return { rows: [{ id: 77, employee_id: 101, personnel_id: 101, name: '张三', training_type: '安全培训', training_date: '2026-12-22' }] };
      }
      if (/INSERT INTO training_records/i.test(s)) {
        inserts.push({ sql: s, params });
        return { rows: [], rowCount: 1 };
      }
      if (/SELECT filepath/i.test(s)) return { rows: [{ filepath: '/tmp/p1-02-in-mem.xlsx' }] };
      if (/information_schema\.columns/i.test(s)) return { rows: [{ '?column?': 1 }] };
      if (/UPDATE file_records/i.test(s)) return { rows: [] };
      if (/FROM v_employee_current/i.test(s)) {
        const toView = (e) => ({ employee_id: e.employee_id, employee_code: e.employee_code, name: e.name, org_name: e.org_name, position_name: e.position_name });
        return { rows: EMPLOYES.filter((e) => e.employee_id === Number(params[0])).map(toView) };
      }
      return { rows: [] };
    });

    mockWorkbook(
      ['姓名', '员工ID', '培训类型', '培训日期'],
      [['张三', 202, '安全培训', '2026-12-22']]
    );
    const r = await confirmImportNative(99, 'training', { id: 1, role: 'admin' });
    // 202 不与 101 的记录判重合并（INSERT 新行给 202，而不是把 202 的行当 101 已有记录跳过）
    expect(r.skipped).toBe(0);
    const written = inserts.flatMap((x) => extractInsertRows(x.sql, x.params));
    expect(written.some((w) => w.employee_id === 202)).toBe(true);
  });

  test('f5: 三违 Excel 纯 violator_name 拒绝（不写 violator_id），显式员工ID 行落键 violator_id 且不查 name', async () => {
    mockWorkbook(
      ['违章人姓名', '员工ID', '违章类型', '片区', '违章日期'],
      [
        ['张三', '', '违章操作', '片区A', '2026-12-20'],
        ['张三', 202, '违章操作', '片区A', '2026-12-20'],
      ]
    );
    const r = await confirmImportNative(99, 'violation', { id: 1, role: 'admin' });
    expect(r.inserted).toBe(1);
    expect(r.skipped).toBe(1);
    const written = inserts.flatMap((x) => extractInsertRows(x.sql, x.params));
    expect(written.length).toBe(1);
    expect(written[0].violator_id).toBe(202);
    expect(written[0].violator_name).toBe('张三');
    expect(written[0].nickname).toBeNull();
    expect('employee_id' in written[0]).toBe(false);
    expect('violator_code' in written[0]).toBe(false);
    const errObjs = r.rowErrors.filter((e) => typeof e === 'object');
    expect(errObjs.length).toBe(1);
    expect(errObjs[0].row).toBe(1);
  });
});

describe('insurancePersonnelService：未绑定/纯姓名 fail-closed 不回退姓名', () => {
  test('g1: 纯姓名保单行经 schema 拒绝（missing_employee_id + 行号）；绕过 schema 直传时服务内层仍拒绝 missing_employee_id', async () => {
    const r1 = await importPersonnel({
      body: { records: [{ personName: '张三', insuranceType: '工伤保险', startDate: '2026-01-01', expireDate: '2027-01-01' }] },
      personnelImportRowSchema,
    });
    expect(r1.payload.success).toBe(0);
    expect(r1.payload.failed).toBe(1);
    expect(r1.payload.rowErrors[0].row).toBe(1);
    expect(r1.payload.rowErrors[0].reason).toBe('missing_employee_id');
    expect(inserts.filter((x) => /personnel_insurance/.test(x.sql)).length).toBe(0);

    // 服务内层独立防线（即使上层 schema 被绕过也不按姓名查 employee）
    const passThroughSchema = { safeParse: (x) => ({ success: true, data: x }) };
    const r2 = await importPersonnel({
      body: { records: [{ personName: '张三', insuranceType: '工伤保险', startDate: '2026-01-01', expireDate: '2027-01-01' }] },
      personnelImportRowSchema: passThroughSchema,
    });
    expect(r2.payload.success).toBe(0);
    expect(r2.payload.rowErrors[0].reason).toBe('missing_employee_id');
    expect(inserts.filter((x) => /personnel_insurance/.test(x.sql)).length).toBe(0);
  });

  test('g2: 显式 employeeId=202 + personName 不一致时拒绝 name_mismatch，绝不强行关联；一致时正常写 202', async () => {
    const bad = await importPersonnel({
      body: { records: [{ employeeId: 202, personName: '李四', insuranceType: '工伤保险', startDate: '2026-01-01', expireDate: '2027-01-01' }] },
      personnelImportRowSchema,
    });
    expect(bad.payload.success).toBe(0);
    expect(bad.payload.rowErrors[0].reason).toBe('name_mismatch');

    const okRes = await importPersonnel({
      body: { records: [{ employeeId: 202, personName: '张三', insuranceType: '工伤保险', startDate: '2026-01-01', expireDate: '2027-01-01' }] },
      personnelImportRowSchema,
    });
    expect(okRes.payload.success).toBe(1);
    const policyInserts = inserts.filter((x) => /INSERT INTO personnel_insurance/i.test(x.sql));
    expect(policyInserts.length).toBe(1);
    expect(policyInserts[0].params[0]).toBe(202);
    expect(policyInserts[0].params[2]).toBe('张三');
  });
});

describe('gridInspectionRepository：巡查人员身份不可由前端伪造', () => {
  test('同名未绑定用户被拒绝且零 WPS 写入；已绑定用户强制使用后端 employeeId（覆盖前端伪造 inspectorEmployeeId）', async () => {
    adapter.createRecord.mockClear();
    // 未绑定用户（user.id=502 users.employee_id=null）+ 伪造 realName='张三'
    await expect(gridInspectionRepository.create({
      user: { id: 502, realName: '张三' },
      data: { inspectorEmployeeId: 101, inspector_name: '张三' },
      logger: { error() {} },
    })).rejects.toMatchObject({ identity: true });
    expect(adapter.createRecord).not.toHaveBeenCalled();

    // 已绑定 101 的用户，前端伪造 inspectorEmployeeId=202 / inspector_name='张三'（他人）
    await gridInspectionRepository.create({
      user: { id: 501, realName: '伪造名' },
      data: { inspectorEmployeeId: 202, inspector_name: '伪造名' },
      logger: { error() {} },
    });
    expect(adapter.createRecord).toHaveBeenCalledTimes(1);
    const fieldsMap = adapter.createRecord.mock.calls[0][0][0];
    expect(fieldsMap.inspectorEmployeeId).toBe('101');
    expect(fieldsMap.inspector_name).toBe('张三');
  });
});
