'use strict';
const { resolveTestDatabaseName } = require('../../scripts/integration-gate');
const resolvedTestDb = resolveTestDatabaseName(process.env, 'test_hse_r03_impl_01');
process.env.R03_TEST_PG_DBNAME = resolvedTestDb; process.env.DB_NAME = resolvedTestDb; process.env.DB_DATABASE = resolvedTestDb;
// HSE-R03-CLOSURE-FIX01 真实隔离 PostgreSQL 集成测试（默认 test_hse_r03_impl_01，强制 test_* 白名单）。
// 微信 code2session 使用本地 Mock，COS 使用本地 MockAttachmentStorage，不写正式飞书表、不连外网。
// 覆盖 WP-A（附件授权/静态目录）、WP-B（批量上传内存与并发 HTTP）、WP-C（软删员工）、WP-D（幂等指纹并发与回滚）。

const fs = require('fs');
const os = require('os');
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
const { getAttachmentDownloadUrl } = require('../../services/attachmentService');
const { createFilesRouter } = require('../../routes/files');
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
const createdUsernames = [];
const createdEmployeeIds = [];
const createdActivityIds = [];
const tempDirs = [];
const serverStaticTempFiles = [];
const sysLogCleanupPatterns = [];
let createdHazardsTable = false;
let createdPatrolTable = false;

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

async function makeUser({ role = 'township_manager', employeeId, department = '青山镇片区', prefix = 'fx1' }) {
  const username = `${prefix}_${RUN}_${crypto.randomBytes(3).toString('hex')}`.slice(0, 45);
  const hash = bcrypt.hashSync(PASSWORD, 10);
  const phone = `139${String(Math.floor(Math.random() * 100000000)).padStart(8, '0')}`;
  const r = await pool.query(
    'INSERT INTO public.users (username, password_hash, real_name, role, department, phone, employee_id, is_active) VALUES ($1,$2,$3,$4,$5,$6,$7,true) RETURNING id, username',
    [username, hash, 'FIX01_' + username.slice(0, 8), role, department, phone, employeeId]
  );
  const row = r.rows[0];
  createdUserIds.push(Number(row.id));
  createdUsernames.push(row.username);
  return { id: Number(row.id), username: row.username, password: PASSWORD, role, department, employeeId, phone };
}

async function bindViaApi(username, password, openid) {
  const code = 'fx1code_' + crypto.randomBytes(6).toString('hex');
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
    .set(authHeader(token))
    .field('slot', slot)
    .attach('file', JPG, { filename: 'fix01-' + crypto.randomBytes(4).toString('hex') + '.jpg', contentType: 'image/jpeg' });
  expect(res.status).toBe(201);
  return res.body.data;
}

async function pcToken(username) {
  const r = await request(fullApp).post('/api/auth/login').send({ username, password: PASSWORD });
  expect(r.status).toBe(200);
  return r.body.data.accessToken;
}

async function insertBoundAttachment({ bizType, bizId, uploaderUserId, objectSuffix }) {
  const r = await pool.query(
    `INSERT INTO public.biz_attachments (biz_type, biz_id, slot, storage_provider, bucket, object_key, original_name, mime_type, size_bytes, sha256, status, uploader_user_id, bound_at)
     VALUES ($1, $2, 'scene', 'mock', 'fix01-test-bucket', $3, 'test.jpg', 'image/jpeg', 204, $4, 'bound', $5, now()) RETURNING id`,
    [bizType, bizId, `hse/test/fix01/${objectSuffix || crypto.randomUUID()}.jpg`, 'b'.repeat(64), uploaderUserId]
  );
  return String(r.rows[0].id);
}

function listFilesRecursive(dir) {
  if (!fs.existsSync(dir)) return [];
  const out = [];
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, ent.name);
    if (ent.isDirectory()) out.push(...listFilesRecursive(p));
    else out.push(p);
  }
  return out;
}

beforeAll(async () => {
  const idRes = await pool.query('SELECT current_database() AS db, current_user AS usr, inet_server_addr()::text AS ip, version() AS ver');
  expect(idRes.rows[0].db).toBe(EXPECTED_DB);
  expect(idRes.rows[0].db).toMatch(/^test_/);
  expect(idRes.rows[0].db).not.toBe('safety_dashboard');
  console.log('[FIX01 PG IDENTITY]', JSON.stringify({ database: idRes.rows[0].db, user: idRes.rows[0].usr, serverAddr: idRes.rows[0].ip, version: idRes.rows[0].ver.split(' on ')[0] }));

  // 隔离测试库原本无 hazards / grid_inspection_records 业务表：临时创建最小验证表，afterAll 必定 DROP
  const pre = await pool.query("SELECT to_regclass('public.hazards') AS h, to_regclass('public.grid_inspection_records') AS g");
  if (!pre.rows[0].h) {
    await pool.query('CREATE TABLE public.hazards (id bigint PRIMARY KEY, town varchar(64), department varchar(64), is_deleted boolean DEFAULT false, deleted_at timestamptz, photo varchar(500), images jsonb, created_at timestamptz DEFAULT now())');
    createdHazardsTable = true;
  }
  if (!pre.rows[0].g) {
    await pool.query('CREATE TABLE public.grid_inspection_records (id bigint PRIMARY KEY, town varchar(64), department varchar(64), is_deleted boolean DEFAULT false, deleted_at timestamptz, photo varchar(500), images jsonb, created_at timestamptz DEFAULT now())');
    createdPatrolTable = true;
  }

  mockStorage = new MockAttachmentStorage({ bucket: 'fix01-private-bucket' });
  testApp = express();
  testApp.use(express.json({ limit: '2mb' }));
  testApp.use('/api', authMiddleware);
  testApp.use('/api/wechat-auth', createWechatAuthRouter({ db: pool, wxCode2Session: mockWxCode2Session }));
  testApp.use('/api/mobile/v1/attachments', createMobileAuthGuard({ db: pool }), createMobileAttachmentsRouter({ db: pool, storage: mockStorage }));
  testApp.use('/api/mobile/v1', require('../../routes/mobileV1'));
});

