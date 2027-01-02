/**
 * Sprint-04 小程序统一 Express v1 真实 PG 集成测试（隔离库 test_sprint04_mobile_01）。
 * 通过真实 authMiddleware + mobileAuthGuard + 真实路由 + 真实 PG 验证：
 * 身份/越权/数据范围/巡查全流程/隐患全流程/培训全流程/附件上传与授权下载/幂等与事务结果。
 */
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-secret-key-for-unit-tests';
process.env.JWT_REFRESH_SECRET = process.env.JWT_REFRESH_SECRET || 'test-refresh-secret-key-for-unit-tests';
process.env.ATTACHMENT_STORAGE_DRIVER = process.env.ATTACHMENT_STORAGE_DRIVER || 'mock';

const express = require('express');
const request = require('supertest');
const bcrypt = require('bcryptjs');
const { pool } = require('../config/db');
const { authMiddleware, generateAccessToken } = require('../middleware/auth');
const { createMobileAuthGuard } = require('../middleware/mobileAuth');
const { createMobileV1ProfileRouter } = require('../routes/mobileV1Profile');
const { createMobileV1LegacyRouter } = require('../routes/mobileV1Legacy');
const { createMobileAttachmentsRouter } = require('../routes/mobileV1Attachments');
const { createStorageFromEnv } = require('../services/attachmentStorage');
const { WECHAT_APPID } = require('../constants/r03Contracts');

const REQUIRED_DB = 'test_sprint04_mobile_01';
const MARKER = `S04IT${process.pid}`;
const created = { users: [], employees: [], bindings: [], patrols: [], hazards: [], tasks: [], trainings: [], attachments: [] };
let app;
let tokens = {};
let emp = {};
let users = {};

function buildApp() {
  const a = express();
  a.use(express.json({ limit: '2mb' }));
  const api = express.Router();
  api.use(authMiddleware);
  api.use('/mobile/v1', createMobileAuthGuard({ db: pool, appid: WECHAT_APPID }));
  const v1 = express.Router();
  v1.use('/', createMobileV1ProfileRouter({ db: pool, appid: WECHAT_APPID }));
  v1.use('/', createMobileV1LegacyRouter({ db: pool }));
  let storage;
  try { storage = createStorageFromEnv(); } catch (e) { storage = null; }
  v1.use('/attachments', createMobileAttachmentsRouter({ db: pool, storage }));
  api.use('/mobile/v1', v1);
  a.use('/api', api);
  return a;
}

function auth(who) { return { Authorization: `Bearer ${tokens[who]}` }; }

async function dbCheck() {
  const r = await pool.query('SELECT current_database() AS db');
  if (r.rows[0].db !== REQUIRED_DB) throw new Error(`Refusing DB ${r.rows[0].db}`);
}

async function createFixture(suffix, opts) {
  const code = `${MARKER}-${suffix}`;
  const e = (await pool.query(
    `INSERT INTO public.employee (employee_code, name, department, phone, is_deleted) VALUES ($1,$2,$3,$4,false) RETURNING id`,
    [code, opts.name, opts.dept, opts.phone || null]
  )).rows[0];
  created.employees.push(e.id);
  const hash = await bcrypt.hash(opts.password || 'OldPass#123', 10);
  const u = (await pool.query(
    `INSERT INTO public.users (username, password_hash, real_name, role, department, employee_id, is_active, phone) VALUES ($1,$2,$3,$4,$5,$6,true,$7) RETURNING id`,
    [`${MARKER.toLowerCase()}_${suffix}`, hash, opts.name, opts.role, opts.dept, e.id, opts.phone || null]
  )).rows[0];
  created.users.push(u.id);
  const b = (await pool.query(
    `INSERT INTO public.wechat_user_bindings (appid, openid, user_id, employee_id, bind_status, bind_method, bound_at, updated_at)
     VALUES ($1,$2,$3,$4,'active','password',NOW() - interval '5 seconds',NOW()) RETURNING id`,
    [WECHAT_APPID, `${MARKER}_${suffix}`, u.id, e.id]
  )).rows[0];
  created.bindings.push(b.id);
  return { employeeId: Number(e.id), userId: Number(u.id), code, name: opts.name, dept: opts.dept };
}

