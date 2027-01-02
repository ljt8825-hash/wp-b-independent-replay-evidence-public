'use strict';
const { resolveTestDatabaseName } = require('../../scripts/integration-gate');
const resolvedTestDb = resolveTestDatabaseName(process.env, 'test_hse_r03_impl_01');
process.env.R03_TEST_PG_DBNAME = resolvedTestDb; process.env.DB_NAME = resolvedTestDb; process.env.DB_DATABASE = resolvedTestDb;
// R03 真实测试 PostgreSQL + 真实 Express 路由 + Mock 飞书/Mock COS 集成测试。
// 前置：专用测试库已建基座表（users/employee/token_blacklist/login_attempts/sys_operation_log）且已执行 001 迁移。
// 测试前由 jest.r03-pg.config.js 的 globalSetup 与 setup 强制门控；绝不访问生产库 safety_dashboard，绝不外呼微信/飞书/COS。
// 默认目标库 test_hse_r03_impl_01（未传 env 时与原默认逐字一致），可通过 test_* 环境变量参数化。

const crypto = require('crypto');
const express = require('express');
const request = require('supertest');
const bcrypt = require('bcryptjs');

const { pool } = require('../../config/db');
const { authMiddleware } = require('../../middleware/auth');
const { createMobileAuthGuard } = require('../../middleware/mobileAuth');
const { createWechatAuthRouter } = require('../../routes/wechatAuth');
const { createMobileAttachmentsRouter } = require('../../routes/mobileV1Attachments');
const { MockAttachmentStorage } = require('../../services/attachmentStorage');
const { MockFeishuClient, FeishuSyncError } = require('../../services/feishuSyncClient');
const { createActivityWithOutbox } = require('../../services/activityService');
const { createFeishuOutboxWorker } = require('../../workers/feishuOutboxWorker');
const fullApp = require('../../app');

const EXPECTED_DB = process.env.R03_TEST_PG_DBNAME || 'test_hse_r03_impl_01';
const APPID = 'wx95fb0d2562b4e5a3';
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
let baseSeedUserId;
let baseSeedEmpId;
let testApp;
const createdUserIds = [];
const createdEmployeeIds = [];

async function makeEmployee(employeeCode, name, department = '运营一部') {
  const r = await pool.query('INSERT INTO public.employee (employee_code, name, department) VALUES ($1, $2, $3) RETURNING id', [employeeCode, name, department]);
  const id = Number(r.rows[0].id);
  createdEmployeeIds.push(id);
  return id;
}

async function makeUser({ role = 'grid_inspector', employeeId = null, department = '运营一部', phone = null, usernamePrefix = 'u' }) {
  const username = `${usernamePrefix}_${RUN}_${crypto.randomBytes(2).toString('hex')}`.slice(0, 45);
  const hash = bcrypt.hashSync(PASSWORD, 10);
  const p = phone || `139${String(Math.floor(Math.random() * 100000000)).padStart(8, '0')}`;
  const r = await pool.query(
    'INSERT INTO public.users (username, password_hash, real_name, role, department, phone, employee_id, is_active) VALUES ($1, $2, $3, $4, $5, $6, $7, true) RETURNING id, username, role',
    [username, hash, '测试' + username.slice(0, 6), role, department, p, employeeId]
  );
  const row = r.rows[0];
  createdUserIds.push(row.id);
  return { id: row.id, username: row.username, role: row.role, password: PASSWORD, phone: p, employeeId };
}

async function bindViaApi(username, password, openid) {
  const code = 'wxcode_' + crypto.randomBytes(6).toString('hex');
  openidsByCode.set(code, openid);
  const loginRes = await request(testApp).post('/api/wechat-auth/login').send({ code });
  if (loginRes.status !== 200) throw new Error('login failed: ' + JSON.stringify(loginRes.body));
  if (loginRes.body.data.bound === true) return loginRes.body.data;
  const bindRes = await request(testApp).post('/api/wechat-auth/bind').send({ bindTicket: loginRes.body.data.bindTicket, username, password });
  if (bindRes.status !== 200) throw new Error('bind failed: ' + JSON.stringify(bindRes.body));
  return bindRes.body.data;
}

beforeAll(async () => {
  const idRes = await pool.query('SELECT current_database() AS db, current_user AS usr, inet_server_addr()::text AS ip, version() AS ver');
  const row = idRes.rows[0];
  expect(row.db).toBe(EXPECTED_DB);
  expect(row.db).not.toBe('safety_dashboard');
  expect(row.db).toMatch(/^test_/);
  console.log('[TEST PG IDENTITY]', JSON.stringify({ database: row.db, user: row.usr, serverAddr: row.ip, version: row.ver.split(' on ')[0] }));

  const tCount = await pool.query("SELECT count(*)::int n FROM information_schema.tables WHERE table_schema='public' AND table_name IN ('training_activity_records','employee_induction_records','wechat_user_bindings','biz_attachments','pg_sync_outbox','external_record_map')");
  if (tCount.rows[0].n !== 6) {
    throw new Error('六张规划表未就绪（当前 ' + tCount.rows[0].n + ' 张），请先运行 run-migrations.cjs --up');
  }

  const bseed = await pool.query('SELECT u.id AS uid, e.id AS eid FROM public.users u JOIN public.employee e ON e.id = u.employee_id LIMIT 1');
  if (bseed.rows.length) {
    baseSeedUserId = Number(bseed.rows[0].uid);
    baseSeedEmpId = Number(bseed.rows[0].eid);
  } else {
    baseSeedEmpId = await makeEmployee('BASE1', '基座员工');
    baseSeedUserId = (await makeUser({ role: 'admin', employeeId: baseSeedEmpId, usernamePrefix: 'bs' })).id;
  }
  mockStorage = new MockAttachmentStorage({ bucket: 'r03-test-private-bucket' });
  testApp = express();
  testApp.use(express.json({ limit: '2mb' }));
  testApp.use('/api', authMiddleware);
  testApp.use('/api/wechat-auth', createWechatAuthRouter({ db: pool, wxCode2Session: mockWxCode2Session }));
  testApp.use('/api/mobile/v1/attachments', createMobileAuthGuard({ db: pool }), createMobileAttachmentsRouter({ db: pool, storage: mockStorage }));
  testApp.use('/api/mobile/v1', require('../../routes/mobileV1'));
  testApp.use('/api/admin/outbox', require('../../routes/outboxAdmin'));
});

