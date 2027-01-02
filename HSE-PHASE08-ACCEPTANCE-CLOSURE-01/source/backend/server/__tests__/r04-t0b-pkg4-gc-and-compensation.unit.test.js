/**
 * R04 T0B PKG-4 单元测试（一）：两阶段孤儿清理竞态、上传失败持久化补偿、退避重试、签名 URL 过期契约
 * storage 100% 内存/mock，绝不访问真实 COS 或真实数据库。
 */
'use strict';

jest.mock('../config/db', () => ({
  pool: { query: jest.fn() },
  isConnected: () => true,
}));

const crypto = require('crypto');
const {
  processTwoPhaseOrphanCleanup,
  processDueCompensationTasks,
  computeBackoffMs,
  evaluateCompensationDeletion,
  isSafeStorageTarget,
  initAttachmentGcScheduler,
} = require('../services/attachmentGcService');
const { uploadAttachment, getAttachmentDownloadUrl } = require('../services/attachmentService');
const { MockAttachmentStorage, CosXmlStorage } = require('../services/attachmentStorage');

const DAY_MS = 24 * 60 * 60 * 1000;
const PNG_1PX = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
  'base64'
);

function makePoolSimulator({ nowMs = Date.now() } = {}) {
  const state = {
    nowMs,
    nextAttId: 1,
    nextTaskId: 1,
    attachments: [],
    tasks: [],
    queries: [],
  };

  async function query(sql, params = []) {
    const s = String(sql).replace(/\s+/g, ' ').trim();
    state.queries.push({ sql: s, params });

    // 上传 INSERT biz_attachments
    if (/^INSERT INTO public\.biz_attachments/i.test(s) && !s.includes('attachment_storage_gc_tasks')) {
      if (state.failInsertBizAttachments) {
        throw new Error(state.failInsertError || 'simulated db insert failure');
      }
      const id = state.nextAttId++;
      const row = {
        id,
        slot: params[0],
        storage_provider: params[1],
        bucket: params[2],
        object_key: params[3],
        original_name: params[4],
        mime_type: params[5],
        size_bytes: params[6],
        sha256: params[7],
        uploader_user_id: params[8],
        uploader_employee_id: params[9],
        biz_type: null,
        biz_id: null,
        status: 'staging',
        created_at: new Date(state.nowMs),
      };
      state.attachments.push(row);
      return { rows: [Object.assign({}, row)], rowCount: 1 };
    }

    // 阶段一原子认领 CTE
    if (/WITH picked AS \( SELECT id FROM public\.biz_attachments/i.test(s) && /SET status = 'orphan'/i.test(s)) {
      const days = Number(params[0]);
      const limit = Number(params[1]);
      const cutoff = state.nowMs - days * DAY_MS;
      const candidates = state.attachments
        .filter((r) => r.status === 'staging' && r.biz_type == null && r.biz_id == null && new Date(r.created_at).getTime() < cutoff)
        .sort((a, b) => new Date(a.created_at) - new Date(b.created_at))
        .slice(0, limit);
      for (const r of candidates) {
        r.status = 'orphan';
        r.updated_at = new Date(state.nowMs);
      }
      return { rows: candidates.map((r) => ({ id: r.id, bucket: r.bucket, object_key: r.object_key })), rowCount: candidates.length };
    }

    // 阶段二删前复核
    if (/SELECT id, bucket, object_key, status, biz_type, biz_id FROM public\.biz_attachments WHERE id = \$1/i.test(s)) {
      const found = state.attachments.find((r) => Number(r.id) === Number(params[0]));
      return { rows: found ? [Object.assign({}, found)] : [], rowCount: found ? 1 : 0 };
    }

    if (/SELECT \* FROM public\.biz_attachments WHERE id = \$1/i.test(s)) {
      const found = state.attachments.find((r) => Number(r.id) === Number(params[0]));
      return { rows: found ? [Object.assign({}, found)] : [], rowCount: found ? 1 : 0 };
    }

    if (/^UPDATE public\.biz_attachments SET updated_at = now\(\) WHERE id = \$1 AND status = 'orphan'$/i.test(s)) {
      const found = state.attachments.find((r) => Number(r.id) === Number(params[0]) && r.status === 'orphan');
      return { rows: [], rowCount: found ? 1 : 0 };
    }

    // 补偿任务入队 upsert
    if (/^INSERT INTO public\.attachment_storage_gc_tasks/i.test(s)) {
      const [taskType, bucket, objectKey, attId, reason, attempts, nextRetryAt, lastError] = params;
      const existing = state.tasks.find(
        (t) => t.bucket === bucket && t.object_key === objectKey && (t.status === 'pending' || t.status === 'processing')
      );
      if (existing) {
        existing.last_error = lastError;
        const nr = new Date(nextRetryAt).getTime();
        if (nr < new Date(existing.next_retry_at).getTime()) existing.next_retry_at = new Date(nextRetryAt);
        if (existing.attachment_id == null) existing.attachment_id = attId;
        return { rows: [{ id: existing.id }], rowCount: 1 };
      }
      const t = {
        id: state.nextTaskId++,
        task_type: taskType,
        bucket,
        object_key: objectKey,
        attachment_id: attId != null ? Number(attId) : null,
        reason,
        status: 'pending',
        attempts: Number(attempts) || 0,
        next_retry_at: new Date(nextRetryAt),
        locked_at: null,
        locked_by: null,
        last_error: lastError,
        created_at: new Date(state.nowMs),
        updated_at: new Date(state.nowMs),
      };
      state.tasks.push(t);
      return { rows: [{ id: t.id }], rowCount: 1 };
    }

    // 孤儿直接清理成功后顺带关闭同对象活跃任务
    if (/^UPDATE public\.attachment_storage_gc_tasks SET status='done', locked_at=NULL, locked_by=NULL, updated_at=now\(\) WHERE bucket=\$1/i.test(s)) {
      for (const t of state.tasks) {
        if (t.bucket === params[0] && t.object_key === params[1] && (t.status === 'pending' || t.status === 'processing')) {
          t.status = 'done';
          t.locked_at = null;
          t.locked_by = null;
        }
      }
      return { rows: [], rowCount: 0 };
    }

    // EXPIRE_EXHAUSTED_SQL
    if (/last_error = COALESCE\(last_error, 'max attempts exhausted'\)/i.test(s)) {
      const now = new Date(params[0]).getTime();
      const maxA = Number(params[1]);
      for (const t of state.tasks) {
        if (t.status === 'pending' && new Date(t.next_retry_at).getTime() <= now && t.attempts >= maxA) {
          t.status = 'dead';
          t.locked_at = null;
          t.locked_by = null;
        }
      }
      return { rows: [], rowCount: 0 };
    }

    // CLAIM_DUE_TASKS_SQL
    if (/UPDATE public\.attachment_storage_gc_tasks t SET status = 'processing'/i.test(s)) {
      const now = new Date(params[0]).getTime();
      const stale = new Date(params[1]).getTime();
      const maxA = Number(params[2]);
      const limit = Number(params[3]);
      const workerId = params[4];
      const due = state.tasks
        .filter(
          (t) =>
            ((t.status === 'pending' && new Date(t.next_retry_at).getTime() <= now) ||
              (t.status === 'processing' && t.locked_at && new Date(t.locked_at).getTime() < stale)) &&
            t.attempts < maxA
        )
        .sort((a, b) => new Date(a.next_retry_at) - new Date(b.next_retry_at))
        .slice(0, limit);
      for (const t of due) {
        t.status = 'processing';
        t.locked_at = new Date(now);
        t.locked_by = workerId;
        t.attempts += 1;
        t.updated_at = new Date(now);
      }
      return {
        rows: due.map((t) => ({
          id: t.id,
          task_type: t.task_type,
          bucket: t.bucket,
          object_key: t.object_key,
          attachment_id: t.attachment_id,
          attempts: t.attempts,
          reason: t.reason,
        })),
        rowCount: due.length,
      };
    }

    // SELECT_ATTACHMENTS_FOR_TASK_SQL
    if (/SELECT id, status, biz_type, biz_id FROM public\.biz_attachments WHERE object_key = \$1/i.test(s)) {
      const rows = state.attachments
        .filter((r) => r.object_key === params[0] || (params[1] != null && Number(r.id) === Number(params[1])))
        .map((r) => ({ id: r.id, status: r.status, biz_type: r.biz_type, biz_id: r.biz_id }));
      return { rows, rowCount: rows.length };
    }

    // MARK_TASK_DONE_SQL
    if (/SET status = 'done', locked_at = NULL, locked_by = NULL, last_error = \$3/i.test(s)) {
      const t = state.tasks.find((x) => Number(x.id) === Number(params[0]) && x.status === 'processing' && x.locked_by === params[1]);
      if (t) {
        t.status = 'done';
        t.locked_at = null;
        t.locked_by = null;
        t.last_error = params[2];
        t.updated_at = new Date(params[3]);
      }
      return { rows: [], rowCount: t ? 1 : 0 };
    }

    // MARK_TASK_RETRY_SQL
    if (/SET status = 'pending', next_retry_at = \$3::timestamptz/i.test(s)) {
      const t = state.tasks.find((x) => Number(x.id) === Number(params[0]) && x.status === 'processing' && x.locked_by === params[1]);
      if (t) {
        t.status = 'pending';
        t.next_retry_at = new Date(params[2]);
        t.locked_at = null;
        t.locked_by = null;
        t.last_error = params[3];
      }
      return { rows: [], rowCount: t ? 1 : 0 };
    }

    // MARK_TASK_DEAD_SQL
    if (/SET status = 'dead', locked_at = NULL, locked_by = NULL, last_error = \$3/i.test(s)) {
      const t = state.tasks.find((x) => Number(x.id) === Number(params[0]) && x.status === 'processing' && x.locked_by === params[1]);
      if (t) {
        t.status = 'dead';
        t.locked_at = null;
        t.locked_by = null;
        t.last_error = params[2];
      }
      return { rows: [], rowCount: t ? 1 : 0 };
    }

    throw new Error('Unexpected SQL in GC pool simulator: ' + s.slice(0, 160));
  }

  const pool = { query: jest.fn(query), connect: jest.fn() };
  return { pool, state };
}

describe('attachmentGcService — 纯函数与任务边界', () => {
  test('computeBackoffMs 指数退避并受 retryMaxMs 封顶', () => {
    expect(computeBackoffMs(1, { retryBaseMs: 1000, retryMaxMs: 10000 })).toBe(1000);
    expect(computeBackoffMs(2, { retryBaseMs: 1000, retryMaxMs: 10000 })).toBe(2000);
    expect(computeBackoffMs(4, { retryBaseMs: 1000, retryMaxMs: 10000 })).toBe(8000);
    expect(computeBackoffMs(10, { retryBaseMs: 1000, retryMaxMs: 10000 })).toBe(10000);
    expect(computeBackoffMs(0)).toBeGreaterThan(0);
  });

  test('evaluateCompensationDeletion 对 bound / biz_id / staging 一律拒绝删除', () => {
    expect(evaluateCompensationDeletion({ attachmentRows: [{ status: 'bound', biz_id: 5 }] }).action).toBe('skip');
    expect(evaluateCompensationDeletion({ attachmentRows: [{ status: 'orphan', biz_id: 5 }] }).action).toBe('skip');
    expect(evaluateCompensationDeletion({ attachmentRows: [{ status: 'staging', biz_id: null }] }).action).toBe('skip');
    expect(evaluateCompensationDeletion({ attachmentRows: [{ status: 'orphan', biz_id: null }] }).action).toBe('delete');
    expect(evaluateCompensationDeletion({ attachmentRows: [] }).action).toBe('delete');
  });

  test('isSafeStorageTarget 拒绝路径穿越/绝对路径/反斜杠/控制字符', () => {
    expect(isSafeStorageTarget('private-b-123', 'r03-prod/2026/12/abc.jpg')).toBe(true);
    for (const bad of ['../a.jpg', '/abs.jpg', 'a\\b.jpg', 'a/b/../../c.jpg', 'a\0b.jpg', '']) {
      expect(isSafeStorageTarget('private-b-123', bad)).toBe(false);
    }
    expect(isSafeStorageTarget('bad bucket spaces', 'ok/a.jpg')).toBe(false);
  });

  test('initAttachmentGcScheduler 默认不启动后台任务', () => {
    const s = initAttachmentGcScheduler({ pool: { query: jest.fn() }, storage: { delete: jest.fn() } });
    expect(s.started).toBe(false);
    expect(() => s.stop()).not.toThrow();
  });
});

describe('attachmentGcService — 两阶段孤儿清理与防误删（单元模拟）', () => {
  test('正常两阶段：只删真正无绑定且超期 staging 的孤儿对象，保持 orphan 状态且不碰新 staging / bound', async () => {
    const nowMs = Date.now();
    const sim = makePoolSimulator({ nowMs });
    sim.state.attachments.push(
      { id: 1, bucket: 'b-private', object_key: 'k/old-staging.jpg', status: 'staging', biz_type: null, biz_id: null, created_at: new Date(nowMs - 9 * DAY_MS) },
      { id: 2, bucket: 'b-private', object_key: 'k/fresh-staging.jpg', status: 'staging', biz_type: null, biz_id: null, created_at: new Date(nowMs - 1 * DAY_MS) },
      { id: 3, bucket: 'b-private', object_key: 'k/bound.jpg', status: 'bound', biz_type: 'patrol', biz_id: 88, created_at: new Date(nowMs - 20 * DAY_MS) }
    );
    const storage = new MockAttachmentStorage({ bucket: 'b-private' });
    for (const k of ['k/old-staging.jpg', 'k/fresh-staging.jpg', 'k/bound.jpg']) {
      await storage.put({ bucket: 'b-private', key: k, body: PNG_1PX });
    }

    const r = await processTwoPhaseOrphanCleanup({ pool: sim.pool, db: sim.pool, storage, olderThanDays: 7 });
    expect(r).toMatchObject({ scanned: 1, markedOrphan: 1, failed: 0, skipped: 0 });
    expect(storage.objects.has('k/old-staging.jpg')).toBe(false);
    expect(storage.objects.has('k/fresh-staging.jpg')).toBe(true);
    expect(storage.objects.has('k/bound.jpg')).toBe(true);
    expect(sim.state.attachments.find((x) => x.id === 1).status).toBe('orphan');
    expect(sim.state.attachments.find((x) => x.id === 3).status).toBe('bound');
  });

  test('认领后、物理删除前被并发绑定（认领仍有效但 biz_id/status 改变）：删前复核阻断 COS delete', async () => {
    const nowMs = Date.now();
    const sim = makePoolSimulator({ nowMs });
    sim.state.attachments.push({
      id: 10,
      bucket: 'b-private',
      object_key: 'k/race-bound.jpg',
      status: 'staging',
      biz_type: null,
      biz_id: null,
      created_at: new Date(nowMs - 10 * DAY_MS),
    });
    const storage = new MockAttachmentStorage({ bucket: 'b-private' });
    await storage.put({ bucket: 'b-private', key: 'k/race-bound.jpg', body: PNG_1PX });
    const delSpy = jest.spyOn(storage, 'delete');

    // 在首次删前 SELECT 时模拟已被另一事务绑定（强制状态为 bound 且带 biz_id）
    const origQuery = sim.pool.query.getMockImplementation();
    let verifyHookDone = false;
    sim.pool.query.mockImplementation(async (sql, params) => {
      const s = String(sql);
      if (!verifyHookDone && /SELECT id, bucket, object_key, status, biz_type, biz_id FROM public\.biz_attachments WHERE id = \$1/i.test(s)) {
        verifyHookDone = true;
        const row = sim.state.attachments.find((x) => x.id === 10);
        row.status = 'bound';
        row.biz_type = 'training_activity';
        row.biz_id = 555;
      }
      return origQuery(sql, params);
    });

    const r = await processTwoPhaseOrphanCleanup({ pool: sim.pool, db: sim.pool, storage, olderThanDays: 7 });
    expect(r.markedOrphan).toBe(0);
    expect(r.skipped).toBe(1);
    expect(delSpy).not.toHaveBeenCalled();
    expect(storage.objects.has('k/race-bound.jpg')).toBe(true);
  });

  test('阶段二 COS delete 失败/超时：登记持久补偿任务，后续补偿处理器重试成功并清理 COS', async () => {
    const nowMs = Date.now();
    const sim = makePoolSimulator({ nowMs });
    sim.state.attachments.push({
      id: 21,
      bucket: 'b-private',
      object_key: 'k/gc-fail-retry.jpg',
      status: 'staging',
      biz_type: null,
      biz_id: null,
      created_at: new Date(nowMs - 15 * DAY_MS),
    });
    const storage = new MockAttachmentStorage({ bucket: 'b-private' });
    await storage.put({ bucket: 'b-private', key: 'k/gc-fail-retry.jpg', body: PNG_1PX });
    storage.failNext('delete');

    const errSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const r1 = await processTwoPhaseOrphanCleanup({ pool: sim.pool, db: sim.pool, storage, olderThanDays: 7 });
      expect(r1.failed).toBe(1);
      expect(r1.markedOrphan).toBe(0);
      expect(sim.state.tasks.length).toBe(1);
      expect(sim.state.tasks[0]).toMatchObject({
        task_type: 'gc_delete_failed',
        bucket: 'b-private',
        object_key: 'k/gc-fail-retry.jpg',
        attachment_id: 21,
        status: 'pending',
      });
      expect(storage.objects.has('k/gc-fail-retry.jpg')).toBe(true);

      // 立即驱动：尚未到 next_retry_at，不能提前重试
      sim.state.nowMs = nowMs + 1000;
      const early = await processDueCompensationTasks({ pool: sim.pool, storage, now: sim.state.nowMs });
      expect(early.picked).toBe(0);

      // 退避时间到达后：重试成功
      sim.state.nowMs = nowMs + 2 * 60 * 1000;
      const later = await processDueCompensationTasks({ pool: sim.pool, storage, now: sim.state.nowMs, retryBaseMs: 60 * 1000 });
      expect(later.succeeded).toBe(1);
      expect(later.deleted).toBe(1);
      expect(storage.objects.has('k/gc-fail-retry.jpg')).toBe(false);
      expect(sim.state.tasks[0].status).toBe('done');
      expect(sim.state.tasks[0].attempts).toBe(1);
    } finally {
      errSpy.mockRestore();
    }
  });
});

