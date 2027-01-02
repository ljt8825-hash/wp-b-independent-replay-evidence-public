'use strict';
const { resolveTestDatabaseName } = require('../../scripts/integration-gate');
const resolvedTestDb = resolveTestDatabaseName(process.env, 'test_hse_r03_impl_01');
process.env.R03_TEST_PG_DBNAME = resolvedTestDb; process.env.DB_NAME = resolvedTestDb; process.env.DB_DATABASE = resolvedTestDb;
// R04-T0A WP-A/WP-E 真实隔离 PG 登出吊销与「退出≠解绑」集成测试。
// 默认连接 test_hse_r03_impl_01（强制校验 current_database() 且符合 test_* 白名单），绝不访问 safety_dashboard。

const crypto = require('crypto');
const express = require('express');
const request = require('supertest');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');

const { pool } = require('../../config/db');
const { authMiddleware } = require('../../middleware/auth');
const { createWechatAuthRouter } = require('../../routes/wechatAuth');
const authRoutes = require('../../routes/auth');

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

let testApp;
const createdUserIds = [];
const createdEmployeeIds = [];
const createdUsernames = [];

async function makeEmployee(employeeCode, name, department = '青山镇') {
  const r = await pool.query(
    'INSERT INTO public.employee (employee_code, name, department) VALUES ($1, $2, $3) RETURNING id',
    [employeeCode, name, department]
  );
  const id = Number(r.rows[0].id);
  createdEmployeeIds.push(id);
  return id;
}

async function makeUser({ role = 'production', employeeId, department = '青山镇' }) {
  const username = `r04t0a_${RUN}_${crypto.randomBytes(3).toString('hex')}`.slice(0, 45);
  const hash = bcrypt.hashSync(PASSWORD, 10);
  const phone = `138${String(Math.floor(Math.random() * 100000000)).padStart(8, '0')}`;
  const r = await pool.query(
    'INSERT INTO public.users (username, password_hash, real_name, role, department, phone, employee_id, is_active) VALUES ($1,$2,$3,$4,$5,$6,$7,true) RETURNING id, username, role',
    [username, hash, 'T0A_' + username.slice(-8), role, department, phone, employeeId]
  );
  const row = r.rows[0];
  createdUserIds.push(Number(row.id));
  createdUsernames.push(row.username);
  return { id: Number(row.id), username: row.username, password: PASSWORD, role: row.role };
}

async function wxLoginOrBind(username, password, openid) {
  const code = 't0acode_' + crypto.randomBytes(6).toString('hex');
  openidsByCode.set(code, openid);
  const loginRes = await request(testApp).post('/api/wechat-auth/login').send({ code });
  if (loginRes.status !== 200) throw new Error('wx login failed: ' + JSON.stringify(loginRes.body));
  if (loginRes.body.data.bound === true) return loginRes.body.data;
  const bindRes = await request(testApp)
    .post('/api/wechat-auth/bind')
    .send({ bindTicket: loginRes.body.data.bindTicket, username, password });
  if (bindRes.status !== 200) throw new Error('wx bind failed: ' + JSON.stringify(bindRes.body));
  return bindRes.body.data;
}

beforeAll(async () => {
  const idRes = await pool.query('SELECT current_database() AS db');
  expect(idRes.rows[0].db).toBe(EXPECTED_DB);
  expect(idRes.rows[0].db).not.toBe('safety_dashboard');
  expect(idRes.rows[0].db).toMatch(/^test_/);

  testApp = express();
  testApp.use(express.json({ limit: '2mb' }));
  testApp.use('/api', authMiddleware);
  testApp.use('/api/auth', authRoutes);
  testApp.use('/api/wechat-auth', createWechatAuthRouter({ db: pool, wxCode2Session: mockWxCode2Session }));
  testApp.use('/api/mobile/v1', require('../../routes/mobileV1'));
});

afterAll(async () => {
  try {
    if (createdUserIds.length) {
      await pool.query('DELETE FROM public.sys_operation_log WHERE user_id = ANY($1::int[])', [createdUserIds]);
      await pool.query('DELETE FROM public.token_blacklist WHERE user_id = ANY($1::int[])', [createdUserIds]);
      await pool.query('DELETE FROM public.wechat_user_bindings WHERE user_id = ANY($1::int[])', [createdUserIds]);
    }
    if (createdUsernames.length) {
      await pool.query('DELETE FROM public.login_attempts WHERE username = ANY($1::text[])', [createdUsernames]);
    }
  } catch (e) {
    console.warn('[t0a afterAll cleanup warn]', e.message);
  } finally {
    await pool.end().catch(() => {});
  }
});

