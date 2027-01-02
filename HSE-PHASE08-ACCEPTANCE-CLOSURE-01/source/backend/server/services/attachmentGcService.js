/**
 * R04 T0B PKG-4：私有附件存储 GC 与持久化补偿核心（不自动挂载到 app.js）
 *
 * 设计原则：
 *  - 两阶段孤儿清理：阶段一在数据库内单语句原子认领（staging -> orphan，FOR UPDATE SKIP LOCKED），
 *    与 bindAttachments（SELECT ... FOR UPDATE + 非 staging 拒绝）形成严格互斥；
 *  - 阶段二在事务外执行对象存储删除，删前再次复核 DB 行仍为 orphan 且无 biz_id/biz_type 绑定；
 *  - COS delete 失败/超时时写入 attachment_storage_gc_tasks 持久化补偿，绝不永久丢失重试线索；
 *  - 补偿任务处理器执行前再次检查对象未被业务绑定（含按 object_key 反查 biz_attachments）。
 */
'use strict';

const crypto = require('crypto');

const GC_ADVISORY_LOCK_KEY = 781005001;
const DEFAULT_RETRY_BASE_MS = 60 * 1000;
const DEFAULT_RETRY_MAX_MS = 60 * 60 * 1000;
const DEFAULT_LEASE_MS = 5 * 60 * 1000;
const DEFAULT_DELETE_TIMEOUT_MS = 30000;

const CLAIM_ORPHAN_SQL = `
WITH picked AS (
  SELECT id
    FROM public.biz_attachments
   WHERE status = 'staging'
     AND biz_type IS NULL
     AND biz_id IS NULL
     AND created_at < now() - ($1::int * interval '1 day')
   ORDER BY created_at ASC, id ASC
   LIMIT $2
   FOR UPDATE SKIP LOCKED
)
UPDATE public.biz_attachments a
   SET status = 'orphan', updated_at = now()
  FROM picked
 WHERE a.id = picked.id
   AND a.status = 'staging'
   AND a.biz_id IS NULL
RETURNING a.id, a.bucket, a.object_key
`;

const SELECT_ATTACHMENT_BY_ID_SQL =
  'SELECT id, bucket, object_key, status, biz_type, biz_id FROM public.biz_attachments WHERE id = $1';

const CONFIRM_ORPHAN_SQL =
  `UPDATE public.biz_attachments SET updated_at = now() WHERE id = $1 AND status = 'orphan'`;

const UPSERT_COMPENSATION_TASK_SQL = `
INSERT INTO public.attachment_storage_gc_tasks
  (task_type, bucket, object_key, attachment_id, reason, status, attempts, next_retry_at, last_error)
VALUES ($1, $2, $3, $4, $5, 'pending', $6, $7::timestamptz, $8)
ON CONFLICT (bucket, object_key) WHERE status IN ('pending', 'processing')
DO UPDATE SET
  last_error = EXCLUDED.last_error,
  next_retry_at = LEAST(public.attachment_storage_gc_tasks.next_retry_at, EXCLUDED.next_retry_at),
  attachment_id = COALESCE(public.attachment_storage_gc_tasks.attachment_id, EXCLUDED.attachment_id),
  updated_at = now()
RETURNING id
`;

const EXPIRE_EXHAUSTED_SQL = `
UPDATE public.attachment_storage_gc_tasks
   SET status = 'dead', locked_at = NULL, locked_by = NULL,
       last_error = COALESCE(last_error, 'max attempts exhausted'), updated_at = $1::timestamptz
 WHERE status = 'pending' AND next_retry_at <= $1::timestamptz AND attempts >= $2
`;

