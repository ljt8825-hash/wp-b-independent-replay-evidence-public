/**
 * 事故调查完整性结案守卫 — 集成测试（USABILITY-CLOSURE-02-FIX-01 / WP-01~WP-04）
 *
 * 仅由 jest.integration.config.js 收集（fail-closed 门控 + 隔离库）。
 * 目标库固定：test_hse_integration_blocker_01（禁止 safety_dashboard）。
 *
 * 覆盖：
 *  1. 调查缺失 / 部分填写 / 摘要缺字段 / 结构化记录不完整 / 结构化记录已删除 → 拒绝结案
 *  2. 完整结构化证据 / 完整历史摘要 → 继续整改检查；无整改、整改未验证 → 拒绝
 *  3. 调查完整 + 整改全部验证通过 → admin / hse_manager 允许结案
 *  4. 已结案重复结案、状态不允许结案 → 拒绝
 *  5. 事务中途失败 → 状态与版本完整回滚
 *  6. 调查记录新增/修改/删除与结案并发 → 同一事故行锁串行化，不得绕过调查完整性校验
 *  7. viewer 写接口 403（权限边界不变）
 */
const request = require('supertest');
const express = require('express');
const db = require('../config/db');
const { pool } = db;
const { authMiddleware, generateAccessToken } = require('../middleware/auth');

const DB_EXPECTED = 'test_hse_integration_blocker_01';
const PREFIX = 'INV-CLOSE-FIX01-';

let app;
let adminToken;
let managerToken;
let viewerToken;

function buildApp() {
  const instance = express();
  instance.use(express.json());
  instance.use(authMiddleware);
  instance.use('/api/accidents', require('../routes/accidents'));
  return instance;
}

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function cleanupPrefix() {
  const ids = '(SELECT id FROM accidents WHERE description LIKE $1)';
  await pool.query(`DELETE FROM accident_investigations WHERE accident_id IN ${ids}`, [`${PREFIX}%`]);
  await pool.query(`DELETE FROM accident_rectifications WHERE accident_id IN ${ids}`, [`${PREFIX}%`]);
  await pool.query(`DELETE FROM accident_versions WHERE accident_id IN ${ids}`, [`${PREFIX}%`]);
  await pool.query(`DELETE FROM accident_attachments WHERE accident_id IN ${ids}`, [`${PREFIX}%`]);
  await pool.query('DELETE FROM accidents WHERE description LIKE $1', [`${PREFIX}%`]);
}

async function createAccident(desc, { status = '处理中', summary = {}, closed = false } = {}) {
  const r = await pool.query(
    `INSERT INTO accidents
       (accident_date, description, status, level, investigator, investigation_process, cause_analysis,
        close_date, year, month)
     VALUES ('2026-12-01', $1, $2, '一般', $3, $4, $5, $6, 2026, 12)
     RETURNING id`,
    [
      `${PREFIX}${desc}`,
      status,
      summary.investigator ?? null,
      summary.investigationProcess ?? null,
      summary.causeAnalysis ?? null,
      closed ? '2026-12-02' : null,
    ],
  );
  return r.rows[0].id;
}

const COMPLETE_SUMMARY = {
  investigator: '测试调查员',
  investigationProcess: '现场勘查、询问当事人、调取监控',
  causeAnalysis: '直接原因：未保持安全车距；间接原因：培训不足',
};

const COMPLETE_RECORD = {
  investigator: '测试调查员',
  investigateDate: '2026-12-01',
  processDetail: '现场勘查与取证',
  findings: '发现未保持安全距离',
  conclusion: '当事人负主要责任',
};

async function addInvestigation(accidentId, record = COMPLETE_RECORD) {
  const r = await pool.query(
    `INSERT INTO accident_investigations
       (accident_id, investigator, investigate_date, process_detail, findings, conclusion)
     VALUES ($1,$2,$3,$4,$5,$6) RETURNING id`,
    [
      accidentId,
      record.investigator ?? null,
      record.investigateDate ?? record.investigate_date ?? null,
      record.processDetail ?? null,
      record.findings ?? null,
      record.conclusion ?? null,
    ],
  );
  return r.rows[0].id;
}