afterAll(async () => {
  try {
    if (createdUserIds.length) {
      const ids = createdUserIds;
      await pool.query('DELETE FROM public.sys_operation_log WHERE user_id = ANY($1::int[])', [ids]);
      await pool.query('DELETE FROM public.token_blacklist WHERE user_id = ANY($1::int[])', [ids]);
      await pool.query('DELETE FROM public.wechat_user_bindings WHERE user_id = ANY($1::int[])', [ids]);
      await pool.query('DELETE FROM public.biz_attachments WHERE uploader_user_id = ANY($1::int[])', [ids]);
      // 清理本测试通过 outbox 同步产生的行
    }
  } catch (e) {
    console.warn('[afterAll cleanup warn]', e.message);
  } finally {
    await pool.end().catch(() => {});
  }
});

describe('R03-A 基座身份与精确白名单 / Vben 登录回归', () => {
  test('匿名白名单精确：unbind/admin/unbind/非白名单子路径一律 401，不加宽泛前缀', async () => {
    await request(testApp).post('/api/wechat-auth/unbind').send({ password: 'x' }).expect(401);
    await request(testApp).post('/api/wechat-auth/admin/unbind').send({ userId: 1 }).expect(401);
    await request(testApp).get('/api/wechat-auth/login').expect(401);
    await request(testApp).post('/api/wechat-auth/login/extra').send({ code: 'x' }).expect(401);
    await request(testApp).get('/api/mobile/v1/me').expect(401);
  });

  test('Vben PC /api/auth/login、/api/auth/refresh、/api/auth/logout 既有协议在真实 PG 上回归', async () => {
    const empId = await makeEmployee('09' + RUN.slice(0, 4), 'PC用户');
    const u = await makeUser({ role: 'viewer', employeeId: empId, usernamePrefix: 'pc' });
    const login = await request(fullApp).post('/api/auth/login').send({ username: u.username, password: u.password });
    expect(login.status).toBe(200);
    expect(login.body.success).toBe(true);
    expect(login.body.data.accessToken).toBeTruthy();
    expect(login.body.data.token).toBe(login.body.data.accessToken);
    expect(login.body.data.refreshToken).toBeTruthy();
    expect(login.body.data.user.username).toBe(u.username);

    const access = login.body.data.accessToken;
    const refresh = login.body.data.refreshToken;

    const badLogin = await request(fullApp).post('/api/auth/login').send({ username: u.username, password: 'WrongPassword' });
    expect(badLogin.status).toBe(401);

    const refreshed = await request(fullApp).post('/api/auth/refresh').send({ refreshToken: refresh });
    expect(refreshed.status).toBe(200);
    expect(typeof refreshed.body.data).toBe('string');

    const logout = await request(fullApp).post('/api/auth/logout').set('Authorization', 'Bearer ' + access);
    expect(logout.status).toBe(200);
    const afterLogout = await request(testApp).get('/api/mobile/v1/me').set('Authorization', 'Bearer ' + access);
    expect(afterLogout.status).toBe(401);
  });

  test('既有 POST /api/mobile/auth/login 手机号+密码协议保持不变', async () => {
    const empId = await makeEmployee('L' + RUN.slice(0, 4).toUpperCase(), 'H5兼容用户');
    const u = await makeUser({ role: 'grid_inspector', employeeId: empId, phone: `137${String(Date.now()).slice(-8)}`, usernamePrefix: 'mb' });
    const res = await request(fullApp).post('/api/mobile/auth/login').send({ phone: u.phone, password: u.password });
    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(res.body.data.token).toBeTruthy();
    expect(res.body.data.employeeCode).toBeTruthy();
    const wrong = await request(fullApp).post('/api/mobile/auth/login').send({ phone: u.phone, password: 'bad-pass' });
    expect(wrong.status).toBe(401);
  });
});

