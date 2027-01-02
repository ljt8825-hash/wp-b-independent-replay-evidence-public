'use strict';
const { resolveTestDatabaseName } = require('../../scripts/integration-gate');
const resolvedTestDb = resolveTestDatabaseName(process.env, 'test_hse_t0b_pkg4_01');
process.env.R03_TEST_PG_DBNAME = resolvedTestDb; process.env.DB_NAME = resolvedTestDb; process.env.DB_DATABASE = resolvedTestDb;
// R04 T0B PKG-4 真实 PostgreSQL 集成/并发测试（默认隔离库 test_hse_t0b_pkg4_01，支持合法 test_* env 参数化）。
// 连库后强制核验 current_database()，绝不触碰其他库；storage 全程 MockAttachmentStorage，绝不真实删除任何 COS 对象。

const crypto = require('crypto');
const { pool, testConnection } = require('../../config/db');
const { MockAttachmentStorage } = require('../../services/attachmentStorage');
const attachmentService = require('../../services/attachmentService');
const {
  processTwoPhaseOrphanCleanup,
  processDueCompensationTasks,
} = require('../../services/attachmentGcService');
const hazardService = require('../../services/hazardService');

const EXPECTED_DB = process.env.R03_TEST_PG_DBNAME;
const RUN = crypto.randomBytes(6).toString('hex');
const KEY_PREFIX = `pkg4-t0b-${RUN}/`;
const PNG_BYTES = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
  'base64'
);
const SHA256 = crypto.createHash('sha256').update(PNG_BYTES).digest('hex');

const createdAttachmentIds = [];
const createdTaskKeys = [];
const createdActivityIds = [];
const createdUserIds = [];
const createdEmployeeIds = [];
let hazardAttachTableExistedBefore = true;
let hazardVerTableExistedBefore = true;

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function makeEmployee() {
  const code = `P4${RUN.slice(0, 6)}${crypto.randomBytes(2).toString('hex')}`;
  const r = await pool.query('INSERT INTO public.employee (employee_code, name, department) VALUES ($1, $2, $3) RETURNING id', [
    code,
    'P4员工' + RUN.slice(0, 3),
    '青山镇片区',
  ]);
  const id = Number(r.rows[0].id);
  createdEmployeeIds.push(id);
  return id;
}

async function makeUser(employeeId, department = '青山镇片区') {
  const username = `p4_${RUN}_${crypto.randomBytes(2).toString('hex')}`.slice(0, 45);
  const r = await pool.query(
    'INSERT INTO public.users (username, password_hash, real_name, role, department, is_active) VALUES ($1, $2, $3, $4, $5, true) RETURNING id, username, real_name',
    [username, 'x'.repeat(60), 'P4测试员', 'township_manager', department]
  );
  const row = r.rows[0];
  createdUserIds.push(Number(row.id));
  return { id: Number(row.id), username: row.username, realName: row.real_name, role: 'township_manager', department };
}

async function makeActivity(userId, employeeId) {
  const r = await pool.query(
    `INSERT INTO public.training_activity_records
      (record_no, batch_no, activity_kind, state_code, submitter_user_id, submitter_employee_id, submitter_name, submitter_dept, town, month, client_request_id)
     VALUES ($1, $2, 'monthly_training', 'uploaded', $3, $4, 'P4测试', '青山镇片区', '青山镇', '2026-12', $5) RETURNING id`,
    [`P4R${RUN.slice(0, 4)}${crypto.randomBytes(3).toString('hex')}`, `P4B${RUN}`.slice(0, 30), userId, employeeId, `pkg4-${RUN}-${crypto.randomUUID()}`]
  );
  const id = Number(r.rows[0].id);
  createdActivityIds.push(id);
  return id;
}