beforeAll(async () => {
  await dbCheck();
  app = buildApp();
  // HSE 管理员（安环管理部）、同部门普通员工、跨部门普通员工
  users.admin = await createFixture('adm', { name: `${MARKER}管理员`, dept: '安环管理部', role: 'admin', phone: `${MARKER}13900000001`.slice(-20) });
  users.worker = await createFixture('wrk', { name: `${MARKER}员工A`, dept: '青山镇项目部', role: 'grid_inspector', phone: `${MARKER}13900000002`.slice(-20) });
  users.other = await createFixture('oth', { name: `${MARKER}员工B`, dept: '红山镇项目部', role: 'grid_inspector', phone: `${MARKER}13900000003`.slice(-20) });
  for (const k of Object.keys(users)) {
    tokens[k] = generateAccessToken({ id: users[k].userId, username: `${MARKER.toLowerCase()}_${k}`, role: k === 'admin' ? 'admin' : 'grid_inspector' });
  }
  // 等待 1 秒确保 iat >= bound_at 秒级比较通过（bound_at 已回拨 5 秒，无需等待）
});

afterAll(async () => {
  try {
    if (created.tasks.length) await pool.query('DELETE FROM public.mobile_dispatch_tasks WHERE id = ANY($1::bigint[])', [created.tasks]);
    if (created.hazards.length) await pool.query('DELETE FROM public.hazards WHERE id = ANY($1::bigint[])', [created.hazards]);
    if (created.patrols.length) await pool.query('DELETE FROM public.grid_inspection_records WHERE id = ANY($1::bigint[])', [created.patrols]);
    if (created.trainings.length) {
      await pool.query("DELETE FROM public.pg_sync_outbox WHERE aggregate_type='activity' AND aggregate_id = ANY($1::bigint[])", [created.trainings]);
      await pool.query('DELETE FROM public.external_record_map WHERE pg_table=$1 AND pg_id = ANY($2::bigint[])', ['training_activity_records', created.trainings]);
      await pool.query('DELETE FROM public.training_activity_records WHERE id = ANY($1::bigint[])', [created.trainings]);
    }
    if (created.attachments.length) await pool.query('DELETE FROM public.biz_attachments WHERE id = ANY($1::bigint[])', [created.attachments]);
    if (created.employees.length) await pool.query('DELETE FROM public.biz_attachments WHERE uploader_employee_id = ANY($1::bigint[])', [created.employees]);
    if (created.bindings.length) await pool.query('DELETE FROM public.wechat_user_bindings WHERE id = ANY($1::bigint[])', [created.bindings]);
    if (created.users.length) await pool.query('DELETE FROM public.users WHERE id = ANY($1::bigint[])', [created.users]);
    if (created.employees.length) await pool.query('DELETE FROM public.employee WHERE id = ANY($1::bigint[])', [created.employees]);
  } catch (e) { console.error('cleanup error', e.message); }
  await pool.end();
});

