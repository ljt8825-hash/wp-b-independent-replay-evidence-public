'use strict';
const { resolveTestDatabaseName } = require('../../scripts/integration-gate');
const resolvedTestDb = resolveTestDatabaseName(process.env, 'test_hse_r03_impl_01');
process.env.R03_TEST_PG_DBNAME = resolvedTestDb; process.env.DB_NAME = resolvedTestDb; process.env.DB_DATABASE = resolvedTestDb;
// HSE-R03-CLOSURE-FIX02 真实隔离 PostgreSQL 集成测试（默认 test_hse_r03_impl_01，强制校验 current_database()）。
// WP-A：employee_induction 绑定附件授权矩阵（真实 employee/users/biz_attachments 表行 + 真实 SQL 查询与真实 PG 42P01 错误）。
// WP-B：fullApp 静态 /uploads st 令牌完整链路与 Winston 日志脱敏（真实 Winston transport 捕获日志输出）。
// 微信 code2session 与 COS 为本地 Mock，不连接外部真实服务，拒绝 safety_dashboard。

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const express = require('express');
const request = require('supertest');
const bcrypt = require('bcryptjs');
const Transport = require('winston-transport');

const { pool } = require('../../config/db');
const { authMiddleware } = require('../../middleware/auth');
const { createMobileAuthGuard } = require('../../middleware/mobileAuth');
const { createWechatAuthRouter } = require('../../routes/wechatAuth');
const { createMobileAttachmentsRouter } = require('../../routes/mobileV1Attachments');
const { MockAttachmentStorage } = require('../../services/attachmentStorage');
const { getAttachmentDownloadUrl, canViewBoundBusiness } = require('../../services/attachmentService');
const { signUploadPathToken } = require('../../middleware/uploadStaticAuth');
const logger = require('../../utils/logger');
const fullApp = require('../../app');

jest.setTimeout(120000);

const EXPECTED_DB = process.env.R03_TEST_PG_DBNAME || 'test_hse_r03_impl_01';
const RUN = crypto.randomBytes(4).toString('hex');
const PASSWORD = 'Passw0rd!123';

const openidsByCode = new Map();
async function mockWxCode2Session(code) {
  const openid = openidsByCode.get(code);
  if (!openid) {
    const { ContractError, ERRORS } = require('../../constants/r03Contracts');
    throw new ContractError(401, ERRORS.WECHAT_CODE_INVALID, '微信登录凭证无效或已过期');
  }
  return { openid, unionid: null };
}

let mockStorage;
let testApp;
const createdUserIds = [];
const createdEmployeeIds = [];
const createdAttachmentIds = [];
const tempServerStaticFiles = [];

class CaptureTransport extends Transport {
  constructor(opts) {
    super(opts);
    this.lines = [];
  }
  log(info, cb) {
    this.lines.push(JSON.stringify(info));
    if (cb) cb();
  }
}

function authHeader(token) {
  return { Authorization: 'Bearer ' + token };
}

async function makeEmployee(employeeCode, name, department = '青山镇片区') {
  const r = await pool.query(
    'INSERT INTO public.employee (employee_code, name, department) VALUES ($1, $2, $3) RETURNING id',
    [employeeCode, name, department]
  );
  const id = Number(r.rows[0].id);
  createdEmployeeIds.push(id);
  return id;
}

async function makeUser({ role = 'production', employeeId, department = '青山镇片区', prefix = 'fx2' }) {
  const username = `${prefix}_${RUN}_${crypto.randomBytes(3).toString('hex')}`.slice(0, 45);
  const hash = bcrypt.hashSync(PASSWORD, 10);
  const phone = `138${String(Math.floor(Math.random() * 100000000)).padStart(8, '0')}`;
  const r = await pool.query(
    'INSERT INTO public.users (username, password_hash, real_name, role, department, phone, employee_id, is_active) VALUES ($1,$2,$3,$4,$5,$6,$7,true) RETURNING id, username',
    [username, hash, 'FIX02_' + username.slice(0, 8), role, department, phone, employeeId]
  );
  const row = r.rows[0];
  createdUserIds.push(Number(row.id));
  return { id: Number(row.id), username: row.username, password: PASSWORD, role, department, employeeId, phone };
}