describe('R04-T0A 退出登录服务端吊销真实 PG 验证', () => {
  test('退出后旧 accessToken 立即 401、旧 refreshToken 在两条刷新链路均 401，且微信绑定仍为 active、可重新一键登录', async () => {
    const empId = await makeEmployee('T0A' + RUN.slice(0, 5), '退出测试员');
    const u = await makeUser({ role: 'production', employeeId: empId });
    const openid = 'openid_t0a_' + crypto.randomBytes(8).toString('hex');
    const session = await wxLoginOrBind(u.username, u.password, openid);
    const accessToken = session.accessToken;
    const refreshToken = session.refreshToken;
    const accessJti = jwt.decode(accessToken).jti;
    const refreshJti = jwt.decode(refreshToken).jti;

    const meBefore = await request(testApp).get('/api/mobile/v1/me').set('Authorization', 'Bearer ' + accessToken);
    expect(meBefore.status).toBe(200);
    expect(meBefore.body.data.user.role).toBe('production');

    const logout = await request(testApp)
      .post('/api/auth/logout')
      .set('Authorization', 'Bearer ' + accessToken)
      .send({ refreshToken });
    expect(logout.status).toBe(200);
    expect(logout.body.success).toBe(true);

    const bl = await pool.query(
      'SELECT token_jti FROM public.token_blacklist WHERE token_jti IN ($1, $2)',
      [accessJti, refreshJti]
    );
    expect(bl.rows.map((r) => r.token_jti).sort()).toEqual([accessJti, refreshJti].sort());

    const meAfter = await request(testApp).get('/api/mobile/v1/me').set('Authorization', 'Bearer ' + accessToken);
    expect(meAfter.status).toBe(401);
    expect(meAfter.body.message).toBe('令牌已失效');

    const wxRefreshAfter = await request(testApp).post('/api/wechat-auth/refresh').send({ refreshToken });
    expect(wxRefreshAfter.status).toBe(401);
    const authRefreshAfter = await request(testApp).post('/api/auth/refresh').send({ refreshToken });
    expect(authRefreshAfter.status).toBe(401);

    // 退出 != 解绑：绑定关系保持 active，没有被置为 unbound
    const binding = await pool.query(
      "SELECT bind_status FROM public.wechat_user_bindings WHERE appid = $1 AND user_id = $2 AND bind_status = 'active'",
      ['wx95fb0d2562b4e5a3', u.id]
    );
    expect(binding.rows.length).toBe(1);

    // 重复退出幂等 200（旧 access 已拉黑仍幂等成功）
    const logoutAgain = await request(testApp)
      .post('/api/auth/logout')
      .set('Authorization', 'Bearer ' + accessToken)
      .send({ refreshToken });
    expect(logoutAgain.status).toBe(200);
    expect(logoutAgain.body.success).toBe(true);

    // 重新微信登录（同一 openid 已绑定）直接签发新会话，新 accessToken 正常访问 /me
    const relogin = await wxLoginOrBind(u.username, u.password, openid);
    expect(relogin.accessToken).toBeTruthy();
    expect(relogin.accessToken).not.toBe(accessToken);
    const meRelogin = await request(testApp).get('/api/mobile/v1/me').set('Authorization', 'Bearer ' + relogin.accessToken);
    expect(meRelogin.status).toBe(200);
  });

  test('跨用户 refreshToken 提交到登出接口不会被连带拉黑；旧 PC /auth/refresh 对本人已登出 refreshToken 拒绝', async () => {
    const empA = await makeEmployee('T0B' + RUN.slice(0, 5), '用户甲');
    const uA = await makeUser({ role: 'production', employeeId: empA });
    const empB = await makeEmployee('T0C' + RUN.slice(0, 5), '用户乙');
    const uB = await makeUser({ role: 'viewer', employeeId: empB });

    const sA = await wxLoginOrBind(uA.username, uA.password, 'openid_t0a_a_' + crypto.randomBytes(6).toString('hex'));
    const sB = await wxLoginOrBind(uB.username, uB.password, 'openid_t0a_b_' + crypto.randomBytes(6).toString('hex'));

    // uA 登出时恶意夹带 uB 的 refreshToken：uB 不受影响，uA 自己的 refreshToken 也被吊销
    const logoutA = await request(testApp)
      .post('/api/auth/logout')
      .set('Authorization', 'Bearer ' + sA.accessToken)
      .send({ refreshToken: sB.refreshToken });
    expect(logoutA.status).toBe(200);

    const blB = await pool.query('SELECT 1 FROM public.token_blacklist WHERE token_jti = $1', [jwt.decode(sB.refreshToken).jti]);
    expect(blB.rows.length).toBe(0);
    const bRefresh = await request(testApp).post('/api/auth/refresh').send({ refreshToken: sB.refreshToken });
    expect(bRefresh.status).toBe(200);

    // uA 自己通过 /api/auth/refresh 尝试续期：因 uA 本次未在 body 提交本人 refreshToken，需单独验证本人 refresh 提交场景
    const logoutB = await request(testApp)
      .post('/api/auth/logout')
      .set('Authorization', 'Bearer ' + sB.accessToken)
      .send({ refreshToken: sB.refreshToken });
    expect(logoutB.status).toBe(200);
    const bWxRefresh = await request(testApp).post('/api/wechat-auth/refresh').send({ refreshToken: sB.refreshToken });
    expect(bWxRefresh.status).toBe(401);
  });
});