async function addRectification(accidentId, statusCn = '已通过') {
  const verified = statusCn === '已通过';
  const r = await pool.query(
    `INSERT INTO accident_rectifications
       (accident_id, measure, deadline, status, verified_by, verified_at)
     VALUES ($1, 'FIX01 定向测试整改措施', '2026-12-31', $2, $3, $4)
     RETURNING id`,
    [accidentId, statusCn, verified ? '测试验证人' : null, verified ? new Date() : null],
  );
  return r.rows[0].id;
}

function closeAccident(id, token = managerToken, body = {}) {
  return request(app)
    .post(`/api/accidents/${id}/close`)
    .set('Authorization', `Bearer ${token}`)
    .send(body);
}

function expectRejected(res, keyword) {
  expect(res.status).toBe(200);
  expect(res.body.success).toBe(false);
  expect(res.body.code).toBe(-1);
  if (keyword) expect(res.body.message).toContain(keyword);
  return res.body;
}

async function accidentState(id) {
  const r = await pool.query('SELECT status, close_date FROM accidents WHERE id = $1', [id]);
  return r.rows[0];
}

beforeAll(async () => {
  await db.testConnection();
  expect(db.isConnected()).toBe(true);
  const dbName = (await pool.query('SELECT current_database() AS db')).rows[0].db;
  expect(dbName).toBe(DB_EXPECTED);

  const pick = async (role) => (await pool.query(
    'SELECT id, username, role, real_name FROM users WHERE role = $1 AND is_active = true ORDER BY id LIMIT 1',
    [role],
  )).rows[0];
  const admin = await pick('admin');
  const manager = await pick('hse_manager');
  const viewer = await pick('viewer');
  expect(admin).toBeDefined();
  expect(manager).toBeDefined();
  expect(viewer).toBeDefined();

  adminToken = generateAccessToken({ id: admin.id, username: admin.username, role: admin.role, realName: admin.real_name });
  managerToken = generateAccessToken({ id: manager.id, username: manager.username, role: manager.role, realName: manager.real_name });
  viewerToken = generateAccessToken({ id: viewer.id, username: viewer.username, role: viewer.role, realName: viewer.real_name });

  app = buildApp();
  await cleanupPrefix();
  expect((await pool.query('SELECT count(*)::int AS c FROM accidents WHERE description LIKE $1', [`${PREFIX}%`])).rows[0].c).toBe(0);
});

afterAll(async () => {
  await cleanupPrefix();
  expect((await pool.query('SELECT count(*)::int AS c FROM accidents WHERE description LIKE $1', [`${PREFIX}%`])).rows[0].c).toBe(0);
});