afterAll(async () => {
  try {
    for (const p of serverStaticTempFiles) {
      try { if (fs.existsSync(p)) fs.unlinkSync(p); } catch (e) { /* ignore */ }
    }
    for (const pattern of sysLogCleanupPatterns) {
      await pool.query('DELETE FROM public.sys_operation_log WHERE description LIKE $1', [pattern]).catch(() => {});
    }
    if (createdActivityIds.length) {
      await pool.query("DELETE FROM public.pg_sync_outbox WHERE aggregate_type='activity' AND aggregate_id = ANY($1::bigint[])", [createdActivityIds]).catch(() => {});
      await pool.query("DELETE FROM public.external_record_map WHERE biz_type='activity' AND pg_id = ANY($1::bigint[])", [createdActivityIds]).catch(() => {});
      await pool.query("DELETE FROM public.biz_attachments WHERE biz_type='training_activity' AND biz_id = ANY($1::bigint[])", [createdActivityIds]).catch(() => {});
      await pool.query('DELETE FROM public.training_activity_records WHERE id = ANY($1::bigint[])', [createdActivityIds]).catch(() => {});
    }
    // 兜底清理本文件特征 client_request_id 关联行
    const extraActs = await pool.query("SELECT id FROM public.training_activity_records WHERE record_no LIKE $1", ['%' + RUN + '%']).catch(() => ({ rows: [] }));
    const extraIds = extraActs.rows.map((r) => Number(r.id));
    if (extraIds.length) {
      await pool.query("DELETE FROM public.pg_sync_outbox WHERE aggregate_type='activity' AND aggregate_id = ANY($1::bigint[])", [extraIds]).catch(() => {});
      await pool.query('DELETE FROM public.biz_attachments WHERE biz_type=$1 AND biz_id = ANY($2::bigint[])', ['training_activity', extraIds]).catch(() => {});
      await pool.query('DELETE FROM public.training_activity_records WHERE id = ANY($1::bigint[])', [extraIds]).catch(() => {});
    }
    if (createdUserIds.length) {
      await pool.query('DELETE FROM public.sys_operation_log WHERE user_id = ANY($1::int[])', [createdUserIds]).catch(() => {});
      await pool.query('DELETE FROM public.token_blacklist WHERE user_id = ANY($1::int[])', [createdUserIds]).catch(() => {});
      await pool.query('DELETE FROM public.wechat_user_bindings WHERE user_id = ANY($1::int[])', [createdUserIds]).catch(() => {});
      await pool.query('DELETE FROM public.biz_attachments WHERE uploader_user_id = ANY($1::int[])', [createdUserIds]).catch(() => {});
      await pool.query('DELETE FROM public.users WHERE id = ANY($1::int[])', [createdUserIds]).catch(() => {});
    }
    if (createdEmployeeIds.length) {
      await pool.query('DELETE FROM public.employee WHERE id = ANY($1::bigint[])', [createdEmployeeIds]).catch(() => {});
    }
    if (createdHazardsTable) await pool.query('DROP TABLE IF EXISTS public.hazards').catch(() => {});
    if (createdPatrolTable) await pool.query('DROP TABLE IF EXISTS public.grid_inspection_records').catch(() => {});
  } finally {
    for (const d of tempDirs) {
      try { fs.rmSync(d, { recursive: true, force: true }); } catch (e) { /* ignore */ }
    }
    await pool.end().catch(() => {});
  }
});