async function bindViaApi(username, password, openid) {
  const code = 'fx2code_' + crypto.randomBytes(6).toString('hex');
  openidsByCode.set(code, openid);
  const loginRes = await request(testApp).post('/api/wechat-auth/login').send({ code });
  if (loginRes.status !== 200) throw new Error('wx login failed: ' + loginRes.status);
  if (loginRes.body.data.bound === true) return loginRes.body.data;
  const bindRes = await request(testApp).post('/api/wechat-auth/bind').send({ bindTicket: loginRes.body.data.bindTicket, username, password });
  if (bindRes.status !== 200) throw new Error('wx bind failed: ' + bindRes.status);
  return bindRes.body.data;
}

async function pcToken(username) {
  const r = await request(fullApp).post('/api/auth/login').send({ username, password: PASSWORD });
  expect(r.status).toBe(200);
  return r.body.data.accessToken;
}

async function insertInductionAttachment({ employeeId, uploaderUserId }) {
  const r = await pool.query(
    `INSERT INTO public.biz_attachments (biz_type, biz_id, slot, storage_provider, bucket, object_key, original_name, mime_type, size_bytes, sha256, status, uploader_user_id, bound_at)
     VALUES ('employee_induction', $1, 'induction', 'mock', 'fix02-test-bucket', $2, 'ind.jpg', 'image/jpeg', 180, $3, 'bound', $4, now()) RETURNING id`,
    [employeeId, `hse/test/fix02/${crypto.randomUUID()}.jpg`, 'c'.repeat(64), uploaderUserId]
  );
  const id = String(r.rows[0].id);
  createdAttachmentIds.push(Number(r.rows[0].id));
  return id;
}

beforeAll(async () => {
  const idRes = await pool.query('SELECT current_database() AS db, current_user AS usr, version() AS ver');
  expect(idRes.rows[0].db).toBe(EXPECTED_DB);
  expect(idRes.rows[0].db).toMatch(/^test_/);
  expect(idRes.rows[0].db).not.toBe('safety_dashboard');
  console.log('[FIX02 PG IDENTITY]', JSON.stringify({ database: idRes.rows[0].db, user: idRes.rows[0].usr, version: idRes.rows[0].ver.split(' on ')[0] }));

  mockStorage = new MockAttachmentStorage({ bucket: 'fix02-private-bucket' });
  testApp = express();
  testApp.use(express.json({ limit: '2mb' }));
  testApp.use('/api', authMiddleware);
  testApp.use('/api/wechat-auth', createWechatAuthRouter({ db: pool, wxCode2Session: mockWxCode2Session }));
  testApp.use('/api/mobile/v1/attachments', createMobileAuthGuard({ db: pool }), createMobileAttachmentsRouter({ db: pool, storage: mockStorage }));
});

afterAll(async () => {
  try {
    for (const p of tempServerStaticFiles) {
      try { if (fs.existsSync(p)) fs.unlinkSync(p); } catch (e) { /* ignore */ }
    }
    if (createdAttachmentIds.length) {
      await pool.query('DELETE FROM public.biz_attachments WHERE id = ANY($1::bigint[])', [createdAttachmentIds]).catch(() => {});
    }
    if (createdUserIds.length) {
      await pool.query('DELETE FROM public.token_blacklist WHERE user_id = ANY($1::int[])', [createdUserIds]).catch(() => {});
      await pool.query('DELETE FROM public.wechat_user_bindings WHERE user_id = ANY($1::int[])', [createdUserIds]).catch(() => {});
      await pool.query('DELETE FROM public.users WHERE id = ANY($1::int[])', [createdUserIds]).catch(() => {});
    }
    if (createdEmployeeIds.length) {
      await pool.query('DELETE FROM public.employee WHERE id = ANY($1::bigint[])', [createdEmployeeIds]).catch(() => {});
    }
  } finally {
    await pool.end().catch(() => {});
  }
});