describe('Sprint-04 v1 身份/组织/密码', () => {
  test('未登录请求返回 401，不泄露数据', async () => {
    const r = await request(app).get('/api/mobile/v1/roster');
    expect(r.status).toBe(401);
  });

  test('GET /me 同时提供标准 data 与页面顶层 employee 契约', async () => {
    const r = await request(app).get('/api/mobile/v1/me').set(auth('worker'));
    expect(r.status).toBe(200);
    expect(r.body.success).toBe(true);
    expect(r.body.data.employee.employeeCode).toBe(users.worker.code);
    expect(r.body.employee.employeeCode).toBe(users.worker.code);
  });

  test('roster/subordinates 按部门范围过滤，管理员可见全部，跨部门不可见', async () => {
    const w = await request(app).get('/api/mobile/v1/roster?limit=100').set(auth('worker'));
    expect(w.status).toBe(200);
    expect(w.body.items.some((x) => x.code === users.worker.code)).toBe(true);
    expect(w.body.items.some((x) => x.code === users.other.code)).toBe(false);
    const a = await request(app).get('/api/mobile/v1/roster?q=' + encodeURIComponent(MARKER)).set(auth('admin'));
    expect(a.body.items.some((x) => x.code === users.other.code)).toBe(true);
    const sub = await request(app).get('/api/mobile/v1/org/subordinates').set(auth('worker'));
    expect(sub.status).toBe(200);
    expect(Array.isArray(sub.body.admins)).toBe(true);
    expect(sub.body.others.some((x) => x.code === users.worker.code)).toBe(true);
    expect(sub.body.others.some((x) => x.code === users.other.code)).toBe(false);
  });

  test('改密：原密码错误/确认不一致/弱密码拒绝，成功后可新密码登录校验', async () => {
    const bad = await request(app).post('/api/mobile/v1/account/password').set(auth('worker')).send({ old_password: 'Wrong#123', new_password: 'NewPass#456', confirm_password: 'NewPass#456' });
    expect(bad.status).toBe(400);
    expect(bad.body.errorCode).toBe('BAD_OLD_PASSWORD');
    const mismatch = await request(app).post('/api/mobile/v1/account/password').set(auth('worker')).send({ old_password: 'OldPass#123', new_password: 'NewPass#456', confirm_password: 'Other#456' });
    expect(mismatch.status).toBe(400);
    expect(mismatch.body.errorCode).toBe('PASSWORD_MISMATCH');
    const weak = await request(app).post('/api/mobile/v1/account/password').set(auth('worker')).send({ old_password: 'OldPass#123', new_password: 'short', confirm_password: 'short' });
    expect(weak.status).toBe(400);
    const ok = await request(app).post('/api/mobile/v1/account/password').set(auth('worker')).send({ old_password: 'OldPass#123', new_password: 'NewPass#456', confirm_password: 'NewPass#456' });
    expect(ok.status).toBe(200);
    const u = (await pool.query('SELECT password_hash FROM public.users WHERE id=$1', [users.worker.userId])).rows[0];
    expect(await bcrypt.compare('NewPass#456', u.password_hash)).toBe(true);
  });
});

