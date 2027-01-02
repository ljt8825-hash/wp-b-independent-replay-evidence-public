'use strict';
const { resolveTestDatabaseName } = require('../../scripts/integration-gate');
const resolvedTestDb = resolveTestDatabaseName(process.env, 'test_hse_r03_impl_01');
process.env.R03_TEST_PG_DBNAME = resolvedTestDb; process.env.DB_NAME = resolvedTestDb; process.env.DB_DATABASE = resolvedTestDb;
// HSE-R03-CLOSURE-01 真实测试 PostgreSQL 集成测试（WP-B / WP-C / WP-D 闭环）。
// 仅连接 test_* 隔离测试库（默认 test_hse_r03_impl_01，env 可参数化），拒绝 safety_dashboard。

const fs = require('fs');
const path = require('path');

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
const { MockFeishuClient, FeishuSyncError, PROD_FEISHU_TARGETS } = require('../../services/feishuSyncClient');
const { createFeishuOutboxWorker } = require('../../workers/feishuOutboxWorker');
const { createOutboxMappingAssembly } = require('../../services/outboxMappingAssembly');

// 测试夹具显式 schema（替代已删除的默认裸拼装，非生产字段口径）
const closureFixtureMappingResolver = createOutboxMappingAssembly({
  schemaConfig: {
    schemas: {
      activity: {
        aggregateType: 'activity',
        fields: [
          { target: '幂等键', source: 'biz_uuid', type: 'text', valuePrefix: 'PG:' },
          { target: '所属乡镇', source: 'town', type: 'text' },
        ],
      },
    },
  },
}).resolveOutboxFields;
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
let testApp;
const createdUserIds = [];
const createdUsernames = [];
const createdEmployeeIds = [];
const createdActivityIds = [];

function auth(token) {
  return (req) => req.set('Authorization', 'Bearer ' + token);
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

async function makeUser({ role = 'township_manager', employeeId, department = '青山镇片区', phone = null, prefix = 'cl' }) {
  const username = `${prefix}_${RUN}_${crypto.randomBytes(3).toString('hex')}`.slice(0, 45);
  const hash = bcrypt.hashSync(PASSWORD, 10);
  const p = phone || `138${String(Math.floor(Math.random() * 100000000)).padStart(8, '0')}`;
  const r = await pool.query(
    'INSERT INTO public.users (username, password_hash, real_name, role, department, phone, employee_id, is_active) VALUES ($1,$2,$3,$4,$5,$6,$7,true) RETURNING id, username',
    [username, hash, '闭环' + username.slice(0, 5), role, department, p, employeeId]
  );
  const row = r.rows[0];
  createdUserIds.push(Number(row.id));
  createdUsernames.push(row.username);
  return { id: Number(row.id), username: row.username, password: PASSWORD, role, department, employeeId, phone: p };
}

async function bindViaApi(username, password, openid) {
  const code = 'clcode_' + crypto.randomBytes(6).toString('hex');
  openidsByCode.set(code, openid);
  const loginRes = await request(testApp).post('/api/wechat-auth/login').send({ code });
  if (loginRes.status !== 200) throw new Error('wx login failed: ' + loginRes.status + ' ' + JSON.stringify(loginRes.body));
  if (loginRes.body.data.bound === true) return loginRes.body.data;
  const bindRes = await request(testApp).post('/api/wechat-auth/bind').send({ bindTicket: loginRes.body.data.bindTicket, username, password });
  if (bindRes.status !== 200) throw new Error('wx bind failed: ' + bindRes.status + ' ' + JSON.stringify(bindRes.body));
  return bindRes.body.data;
}

async function uploadOwnJpg(token, slot = 'scene') {
  const JPG = Buffer.concat([Buffer.from('ffd8ffe0', 'hex'), crypto.randomBytes(200)]);
  const res = await request(testApp)
    .post('/api/mobile/v1/attachments')
    .set('Authorization', 'Bearer ' + token)
    .field('slot', slot)
    .attach('file', JPG, { filename: 'closure-' + Date.now() + '.jpg', contentType: 'image/jpeg' });
  expect(res.status).toBe(201);
  return res.body.data;
}

async function parkForeignOutbox() {
  // 每个用例串行执行且随后的 worker 只应消费本用例新投递的事件，故将队列中全部未完结行挂起为 done
  await pool.query(
    "UPDATE public.pg_sync_outbox SET status='done', processed_at=now(), locked_at=NULL, locked_by=NULL, last_error='parked_by_closure_suite' WHERE status IN ('pending','processing','retry_wait')"
  );
}

beforeAll(async () => {
  const idRes = await pool.query('SELECT current_database() AS db, current_user AS usr, inet_server_addr()::text AS ip, version() AS ver');
  expect(idRes.rows[0].db).toBe(EXPECTED_DB);
  expect(idRes.rows[0].db).not.toBe('safety_dashboard');
  expect(idRes.rows[0].db).toMatch(/^test_/);
  console.log('[CLOSURE TEST PG IDENTITY]', JSON.stringify({ database: idRes.rows[0].db, user: idRes.rows[0].usr, serverAddr: idRes.rows[0].ip, version: idRes.rows[0].ver.split(' on ')[0] }));

  mockStorage = new MockAttachmentStorage({ bucket: 'r03-closure-private-bucket' });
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
    if (createdUsernames.length) {
      await pool.query('DELETE FROM public.login_attempts WHERE username = ANY($1::text[])', [createdUsernames]);
    }
    if (createdActivityIds.length) {
      await pool.query("DELETE FROM public.pg_sync_outbox WHERE aggregate_type='activity' AND aggregate_id = ANY($1::bigint[])", [createdActivityIds]);
      await pool.query("DELETE FROM public.external_record_map WHERE biz_type='activity' AND pg_id = ANY($1::bigint[])", [createdActivityIds]);
      await pool.query('DELETE FROM public.biz_attachments WHERE biz_type=$1 AND biz_id = ANY($2::bigint[])', ['training_activity', createdActivityIds]);
      await pool.query('DELETE FROM public.training_activity_records WHERE id = ANY($1::bigint[])', [createdActivityIds]);
    }
    if (createdUserIds.length) {
      await pool.query('DELETE FROM public.sys_operation_log WHERE user_id = ANY($1::int[])', [createdUserIds]);
      await pool.query('DELETE FROM public.token_blacklist WHERE user_id = ANY($1::int[])', [createdUserIds]);
      await pool.query('DELETE FROM public.wechat_user_bindings WHERE user_id = ANY($1::int[])', [createdUserIds]);
      await pool.query('DELETE FROM public.biz_attachments WHERE uploader_user_id = ANY($1::int[])', [createdUserIds]);
      await pool.query('DELETE FROM public.users WHERE id = ANY($1::int[])', [createdUserIds]);
    }
    await pool.query("DELETE FROM public.sys_operation_log WHERE user_id=0 AND action='outbox_target_missing' AND created_at > now() - interval '30 minutes' AND description LIKE $1", ['%CLOSURE%']);
    if (createdEmployeeIds.length) {
      await pool.query('DELETE FROM public.employee WHERE id = ANY($1::bigint[])', [createdEmployeeIds]);
    }
  } catch (e) {
    console.warn('[closure afterAll cleanup warn]', e.message);
  } finally {
    await pool.end().catch(() => {});
  }
});