describe('R03-B 微信 OpenID 绑定、权限、解绑/换绑审计与停用拒绝', () => {
  test('未绑定 OpenID 只拿 5 分钟 bindTicket，绝不能当业务 token 使用；账号密码绑定成功换标准 JWT + 同事务审计', async () => {
    const empCodeWithZero = '0' + String(Date.now()).slice(-5); // 以 0 开头保留前导零工号测试
    const empId = await makeEmployee(empCodeWithZero, '微信员工甲', '安环管理部');
    const u = await makeUser({ role: 'grid_inspector', employeeId: empId, usernamePrefix: 'wxa' });
    const openid = 'o_r03_' + RUN + '_a';
    const code = 'code_' + crypto.randomBytes(5).toString('hex');
    openidsByCode.set(code, openid);

    const l1 = await request(testApp).post('/api/wechat-auth/login').send({ code });
    expect(l1.status).toBe(200);
    expect(l1.body.data.bound).toBe(false);
    expect(l1.body.data.bindTicket).toBeTruthy();
    expect(l1.body.data.accessToken).toBeUndefined();

    const ticketAsBearer = await request(testApp).get('/api/mobile/v1/me').set('Authorization', 'Bearer ' + l1.body.data.bindTicket);
    expect(ticketAsBearer.status).toBe(401);

    const wrongPwd = await request(testApp).post('/api/wechat-auth/bind').send({ bindTicket: l1.body.data.bindTicket, username: u.username, password: 'wrong-pass' });
    expect(wrongPwd.status).toBe(401);

    const bind = await request(testApp).post('/api/wechat-auth/bind').send({ bindTicket: l1.body.data.bindTicket, username: u.username, password: u.password });
    expect(bind.status).toBe(200);
    expect(bind.body.data.bound).toBe(true);
    const access = bind.body.data.accessToken;
    expect(access).toBeTruthy();

    const me = await request(testApp).get('/api/mobile/v1/me').set('Authorization', 'Bearer ' + access);
    expect(me.status).toBe(200);
    expect(Number(me.body.data.employee.employeeId)).toBe(Number(empId));
    expect(String(me.body.data.employee.employeeCode)).toBe(empCodeWithZero);
    expect(Array.isArray(me.body.data.permissions)).toBe(true);
    expect(me.body.data.permissions).toContain('hse:mobile:patrol:submit');
    expect(me.body.data.menus.some((m) => m.key === 'patrol')).toBe(true);
    expect(me.body.data.menus.some((m) => m.key === 'hazard')).toBe(true);

    const dbBind = await pool.query('SELECT bind_status, employee_id, user_id FROM public.wechat_user_bindings WHERE appid=$1 AND openid=$2', [APPID, openid]);
    expect(dbBind.rows[0].bind_status).toBe('active');
    const audit = await pool.query("SELECT action, detail FROM public.sys_operation_log WHERE action='wechat_bind' AND user_id=$1 ORDER BY id DESC LIMIT 1", [u.id]);
    expect(audit.rows.length).toBe(1);

    // 再次 wx.login 直接识别已绑定
    const l2 = await request(testApp).post('/api/wechat-auth/login').send({ code });
    expect(l2.status).toBe(200);
    expect(l2.body.data.bound).toBe(true);
    expect(l2.body.data.accessToken).toBeTruthy();
  });

  test('唯一性冲突：同账号绑第二个微信 409；同微信绑第二账号 409', async () => {
    const e1 = await makeEmployee('E1' + RUN.slice(0, 3), '冲突甲');
    const e2 = await makeEmployee('E2' + RUN.slice(0, 3), '冲突乙');
    const u1 = await makeUser({ role: 'grid_inspector', employeeId: e1, usernamePrefix: 'c1' });
    const u2 = await makeUser({ role: 'grid_inspector', employeeId: e2, usernamePrefix: 'c2' });
    const ox1 = 'o_r03_' + RUN + '_c1';
    const ox2 = 'o_r03_' + RUN + '_c2';
    await bindViaApi(u1.username, u1.password, ox1);

    // 同 user 绑第二个 openid
    const t1 = (await request(testApp).post('/api/wechat-auth/login').send({ code: (() => { const c = 'cx' + Math.random(); openidsByCode.set(c, ox2); return c; })() })).body.data;
    const b1 = await request(testApp).post('/api/wechat-auth/bind').send({ bindTicket: t1.bindTicket, username: u1.username, password: u1.password });
    expect(b1.status).toBe(409);

    // 同 openid 绑另一 user（ox1 已绑 u1）
    const t2code = 'cx2' + Math.random();
    openidsByCode.set(t2code, ox1);
    // 用第二个 appid 外的其他 user 账号绑同一 openid：先解绑无意义，直接构造 openid 已有 active 行 → bindTicket 由 login 返回 bound:true 不会给 ticket，
    // 改为直接测试 ox2 绑 u1 失败后把 ox2 绑 u2 成功，再模拟 ox2 已在 u2 active 时 u3 绑 ox2（用数据库直接给 u3 发 ticket 不可控 jwt secret 可本地 sign）
    const t2 = (await request(testApp).post('/api/wechat-auth/login').send({ code: (() => { const c = 'cy' + Math.random(); openidsByCode.set(c, ox2); return c; })() })).body.data;
    const b2 = await request(testApp).post('/api/wechat-auth/bind').send({ bindTicket: t2.bindTicket, username: u2.username, password: u2.password });
    expect(b2.status).toBe(200);
    // 为绕过“已 active openid 登录直接发 token 不发 ticket”的合理行为，用 JWT_SECRET 自签一个合法 wx_bind_ticket 模拟过期前旧票据/并发双请求
    const jwt = require('jsonwebtoken');
    const { JWT_SECRET } = require('../../middleware/auth');
    const forgedLegitTicket = jwt.sign({ type: 'wx_bind_ticket', appid: APPID, openid: ox2 }, JWT_SECRET, { expiresIn: '5m' });
    const u3 = await makeUser({ role: 'grid_inspector', employeeId: e2, usernamePrefix: 'c3' });
    const b3 = await request(testApp).post('/api/wechat-auth/bind').send({ bindTicket: forgedLegitTicket, username: u3.username, password: u3.password });
    expect(b3.status).toBe(409);
  });

  test('令牌刷新旋转、旧 refresh 重放拒绝、解绑后 access/refresh 立即失效且审计，重绑审计', async () => {
    const empId = await makeEmployee('R' + RUN.slice(0, 4), '刷新解绑员工');
    const u = await makeUser({ role: 'grid_inspector', employeeId: empId, usernamePrefix: 'rf' });
    const openid = 'o_r03_' + RUN + '_rf';
    const first = await bindViaApi(u.username, u.password, openid);

    const r1 = await request(testApp).post('/api/wechat-auth/refresh').send({ refreshToken: first.refreshToken });
    expect(r1.status).toBe(200);
    expect(r1.body.data.accessToken).toBeTruthy();
    expect(r1.body.data.refreshToken).toBeTruthy();

    // 旧 refresh 重放必须 401
    const replayOld = await request(testApp).post('/api/wechat-auth/refresh').send({ refreshToken: first.refreshToken });
    expect(replayOld.status).toBe(401);

    const newAccess = r1.body.data.accessToken;
    const newRefresh = r1.body.data.refreshToken;
    const meOk = await request(testApp).get('/api/mobile/v1/me').set('Authorization', 'Bearer ' + newAccess);
    expect(meOk.status).toBe(200);

    const un = await request(testApp).post('/api/wechat-auth/unbind').set('Authorization', 'Bearer ' + newAccess).send({ password: u.password, refreshToken: newRefresh });
    expect(un.status).toBe(200);

    const afterMe = await request(testApp).get('/api/mobile/v1/me').set('Authorization', 'Bearer ' + newAccess);
    expect(afterMe.status).toBe(401);
    const afterRf = await request(testApp).post('/api/wechat-auth/refresh').send({ refreshToken: newRefresh });
    expect(afterRf.status).toBe(401);
    const unAudit = await pool.query("SELECT 1 FROM public.sys_operation_log WHERE action='wechat_unbind' AND user_id=$1", [u.id]);
    expect(unAudit.rows.length).toBeGreaterThan(0);

    // 解绑后重新登录回到未绑定流程，可重新绑定（审计 rebind）
    const re = await bindViaApi(u.username, u.password, openid);
    expect(re.bound).toBe(true);
    const reAudit = await pool.query("SELECT 1 FROM public.sys_operation_log WHERE action='wechat_rebind' AND user_id=$1", [u.id]);
    expect(reAudit.rows.length).toBeGreaterThan(0);
  });

  test('权限菜单按后端角色收敛：viewer 不获写权限与提交菜单，普通用户 admin/unbind 403', async () => {
    const empId = await makeEmployee('V' + RUN.slice(0, 4), '只读员工');
    const u = await makeUser({ role: 'viewer', employeeId: empId, usernamePrefix: 'vw' });
    const s = await bindViaApi(u.username, u.password, 'o_r03_' + RUN + '_vw');
    const me = await request(testApp).get('/api/mobile/v1/me').set('Authorization', 'Bearer ' + s.accessToken);
    expect(me.status).toBe(200);
    expect(me.body.data.permissions).not.toContain('hse:mobile:patrol:submit');
    expect(me.body.data.permissions).not.toContain('hse:mobile:activity:submit-town');

    const adminUnbind = await request(testApp).post('/api/wechat-auth/admin/unbind').set('Authorization', 'Bearer ' + s.accessToken).send({ userId: u.id });
    expect(adminUnbind.status).toBe(403);

    const actSubmit = await request(testApp).post('/api/mobile/v1/activities').set('Authorization', 'Bearer ' + s.accessToken).send({ activityKind: 'monthly_training', stateCode: 'not_held', noReason: '测试', month: '2026-12', town: '测试镇' });
    expect(actSubmit.status).toBe(403);
  });

  test('停用账号/员工软删/绑定员工快照不一致 fail-closed 拒绝访问与登录', async () => {
    const empId = await makeEmployee('D' + RUN.slice(0, 4), '停用员工');
    const u = await makeUser({ role: 'grid_inspector', employeeId: empId, usernamePrefix: 'ds' });
    const openid = 'o_r03_' + RUN + '_ds';
    const s = await bindViaApi(u.username, u.password, openid);

    await pool.query('UPDATE public.users SET is_active=false WHERE id=$1', [u.id]);
    const meDisabled = await request(testApp).get('/api/mobile/v1/me').set('Authorization', 'Bearer ' + s.accessToken);
    expect(meDisabled.status).toBe(403);
    const lDisabled = await request(testApp).post('/api/wechat-auth/login').send({ code: (() => { const c = 'cd' + Math.random(); openidsByCode.set(c, openid); return c; })() });
    expect(lDisabled.status).toBe(403);

    await pool.query('UPDATE public.users SET is_active=true WHERE id=$1', [u.id]);
    const backOk = await request(testApp).get('/api/mobile/v1/me').set('Authorization', 'Bearer ' + s.accessToken);
    expect(backOk.status).toBe(200);

    await pool.query('UPDATE public.employee SET is_deleted=true WHERE id=$1', [empId]);
    const meEmpDeleted = await request(testApp).get('/api/mobile/v1/me').set('Authorization', 'Bearer ' + s.accessToken);
    expect([403, 409]).toContain(meEmpDeleted.status);
    await pool.query('UPDATE public.employee SET is_deleted=false WHERE id=$1', [empId]);

    // 管理员改 users.employee_id 但绑定 employee_id 快照未更新 → fail-closed
    const empOther = await makeEmployee('D9' + RUN.slice(0, 3), '另一员工');
    await pool.query('UPDATE public.users SET employee_id=$1 WHERE id=$2', [empOther, u.id]);
    const meMismatch = await request(testApp).get('/api/mobile/v1/me').set('Authorization', 'Bearer ' + s.accessToken);
    expect(meMismatch.status).toBe(409);
  });
});