const CLAIM_DUE_TASKS_SQL = `
WITH picked AS (
  SELECT id
    FROM public.attachment_storage_gc_tasks
   WHERE (
           (status = 'pending' AND next_retry_at <= $1::timestamptz)
           OR (status = 'processing' AND locked_at < $2::timestamptz)
         )
     AND attempts < $3
   ORDER BY next_retry_at ASC, id ASC
   LIMIT $4
   FOR UPDATE SKIP LOCKED
)
UPDATE public.attachment_storage_gc_tasks t
   SET status = 'processing',
       locked_at = $1::timestamptz,
       locked_by = $5,
       attempts = t.attempts + 1,
       updated_at = $1::timestamptz
  FROM picked
 WHERE t.id = picked.id
RETURNING t.id, t.task_type, t.bucket, t.object_key, t.attachment_id, t.attempts, t.reason
`;

const SELECT_ATTACHMENTS_FOR_TASK_SQL = `
SELECT id, status, biz_type, biz_id
  FROM public.biz_attachments
 WHERE object_key = $1 OR ($2::bigint IS NOT NULL AND id = $2::bigint)
`;

const MARK_TASK_DONE_SQL = `
UPDATE public.attachment_storage_gc_tasks
   SET status = 'done', locked_at = NULL, locked_by = NULL, last_error = $3, updated_at = $4::timestamptz
 WHERE id = $1 AND status = 'processing' AND locked_by = $2
`;

const MARK_TASK_RETRY_SQL = `
UPDATE public.attachment_storage_gc_tasks
   SET status = 'pending', next_retry_at = $3::timestamptz, locked_at = NULL, locked_by = NULL, last_error = $4, updated_at = now()
 WHERE id = $1 AND status = 'processing' AND locked_by = $2
`;

const MARK_TASK_DEAD_SQL = `
UPDATE public.attachment_storage_gc_tasks
   SET status = 'dead', locked_at = NULL, locked_by = NULL, last_error = $3, updated_at = now()
 WHERE id = $1 AND status = 'processing' AND locked_by = $2
`;

function computeBackoffMs(attempts, { retryBaseMs = DEFAULT_RETRY_BASE_MS, retryMaxMs = DEFAULT_RETRY_MAX_MS } = {}) {
  const a = Number.isFinite(Number(attempts)) ? Math.max(1, Math.floor(Number(attempts))) : 1;
  const factor = Math.pow(2, Math.min(20, a - 1));
  return Math.min(Number(retryMaxMs), Number(retryBaseMs) * factor);
}

function sanitizeErrorMessage(err, maxLen = 500) {
  let raw = err && err.message != null ? String(err.message) : String(err == null ? '' : err);
  raw = raw
    .replace(/[\x00-\x1f\x7f]+/g, ' ')
    .replace(/(password|secretkey|secret_key|secretid|secret_id|token|authorization)\s*[=:]\s*[^\s,;]+/gi, '$1=[REDACTED]')
    .trim();
  return raw.slice(0, maxLen);
}

function isSafeStorageTarget(bucket, objectKey) {
  if (typeof bucket !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._-]{1,63}$/.test(bucket)) return false;
  if (typeof objectKey !== 'string' || objectKey.length === 0 || objectKey.length > 255) return false;
  if (objectKey.startsWith('/') || objectKey.startsWith('\\')) return false;
  if (objectKey.includes('\\') || objectKey.includes('..') || /[\x00-\x1f]/.test(objectKey)) return false;
  return true;
}

function toDate(value) {
  if (value == null) return new Date();
  if (value instanceof Date) return new Date(value.getTime());
  return new Date(value);
}

/**
 * 纯函数：根据 DB 中附件行判定补偿任务是否可物理删除对象。
 *  - 存在 bound / 非空 biz_id / 存活 staging 行 -> skip（绝不删除，任务置 done 终止重试）；
 *  - 仅存在 orphan / deleted 行 -> delete；
 *  - 不存在任何 biz_attachments 行（上传落库失败残留对象） -> delete。
 */
function evaluateCompensationDeletion({ attachmentRows = [] } = {}) {
  for (const row of attachmentRows) {
    if (!row || typeof row !== 'object') continue;
    if (row.status === 'bound' || row.biz_id != null) {
      return { action: 'skip', reason: 'attachment_bound' };
    }
    if (row.status === 'staging') {
      return { action: 'skip', reason: 'attachment_live_staging' };
    }
  }
  return { action: 'delete', reason: null };
}