describe('上传失败持久化补偿与 processDueCompensationTasks 退避/上限/防误删', () => {
  test('storage.put 成功但 DB insert 失败且即时 delete 也失败 -> 补偿任务持久存在，处理器只删未绑定残留对象', async () => {
    const nowMs = Date.now();
    const sim = makePoolSimulator({ nowMs });
    sim.state.failInsertBizAttachments = true;
    const storage = new MockAttachmentStorage({ bucket: 'b-upload-comp' });
    storage.failNext('delete');

    const errSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
    try {
      await expect(
        uploadAttachment({
          db: sim.pool, // 外层非事务 pool 句柄（不在已 abort 的内层事务内）
          storage,
          actor: { userId: 42, employeeId: 102 },
          file: { buffer: PNG_1PX, originalname: '现场.png', mimetype: 'image/png' },
          slot: 'scene',
          env: 'test',
        })
      ).rejects.toThrow();

      expect(sim.state.attachments.length).toBe(0); // DB 行未落库
      expect(sim.state.tasks.length).toBe(1);
      const task = sim.state.tasks[0];
      expect(task.task_type).toBe('compensate_upload');
      expect(task.status).toBe('pending');
      expect(task.attachment_id).toBeNull();
      expect(storage.objects.size).toBe(1);

      // 放入另一个已被业务绑定的无关对象与任务，验证处理器绝不误删 bound 对象
      await storage.put({ bucket: 'b-upload-comp', key: 'r03-prod/keep/bound.jpg', body: PNG_1PX });
      sim.state.tasks.push({
        id: 999,
        task_type: 'compensate_delete',
        bucket: 'b-upload-comp',
        object_key: 'r03-prod/keep/bound.jpg',
        attachment_id: null,
        reason: 'test',
        status: 'pending',
        attempts: 0,
        next_retry_at: new Date(nowMs),
        locked_at: null,
        locked_by: null,
      });
      sim.state.attachments.push({
        id: 777,
        bucket: 'b-upload-comp',
        object_key: 'r03-prod/keep/bound.jpg',
        status: 'bound',
        biz_type: 'patrol',
        biz_id: 900,
        created_at: new Date(nowMs),
      });

      sim.state.nowMs = nowMs + 5 * 60 * 1000;
      const processed = await processDueCompensationTasks({
        pool: sim.pool,
        storage,
        now: sim.state.nowMs,
        batchSize: 10,
      });

      expect(processed.picked).toBe(2);
      expect(processed.succeeded).toBe(1); // 仅孤儿残留对象被删
      expect(processed.skipped).toBe(1); // 已被 bound 引用的对象跳过删除并关闭任务
      expect(storage.objects.has('r03-prod/keep/bound.jpg')).toBe(true);
      expect(storage.objects.size).toBe(1);
      expect(sim.state.tasks.find((t) => t.id === 999).status).toBe('done');
      expect(task.status).toBe('done');
    } finally {
      errSpy.mockRestore();
    }
  });

  test('补偿任务指数退避重试与 maxAttempts 死信、重复驱动不提前重试', async () => {
    const base = Date.now();
    const sim = makePoolSimulator({ nowMs: base });
    sim.state.tasks.push({
      id: 1,
      task_type: 'compensate_upload',
      bucket: 'b-private',
      object_key: 'k/poison.jpg',
      attachment_id: null,
      reason: 'upload_db_insert_failed',
      status: 'pending',
      attempts: 0,
      next_retry_at: new Date(base),
      locked_at: null,
      locked_by: null,
    });
    const storage = new MockAttachmentStorage({ bucket: 'b-private' });
    await storage.put({ bucket: 'b-private', key: 'k/poison.jpg', body: PNG_1PX });
    const delSpy = jest.spyOn(storage, 'delete').mockRejectedValue(new Error('COS unavailable password=secret123'));

    const t0 = base;
    const r1 = await processDueCompensationTasks({ pool: sim.pool, storage, now: t0, maxAttempts: 3, retryBaseMs: 1000, retryMaxMs: 10000 });
    expect(r1.retryScheduled).toBe(1);
    expect(r1.dead).toBe(0);
    const t1 = sim.state.tasks[0];
    expect(t1.attempts).toBe(1);
    expect(new Date(t1.next_retry_at).getTime()).toBe(t0 + 1000);
    expect(String(t1.last_error)).not.toContain('password=secret123'); // 敏感错误脱敏

    // 1 秒内未到期：单轮限量且不提前拉取
    const notYet = await processDueCompensationTasks({ pool: sim.pool, storage, now: t0 + 500, maxAttempts: 3, retryBaseMs: 1000 });
    expect(notYet.picked).toBe(0);
    expect(delSpy).toHaveBeenCalledTimes(1);

    // 第 2 次失败：退避 2000ms
    const r2 = await processDueCompensationTasks({ pool: sim.pool, storage, now: t0 + 1000, maxAttempts: 3, retryBaseMs: 1000, retryMaxMs: 10000 });
    expect(r2.retryScheduled).toBe(1);
    expect(sim.state.tasks[0].attempts).toBe(2);
    expect(new Date(sim.state.tasks[0].next_retry_at).getTime()).toBe(t0 + 3000);

    // 第 3 次失败（达到 maxAttempts）：进入 dead，不再重试
    const r3 = await processDueCompensationTasks({ pool: sim.pool, storage, now: t0 + 3000, maxAttempts: 3, retryBaseMs: 1000, retryMaxMs: 10000 });
    expect(r3.dead).toBe(1);
    expect(sim.state.tasks[0].status).toBe('dead');
    const r4 = await processDueCompensationTasks({ pool: sim.pool, storage, now: t0 + 3600_000, maxAttempts: 3, retryBaseMs: 1000 });
    expect(r4.picked).toBe(0);
    expect(delSpy).toHaveBeenCalledTimes(3);
    expect(storage.objects.has('k/poison.jpg')).toBe(true);
  });

  test('补偿处理器乐观锁/租约标记防止并发重复执行同一任务', async () => {
    const base = Date.now();
    const sim = makePoolSimulator({ nowMs: base });
    sim.state.tasks.push({
      id: 55,
      task_type: 'compensate_upload',
      bucket: 'b-private',
      object_key: 'k/lease.jpg',
      attachment_id: null,
      reason: 'upload_db_insert_failed',
      status: 'pending',
      attempts: 0,
      next_retry_at: new Date(base),
      locked_at: null,
      locked_by: null,
    });
    const storage = new MockAttachmentStorage({ bucket: 'b-private' });
    await storage.put({ bucket: 'b-private', key: 'k/lease.jpg', body: PNG_1PX });

    // 并发同时跑两轮：模拟器内串行执行 UPDATE 认领，第二轮不应再拿到已被 processing 认领的任务
    const [a, b] = await Promise.all([
      processDueCompensationTasks({ pool: sim.pool, storage, now: base, workerId: 'w1' }),
      processDueCompensationTasks({ pool: sim.pool, storage, now: base, workerId: 'w2' }),
    ]);
    expect(a.picked + b.picked).toBe(1);
    expect(a.succeeded + b.succeeded).toBe(1);
    expect(storage.objects.has('k/lease.jpg')).toBe(false);
  });
});