describe('Sprint-04 v1 巡查/任务/汇总', () => {
  let recordId;
  const cid1 = `${MARKER}-patrol-1`;

  test('meta 与巡查提交（幂等、真实 PG 落库）', async () => {
    const meta = await request(app).get('/api/mobile/v1/patrol/meta').set(auth('worker'));
    expect(meta.status).toBe(200);
    expect(Array.isArray(meta.body.grids)).toBe(true);
    const body = { client_request_id: cid1, inspection_time: '2026-12-28 09:00', grid: '青山网格', problem_type: '环境卫生', description: '路边垃圾未清理', is_violation: '是', violation_desc: '垃圾堆积', source: '巡查上报' };
    const p1 = await request(app).post('/api/mobile/v1/patrol/submit').set(auth('worker')).send(body);
    expect(p1.status).toBe(200);
    expect(p1.body.idempotent).toBe(false);
    recordId = p1.body.record_id;
    created.patrols.push(recordId);
    const p2 = await request(app).post('/api/mobile/v1/patrol/submit').set(auth('worker')).send(body);
    expect(p2.status).toBe(200);
    expect(p2.body.idempotent).toBe(true);
    expect(String(p2.body.record_id)).toBe(String(recordId));
    const cnt = await pool.query('SELECT count(*)::int c FROM public.grid_inspection_records WHERE client_request_id=$1', [cid1]);
    expect(cnt.rows[0].c).toBe(1);
  });

  test('记录列表/详情/巡查附件权限与跨部门拒绝', async () => {
    const list = await request(app).get('/api/mobile/v1/patrol/records').set(auth('worker'));
    expect(list.status).toBe(200);
    expect(list.body.records.some((x) => String(x.record_id) === String(recordId))).toBe(true);
    const detail = await request(app).get('/api/mobile/v1/patrol/records?id=' + recordId).set(auth('worker'));
    expect(detail.status).toBe(200);
    expect(detail.body.record.description).toContain('垃圾');
    const cross = await request(app).get('/api/mobile/v1/patrol/records?id=' + recordId).set(auth('other'));
    expect(cross.status).toBe(403);
    const badAttach = await request(app).post('/api/mobile/v1/patrol/attach').set(auth('other')).send({ record_id: recordId, kind: 'rectify', photo_tokens: ['att-x'] });
    expect(badAttach.status).toBe(403);
    const okAttach = await request(app).post('/api/mobile/v1/patrol/attach').set(auth('worker')).send({ record_id: recordId, kind: 'rectify', photo_tokens: ['att-x'] });
    expect(okAttach.status).toBe(200);
    expect(okAttach.body.record.rectify_photo_count).toBeGreaterThanOrEqual(1);
  });

  test('任务派发、接收人/越权完成、幂等、inbox/dispatched/summary', async () => {
    const aid = `${MARKER}-assign-1`;
    const t1 = await request(app).post('/api/mobile/v1/assign').set(auth('admin')).send({ record_id: recordId, assignee_id: users.worker.code, assignee_name: users.worker.name, town: '青山镇项目部', note: '请立即整改', client_request_id: aid });
    expect(t1.status).toBe(200);
    created.tasks.push(t1.body.task_id);
    const t2 = await request(app).post('/api/mobile/v1/assign').set(auth('admin')).send({ record_id: recordId, assignee_id: users.worker.code, client_request_id: aid });
    expect(t2.body.idempotent).toBe(true);
    expect(String(t2.body.task_id)).toBe(String(t1.body.task_id));

    const inbox = await request(app).get('/api/mobile/v1/inbox').set(auth('worker'));
    expect(inbox.status).toBe(200);
    expect(inbox.body.todos.some((x) => String(x.task_id) === String(t1.body.task_id))).toBe(true);
    const otherInbox = await request(app).get('/api/mobile/v1/inbox').set(auth('other'));
    expect(otherInbox.body.todos.some((x) => String(x.task_id) === String(t1.body.task_id))).toBe(false);
    const dispatched = await request(app).get('/api/mobile/v1/dispatched').set(auth('admin'));
    expect(dispatched.body.records.some((x) => String(x.task_id) === String(t1.body.task_id))).toBe(true);

    const forbid = await request(app).post('/api/mobile/v1/assign/complete').set(auth('other')).send({ record_id: recordId, note: '越权', photo_tokens: [] });
    expect(forbid.status).toBe(403);
    const done = await request(app).post('/api/mobile/v1/assign/complete').set(auth('worker')).send({ record_id: recordId, note: '已清理', photo_tokens: ['att-rectify'] });
    expect(done.status).toBe(200);
    const doneAgain = await request(app).post('/api/mobile/v1/assign/complete').set(auth('worker')).send({ record_id: recordId, note: '重复', photo_tokens: [] });
    expect(doneAgain.body.idempotent).toBe(true);
    const row = (await pool.query('SELECT status FROM public.grid_inspection_records WHERE id=$1', [recordId])).rows[0];
    expect(row.status).toBe('done');

    const sum = await request(app).get('/api/mobile/v1/summary').set(auth('worker'));
    expect(sum.status).toBe(200);
    expect(typeof sum.body.month_post).toBe('number');
    expect(sum.body.dispatch_done).toBeGreaterThanOrEqual(0);
    const sumOther = await request(app).get('/api/mobile/v1/summary').set(auth('other'));
    expect(sumOther.body.month_post).toBe(0);
  });
});