describe('WP-B 真实 PG：微信绑定与移动端认证闭环', () => {
  test('未绑定微信的 Vben PC 真实 JWT 不得访问 /api/mobile/v1 任何接口，但 PC 登录本身正常', async () => {
    const empId = await makeEmployee('CVB' + RUN.slice(0, 3), '未绑定PC用户');
    const u = await makeUser({ role: 'township_manager', employeeId: empId, department: '青山镇片区', prefix: 'novb' });
    const pcLogin = await request(fullApp).post('/api/auth/login').send({ username: u.username, password: u.password });
    expect(pcLogin.status).toBe(200);
    const token = pcLogin.body.data.accessToken;
    expect(token).toBeTruthy();

    await request(testApp).get('/api/mobile/v1/me').set('Authorization', 'Bearer ' + token).expect(401);
    await request(testApp).get('/api/mobile/v1/menus').set('Authorization', 'Bearer ' + token).expect(401);
    const rAct = await request(testApp).post('/api/mobile/v1/activities').set('Authorization', 'Bearer ' + token).send({ activityKind: 'daily_training', stateCode: 'uploaded', month: '2026-12', town: '青山镇' });
    expect(rAct.status).toBe(401);
    expect(rAct.body.errorCode).toBe('WECHAT_BINDING_REQUIRED');
    await request(testApp).post('/api/mobile/v1/attachments').set('Authorization', 'Bearer ' + token).expect(401);
  });

  test('管理员解绑（不拉黑 jti）+ 跨秒重绑：旧 access/refresh 均拒，新 token 可用，解绑/重绑审计齐全', async () => {
    const empId = await makeEmployee('CAD' + RUN.slice(0, 3), '被解绑员工');
    const u = await makeUser({ role: 'grid_inspector', employeeId: empId, department: '青山镇片区', prefix: 'adunb' });
    const openid = 'o_closure_adunb_' + RUN;
    const s1 = await bindViaApi(u.username, u.password, openid);
    await request(testApp).get('/api/mobile/v1/me').set('Authorization', 'Bearer ' + s1.accessToken).expect(200);

    const eAdm = await makeEmployee('ADM' + RUN.slice(0, 3), '管理员A');
    const uAdm = await makeUser({ role: 'admin', employeeId: eAdm, department: '青山镇片区', prefix: 'adma' });
    const sAdm = await bindViaApi(uAdm.username, uAdm.password, 'o_closure_adma_' + RUN);

    await pool.query('SELECT pg_sleep(1.1)');
    const un = await request(testApp).post('/api/wechat-auth/admin/unbind').set('Authorization', 'Bearer ' + sAdm.accessToken).send({ userId: u.id, reason: 'CLOSURE测试管理员解绑' });
    expect(un.status).toBe(200);

    // 解绑后立即旧 token 拒绝
    await request(testApp).get('/api/mobile/v1/me').set('Authorization', 'Bearer ' + s1.accessToken).expect(401);

    // 重绑（确保跨秒）
    await pool.query('SELECT pg_sleep(1.1)');
    const s2 = await bindViaApi(u.username, u.password, openid);
    expect(s2.bound).toBe(true);
    const boundRow = (await pool.query('SELECT bind_status, bound_at, session_invalid_before FROM public.wechat_user_bindings WHERE user_id=$1 AND appid=$2 AND bind_status=$3', [u.id, APPID, 'active'])).rows[0];
    expect(boundRow.session_invalid_before).toBeNull();

    const oldMe = await request(testApp).get('/api/mobile/v1/me').set('Authorization', 'Bearer ' + s1.accessToken);
    expect(oldMe.status).toBe(401);
    expect(oldMe.body.errorCode).toBe('WECHAT_TOKEN_BEFORE_BINDING');
    const oldRf = await request(testApp).post('/api/wechat-auth/refresh').send({ refreshToken: s1.refreshToken });
    expect(oldRf.status).toBe(401);
    expect(oldRf.body.errorCode).toBe('WECHAT_TOKEN_BEFORE_BINDING');
    expect(oldRf.body.data).toBeNull();

    await request(testApp).get('/api/mobile/v1/me').set('Authorization', 'Bearer ' + s2.accessToken).expect(200);
    const newRf = await request(testApp).post('/api/wechat-auth/refresh').send({ refreshToken: s2.refreshToken });
    expect(newRf.status).toBe(200);
    expect(newRf.body.data.accessToken).toBeTruthy();

    const audits = await pool.query("SELECT action FROM public.sys_operation_log WHERE action IN ('wechat_admin_unbind','wechat_rebind') AND (detail->>'targetUserId'=$1 OR user_id=$2)", [String(u.id), u.id]);
    const actions = audits.rows.map((r) => r.action);
    expect(actions).toContain('wechat_admin_unbind');
    expect(actions).toContain('wechat_rebind');
  });

  test('账号锁定实时生效：/mobile/v1、/login、/refresh 三端均 423，清理失败记录后恢复', async () => {
    const empId = await makeEmployee('CLK' + RUN.slice(0, 3), '锁定员工');
    const u = await makeUser({ role: 'grid_inspector', employeeId: empId, department: '青山镇片区', prefix: 'lock' });
    const openid = 'o_closure_lock_' + RUN;
    const s = await bindViaApi(u.username, u.password, openid);
    await request(testApp).get('/api/mobile/v1/me').set('Authorization', 'Bearer ' + s.accessToken).expect(200);

    for (let i = 0; i < 5; i++) {
      await pool.query('INSERT INTO public.login_attempts (username, ip_address, success, attempt_time) VALUES ($1, $2, false, NOW())', [u.username, '127.0.0.1']);
    }
    const meLocked = await request(testApp).get('/api/mobile/v1/me').set('Authorization', 'Bearer ' + s.accessToken);
    expect(meLocked.status).toBe(423);
    expect(meLocked.body.errorCode).toBe('ACCOUNT_LOCKED');

    const code = 'cllock_' + crypto.randomBytes(5).toString('hex');
    openidsByCode.set(code, openid);
    const loginLocked = await request(testApp).post('/api/wechat-auth/login').send({ code });
    expect(loginLocked.status).toBe(423);
    expect(loginLocked.body.errorCode).toBe('ACCOUNT_LOCKED');

    const rfLocked = await request(testApp).post('/api/wechat-auth/refresh').send({ refreshToken: s.refreshToken });
    expect(rfLocked.status).toBe(423);
    expect(rfLocked.body.errorCode).toBe('ACCOUNT_LOCKED');

    await pool.query('DELETE FROM public.login_attempts WHERE username=$1', [u.username]);
    await request(testApp).get('/api/mobile/v1/me').set('Authorization', 'Bearer ' + s.accessToken).expect(200);
  });

  test('员工停用/软删与 /refresh 员工不一致 409 审计真实落库，恢复后正常', async () => {
    const empId = await makeEmployee('CE1' + RUN.slice(0, 3), '状态员工');
    const emp2 = await makeEmployee('CE2' + RUN.slice(0, 3), '另一员工');
    const u = await makeUser({ role: 'grid_inspector', employeeId: empId, department: '青山镇片区', prefix: 'state' });
    const s = await bindViaApi(u.username, u.password, 'o_closure_state_' + RUN);

    await pool.query('UPDATE public.users SET employee_id=$1 WHERE id=$2', [emp2, u.id]);
    const rfMismatch = await request(testApp).post('/api/wechat-auth/refresh').send({ refreshToken: s.refreshToken });
    expect(rfMismatch.status).toBe(409);
    expect(rfMismatch.body.errorCode).toBe('EMPLOYEE_MISMATCH');
    const mismatchAudit = await pool.query("SELECT module, status_code FROM public.sys_operation_log WHERE action='wechat_refresh_employee_mismatch' AND user_id=$1", [u.id]);
    expect(mismatchAudit.rows.length).toBeGreaterThanOrEqual(1);
    expect(mismatchAudit.rows[0].module).toBeTruthy();
    await pool.query('UPDATE public.users SET employee_id=$1 WHERE id=$2', [empId, u.id]);

    await pool.query('UPDATE public.users SET is_active=false WHERE id=$1', [u.id]);
    await request(testApp).get('/api/mobile/v1/me').set('Authorization', 'Bearer ' + s.accessToken).expect(403);
    await request(testApp).post('/api/wechat-auth/refresh').send({ refreshToken: s.refreshToken }).expect(403);
    await pool.query('UPDATE public.users SET is_active=true WHERE id=$1', [u.id]);

    await pool.query('UPDATE public.employee SET is_deleted=true WHERE id=$1', [empId]);
    await request(testApp).get('/api/mobile/v1/me').set('Authorization', 'Bearer ' + s.accessToken).expect(409);
    await request(testApp).post('/api/wechat-auth/refresh').send({ refreshToken: s.refreshToken }).expect(409);
    await pool.query('UPDATE public.employee SET is_deleted=false WHERE id=$1', [empId]);
    await request(testApp).get('/api/mobile/v1/me').set('Authorization', 'Bearer ' + s.accessToken).expect(200);
  });
});