describe('上传与下载签名 URL 过期时间契约（expiresAt / previewExpiresAt 与 q-sign-time 一致）', () => {
  function makeCosStorage() {
    return new CosXmlStorage({
      secretId: 'AKIDtest000000000000000000000000',
      secretKey: 'testSecretKey00000000000000000000',
      bucket: 'pkg4-private-1250000000',
      region: 'ap-guangzhou',
    });
  }

  test('uploadAttachment 返回 previewExpiresAt ISO 且与 URL q-sign-time 结束时间误差 ≤2 秒，不泄露内部 key/bucket', async () => {
    const sim = makePoolSimulator();
    const storage = makeCosStorage();
    storage.put = jest.fn(async ({ key }) => ({ key, etag: 'e' }));

    const res = await uploadAttachment({
      db: sim.pool,
      storage,
      actor: { userId: 88, employeeId: 188 },
      file: { buffer: PNG_1PX, originalname: '现场.png', mimetype: 'image/png' },
      slot: 'scene',
      env: 'test',
    });

    expect(typeof res.previewExpiresAt).toBe('string');
    expect(Number.isNaN(Date.parse(res.previewExpiresAt))).toBe(false);
    expect(res.previewExpiresInSeconds).toBe(600);
    const u = new URL(res.previewUrl);
    const st = u.searchParams.get('q-sign-time');
    expect(st).toBeTruthy();
    const [, endSec] = st.split(';').map(Number);
    expect(Math.abs(Date.parse(res.previewExpiresAt) - endSec * 1000)).toBeLessThanOrEqual(2000);
    expect(res.bucket).toBeUndefined();
    expect(res.object_key).toBeUndefined();
    expect(res.objectKey).toBeUndefined();
  });

  test('getAttachmentDownloadUrl 返回 expiresAt ISO 且与 q-sign-time 结束时间一致、不含 object_key/bucket', async () => {
    const row = {
      id: 321,
      uploader_user_id: 88,
      status: 'staging',
      bucket: 'pkg4-private-1250000000',
      object_key: 'r03-test/2026/12/private-key.jpg',
      mime_type: 'image/png',
      sha256: 'abc',
    };
    const db = { query: jest.fn(async () => ({ rows: [row], rowCount: 1 })) };
    const storage = makeCosStorage();

    const res = await getAttachmentDownloadUrl({
      db,
      storage,
      user: { id: 88, role: 'employee' },
      attachmentId: '321',
    });

    expect(typeof res.expiresAt).toBe('string');
    const u = new URL(res.url);
    const [, endSec] = u.searchParams.get('q-sign-time').split(';').map(Number);
    expect(Math.abs(Date.parse(res.expiresAt) - endSec * 1000)).toBeLessThanOrEqual(2000);
    expect(res.bucket).toBeUndefined();
    expect(res.object_key).toBeUndefined();
    expect(res.filepath).toBeUndefined();
  });

  test('CosXmlStorage.put 带 Content-MD5 且 ETag 为错误 32 位 MD5 时抛完整性错误', async () => {
    const https = require('https');
    const { EventEmitter } = require('events');
    const spy = jest.spyOn(https, 'request').mockImplementation((_opts, cb) => {
      const req = new EventEmitter();
      req.write = () => true;
      req.end = () => {
        const res = new EventEmitter();
        res.statusCode = 200;
        res.headers = { etag: '"' + '0'.repeat(32) + '"' };
        cb(res);
        process.nextTick(() => {
          res.emit('data', Buffer.from(''));
          res.emit('end');
        });
      };
      req.destroy = () => {};
      req.setTimeout = () => {};
      return req;
    });
    try {
      const storage = makeCosStorage();
      await expect(
        storage.put({ bucket: 'pkg4-private-1250000000', key: 'r03-test/a.jpg', body: Buffer.from('real-content') })
      ).rejects.toMatchObject({ code: 'ATTACHMENT_INTEGRITY_MISMATCH' });
      const callOpts = spy.mock.calls[0][0];
      expect(callOpts.headers['Content-MD5']).toBeTruthy();
    } finally {
      spy.mockRestore();
    }
  });
});