describe('Sprint-04 v1 隐患全流程', () => {
  let hid;
  const hcid = `${MARKER}-hazard-1`;

  test('发现提交 + 幂等 + AI 未配置明确 503，不伪造结果', async () => {
    const body = { client_request_id: hcid, description: '配电箱门缺失', category: '设备设施', level: '一般隐患', location: '青山镇转运站', township: '青山镇项目部', rectify_basis: 'GB/T 33000', rectify_suggestion: '安装箱门' };
    const r1 = await request(app).post('/api/mobile/v1/hazard/submit').set(auth('worker')).send(body);
    expect(r1.status).toBe(200);
    expect(r1.body.idempotent).toBe(false);
    hid = r1.body.record_id;
    created.hazards.push(hid);
    const r2 = await request(app).post('/api/mobile/v1/hazard/submit').set(auth('worker')).send(body);
    expect(r2.body.idempotent).toBe(true);
    expect(String(r2.body.record_id)).toBe(String(hid));
    const ai = await request(app).post('/api/mobile/v1/hazard/ai-fill').set(auth('worker')).send({ description: 'x' });
    expect(ai.status).toBe(503);
    expect(ai.body.errorCode).toBe('AI_PROVIDER_NOT_CONFIGURED');
  });

  test('列表/详情数据范围、候选与指派越权校验', async () => {
    const mine = await request(app).get('/api/mobile/v1/hazard/list').set(auth('worker'));
    expect(mine.body.items.some((x) => x.recordId === String(hid))).toBe(true);
    const cross = await request(app).get('/api/mobile/v1/hazard/detail?id=' + hid).set(auth('other'));
    expect(cross.status).toBe(404);
    const forbidCand = await request(app).get('/api/mobile/v1/hazard/assignable').set(auth('worker'));
    expect(forbidCand.status).toBe(403);
    const cand = await request(app).get('/api/mobile/v1/hazard/assignable?q=' + encodeURIComponent(MARKER)).set(auth('admin'));
    expect(cand.status).toBe(200);
    expect(cand.body.items.some((x) => x.code === users.worker.code)).toBe(true);
    const forbidAssign = await request(app).post('/api/mobile/v1/hazard/assign').set(auth('worker')).send({ record_id: hid, assignee_id: users.worker.code, deadline: '2026-12-31' });
    expect(forbidAssign.status).toBe(403);
    const assign = await request(app).post('/api/mobile/v1/hazard/assign').set(auth('admin')).send({ record_id: hid, assignee_id: users.worker.code, note: '限期整改', deadline: '2026-12-31' });
    expect(assign.status).toBe(200);
    expect(assign.body.item.rectifierName).toBe(users.worker.name);
    expect(assign.body.item.status).toBe('待整改');
    const badAssignee = await request(app).post('/api/mobile/v1/hazard/assign').set(auth('admin')).send({ record_id: hid, assignee_id: '不存在工号', assignee_name: users.worker.name });
    expect(badAssignee.status).toBe(400);
  });

  test('整改/复核状态机：非整改人拒绝、复核退回必填原因、闭环与待办', async () => {
    const notAssigned = await request(app).post('/api/mobile/v1/hazard/rectify').set(auth('other')).send({ record_id: hid, note: '越权整改', photo_tokens: ['p1'] });
    expect(notAssigned.status).toBe(403);
    const noPhoto = await request(app).post('/api/mobile/v1/hazard/rectify').set(auth('worker')).send({ record_id: hid, note: '无照片', photo_tokens: [] });
    expect(noPhoto.status).toBe(400);
    const rect = await request(app).post('/api/mobile/v1/hazard/rectify').set(auth('worker')).send({ record_id: hid, note: '已安装箱门', photo_tokens: ['p1'] });
    expect(rect.status).toBe(200);
    expect(rect.body.item.status).toBe('待验收');
    const forbidReview = await request(app).post('/api/mobile/v1/hazard/review').set(auth('worker')).send({ record_id: hid, result: '通过', comment: '自审' });
    expect(forbidReview.status).toBe(403);
    const rejectNoReason = await request(app).post('/api/mobile/v1/hazard/review').set(auth('admin')).send({ record_id: hid, result: '不通过', comment: '' });
    expect(rejectNoReason.status).toBe(400);
    const reject = await request(app).post('/api/mobile/v1/hazard/review').set(auth('admin')).send({ record_id: hid, result: '不通过', comment: '照片不清晰' });
    expect(reject.status).toBe(200);
    expect(reject.body.item.status).toBe('待整改');
    const rect2 = await request(app).post('/api/mobile/v1/hazard/rectify').set(auth('worker')).send({ record_id: hid, note: '补拍照片', photo_tokens: ['p2'] });
    expect(rect2.status).toBe(200);
    const pass = await request(app).post('/api/mobile/v1/hazard/review').set(auth('admin')).send({ record_id: hid, result: '通过', comment: '合格' });
    expect(pass.status).toBe(200);
    expect(pass.body.item.status).toBe('已闭环');
    const again = await request(app).post('/api/mobile/v1/hazard/review').set(auth('admin')).send({ record_id: hid, result: '通过', comment: '重复' });
    expect(again.status).toBe(409);
    const todos = await request(app).get('/api/mobile/v1/hazard/todos').set(auth('admin'));
    expect(todos.status).toBe(200);
    expect(Array.isArray(todos.body.items)).toBe(true);
  });
});

