/**
 * A 线 · 培训记录六类接口组织范围闭环单测（FIX-ACCEPTANCE-03）
 *
 * 覆盖基线缺陷：
 *   1. exportRecords / getRecord / createRecord / updateRecord / deleteRecord
 *      完全没有行级组织范围（仅 listRecords 在 ACCEPTANCE-02 已收敛）；
 *   2. dept_id（组织归属列）此前可被客户端间接影响，创建/编辑未做服务端归属派生；
 *   3. 附件/版本入口可凭 record_id 跨组织读写。
 *
 * 本测试不连数据库：pool / isConnected 全部 mock，逐条断言真实 SQL 与参数；
 * 拒绝路径断言真实 403 / -2 描述符与「零写入」。
 */
jest.mock('../config/db', () => ({
  __esModule: true,
  pool: { query: jest.fn(), connect: jest.fn() },
  isConnected: jest.fn(() => true),
  testConnection: jest.fn(),
}));

const { pool, isConnected } = require('../config/db');
const schemaCapabilities = require('../utils/schemaCapabilities');
const scopeModule = require('../services/hazardScope');
const recordService = require('../services/trainingRecordService');
const attachmentService = require('../services/trainingAttachmentService');

const ORG_A = [10, 11, 12];
const PRODUCTION_USER = { id: 501, username: 'qa_prod_a', role: 'production' };
const ADMIN_USER = { id: 1, username: 'admin', role: 'admin' };

// 写入捕获器
let capturedWrites = [];

/**
 * 统一 pool.query 桩：按 SQL 语义分派。
 * 身份链（users→assignment→子树）与「员工组织归属」共用 employee_assignment 表，
 * 通过 employee_id 参数映射区分（empOrgMap）。
 */
function primePool(opt = {}) {
  const {
    orgUnitIds = ORG_A, bound = true, empOrgMap = {}, row = null, total = 0,
  } = opt;
  capturedWrites = [];
  pool.query.mockImplementation((sql, params) => {
    const s = String(sql);
    if (/information_schema\.columns/i.test(s)) {
      return Promise.resolve({ rows: [{ column_name: 'dept_id' }, { column_name: 'employee_id' }], rowCount: 2 });
    }
    if (/FROM public\.users WHERE id/i.test(s)) {
      return Promise.resolve({ rows: bound ? [{ employee_id: 9001, is_active: true }] : [], rowCount: bound ? 1 : 0 });
    }
    if (/FROM employee_assignment/i.test(s)) {
      const empId = Number(params && params[0]);
      if (empOrgMap[empId]) {
        return Promise.resolve({ rows: empOrgMap[empId].map((id) => ({ org_unit_id: id })), rowCount: empOrgMap[empId].length });
      }
      return Promise.resolve({ rows: bound ? [{ org_unit_id: orgUnitIds[0] }] : [], rowCount: bound ? 1 : 0 });
    }
    if (/WITH RECURSIVE sub/i.test(s)) {
      return Promise.resolve({ rows: orgUnitIds.map((id) => ({ id })), rowCount: orgUnitIds.length });
    }
    if (/FROM v_employee_org_full\s+WHERE name = \$1/i.test(s)) {
      return Promise.resolve({ rows: [], rowCount: 0 }); // 姓名落键不命中
    }
    if (/FROM v_employee_org_full WHERE employee_id/i.test(s)) {
      return Promise.resolve({ rows: [], rowCount: 0 }); // 部门文本自动带出：无
    }
    if (/FROM employee WHERE id_card_hash/i.test(s)) {
      return Promise.resolve({ rows: [], rowCount: 0 });
    }
    if (/SELECT id, name FROM employee WHERE/i.test(s)) {
      return Promise.resolve({ rows: [], rowCount: 0 }); // resolveTrainerEmployeeId：不命中
    }
    if (/SELECT id, dept_id FROM training_records WHERE id/i.test(s) || /SELECT \* FROM training_records WHERE id = \$1 AND is_deleted = false/i.test(s)) {
      return Promise.resolve({ rows: row ? [row] : [], rowCount: row ? 1 : 0 });
    }
    if (/^\s*(INSERT|UPDATE|DELETE)\b/i.test(s)) {
      capturedWrites.push({ sql: s, params });
      return Promise.resolve({ rows: row ? [row] : [{ id: 99 }], rowCount: 1 });
    }
    if (/COUNT\(\*\)/i.test(s)) {
      return Promise.resolve({ rows: [{ total }], rowCount: 1 });
    }
    return Promise.resolve({ rows: [], rowCount: 0 });
  });
}

