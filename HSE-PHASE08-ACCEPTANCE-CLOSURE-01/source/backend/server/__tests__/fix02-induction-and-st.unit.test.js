/**
 * HSE-R03-CLOSURE-FIX02 单元测试
 * WP-A：employee_induction 附件授权缺口修复（真实调用 canViewBoundBusiness / getAttachmentDownloadUrl，
 *        fake DB 按 SQL 对表数据做真实 WHERE 过滤，不预设 allow 布尔值）
 * WP-B：st 静态签名令牌链路（路径绑定/跨业务替换/签名与过期 fail-closed/TTL 上限）与 requestLogger 查询参数脱敏
 */
'use strict';

process.env.JWT_SECRET = 'fix02-unit-jwt-secret-key-0123456789abcdef0123456789';
process.env.JWT_REFRESH_SECRET = 'fix02-unit-refresh-secret-0123456789abcdef01234567';
process.env.NODE_ENV = 'test';

jest.mock('../config/db', () => ({
  pool: { query: jest.fn(), connect: jest.fn(), on: jest.fn(), end: jest.fn(async () => {}) },
  isConnected: jest.fn(() => false),
  testConnection: jest.fn(async () => false),
}));

const os = require('os');
const fs = require('fs');
const path = require('path');
const express = require('express');
const request = require('supertest');
const jwt = require('jsonwebtoken');

const {
  canViewBoundBusiness,
  getAttachmentDownloadUrl,
  townOfDept,
  normalizeValidTown,
} = require('../services/attachmentService');
const { MockAttachmentStorage } = require('../services/attachmentStorage');
const { createProtectedUploadsStatic, signUploadPathToken } = require('../middleware/uploadStaticAuth');
const { createRequestLogger, sanitizeUrlForLog } = require('../middleware/requestLogger');
const logger = require('../utils/logger');

const EMP_SQL = 'SELECT id, department, is_deleted FROM public.employee WHERE id = $1';
const USER_DEPT_SQL = 'SELECT department FROM public.users WHERE id = $1';

// 最小关系型 fake DB：对真实 SQL 字符串做表行过滤，绝不预设允许/拒绝布尔值
function createRelationalFakeDb(initial = {}) {
  const tables = {
    employee: (initial.employees || []).map((r) => ({ ...r })),
    users: (initial.users || []).map((r) => ({ ...r })),
    biz_attachments: (initial.attachments || []).map((r) => ({ ...r })),
  };
  const state = { failTables: {}, queries: [] };
  const query = async (sql, params = []) => {
    const s = String(sql).replace(/\s+/g, ' ').trim();
    state.queries.push({ sql: s, params });
    for (const [t, mode] of Object.entries(state.failTables)) {
      if (mode && s.includes(t)) {
        if (mode === 'plain') throw new Error('Connection terminated unexpectedly');
        throw Object.assign(new Error('relation does not exist'), { code: '42P01' });
      }
    }
    if (s === EMP_SQL) {
      const row = tables.employee.find((e) => Number(e.id) === Number(params[0]));
      return { rows: row ? [{ id: row.id, department: row.department, is_deleted: row.is_deleted }] : [], rowCount: row ? 1 : 0 };
    }
    if (s === USER_DEPT_SQL) {
      const u = tables.users.find((x) => Number(x.id) === Number(params[0]));
      return { rows: u ? [{ department: u.department }] : [], rowCount: u ? 1 : 0 };
    }
    if (/^SELECT \* FROM public\.biz_attachments WHERE id = \$1$/i.test(s)) {
      const a = tables.biz_attachments.find((x) => String(x.id) === String(params[0]));
      return { rows: a ? [{ ...a }] : [], rowCount: a ? 1 : 0 };
    }
    throw new Error('未预期的 SQL（防止测试静默 mock 放行）: ' + s);
  };
  return { tables, state, query };
}

function boundInductionRow(bizId, uploaderUserId = 900) {
  return { id: '7001', biz_type: 'employee_induction', biz_id: bizId, status: 'bound', uploader_user_id: uploaderUserId, bucket: 'b', object_key: 'k.jpg' };
}