describe('Sprint-04 v1 培训全流程', () => {
  let rid;
  const tcid = `${MARKER}-train-1`;

  test('培训提交幂等与员工工号精确映射（禁止姓名猜测）', async () => {
    const body = { month: '2026-12', client_request_id: tcid, note: `${MARKER}培训`, items: [{ category: '日常培训', state: '已上传', trainDate: '2026-12-20', reason: '' }, { category: '周例会', state: '本周未开例会', reason: '雨雪天气' }] };
    const r1 = await request(app).post('/api/mobile/v1/training/submit').set(auth('worker')).send(body);
    expect(r1.status).toBe(200);
    expect(r1.body.created.length).toBe(2);
    r1.body.created.forEach((x) => created.trainings.push(x.recordId));
    rid = r1.body.created[0].recordId;
    const r2 = await request(app).post('/api/mobile/v1/training/submit').set(auth('worker')).send(body);
    expect(r2.body.created.length).toBe(2);
    expect(String(r2.body.created[0].recordId)).toBe(String(rid));
    const badOnboard = await request(app).post('/api/mobile/v1/training/onboard/submit').set(auth('worker')).send({ month: '2026-12', client_request_id: `${tcid}-ob-bad`, employees: [{ code: 'NO-SUCH-CODE', name: users.worker.name }] });
    expect(badOnboard.status).toBe(400);
    expect(badOnboard.body.errorCode).toBe('EMPLOYEE_MAP_NOT_FOUND');
    const ob = await request(app).post('/api/mobile/v1/training/onboard/submit').set(auth('worker')).send({ month: '2026-12', client_request_id: `${tcid}-ob`, employees: [{ code: users.worker.code, name: users.worker.name }] });
    expect(ob.status).toBe(200);
    ob.body.created.forEach((x) => created.trainings.push(x.recordId));
    const row = (await pool.query('SELECT subject_employee_id, subject_code_snapshot FROM public.training_activity_records WHERE id=$1', [ob.body.created[0].recordId])).rows[0];
    expect(Number(row.subject_employee_id)).toBe(users.worker.employeeId);
    expect(row.subject_code_snapshot).toBe(users.worker.code);
  });

  test('培训列表/详情权限、待办、汇总、候选与审核状态机', async () => {
    const list = await request(app).post('/api/mobile/v1/training/list').set(auth('worker')).send({ month: '2026-12' });
    expect(list.status).toBe(200);
    expect(Array.isArray(list.body.groups)).toBe(true);
    expect(list.body.items.some((x) => String(x.recordId) === String(rid))).toBe(true);
    const detail = await request(app).post('/api/mobile/v1/training/detail').set(auth('worker')).send({ recordId: rid });
    expect(detail.status).toBe(200);
    expect(detail.body.record.recordId).toBe(String(rid));
    const cross = await request(app).post('/api/mobile/v1/training/detail').set(auth('other')).send({ recordId: rid });
    expect(cross.status).toBe(403);
    const todos = await request(app).post('/api/mobile/v1/training/todos').set(auth('worker')).send({});
    expect(todos.status).toBe(200);
    const summary = await request(app).post('/api/mobile/v1/training/summary').set(auth('worker')).send({ month: '2026-12' });
    expect(summary.status).toBe(200);
    expect(summary.body.stats.total).toBeGreaterThanOrEqual(2);
    const forbidCand = await request(app).post('/api/mobile/v1/training/inspect/candidates').set(auth('worker')).send({ month: '2026-12' });
    expect(forbidCand.status).toBe(403);
    const cand = await request(app).post('/api/mobile/v1/training/inspect/candidates').set(auth('admin')).send({ month: '2026-12' });
    expect(cand.status).toBe(200);
    expect(Array.isArray(cand.body.candidates)).toBe(true);
    const obCand = await request(app).post('/api/mobile/v1/training/onboard/candidates').set(auth('admin')).send({ month: '2026-12' });
    expect(obCand.status).toBe(200);
    expect(obCand.body.candidates.some((x) => x.code === users.worker.code && x.submitted === true)).toBe(true);

    const forbidReview = await request(app).post('/api/mobile/v1/training/review').set(auth('worker')).send({ recordId: rid, action: 'approve' });
    expect(forbidReview.status).toBe(403);
    const rejectNoReason = await request(app).post('/api/mobile/v1/training/review').set(auth('admin')).send({ recordId: rid, action: 'reject', reason: '' });
    expect(rejectNoReason.status).toBe(400);
    const reject = await request(app).post('/api/mobile/v1/training/review').set(auth('admin')).send({ recordId: rid, action: 'reject', reason: '签到表缺失' });
    expect(reject.status).toBe(200);
    expect(reject.body.record.reviewStatus).toBe('未通过');
    const reSubmit = await request(app).post('/api/mobile/v1/training/submit').set(auth('worker')).send({ month: '2026-12', client_request_id: `${tcid}-resubmit`, items: [{ category: '日常培训', state: '已上传', trainDate: '2026-12-21' }] });
    const rid2 = reSubmit.body.created[0].recordId;
    created.trainings.push(rid2);
    const approve = await request(app).post('/api/mobile/v1/training/review').set(auth('admin')).send({ recordId: rid2, action: 'approve', reason: '材料齐全' });
    expect(approve.status).toBe(200);
    expect(approve.body.record.reviewStatus).toBe('已通过');
    const again = await request(app).post('/api/mobile/v1/training/review').set(auth('admin')).send({ recordId: rid2, action: 'approve' });
    expect(again.status).toBe(409);
  });
});