describe('WP-A 附件授权与静态目录真实 PG 闭环', () => {
  test('patrol/hazard 绑定附件跨业务类型互斥、记录存在与软删、乡镇归属校验（含上传者/管理员不可绕过记录不存在）', async () => {
    const eU = await makeEmployee('FPU' + RUN.slice(0, 3), '上传者甲', '青山镇片区');
    const uUploader = await makeUser({ role: 'township_manager', employeeId: eU, department: '青山镇片区', prefix: 'fpu' });

    const idBase = 910000000 + Math.floor(Math.random() * 1000000);
    const p1 = Number((await pool.query("INSERT INTO public.grid_inspection_records (id, town, department, photo) VALUES ($1, '青山镇', '青山镇片区', 'x.jpg') RETURNING id", [idBase + 1])).rows[0].id);
    const pOther = Number((await pool.query("INSERT INTO public.grid_inspection_records (id, town, department, photo) VALUES ($1, '外坪乡', '外坪乡片区', 'y.jpg') RETURNING id", [idBase + 2])).rows[0].id);
    const h1 = Number((await pool.query("INSERT INTO public.hazards (id, town, department, photo) VALUES ($1, '青山镇', '青山镇片区', 'h.jpg') RETURNING id", [idBase + 3])).rows[0].id);
    const pDel = Number((await pool.query("INSERT INTO public.grid_inspection_records (id, town, department, is_deleted) VALUES ($1, '青山镇', '青山镇片区', true) RETURNING id", [idBase + 4])).rows[0].id);

    const attPatrol = await insertBoundAttachment({ bizType: 'patrol', bizId: p1, uploaderUserId: uUploader.id });
    const attHazard = await insertBoundAttachment({ bizType: 'hazard', bizId: h1, uploaderUserId: uUploader.id });
    const attPatrolOther = await insertBoundAttachment({ bizType: 'patrol', bizId: pOther, uploaderUserId: uUploader.id });
    const attPatrolMissing = await insertBoundAttachment({ bizType: 'patrol', bizId: 99999991, uploaderUserId: uUploader.id });
    const attPatrolDeleted = await insertBoundAttachment({ bizType: 'patrol', bizId: pDel, uploaderUserId: uUploader.id });
    const attCrossTypeId = await insertBoundAttachment({ bizType: 'hazard', bizId: p1, uploaderUserId: uUploader.id }); // 巡查记录 ID 错配到 hazard 类型
    // 数据库 CHECK 约束同样拒绝未知 biz_type 落库（纵深防御）
    await expect(insertBoundAttachment({ bizType: 'unknown_biz', bizId: 12345, uploaderUserId: uUploader.id })).rejects.toBeTruthy();

    const patrolReviewer = { id: 900001, role: 'township_manager', permissions: ['hse:mobile:patrol:review'] };
    // 用真实 PG users 行提供 department：绑定真实用户行以保证 getUserTownStrict 查库一致
    const eR1 = await makeEmployee('FPR' + RUN.slice(0, 3), '巡查审核员', '青山镇片区');
    const uR1 = await makeUser({ role: 'township_manager', employeeId: eR1, department: '青山镇片区', prefix: 'fpr1' });
    const eR2 = await makeEmployee('FHR' + RUN.slice(0, 3), '隐患审核员', '青山镇片区');
    const uR2 = await makeUser({ role: 'township_manager', employeeId: eR2, department: '青山镇片区', prefix: 'fhr1' });

    const patrolPermUser = { id: uR1.id, role: 'township_manager', permissions: ['hse:mobile:patrol:review'] };
    const hazardPermUser = { id: uR2.id, role: 'township_manager', permissions: ['hse:mobile:hazard:review'] };
    void patrolReviewer;

    // 1. 只有巡查权限：同乡镇巡查附件可看；隐患附件拒绝
    const okPatrol = await getAttachmentDownloadUrl({ db: pool, storage: mockStorage, user: patrolPermUser, attachmentId: attPatrol });
    expect(okPatrol.url).toBeTruthy();
    await expect(getAttachmentDownloadUrl({ db: pool, storage: mockStorage, user: patrolPermUser, attachmentId: attHazard }))
      .rejects.toMatchObject({ httpStatus: 403 });

    // 2. 只有隐患权限：同乡镇隐患附件可看；巡查附件拒绝
    const okHazard = await getAttachmentDownloadUrl({ db: pool, storage: mockStorage, user: hazardPermUser, attachmentId: attHazard });
    expect(okHazard.url).toBeTruthy();
    await expect(getAttachmentDownloadUrl({ db: pool, storage: mockStorage, user: hazardPermUser, attachmentId: attPatrol }))
      .rejects.toMatchObject({ httpStatus: 403 });

    // 3. 跨乡镇拒绝：uR1 在青山镇，pOther 在外坪乡
    await expect(getAttachmentDownloadUrl({ db: pool, storage: mockStorage, user: patrolPermUser, attachmentId: attPatrolOther }))
      .rejects.toMatchObject({ httpStatus: 403 });

    // 4. 记录不存在 / 软删 / 未知业务类型：普通审核者、上传者本人、全局管理员一律拒绝
    const adminUser = { id: uR1.id, role: 'admin', permissions: ['hse:mobile:patrol:review', 'hse:mobile:hazard:review'] };
    for (const uidUser of [patrolPermUser, { id: uUploader.id, role: 'township_manager' }, adminUser]) {
      await expect(getAttachmentDownloadUrl({ db: pool, storage: mockStorage, user: uidUser, attachmentId: attPatrolMissing }))
        .rejects.toMatchObject({ httpStatus: 403 });
      await expect(getAttachmentDownloadUrl({ db: pool, storage: mockStorage, user: uidUser, attachmentId: attPatrolDeleted }))
        .rejects.toMatchObject({ httpStatus: 403 });
      await expect(getAttachmentDownloadUrl({ db: pool, storage: mockStorage, user: uidUser, attachmentId: attCrossTypeId }))
        .rejects.toMatchObject({ httpStatus: 403 });
    }

    // 5. HTTP 端点 /api/mobile/v1/attachments/:id/url 一致性（绑定微信的真实 JWT 用户访问）
    const sR1 = await bindViaApi(uR1.username, uR1.password, 'o_fix01_pr_' + RUN);
    // req.user 无显式 permissions 时按角色权限：township_manager 有 patrol:review，无 hazard:review
    await request(testApp).get('/api/mobile/v1/attachments/' + attPatrol + '/url').set(authHeader(sR1.accessToken)).expect(200);
    await request(testApp).get('/api/mobile/v1/attachments/' + attHazard + '/url').set(authHeader(sR1.accessToken)).expect(403);
  });

  test('training_activity 绑定附件记录不存在对 admin 同样拒绝；静态孤儿图普通 JWT 403、归属+业务引用同乡镇放行、insurance 401/410 不变', async () => {
    const eA = await makeEmployee('FTA' + RUN.slice(0, 3), '培训管理员', '青山镇片区');
    const uA = await makeUser({ role: 'admin', employeeId: eA, department: '青山镇片区', prefix: 'fta' });
    const adminUser = { id: uA.id, role: 'admin' };
    const missingActAtt = await insertBoundAttachment({ bizType: 'training_activity', bizId: 99999992, uploaderUserId: uA.id });
    await expect(getAttachmentDownloadUrl({ db: pool, storage: mockStorage, user: adminUser, attachmentId: missingActAtt }))
      .rejects.toMatchObject({ httpStatus: 403 });

    // 静态孤儿图 vs 归属+业务引用图
    const uploadsImages = path.resolve(__dirname, '..', '..', 'uploads', 'images');
    fs.mkdirSync(uploadsImages, { recursive: true });
    const orphanName = 'fix01_orphan_' + RUN + '.jpg';
    const boundName = 'fix01_bound_' + RUN + '.jpg';
    const JPG = Buffer.concat([Buffer.from('ffd8ffe0', 'hex'), crypto.randomBytes(96)]);
    for (const n of [orphanName, boundName]) {
      const fp = path.join(uploadsImages, n);
      fs.writeFileSync(fp, JPG);
      serverStaticTempFiles.push(fp);
    }
    // 写入业务记录引用 boundName（town=青山镇），并写入上传归属审计（uploader 为 uR）
    const eOwn = await makeEmployee('FSO' + RUN.slice(0, 3), '静态上传归属人', '青山镇片区');
    const uOwn = await makeUser({ role: 'township_manager', employeeId: eOwn, department: '青山镇片区', prefix: 'fso' });
    await pool.query("UPDATE public.grid_inspection_records SET photo = $1 WHERE id = (SELECT min(id) FROM public.grid_inspection_records WHERE town = '青山镇')", ['.../' + boundName]);
    await pool.query(
      "INSERT INTO public.sys_operation_log (user_id, username, action, module, description, status_code, detail, created_at) VALUES ($1, $2, 'file_upload', 'files', $3, 200, $4::jsonb, now())",
      [uOwn.id, uOwn.username, 'FIX01 static upload ' + RUN, JSON.stringify({ subDir: 'images', filename: boundName })]
    );
    sysLogCleanupPatterns.push('%FIX01 static upload ' + RUN + '%');

    const adminToken = await pcToken(uA.username);
    await request(fullApp).get('/uploads/images/' + orphanName).expect(401);
    await request(fullApp).get('/uploads/images/' + orphanName).set(authHeader(adminToken)).expect(200); // admin 可读孤儿文件（无业务泄露给普通角色）
    await request(fullApp).get('/uploads/images/' + orphanName).set(authHeader(await pcToken(uOwn.username))).expect(403);

    // 同乡镇巡查权限非上传者：有归属 + 有业务引用 + 本乡镇 -> 200
    const eSame = await makeEmployee('FSS' + RUN.slice(0, 3), '同镇巡查员', '青山镇片区');
    const uSame = await makeUser({ role: 'township_manager', employeeId: eSame, department: '青山镇片区', prefix: 'fss' });
    const sameRes = await request(fullApp).get('/uploads/images/' + boundName).set(authHeader(await pcToken(uSame.username)));
    expect(sameRes.status).toBe(200);
    expect(Buffer.compare(sameRes.body, JPG)).toBe(0);

    // 外乡镇巡查员引用同一张图：跨乡镇拒绝 403
    const eOut = await makeEmployee('FSW' + RUN.slice(0, 3), '外镇巡查员', '外坪乡片区');
    const uOut = await makeUser({ role: 'township_manager', employeeId: eOut, department: '外坪乡片区', prefix: 'fsw' });
    await request(fullApp).get('/uploads/images/' + boundName).set(authHeader(await pcToken(uOut.username))).expect(403);

    // 普通无权限角色（viewer 角色无移动端巡查/隐患权限）即使有归属有引用也不放行
    const eV = await makeEmployee('FSV' + RUN.slice(0, 3), '无权限人员', '青山镇片区');
    const uV = await makeUser({ role: 'viewer', employeeId: eV, department: '青山镇片区', prefix: 'fsv' });
    await request(fullApp).get('/uploads/images/' + boundName).set(authHeader(await pcToken(uV.username))).expect(403);

    // 保险静态前置规则不回归：匿名 401、admin 410
    await request(fullApp).get('/uploads/insurance/policy.pdf').expect(401);
    await request(fullApp).get('/uploads/insurance/policy.pdf').set(authHeader(adminToken)).expect(410);
  });
});