describe('WP-01/WP-03 调查完整性硬条件', () => {
  test('无调查摘要、无结构化调查记录 → 拒绝结案', async () => {
    const id = await createAccident('无任何调查证据');
    await addRectification(id);
    const res = await closeAccident(id);
    expectRejected(res, '调查证据缺失');
    expect((await accidentState(id)).status).toBe('处理中');
  });

  test('仅填写调查负责人 → 拒绝结案', async () => {
    const id = await createAccident('仅调查负责人', { summary: { investigator: '张三' } });
    await addRectification(id);
    expectRejected(await closeAccident(id), '调查过程');
    expect((await accidentState(id)).status).toBe('处理中');
  });

  test('调查摘要缺少原因分析 → 拒绝结案', async () => {
    const id = await createAccident('摘要缺原因', {
      summary: { investigator: '张三', investigationProcess: '现场勘查' },
    });
    await addRectification(id);
    expectRejected(await closeAccident(id), '原因分析');
  });

  test('结构化调查记录不完整 → 拒绝结案（摘要完整也不得绕过台账）', async () => {
    const id = await createAccident('台账不完整', { summary: COMPLETE_SUMMARY });
    await addRectification(id);
    await addInvestigation(id, { ...COMPLETE_RECORD, findings: '', conclusion: '' });
    const body = expectRejected(await closeAccident(id), '无完整记录');
    expect(body.message).toContain('调查发现');
    expect((await accidentState(id)).status).toBe('处理中');
  });

  test('结构化调查记录已删除 → 不计入完整调查', async () => {
    const id = await createAccident('台账已删除');
    await addRectification(id);
    const iid = await addInvestigation(id);
    await pool.query('UPDATE accident_investigations SET is_deleted = true WHERE id = $1', [iid]);
    expectRejected(await closeAccident(id), '调查证据缺失');
    expect((await accidentState(id)).status).toBe('处理中');
  });

  test('调查完整但无整改措施 → 拒绝结案', async () => {
    const id = await createAccident('无整改措施');
    await addInvestigation(id);
    expectRejected(await closeAccident(id), '未登记整改措施');
  });

  test('调查完整但整改未验证 → 拒绝结案', async () => {
    const id = await createAccident('整改未验证');
    await addInvestigation(id);
    await addRectification(id, '待整改');
    expectRejected(await closeAccident(id), '未验证通过');
    expect((await accidentState(id)).status).toBe('处理中');
  });

  test('调查完整且整改全部验证通过 → hse_manager 允许结案', async () => {
    const id = await createAccident('完整结案');
    await addInvestigation(id);
    await addRectification(id, '已通过');
    const res = await closeAccident(id, managerToken);
    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(res.body.data.status).toBe('closed');
    const state = await accidentState(id);
    expect(state.status).toBe('已结案');
    expect(state.close_date).not.toBeNull();
    const versions = await pool.query(
      "SELECT change_type FROM accident_versions WHERE accident_id = $1 ORDER BY id DESC LIMIT 1",
      [id],
    );
    expect(versions.rows[0].change_type).toBe('status');
  });

  test('历史摘要完整（无结构化记录）→ admin 允许结案（兼容历史数据）', async () => {
    const id = await createAccident('历史摘要完整', { summary: COMPLETE_SUMMARY });
    await addRectification(id, '已通过');
    const res = await closeAccident(id, adminToken);
    expect(res.body.success).toBe(true);
    expect((await accidentState(id)).status).toBe('已结案');
  });

  test('已结案事故重复结案 → 拒绝', async () => {
    const id = await createAccident('重复结案', {
      status: '已结案', summary: COMPLETE_SUMMARY, closed: true,
    });
    await addRectification(id, '已通过');
    expectRejected(await closeAccident(id), '重复结案');
  });

  test('事故状态不允许结案（调查中）→ 拒绝', async () => {
    const id = await createAccident('调查中结案', { status: '调查中', summary: COMPLETE_SUMMARY });
    await addRectification(id, '已通过');
    expectRejected(await closeAccident(id), '仅“处理中”');
  });
});

describe('WP-02 事务回滚', () => {
  test('结案事务中途失败 → 事故状态与版本完整回滚', async () => {
    const id = await createAccident('事务回滚');
    await addInvestigation(id);
    await addRectification(id, '已通过');
    const versionsBefore = (await pool.query(
      'SELECT count(*)::int AS c FROM accident_versions WHERE accident_id = $1', [id],
    )).rows[0].c;

    const res = await closeAccident(id, managerToken, { closeDate: 'not-a-date' });
    expect(res.status).toBe(200);
    expect(res.body.success).toBe(false);

    const state = await accidentState(id);
    expect(state.status).toBe('处理中');
    expect(state.close_date).toBeNull();
    const versionsAfter = (await pool.query(
      'SELECT count(*)::int AS c FROM accident_versions WHERE accident_id = $1', [id],
    )).rows[0].c;
    expect(versionsAfter).toBe(versionsBefore);
  });
});