function writesMatching(re) {
  return capturedWrites.filter((w) => re.test(w.sql));
}

beforeEach(() => {
  pool.query.mockReset();
  isConnected.mockReturnValue(true);
  schemaCapabilities.__resetForTest();
  capturedWrites = [];
});

describe('A. exportRecords 组织范围（导出必须与列表同口径）', () => {
  test('production：导出 SQL 必须带 dept_id 范围条件并传组织参数', async () => {
    primePool({ orgUnitIds: ORG_A });
    const r = await recordService.exportRecords({}, PRODUCTION_USER);
    expect(r.__t).toBe('csv');
    // 导出查询：FROM training_records（无别名）带 dept_id = ANY(...)
    const exportCalls = pool.query.mock.calls.filter(([sql]) => /FROM training_records/i.test(String(sql)) && /SELECT/i.test(String(sql)));
    expect(exportCalls.length).toBeGreaterThan(0);
    const [sql, params] = exportCalls[0];
    expect(String(sql)).toMatch(/dept_id = ANY\(\$\d+::bigint\[\]\)/);
    expect(params).toContainEqual(ORG_A);
  });

  test('production 未绑定员工：导出 403 fail-closed（不返回全量 CSV）', async () => {
    primePool({ bound: false });
    const r = await recordService.exportRecords({}, PRODUCTION_USER);
    expect(r.__t).toBe('csv');
    expect(r.error.code).toBe(403);
    expect(r.csv).toBeUndefined();
  });

  test('数据库降级 + 受限角色：403（不得导出内存演示数据）', async () => {
    isConnected.mockReturnValue(false);
    pool.query.mockRejectedValue(new Error('db down'));
    const r = await recordService.exportRecords({}, PRODUCTION_USER);
    expect(r.error.code).toBe(403);
    expect(r.csv).toBeUndefined();
  });

  test('admin：导出无范围条件（既有行为不变）', async () => {
    primePool();
    await recordService.exportRecords({}, ADMIN_USER);
    const exportCalls = pool.query.mock.calls.filter(([sql]) => /FROM training_records/i.test(String(sql)));
    expect(String(exportCalls[0][0])).not.toMatch(/dept_id = ANY/);
  });
});

describe('B. getRecord 归属校验（范围外按不存在处理，不泄露存在性）', () => {
  test('production 读范围外记录：-2（记录不存在）', async () => {
    primePool({ orgUnitIds: ORG_A, row: { id: 5, dept_id: 999, name: '其他单位记录' } });
    const r = await recordService.getRecord(5, PRODUCTION_USER);
    expect(r.__t).toBe('error');
    expect(r.code).toBe(-2);
    expect(r.message).toBe('记录不存在');
    expect(r.payload).toBeUndefined();
  });

  test('production 读归属为空的记录：-2（无归属 fail-closed）', async () => {
    primePool({ orgUnitIds: ORG_A, row: { id: 6, dept_id: null, name: '无归属记录' } });
    const r = await recordService.getRecord(6, PRODUCTION_USER);
    expect(r.code).toBe(-2);
  });

  test('production 读范围内记录：正常返回', async () => {
    primePool({ orgUnitIds: ORG_A, row: { id: 7, dept_id: 10, name: '本单位记录' } });
    const r = await recordService.getRecord(7, PRODUCTION_USER);
    expect(r.__t).toBe('json');
    expect(r.payload.id).toBe(7);
  });

  test('production 未绑定员工：403 描述符', async () => {
    primePool({ bound: false });
    const r = await recordService.getRecord(7, PRODUCTION_USER);
    expect(r.error.code).toBe(403);
  });

  test('admin：无范围条件（带 dept_id=999 的行也可见）', async () => {
    primePool({ row: { id: 5, dept_id: 999 } });
    const r = await recordService.getRecord(5, ADMIN_USER);
    expect(r.__t).toBe('json');
    expect(r.payload.id).toBe(5);
  });
});

