/**
 * HSE-CORE-FIVE-ACCEPTANCE-GAPS-CLOSURE-01 / A 线 · 组织数据隔离收口
 *
 * 证据类型：真实 Express 路由链 + supertest + mock pool（不连数据库、不执行任何 DDL/DML）。
 * 覆盖：
 *   - /api/personnel 列表 / 详情 / 统计 / 写操作
 *   - /api/hse/employee/employees 列表 / 详情 / 统计 / 批量
 *   - /api/hse/warning-center/warnings 列表 / 统计 / 详情
 *   - /api/emergency 受限角色 fail-closed（结构未就绪，EXTERNAL_APPROVAL_REQUIRED）
 *   - /api/hse/documents 所有权规则 & 移除 metadata.ownerUsername 授权旁路
 *
 * 身份夹具（唯一可信链：users.id → employee_id → employee_assignment.org_unit_id）：
 *   UA(id=501) → 员工 6601 → 组织 4（A 单位）
 *   UB(id=502) → 员工 6602 → 组织 7（B 单位，含下属 8）
 *   NO_ORG(503) → 员工 6603 → 无在职组织归属（fail-closed）
 *   NO_EMP(504) → users.employee_id = NULL（fail-closed）
 *   ADMIN(1) → 公司级角色，保持既有全量行为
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

const ORG_A = 4;
const ORG_B = 7;

const UA = { id: 501, username: 'a_ua', role: 'production' };
const UB = { id: 502, username: 'a_ub', role: 'production' };
const NO_ORG = { id: 503, username: 'a_no_org', role: 'production' };
const NO_EMP = { id: 504, username: 'a_no_emp', role: 'production' };
const ADMIN = { id: 1, username: 'admin', role: 'admin' };

const USER_EMP = { 501: 6601, 502: 6602, 503: 6603, 504: null };
const EMP_ORG = { 6601: [ORG_A], 6602: [ORG_B], 6603: [] };

const PERSONNEL = [
  { id: 1, name: 'A-人员', dept: 'A单位', dept_id: ORG_A, status: '在职', is_deleted: false },
  { id: 2, name: 'B-人员', dept: 'B单位', dept_id: ORG_B, status: '在职', is_deleted: false },
];

const WARNINGS = [
  { id: 11, warning_code: 'W-A', org_id: ORG_A, status: 'pending', warning_level: 'minor', is_deleted: false },
  { id: 12, warning_code: 'W-B', org_id: ORG_B, status: 'pending', warning_level: 'minor', is_deleted: false },
];

const DOCUMENTS = [
  { id: 1, original_name: 'a.docx', uploaded_by: 'a_ua', source_type: 'upload', source_id: null, metadata: {}, file_type: 'word', is_deleted: false, file_path: 'uploads/documents/a.docx' },
  { id: 2, original_name: 'b.docx', uploaded_by: 'a_ub', source_type: 'upload', source_id: null, metadata: {}, file_type: 'word', is_deleted: false, file_path: 'uploads/documents/b.docx' },
  { id: 3, original_name: 'spoof.docx', uploaded_by: 'a_ub', source_type: 'upload', source_id: null, metadata: { ownerUsername: 'a_ua' }, file_type: 'word', is_deleted: false, file_path: 'uploads/documents/spoof.docx' },
];

let currentUser = UA;
let allSql = [];
let app;

function childrenOf(base) {
  const out = [];
  for (const b of base || []) {
    const n = Number(b);
    if (n === ORG_A) out.push(ORG_A);
    if (n === ORG_B) out.push(ORG_B, 8);
  }
  return [...new Set(out)];
}

function orgArray(params) {
  const arr = (params || []).find((p) => Array.isArray(p) && p.length && p.every((x) => [ORG_A, ORG_B, 8].includes(Number(x))));
  return arr ? arr.map(Number) : null;
}

function dispatch(sql, params) {
  const s = String(sql);

  // 身份链
  if (/FROM public\.users WHERE id/i.test(s)) {
    const uid = Number(params[0]);
    return { rows: [{ employee_id: USER_EMP[uid] ?? null, is_active: true }], rowCount: 1 };
  }
  if (/WITH RECURSIVE sub/i.test(s)) {
    const ids = childrenOf(params[0]);
    return { rows: ids.map((id) => ({ id })), rowCount: ids.length };
  }
  if (/FROM employee_assignment\s+WHERE employee_id = \$1/i.test(s)) {
    const emp = Number(params[0]);
    const orgs = EMP_ORG[emp] || [];
    const allowed = orgArray(params);
    const hit = orgs.filter((o) => (allowed ? allowed.includes(o) : true));
    return { rows: hit.map((o) => ({ org_unit_id: o })), rowCount: hit.length };
  }
  if (/SELECT DISTINCT employee_id\s+FROM employee_assignment/i.test(s)) {
    const allowed = orgArray(params);
    const ids = (params[1] || []).map(Number);
    const rows = ids.filter((id) => (EMP_ORG[id] || []).some((o) => allowed.includes(o))).map((id) => ({ employee_id: id }));
    return { rows, rowCount: rows.length };
  }

  // personnel
  if (/SELECT (?:\*|id, dept_id) FROM personnel WHERE id/i.test(s)) {
    const row = PERSONNEL.find((p) => p.id === Number(params[0]));
    return { rows: row ? [row] : [], rowCount: row ? 1 : 0 };
  }
  if (/FROM personnel WHERE/i.test(s)) {
    let rows = PERSONNEL.slice();
    const allowed = orgArray(params);
    // scope 条件入 SQL 时才过滤；基线无 scope 会返回全量
    if (/dept_id = ANY\(/i.test(s)) rows = rows.filter((p) => p.dept_id != null && allowed.includes(p.dept_id));
    if (/\b1 = 0\b/i.test(s)) return { rows: /COUNT/i.test(s) ? [{ total: 0, count: 0, dept: null, status: null }] : [], rowCount: 0 };
    if (/COUNT\(\*\)::int AS total/i.test(s)) return { rows: [{ total: rows.length }], rowCount: 1 };
    if (/GROUP BY dept/i.test(s)) return { rows: rows.map((p) => ({ dept: p.dept, count: 1 })), rowCount: rows.length };
    if (/GROUP BY status/i.test(s)) return { rows: rows.map((p) => ({ status: p.status, count: 1 })), rowCount: rows.length };
    return { rows, rowCount: rows.length };
  }

  // hse-employee
  if (/FROM v_employee_current ev/i.test(s)) {
    const allowed = orgArray(params);
    let rows = [
      { id: 6601, name: 'A-员工', org_unit_id: ORG_A, employee_code: 'A01' },
      { id: 6602, name: 'B-员工', org_unit_id: ORG_B, employee_code: 'B01' },
    ];
    if (/ea\.org_unit_id = ANY\(/i.test(s)) rows = rows.filter((r) => allowed && allowed.includes(r.org_unit_id));
    if (/COUNT\(\*\)::int AS total/i.test(s)) return { rows: [{ total: rows.length }], rowCount: 1 };
    return { rows, rowCount: rows.length };
  }
  if (/FROM employee e\s+WHERE e\.id = \$1/i.test(s)) {
    const id = Number(params[0]);
    const row = id === 6601 || id === 6602
      ? { id, name: id === 6601 ? 'A-员工' : 'B-员工', employee_code: id === 6601 ? 'A01' : 'B01' }
      : null;
    return { rows: row ? [row] : [], rowCount: row ? 1 : 0 };
  }
  if (/FROM employee_assignment ea/i.test(s) && /COUNT\(\*\)::int AS count/i.test(s)) {
    const allowed = orgArray(params);
    let rows = [{ status: '在职', count: 2 }];
    if (/ea\.org_unit_id = ANY\(/i.test(s)) rows = [{ status: '在职', count: allowed ? allowed.length : 0 }];
    return { rows, rowCount: 1 };
  }
  if (/FROM employee e/i.test(s) && /COUNT\(\*\)::int AS/i.test(s)) {
    const allowed = orgArray(params);
    let n = 2;
    if (/ea\.org_unit_id = ANY\(/i.test(s)) n = allowed ? allowed.length : 0;
    if (/\b1 = 0\b/i.test(s)) n = 0;
    return { rows: [{ total: n, n }], rowCount: 1 };
  }
  if (/GROUP BY e\.person_type/i.test(s)) {
    const allowed = orgArray(params);
    return { rows: [{ person_type: '正式', count: allowed ? allowed.length : 2 }], rowCount: 1 };
  }
  if (/GROUP BY e\.person_category/i.test(s)) {
    const allowed = orgArray(params);
    return { rows: [{ person_category: '员工', count: allowed ? allowed.length : 2 }], rowCount: 1 };
  }

  // warning center
  if (/FROM hse_warning_record wr[\s\S]*WHERE wr\.id = \$1/i.test(s)) {
    const row = WARNINGS.find((w) => w.id === Number(params[0]));
    return { rows: row ? [{ ...row, task_code: null, task_status: null }] : [], rowCount: row ? 1 : 0 };
  }
  if (/SELECT COUNT\(\*\) as total FROM hse_warning_record wr WHERE/i.test(s)) {
    const allowed = orgArray(params);
    let rows = WARNINGS.slice();
    if (/wr\.org_id = ANY\(/i.test(s)) rows = rows.filter((w) => allowed && allowed.includes(w.org_id));
    return { rows: [{ total: rows.length }], rowCount: 1 };
  }
  if (/FROM hse_warning_record wr[\s\S]*LEFT JOIN hse_warning_task wt/i.test(s)) {
    const allowed = orgArray(params);
    let rows = WARNINGS.slice();
    if (/wr\.org_id = ANY\(/i.test(s)) rows = rows.filter((w) => allowed && allowed.includes(w.org_id));
    return { rows, rowCount: rows.length };
  }
  if (/FROM hse_warning_record WHERE is_deleted = false/i.test(s)) {
    const allowed = orgArray(params);
    let rows = WARNINGS.slice();
    if (/org_id = ANY\(/i.test(s)) rows = rows.filter((w) => allowed && allowed.includes(w.org_id));
    if (/GROUP BY source_type/i.test(s)) return { rows: [{ source_type: 'employee_risk', total: rows.length, active_count: rows.length, closed_count: 0 }], rowCount: 1 };
    return {
      rows: [{
        total: rows.length, pending_count: rows.length, processing_count: 0, resolved_count: 0,
        closed_count: 0, ignored_count: 0, critical_count: 0, major_count: 0, minor_count: rows.length,
        info_count: 0, escalated_count: 0,
      }],
      rowCount: 1,
    };
  }

  // emergency（仅 admin 路径会走到）
  if (/FROM emergency_plans/i.test(s)) {
    if (/COUNT\(\*\)/i.test(s)) return { rows: [{ total: 1 }], rowCount: 1 };
    return { rows: [{ id: 1, name: 'A-预案', status: 'active', is_deleted: false }], rowCount: 1 };
  }

  // documents
  if (/SELECT \* FROM document_files WHERE id = \$1/i.test(s)) {
    const row = DOCUMENTS.find((d) => d.id === Number(params[0]));
    return { rows: row ? [row] : [], rowCount: row ? 1 : 0 };
  }
  if (/SELECT df\.\*, dc\.name AS category_name/i.test(s) && /WHERE df\.id = \$1/i.test(s)) {
    const row = DOCUMENTS.find((d) => d.id === Number(params[0]));
    return { rows: row ? [{ ...row, category_name: null }] : [], rowCount: row ? 1 : 0 };
  }
  if (/FROM document_files df/i.test(s)) {
    let rows = DOCUMENTS.slice();
    const uploader = (params || []).find((p) => typeof p === 'string' && p.startsWith('a_'));
    if (/df\.uploaded_by = \$1/i.test(s) && uploader) rows = rows.filter((d) => d.uploaded_by === uploader);
    if (/COUNT\(\*\) AS total/i.test(s)) return { rows: [{ total: rows.length }], rowCount: 1 };
    return { rows: rows.map((d) => ({ ...d, category_name: null })), rowCount: rows.length };
  }
  if (/SELECT COUNT\(\*\) AS cnt FROM document_files/i.test(s)) {
    let rows = DOCUMENTS.slice();
    const uploader = (params || []).find((p) => typeof p === 'string' && p.startsWith('a_'));
    if (/uploaded_by = \$1/i.test(s) && uploader) rows = rows.filter((d) => d.uploaded_by === uploader);
    return { rows: [{ cnt: rows.length }], rowCount: 1 };
  }
  if (/GROUP BY review_status/i.test(s)) return { rows: [{ review_status: 'pending', cnt: 2 }], rowCount: 1 };
  if (/GROUP BY file_type/i.test(s)) return { rows: [{ file_type: 'word', cnt: 2 }], rowCount: 1 };
  if (/COUNT\(\*\) FILTER \(WHERE valid_end_date IS NULL\)/i.test(s)) {
    return { rows: [{ no_valid: 2, expired: 0, expiring: 0, valid: 0 }], rowCount: 1 };
  }
  if (/FROM document_versions/i.test(s)) {
    return { rows: [{ id: 1, file_id: 1, version_number: 'v1', is_latest: true, status: 'active', is_deleted: false }], rowCount: 1 };
  }
  if (/FROM document_tag_relation/i.test(s)) return { rows: [], rowCount: 0 };

  return { rows: [], rowCount: 0 };
}

function buildApp(mountPath, router) {
  const a = express();
  a.use(express.json());
  a.use((req, _res, next) => { req.user = currentUser; next(); });
  a.use(mountPath, router);
  return a;
}

const apps = {};

beforeAll(() => {
  apps.personnel = buildApp('/api/personnel', require('../routes/personnel'));
  apps.employee = buildApp('/api/hse/employee', require('../routes/hse-employee/employee'));
  apps.warning = buildApp('/api/hse/warning-center', require('../routes/hse-warning-center'));
  apps.emergency = buildApp('/api/emergency', require('../routes/emergency'));
  apps.documents = buildApp('/api/hse/documents', require('../routes/hse-documents'));
});

beforeEach(() => {
  currentUser = UA;
  allSql = [];
  pool.query.mockReset();
  isConnected.mockReturnValue(true);
  pool.query.mockImplementation((sql, params) => {
    allSql.push({ sql: String(sql), params });
    return Promise.resolve(dispatch(sql, params));
  });
});

const dmlCount = () => allSql.filter((x) => /^\s*(INSERT|UPDATE|DELETE)\b/i.test(x.sql)).length;
const ddlCount = () => allSql.filter((x) => /^\s*(CREATE|ALTER|DROP|TRUNCATE)\b/i.test(x.sql)).length;

describe('A1 人员 /api/personnel', () => {
  test('A 单位用户列表仅返回 A 单位人员，且 SQL 带 dept_id 范围谓词', async () => {
    const r = await request(apps.personnel).get('/api/personnel');
    expect(r.status).toBe(200);
    expect(r.body.data.list.map((x) => x.id)).toEqual([1]);
    const listSql = allSql.find((x) => /FROM personnel WHERE/.test(x.sql) && !/COUNT/.test(x.sql));
    expect(listSql.sql).toMatch(/dept_id = ANY\(\$\d+::bigint\[\]\)/);
  });

  test('A 单位用户读取 B 单位人员详情 → 403', async () => {
    const r = await request(apps.personnel).get('/api/personnel/2');
    expect(r.status).toBe(403);
    expect(r.body.success).toBe(false);
  });

  test('统计与列表同源：A 单位只统计 dept_id 在范围内的人员', async () => {
    const r = await request(apps.personnel).get('/api/personnel/stats/summary');
    expect(r.status).toBe(200);
    expect(r.body.data.total).toBe(1);
    expect(allSql.filter((x) => /FROM personnel WHERE/.test(x.sql) && /dept_id = ANY/.test(x.sql)).length).toBeGreaterThanOrEqual(3);
  });

  test('无组织绑定用户 fail-closed 403，且零 DML/DDL', async () => {
    currentUser = NO_ORG;
    const r = await request(apps.personnel).get('/api/personnel');
    expect(r.status).toBe(403);
    expect(dmlCount()).toBe(0);
    expect(ddlCount()).toBe(0);
  });

  test('公司级角色保持既有全量授权', async () => {
    currentUser = ADMIN;
    const r = await request(apps.personnel).get('/api/personnel');
    expect(r.status).toBe(200);
    expect(r.body.data.list.map((x) => x.id)).toEqual([1, 2]);
    const listSql = allSql.find((x) => /FROM personnel WHERE/.test(x.sql) && !/COUNT/.test(x.sql));
    expect(listSql.sql).not.toMatch(/dept_id = ANY/);
  });

  test('受限角色修改 B 单位人员 → 403', async () => {
    const r = await request(apps.personnel).put('/api/personnel/2').send({ name: 'x' });
    expect(r.status).toBe(403);
    expect(dmlCount()).toBe(0);
  });
});

describe('A2 员工 /api/hse/employee', () => {
  test('列表 SQL 注入 ea.org_unit_id 组织子树条件', async () => {
    const r = await request(apps.employee).get('/api/hse/employee/employees');
    expect(r.status).toBe(200);
    expect(r.body.data.list.map((x) => x.id)).toEqual([6601]);
    const countSql = allSql.find((x) => /FROM v_employee_current ev/.test(x.sql) && /COUNT/.test(x.sql));
    expect(countSql.sql).toMatch(/ea\.org_unit_id = ANY\(\$\d+::bigint\[\]\)/);
  });

  test('A 单位用户读取 B 单位员工详情 → 403', async () => {
    const r = await request(apps.employee).get('/api/hse/employee/employees/6602');
    expect(r.status).toBe(403);
  });

  test('统计使用同一组织范围', async () => {
    const r = await request(apps.employee).get('/api/hse/employee/employees/stats');
    expect(r.status).toBe(200);
    expect(r.body.data.total).toBe(1);
    expect(allSql.some((x) => /FROM employee e[\s\S]*ea\.org_unit_id = ANY/.test(x.sql))).toBe(true);
  });

  test('批量查询按范围过滤，不能枚举 B 单位员工', async () => {
    const r = await request(apps.employee).get('/api/hse/employee/employees/batch?ids=6601,6602');
    expect(r.status).toBe(200);
    const rows = r.body.data || [];
    expect(rows.every((x) => Number(x.id) !== 6602)).toBe(true);
  });

  test('users.employee_id 为空 → 403 fail-closed', async () => {
    currentUser = NO_EMP;
    const r = await request(apps.employee).get('/api/hse/employee/employees');
    expect(r.status).toBe(403);
  });
});

describe('A3 预警中心 /api/hse/warning-center', () => {
  test('列表按 wr.org_id 过滤，A 单位只见 A 预警', async () => {
    const r = await request(apps.warning).get('/api/hse/warning-center/warnings');
    expect(r.status).toBe(200);
    expect(r.body.data.list.map((x) => x.id)).toEqual([11]);
    const listSql = allSql.find((x) => /FROM hse_warning_record wr/.test(x.sql) && /LIMIT/.test(x.sql));
    expect(listSql.sql).toMatch(/wr\.org_id = ANY\(\$\d+::bigint\[\]\)/);
  });

  test('统计按 wr.org_id 过滤', async () => {
    const r = await request(apps.warning).get('/api/hse/warning-center/warnings/stats');
    expect(r.status).toBe(200);
    expect(r.body.data.overall.total).toBe(1);
  });

  test('A 单位读取 B 单位预警详情 → 403', async () => {
    const r = await request(apps.warning).get('/api/hse/warning-center/warnings/12');
    expect(r.status).toBe(403);
    expect(r.body.success).toBe(false);
  });

  test('公司级角色不受影响', async () => {
    currentUser = ADMIN;
    const r = await request(apps.warning).get('/api/hse/warning-center/warnings');
    expect(r.status).toBe(200);
    expect(r.body.data.list.map((x) => x.id)).toEqual([11, 12]);
  });
});

describe('A4 应急模块（结构未就绪 fail-closed）', () => {
  test('受限角色访问预案列表 → 403，且不触发任何业务查询/DML', async () => {
    const r = await request(apps.emergency).get('/api/emergency/plans');
    expect(r.status).toBe(403);
    expect(r.body.success).toBe(false);
    expect(allSql.filter((x) => /FROM emergency_plans/.test(x.sql)).length).toBe(0);
    expect(dmlCount()).toBe(0);
  });

  test('公司级角色保持原有可读行为', async () => {
    currentUser = ADMIN;
    const r = await request(apps.emergency).get('/api/emergency/plans');
    expect(r.status).toBe(200);
  });
});

describe('A5 安全档案 /api/hse/documents', () => {
  test('本人上传文件可访问', async () => {
    const r = await request(apps.documents).get('/api/hse/documents/1');
    expect(r.status).toBe(200);
    expect(r.body.data.id).toBe(1);
  });

  test('他人上传文件详情 → 不返回数据（无权限）', async () => {
    const r = await request(apps.documents).get('/api/hse/documents/2');
    expect(r.body.success).toBe(false);
  });

  test('metadata.ownerUsername 不再作为授权依据（伪造所有权旁路已关闭）', async () => {
    const r = await request(apps.documents).get('/api/hse/documents/3');
    expect(r.body.success).toBe(false);
    const listSql = allSql.find((x) => /FROM document_files df/.test(x.sql));
    expect(listSql.sql).not.toMatch(/ownerUsername/);
  });

  test('列表只返回本人上传文件', async () => {
    const r = await request(apps.documents).get('/api/hse/documents');
    expect(r.status).toBe(200);
    expect(r.body.data.list.map((x) => x.id)).toEqual([1]);
  });

  test('统计与列表同源（本人上传）', async () => {
    const r = await request(apps.documents).get('/api/hse/documents/stats');
    expect(r.status).toBe(200);
    expect(r.body.data.total).toBe(1);
  });

  test('无组织绑定用户 fail-closed 403', async () => {
    currentUser = NO_ORG;
    const r = await request(apps.documents).get('/api/hse/documents');
    expect(r.status).toBe(403);
  });
});