describe('WP-A employee_induction 附件授权真实 PG 集成', () => {
  test('PG-A1 本人有效员工允许；员工软删/不存在/乡镇异常对所有身份拒绝；非本人普通员工拒绝且不可伪造 employeeId 参数', async () => {
    const eSelf = await makeEmployee('FS1' + RUN.slice(0, 3), '入职员工本人', '青山镇片区');
    const eOther = await makeEmployee('FS2' + RUN.slice(0, 3), '其他普通员工', '青山镇片区');
    const uSelf = await makeUser({ role: 'production', employeeId: eSelf, department: '青山镇片区', prefix: 'fs1' });
    const uOther = await makeUser({ role: 'production', employeeId: eOther, department: '青山镇片区', prefix: 'fs2' });

    const attSelf = await insertInductionAttachment({ employeeId: eSelf, uploaderUserId: uSelf.id });
    const rowSelf = (await pool.query('SELECT * FROM public.biz_attachments WHERE id=$1', [attSelf])).rows[0];

    // 本人允许
    expect(await canViewBoundBusiness({ db: pool, user: { id: uSelf.id, role: uSelf.role, employeeId: eSelf }, employeeId: eSelf, row: rowSelf })).toBe(true);
    const selfUrl = await getAttachmentDownloadUrl({ db: pool, storage: mockStorage, user: { id: uSelf.id, role: uSelf.role, employeeId: eSelf }, employeeId: eSelf, attachmentId: attSelf });
    expect(selfUrl.url).toBeTruthy();

    // 普通员工访问他人记录拒绝；即使把 employeeId 参数篡改为 eSelf 也不能冒充本人（user.employeeId 优先）
    expect(await canViewBoundBusiness({ db: pool, user: { id: uOther.id, role: uOther.role, employeeId: eOther }, employeeId: eSelf, row: rowSelf })).toBe(false);
    await expect(getAttachmentDownloadUrl({ db: pool, storage: mockStorage, user: { id: uOther.id, role: uOther.role, employeeId: eOther }, employeeId: eSelf, attachmentId: attSelf }))
      .rejects.toMatchObject({ httpStatus: 403 });

    // 员工记录不存在：本人/管理员均拒绝
    const missingEmpId = Number((await pool.query('SELECT COALESCE(max(id),0)+1000000 AS m FROM public.employee')).rows[0].m);
    const attMissing = await insertInductionAttachment({ employeeId: missingEmpId, uploaderUserId: uSelf.id });
    expect(await canViewBoundBusiness({ db: pool, user: { id: uSelf.id, role: 'production', employeeId: missingEmpId }, employeeId: missingEmpId, row: { ...rowSelf, biz_id: missingEmpId } })).toBe(false);
    await expect(getAttachmentDownloadUrl({ db: pool, storage: mockStorage, user: { id: 1, role: 'admin', permissions: ['hse:mobile:activity:review'] }, attachmentId: attMissing }))
      .rejects.toMatchObject({ httpStatus: 403 });

    // 员工乡镇字段缺失或异常（真实 UPDATE 到库）：本人与全局管理员也拒绝（测试后恢复原 department）
    const origDept = (await pool.query('SELECT department FROM public.employee WHERE id=$1', [eSelf])).rows[0].department;
    for (const bad of ['', '   ', '片区', '../青山镇', '123']) {
      await pool.query('UPDATE public.employee SET department=$1 WHERE id=$2', [bad, eSelf]);
      expect(await canViewBoundBusiness({ db: pool, user: { id: uSelf.id, role: 'production', employeeId: eSelf }, row: rowSelf })).toBe(false);
      expect(await canViewBoundBusiness({ db: pool, user: { id: 1, role: 'admin', permissions: ['hse:mobile:activity:review'] }, row: rowSelf })).toBe(false);
    }
    await pool.query('UPDATE public.employee SET department=$1 WHERE id=$2', [origDept, eSelf]);

    // 员工软删除（使用独立员工记录，避免影响本人正向用例）：本人（service 层）与 admin 均拒绝
    const eDel = await makeEmployee('FSD' + RUN.slice(0, 3), '已软删入职员工', '青山镇片区');
    const uDel = await makeUser({ role: 'production', employeeId: eDel, department: '青山镇片区', prefix: 'fsd' });
    const attDel = await insertInductionAttachment({ employeeId: eDel, uploaderUserId: uDel.id });
    await pool.query('UPDATE public.employee SET is_deleted = true WHERE id = $1', [eDel]);
    await expect(getAttachmentDownloadUrl({ db: pool, storage: mockStorage, user: { id: uDel.id, role: 'production', employeeId: eDel }, employeeId: eDel, attachmentId: attDel }))
      .rejects.toMatchObject({ httpStatus: 403 });
    await expect(getAttachmentDownloadUrl({ db: pool, storage: mockStorage, user: { id: 1, role: 'admin', permissions: ['hse:mobile:activity:review'] }, attachmentId: attDel }))
      .rejects.toMatchObject({ httpStatus: 403 });
  });

  test('PG-A2 全局审核与非全局审核乡镇边界（真实 PG users.department + employee.department）及真实 PG 查询异常 fail-closed', async () => {
    const eQs = await makeEmployee('FG1' + RUN.slice(0, 3), '青山镇员工', '青山镇二班');
    const eBd = await makeEmployee('FG2' + RUN.slice(0, 3), '保店镇员工', '保店镇片区');
    const uRevQs = await makeUser({ role: 'township_manager', employeeId: null, department: '青山镇片区', prefix: 'fg1' });
    void uRevQs;

    const attQs = await insertInductionAttachment({ employeeId: eQs, uploaderUserId: uRevQs.id });
    const attBd = await insertInductionAttachment({ employeeId: eBd, uploaderUserId: uRevQs.id });

    // 全局角色 admin：持真实 activity:review 跨乡镇可看保店镇；限定为纯巡查权限则拒绝
    const adminFull = { id: uRevQs.id, role: 'admin', permissions: ['hse:mobile:activity:review'] };
    const adminOnlyPatrol = { id: uRevQs.id, role: 'admin', permissions: ['hse:mobile:patrol:review'] };
    expect((await getAttachmentDownloadUrl({ db: pool, storage: mockStorage, user: adminFull, attachmentId: attBd })).url).toBeTruthy();
    await expect(getAttachmentDownloadUrl({ db: pool, storage: mockStorage, user: adminOnlyPatrol, attachmentId: attBd }))
      .rejects.toMatchObject({ httpStatus: 403 });

    // 非全局审核（显式授予 activity:review）：users 表 department 为青山镇片区 -> 同乡镇青山镇二班员工允许，保店镇员工拒绝
    const nonGlobalQs = { id: uRevQs.id, role: 'township_manager', permissions: ['hse:mobile:activity:review'] };
    expect((await getAttachmentDownloadUrl({ db: pool, storage: mockStorage, user: nonGlobalQs, attachmentId: attQs })).url).toBeTruthy();
    await expect(getAttachmentDownloadUrl({ db: pool, storage: mockStorage, user: nonGlobalQs, attachmentId: attBd }))
      .rejects.toMatchObject({ httpStatus: 403 });

    // 非全局用户无 activity:review（角色 township_manager 真实权限集合不含 activity:review）→ 同乡镇也拒绝
    await expect(getAttachmentDownloadUrl({ db: pool, storage: mockStorage, user: { id: uRevQs.id, role: 'township_manager' }, attachmentId: attQs }))
      .rejects.toMatchObject({ httpStatus: 403 });

    // 真实 PostgreSQL 错误 42P01：包装 pool.query 将员工查询表名替换为不存在的表，让 PG 引擎真实报错后验证 fail-closed
    const realPgErrorDb = {
      query: (sql, params) => pool.query(String(sql).replace('public.employee', 'public.fix02_nonexistent_employee_table'), params),
    };
    const rErr = await canViewBoundBusiness({ db: realPgErrorDb, user: adminFull, row: { biz_type: 'employee_induction', biz_id: eQs, status: 'bound' } });
    expect(rErr).toBe(false);
    // 确认刚才包装查询确实触发的是真实 PG 42P01（直接验证一次错误码，非模拟抛错）
    await expect(realPgErrorDb.query('SELECT id, department, is_deleted FROM public.employee WHERE id = $1', [eQs]))
      .rejects.toMatchObject({ code: '42P01' });
  });

  test('PG-A3 真实 HTTP /api/mobile/v1/attachments/:id/url（微信绑定 + mobileAuth 守卫 + PG）端到端：本人/admin 200，他人 403，软删目标员工 admin 也 403', async () => {
    const e1 = await makeEmployee('FH1' + RUN.slice(0, 3), 'HTTP入职员工', '青山镇片区');
    const e2 = await makeEmployee('FH2' + RUN.slice(0, 3), 'HTTP其他员工', '青山镇片区');
    const uSelf = await makeUser({ role: 'production', employeeId: e1, department: '青山镇片区', prefix: 'fh1' });
    const uOther = await makeUser({ role: 'production', employeeId: e2, department: '青山镇片区', prefix: 'fh2' });
    const eAdm = await makeEmployee('FHA' + RUN.slice(0, 3), 'HTTP管理员员工', '安全环保部');
    const uAdmin = await makeUser({ role: 'admin', employeeId: eAdm, department: '安全环保部', prefix: 'fha' });

    const sSelf = await bindViaApi(uSelf.username, uSelf.password, 'o_fix02_self_' + RUN);
    const sOther = await bindViaApi(uOther.username, uOther.password, 'o_fix02_other_' + RUN);
    const sAdmin = await bindViaApi(uAdmin.username, uAdmin.password, 'o_fix02_adm_' + RUN);

    const att1 = await insertInductionAttachment({ employeeId: e1, uploaderUserId: uSelf.id });
    await request(testApp).get('/api/mobile/v1/attachments/' + att1 + '/url').set(authHeader(sSelf.accessToken)).expect(200);
    await request(testApp).get('/api/mobile/v1/attachments/' + att1 + '/url').set(authHeader(sAdmin.accessToken)).expect(200);
    await request(testApp).get('/api/mobile/v1/attachments/' + att1 + '/url').set(authHeader(sOther.accessToken)).expect(403);
    await request(testApp).get('/api/mobile/v1/attachments/' + att1 + '/url').expect(401);

    // 目标员工软删后，admin 的 HTTP 请求也返回 403（授权来自具体员工记录实时状态）
    await pool.query('UPDATE public.employee SET is_deleted = true WHERE id = $1', [e1]);
    await request(testApp).get('/api/mobile/v1/attachments/' + att1 + '/url').set(authHeader(sAdmin.accessToken)).expect(403);
    await pool.query('UPDATE public.employee SET is_deleted = false WHERE id = $1', [e1]);
  });
});