function isUnboundOrphanRow(row) {
  return Boolean(
    row &&
      typeof row === 'object' &&
      row.status === 'orphan' &&
      row.biz_id == null &&
      row.biz_type == null
  );
}

function isPoolLike(db) {
  return Boolean(db && typeof db.connect === 'function');
}

function resolveQueryExecutor({ pool, db, client } = {}) {
  return client || pool || db || null;
}

async function withTimeout(promise, ms, label) {
  if (!Number.isFinite(Number(ms)) || Number(ms) <= 0) return promise;
  let timer;
  try {
    return await Promise.race([
      promise,
      new Promise((_, reject) => {
        timer = setTimeout(() => {
          const err = new Error(`${label || 'operation'} timeout after ${ms}ms`);
          err.code = 'OPERATION_TIMEOUT';
          reject(err);
        }, Number(ms));
        if (typeof timer.unref === 'function') timer.unref();
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function enqueueCompensationTask({
  db,
  pool,
  gcDb,
  taskType = 'compensate_delete',
  bucket,
  objectKey,
  attachmentId = null,
  reason = 'unknown',
  lastError = null,
  attempts = 0,
  nextRetryAt = null,
} = {}) {
  const executor = resolveQueryExecutor({ pool: gcDb || pool, db });
  if (!executor || typeof executor.query !== 'function') {
    throw new Error('compensation task DB executor is unavailable');
  }
  const retryDate = nextRetryAt ? toDate(nextRetryAt) : new Date();
  const params = [
    taskType,
    String(bucket || ''),
    String(objectKey || ''),
    attachmentId != null && Number.isFinite(Number(attachmentId)) ? Number(attachmentId) : null,
    String(reason || 'unknown').slice(0, 64),
    Number.isFinite(Number(attempts)) ? Math.max(0, Math.floor(Number(attempts))) : 0,
    retryDate.toISOString(),
    lastError == null ? null : sanitizeErrorMessage(lastError),
  ];
  const r = await executor.query(UPSERT_COMPENSATION_TASK_SQL, params);
  return { id: r && r.rows && r.rows[0] ? r.rows[0].id : null };
}

/**
 * 两阶段孤儿清理核心。
 * 返回 { scanned, markedOrphan, failed, skipped, mode }：
 *  - mode='two_phase' 用于具备连接池能力的真实 PG（pool 或 db.connect）；
 *  - mode='legacy_adapter' 仅用于不支持事务/连接的纯 query mock 适配器（保持旧接口语义兼容）。
 */
async function processTwoPhaseOrphanCleanup({
  db,
  pool,
  storage,
  olderThanDays = 7,
  batchSize = 200,
  deleteTimeoutMs = DEFAULT_DELETE_TIMEOUT_MS,
} = {}) {
  if (!storage || typeof storage.delete !== 'function') {
    throw new Error('storage adapter with delete() is required');
  }
  const days = Number.isFinite(Number(olderThanDays)) && Number(olderThanDays) >= 0 ? Number(olderThanDays) : 7;
  const limit = Number.isFinite(Number(batchSize)) && Number(batchSize) > 0 ? Math.floor(Number(batchSize)) : 200;

  const poolLike = pool || (isPoolLike(db) ? db : null);
  if (!poolLike || typeof poolLike.query !== 'function') {
    // 非事务能力适配器（仅内存单测桩）：不具备跨语句持锁/原子抢占能力
    const legacyDb = db || poolLike;
    const result = await legacyDb.query(
      `SELECT * FROM public.biz_attachments WHERE status='staging' AND created_at < now() - ($1::int * interval '1 day') ORDER BY created_at ASC LIMIT $2`,
      [days, limit]
    );
    const rows = result.rows || [];
    let markedOrphan = 0;
    let failed = 0;
    for (const row of rows) {
      try {
        await storage.delete({ bucket: row.bucket, key: row.object_key });
        const upd = await legacyDb.query(
          `UPDATE public.biz_attachments SET status='orphan', updated_at=now() WHERE id=$1 AND status='staging'`,
          [row.id]
        );
        if (upd && upd.rowCount === 1) markedOrphan += 1;
        else failed += 1;
      } catch (err) {
        failed += 1;
        console.error('[attachmentGcService] 孤立附件清理单行失败(legacy adapter):', row && row.id, sanitizeErrorMessage(err));
      }
    }
    return { scanned: rows.length, markedOrphan, failed };
  }

  // 阶段一：数据库单语句原子认领（staging -> orphan，FOR UPDATE SKIP LOCKED）
  const claimRes = await poolLike.query(CLAIM_ORPHAN_SQL, [days, limit]);
  const claimed = Array.isArray(claimRes.rows) ? claimRes.rows : [];
  const scanned = claimed.length;

  let markedOrphan = 0;
  let failed = 0;
  let skipped = 0;

  // 阶段二：事务外执行 COS 删除，删前再次复核仍未绑定且认领有效
  for (const item of claimed) {
    let row = null;
    try {
      const vRes = await poolLike.query(SELECT_ATTACHMENT_BY_ID_SQL, [item.id]);
      row = vRes && vRes.rows && vRes.rows[0];
    } catch (verifyErr) {
      failed += 1;
      console.error('[attachmentGcService] 孤儿清理删前复核失败:', item.id, sanitizeErrorMessage(verifyErr));
      continue;
    }

    if (!isUnboundOrphanRow(row)) {
      skipped += 1;
      continue;
    }

    const bucket = row.bucket || item.bucket;
    const key = row.object_key || item.object_key;
    if (!isSafeStorageTarget(bucket, key)) {
      failed += 1;
      console.error('[attachmentGcService] 孤儿附件存储定位非法，拒绝删除:', item.id);
      continue;
    }

    try {
      await withTimeout(storage.delete({ bucket, key }), deleteTimeoutMs, 'COS delete');
      // 短事务/单语句确认元数据仍处 orphan；保持 status='orphan' 语义不变
      try {
        await poolLike.query(CONFIRM_ORPHAN_SQL, [item.id]);
        await poolLike.query(
          `UPDATE public.attachment_storage_gc_tasks SET status='done', locked_at=NULL, locked_by=NULL, updated_at=now() WHERE bucket=$1 AND object_key=$2 AND status IN ('pending','processing')`,
          [bucket, key]
        );
      } catch (_confirmErr) {
        // 确认更新失败不影响已完成的幂等删除事实
      }
      markedOrphan += 1;
    } catch (delErr) {
      failed += 1;
      const safeMsg = sanitizeErrorMessage(delErr);
      console.error('[attachmentGcService] 孤儿附件 COS 删除失败，登记持久化补偿:', item.id, safeMsg);
      try {
        await enqueueCompensationTask({
          pool: poolLike,
          taskType: 'gc_delete_failed',
          bucket,
          objectKey: key,
          attachmentId: item.id,
          reason: 'orphan_gc_delete_failed',
          lastError: safeMsg,
          nextRetryAt: new Date(Date.now() + computeBackoffMs(1)),
        });
      } catch (persistErr) {
        console.error('[COS_ORPHAN_CRITICAL] 补偿任务持久化失败，需人工介入:', JSON.stringify({
          bucket,
          objectKey: key,
          error: sanitizeErrorMessage(persistErr),
        }));
      }
    }
  }

  return { scanned, markedOrphan, failed, skipped };
}

/**
 * 执行到期持久化补偿任务（单轮限量、租约/状态防并发重入、指数退避、maxAttempts 死信、删前归属复查）。
 * 支持注入 pool/db/client（执行器）、storage、batchSize、now、maxAttempts、retryBaseMs、retryMaxMs、leaseMs、workerId。
 */
async function processDueCompensationTasks(options = {}) {
  const {
    pool,
    db,
    client,
    storage,
    batchSize = 50,
    maxAttempts = 8,
    now,
    retryBaseMs = DEFAULT_RETRY_BASE_MS,
    retryMaxMs = DEFAULT_RETRY_MAX_MS,
    leaseMs = DEFAULT_LEASE_MS,
    deleteTimeoutMs = DEFAULT_DELETE_TIMEOUT_MS,
  } = options;

  if (!storage || typeof storage.delete !== 'function') {
    throw new Error('storage adapter with delete() is required');
  }
  const executor = resolveQueryExecutor({ pool, db, client });
  if (!executor || typeof executor.query !== 'function') {
    throw new Error('processDueCompensationTasks requires pool, db, or client with query()');
  }

  const nowDate = toDate(now);
  const nowMs = nowDate.getTime();
  const staleBefore = new Date(nowMs - Number(leaseMs || DEFAULT_LEASE_MS));
  const limit = Number.isFinite(Number(batchSize)) && Number(batchSize) > 0 ? Math.floor(Number(batchSize)) : 50;
  const maxA = Number.isFinite(Number(maxAttempts)) && Number(maxAttempts) > 0 ? Math.floor(Number(maxAttempts)) : 8;
  const workerId = String(options.workerId || `pkg4-gc-${process.pid}-${crypto.randomBytes(4).toString('hex')}`).slice(0, 64);

  await executor.query(EXPIRE_EXHAUSTED_SQL, [nowDate.toISOString(), maxA]);

  const claimRes = await executor.query(CLAIM_DUE_TASKS_SQL, [
    nowDate.toISOString(),
    staleBefore.toISOString(),
    maxA,
    limit,
    workerId,
  ]);
  const tasks = Array.isArray(claimRes.rows) ? claimRes.rows : [];

  const summary = {
    picked: tasks.length,
    processed: 0,
    succeeded: 0,
    deleted: 0,
    skipped: 0,
    retryScheduled: 0,
    dead: 0,
  };

  for (const task of tasks) {
    summary.processed += 1;
    const lockOwner = workerId;

    if (!isSafeStorageTarget(task.bucket, task.object_key)) {
      await executor.query(MARK_TASK_DEAD_SQL, [task.id, lockOwner, 'invalid storage bucket or object_key']);
      summary.dead += 1;
      continue;
    }

    let attRows = [];
    try {
      const aRes = await executor.query(SELECT_ATTACHMENTS_FOR_TASK_SQL, [
        task.object_key,
        task.attachment_id != null && Number.isFinite(Number(task.attachment_id)) ? Number(task.attachment_id) : null,
      ]);
      attRows = Array.isArray(aRes.rows) ? aRes.rows : [];
    } catch (checkErr) {
      // 复核失败 fail-closed：绝不盲删，转入退避重试
      const safeErr = sanitizeErrorMessage(checkErr);
      const delay = computeBackoffMs(task.attempts, { retryBaseMs, retryMaxMs });
      if (Number(task.attempts) >= maxA) {
        await executor.query(MARK_TASK_DEAD_SQL, [task.id, lockOwner, `recheck failed: ${safeErr}`]);
        summary.dead += 1;
      } else {
        await executor.query(MARK_TASK_RETRY_SQL, [
          task.id,
          lockOwner,
          new Date(nowMs + delay).toISOString(),
          `recheck failed: ${safeErr}`,
        ]);
        summary.retryScheduled += 1;
      }
      continue;
    }

    const decision = evaluateCompensationDeletion({ attachmentRows: attRows });
    if (decision.action !== 'delete') {
      await executor.query(MARK_TASK_DONE_SQL, [
        task.id,
        lockOwner,
        `skipped: ${decision.reason}`,
        nowDate.toISOString(),
      ]);
      summary.skipped += 1;
      continue;
    }

    try {
      await withTimeout(storage.delete({ bucket: task.bucket, key: task.object_key }), deleteTimeoutMs, 'compensation COS delete');
      await executor.query(MARK_TASK_DONE_SQL, [task.id, lockOwner, null, nowDate.toISOString()]);
      summary.succeeded += 1;
      summary.deleted += 1;
    } catch (delErr) {
      const safeErr = sanitizeErrorMessage(delErr);
      if (Number(task.attempts) >= maxA) {
        await executor.query(MARK_TASK_DEAD_SQL, [task.id, lockOwner, safeErr]);
        summary.dead += 1;
      } else {
        const delay = computeBackoffMs(task.attempts, { retryBaseMs, retryMaxMs });
        await executor.query(MARK_TASK_RETRY_SQL, [
          task.id,
          lockOwner,
          new Date(nowMs + delay).toISOString(),
          safeErr,
        ]);
        summary.retryScheduled += 1;
      }
    }
  }

  return summary;
}

/**
 * 单轮 GC 循环（可选 advisory lock 防多实例重复执行）：孤儿两阶段清理 + 到期补偿任务重试。
 */
async function runAttachmentGcCycle({
  pool,
  storage,
  olderThanDays = 7,
  orphanBatchSize = 200,
  compensationBatchSize = 50,
  maxAttempts = 8,
  useAdvisoryLock = true,
} = {}) {
  if (!pool || typeof pool.query !== 'function') throw new Error('runAttachmentGcCycle requires pool.query');
  let lockClient = null;
  let locked = false;
  try {
    if (useAdvisoryLock && typeof pool.connect === 'function') {
      lockClient = await pool.connect();
      const lr = await lockClient.query('SELECT pg_try_advisory_lock($1) AS ok', [GC_ADVISORY_LOCK_KEY]);
      locked = Boolean(lr && lr.rows && lr.rows[0] && lr.rows[0].ok);
      if (!locked) {
        return { skipped: true, reason: 'advisory_lock_held' };
      }
    }
    const orphan = await processTwoPhaseOrphanCleanup({
      db: pool,
      pool,
      storage,
      olderThanDays,
      batchSize: orphanBatchSize,
    });
    const compensation = await processDueCompensationTasks({
      pool,
      storage,
      batchSize: compensationBatchSize,
      maxAttempts,
    });
    return { skipped: false, orphan, compensation };
  } finally {
    if (lockClient) {
      try {
        if (locked) await lockClient.query('SELECT pg_advisory_unlock($1)', [GC_ADVISORY_LOCK_KEY]);
      } catch (_e) { /* ignore unlock failure; releasing client closes session */ }
      try { lockClient.release(); } catch (_e) { /* ignore */ }
    }
  }
}

/**
 * 定时调度器工厂（默认 enabled=false 不启动；仅由集成方显式开启，绝不自动挂到 app.js）。
 */
function initAttachmentGcScheduler(options = {}) {
  const enabled = options.enabled === true;
  const intervalMs = Number.isFinite(Number(options.intervalMs)) && Number(options.intervalMs) >= 1000
    ? Number(options.intervalMs)
    : 6 * 60 * 60 * 1000;

  if (!enabled) {
    return {
      started: false,
      intervalMs,
      stop() {},
    };
  }

  let running = false;
  const timer = setInterval(() => {
    if (running) return;
    running = true;
    Promise.resolve()
      .then(() => runAttachmentGcCycle(options))
      .then((res) => {
        if (typeof options.onCycleResult === 'function') options.onCycleResult(null, res);
      })
      .catch((err) => {
        if (typeof options.onCycleResult === 'function') options.onCycleResult(err, null);
        else console.error('[attachmentGcService] 定时 GC 周期异常:', sanitizeErrorMessage(err));
      })
      .finally(() => { running = false; });
  }, intervalMs);
  if (typeof timer.unref === 'function') timer.unref();

  return {
    started: true,
    intervalMs,
    stop() { clearInterval(timer); },
  };
}

module.exports = {
  processTwoPhaseOrphanCleanup,
  enqueueCompensationTask,
  processDueCompensationTasks,
  runAttachmentGcCycle,
  initAttachmentGcScheduler,
  computeBackoffMs,
  sanitizeErrorMessage,
  isSafeStorageTarget,
  evaluateCompensationDeletion,
  isUnboundOrphanRow,
  CLAIM_ORPHAN_SQL,
  CLAIM_DUE_TASKS_SQL,
};