describe('WP-A employee_induction 附件授权闭环（9 类要求场景 + 补充安全边界）', () => {
  const reviewPerms = ['hse:mobile:activity:review'];
  let baseDb;

  beforeEach(() => {
    baseDb = createRelationalFakeDb({
      employees: [
        { id: 501, department: '青山镇片区', is_deleted: false },   // 目标员工本人
        { id: 502, department: '青山镇二班', is_deleted: false },   // 同乡镇其他员工（镇后缀不同）
        { id: 503, department: '保店镇片区', is_deleted: false },   // 其他乡镇员工
      ],
      users: [
        { id: 1001, department: '青山镇片区' }, // 青山审核员 user id
        { id: 1002, department: '保店镇片区' }, // 保店审核员 user id
      ],
      attachments: [],
    });
  });

  test('WP-A-1 本人访问有效员工记录：允许（canViewBoundBusiness=true 且 getAttachmentDownloadUrl 签发 URL）', async () => {
    const db = { query: baseDb.query };
    const row = boundInductionRow(501);
    const user = { id: 11, role: 'production', employeeId: 501 }; // 无审核权限的生产员工本人
    expect(await canViewBoundBusiness({ db, user, employeeId: 501, row })).toBe(true);
    baseDb.tables.biz_attachments.push({ ...row, id: 7001 });
    const out = await getAttachmentDownloadUrl({ db, storage: new MockAttachmentStorage(), user, employeeId: 501, attachmentId: 7001 });
    expect(out.url).toBeTruthy();
  });

  test('WP-A-2 本人对应员工已软删除：拒绝（is_deleted=true 与字符串 t 均拒绝，HTTP 403 契约）', async () => {
    const db = { query: baseDb.query };
    for (const flag of [true, 't']) {
      baseDb.tables.employee.find((e) => e.id === 501).is_deleted = flag;
      const row = boundInductionRow(501);
      expect(await canViewBoundBusiness({ db, user: { id: 11, role: 'production', employeeId: 501 }, employeeId: 501, row })).toBe(false);
      baseDb.tables.biz_attachments.push({ ...row, id: 7100 + (flag === true ? 1 : 2) });
      const uploaderSelf = { id: 11, role: 'production', employeeId: 501 };
      await expect(getAttachmentDownloadUrl({ db, storage: new MockAttachmentStorage(), user: uploaderSelf, employeeId: 501, attachmentId: 7100 + (flag === true ? 1 : 2) }))
        .rejects.toMatchObject({ httpStatus: 403 });
    }
  });

  test('WP-A-3 员工记录不存在：拒绝（含本人参数伪造 biz_id 不存在）', async () => {
    const db = { query: baseDb.query };
    const row = boundInductionRow(999999);
    expect(await canViewBoundBusiness({ db, user: { id: 11, role: 'production', employeeId: 999999 }, employeeId: 999999, row })).toBe(false);
    expect(await canViewBoundBusiness({ db, user: { id: 1, role: 'admin', permissions: reviewPerms }, row })).toBe(false);
  });

  test('WP-A-4 全局审核人员访问有效员工记录：按真实全局审核权限允许（受限 permissions 不含审核码则拒绝）', async () => {
    const db = { query: baseDb.query };
    const row = boundInductionRow(503); // 保店镇员工，全局角色跨镇审核
    expect(await canViewBoundBusiness({ db, user: { id: 1, role: 'admin', permissions: reviewPerms }, row })).toBe(true);
    expect(await canViewBoundBusiness({ db, user: { id: 3, role: 'hse_manager' }, row })).toBe(true); // 角色映射含 activity:review
    // 全局角色但被限定为纯巡查权限：不得放行入职附件
    expect(await canViewBoundBusiness({ db, user: { id: 1, role: 'admin', permissions: ['hse:mobile:patrol:review'] }, row })).toBe(false);
    // 非全局角色即便伪造 name 或宽泛字符串也不能走全局分支（须落入非全局乡镇规则）
    expect(await canViewBoundBusiness({ db, user: { id: 1, role: 'group_admin', permissions: reviewPerms }, row })).toBe(false); // group_admin 非 GLOBAL_BUSINESS_ROLES 且 user 表无其部门
  });

  test('WP-A-5 非全局审核人员访问同乡镇员工：按授权允许（部门后缀「片区」「二班」规范化一致，且查库内 users.department 为准）', async () => {
    const db = { query: baseDb.query };
    const row = boundInductionRow(502); // employee 502 department=青山镇二班 -> 青山镇
    const reviewer = { id: 1001, role: 'township_manager', permissions: reviewPerms, department: '伪造的保店镇' };
    // user 表 department=青山镇片区（数据库真值优先，忽略对象参数伪造的 department）→ 允许
    expect(await canViewBoundBusiness({ db, user: reviewer, employeeId: 9001, row })).toBe(true);
    // user 1002 库内为保店镇片区，改传参数 department=青山镇 仍拒绝（跨乡镇）
    expect(await canViewBoundBusiness({ db, user: { id: 1002, role: 'township_manager', permissions: reviewPerms, department: '青山镇' }, row })).toBe(false);
  });

  test('WP-A-6 非全局审核人员访问其他乡镇员工：拒绝', async () => {
    const db = { query: baseDb.query };
    const row = boundInductionRow(503); // 保店镇员工
    expect(await canViewBoundBusiness({ db, user: { id: 1001, role: 'township_manager', permissions: reviewPerms }, row })).toBe(false);
    baseDb.tables.biz_attachments.push({ ...row, id: 7201 });
    await expect(getAttachmentDownloadUrl({ db, storage: new MockAttachmentStorage(), user: { id: 1001, role: 'township_manager', permissions: reviewPerms }, attachmentId: 7201 }))
      .rejects.toMatchObject({ httpStatus: 403 });
  });

  test('WP-A-7 普通员工访问他人记录：拒绝；不可借传入 employeeId 参数或宽泛审核/查看权限越权', async () => {
    const db = { query: baseDb.query };
    const row = boundInductionRow(501);
    // B employeeId=502 非本人，即便调用参数 employeeId 传 501 也不能冒充本人（user.employeeId 优先）
    expect(await canViewBoundBusiness({ db, user: { id: 22, role: 'production', employeeId: 502 }, employeeId: 501, row })).toBe(false);
    // 普通员工持其他业务权限或仅 activity:view / submit-town 不能看入职附件
    for (const perms of [['hse:mobile:patrol:review'], ['hse:mobile:hazard:review'], ['hse:mobile:activity:view'], ['hse:mobile:activity:submit-town']]) {
      expect(await canViewBoundBusiness({ db, user: { id: 22, role: 'production', permissions: perms }, row })).toBe(false);
    }
  });

  test('WP-A-8 乡镇字段缺失或异常：拒绝（员工 department 异常对本人/管理员也拒绝；审核者自身 department 异常拒绝）', async () => {
    const db = { query: baseDb.query };
    for (const badDept of [null, undefined, '', '   ', '片区', '../青山镇', '123', 'a', '青', 'abc@#', '青山\x00镇']) {
      baseDb.tables.employee.find((e) => e.id === 501).department = badDept;
      const row = boundInductionRow(501);
      expect(await canViewBoundBusiness({ db, user: { id: 11, role: 'production', employeeId: 501 }, row })).toBe(false);
      expect(await canViewBoundBusiness({ db, user: { id: 1, role: 'admin', permissions: reviewPerms }, row })).toBe(false);
    }
    // 审核者 users.department 为 null / 异常 → 拒绝（即使显式权限合法）
    baseDb.tables.employee.find((e) => e.id === 501).department = '青山镇';
    for (const badReviewerDept of [null, '', '片区', '../青山镇']) {
      baseDb.tables.users.find((u) => u.id === 1001).department = badReviewerDept;
      expect(await canViewBoundBusiness({ db, user: { id: 1001, role: 'township_manager', permissions: reviewPerms }, row: boundInductionRow(501) })).toBe(false);
    }
    // users 表查不到该审核者行（库内无有效授权范围记录）→ 拒绝
    baseDb.tables.users = baseDb.tables.users.filter((u) => u.id !== 1001);
    expect(await canViewBoundBusiness({ db, user: { id: 1001, role: 'township_manager', permissions: reviewPerms }, row: boundInductionRow(501) })).toBe(false);
    expect(normalizeValidTown('青山镇片区')).toBe('青山镇');
    expect(townOfDept('青山镇片区')).toBe('青山镇');
  });

  test('WP-A-9 数据库查询异常 / 权限信息缺失 / 用户停用：一律 fail-closed 拒绝且不抛出', async () => {
    const db = { query: baseDb.query };
    baseDb.state.failTables['public.employee'] = '42P01';
    expect(await canViewBoundBusiness({ db, user: { id: 11, role: 'production', employeeId: 501 }, row: boundInductionRow(501) })).toBe(false);
    baseDb.state.failTables['public.employee'] = 'plain';
    expect(await canViewBoundBusiness({ db, user: { id: 1, role: 'admin', permissions: reviewPerms }, row: boundInductionRow(501) })).toBe(false);
    delete baseDb.state.failTables['public.employee'];
    // 非全局审核者查询 users 部门异常 → false
    baseDb.state.failTables['public.users'] = '42P01';
    expect(await canViewBoundBusiness({ db, user: { id: 1001, role: 'township_manager', permissions: reviewPerms }, row: boundInductionRow(501) })).toBe(false);
    delete baseDb.state.failTables['public.users'];
    // 权限信息缺失（permissions=[] 或未知角色映射为空权限）即使本人也拒绝
    expect(await canViewBoundBusiness({ db, user: { id: 11, role: 'no_such_role_xyz', employeeId: 501, permissions: [] }, row: boundInductionRow(501) })).toBe(false);
    // 用户账号已停用标记 is_active=false → 拒绝
    expect(await canViewBoundBusiness({ db, user: { id: 11, role: 'production', employeeId: 501, is_active: false }, row: boundInductionRow(501) })).toBe(false);
  });

  test('补充边界：非法 biz_type（含原型键）在 WP-A 后仍一律拒绝；uploader 本人绑定后无权限不自动旁路', async () => {
    const db = { query: baseDb.query };
    for (const bt of ['unknown', '__proto__', 'constructor', 'Employee_Induction']) {
      expect(await canViewBoundBusiness({ db, user: { id: 11, role: 'production', employeeId: 501 }, row: { ...boundInductionRow(501), biz_type: bt } })).toBe(false);
    }
    // uploader_user_id=999 的上传者绑定到员工 501 入职附件，上传者非本人且无审核权限 → 403
    expect(await canViewBoundBusiness({ db, user: { id: 999, role: 'production', employeeId: 599 }, employeeId: 599, row: boundInductionRow(501, 999) })).toBe(false);
  });
});