describe('R03-C 附件 COS Mock、魔数校验、跨用户越权与孤儿清理（真实 PG）', () => {
  const PNG = Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), crypto.randomBytes(256)]);
  const JPG = Buffer.concat([Buffer.from('ffd8ffe0', 'hex'), crypto.randomBytes(256)]);

  async function uploadOk(userAccess, buf, filename, mimetype, slot = 'scene') {
    const res = await request(testApp).post('/api/mobile/v1/attachments').set('Authorization', 'Bearer ' + userAccess).field('slot', slot).attach('file', buf, { filename, contentType: mimetype });
    expect(res.status).toBe(201);
    return res.body.data;
  }

  test('真实 multipart 上传 JPG/PNG 入私有存储与 biz_attachments staging；拒绝伪造魔数与大小超限', async () => {
    const empId = await makeEmployee('A1' + RUN.slice(0, 3), '上传员');
    const u = await makeUser({ role: 'grid_inspector', employeeId: empId, usernamePrefix: 'up' });
    const s = await bindViaApi(u.username, u.password, 'o_att_' + RUN + '_up');

    const upJpg = await uploadOk(s.accessToken, JPG, '现场照片.jpg', 'image/jpeg');
    expect(String(upJpg.attachmentId)).toMatch(/^\d+$/);
    const row = (await pool.query('SELECT status, object_key, sha256, biz_type FROM public.biz_attachments WHERE id=$1', [upJpg.attachmentId])).rows[0];
    expect(row.status).toBe('staging');
    expect(row.biz_type).toBeNull();
    expect(row.object_key).toMatch(/^hse\/test\/\d{4}\/\d{2}\/[0-9a-f-]{36}\.jpg$/);
    expect(mockStorage.objects.get(row.object_key)).toBeTruthy();

    const upPng = await uploadOk(s.accessToken, PNG, 'sign.png', 'image/png', 'sign');
    expect(upPng.mimeType).toBe('image/png');

    // 假 JPG（MZ 头）拒绝
    const fake = await request(testApp).post('/api/mobile/v1/attachments').set('Authorization', 'Bearer ' + s.accessToken).attach('file', Buffer.from('MZ' + 'x'.repeat(200)), { filename: 'evil.jpg', contentType: 'image/jpeg' });
    expect([400, 413]).toContain(fake.status);

    // 内容 PNG 但声明 .jpg image/jpeg 拒绝（扩展名/魔数不一致）
    const mismatch = await request(testApp).post('/api/mobile/v1/attachments').set('Authorization', 'Bearer ' + s.accessToken).attach('file', PNG, { filename: 'wrong.jpg', contentType: 'image/jpeg' });
    expect(mismatch.status).toBe(400);

    // 超 5MB 拒绝
    const tooBig = Buffer.concat([Buffer.from('ffd8ff', 'hex'), Buffer.alloc(5 * 1024 * 1024 + 16, 1)]);
    const bigRes = await request(testApp).post('/api/mobile/v1/attachments').set('Authorization', 'Bearer ' + s.accessToken).attach('file', tooBig, { filename: 'big.jpg', contentType: 'image/jpeg' });
    expect(bigRes.status).toBe(413);
  });

  test('附件绑定同事务（越权绑定整体回滚业务与 Outbox）+ 跨用户预签名读取越权拦截 + 授权读取签发 ≤600s URL + 孤儿清理', async () => {
    const eA = await makeEmployee('BA' + RUN.slice(0, 3), '员工A');
    const eB = await makeEmployee('BB' + RUN.slice(0, 3), '员工B');
    const eC = await makeEmployee('BC' + RUN.slice(0, 3), '无关C');
    const uA = await makeUser({ role: 'township_manager', employeeId: eA, department: '测试镇片区', usernamePrefix: 'ua' });
    const uB = await makeUser({ role: 'grid_inspector', employeeId: eB, usernamePrefix: 'ub' });
    const uC = await makeUser({ role: 'viewer', employeeId: eC, usernamePrefix: 'uc' });
    const sA = await bindViaApi(uA.username, uA.password, 'o_att_' + RUN + '_a');
    const sB = await bindViaApi(uB.username, uB.password, 'o_att_' + RUN + '_b');
    const sC = await bindViaApi(uC.username, uC.password, 'o_att_' + RUN + '_c');

    const aAtt = await uploadOk(sA.accessToken, JPG, 'a现场.jpg', 'image/jpeg', 'scene');

    // B 取 A 的 staging URL → 403 且无 url
    const bReadStaging = await request(testApp).get(`/api/mobile/v1/attachments/${aAtt.attachmentId}/url`).set('Authorization', 'Bearer ' + sB.accessToken);
    expect(bReadStaging.status).toBe(403);
    expect(JSON.stringify(bReadStaging.body)).not.toContain('http');

    // B 越权绑 A 的附件到 B 的活动 → 业务事务整体回滚（PG 业务表/Outbox 均无新增）
    const beforeAct = await pool.query('SELECT count(*)::int n FROM public.training_activity_records');
    const beforeOutbox = await pool.query("SELECT count(*)::int n FROM public.pg_sync_outbox WHERE aggregate_type='activity'");
    const bSteal = await request(testApp).post('/api/mobile/v1/activities').set('Authorization', 'Bearer ' + sB.accessToken).send({
      activityKind: 'daily_training', stateCode: 'uploaded', month: '2026-12', town: '测试镇', submitterDept: '运营一部',
      clientRequestId: crypto.randomUUID(), attachments: { scene: [aAtt.attachmentId] },
    });
    expect(bSteal.status).toBe(403);
    expect((await pool.query('SELECT count(*)::int n FROM public.training_activity_records')).rows[0].n).toBe(beforeAct.rows[0].n);
    expect((await pool.query("SELECT count(*)::int n FROM public.pg_sync_outbox WHERE aggregate_type='activity'")).rows[0].n).toBe(beforeOutbox.rows[0].n);

    // A 自己提交活动并绑定附件 → 同事务成功（PG 活动行 + 附件 bound + Outbox pending）
    const aCreate = await request(testApp).post('/api/mobile/v1/activities').set('Authorization', 'Bearer ' + sA.accessToken).send({
      activityKind: 'daily_training', stateCode: 'uploaded', trainingCategory: '管理员培训', month: '2026-12', town: '测试镇', submitterDept: '测试镇片区',
      clientRequestId: crypto.randomUUID(), attachments: { scene: [aAtt.attachmentId] },
    });
    expect(aCreate.status).toBe(201);
    const actId = aCreate.body.data.id;
    const attBound = (await pool.query('SELECT status, biz_type, biz_id, slot FROM public.biz_attachments WHERE id=$1', [aAtt.attachmentId])).rows[0];
    expect(attBound.status).toBe('bound');
    expect(attBound.biz_type).toBe('training_activity');
    expect(Number(attBound.biz_id)).toBe(Number(actId));
    const obRow = (await pool.query("SELECT status, sync_revision FROM public.pg_sync_outbox WHERE aggregate_type='activity' AND aggregate_id=$1", [actId])).rows[0];
    expect(obRow.status).toBe('pending');

    // A 取自己 bound 附件 URL 200；无关 C 403；提交人不能重复被他人绑定
    const aRead = await request(testApp).get(`/api/mobile/v1/attachments/${aAtt.attachmentId}/url`).set('Authorization', 'Bearer ' + sA.accessToken);
    expect(aRead.status).toBe(200);
    expect(aRead.body.data.expiresInSeconds).toBeLessThanOrEqual(600);
    expect(aRead.body.data.url).toMatch(/^https:\/\//);

    const cRead = await request(testApp).get(`/api/mobile/v1/attachments/${aAtt.attachmentId}/url`).set('Authorization', 'Bearer ' + sC.accessToken);
    expect(cRead.status).toBe(403);

    // 管理员/审核员（hse:mobile:activity:review）可读 → 200
    const eH = await makeEmployee('HD' + RUN.slice(0, 3), '安环审核');
    const uH = await makeUser({ role: 'hse_manager', employeeId: eH, usernamePrefix: 'uh' });
    const sH = await bindViaApi(uH.username, uH.password, 'o_att_' + RUN + '_h');
    const hRead = await request(testApp).get(`/api/mobile/v1/attachments/${aAtt.attachmentId}/url`).set('Authorization', 'Bearer ' + sH.accessToken);
    expect(hRead.status).toBe(200);

    // 孤儿附件清理：人为把一条新 staging 附件 created_at 改为 8 天前，bound 与新鲜 staging 不受影响
    const orphanUp = await uploadOk(sA.accessToken, JPG, 'old.jpg', 'image/jpeg');
    const orphanKey = (await pool.query('SELECT object_key FROM public.biz_attachments WHERE id=$1', [orphanUp.attachmentId])).rows[0].object_key;
    await pool.query("UPDATE public.biz_attachments SET created_at = now() - interval '8 days' WHERE id=$1", [orphanUp.attachmentId]);
    const { cleanupOrphanAttachments } = require('../../services/attachmentService');
    const clean = await cleanupOrphanAttachments({ db: pool, storage: mockStorage, olderThanDays: 7 });
    expect(clean.markedOrphan).toBeGreaterThanOrEqual(1);
    const orphanAfter = (await pool.query('SELECT status FROM public.biz_attachments WHERE id=$1', [orphanUp.attachmentId])).rows[0];
    expect(orphanAfter.status).toBe('orphan');
    expect(mockStorage.objects.has(orphanKey)).toBe(false);
    expect((await pool.query('SELECT status FROM public.biz_attachments WHERE id=$1', [aAtt.attachmentId])).rows[0].status).toBe('bound');
  });
});