describe('WP-C 真实 PG：活动提交真实性与幂等安全闭环', () => {
  test('普通乡镇角色伪造跨乡镇 town 403 零写入；省略 town 自动取服务端部门换算乡镇', async () => {
    const empId = await makeEmployee('CT1' + RUN.slice(0, 3), '青山主管');
    const u = await makeUser({ role: 'township_manager', employeeId: empId, department: '青山镇片区', prefix: 'ctown' });
    const s = await bindViaApi(u.username, u.password, 'o_closure_town_' + RUN);

    const beforeA = (await pool.query('SELECT count(*)::int n FROM public.training_activity_records')).rows[0].n;
    const beforeO = (await pool.query('SELECT count(*)::int n FROM public.pg_sync_outbox')).rows[0].n;
    const forged = await request(testApp).post('/api/mobile/v1/activities').set('Authorization', 'Bearer ' + s.accessToken).send({
      activityKind: 'daily_training', stateCode: 'uploaded', month: '2026-12', town: '外山县镇', clientRequestId: crypto.randomUUID(),
    });
    expect(forged.status).toBe(403);
    expect(forged.body.errorCode).toBe('TOWN_SCOPE_FORBIDDEN');
    expect((await pool.query('SELECT count(*)::int n FROM public.training_activity_records')).rows[0].n).toBe(beforeA);
    expect((await pool.query('SELECT count(*)::int n FROM public.pg_sync_outbox')).rows[0].n).toBe(beforeO);

    const ok = await request(testApp).post('/api/mobile/v1/activities').set('Authorization', 'Bearer ' + s.accessToken).send({
      activityKind: 'daily_training', stateCode: 'uploaded', month: '2026-12', clientRequestId: crypto.randomUUID(),
    });
    expect(ok.status).toBe(201);
    createdActivityIds.push(Number(ok.body.data.id));
    const row = (await pool.query('SELECT town, submitter_dept, submitter_user_id FROM public.training_activity_records WHERE id=$1', [ok.body.data.id])).rows[0];
    expect(row.town).toBe('青山镇');
    expect(row.submitter_dept).toBe('青山镇片区');
    expect(Number(row.submitter_user_id)).toBe(u.id);
  });

  test('伪造部门与伪造提交人 HTTP 全部 403，零业务与零 Outbox 写入', async () => {
    const e1 = await makeEmployee('CD1' + RUN.slice(0, 3), '本人');
    const e2 = await makeEmployee('CD2' + RUN.slice(0, 3), '他人');
    const u = await makeUser({ role: 'township_manager', employeeId: e1, department: '青山镇片区', prefix: 'cdept' });
    const u2 = await makeUser({ role: 'township_manager', employeeId: e2, department: '青山镇片区', prefix: 'cother' });
    const s = await bindViaApi(u.username, u.password, 'o_closure_dept_' + RUN);

    const badBodies = [
      { submitterDept: '伪造部门' },
      { submitterUserId: u2.id },
      { submitterEmployeeId: e2 },
      { employeeId: e2 },
      { userId: u2.id },
      { submitterName: '冒充他人' },
    ];
    const before = (await pool.query('SELECT count(*)::int n FROM public.training_activity_records')).rows[0].n;
    for (const extra of badBodies) {
      const res = await request(testApp).post('/api/mobile/v1/activities').set('Authorization', 'Bearer ' + s.accessToken).send({
        activityKind: 'daily_training', stateCode: 'uploaded', month: '2026-12', clientRequestId: crypto.randomUUID(), ...extra,
      });
      expect(res.status).toBe(403);
      expect(res.body.errorCode).toBe(extra.submitterDept ? 'SUBMITTER_DEPT_FORBIDDEN' : 'FORGED_SUBMITTER_IDENTITY');
    }
    expect((await pool.query('SELECT count(*)::int n FROM public.training_activity_records')).rows[0].n).toBe(before);
  });

  test('跨用户幂等键 409 不泄露他人字段；同用户重放与并发只产生 1 行业务与 1 条 Outbox', async () => {
    const eA = await makeEmployee('CIA' + RUN.slice(0, 3), '用户A');
    const eB = await makeEmployee('CIB' + RUN.slice(0, 3), '用户B');
    const uA = await makeUser({ role: 'township_manager', employeeId: eA, department: '青山镇片区', prefix: 'idma' });
    const uB = await makeUser({ role: 'township_manager', employeeId: eB, department: '青山镇片区', prefix: 'idmb' });
    const sA = await bindViaApi(uA.username, uA.password, 'o_closure_ida_' + RUN);
    const sB = await bindViaApi(uB.username, uB.password, 'o_closure_idb_' + RUN);

    const attA = await uploadOwnJpg(sA.accessToken, 'scene');
    const reqId = crypto.randomUUID();
    const first = await request(testApp).post('/api/mobile/v1/activities').set('Authorization', 'Bearer ' + sA.accessToken).send({
      activityKind: 'daily_training', stateCode: 'uploaded', month: '2026-12', town: '青山镇',
      clientRequestId: reqId, attachments: { scene: [attA.attachmentId] },
    });
    expect(first.status).toBe(201);
    const actId = Number(first.body.data.id);
    createdActivityIds.push(actId);
    const aUuid = first.body.data.bizUuid;
    const aNo = first.body.data.recordNo;

    // 用户 B 用相同 clientRequestId 且用 B 自己的附件
    const attB = await uploadOwnJpg(sB.accessToken, 'scene');
    const steal = await request(testApp).post('/api/mobile/v1/activities').set('Authorization', 'Bearer ' + sB.accessToken).send({
      activityKind: 'daily_training', stateCode: 'uploaded', month: '2026-12', town: '青山镇',
      clientRequestId: reqId, attachments: { scene: [attB.attachmentId] },
    });
    expect(steal.status).toBe(409);
    const stealText = JSON.stringify(steal.body);
    expect(stealText).not.toContain(String(aUuid));
    expect(stealText).not.toContain(String(aNo));
    expect(steal.body.data).toBeNull();
    // B 的附件未被绑走仍为 staging
    expect((await pool.query('SELECT status FROM public.biz_attachments WHERE id=$1', [attB.attachmentId])).rows[0].status).toBe('staging');

    // A 自己串行重放
    const replay = await request(testApp).post('/api/mobile/v1/activities').set('Authorization', 'Bearer ' + sA.accessToken).send({
      activityKind: 'daily_training', stateCode: 'uploaded', month: '2026-12', town: '青山镇', clientRequestId: reqId,
      attachments: { scene: [attA.attachmentId] },
    });
    expect(replay.status).toBe(201);
    expect(Number(replay.body.data.id)).toBe(actId);
    expect(replay.body.data.idempotentReplay).toBe(true);

    // A 6 路并发争抢同一幂等键
    const sharedKey = crypto.randomUUID();
    const raceRes = await Promise.all(
      Array.from({ length: 6 }, () =>
        request(testApp).post('/api/mobile/v1/activities').set('Authorization', 'Bearer ' + sA.accessToken).send({
          activityKind: 'daily_training', stateCode: 'uploaded', month: '2026-12', town: '青山镇', clientRequestId: sharedKey,
        })
      )
    );
    for (const r of raceRes) expect(r.status).toBe(201);
    const nonReplayCount = raceRes.filter((r) => r.body.data.idempotentReplay === false).length;
    expect(nonReplayCount).toBe(1);
    const distinctIds = new Set(raceRes.map((r) => Number(r.body.data.id)));
    expect(distinctIds.size).toBe(1);
    const raceId = Number(raceRes[0].body.data.id);
    createdActivityIds.push(raceId);

    const cntRows = await pool.query('SELECT count(*)::int n FROM public.training_activity_records WHERE client_request_id = ANY($1::text[])', [[reqId, sharedKey]]);
    expect(cntRows.rows[0].n).toBe(2);
    const cntOutbox = await pool.query("SELECT count(*)::int n FROM public.pg_sync_outbox WHERE aggregate_type='activity' AND aggregate_id IN ($1,$2)", [actId, raceId]);
    expect(cntOutbox.rows[0].n).toBe(2);
  });

  test('附件跨用户绑定整事务回滚 + subject 快照以 DB 为准 + 非全局跨乡镇入职拒绝', async () => {
    const eA = await makeEmployee('CSA' + RUN.slice(0, 3), '甲员工');
    const eB = await makeEmployee('CSB' + RUN.slice(0, 3), '乙员工');
    const eSub = await makeEmployee('CSS' + RUN.slice(0, 3), '受训真名', '青山镇片区');
    const eSubOut = await makeEmployee('CSO' + RUN.slice(0, 3), '外镇受训', '外坪乡片区');
    const uA = await makeUser({ role: 'township_manager', employeeId: eA, department: '青山镇片区', prefix: 'csua' });
    const uB = await makeUser({ role: 'township_manager', employeeId: eB, department: '青山镇片区', prefix: 'csub' });
    const sA = await bindViaApi(uA.username, uA.password, 'o_closure_csa_' + RUN);
    const sB = await bindViaApi(uB.username, uB.password, 'o_closure_csb_' + RUN);

    const attB = await uploadOwnJpg(sB.accessToken, 'scene');
    const steal = await request(testApp).post('/api/mobile/v1/activities').set('Authorization', 'Bearer ' + sA.accessToken).send({
      activityKind: 'daily_training', stateCode: 'uploaded', month: '2026-12', town: '青山镇',
      clientRequestId: crypto.randomUUID(), attachments: { scene: [attB.attachmentId] },
    });
    expect(steal.status).toBe(403);
    expect((await pool.query('SELECT status FROM public.biz_attachments WHERE id=$1', [attB.attachmentId])).rows[0].status).toBe('staging');

    const obBefore = (await pool.query("SELECT count(*)::int n FROM public.pg_sync_outbox WHERE aggregate_type='activity'")).rows[0].n;
    const crossOb = await request(testApp).post('/api/mobile/v1/activities').set('Authorization', 'Bearer ' + sA.accessToken).send({
      activityKind: 'onboarding', stateCode: 'uploaded', month: '2026-12', town: '青山镇', subjectEmployeeId: eSubOut,
      clientRequestId: crypto.randomUUID(),
    });
    expect(crossOb.status).toBe(403);
    expect((await pool.query("SELECT count(*)::int n FROM public.pg_sync_outbox WHERE aggregate_type='activity'")).rows[0].n).toBe(obBefore);

    const okOb = await request(testApp).post('/api/mobile/v1/activities').set('Authorization', 'Bearer ' + sA.accessToken).send({
      activityKind: 'onboarding', stateCode: 'uploaded', month: '2026-12', town: '青山镇', subjectEmployeeId: eSub,
      subjectCodeSnapshot: 'HACK_CODE', subjectNameSnapshot: '假名字',
      clientRequestId: crypto.randomUUID(),
    });
    expect(okOb.status).toBe(201);
    createdActivityIds.push(Number(okOb.body.data.id));
    const obRow = (await pool.query('SELECT subject_code_snapshot, subject_name_snapshot FROM public.training_activity_records WHERE id=$1', [okOb.body.data.id])).rows[0];
    const empTrue = (await pool.query('SELECT employee_code, name FROM public.employee WHERE id=$1', [eSub])).rows[0];
    expect(obRow.subject_code_snapshot).toBe(empTrue.employee_code);
    expect(obRow.subject_name_snapshot).toBe(empTrue.name);
    expect(obRow.subject_code_snapshot).not.toBe('HACK_CODE');
  });
});