describe('C. createRecord 服务端归属派生（不信任客户端 dept_id）', () => {
  test('production 为其他单位员工创建：403，且零写入', async () => {
    primePool({ orgUnitIds: ORG_A, empOrgMap: { 9001: [10], 5555: [999] } });
    const r = await recordService.createRecord(
      { name: '越权记录', employee_id: 5555, dept_id: 10, dept: '本单位文本' },
      PRODUCTION_USER,
    );
    expect(r.error.code).toBe(403);
    expect(writesMatching(/INSERT INTO training_records/i)).toHaveLength(0);
  });

  test('production 为本单位员工创建：INSERT 携带服务端派生 dept_id', async () => {
    primePool({ orgUnitIds: ORG_A, empOrgMap: { 9001: [10], 5556: [11] } });
    const r = await recordService.createRecord(
      { name: '本单位记录', employee_id: 5556 },
      PRODUCTION_USER,
    );
    expect(r.__t).toBe('json');
    const ins = writesMatching(/INSERT INTO training_records/i);
    expect(ins).toHaveLength(1);
    expect(String(ins[0].sql)).toMatch(/dept_id\)/);
    // dept_id 是 INSERT 参数最后一个（$22），由员工在职组织派生，而非客户端
    expect(ins[0].params[ins[0].params.length - 1]).toBe(11);
  });

  test('production 无员工绑定：归属落到创建人本级组织', async () => {
    primePool({ orgUnitIds: ORG_A, empOrgMap: { 9001: [10] } });
    await recordService.createRecord({ name: '自由文本记录' }, PRODUCTION_USER);
    const ins = writesMatching(/INSERT INTO training_records/i);
    expect(ins).toHaveLength(1);
    expect(ins[0].params[ins[0].params.length - 1]).toBe(10);
  });

  test('production 未绑定员工身份：创建 403（fail-closed）', async () => {
    primePool({ bound: false });
    const r = await recordService.createRecord({ name: 'x' }, PRODUCTION_USER);
    expect(r.error.code).toBe(403);
    expect(writesMatching(/INSERT INTO training_records/i)).toHaveLength(0);
  });

  test('admin 创建：INSERT 不含客户端伪造 dept_id 之外的新语义，行为保持（归属服务端派生）', async () => {
    primePool({ empOrgMap: { 5556: [11] } });
    await recordService.createRecord({ name: '管理员创建', employee_id: 5556, dept_id: 999 }, ADMIN_USER);
    const ins = writesMatching(/INSERT INTO training_records/i);
    expect(ins).toHaveLength(1);
    // 客户端传 dept_id=999 不被信任：dept_id 参数由员工组织派生为 11
    expect(ins[0].params[ins[0].params.length - 1]).toBe(11);
  });
});

describe('D. updateRecord 归属校验与改绑防护', () => {
  test('production 更新范围外记录：-2 且零写入', async () => {
    primePool({ orgUnitIds: ORG_A, row: { id: 6, dept_id: 999 } });
    const r = await recordService.updateRecord(6, { score: 100 }, PRODUCTION_USER);
    expect(r.code).toBe(-2);
    expect(writesMatching(/UPDATE training_records/i)).toHaveLength(0);
  });

  test('production 改绑其他单位员工：403 且零写入（禁止跨组织转移）', async () => {
    primePool({ orgUnitIds: ORG_A, row: { id: 7, dept_id: 10 }, empOrgMap: { 9001: [10], 5555: [999] } });
    const r = await recordService.updateRecord(7, { employee_id: 5555 }, PRODUCTION_USER);
    expect(r.error.code).toBe(403);
    expect(writesMatching(/UPDATE training_records/i)).toHaveLength(0);
  });

  test('production 改绑本单位员工：允许，dept_id 由服务端刷新', async () => {
    primePool({ orgUnitIds: ORG_A, row: { id: 7, dept_id: 10 }, empOrgMap: { 9001: [10], 5556: [11] } });
    const r = await recordService.updateRecord(7, { employee_id: 5556 }, PRODUCTION_USER);
    expect(r.__t).toBe('json');
    const upd = writesMatching(/UPDATE training_records/i);
    expect(upd).toHaveLength(1);
    expect(String(upd[0].sql)).toMatch(/dept_id = COALESCE\(\$22, dept_id\)/);
    expect(upd[0].params[21]).toBe(11);
  });

  test('production 未绑定身份：更新 403', async () => {
    primePool({ bound: false });
    const r = await recordService.updateRecord(7, { score: 1 }, PRODUCTION_USER);
    expect(r.error.code).toBe(403);
    expect(writesMatching(/UPDATE training_records/i)).toHaveLength(0);
  });

  test('admin 更新：行为保持（无范围条件拦截）', async () => {
    primePool({ row: { id: 7, dept_id: 999 } });
    const r = await recordService.updateRecord(7, { score: 88 }, ADMIN_USER);
    expect(r.__t).toBe('json');
    expect(writesMatching(/UPDATE training_records/i)).toHaveLength(1);
  });
});