describe('WP-04 调查记录维护与结案并发', () => {
  async function deleteCloseRace(label) {
    const id = await createAccident(label);
    const iid = await addInvestigation(id);
    await addRectification(id, '已通过');
    const [delRes, closeRes] = await Promise.all([
      request(app).delete(`/api/accidents/${id}/investigations/${iid}`)
        .set('Authorization', `Bearer ${adminToken}`),
      closeAccident(id, managerToken),
    ]);
    const delOk = delRes.body.success === true;
    const closeOk = closeRes.body.success === true;
    expect(delOk && closeOk).toBe(false);

    const rec = (await pool.query('SELECT is_deleted FROM accident_investigations WHERE id = $1', [iid])).rows[0];
    const state = await accidentState(id);
    if (closeOk) {
      expect(state.status).toBe('已结案');
      expect(rec.is_deleted).toBe(false);
    } else {
      expect(delOk).toBe(true);
      expect(state.status).toBe('处理中');
      expect(rec.is_deleted).toBe(true);
      expect(closeRes.body.message).toContain('调查');
    }
  }

  test('删除调查记录与结案并发 → 不得绕过调查完整性校验（3 轮）', async () => {
    await deleteCloseRace('并发删除1');
    await deleteCloseRace('并发删除2');
    await deleteCloseRace('并发删除3');
  });

  test('修改调查记录为不完整与结案并发 → 不得绕过（3 轮）', async () => {
    for (const round of [1, 2, 3]) {
      const id = await createAccident(`并发修改${round}`);
      const iid = await addInvestigation(id);
      await addRectification(id, '已通过');
      const [updRes, closeRes] = await Promise.all([
        request(app).put(`/api/accidents/${id}/investigations/${iid}`)
          .set('Authorization', `Bearer ${adminToken}`)
          .send({ findings: '', conclusion: '' }),
        closeAccident(id, managerToken),
      ]);
      const updOk = updRes.body.success === true;
      const closeOk = closeRes.body.success === true;
      expect(updOk && closeOk).toBe(false);

      const rec = (await pool.query(
        'SELECT findings, conclusion FROM accident_investigations WHERE id = $1', [iid],
      )).rows[0];
      const state = await accidentState(id);
      if (closeOk) {
        expect(state.status).toBe('已结案');
        expect(rec.findings).toBe(COMPLETE_RECORD.findings);
        expect(rec.conclusion).toBe(COMPLETE_RECORD.conclusion);
      } else {
        expect(updOk).toBe(true);
        expect(state.status).toBe('处理中');
        expect(rec.findings).toBe('');
        expect(closeRes.body.message).toContain('调查');
      }
    }
  });

  test('新增调查记录与结案并发（事故行锁串行化）→ 结案必须读取最新证据', async () => {
    const id = await createAccident('并发新增');
    await addRectification(id, '已通过');

    const client = await pool.connect();
    let closeSettled = false;
    let closePromise;
    try {
      await client.query('BEGIN');
      await client.query('SELECT id FROM accidents WHERE id = $1 FOR UPDATE', [id]);
      closePromise = closeAccident(id, managerToken);
      closePromise.then(() => { closeSettled = true; }, () => { closeSettled = true; });
      await delay(300);
      // 结案请求已发出但被事故行锁阻塞，尚未完成
      expect(closeSettled).toBe(false);
      await client.query(
        `INSERT INTO accident_investigations
           (accident_id, investigator, investigate_date, process_detail, findings, conclusion)
         VALUES ($1, $2, $3, $4, $5, $6)`,
        [id, COMPLETE_RECORD.investigator, COMPLETE_RECORD.investigateDate,
          COMPLETE_RECORD.processDetail, COMPLETE_RECORD.findings, COMPLETE_RECORD.conclusion],
      );
      await client.query('COMMIT');
    } finally {
      client.release();
    }

    const closeRes = await closePromise;
    expect(closeRes.body.success).toBe(true);
    expect((await accidentState(id)).status).toBe('已结案');
  });

  test('删除调查记录与结案串行化 → 结案在锁释放后必须重新判定并拒绝', async () => {
    const id = await createAccident('串行删除');
    const iid = await addInvestigation(id);
    await addRectification(id, '已通过');

    const client = await pool.connect();
    let closePromise;
    try {
      await client.query('BEGIN');
      await client.query('SELECT id FROM accidents WHERE id = $1 FOR UPDATE', [id]);
      closePromise = closeAccident(id, managerToken);
      await delay(300);
      await client.query('UPDATE accident_investigations SET is_deleted = true WHERE id = $1', [iid]);
      await client.query('COMMIT');
    } finally {
      client.release();
    }

    const closeRes = await closePromise;
    expect(closeRes.body.success).toBe(false);
    expect(closeRes.body.message).toContain('调查');
    expect((await accidentState(id)).status).toBe('处理中');
  });
});

describe('权限边界（不得扩大 hse_manager / viewer 写权限）', () => {
  test('viewer 结案与调查记录写入 403', async () => {
    const id = await createAccident('viewer边界');
    const closeRes = await closeAccident(id, viewerToken);
    expect(closeRes.status).toBe(403);

    const invRes = await request(app)
      .post(`/api/accidents/${id}/investigations`)
      .set('Authorization', `Bearer ${viewerToken}`)
      .send(COMPLETE_RECORD);
    expect(invRes.status).toBe(403);
  });
});