describe('WP-B st 静态签名令牌链路与日志脱敏审计测试', () => {
  let tmpDir;
  let fakePool;

  beforeAll(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fix02-st-unit-'));
    fs.mkdirSync(path.join(tmpDir, 'images'), { recursive: true });
    fs.mkdirSync(path.join(tmpDir, 'hazards'), { recursive: true });
    fs.mkdirSync(path.join(tmpDir, 'documents'), { recursive: true });
    fs.writeFileSync(path.join(tmpDir, 'images', 'a.jpg'), Buffer.from('ffd8ffe0A', 'hex'));
    fs.writeFileSync(path.join(tmpDir, 'images', 'b.jpg'), Buffer.from('ffd8ffe0B', 'hex'));
    fs.writeFileSync(path.join(tmpDir, 'hazards', 'h.jpg'), Buffer.from('ffd8ffe0H', 'hex'));
    fs.writeFileSync(path.join(tmpDir, 'documents', 'd.pdf'), Buffer.from('%PDF-1.4 D', 'utf8'));
    fakePool = {
      query: jest.fn(async (sql) => {
        if (/SELECT 1 FROM public\.users WHERE id = \$1/i.test(String(sql))) return { rows: [{ ok: 1 }] };
        if (/SELECT is_active FROM public\.users/i.test(String(sql))) return { rows: [{ is_active: true }] };
        return { rows: [] };
      }),
    };
  });

  afterAll(() => {
    if (tmpDir && tmpDir.startsWith(path.resolve(os.tmpdir()))) fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  function buildStaticApp() {
    const app = express();
    app.use(createRequestLogger());
    // 与 app.js 相同顺序：/uploads/insurance 前置拦截（匿名 401、admin 410）后接静态中间件
    app.use('/uploads/insurance', (req, res, next) => {
      const auth = req.headers.authorization || '';
      if (!auth.startsWith('Bearer ')) return res.status(401).json({ success: false, message: '未登录' });
      return res.status(410).json({ success: false, message: '直链已停用' });
    });
    app.use('/uploads', createProtectedUploadsStatic({ baseDir: tmpDir, db: fakePool }));
    return app;
  }

  test('WP-B-1 有效 st 绑定精确路径可读 200；替换为其他文件、其他业务目录或目录穿越一律拒绝', async () => {
    const app = buildStaticApp();
    const st = signUploadPathToken({ path: 'images/a.jpg', expiresInSeconds: 60 });
    const ok = await request(app).get('/uploads/images/a.jpg?st=' + encodeURIComponent(st));
    expect(ok.status).toBe(200);
    expect(Buffer.compare(ok.body, Buffer.from('ffd8ffe0A', 'hex'))).toBe(0);
    // 替换路径：同目录其他文件、其他业务目录、非图片目录全部 401（路径哈希绑定不匹配）
    expect((await request(app).get('/uploads/images/b.jpg?st=' + encodeURIComponent(st))).status).toBe(401);
    expect((await request(app).get('/uploads/hazards/h.jpg?st=' + encodeURIComponent(st))).status).toBe(401);
    expect((await request(app).get('/uploads/documents/d.pdf?st=' + encodeURIComponent(st))).status).toBe(401);
    // st 本身不可签发非法路径（路径穿越在签发函数即被拒绝）
    expect(() => signUploadPathToken({ path: '../server/app.js' })).toThrow();
    expect(() => signUploadPathToken({ path: 'images/%2e%2e/a.jpg' })).toThrow();
    // 携带伪造路径穿越 URL 请求静态中间件
    expect([400, 401, 403, 404]).toContain((await request(app).get('/uploads/images/%2e%2e%2fserver%2fapp.js?st=' + encodeURIComponent(st))).status);
  });

  test('WP-B-2 签名篡改、密钥错误、过期与 TTL 上限 300s 强制校验 fail-closed', async () => {
    const app = buildStaticApp();
    const nowSpy = jest.spyOn(Date, 'now');
    try {
      const t0 = 1800000000000;
      nowSpy.mockReturnValue(t0);
      const stShort = signUploadPathToken({ path: 'images/a.jpg', expiresInSeconds: 10 });
      // TTL 超过 300s 的令牌被强制钳制到 300s
      const stClamp = signUploadPathToken({ path: 'images/a.jpg', expiresInSeconds: 99999 });
      const payload = JSON.parse(Buffer.from(stClamp.split('.')[0], 'base64url').toString('utf8'));
      expect(payload.exp - payload.iat).toBe(300);

      // 过期（now 到达 exp 边界即拒绝，不宽限）
      nowSpy.mockReturnValue(t0 + 10 * 1000);
      expect((await request(app).get('/uploads/images/a.jpg?st=' + encodeURIComponent(stShort))).status).toBe(401);

      // 签名篡改一位字符
      const [body, sig] = stClamp.split('.');
      const badSig = `${body}.${sig.slice(0, -1)}${sig.slice(-1) === 'A' ? 'B' : 'A'}`;
      nowSpy.mockReturnValue(t0 + 1000);
      expect((await request(app).get('/uploads/images/a.jpg?st=' + encodeURIComponent(badSig))).status).toBe(401);

      // 错误密钥签名
      const forged = signUploadPathToken({ path: 'images/a.jpg', secret: 'wrong-secret-key-0123456789abcdef' });
      expect((await request(app).get('/uploads/images/a.jpg?st=' + encodeURIComponent(forged))).status).toBe(401);
    } finally {
      nowSpy.mockRestore();
    }
  });

  test('WP-B-3 携带无效 st 或无效 Bearer 不得绕过各自鉴权分支（无回退旁路）；st 不能突破保险前置拦截', async () => {
    const app = buildStaticApp();
    const secret = process.env.JWT_SECRET;
    const ordinaryJwt = jwt.sign({ sub: '20', id: 20, username: 'ordinary', role: 'viewer', type: 'access', jti: 'j1' }, secret, { expiresIn: '5m' });
    const goodSt = signUploadPathToken({ path: 'images/a.jpg' });

    // 无效 st + 普通有效 JWT：进入 JWT 分支按普通 JWT 权限判定，孤儿静态图拒绝（不因 st 参数存在放行）
    const badStRes = await request(app).get('/uploads/images/a.jpg?st=not-a-token').set('Authorization', 'Bearer ' + ordinaryJwt);
    expect([401, 403]).toContain(badStRes.status);
    expect(badStRes.status).not.toBe(200);

    // 有效 st + 无效 Bearer：只要存在 Authorization 头但 JWT 校验失败即 401，绝不回退使用 st
    const badBearerWithGoodSt = await request(app).get('/uploads/images/a.jpg?st=' + encodeURIComponent(goodSt)).set('Authorization', 'Bearer invalid.jwt.token');
    expect(badBearerWithGoodSt.status).toBe(401);

    // st 令牌访问保险前置目录：匿名 401；admin Bearer 进入保险前置规则 410（不受 st 影响）
    const stForIns = signUploadPathToken({ path: 'insurance/p.pdf' });
    expect((await request(app).get('/uploads/insurance/p.pdf?st=' + encodeURIComponent(stForIns))).status).toBe(401);
    const adminJwt = jwt.sign({ sub: '1', id: 1, username: 'admin', role: 'admin', type: 'access', jti: 'j2' }, secret, { expiresIn: '5m' });
    expect((await request(app).get('/uploads/insurance/p.pdf?st=' + encodeURIComponent(stForIns)).set('Authorization', 'Bearer ' + adminJwt)).status).toBe(410);
  });

  test('WP-B-4 sanitizeUrlForLog 纯函数脱敏 st/token 等敏感查询参数且不因畸形编码抛错', () => {
    expect(sanitizeUrlForLog('/uploads/images/a.jpg?st=SECRET123&foo=bar'))
      .toBe('/uploads/images/a.jpg?st=***&foo=bar');
    expect(sanitizeUrlForLog('/api/x?access_token=abc&ST=xyz&token=1'))
      .toBe('/api/x?access_token=***&ST=***&token=***');
    // URL 编码的参数名 s%74 解码为 st 同样脱敏
    expect(sanitizeUrlForLog('/uploads/images/a.jpg?s%74=ENCODED_SECRET')).toBe('/uploads/images/a.jpg?s%74=***');
    // 畸形百分号编码不抛异常且不泄露对应值
    expect(sanitizeUrlForLog('/uploads/images/a.jpg?st=%E0%A4%A&bad=%ZZ')).toBe('/uploads/images/a.jpg?st=***&bad=%ZZ');
    expect(sanitizeUrlForLog('/uploads/images/a.jpg')).toBe('/uploads/images/a.jpg');
  });

  test('WP-B-5 真实 createRequestLogger + 静态中间件联动：200/401 响应写 Winston 日志时 URL 中的 st 已脱敏', async () => {
    const app = buildStaticApp();
    const st = signUploadPathToken({ path: 'images/a.jpg' });
    const records = [];
    const childSpy = jest.spyOn(logger, 'child').mockImplementation(() => ({
      http: (msg, info) => records.push({ level: 'http', msg, info }),
      warn: (msg, info) => records.push({ level: 'warn', msg, info }),
      error: (msg, info) => records.push({ level: 'error', msg, info }),
    }));
    try {
      const r1 = await request(app).get('/uploads/images/a.jpg?st=' + encodeURIComponent(st) + '&download=1');
      expect(r1.status).toBe(200);
      const r2 = await request(app).get('/uploads/images/a.jpg?st=' + encodeURIComponent(st) + 'tampered');
      expect(r2.status).toBe(401);
      // 等待 Express finish 回调完成（finish 在 supertest resolve 前同步派发，但保险起见微任务 flush）
      await new Promise((resolve) => setImmediate(resolve));

      expect(records.length).toBeGreaterThanOrEqual(2);
      const serialized = JSON.stringify(records.map((r) => r.info));
      expect(serialized).not.toContain(st);
      expect(serialized).not.toContain(encodeURIComponent(st));
      const okLog = records.find((r) => r.level === 'http');
      const warnLog = records.find((r) => r.level === 'warn');
      expect(okLog && okLog.info.url).toContain('st=***');
      expect(okLog.info.url).toContain('download=1');
      expect(warnLog && warnLog.info.url).toContain('st=***');
    } finally {
      childSpy.mockRestore();
    }
  });
});