async function insertAttachmentRow({ userId, employeeId, status = 'staging', bizType = null, bizId = null, ageDays = 10 }) {
  const objectKey = `${KEY_PREFIX}${crypto.randomUUID()}.png`;
  const r = await pool.query(
    `INSERT INTO public.biz_attachments
      (biz_type, biz_id, slot, storage_provider, bucket, object_key, original_name, mime_type, size_bytes, sha256, status, uploader_user_id, uploader_employee_id, bound_at, created_at)
     VALUES ($1, $2, 'scene', 'mock', 'pkg4-test-private-bucket', $3, '测试图.png', 'image/png', $4, $5, $6::varchar, $7, $8, $10::timestamptz,
             now() - ($9::int * interval '1 day'))
     RETURNING id, bucket, object_key, status`,
    [bizType, bizId, objectKey, PNG_BYTES.length, SHA256, status, userId, employeeId, ageDays, status === 'bound' ? new Date() : null]
  );
  const row = r.rows[0];
  row.id = Number(row.id);
  createdAttachmentIds.push(row.id);
  return row;
}

async function putMockObject(storage, row) {
  await storage.put({ bucket: row.bucket, key: row.object_key, body: PNG_BYTES, contentType: 'image/png' });
}

describe('R04 T0B PKG-4 附件安全与文件路由治理（真实 PG test_hse_t0b_pkg4_01）', () => {
  beforeAll(async () => {
    await testConnection();
    const dbRes = await pool.query('SELECT current_database() AS db, pg_backend_pid() AS pid');
    if (dbRes.rows[0].db !== EXPECTED_DB) {
      throw new Error(`安全门拒绝：当前数据库为 ${dbRes.rows[0].db}，预期仅允许 ${EXPECTED_DB}`);
    }
    const reg = await pool.query(`SELECT to_regclass('public.attachment_storage_gc_tasks') AS t`);
    if (!reg.rows[0].t) {
      throw new Error('迁移 005 尚未应用：attachment_storage_gc_tasks 不存在');
    }
    const pre = await pool.query(
      `SELECT to_regclass('public.hazard_attachments') AS a, to_regclass('public.hazard_versions') AS v`
    );
    hazardAttachTableExistedBefore = Boolean(pre.rows[0].a);
    hazardVerTableExistedBefore = Boolean(pre.rows[0].v);
  });

  beforeEach(async () => {
    // 本表为 PKG-4 专属技术表，测试前清空避免单用例间任务互相干扰，保证同库连续多轮确定执行
    await pool.query('DELETE FROM public.attachment_storage_gc_tasks');
    await pool.query('DELETE FROM public.biz_attachments WHERE bucket = $1', ['pkg4-test-private-bucket']);
  });

  afterAll(async () => {
    // 逆依赖顺序清理本套件全部测试数据，保持数据库连续跑两遍幂等干净
    if (createdTaskKeys.length) {
      await pool.query('DELETE FROM public.attachment_storage_gc_tasks WHERE object_key = ANY($1::varchar[])', [createdTaskKeys]);
    }
    await pool.query(`DELETE FROM public.attachment_storage_gc_tasks WHERE object_key LIKE $1`, [KEY_PREFIX + '%']);
    if (createdAttachmentIds.length) {
      await pool.query('DELETE FROM public.biz_attachments WHERE id = ANY($1::bigint[])', [createdAttachmentIds]);
    }
    // 兜底清理补偿任务中可能仍残留的关联（attachment_id ON DELETE SET NULL 不影响对象键精确清理）
    await pool.query('DELETE FROM public.attachment_storage_gc_tasks WHERE bucket = $1', ['pkg4-test-private-bucket']);
    if (!hazardAttachTableExistedBefore) {
      await pool.query('DROP TABLE IF EXISTS public.hazard_attachments');
    } else {
      await pool.query('DELETE FROM public.hazard_attachments WHERE filename LIKE $1', [`pkg4_${RUN}_%`]);
    }
    if (!hazardVerTableExistedBefore) {
      await pool.query('DROP TABLE IF EXISTS public.hazard_versions');
    } else {
      await pool.query('DELETE FROM public.hazard_versions WHERE change_summary LIKE $1', [`%${RUN}%`]);
    }
    if (createdAttachmentIds.length) {
      await pool.query('DELETE FROM public.biz_attachments WHERE id = ANY($1::bigint[])', [createdAttachmentIds]).catch(() => {});
    }
    if (createdActivityIds.length) {
      await pool.query('DELETE FROM public.pg_sync_outbox WHERE aggregate_id = ANY($1::bigint[])', [createdActivityIds]).catch(() => {});
      await pool.query('DELETE FROM public.training_activity_records WHERE id = ANY($1::bigint[])', [createdActivityIds]);
    }
    await pool.query('DELETE FROM public.pg_sync_outbox WHERE payload->>\'tag\' LIKE $1', [`${RUN}%`]).catch(() => {});
    if (createdUserIds.length) {
      await pool.query('DELETE FROM public.users WHERE id = ANY($1::int[])', [createdUserIds]);
    }
    if (createdEmployeeIds.length) {
      await pool.query('DELETE FROM public.employee WHERE id = ANY($1::bigint[])', [createdEmployeeIds]);
    }
    await pool.end();
  });

  test('并发两事务（独立后端连接）竞争：业务绑定持锁先行时，孤儿清理 SKIP LOCKED 跳过绝不误删已绑定对象', async () => {
    const empId = await makeEmployee();
    const u = await makeUser(empId);
    const activityId = await makeActivity(u.id, empId);

    const attLock = await insertAttachmentRow({ userId: u.id, employeeId: empId, ageDays: 12 });
    const attFree = await insertAttachmentRow({ userId: u.id, employeeId: empId, ageDays: 12 });
    const storage = new MockAttachmentStorage({ bucket: 'pkg4-test-private-bucket' });
    await putMockObject(storage, attLock);
    await putMockObject(storage, attFree);
    const delSpy = jest.spyOn(storage, 'delete');

    const clientB = await pool.connect(); // 独立后端连接（业务绑定事务）
    const binderLocked = deferred();
    const releaseBinder = deferred();
    const mainPidRes = await pool.query('SELECT pg_backend_pid() AS pid');

    try {
      await clientB.query('BEGIN');
      const pidBRes = await clientB.query('SELECT pg_backend_pid() AS pid');
      expect(Number(pidBRes.rows[0].pid)).not.toBe(Number(mainPidRes.rows[0].pid)); // 证明两独立 PG 后端连接

      // 业务侧持有 FOR UPDATE 行锁（与 bindAttachments 相同行锁协议），尚未提交
      const lockedRows = await clientB.query(
        'SELECT id, status FROM public.biz_attachments WHERE id = ANY($1::bigint[]) FOR UPDATE',
        [[attLock.id]]
      );
      expect(lockedRows.rows[0].status).toBe('staging');

      binderLocked.resolve();
      await binderLocked.promise;

      // GC 在另一个连接上执行两阶段清理：必须跳过被锁行 attLock，同时能正常清理无锁孤儿 attFree
      const gcPromise = attachmentService.cleanupOrphanAttachments({
        db: pool,
        storage,
        olderThanDays: 7,
        batchSize: 50,
      });

      // 等一小段确认 GC 未卡死在行锁上（SKIP LOCKED 应立即跳过被锁行）
      const earlySettled = await Promise.race([
        gcPromise.then(() => 'settled', () => 'settled'),
        new Promise((r) => setTimeout(() => r('pending'), 1500)),
      ]);
      expect(earlySettled).toBe('settled');

      // 业务事务提交绑定
      await clientB.query(
        `UPDATE public.biz_attachments SET status='bound', biz_type='training_activity', biz_id=$2, bound_at=now(), updated_at=now() WHERE id=$1`,
        [attLock.id, activityId]
      );
      await clientB.query('COMMIT');
      releaseBinder.resolve();

      const gcRes = await gcPromise;
      expect(gcRes.failed).toBe(0);
      expect(gcRes.markedOrphan).toBeGreaterThanOrEqual(1);

      const lockAfter = await pool.query('SELECT status, biz_id FROM public.biz_attachments WHERE id=$1', [attLock.id]);
      expect(lockAfter.rows[0].status).toBe('bound');
      expect(Number(lockAfter.rows[0].biz_id)).toBe(activityId);
      // 核心断言：已绑定对象的 COS delete 从未被调用，对象仍存在
      expect(storage.objects.has(attLock.object_key)).toBe(true);
      const deletedKeys = delSpy.mock.calls.map((c) => c[0] && c[0].key);
      expect(deletedKeys).not.toContain(attLock.object_key);

      // 真正无锁无绑定的 attFree 被两阶段清理
      const freeAfter = await pool.query('SELECT status FROM public.biz_attachments WHERE id=$1', [attFree.id]);
      expect(freeAfter.rows[0].status).toBe('orphan');
      expect(storage.objects.has(attFree.object_key)).toBe(false);
    } finally {
      try { await clientB.query('ROLLBACK'); } catch (_e) { /* ignore */ }
      clientB.release();
      delSpy.mockRestore();
    }
  });

  test('交错时序二：GC 先认领后业务 bindAttachments 必须失败；即使外部 SQL 强改 bound，删前复核也拒绝删除 COS', async () => {
    const empId = await makeEmployee();
    const u = await makeUser(empId);
    const activityId = await makeActivity(u.id, empId);

    // B1: GC 认领后调用真实 bindAttachments —— 因状态已为 orphan 而拒绝绑定
    const attAfterClaim = await insertAttachmentRow({ userId: u.id, employeeId: empId, ageDays: 11 });
    // B2: 认领提交后、删前复核前被独立连接强制改为 bound（模拟异常写入路径）—— 删前复核拦截删除
    const attRogueBound = await insertAttachmentRow({ userId: u.id, employeeId: empId, ageDays: 11 });
    const attClean = await insertAttachmentRow({ userId: u.id, employeeId: empId, ageDays: 11 });

    const storage = new MockAttachmentStorage({ bucket: 'pkg4-test-private-bucket' });
    for (const r of [attAfterClaim, attRogueBound, attClean]) await putMockObject(storage, r);

    const clientB = await pool.connect();
    let bindAttempted = false;
    let bindRejectedError = null;
    let rogueFlipped = false;
    const origDelete = storage.delete.bind(storage);

    // 包装 storage.delete：在真正删除 attAfterClaim 对象前，用独立连接 B 执行真实 bindAttachments 尝试绑定
    storage.delete = async (args) => {
      if (!bindAttempted && args.key === attAfterClaim.object_key) {
        bindAttempted = true;
        await clientB.query('BEGIN');
        try {
          await attachmentService.bindAttachments(clientB, {
            attachmentIds: [attAfterClaim.id],
            bizType: 'training_activity',
            bizId: activityId,
            userId: u.id,
          });
          await clientB.query('COMMIT');
        } catch (e) {
          bindRejectedError = e;
          await clientB.query('ROLLBACK').catch(() => {});
        }
      }
      return origDelete(args);
    };

    // 包装 pool.query：在 attRogueBound 的删前复核 SELECT 之前，用另一个独立 client 将其强改为 bound 并提交
    const clientRogue = await pool.connect();
    const wrappedPool = {
      connect: pool.connect.bind(pool),
      query: async (sql, params) => {
        if (
          !rogueFlipped &&
          /SELECT id, bucket, object_key, status, biz_type, biz_id FROM public\.biz_attachments WHERE id = \$1/.test(String(sql)) &&
          Number(params[0]) === attRogueBound.id
        ) {
          rogueFlipped = true;
          await clientRogue.query(
            `UPDATE public.biz_attachments SET status='bound', biz_type='training_activity', biz_id=$2, bound_at=now(), updated_at=now() WHERE id=$1`,
            [attRogueBound.id, activityId]
          );
        }
        return pool.query(sql, params);
      },
    };

    try {
      const r = await processTwoPhaseOrphanCleanup({ db: wrappedPool, pool: wrappedPool, storage, olderThanDays: 7 });
      expect(bindAttempted).toBe(true);
      expect(bindRejectedError).toBeTruthy();
      expect(bindRejectedError.httpStatus || (bindRejectedError.error && bindRejectedError.error.code)).toBe(400);
      expect(rogueFlipped).toBe(true);

      // attAfterClaim：bindAttachments 拒绝绑定，真正孤儿对象被清理
      const s1 = await pool.query('SELECT status, biz_id FROM public.biz_attachments WHERE id=$1', [attAfterClaim.id]);
      expect(s1.rows[0].status).toBe('orphan');
      expect(s1.rows[0].biz_id).toBeNull();
      expect(storage.objects.has(attAfterClaim.object_key)).toBe(false);

      // attRogueBound：外部 SQL 抢先改为 bound 后，删前复核跳过 -> COS 对象绝不删除！
      const s2 = await pool.query('SELECT status, biz_id FROM public.biz_attachments WHERE id=$1', [attRogueBound.id]);
      expect(s2.rows[0].status).toBe('bound');
      expect(storage.objects.has(attRogueBound.object_key)).toBe(true);

      // attClean：真正无绑定孤儿被正常清理
      expect(r.failed).toBe(0);
      expect(storage.objects.has(attClean.object_key)).toBe(false);
    } finally {
      clientB.release();
      clientRogue.release();
    }
  });

  test('上传 DB insert 失败但 COS put 成功：即时删除失败后补偿任务持久落库，补偿处理器清理残留且不碰已绑定对象', async () => {
    const empId = await makeEmployee();
    const u = await makeUser(empId);
    const storage = new MockAttachmentStorage({ bucket: 'pkg4-test-private-bucket' });

    // 强制首次 DB INSERT 失败，且首次即时 COS delete 失败（触发持久化补偿写入）
    storage.failNext('delete');
    const failingDb = {
      query: (sql, params) => {
        if (/^INSERT INTO public\.biz_attachments/i.test(String(sql))) {
          return Promise.reject(new Error(`simulated pg insert failure tag=${RUN}`));
        }
        return pool.query(sql, params);
      },
    };

    let caught = null;
    const errSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
    try {
      await attachmentService.uploadAttachment({
        db: failingDb, // 失败外层句柄
        gcDb: pool, // 可靠外层连接池（非 aborted 事务）
        storage,
        actor: { userId: u.id, employeeId: empId },
        file: { buffer: PNG_BYTES, originalname: '补偿验证.png', mimetype: 'image/png' },
        slot: 'scene',
        env: 'test',
      });
    } catch (e) {
      caught = e;
    } finally {
      errSpy.mockRestore();
    }

    expect(caught).toBeTruthy();
    const orphanKey = caught.orphanObjectKey;
    expect(typeof orphanKey).toBe('string');
    expect(orphanKey.includes('test')).toBe(true);
    createdTaskKeys.push(orphanKey);

    // DB 中没有该附件业务行，但 COS 对象仍在；补偿任务表必须有持久 pending 记录
    const attRows = await pool.query('SELECT id FROM public.biz_attachments WHERE object_key=$1', [orphanKey]);
    expect(attRows.rows.length).toBe(0);

    const tRes = await pool.query(
      `SELECT id, task_type, status, attempts, bucket, object_key, attachment_id, reason FROM public.attachment_storage_gc_tasks WHERE object_key=$1`,
      [orphanKey]
    );
    expect(tRes.rows.length).toBe(1);
    expect(tRes.rows[0].status).toBe('pending');
    expect(tRes.rows[0].task_type).toBe('compensate_upload');
    expect(tRes.rows[0].reason).toBe('upload_db_insert_failed');
    expect(storage.objects.has(orphanKey)).toBe(true);

    // 放入一个已被 bound 引用的对照对象 + 对应补偿任务，验证处理器绝不清除已绑定对象
    const boundObjKey = `${KEY_PREFIX}bound-decoy-${crypto.randomUUID()}.png`;
    await storage.put({ bucket: 'pkg4-test-private-bucket', key: boundObjKey, body: PNG_BYTES, contentType: 'image/png' });
    const boundRow = await insertAttachmentRow({
      userId: u.id,
      employeeId: empId,
      status: 'bound',
      bizType: 'training_activity',
      bizId: 999999,
      ageDays: 1,
    });
    await pool.query('UPDATE public.biz_attachments SET object_key=$1 WHERE id=$2', [boundObjKey, boundRow.id]);
    // 同步更新 createdAttachmentIds 对应 object_key（afterAll 按 id 删除行，无影响）
    createdTaskKeys.push(boundObjKey);
    await pool.query(
      `INSERT INTO public.attachment_storage_gc_tasks (task_type, bucket, object_key, reason, next_retry_at) VALUES ('compensate_delete', 'pkg4-test-private-bucket', $1, 'decoy_test', now() - interval '1 minute')`,
      [boundObjKey]
    );

    // 立即跑（next_retry_at 为未来）不应处理 orphanKey 任务
    const early = await processDueCompensationTasks({ pool, storage, batchSize: 100, maxAttempts: 5, now: new Date() });
    // orphanKey 的 next_retry_at 在 ~now+60s，不应被本轮 picked（decoy 会被 picked 并跳过删除）
    expect(early.picked).toBeLessThan(2);

    // 推进 now 至 10 分钟后：补偿任务到期执行
    const futureNow = new Date(Date.now() + 10 * 60 * 1000);
    const done = await processDueCompensationTasks({ pool, storage, batchSize: 100, maxAttempts: 5, now: futureNow });

    const afterTask = await pool.query('SELECT status, attempts FROM public.attachment_storage_gc_tasks WHERE object_key=$1', [orphanKey]);
    expect(afterTask.rows[0].status).toBe('done');
    expect(afterTask.rows[0].attempts).toBeGreaterThanOrEqual(1);
    expect(storage.objects.has(orphanKey)).toBe(false); // 未绑定残留对象被物理清理

    // bound 对象仍然存在且未被删除
    expect(storage.objects.has(boundObjKey)).toBe(true);
    expect(done.succeeded).toBeGreaterThanOrEqual(1);
  });

  test('补偿任务在真实 PG 中按指数退避 next_retry_at 重试、达到 maxAttempts 进入 dead 不再重试', async () => {
    const objKey = `${KEY_PREFIX}backoff-${crypto.randomUUID()}.png`;
    createdTaskKeys.push(objKey);
    const storage = new MockAttachmentStorage({ bucket: 'pkg4-test-private-bucket' });
    await storage.put({ bucket: 'pkg4-test-private-bucket', key: objKey, body: PNG_BYTES });

    const t0 = Date.now();
    await pool.query(
      `INSERT INTO public.attachment_storage_gc_tasks (task_type, bucket, object_key, reason, next_retry_at, attempts) VALUES ('compensate_upload', 'pkg4-test-private-bucket', $1, 'backoff_test', $2::timestamptz, 0)`,
      [objKey, new Date(t0).toISOString()]
    );
    let delCount = 0;
    const origDel = storage.delete.bind(storage);
    const delSpy = jest.spyOn(storage, 'delete').mockImplementation(async (args) => {
      delCount += 1;
      if (delCount <= 2) throw new Error('simulated COS network failure #pkg4');
      return origDel(args);
    });

    try {
      // 第 1 次：失败 -> attempts=1, next_retry_at = t0 + 5000
      const r1 = await processDueCompensationTasks({
        pool, storage, now: new Date(t0), maxAttempts: 3, retryBaseMs: 5000, retryMaxMs: 30000,
      });
      expect(r1.retryScheduled).toBe(1);
      const q1 = await pool.query('SELECT attempts, status, (next_retry_at AT TIME ZONE \'UTC\')::text AS nra FROM public.attachment_storage_gc_tasks WHERE object_key=$1', [objKey]);
      expect(Number(q1.rows[0].attempts)).toBe(1);
      expect(q1.rows[0].status).toBe('pending');
      const next1 = await pool.query('SELECT EXTRACT(EPOCH FROM next_retry_at)*1000 AS ms FROM public.attachment_storage_gc_tasks WHERE object_key=$1', [objKey]);
      expect(Math.round(Number(next1.rows[0].ms))).toBe(t0 + 5000);

      // t0+1000 未到期：不拉取
      const rEarly = await processDueCompensationTasks({
        pool, storage, now: new Date(t0 + 1000), maxAttempts: 3, retryBaseMs: 5000,
      });
      expect(rEarly.picked).toBe(0);
      expect(delCount).toBe(1);

      // t0+5000 到期第 2 次：失败 -> attempts=2, next_retry_at = t0 + 5000 + 10000
      const r2 = await processDueCompensationTasks({
        pool, storage, now: new Date(t0 + 5000), maxAttempts: 3, retryBaseMs: 5000, retryMaxMs: 30000,
      });
      expect(r2.retryScheduled).toBe(1);
      const next2 = await pool.query('SELECT EXTRACT(EPOCH FROM next_retry_at)*1000 AS ms FROM public.attachment_storage_gc_tasks WHERE object_key=$1', [objKey]);
      expect(Math.round(Number(next2.rows[0].ms))).toBe(t0 + 15000);

      // t0+15000 第 3 次：成功 -> done
      const r3 = await processDueCompensationTasks({
        pool, storage, now: new Date(t0 + 15000), maxAttempts: 3, retryBaseMs: 5000, retryMaxMs: 30000,
      });
      expect(r3.succeeded).toBeGreaterThanOrEqual(1);
      const q3 = await pool.query('SELECT status FROM public.attachment_storage_gc_tasks WHERE object_key=$1', [objKey]);
      expect(q3.rows[0].status).toBe('done');
      expect(storage.objects.has(objKey)).toBe(false);

      // 死信场景：第二个对象永远删除失败，maxAttempts=2 -> dead 且不再拉取
      const deadKey = `${KEY_PREFIX}dead-${crypto.randomUUID()}.png`;
      createdTaskKeys.push(deadKey);
      await storage.put({ bucket: 'pkg4-test-private-bucket', key: deadKey, body: PNG_BYTES });
      await pool.query(
        `INSERT INTO public.attachment_storage_gc_tasks (task_type, bucket, object_key, reason, next_retry_at, attempts) VALUES ('compensate_upload', 'pkg4-test-private-bucket', $1, 'dead_test', $2::timestamptz, 0)`,
        [deadKey, new Date(t0 + 19900).toISOString()]
      );
      delSpy.mockImplementation(async () => { throw new Error('always fails'); });
      await processDueCompensationTasks({ pool, storage, now: new Date(t0 + 20000), maxAttempts: 2, retryBaseMs: 1000 });
      await processDueCompensationTasks({ pool, storage, now: new Date(t0 + 25000), maxAttempts: 2, retryBaseMs: 1000 });
      const deadQ = await pool.query('SELECT status, attempts FROM public.attachment_storage_gc_tasks WHERE object_key=$1', [deadKey]);
      expect(deadQ.rows[0].status).toBe('dead');
      expect(Number(deadQ.rows[0].attempts)).toBe(2);
      const afterDead = await processDueCompensationTasks({ pool, storage, now: new Date(t0 + 999999), maxAttempts: 2, retryBaseMs: 1000 });
      expect(afterDead.picked).toBe(0);
      expect(storage.objects.has(deadKey)).toBe(true); // 死信对象保留等待人工处置，未被误删
    } finally {
      delSpy.mockRestore();
    }
  });

  test('cleanupOrphanAttachments 正常两阶段清理只删真正无绑定的超期孤儿行，bound/新 staging 完好', async () => {
    const empId = await makeEmployee();
    const u = await makeUser(empId);
    const activityId = await makeActivity(u.id, empId);

    const orphanOld = await insertAttachmentRow({ userId: u.id, employeeId: empId, ageDays: 15 });
    const stagingNew = await insertAttachmentRow({ userId: u.id, employeeId: empId, ageDays: 0 });
    const boundOld = await insertAttachmentRow({
      userId: u.id, employeeId: empId, status: 'bound', bizType: 'training_activity', bizId: activityId, ageDays: 30,
    });
    const alreadyOrphan = await insertAttachmentRow({ userId: u.id, employeeId: empId, status: 'orphan', ageDays: 30 });

    const storage = new MockAttachmentStorage({ bucket: 'pkg4-test-private-bucket' });
    for (const r of [orphanOld, stagingNew, boundOld, alreadyOrphan]) await putMockObject(storage, r);

    const res = await attachmentService.cleanupOrphanAttachments({ db: pool, storage, olderThanDays: 7, batchSize: 100 });
    expect(res.failed).toBe(0);
    expect(res.markedOrphan).toBeGreaterThanOrEqual(1);

    expect(storage.objects.has(orphanOld.object_key)).toBe(false);
    expect(storage.objects.has(stagingNew.object_key)).toBe(true);
    expect(storage.objects.has(boundOld.object_key)).toBe(true);
    expect(storage.objects.has(alreadyOrphan.object_key)).toBe(true);

    const stRows = await pool.query('SELECT id, status FROM public.biz_attachments WHERE id = ANY($1::bigint[])', [
      [orphanOld.id, stagingNew.id, boundOld.id, alreadyOrphan.id],
    ]);
    const map = new Map(stRows.rows.map((r) => [Number(r.id), r.status]));
    expect(map.get(orphanOld.id)).toBe('orphan');
    expect(map.get(stagingNew.id)).toBe('staging');
    expect(map.get(boundOld.id)).toBe('bound');
    expect(map.get(alreadyOrphan.id)).toBe('orphan');
  });

  test('hazardService.uploadAttachment 真实 PG：uploaded_by/changed_by 取 req.user 真实姓名且事务提交', async () => {
    const empId = await makeEmployee();
    const u = await makeUser(empId, '安全环保部');
    await pool.query('UPDATE public.users SET real_name=$1, role=$2 WHERE id=$3', ['王安全', 'admin', u.id]);

    const hazardId = 800000 + Math.floor(Math.random() * 90000);
    const filename = `pkg4_${RUN}_${crypto.randomBytes(4).toString('hex')}.pdf`;
    const req = {
      user: { id: u.id, username: u.username, realName: '王安全', role: 'admin' },
      body: { uploaded_by: 'client_forged_admin', version: '3.0' },
      file: { filename, originalname: '隐患整改方案.pdf', size: 2048 },
    };
    // 先查 hazards 表是否存在（isConnected 在测试 setup 下为 true；guardHazardOwnership admin 不查 hazards）
    const res = await hazardService.uploadAttachment(req, { id: hazardId });
    expect(res.__t).toBe('json');
    expect(res.error).toBeUndefined();
    expect(res.payload.uploadedBy).toBe('王安全');

    const q = await pool.query('SELECT uploaded_by, version, is_latest FROM public.hazard_attachments WHERE hazard_id=$1', [hazardId]);
    expect(q.rows.length).toBe(1);
    expect(q.rows[0].uploaded_by).toBe('王安全');
    expect(q.rows[0].version).toBe('3.0');

    const vq = await pool.query('SELECT changed_by FROM public.hazard_versions WHERE hazard_id=$1', [hazardId]);
    expect(vq.rows.length).toBe(1);
    expect(vq.rows[0].changed_by).toBe('王安全');
  });
});