// 测试夹具显式映射：透传自定义 targetResolver 显式给出的 target.fields
const passthroughTargetFields = async (target) => ({
  ok: true,
  fields: { ...((target && target.fields) || {}) },
});

describe('R03-D Outbox 同事务、并发 SKIP LOCKED、幂等同步、租约中断恢复、退避死信与重放（真实 PG + Mock 飞书）', () => {
  function makeOutboxCtx() {
    const appToken = 'test_base_r03';
    const tableId = ('tbl_' + crypto.randomBytes(8).toString('hex')).slice(0, 32);
    const targetResolver = async ({ event }) => {
      const r = await pool.query('SELECT biz_uuid FROM public.training_activity_records WHERE id=$1', [event.aggregate_id]);
      if (!r.rows.length) return { appToken, tableId, searchField: '幂等键', searchValue: 'PG:missing-' + event.id, fields: { '备注': 'void' } };
      const bizUuid = r.rows[0].biz_uuid;
      return { appToken, tableId, searchField: '幂等键', searchValue: 'PG:' + bizUuid, fields: { 标题: '活动-' + event.aggregate_id, '幂等键': 'PG:' + bizUuid } };
    };
    return { appToken, tableId, targetResolver, allowedTargets: [appToken + ':' + tableId] };
  }

  async function isolateOutboxQueue() {
    await pool.query("UPDATE public.pg_sync_outbox SET status='done', processed_at=now(), locked_at=NULL, locked_by=NULL, last_error='parked_before_isolated_case' WHERE status IN ('pending','processing','retry_wait')");
  }

  async function allocateOutboxRowsDeterministic(tag, count, minBand, maxBand) {
    const ac = await pool.connect();
    let inTx = false;
    try {
      await ac.query('BEGIN');
      inTx = true;
      await ac.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", ['r03core_test_outbox_fixture_alloc']);
      const maxR = await ac.query(
        'SELECT COALESCE(MAX(aggregate_id), $1::bigint - 1) AS max_id FROM public.pg_sync_outbox WHERE aggregate_type = $2 AND aggregate_id >= $1::bigint AND aggregate_id < $3::bigint',
        [minBand, 'patrol', maxBand]
      );
      const start = Number(maxR.rows[0].max_id) + 1;
      const inserted = await ac.query(
        `INSERT INTO public.pg_sync_outbox (aggregate_type, aggregate_id, sync_revision, event_type, payload)
         SELECT 'patrol', ($1::bigint + gs.i), 1, 'upsert', jsonb_build_object('tag', $2::text)
         FROM generate_series(0, $3::int - 1) AS gs(i)
         RETURNING id, aggregate_id`,
        [start, tag, count]
      );
      await ac.query('COMMIT');
      inTx = false;
      return inserted.rows;
    } catch (e) {
      if (inTx) {
        try { await ac.query('ROLLBACK'); } catch (_) { /* ignore */ }
      }
      throw e;
    } finally {
      ac.release();
    }
  }

  async function cleanupOutboxRows(ids, tag) {
    if (!ids.length) return;
    await pool.query("DELETE FROM public.pg_sync_outbox WHERE id = ANY($1::bigint[]) AND payload->>'tag' = $2", [ids, tag]);
  }

  async function seedActivityDirect(employeeId, userId) {
    const seqR = await pool.query("SELECT COALESCE(MAX(CAST(right(record_no,4) AS integer)),0)+1 AS n FROM public.training_activity_records WHERE record_no LIKE 'TR20260101-%' AND right(record_no,4) ~ '^[0-9]{4}$'");
    const num = String(Number(seqR.rows[0].n) % 10000).padStart(4, '0');
    const r = await pool.query(`INSERT INTO public.training_activity_records
      (record_no, batch_no, activity_kind, state_code, submitter_user_id, submitter_employee_id, submitter_name, submitter_dept, town, month, client_request_id)
      VALUES ($1, $2, 'monthly_training', 'uploaded', $3, $4, '测试', '安环管理部', '测试镇', '2026-12', $5) RETURNING id, biz_uuid, sync_revision`,
      ['TR20260101-' + num, 'BFIX' + num + Date.now().toString(36).slice(-3), userId, employeeId, crypto.randomUUID()]);
    return r.rows[0];
  }

  test('FOR UPDATE SKIP LOCKED 两个并发事务各自领取互不重叠', async () => {
    const tag = RUN + '_skiplock';
    const rows = await allocateOutboxRowsDeterministic(tag, 12, 900000, 10000000);
    const ids = rows.map((r) => Number(r.id));
    let c1;
    let c2;
    try {
      c1 = await pool.connect();
      c2 = await pool.connect();
      await c1.query('BEGIN');
      await c2.query('BEGIN');
      const sql = "SELECT id FROM public.pg_sync_outbox WHERE payload->>'tag' = $1 AND status='pending' ORDER BY id LIMIT 5 FOR UPDATE SKIP LOCKED";
      const [r1, r2] = await Promise.all([c1.query(sql, [tag]), c2.query(sql, [tag])]);
      const set1 = new Set(r1.rows.map((x) => Number(x.id)));
      const overlap = r2.rows.filter((x) => set1.has(Number(x.id)));
      expect(r1.rows.length).toBe(5);
      expect(r2.rows.length).toBe(5);
      expect(overlap.length).toBe(0);
      await c1.query('ROLLBACK');
      await c2.query('ROLLBACK');
      await c1.query('BEGIN');
      await c1.query('ROLLBACK');

      // 正向唯一约束守护：真实重复 active 四元组即使 tag 不同也必须 23505
      const guardAgg = 600000000 + (parseInt(RUN.slice(0, 6), 16) % 1000000);
      const gc = await pool.connect();
      try {
        await gc.query('BEGIN');
        await gc.query(
          "INSERT INTO public.pg_sync_outbox (aggregate_type, aggregate_id, sync_revision, event_type, payload) VALUES ('patrol', $1, 1, 'upsert', jsonb_build_object('tag', $2::text))",
          [guardAgg, tag + '_guard_first']
        );
        await gc.query('SAVEPOINT sp_unique_guard');
        let dupErr = null;
        try {
          await gc.query(
            "INSERT INTO public.pg_sync_outbox (aggregate_type, aggregate_id, sync_revision, event_type, payload) VALUES ('patrol', $1, 1, 'upsert', jsonb_build_object('tag', $2::text))",
            [guardAgg, tag + '_guard_second']
          );
        } catch (e) {
          dupErr = e;
        }
        expect(dupErr).toBeTruthy();
        expect(dupErr.code).toBe('23505');
        expect(dupErr.constraint).toBe('ux_pg_sync_outbox_active_dedup');
        await gc.query('ROLLBACK TO SAVEPOINT sp_unique_guard');
        const still = await gc.query("SELECT COUNT(*)::int AS c FROM public.pg_sync_outbox WHERE aggregate_type = 'patrol' AND aggregate_id = $1 AND payload->>'tag' = $2", [guardAgg, tag + '_guard_first']);
        expect(still.rows[0].c).toBe(1);
        await gc.query('ROLLBACK');
      } finally {
        gc.release();
      }
    } finally {
      if (c1) c1.release();
      if (c2) c2.release();
      await cleanupOutboxRows(ids, tag);
    }
    const leftover = await pool.query("SELECT COUNT(*)::int AS c FROM public.pg_sync_outbox WHERE payload->>'tag' = $1", [tag]);
    expect(leftover.rows[0].c).toBe(0);
  });

  test('Search-Before-Create fail-closed（search 超时不 create）→ 恢复后创建 + 重复投递幂等短路', async () => {
    await isolateOutboxQueue();
    const ctx = makeOutboxCtx();
    const { targetResolver } = ctx;
    const act = await seedActivityDirect(baseSeedEmpId, baseSeedUserId);
    await pool.query("INSERT INTO public.pg_sync_outbox (aggregate_type, aggregate_id, sync_revision, event_type) VALUES ('activity', $1, 1, 'upsert')", [act.id]);
    const mockFs = new MockFeishuClient();
    mockFs.failNext('searchRecords', new FeishuSyncError('simulated search timeout', { retryable: true }));
    const worker = createFeishuOutboxWorker({
      dbPool: pool, feishuClient: mockFs, targetResolver, resolveOutboxFields: passthroughTargetFields,
      allowedTargets: ctx.allowedTargets, envMode: 'test',
      leaseMs: 60000, maxAttempts: 10, baseBackoffMs: 60000, jitterMs: 0, random: () => 0,
    });

    const run1 = await worker.runOnce();
    expect(mockFs.countCreates()).toBe(0);
    const rAfterFail = await pool.query("SELECT status FROM public.pg_sync_outbox WHERE aggregate_type='activity' AND aggregate_id=$1 AND status='retry_wait'", [act.id]);
    expect(rAfterFail.rows.length).toBe(1);
    void run1;

    await pool.query("UPDATE public.pg_sync_outbox SET next_retry_at=now() WHERE aggregate_type='activity' AND aggregate_id=$1", [act.id]);
    await worker.runOnce();
    expect(mockFs.countCreates()).toBe(1);
    const obDone = await pool.query("SELECT status FROM public.pg_sync_outbox WHERE aggregate_type='activity' AND aggregate_id=$1 AND status='done'", [act.id]);
    expect(obDone.rows.length).toBe(1);
    const mapRow = await pool.query("SELECT feishu_record_id, sync_status FROM public.external_record_map WHERE biz_type='activity' AND pg_id=$1", [act.id]);
    expect(mapRow.rows[0].feishu_record_id).toBeTruthy();

    // 历史 done 不阻塞再投递，但同步幂等短路不重复写飞书
    await pool.query("INSERT INTO public.pg_sync_outbox (aggregate_type, aggregate_id, sync_revision, event_type) VALUES ('activity', $1, 1, 'upsert')", [act.id]);
    await worker.runOnce();
    expect(mockFs.countCreates()).toBe(1);
    expect(mockFs.calls.filter((c) => c.method === 'updateRecord').length).toBe(0);
  });

  test('远端 create 成功但本地落库前进程崩溃 → 重启重跑 Search 找回原 record_id，绝不重复建第二行', async () => {
    await isolateOutboxQueue();
    const ctx = makeOutboxCtx();
    const { targetResolver } = ctx;
    const act = await seedActivityDirect(baseSeedEmpId, baseSeedUserId);
    await pool.query("INSERT INTO public.pg_sync_outbox (aggregate_type, aggregate_id, sync_revision, event_type) VALUES ('activity', $1, 1, 'upsert')", [act.id]);
    const mockFs = new MockFeishuClient();
    let crashed = false;
    const worker1 = createFeishuOutboxWorker({
      dbPool: pool, feishuClient: mockFs, targetResolver, resolveOutboxFields: passthroughTargetFields,
      allowedTargets: ctx.allowedTargets, envMode: 'test',
      baseBackoffMs: 1000, jitterMs: 0, random: () => 0,
      hooks: {
        afterRemoteCreateBeforeCommit: async () => {
          if (!crashed) { crashed = true; throw new Error('SIMULATED_PROCESS_CRASH_AFTER_CREATE'); }
        },
      },
    });
    await worker1.runOnce();
    expect(crashed).toBe(true);
    expect(mockFs.records.size).toBe(1);
    const mapBefore = await pool.query('SELECT feishu_record_id FROM public.external_record_map WHERE biz_type=$1 AND pg_id=$2', ['activity', act.id]);
    if (mapBefore.rows.length) expect(mapBefore.rows[0].feishu_record_id).toBeNull();

    await pool.query("UPDATE public.pg_sync_outbox SET next_retry_at=now() WHERE aggregate_type='activity' AND aggregate_id=$1", [act.id]);
    const worker2 = createFeishuOutboxWorker({
      dbPool: pool, feishuClient: mockFs, targetResolver, resolveOutboxFields: passthroughTargetFields,
      allowedTargets: ctx.allowedTargets, envMode: 'test',
    });
    await worker2.runOnce();
    expect(mockFs.countCreates()).toBe(1);
    expect(mockFs.records.size).toBe(1);
    const mapAfter = await pool.query('SELECT feishu_record_id, sync_status FROM public.external_record_map WHERE biz_type=$1 AND pg_id=$2', ['activity', act.id]);
    expect(mapAfter.rows[0].feishu_record_id).toBeTruthy();
    expect(mapAfter.rows[0].sync_status).toBe('synced');
    // PG 正式业务数据完整保留
    expect((await pool.query('SELECT count(*) FROM public.training_activity_records WHERE id=$1', [act.id])).rows.length).toBe(1);
  });

  test('崩溃租约超时回收（reclaim_count 增加）与双 Worker 并发领取不重复处理', async () => {
    await isolateOutboxQueue();
    const leaseTableId = ('tbl_' + crypto.randomBytes(8).toString('hex')).slice(0, 32);
    const tag = RUN + '_lease';
    const rows = await allocateOutboxRowsDeterministic(tag, 8, 800000, 900000);
    const ids = rows.map((r) => Number(r.id));
    try {
      // 人为制造 1 条卡死 processing 租约
      await pool.query("UPDATE public.pg_sync_outbox SET status='processing', locked_by='crashed-worker', locked_at=now()-interval '10 minutes', attempts=1 WHERE id=$1", [ids[0]]);
      const mockFs = new MockFeishuClient();
      const makeWorker = (id) => createFeishuOutboxWorker({
        dbPool: pool, feishuClient: mockFs, workerId: id, leaseMs: 60000, batchSize: 20,
        targetResolver: async ({ event }) => {
          await new Promise((r) => setTimeout(r, 25));
          return { appToken: 'test_base_r03', tableId: leaseTableId, searchField: '幂等键', searchValue: 'PG:lease-' + event.aggregate_id, fields: { '幂等键': 'PG:lease-' + event.aggregate_id } };
        },
        resolveOutboxFields: passthroughTargetFields,
        allowedTargets: ['test_base_r03:' + leaseTableId], envMode: 'test',
      });
      const wSingle = makeWorker('wSingle');
      const claimed = await wSingle.claimBatch();
      expect(claimed.map((r) => Number(r.id))).toContain(ids[0]);
      const afterClaim = await pool.query('SELECT reclaim_count, locked_by FROM public.pg_sync_outbox WHERE id=$1', [ids[0]]);
      expect(Number(afterClaim.rows[0].reclaim_count)).toBe(1);
      expect(afterClaim.rows[0].locked_by).toBe('wSingle');
      // 释放本批回 pending（保留 reclaim_count），再测双 Worker 并发 runOnce 不重复写飞书
      await pool.query("UPDATE public.pg_sync_outbox SET status='pending', locked_by=NULL, locked_at=NULL, next_retry_at=now() WHERE payload->>'tag' = $1", [tag]);
      await Promise.all([makeWorker('wA').runOnce(), makeWorker('wB').runOnce()]);
      const after = await pool.query("SELECT id, status, reclaim_count FROM public.pg_sync_outbox WHERE payload->>'tag' = $1", [tag]);
      expect(after.rows.every((r) => r.status === 'done')).toBe(true);
    } finally {
      await cleanupOutboxRows(ids, tag);
    }
    const leftover = await pool.query("SELECT COUNT(*)::int AS c FROM public.pg_sync_outbox WHERE payload->>'tag' = $1", [tag]);
    expect(leftover.rows[0].c).toBe(0);
  });

  test('指数退避 → 死信 → 非管理员禁止重放（403）→ 管理员重放（写审计）→ 恢复成功；不可重试 4xx 立即死信且飞书失败不回滚业务', async () => {
    await isolateOutboxQueue();
    const ctx = makeOutboxCtx();
    const { targetResolver } = ctx;
    const act = await seedActivityDirect(baseSeedEmpId, baseSeedUserId);
    await pool.query("INSERT INTO public.pg_sync_outbox (aggregate_type, aggregate_id, sync_revision, event_type) VALUES ('activity', $1, 1, 'upsert')", [act.id]);
    const mockFs = new MockFeishuClient();
    mockFs.failNext('createRecord', new FeishuSyncError('feishu 429 rate limit', { retryable: true, httpStatus: 429 }));
    mockFs.failNext('createRecord', new FeishuSyncError('feishu 429 rate limit', { retryable: true, httpStatus: 429 }));
    mockFs.failNext('createRecord', new FeishuSyncError('feishu 429 rate limit', { retryable: true, httpStatus: 429 }));
    const worker = createFeishuOutboxWorker({
      dbPool: pool, feishuClient: mockFs, targetResolver, resolveOutboxFields: passthroughTargetFields, maxAttempts: 3,
      allowedTargets: ctx.allowedTargets, envMode: 'test',
      baseBackoffMs: 1000, maxBackoffMs: 300000, jitterMs: 0, random: () => 0,
    });
    await worker.runOnce();
    let row = (await pool.query("SELECT status, attempts, next_retry_at, now() AS now_ts FROM public.pg_sync_outbox WHERE aggregate_type='activity' AND aggregate_id=$1 AND status IN ('retry_wait','dead') ORDER BY id DESC LIMIT 1", [act.id])).rows[0];
    expect(row.status).toBe('retry_wait');
    const d1 = new Date(row.next_retry_at).getTime() - new Date(row.now_ts).getTime();
    expect(d1).toBeGreaterThan(500);

    await pool.query("UPDATE public.pg_sync_outbox SET next_retry_at=now() WHERE aggregate_type='activity' AND aggregate_id=$1 AND status='retry_wait'", [act.id]);
    await worker.runOnce();
    row = (await pool.query("SELECT status, attempts, next_retry_at, now() AS now_ts FROM public.pg_sync_outbox WHERE aggregate_type='activity' AND aggregate_id=$1 ORDER BY id DESC LIMIT 1", [act.id])).rows[0];
    expect(row.status).toBe('retry_wait');
    const d2 = new Date(row.next_retry_at).getTime() - new Date(row.now_ts).getTime();
    expect(d2).toBeGreaterThan(d1 + 500);

    await pool.query("UPDATE public.pg_sync_outbox SET next_retry_at=now() WHERE aggregate_type='activity' AND aggregate_id=$1 AND status='retry_wait'", [act.id]);
    await worker.runOnce();
    const deadRow = (await pool.query("SELECT id, status, attempts, last_error FROM public.pg_sync_outbox WHERE aggregate_type='activity' AND aggregate_id=$1 ORDER BY id DESC LIMIT 1", [act.id])).rows[0];
    expect(deadRow.status).toBe('dead');
    expect(deadRow.attempts).toBe(3);
    // 业务数据未受飞书失败影响
    expect((await pool.query('SELECT count(*)::int n FROM public.training_activity_records WHERE id=$1', [act.id])).rows[0].n).toBe(1);

    // 非管理员重放 403
    const empU = await makeEmployee('NM' + RUN.slice(0, 3), '普通网格');
    const normalU = await makeUser({ role: 'grid_inspector', employeeId: empU, usernamePrefix: 'nm' });
    const normalS = await bindViaApi(normalU.username, normalU.password, 'o_out_' + RUN + '_nm');
    await request(testApp).post('/api/admin/outbox/replay').set('Authorization', 'Bearer ' + normalS.accessToken).send({ ids: [Number(deadRow.id)] }).expect(403);

    // 管理员重放 200 + 审计
    const empAdmin = await makeEmployee('AD' + RUN.slice(0, 3), '管理员');
    const adminU = await makeUser({ role: 'admin', employeeId: empAdmin, usernamePrefix: 'adm' });
    const adminS = await bindViaApi(adminU.username, adminU.password, 'o_out_' + RUN + '_adm');
    const rep = await request(testApp).post('/api/admin/outbox/replay').set('Authorization', 'Bearer ' + adminS.accessToken).send({ ids: [Number(deadRow.id)] });
    expect(rep.status).toBe(200);
    expect(rep.body.data.replayed).toBe(1);
    expect((await pool.query('SELECT status, attempts FROM public.pg_sync_outbox WHERE id=$1', [deadRow.id])).rows[0].status).toBe('pending');

    // 重放后 mock 恢复成功 → done
    await worker.runOnce();
    const afterReplayRow = (await pool.query('SELECT status, last_error FROM public.pg_sync_outbox WHERE id=$1', [deadRow.id])).rows[0];
    expect(afterReplayRow.last_error || 'no_error_after_done').toBe('no_error_after_done');
    expect(afterReplayRow.status).toBe('done');

    // 不可重试 4xx 立即 dead
    const act2 = await seedActivityDirect(baseSeedEmpId, baseSeedUserId);
    await pool.query("INSERT INTO public.pg_sync_outbox (aggregate_type, aggregate_id, sync_revision, event_type) VALUES ('activity', $1, 1, 'upsert')", [act2.id]);
    mockFs.failNext('createRecord', new FeishuSyncError('field option not found', { retryable: false, httpStatus: 400 }));
    await worker.runOnce();
    expect((await pool.query("SELECT status FROM public.pg_sync_outbox WHERE aggregate_type='activity' AND aggregate_id=$1", [act2.id])).rows[0].status).toBe('dead');
  });
});