describe('E. deleteRecord 归属校验', () => {
  test('production 删除范围外记录：-2 且零写入', async () => {
    primePool({ orgUnitIds: ORG_A, row: { id: 8, dept_id: 999 } });
    const r = await recordService.deleteRecord(8, PRODUCTION_USER);
    expect(r.code).toBe(-2);
    expect(writesMatching(/UPDATE training_records/i)).toHaveLength(0);
  });

  test('production 删除范围内记录：软删执行', async () => {
    primePool({ orgUnitIds: ORG_A, row: { id: 8, dept_id: 10 } });
    const r = await recordService.deleteRecord(8, PRODUCTION_USER);
    expect(r.__t).toBe('json');
    expect(writesMatching(/UPDATE training_records SET is_deleted = true/i)).toHaveLength(1);
  });

  test('production 未绑定身份：403', async () => {
    primePool({ bound: false });
    const r = await recordService.deleteRecord(8, PRODUCTION_USER);
    expect(r.error.code).toBe(403);
  });

  test('admin 删除：行为保持', async () => {
    primePool({ row: { id: 8, dept_id: 999 } });
    const r = await recordService.deleteRecord(8, ADMIN_USER);
    expect(r.__t).toBe('json');
    expect(writesMatching(/UPDATE training_records SET is_deleted = true/i)).toHaveLength(1);
  });
});

describe('F. 附件/版本入口（凭 record_id 的跨组织读写防护）', () => {
  test('production 读其他单位记录的附件：not-found（不泄露）', async () => {
    primePool({ orgUnitIds: ORG_A, row: { id: 9, dept_id: 999 } });
    const r = await attachmentService.listAttachments(9, null, PRODUCTION_USER);
    expect(r.__t).toBe('not-found');
    expect(r.payload).toBeUndefined();
  });

  test('production 读范围内记录附件：正常', async () => {
    primePool({ orgUnitIds: ORG_A, row: { id: 9, dept_id: 10 } });
    const r = await attachmentService.listAttachments(9, null, PRODUCTION_USER);
    expect(r.__t).toBe('json');
    expect(Array.isArray(r.payload)).toBe(true);
  });

  test('production 向其他单位记录上传附件：not-found 且零写入', async () => {
    primePool({ orgUnitIds: ORG_A, row: { id: 9, dept_id: 999 } });
    const r = await attachmentService.uploadAttachment(9, { filename: 'a.pdf', originalName: 'a.pdf', size: 1, fileUrl: '/x' }, {}, PRODUCTION_USER);
    expect(r.__t).toBe('not-found');
    expect(writesMatching(/INSERT INTO training_attachments/i)).toHaveLength(0);
  });

  test('production 删除其他单位记录附件：not-found', async () => {
    primePool({ orgUnitIds: ORG_A, row: { id: 9, dept_id: 999 } });
    const r = await attachmentService.deleteAttachment(9, 1, PRODUCTION_USER);
    expect(r.__t).toBe('not-found');
  });

  test('production 读其他单位记录版本履历：not-found', async () => {
    primePool({ orgUnitIds: ORG_A, row: { id: 9, dept_id: 999 } });
    const r = await attachmentService.listVersions(9, PRODUCTION_USER);
    expect(r.__t).toBe('not-found');
  });

  test('admin 附件入口：行为保持', async () => {
    primePool({ row: { id: 9, dept_id: 999 } });
    const r = await attachmentService.listVersions(9, ADMIN_USER);
    expect(r.__t).toBe('json');
  });
});

describe('G. 身份链助手（resolveEmployeeOrgUnitIds 复用唯一口径）', () => {
  test('员工有在职归属 → 返回组织 id 列表', async () => {
    primePool({ empOrgMap: { 5556: [11, 13] } });
    const r = await scopeModule.resolveEmployeeOrgUnitIds(5556);
    expect(r.ok).toBe(true);
    expect(r.orgUnitIds).toEqual([11, 13]);
  });

  test('员工无在职归属 → ok=false（EMPLOYEE_NO_ACTIVE_ASSIGNMENT）', async () => {
    primePool({ bound: false, empOrgMap: {} });
    const r = await scopeModule.resolveEmployeeOrgUnitIds(7777);
    expect(r.ok).toBe(false);
    expect(r.reason).toBe('EMPLOYEE_NO_ACTIVE_ASSIGNMENT');
  });

  test('参数无效 → ok=false', async () => {
    const r = await scopeModule.resolveEmployeeOrgUnitIds(null);
    expect(r.ok).toBe(false);
    expect(r.reason).toBe('EMPLOYEE_ID_INVALID');
  });

  test('查询异常 → ok=false（RESOLVE_FAILED）', async () => {
    pool.query.mockRejectedValue(new Error('db down'));
    const r = await scopeModule.resolveEmployeeOrgUnitIds(1);
    expect(r.ok).toBe(false);
    expect(r.reason).toBe('RESOLVE_FAILED');
  });
});