describe('Sprint-04 v1 附件上传与授权访问', () => {
  let attachmentId;
  const png = Buffer.from('89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c6360000002000154a24f5d0000000049454e44ae426082', 'hex');

  test('上传必须登录且真实写入 biz_attachments；上传者可取签名 URL，其他人被拒', async () => {
    const anon = await request(app).post('/api/mobile/v1/attachments').attach('file', png, { filename: 'scene.png', contentType: 'image/png' });
    expect(anon.status).toBe(401);
    const up = await request(app).post('/api/mobile/v1/attachments').set(auth('worker')).field('slot', 'scene').attach('file', png, { filename: 'scene.png', contentType: 'image/png' });
    expect(up.status).toBe(201);
    attachmentId = up.body.data && up.body.data.attachmentId;
    expect(attachmentId).toBeTruthy();
    const row = (await pool.query('SELECT id, uploader_employee_id, status, object_key FROM public.biz_attachments WHERE id=$1', [attachmentId])).rows[0];
    created.attachments.push(attachmentId);
    expect(Number(row.uploader_employee_id)).toBe(users.worker.employeeId);
    expect(row.status).toBe('staging');
    const owner = await request(app).get(`/api/mobile/v1/attachments/${attachmentId}/url`).set(auth('worker'));
    expect(owner.status).toBe(200);
    expect(typeof owner.body.data.url).toBe('string');
    const other = await request(app).get(`/api/mobile/v1/attachments/${attachmentId}/url`).set(auth('other'));
    expect([403, 404]).toContain(other.status);
    const anonUrl = await request(app).get(`/api/mobile/v1/attachments/${attachmentId}/url`);
    expect(anonUrl.status).toBe(401);
  });
});