describe('WP-B 批量上传内存与并发真实 HTTP 集成', () => {
  test('默认限制下合法多文件上传成功；小批次上限下累计超限 413 流式截断且无落盘残留、无路径泄露；文件数超限与非法类型拒绝', async () => {
    const e1 = await makeEmployee('FBU' + RUN.slice(0, 3), '上传测试员', '青山镇片区');
    const u1 = await makeUser({ role: 'township_manager', employeeId: e1, department: '青山镇片区', prefix: 'fbu' });
    const token = await pcToken(u1.username);

    const baseDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fix01-upload-base-'));
    tempDirs.push(baseDir);
    const router = createFilesRouter({
      baseDir,
      db: pool,
      uploadLimits: { batchMaxBytes: 256 * 1024, multipartOverheadBytes: 64 * 1024 },
    });
    const app = express();
    app.use('/api/files', authMiddleware, router);

    const JPG = (n) => Buffer.concat([Buffer.from('ffd8ffe0', 'hex'), Buffer.alloc(n, 1)]);

    // 合法 3 张共 120KB 成功并真实落盘，完成后清理该目录内容验证磁盘位置受控
    const okRes = await request(app)
      .post('/api/files/upload/multi')
      .set(authHeader(token))
      .field('type', 'image')
      .attach('files', JPG(40 * 1024), { filename: 'a.jpg', contentType: 'image/jpeg' })
      .attach('files', JPG(40 * 1024), { filename: 'b.jpg', contentType: 'image/jpeg' })
      .attach('files', JPG(40 * 1024), { filename: 'c.jpg', contentType: 'image/jpeg' });
    expect(okRes.status).toBe(200);
    expect(listFilesRecursive(baseDir).length).toBe(3);
    for (const f of listFilesRecursive(baseDir)) fs.unlinkSync(f);

    // Content-Length 小于 320KB（前置阈值 256KB+64KB=320KB），4×90KB=360KB 触发 Content-Length 前置或流式超限 -> 413
    const overBatch = await request(app)
      .post('/api/files/upload/multi')
      .set(authHeader(token))
      .field('type', 'image')
      .attach('files', JPG(90 * 1024), { filename: 'f1.jpg', contentType: 'image/jpeg' })
      .attach('files', JPG(90 * 1024), { filename: 'f2.jpg', contentType: 'image/jpeg' })
      .attach('files', JPG(90 * 1024), { filename: 'f3.jpg', contentType: 'image/jpeg' })
      .attach('files', JPG(90 * 1024), { filename: 'f4.jpg', contentType: 'image/jpeg' });
    expect(overBatch.status).toBe(413);
    expect(overBatch.body.code).toBe('BATCH_SIZE_EXCEEDED');
    expect(JSON.stringify(overBatch.body)).not.toContain(baseDir);
    expect(JSON.stringify(overBatch.body)).not.toContain('AppData');
    expect(listFilesRecursive(baseDir).length).toBe(0);

    // 流式累计超限（避开 Content-Length 前置阈值：将 multipartOverheadBytes 调到 512KB，使 256KB 文件批次 < 768KB 但裸字节超 256KB）
    const streamRouter = createFilesRouter({
      baseDir,
      db: pool,
      uploadLimits: { batchMaxBytes: 200 * 1024, multipartOverheadBytes: 512 * 1024 },
    });
    const streamApp = express();
    streamApp.use('/api/files', authMiddleware, streamRouter);
    const streamOver = await request(streamApp)
      .post('/api/files/upload/multi')
      .set(authHeader(token))
      .field('type', 'image')
      .attach('files', JPG(120 * 1024), { filename: 's1.jpg', contentType: 'image/jpeg' })
      .attach('files', JPG(120 * 1024), { filename: 's2.jpg', contentType: 'image/jpeg' })
      .attach('files', JPG(120 * 1024), { filename: 's3.jpg', contentType: 'image/jpeg' })
      .attach('files', JPG(120 * 1024), { filename: 's4.jpg', contentType: 'image/jpeg' })
      .attach('files', JPG(120 * 1024), { filename: 's5.jpg', contentType: 'image/jpeg' });
    expect(streamOver.status).toBe(413);
    expect(streamOver.body.code).toBe('BATCH_SIZE_EXCEEDED');
    expect(JSON.stringify(streamOver.body)).not.toContain(baseDir);
    expect(listFilesRecursive(baseDir).length).toBe(0);

    // 10 个文件超过 maxFiles=9 -> 413 LIMIT_FILE_COUNT
    let countReq = request(streamApp).post('/api/files/upload/multi').set(authHeader(token)).field('type', 'image');
    for (let i = 0; i < 10; i++) countReq = countReq.attach('files', JPG(1024), { filename: `n${i}.jpg`, contentType: 'image/jpeg' });
    const tooMany = await countReq;
    expect(tooMany.status).toBe(413);
    expect(tooMany.body.code).toBe('LIMIT_FILE_COUNT');
    expect(listFilesRecursive(baseDir).length).toBe(0);

    // 非法类型（exe 扩展名/伪造 MIME）拒绝且零落盘
    const badType = await request(streamApp)
      .post('/api/files/upload/multi')
      .set(authHeader(token))
      .field('type', 'image')
      .attach('files', Buffer.from('MZ9000evilbinarypayload'), { filename: 'evil.exe', contentType: 'application/octet-stream' });
    expect([400, 413, 415]).toContain(badType.status);
    expect(listFilesRecursive(baseDir).length).toBe(0);
    expect(router.getUploadConcurrencyStats().active).toBe(0);
    expect(streamRouter.getUploadConcurrencyStats().active).toBe(0);
  });

  test('并发闸口在真实 HTTP 并发下限制 active 不超过上限、队列满返回 429 且结束后槽位归零', async () => {
    const e1 = await makeEmployee('FCU' + RUN.slice(0, 3), '并发上传员', '青山镇片区');
    const u1 = await makeUser({ role: 'township_manager', employeeId: e1, department: '青山镇片区', prefix: 'fcu' });
    const token = await pcToken(u1.username);

    const baseDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fix01-upload-conc-'));
    tempDirs.push(baseDir);
    const router = createFilesRouter({
      baseDir,
      db: pool,
      uploadLimits: { maxConcurrentUploads: 1, maxQueueSize: 1, queueTimeoutMs: 1000 },
    });
    const app = express();
    app.use('/api/files', authMiddleware, router);

    // 用慢速 multipart 上传制造并发窗口（手写 http chunk 流分片慢发）
    const http = require('http');
    const sendSlowUpload = (label) => new Promise((resolve, reject) => {
      const boundary = '----fix01boundary' + crypto.randomBytes(6).toString('hex');
      const head = Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="type"\r\n\r\nimage\r\n--${boundary}\r\nContent-Disposition: form-data; name="files"; filename="${label}.jpg"\r\nContent-Type: image/jpeg\r\n\r\n`);
      const tail = Buffer.from(`\r\n--${boundary}--\r\n`);
      const payload = Buffer.concat([Buffer.from('ffd8ffe0', 'hex'), Buffer.alloc(32 * 1024, 7)]);
      const total = head.length + payload.length + tail.length;
      const server = app.listen(0, '127.0.0.1', () => {
        const port = server.address().port;
        const req = http.request({
          host: '127.0.0.1', port, method: 'POST', path: '/api/files/upload/multi',
          headers: { Authorization: 'Bearer ' + token, 'Content-Type': `multipart/form-data; boundary=${boundary}`, 'Content-Length': total },
        }, (res) => {
          let body = '';
          res.on('data', (d) => { body += d.toString(); });
          res.on('end', () => {
            server.close();
            try { resolve({ status: res.statusCode, body: JSON.parse(body) }); } catch (e) { resolve({ status: res.statusCode, body: {} }); }
          });
        });
        req.on('error', (e) => { server.close(); reject(e); });
        req.write(head);
        setTimeout(() => {
          req.write(payload);
          setTimeout(() => { req.end(tail); }, 150);
        }, 150);
      });
    });

    const results = await Promise.all([sendSlowUpload('c1'), sendSlowUpload('c2'), sendSlowUpload('c3')]);
    const statuses = results.map((r) => r.status).sort();
    expect(statuses[0]).toBe(200);
    expect(statuses.filter((s) => s === 429).length).toBeGreaterThanOrEqual(1);
    expect(router.getUploadConcurrencyStats().active).toBe(0);
    for (const f of listFilesRecursive(baseDir)) fs.unlinkSync(f);
  });
});

describe('WP-C 目标员工 is_deleted 全角色统一拦截真实 PG', () => {
  test('全局角色 admin 与非全局角色提交软删/不存在员工均 404 且业务与 Outbox 零写入；有效员工正常 201', async () => {
    const eSub = await makeEmployee('FCS' + RUN.slice(0, 3), '提交人', '青山镇片区');
    const uAdmin = await makeUser({ role: 'admin', employeeId: eSub, department: '青山镇片区', prefix: 'fadm' });
    const uTm = await makeUser({ role: 'township_manager', employeeId: eSub, department: '青山镇片区', prefix: 'ftm' });
    const sAdmin = await bindViaApi(uAdmin.username, uAdmin.password, 'o_fix01_adm_' + RUN);
    const sTm = await bindViaApi(uTm.username, uTm.password, 'o_fix01_tm_' + RUN);

    const eValid = await makeEmployee('FCV' + RUN.slice(0, 3), '有效受训员工', '青山镇片区');
    const eDel = await makeEmployee('FCD' + RUN.slice(0, 3), '已删受训员工', '青山镇片区');
    await pool.query('UPDATE public.employee SET is_deleted = true WHERE id = $1', [eDel]);
    const missingEmpId = Number((await pool.query('SELECT COALESCE(max(id),0)+1000000 AS m FROM public.employee')).rows[0].m);

    const baseCounts = async () => ({
      acts: (await pool.query('SELECT count(*)::int n FROM public.training_activity_records')).rows[0].n,
      outbox: (await pool.query('SELECT count(*)::int n FROM public.pg_sync_outbox')).rows[0].n,
    });
    const c0 = await baseCounts();

    // 全局角色 admin 提交已软删目标员工 -> 404，零写入
    const delByAdmin = await request(testApp).post('/api/mobile/v1/activities').set(authHeader(sAdmin.accessToken)).send({
      activityKind: 'daily_training', stateCode: 'uploaded', month: '2026-12', town: '青山镇',
      subjectEmployeeId: eDel, clientRequestId: crypto.randomUUID(),
    });
    expect(delByAdmin.status).toBe(404);
    expect(delByAdmin.body.errorCode).toBe('SUBJECT_EMPLOYEE_NOT_FOUND');

    // 非全局角色提交已软删目标员工 -> 404
    const delByTm = await request(testApp).post('/api/mobile/v1/activities').set(authHeader(sTm.accessToken)).send({
      activityKind: 'daily_training', stateCode: 'uploaded', month: '2026-12', town: '青山镇',
      subjectEmployeeId: eDel, clientRequestId: crypto.randomUUID(),
    });
    expect(delByTm.status).toBe(404);
    expect(delByTm.body.errorCode).toBe('SUBJECT_EMPLOYEE_NOT_FOUND');

    // 不存在员工 -> 404
    const missByAdmin = await request(testApp).post('/api/mobile/v1/activities').set(authHeader(sAdmin.accessToken)).send({
      activityKind: 'daily_training', stateCode: 'uploaded', month: '2026-12', town: '青山镇',
      subjectEmployeeId: missingEmpId, clientRequestId: crypto.randomUUID(),
    });
    expect(missByAdmin.status).toBe(404);
    expect(missByAdmin.body.errorCode).toBe('SUBJECT_EMPLOYEE_NOT_FOUND');

    expect(await baseCounts()).toEqual(c0);

    // 有效员工正向通过（admin 与非全局各一）
    for (const [sess, emp] of [[sAdmin, eValid], [sTm, null]]) {
      const body = { activityKind: 'daily_training', stateCode: 'uploaded', month: '2026-12', town: '青山镇', clientRequestId: crypto.randomUUID() };
      if (emp) body.subjectEmployeeId = emp;
      const ok = await request(testApp).post('/api/mobile/v1/activities').set(authHeader(sess.accessToken)).send(body);
      expect(ok.status).toBe(201);
      createdActivityIds.push(Number(ok.body.data.id));
    }
    const c1 = await baseCounts();
    expect(c1.acts).toBe(c0.acts + 2);
    expect(c1.outbox).toBe(c0.outbox + 2);
  });
});

describe('WP-D 幂等键绑定请求内容指纹真实 PG 集成', () => {
  let sA;
  let sB;
  let uA;
  let eOther;

  beforeAll(async () => {
    const eA = await makeEmployee('FIA' + RUN.slice(0, 3), '幂等用户A', '青山镇片区');
    const eB = await makeEmployee('FIB' + RUN.slice(0, 3), '幂等用户B', '青山镇片区');
    eOther = await makeEmployee('FIE' + RUN.slice(0, 3), '受训人乙', '青山镇片区');
    uA = await makeUser({ role: 'admin', employeeId: eA, department: '青山镇片区', prefix: 'fia' });
    const uB = await makeUser({ role: 'admin', employeeId: eB, department: '青山镇片区', prefix: 'fib' });
    sA = await bindViaApi(uA.username, uA.password, 'o_fix01_ida_' + RUN);
    sB = await bindViaApi(uB.username, uB.password, 'o_fix01_idb_' + RUN);
  });

  const postAct = (token, body) => request(testApp).post('/api/mobile/v1/activities').set(authHeader(token)).send(body);
  const baseBody = (overrides = {}) => ({
    activityKind: 'daily_training', stateCode: 'uploaded', month: '2026-12', town: '青山镇', ...overrides,
  });
  async function trackFromRes(res) {
    if (res.body && res.body.data && res.body.data.id) {
      const id = Number(res.body.data.id);
      if (!createdActivityIds.includes(id)) createdActivityIds.push(id);
    }
    return res;
  }

  test('D3-1 同用户同键同内容幂等返回原记录（含规范化等价：省略 town vs 显式相同 town、附件数组顺序不同）', async () => {
    const att1 = await uploadOwnJpg(sA.accessToken, 'scene');
    const att2 = await uploadOwnJpg(sA.accessToken, 'scene');
    const key = crypto.randomUUID();
    const first = await trackFromRes(await postAct(sA.accessToken, baseBody({
      clientRequestId: key, attachments: { scene: [att1.attachmentId, att2.attachmentId] },
    })));
    expect(first.status).toBe(201);
    expect(first.body.data.idempotentReplay).toBe(false);

    // 规范化等价：去掉自动填充相同的 town、附件顺序对调
    const replay = await postAct(sA.accessToken, {
      activityKind: 'daily_training', stateCode: 'uploaded', month: '2026-12',
      clientRequestId: key, attachments: { scene: [att2.attachmentId, att1.attachmentId] },
    });
    expect(replay.status).toBe(201);
    expect(replay.body.data.idempotentReplay).toBe(true);
    expect(String(replay.body.data.id)).toBe(String(first.body.data.id));

    const rows = await pool.query('SELECT id FROM public.training_activity_records WHERE client_request_id=$1', [key]);
    expect(rows.rows.length).toBe(1);
  });

  test('D3-2~6 同用户同键不同活动类别/月份/乡镇/受训人员/附件集合均返回 409，旧记录与附件绑定不被篡改', async () => {
    const eOther2 = await makeEmployee('FIF' + RUN.slice(0, 3), '受训人丙', '青山镇片区');
    const cleanSeed = (k, attId) => baseBody({
      clientRequestId: k, subjectEmployeeId: eOther, remark: '原始备注',
      attachments: { scene: [attId] },
    });
    const cases = [
      { name: '不同活动类别', override: { activityKind: 'driver_three_check' } },
      { name: '不同月份', override: { month: '2027-01' } },
      { name: '不同乡镇', override: { town: '外坪乡' } },
      { name: '不同受训人员-换另一员工', override: { subjectEmployeeId: eOther2 } },
      { name: '不同受训人员-移除受训对象', override: { subjectEmployeeId: null } },
      { name: '不同备注', override: { remark: '修改后的备注' } },
      { name: '附件集合-换附件ID', useOtherAttachment: true },
      { name: '附件集合-移除附件', omitAttachments: true },
    ];

    for (const c of cases) {
      const k = crypto.randomUUID();
      const seedAtt = await uploadOwnJpg(sA.accessToken, 'scene');
      const otherAtt = await uploadOwnJpg(sA.accessToken, 'scene');
      const seed = await trackFromRes(await postAct(sA.accessToken, cleanSeed(k, seedAtt.attachmentId)));
      expect(seed.status).toBe(201);
      const origId = Number(seed.body.data.id);

      const replayBody = { ...cleanSeed(k, seedAtt.attachmentId), ...c.override };
      if (c.useOtherAttachment) replayBody.attachments = { scene: [otherAtt.attachmentId] };
      if (c.omitAttachments) delete replayBody.attachments;
      const conflict = await postAct(sA.accessToken, replayBody);
      expect(conflict.status).toBe(409);
      expect(conflict.body.errorCode).toBe('CLIENT_REQUEST_ID_CONFLICT');

      const dbRow = (await pool.query('SELECT month, activity_kind, town, remark, subject_employee_id FROM public.training_activity_records WHERE client_request_id=$1', [k])).rows[0];
      expect(String(dbRow.month).trim()).toBe('2026-12');
      expect(dbRow.activity_kind).toBe('daily_training');
      expect(dbRow.town).toBe('青山镇');
      expect(dbRow.remark).toBe('原始备注');
      expect(Number(dbRow.subject_employee_id)).toBe(eOther);
      const boundRows = await pool.query("SELECT id::text FROM public.biz_attachments WHERE biz_type='training_activity' AND biz_id=$1 AND status='bound'", [origId]);
      expect(boundRows.rows.map((r) => r.id)).toEqual([String(seedAtt.attachmentId)]);
      // otherAtt 未被误绑定
      expect((await pool.query('SELECT status FROM public.biz_attachments WHERE id=$1', [otherAtt.attachmentId])).rows[0].status).toBe('staging');
    }
  });

  test('D3-7 不同用户使用同一幂等键 409 且不泄露原记录字段', async () => {
    const key = crypto.randomUUID();
    const first = await trackFromRes(await postAct(sA.accessToken, baseBody({ clientRequestId: key, remark: 'A的秘密备注XYZ' })));
    expect(first.status).toBe(201);
    const cross = await postAct(sB.accessToken, baseBody({ clientRequestId: key, remark: 'A的秘密备注XYZ' }));
    expect(cross.status).toBe(409);
    expect(cross.body.errorCode).toBe('CLIENT_REQUEST_ID_CONFLICT');
    const txt = JSON.stringify(cross.body);
    expect(txt).not.toContain('A的秘密备注XYZ');
    expect(txt).not.toContain(String(first.body.data.recordNo || first.body.data.record_no || '___none___'));
    expect(txt).not.toContain(String(first.body.data.bizUuid || '___none___'));
    expect(cross.body.data).toBeNull();
  });

  test('D3-8 真实并发：8 路相同请求（含附件）只产生 1 行业务、1 条 Outbox、1 次非 replay', async () => {
    const att = await uploadOwnJpg(sA.accessToken, 'scene');
    const key = crypto.randomUUID();
    const payload = baseBody({ clientRequestId: key, attachments: { scene: [att.attachmentId] } });
    const resList = await Promise.all(Array.from({ length: 8 }, () => postAct(sA.accessToken, payload)));
    for (const r of resList) {
      expect(r.status).toBe(201);
      trackFromRes(r);
    }
    expect(resList.filter((r) => r.body.data.idempotentReplay === false).length).toBe(1);
    expect(new Set(resList.map((r) => String(r.body.data.id))).size).toBe(1);
    const actId = Number(resList[0].body.data.id);
    expect((await pool.query('SELECT count(*)::int n FROM public.training_activity_records WHERE client_request_id=$1', [key])).rows[0].n).toBe(1);
    expect((await pool.query("SELECT count(*)::int n FROM public.pg_sync_outbox WHERE aggregate_type='activity' AND aggregate_id=$1", [actId])).rows[0].n).toBe(1);
  });

  test('D3-9 真实并发：8 路同键两两不同内容恰好 1 成功其余全 409；两组同值并发模型仅 1 次非 replay', async () => {
    // 模型 A：8 个载荷两两互异（不同 remark）→ 恰好 1 个 201 非 replay，7 个 409
    const keyA = crypto.randomUUID();
    const resA = await Promise.all(
      Array.from({ length: 8 }, (_, i) => postAct(sA.accessToken, baseBody({ clientRequestId: keyA, remark: `并发互异-${RUN}-${i}` })))
    );
    const okA = resA.filter((r) => r.status === 201);
    const conflictA = resA.filter((r) => r.status === 409);
    for (const r of okA) trackFromRes(r);
    expect(okA.length).toBe(1);
    expect(conflictA.length).toBe(7);
    expect(okA[0].body.data.idempotentReplay).toBe(false);
    for (const r of conflictA) expect(r.body.errorCode).toBe('CLIENT_REQUEST_ID_CONFLICT');

    const winnerRemark = okA[0].request ? null : null;
    void winnerRemark;
    const dbA = await pool.query('SELECT id, remark FROM public.training_activity_records WHERE client_request_id=$1', [keyA]);
    expect(dbA.rows.length).toBe(1);
    expect(dbA.rows[0].remark).toMatch(/^并发互异-/);
    const sentRemarks = resA.map((_, i) => `并发互异-${RUN}-${i}`);
    expect(sentRemarks).toContain(dbA.rows[0].remark);
    expect((await pool.query("SELECT count(*)::int n FROM public.pg_sync_outbox WHERE aggregate_type='activity' AND aggregate_id=$1", [Number(dbA.rows[0].id)])).rows[0].n).toBe(1);

    // 模型 B：两组各自同内容（month 2027-02 组 vs 2027-03 组）→ 1 个非 replay、胜组其余幂等 replay、败组 409，库内仍 1 行
    const keyB = crypto.randomUUID();
    const bodies = Array.from({ length: 10 }, (_, i) => baseBody({ clientRequestId: keyB, month: i < 5 ? '2027-02' : '2027-03' }));
    const resB = await Promise.all(bodies.map((b) => postAct(sA.accessToken, b)));
    for (const r of resB.filter((r) => r.status === 201)) trackFromRes(r);
    const nonReplay = resB.filter((r) => r.status === 201 && r.body.data.idempotentReplay === false);
    expect(nonReplay.length).toBe(1);
    const winnerMonth = nonReplay[0].body.data.month ? String(nonReplay[0].body.data.month).trim() : null;
    const dbB = await pool.query('SELECT month FROM public.training_activity_records WHERE client_request_id=$1', [keyB]);
    expect(dbB.rows.length).toBe(1);
    if (winnerMonth) expect(dbB.rows[0].month.trim()).toBe(winnerMonth);
    // 所有 409 必须来自败组；胜组全部 201
    for (let i = 0; i < resB.length; i++) {
      const m = bodies[i].month;
      if (m === dbB.rows[0].month.trim()) expect(resB[i].status).toBe(201);
      else { expect(resB[i].status).toBe(409); expect(resB[i].body.errorCode).toBe('CLIENT_REQUEST_ID_CONFLICT'); }
    }
  });

  test('D3-10 事务中途失败（绑定他人附件失败）整体 ROLLBACK，业务记录与 Outbox 零残留', async () => {
    const foreignAtt = await uploadOwnJpg(sB.accessToken, 'scene');
    const beforeActs = (await pool.query('SELECT count(*)::int n FROM public.training_activity_records')).rows[0].n;
    const beforeOutbox = (await pool.query('SELECT count(*)::int n FROM public.pg_sync_outbox')).rows[0].n;
    const key = crypto.randomUUID();
    const res = await postAct(sA.accessToken, baseBody({
      clientRequestId: key, attachments: { scene: [foreignAtt.attachmentId] },
    }));
    expect(res.status).toBeGreaterThanOrEqual(400);
    expect(res.status).toBeLessThan(500);
    expect((await pool.query('SELECT count(*)::int n FROM public.training_activity_records WHERE client_request_id=$1', [key])).rows[0].n).toBe(0);
    expect((await pool.query('SELECT count(*)::int n FROM public.training_activity_records')).rows[0].n).toBe(beforeActs);
    expect((await pool.query('SELECT count(*)::int n FROM public.pg_sync_outbox')).rows[0].n).toBe(beforeOutbox);
    expect((await pool.query('SELECT status FROM public.biz_attachments WHERE id=$1', [foreignAtt.attachmentId])).rows[0].status).toBe('staging');
  });
});