describe('WP-D 真实 PG：受控目标映射、缺映射不死信、防重与版本防倒退（Mock 飞书）', () => {
  function buildTargetMap() {
    const kinds = ['daily_training', 'monthly_training', 'weekly_meeting', 'driver_three_check', 'onboarding'];
    const targetMap = {};
    const allowedTargets = [];
    const tableByKind = {};
    for (const k of kinds) {
      const tableId = ('tblcl' + k.slice(0, 4) + crypto.randomBytes(5).toString('hex')).slice(0, 32);
      targetMap['activity:' + k] = { appToken: 'test_base_r03', tableId, searchField: '幂等键' };
      allowedTargets.push('test_base_r03:' + tableId);
      tableByKind[k] = tableId;
    }
    return { targetMap, allowedTargets, tableByKind };
  }

  test('五类活动按 PG activity_kind 路由到 5 个独立受控测试表，payload 非空摘要但字段全取自 PG', async () => {
    await parkForeignOutbox();
    const { targetMap, allowedTargets, tableByKind } = buildTargetMap();
    const empId = await makeEmployee('WPA' + RUN.slice(0, 3), '五类活动管理员');
    const u = await makeUser({ role: 'admin', employeeId: empId, department: '安环管理部', prefix: 'w5act' });
    const s = await bindViaApi(u.username, u.password, 'o_closure_w5act_' + RUN);

    const payloads = [
      { activityKind: 'daily_training', stateCode: 'uploaded', month: '2026-12', trainDate: '2026-12-20', trainingCategory: '日常安全' },
      { activityKind: 'monthly_training', stateCode: 'uploaded', month: '2026-12', trainDate: '2026-12-20', trainingCategory: '月度专项' },
      { activityKind: 'weekly_meeting', stateCode: 'uploaded', month: '2026-12', weekStart: '2026-12-21', weekEnd: '2026-12-27' },
      { activityKind: 'driver_three_check', stateCode: 'uploaded', month: '2026-12' },
      { activityKind: 'onboarding', stateCode: 'uploaded', month: '2026-12' },
    ];
    const created = [];
    for (const p of payloads) {
      const r = await request(testApp).post('/api/mobile/v1/activities').set('Authorization', 'Bearer ' + s.accessToken).send({
        ...p, town: '测试镇', clientRequestId: crypto.randomUUID(),
      });
      expect(r.status).toBe(201);
      created.push({ kind: p.activityKind, id: Number(r.body.data.id) });
      createdActivityIds.push(Number(r.body.data.id));
    }
    const obCheck = await pool.query("SELECT payload FROM public.pg_sync_outbox WHERE aggregate_type='activity' AND aggregate_id = ANY($1::bigint[])", [created.map((x) => x.id)]);
    expect(obCheck.rows.length).toBe(5);
    for (const r of obCheck.rows) {
      expect(r.payload).toBeTruthy();
      expect(r.payload.activityKind).toBeTruthy();
      expect(r.payload.bizUuid).toBeTruthy();
    }

    const mockFs = new MockFeishuClient();
    // 故意不传自定义 targetResolver，走受控 targetMap 默认解析
    const worker = createFeishuOutboxWorker({
      dbPool: pool, feishuClient: mockFs, targetMap, resolveOutboxFields: closureFixtureMappingResolver,
      allowedTargets, envMode: 'test', baseBackoffMs: 1000, jitterMs: 0, random: () => 0,
    });
    const sum = await worker.runOnce();
    expect(sum.dead).toBe(0);
    expect(mockFs.countCreates()).toBe(5);
    for (const c of created) {
      const recs = [...mockFs.records.values()].filter((r) => r.tableId === tableByKind[c.kind]);
      expect(recs.length).toBe(1);
      const pgRow = (await pool.query('SELECT biz_uuid, town FROM public.training_activity_records WHERE id=$1', [c.id])).rows[0];
      expect(recs[0].fields['幂等键']).toBe('PG:' + pgRow.biz_uuid);
      expect(recs[0].fields['所属乡镇']).toBe('测试镇');
      expect((await pool.query("SELECT status FROM public.pg_sync_outbox WHERE aggregate_type='activity' AND aggregate_id=$1 AND status='done'", [c.id])).rows.length).toBe(1);
    }
  });

  test('缺少目标映射绝不永久 dead、零远端调用、首次审计仅 1 条，补上映射后自动恢复 done', async () => {
    await parkForeignOutbox();
    const { targetMap, allowedTargets, tableByKind } = buildTargetMap();
    const empId = await makeEmployee('WMB' + RUN.slice(0, 3), '缺映射测试');
    const u = await makeUser({ role: 'admin', employeeId: empId, department: '安环管理部', prefix: 'wmis' });
    const r = await pool.query(
      `INSERT INTO public.training_activity_records
        (record_no, batch_no, activity_kind, state_code, submitter_user_id, submitter_employee_id, submitter_name, submitter_dept, town, month, client_request_id)
       VALUES ($1, $2, 'monthly_training', 'uploaded', $3, $4, '测试', '安环管理部', '测试镇', '2026-12', $5) RETURNING id`,
      ['TR20260201-' + String(Math.floor(Math.random() * 9000) + 1000), 'BM' + Date.now().toString(36).slice(-4), u.id, empId, crypto.randomUUID()]
    );
    const actId = Number(r.rows[0].id);
    createdActivityIds.push(actId);
    await pool.query("INSERT INTO public.pg_sync_outbox (aggregate_type, aggregate_id, sync_revision, event_type, payload) VALUES ('activity', $1, 1, 'upsert', '{}'::jsonb)", [actId]);

    const auditBefore = (await pool.query("SELECT count(*)::int n FROM public.sys_operation_log WHERE action='outbox_target_missing'")).rows[0].n;
    const mockFs = new MockFeishuClient();
    const noMapWorker = createFeishuOutboxWorker({
      dbPool: pool, feishuClient: mockFs, targetMap: {},
      allowedTargets, envMode: 'test', maxAttempts: 2, configRetryDelayMs: 60000,
    });
    for (let i = 0; i < 4; i++) {
      await noMapWorker.runOnce();
      await pool.query("UPDATE public.pg_sync_outbox SET next_retry_at=now() WHERE aggregate_type='activity' AND aggregate_id=$1 AND status='retry_wait'", [actId]);
    }
    const obRow = (await pool.query("SELECT status, attempts, last_error FROM public.pg_sync_outbox WHERE aggregate_type='activity' AND aggregate_id=$1", [actId])).rows[0];
    expect(obRow.status).toBe('retry_wait');
    expect(obRow.status).not.toBe('dead');
    expect(obRow.last_error).toContain('FEISHU_TARGET_NOT_CONFIGURED');
    expect(mockFs.countCreates()).toBe(0);
    expect(mockFs.countSearches()).toBe(0);
    const auditAfter = (await pool.query("SELECT count(*)::int n FROM public.sys_operation_log WHERE action='outbox_target_missing'")).rows[0].n;
    expect(auditAfter - auditBefore).toBe(1);

    // 补上映射后恢复
    const goodWorker = createFeishuOutboxWorker({
      dbPool: pool, feishuClient: mockFs, targetMap, resolveOutboxFields: closureFixtureMappingResolver,
      allowedTargets, envMode: 'test', baseBackoffMs: 1000, jitterMs: 0, random: () => 0,
    });
    await pool.query("UPDATE public.pg_sync_outbox SET next_retry_at=now() WHERE aggregate_type='activity' AND aggregate_id=$1", [actId]);
    await goodWorker.runOnce();
    expect((await pool.query('SELECT status FROM public.pg_sync_outbox WHERE aggregate_type=$1 AND aggregate_id=$2', ['activity', actId])).rows[0].status).toBe('done');
    expect(mockFs.countCreates()).toBe(1);
    expect(tableByKind.monthly_training).toBeTruthy();
  });

  test('事件 payload 注入目标表/字段/幂等键被忽略；受控映射误配生产表立即 dead 且零远端写入', async () => {
    await parkForeignOutbox();
    const { targetMap, allowedTargets, tableByKind } = buildTargetMap();
    const empId = await makeEmployee('WPI' + RUN.slice(0, 3), '注入测试');
    const u = await makeUser({ role: 'admin', employeeId: empId, department: '安环管理部', prefix: 'winj' });
    const mkAct = async () => {
      const r = await pool.query(
        `INSERT INTO public.training_activity_records
          (record_no, batch_no, activity_kind, state_code, submitter_user_id, submitter_employee_id, submitter_name, submitter_dept, town, month, client_request_id)
         VALUES ($1, $2, 'daily_training', 'uploaded', $3, $4, '测试', '安环管理部', '青山镇', '2026-12', $5) RETURNING id`,
        ['TR20260202-' + String(Math.floor(Math.random() * 9000) + 1000), 'BI' + Date.now().toString(36).slice(-4) + Math.random().toString(36).slice(2, 4), u.id, empId, crypto.randomUUID()]
      );
      createdActivityIds.push(Number(r.rows[0].id));
      return Number(r.rows[0].id);
    };

    const a1 = await mkAct();
    await pool.query(
      `INSERT INTO public.pg_sync_outbox (aggregate_type, aggregate_id, sync_revision, event_type, payload)
       VALUES ('activity', $1, 1, 'upsert', $2::jsonb)`,
      [a1, JSON.stringify({ target: { appToken: 'evil_app', tableId: 'tbl_evil_target' }, feishuTableId: 'tbl_evil_target', searchValue: 'HACK_KEY', fields: { 标题: 'HACK' } })]
    );
    const mockFs = new MockFeishuClient();
    const worker = createFeishuOutboxWorker({
      dbPool: pool, feishuClient: mockFs, targetMap, resolveOutboxFields: closureFixtureMappingResolver, allowedTargets, envMode: 'test',
    });
    await worker.runOnce();
    expect(mockFs.countCreates()).toBe(1);
    const rec = [...mockFs.records.values()][0];
    expect(rec.tableId).toBe(tableByKind.daily_training);
    expect(rec.tableId).not.toBe('tbl_evil_target');
    expect(rec.fields['幂等键']).not.toBe('HACK_KEY');

    // 受控配置误指生产表 → 保护拦截 dead，零远端
    const prodTargetStr = [...PROD_FEISHU_TARGETS][0];
    const [prodApp, prodTbl] = prodTargetStr.split(':');
    const evilMap = { 'activity:daily_training': { appToken: prodApp, tableId: prodTbl } };
    const mockProd = new MockFeishuClient();
    const a2 = await mkAct();
    await pool.query("INSERT INTO public.pg_sync_outbox (aggregate_type, aggregate_id, sync_revision, event_type) VALUES ('activity', $1, 1, 'upsert')", [a2]);
    const prodWorker = createFeishuOutboxWorker({
      dbPool: pool, feishuClient: mockProd, targetMap: evilMap,
      allowedTargets: [prodApp + ':' + prodTbl], envMode: 'test',
    });
    await prodWorker.runOnce();
    expect((await pool.query("SELECT status FROM public.pg_sync_outbox WHERE aggregate_type='activity' AND aggregate_id=$1", [a2])).rows[0].status).toBe('dead');
    expect(mockProd.countCreates()).toBe(0);
    expect(mockProd.countSearches()).toBe(0);
  });

  test('飞书 create 响应超时丢失恢复不重复建 + PG 高版本不被滞后事件回退', async () => {
    await parkForeignOutbox();
    const { targetMap, allowedTargets, tableByKind } = buildTargetMap();
    const empId = await makeEmployee('WTO' + RUN.slice(0, 3), '超时恢复');
    const u = await makeUser({ role: 'admin', employeeId: empId, department: '安环管理部', prefix: 'wtimeout' });
    const r = await pool.query(
      `INSERT INTO public.training_activity_records
        (record_no, batch_no, activity_kind, state_code, submitter_user_id, submitter_employee_id, submitter_name, submitter_dept, town, month, client_request_id)
       VALUES ($1, $2, 'daily_training', 'uploaded', $3, $4, '测试', '安环管理部', '青山镇', '2026-12', $5) RETURNING id`,
      ['TR20260203-' + String(Math.floor(Math.random() * 9000) + 1000), 'BT' + Date.now().toString(36).slice(-4), u.id, empId, crypto.randomUUID()]
    );
    const actId = Number(r.rows[0].id);
    createdActivityIds.push(actId);
    await pool.query("INSERT INTO public.pg_sync_outbox (aggregate_type, aggregate_id, sync_revision, event_type) VALUES ('activity', $1, 1, 'upsert')", [actId]);

    const mockFs = new MockFeishuClient();
    mockFs.failNextAfterWrite('createRecord', new FeishuSyncError('simulated response lost after create', { retryable: true }));
    const w1 = createFeishuOutboxWorker({
      dbPool: pool, feishuClient: mockFs, targetMap, resolveOutboxFields: closureFixtureMappingResolver, allowedTargets, envMode: 'test', baseBackoffMs: 1000, jitterMs: 0, random: () => 0,
    });
    await w1.runOnce();
    expect(mockFs.records.size).toBe(1);
    expect(mockFs.countCreates()).toBe(1);
    expect((await pool.query('SELECT status FROM public.pg_sync_outbox WHERE aggregate_type=$1 AND aggregate_id=$2', ['activity', actId])).rows[0].status).toBe('retry_wait');

    await pool.query("UPDATE public.pg_sync_outbox SET next_retry_at=now() WHERE aggregate_type='activity' AND aggregate_id=$1", [actId]);
    await w1.runOnce();
    expect(mockFs.countCreates()).toBe(1); // 通过 Search 找回，未重复 create
    expect(mockFs.records.size).toBe(1);
    expect((await pool.query('SELECT status FROM public.pg_sync_outbox WHERE aggregate_type=$1 AND aggregate_id=$2', ['activity', actId])).rows[0].status).toBe('done');

    // PG 已升级到 rev 5，投入 rev 1 的滞后事件 → 飞书内容与 map 版本按 PG 最新，绝不回退
    await pool.query("UPDATE public.training_activity_records SET town='青山镇', month='2026-12', sync_revision=5 WHERE id=$1", [actId]);
    await pool.query("INSERT INTO public.pg_sync_outbox (aggregate_type, aggregate_id, sync_revision, event_type) VALUES ('activity', $1, 1, 'upsert')", [actId]);
    const w2 = createFeishuOutboxWorker({
      dbPool: pool, feishuClient: mockFs, targetMap, resolveOutboxFields: closureFixtureMappingResolver, allowedTargets, envMode: 'test',
    });
    await w2.runOnce();
    const mapRow = (await pool.query("SELECT last_synced_sync_revision, sync_status FROM public.external_record_map WHERE biz_type='activity' AND pg_id=$1", [String(actId)])).rows[0];
    expect(Number(mapRow.last_synced_sync_revision)).toBeGreaterThanOrEqual(5);
    expect(mapRow.sync_status).toBe('synced');
    expect(mockFs.countCreates()).toBe(1); // 全程仅 1 条飞书正式记录
    expect(tableByKind.daily_training).toBeTruthy();
  });
});