describe('WP-B st 静态签名链路真实 fullApp 与 Winston 日志脱敏集成', () => {
  test('PG-B1 fullApp 上 st 令牌精确绑定/过期/篡改/路径替换全部按预期工作且日志零明文 st', async () => {
    const uploadsImages = path.resolve(__dirname, '..', '..', 'uploads', 'images');
    fs.mkdirSync(uploadsImages, { recursive: true });
    const nameA = 'fix02_st_a_' + RUN + '.jpg';
    const nameB = 'fix02_st_b_' + RUN + '.jpg';
    const JPG_A = Buffer.concat([Buffer.from('ffd8ffe0', 'hex'), Buffer.from('FIX02_A_PAYLOAD')]);
    const JPG_B = Buffer.concat([Buffer.from('ffd8ffe0', 'hex'), Buffer.from('FIX02_B_PAYLOAD')]);
    for (const [n, b] of [[nameA, JPG_A], [nameB, JPG_B]]) {
      const fp = path.join(uploadsImages, n);
      fs.writeFileSync(fp, b);
      tempServerStaticFiles.push(fp);
    }

    const cap = new CaptureTransport();
    logger.add(cap);
    try {
      const stA = signUploadPathToken({ path: 'images/' + nameA, expiresInSeconds: 60 });

      // 1. 精确绑定路径可读且字节完全一致
      const okA = await request(fullApp).get('/uploads/images/' + nameA + '?st=' + encodeURIComponent(stA));
      expect(okA.status).toBe(200);
      expect(Buffer.compare(okA.body, JPG_A)).toBe(0);

      // 2. 拿 A 的 st 去读 B 文件 → 401 跨路径/跨用户文件不可复用
      expect((await request(fullApp).get('/uploads/images/' + nameB + '?st=' + encodeURIComponent(stA))).status).toBe(401);
      // 3. 替换业务目录 hazards 路径 → 401（路径不在 HMAC 绑定内）
      expect((await request(fullApp).get('/uploads/hazards/' + nameA + '?st=' + encodeURIComponent(stA))).status).toBe(401);

      // 4. 用真实 JWT_SECRET 签一个已过期的 payload（只错 exp，签名完全正确）→ 验证是过期检查而非签名检查拦截
      const nowSec = Math.floor(Date.now() / 1000);
      const expPayload = Buffer.from(JSON.stringify({ p: 'images/' + nameA, iat: nowSec - 200, exp: nowSec - 5 })).toString('base64url');
      const expSig = crypto.createHmac('sha256', process.env.JWT_SECRET).update(expPayload).digest('base64url');
      const expiredSt = `${expPayload}.${expSig}`;
      expect((await request(fullApp).get('/uploads/images/' + nameA + '?st=' + encodeURIComponent(expiredSt))).status).toBe(401);

      // 5. 未过期但篡改 payload.p 到 nameB（签名不变）→ 401 签名错误
      const tamperPayload = Buffer.from(JSON.stringify({ p: 'images/' + nameB, iat: nowSec, exp: nowSec + 120 })).toString('base64url');
      const tamperSig = crypto.createHmac('sha256', process.env.JWT_SECRET).update(expPayload).digest('base64url');
      expect((await request(fullApp).get('/uploads/images/' + nameB + '?st=' + encodeURIComponent(tamperPayload + '.' + tamperSig))).status).toBe(401);
      void tamperSig;

      // 6. st 访问保险目录：匿名 401（保险前置拦截优先于通用静态）
      const stIns = signUploadPathToken({ path: 'insurance/test.pdf' });
      expect((await request(fullApp).get('/uploads/insurance/test.pdf?st=' + encodeURIComponent(stIns))).status).toBe(401);
      const eAdm = await makeEmployee('SIA' + RUN.slice(0, 3), '静态管理员', '安全环保部');
      const uAdm = await makeUser({ role: 'admin', employeeId: eAdm, department: '安全环保部', prefix: 'sia' });
      const adminTok = await pcToken(uAdm.username);
      expect((await request(fullApp).get('/uploads/insurance/test.pdf?st=' + encodeURIComponent(stIns)).set(authHeader(adminTok))).status).toBe(410);

      // 给 Winston transport 异步写入一点 flush 时间
      await new Promise((resolve) => setTimeout(resolve, 150));
      const joined = cap.lines.join('\n');
      expect(cap.lines.length).toBeGreaterThan(0);
      // 核心断言：任何日志行都不得包含明文有效/过期 st 令牌
      expect(joined).not.toContain(stA);
      expect(joined).not.toContain(expiredSt);
      expect(joined).not.toContain(encodeURIComponent(stA));
      // 同时验证确实有包含 st=*** 的请求日志被写入（证明日志采集点真实生效而非空集误判）
      expect(joined).toContain('st=***');
    } finally {
      logger.remove(cap);
    }
  });
});