describe('WP-A 真实 fullApp：/uploads 受控静态与 /api/files 越权/路径穿越闭环', () => {
  const tempFiles = [];
  afterAll(() => {
    for (const f of tempFiles) {
      try { if (fs.existsSync(f)) fs.unlinkSync(f); } catch (e) {}
    }
  });

  test('匿名访问 /uploads 业务图片被拒 401（含真实存在文件），普通 JWT 读孤儿图片 403 而 st 令牌可读，脚本/HTML 一律 403', async () => {
    const empId = await makeEmployee('UPA' + RUN.slice(0, 3), '读图用户');
    const u = await makeUser({ role: 'township_manager', employeeId: empId, department: '青山镇片区', prefix: 'rdimg' });
    const login = await request(fullApp).post('/api/auth/login').send({ username: u.username, password: u.password });
    expect(login.status).toBe(200);
    const token = login.body.data.accessToken;

    const uploadsImages = path.resolve(__dirname, '..', '..', 'uploads', 'images');
    fs.mkdirSync(uploadsImages, { recursive: true });
    const jpgName = 'closure_real_' + RUN + '.jpg';
    const htmlName = 'closure_evil_' + RUN + '.html';
    const jpgPath = path.join(uploadsImages, jpgName);
    const htmlPath = path.join(uploadsImages, htmlName);
    fs.writeFileSync(jpgPath, Buffer.concat([Buffer.from('ffd8ffe0', 'hex'), crypto.randomBytes(128)]));
    fs.writeFileSync(htmlPath, '<script>alert(1)</script>');
    tempFiles.push(jpgPath, htmlPath);

    await request(fullApp).get('/uploads/images/' + jpgName).expect(401);
    await request(fullApp).get('/uploads/insurance/anything.pdf').expect(401);

    // FIX01 A3：无归属无业务绑定的孤儿静态图片不再对普通 JWT 放行（403）
    const orphanImg = await request(fullApp).get('/uploads/images/' + jpgName).set('Authorization', 'Bearer ' + token);
    expect(orphanImg.status).toBe(403);

    // 服务端签发的短期路径绑定 st 令牌仍可合法读取安全图片（保留浏览器 <img ?st=> 契约）
    const { signUploadPathToken } = require('../../middleware/uploadStaticAuth');
    const st = signUploadPathToken({ path: 'images/' + jpgName });
    const okImg = await request(fullApp).get('/uploads/images/' + jpgName + '?st=' + encodeURIComponent(st));
    expect(okImg.status).toBe(200);
    expect(String(okImg.headers['content-type'])).toContain('image/jpeg');

    await request(fullApp).get('/uploads/images/' + htmlName).set('Authorization', 'Bearer ' + token).expect(403);
    // 路径穿越尝试（编码斜杠 / ..）
    const tr1 = await request(fullApp).get('/uploads/images/..%2F..%2Fapp.js').set('Authorization', 'Bearer ' + token);
    expect([400, 403, 404]).toContain(tr1.status);
    const tr2 = await request(fullApp).get('/uploads/..%2Fapp.js').set('Authorization', 'Bearer ' + token);
    expect([400, 403, 404]).toContain(tr2.status);
  });

  test('/api/files 上传响应不泄露服务器绝对 path；非属主删除 403，路径穿越 400 且不碰服务器文件，属主删除 200', async () => {
    const e1 = await makeEmployee('UPB' + RUN.slice(0, 3), '上传者A');
    const e2 = await makeEmployee('UPC' + RUN.slice(0, 3), '越权者B');
    const u1 = await makeUser({ role: 'township_manager', employeeId: e1, department: '青山镇片区', prefix: 'upown' });
    const u2 = await makeUser({ role: 'township_manager', employeeId: e2, department: '青山镇片区', prefix: 'upbad' });
    const t1 = (await request(fullApp).post('/api/auth/login').send({ username: u1.username, password: u1.password })).body.data.accessToken;
    const t2 = (await request(fullApp).post('/api/auth/login').send({ username: u2.username, password: u2.password })).body.data.accessToken;

    const JPG = Buffer.concat([Buffer.from('ffd8ffe0', 'hex'), crypto.randomBytes(200)]);
    const up = await request(fullApp).post('/api/files/upload/image').set('Authorization', 'Bearer ' + t1).attach('file', JPG, { filename: 'ok.jpg', contentType: 'image/jpeg' });
    expect([200, 201]).toContain(up.status);
    const d = up.body.data || up.body;
    expect(d.url).toBeTruthy();
    expect(d.path).toBeUndefined();
    expect(JSON.stringify(d)).not.toContain('AppData');
    const uploadedName = d.filename || d.url.split('/').pop();
    const serverRoot = path.resolve(__dirname, '..', '..');
    const diskPath = path.resolve(serverRoot, 'uploads', 'images', uploadedName);
    tempFiles.push(diskPath);
    expect(fs.existsSync(diskPath)).toBe(true);

    // 非属主删除 403，文件仍在
    const delByB = await request(fullApp).post('/api/files/delete').set('Authorization', 'Bearer ' + t2).send({ filename: uploadedName, type: 'images' });
    expect(delByB.status).toBe(403);
    expect(fs.existsSync(diskPath)).toBe(true);

    // 路径穿越删除与下载全部拒绝，app.js 不被读/删
    for (const bad of [{ filename: '../app.js', type: 'images' }, { filename: '..\\app.js', type: 'images' }, { filename: uploadedName, type: '..' }]) {
      const r = await request(fullApp).post('/api/files/delete').set('Authorization', 'Bearer ' + t1).send(bad);
      expect([400, 403, 404]).toContain(r.status);
    }
    expect(fs.existsSync(path.join(serverRoot, 'app.js'))).toBe(true);
    const dlTr = await request(fullApp).get('/api/files/download/images/..%2Fapp.js').set('Authorization', 'Bearer ' + t1);
    expect([400, 403, 404]).toContain(dlTr.status);

    // /upload/multi 非法 type 或伪造 html 上传拒绝且零越目录文件
    const multiBad = await request(fullApp).post('/api/files/upload/multi').set('Authorization', 'Bearer ' + t1).field('type', '../evil_dir').attach('file', JPG, { filename: 'a.jpg', contentType: 'image/jpeg' });
    expect([400, 403]).toContain(multiBad.status);
    expect(fs.existsSync(path.resolve(serverRoot, 'uploads', 'evil_dir'))).toBe(false);
    const multiHtml = await request(fullApp).post('/api/files/upload/multi').set('Authorization', 'Bearer ' + t1).field('type', 'html').attach('x.html', Buffer.from('<html><script>x()</script></html>'), { filename: 'x.html', contentType: 'text/html' });
    expect([400, 403]).toContain(multiHtml.status);

    // 属主本人删除成功 200 且文件移除
    const delByA = await request(fullApp).post('/api/files/delete').set('Authorization', 'Bearer ' + t1).send({ filename: uploadedName, type: 'images' });
    expect(delByA.status).toBe(200);
    expect(fs.existsSync(diskPath)).toBe(false);
  });
});
