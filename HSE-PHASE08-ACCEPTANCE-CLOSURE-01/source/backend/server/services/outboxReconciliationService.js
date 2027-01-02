'use strict';

/**
 * Outbox 定期对账服务（PKG-3 独占）。
 *
 * 边界与授权门（GBD-04 / GBD-05 BUSINESS_DECISION_REQUIRED）：
 * - scanReconciliationDiffs 默认（且恒为）纯只读：只执行 SELECT，不修改 Outbox、map 或业务表，更不触碰飞书远端。
 * - 补发/修复接口 requeueMissingOutbox 默认关闭：未显式传 allowWrites:true 时一律返回
 *   { ok:false, code:'BUSINESS_DECISION_REQUIRED', retryable:false }；
 *   即便 allowWrites:true，也必须注入受控事务入队回调 enqueueFn(client, item) 才执行，
 *   且事务内二次检查同聚合是否已有活跃 Outbox（防补漏风暴与重复入队）。
 * - sources 表名/列名仅接受服务端受控白名单标识符（合法标识符格式 + 受控业务表集合 + information_schema 存在性核验），
 *   绝不拼接 HTTP 入参；表或必需列在真实库不存在时记入 sourcesSkipped 跳过，绝不发出引用不存在表/列的 SQL。
 * - 并发防护：pg_try_advisory_lock 在专用 client 上非阻塞获取固定 key 锁；未获锁立即返回
 *   { skipped:true, reason:'lock_busy' }；结束时在 finally 释放锁并 release() 专用 client。
 */

const { AGGREGATE_TYPES, AGGREGATE_TABLE_MAP } = require('../constants/r03Contracts');
const { sanitizeErrorMessage } = require('./feishuSyncClient');

const RECONCILIATION_LOCK_NAME = 'hse:r04:outbox-reconciliation:v1';
const VALID_AGGREGATE_TYPES = new Set(Object.values(AGGREGATE_TYPES));
const ALLOWED_SOURCE_TABLES = new Set(Object.values(AGGREGATE_TABLE_MAP));
const IDENTIFIER_RE = /^[a-z_][a-z0-9_]*$/;
const DEFAULT_BATCH_SIZE = 200;
const MAX_BATCH_SIZE = 1000;

const DEFAULT_SERVER_SOURCES = Object.freeze([
  Object.freeze({
    aggregateType: 'patrol',
    tableName: AGGREGATE_TABLE_MAP.patrol,
    idColumn: 'id',
    revisionColumn: 'sync_revision',
  }),
  Object.freeze({
    aggregateType: 'activity',
    tableName: AGGREGATE_TABLE_MAP.activity,
    idColumn: 'id',
    revisionColumn: 'sync_revision',
  }),
  Object.freeze({
    aggregateType: 'hazard',
    tableName: AGGREGATE_TABLE_MAP.hazard,
    idColumn: 'id',
    revisionColumn: 'sync_revision',
  }),
  Object.freeze({
    aggregateType: 'induction_ledger',
    tableName: AGGREGATE_TABLE_MAP.induction_ledger,
    idColumn: 'employee_id',
    revisionColumn: 'sync_revision',
  }),
]);

class ReconciliationConfigError extends Error {
  constructor(message, code = 'INVALID_RECONCILIATION_OPTIONS') {
    super(sanitizeErrorMessage(message));
    this.name = 'ReconciliationConfigError';
    this.code = code;
    this.retryable = false;
  }
}

function toNonNegativeInt(value, fallback, label) {
  if (value === undefined || value === null || value === '') return fallback;
  const n = typeof value === 'string' && /^\d+$/.test(value.trim()) ? Number(value.trim()) : value;
  if (typeof n !== 'number' || !Number.isSafeInteger(n) || n < 0) {
    throw new ReconciliationConfigError(`${label} 必须为非负整数`);
  }
  return n;
}

function clampBatchSize(raw) {
  if (raw === undefined || raw === null) return DEFAULT_BATCH_SIZE;
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) return DEFAULT_BATCH_SIZE;
  return Math.min(MAX_BATCH_SIZE, Math.max(1, Math.floor(n)));
}

function stripWindowCount(rows) {
  return (rows || []).map((r) => {
    const copy = { ...r };
    delete copy.total_matches;
    return copy;
  });
}

function totalFromWindow(rows) {
  if (!rows || rows.length === 0) return 0;
  return Number(rows[0].total_matches || 0);
}

function normalizeSources(input) {
  const list = input === undefined || input === null ? DEFAULT_SERVER_SOURCES : input;
  if (!Array.isArray(list)) {
    throw new ReconciliationConfigError('sources 必须为服务端白名单数据源数组', 'INVALID_SOURCE_REGISTRY');
  }
  const normalized = [];
  const seen = new Set();
  for (const item of list) {
    if (!item || typeof item !== 'object') {
      throw new ReconciliationConfigError('sources 元素必须为对象', 'INVALID_SOURCE_IDENTIFIER');
    }
    const { aggregateType, tableName, idColumn, revisionColumn } = item;
    if (
      !VALID_AGGREGATE_TYPES.has(aggregateType) ||
      typeof tableName !== 'string' ||
      !IDENTIFIER_RE.test(tableName) ||
      !ALLOWED_SOURCE_TABLES.has(tableName) ||
      typeof idColumn !== 'string' ||
      !IDENTIFIER_RE.test(idColumn) ||
      (revisionColumn !== undefined &&
        revisionColumn !== null &&
        (typeof revisionColumn !== 'string' || !IDENTIFIER_RE.test(revisionColumn)))
    ) {
      throw new ReconciliationConfigError(
        `sources 含非法或不受控表名/列名 (aggregateType=${String(aggregateType)}, tableName=${String(tableName)})`,
        'INVALID_SOURCE_IDENTIFIER'
      );
    }
    const dedupKey = `${aggregateType}:${tableName}:${idColumn}`;
    if (seen.has(dedupKey)) continue;
    seen.add(dedupKey);
    normalized.push({
      aggregateType,
      tableName,
      idColumn,
      revisionColumn: revisionColumn || null,
    });
  }
  return normalized;
}

async function runReadOnlyScan(db, options) {
  const startedAt = Date.now();
  const batchSize = clampBatchSize(options.batchSize);
  const cursor = toNonNegativeInt(
    options.cursor !== undefined ? options.cursor : options.afterId !== undefined ? options.afterId : options.lastId,
    0,
    'cursor'
  );
  const leaseMs = toNonNegativeInt(options.leaseMs, 5 * 60 * 1000, 'leaseMs');
  const staleThresholdMs = toNonNegativeInt(options.staleThresholdMs, 10 * 60 * 1000, 'staleThresholdMs');
  const aggregateTypeFilter =
    options.aggregateType && VALID_AGGREGATE_TYPES.has(options.aggregateType)
      ? options.aggregateType
      : options.aggregateType
        ? (() => {
            throw new ReconciliationConfigError('非法 aggregateType 过滤参数');
          })()
        : null;

  const sources = normalizeSources(options.sources);

  // 1. 业务 done 但缺失有效 map 指针/版本落后（纯 SELECT，COUNT(*) OVER() 给出精确命中总数）
  const doneMissingRes = await db.query(
    `SELECT o.id, o.aggregate_type, o.aggregate_id, o.sync_revision, o.event_type, o.status, o.processed_at,
            COUNT(*) OVER()::int AS total_matches
       FROM public.pg_sync_outbox o
      WHERE o.status = 'done'
        AND o.id > $1::bigint
        AND ($3::varchar IS NULL OR o.aggregate_type = $3)
        AND NOT EXISTS (
          SELECT 1 FROM public.external_record_map m
           WHERE m.biz_type = o.aggregate_type
             AND m.pg_id = o.aggregate_id
             AND m.sync_status = 'synced'
             AND m.feishu_record_id IS NOT NULL
             AND m.last_synced_sync_revision >= o.sync_revision
        )
      ORDER BY o.id ASC
      LIMIT $2`,
    [String(cursor), batchSize, aggregateTypeFilter]
  );
  const doneMissingRows = doneMissingRes.rows || [];
  const doneMissingTotal = totalFromWindow(doneMissingRows);

  // 2. Outbox 长期滞留 processing / 租约过期
  const stuckRes = await db.query(
    `SELECT id, aggregate_type, aggregate_id, sync_revision, status, attempts, reclaim_count,
            locked_at, locked_by, next_retry_at, COUNT(*) OVER()::int AS total_matches
       FROM public.pg_sync_outbox
      WHERE status = 'processing'
        AND (locked_at IS NULL OR locked_at < now() - ($1::bigint * interval '1 millisecond'))
        AND ($4::varchar IS NULL OR aggregate_type = $4)
        AND id > $2::bigint
      ORDER BY id ASC
      LIMIT $3`,
    [String(leaseMs), String(cursor), batchSize, aggregateTypeFilter]
  );
  const stuckRows = stuckRes.rows || [];

  // 3. map 状态看板指标（synced/pending/error/manual_review 真实枚举）
  const mapStatusRes = await db.query(
    `SELECT biz_type, sync_status, COUNT(*)::int AS count,
            COUNT(*) FILTER (WHERE updated_at < now() - ($1::bigint * interval '1 millisecond'))::int AS stale_count
       FROM public.external_record_map
      GROUP BY biz_type, sync_status
      ORDER BY biz_type ASC, sync_status ASC`,
    [String(staleThresholdMs)]
  );

  // 4. sync_status='synced' 却无远端 record_id 的异常指针
  const mapNoRecRes = await db.query(
    `SELECT id, biz_type, pg_table, pg_id, feishu_app_token, feishu_table_id, sync_status,
            last_synced_sync_revision, updated_at, COUNT(*) OVER()::int AS total_matches
       FROM public.external_record_map
      WHERE sync_status = 'synced' AND feishu_record_id IS NULL
      ORDER BY id ASC
      LIMIT $1`,
    [batchSize]
  );

  // 5. 防御性重复有效 map 检测（同一业务+目标 >1 行；正常由 uq_external_map_pg_target 保证为 0）
  const dupMapRes = await db.query(
    `SELECT biz_type, pg_table, pg_id, feishu_app_token, feishu_table_id,
            COUNT(*)::int AS row_count
       FROM (
         SELECT biz_type, pg_table, pg_id, feishu_app_token, feishu_table_id
           FROM public.external_record_map
          ORDER BY biz_type, pg_table, pg_id, feishu_app_token, feishu_table_id
          LIMIT 10000
       ) sub
      GROUP BY biz_type, pg_table, pg_id, feishu_app_token, feishu_table_id
     HAVING COUNT(*) > 1
      ORDER BY biz_type, pg_table, pg_id
      LIMIT $1`,
    [batchSize]
  );

  const outboxStatusRes = await db.query(
    `SELECT status, COUNT(*)::int AS count FROM public.pg_sync_outbox GROUP BY status ORDER BY status ASC`
  );

  // 6. 受信任服务端业务源对账：先核验表与列在 information_schema 真实存在，再执行安全 SQL
  const sourcesChecked = [];
  const sourcesSkipped = [];
  const sourcesReport = [];
  let bizMissingTotal = 0;
  let orphanOutboxTotal = 0;
  const businessMissingOrStaleMap = [];
  const orphanOutbox = [];

  for (const src of sources) {
    const colRes = await db.query(
      `SELECT column_name FROM information_schema.columns
        WHERE table_schema = 'public' AND table_name = $1`,
      [src.tableName]
    );
    const columns = new Set((colRes.rows || []).map((r) => r.column_name));
    if (columns.size === 0) {
      sourcesSkipped.push({
        aggregateType: src.aggregateType,
        tableName: src.tableName,
        reason: 'TABLE_NOT_FOUND',
      });
      continue;
    }
    if (!columns.has(src.idColumn)) {
      sourcesSkipped.push({
        aggregateType: src.aggregateType,
        tableName: src.tableName,
        reason: 'ID_COLUMN_NOT_FOUND',
        idColumn: src.idColumn,
      });
      continue;
    }
    const hasRevision = Boolean(src.revisionColumn && columns.has(src.revisionColumn));
    sourcesChecked.push(src);

    // 孤儿活跃 Outbox：业务表已不存在该 aggregate_id
    const orphanRes = await db.query(
      `SELECT o.id, o.aggregate_type, o.aggregate_id, o.sync_revision, o.status, o.created_at,
              COUNT(*) OVER()::int AS total_matches
         FROM public.pg_sync_outbox o
        WHERE o.aggregate_type = $1
          AND o.status IN ('pending', 'processing', 'retry_wait')
          AND ($4::varchar IS NULL OR o.aggregate_type = $4)
          AND o.id > $2::bigint
          AND NOT EXISTS (
            SELECT 1 FROM public.${src.tableName} b
             WHERE b.${src.idColumn} = o.aggregate_id
          )
        ORDER BY o.id ASC
        LIMIT $3`,
      [src.aggregateType, String(cursor), batchSize, aggregateTypeFilter]
    );
    const orphanRows = orphanRes.rows || [];
    const orphanCount = totalFromWindow(orphanRows);
    orphanOutboxTotal += orphanCount;
    orphanOutbox.push(...stripWindowCount(orphanRows));

    // 业务行未同步 / map 版本落后 / map 状态非 synced
    const lagSql = hasRevision
      ? `SELECT b.${src.idColumn} AS id, b.${src.revisionColumn} AS sync_revision,
                COUNT(*) OVER()::int AS total_matches
           FROM public.${src.tableName} b
          WHERE b.${src.idColumn} > $3::bigint
            AND ($5::varchar IS NULL OR $1 = $5)
            AND NOT EXISTS (
              SELECT 1 FROM public.external_record_map m
               WHERE m.biz_type = $1 AND m.pg_table = $2 AND m.pg_id = b.${src.idColumn}
                 AND m.sync_status = 'synced'
                 AND m.feishu_record_id IS NOT NULL
                 AND m.last_synced_sync_revision >= b.${src.revisionColumn}
            )
          ORDER BY b.${src.idColumn} ASC
          LIMIT $4`
      : `SELECT b.${src.idColumn} AS id, 0::bigint AS sync_revision,
                COUNT(*) OVER()::int AS total_matches
           FROM public.${src.tableName} b
          WHERE b.${src.idColumn} > $3::bigint
            AND ($5::varchar IS NULL OR $1 = $5)
            AND NOT EXISTS (
              SELECT 1 FROM public.external_record_map m
               WHERE m.biz_type = $1 AND m.pg_table = $2 AND m.pg_id = b.${src.idColumn}
                 AND m.feishu_record_id IS NOT NULL
            )
          ORDER BY b.${src.idColumn} ASC
          LIMIT $4`;

    const lagRes = await db.query(lagSql, [
      src.aggregateType,
      src.tableName,
      String(cursor),
      batchSize,
      aggregateTypeFilter,
    ]);
    const lagRows = lagRes.rows || [];
    const lagCount = totalFromWindow(lagRows);
    bizMissingTotal += lagCount;
    businessMissingOrStaleMap.push(
      ...stripWindowCount(lagRows).map((r) => ({
        ...r,
        aggregateType: src.aggregateType,
        tableName: src.tableName,
      }))
    );

    sourcesReport.push({
      aggregateType: src.aggregateType,
      tableName: src.tableName,
      idColumn: src.idColumn,
      revisionColumnUsed: hasRevision ? src.revisionColumn : null,
      businessMissingOrStaleMapCount: lagCount,
      orphanOutboxCount: orphanCount,
    });
  }

  const lastOutboxRow = doneMissingRows.length > 0 ? doneMissingRows[doneMissingRows.length - 1] : null;
  const nextCursor = lastOutboxRow ? String(lastOutboxRow.id) : String(cursor);

  const mapStatusSummary = mapStatusRes.rows || [];
  const outboxByStatus = {};
  for (const r of outboxStatusRes.rows || []) outboxByStatus[r.status] = Number(r.count) || 0;

  return {
    ok: true,
    dryRun: true,
    skipped: false,
    scannedAt: new Date().toISOString(),
    durationMs: Date.now() - startedAt,
    cursor: String(cursor),
    nextCursor,
    batchSize,
    summary: {
      doneButMissingMap: doneMissingTotal,
      stuckProcessing: totalFromWindow(stuckRows),
      businessMissingOrStaleMap: bizMissingTotal,
      orphanOutbox: orphanOutboxTotal,
      mapSyncedWithoutRecordId: totalFromWindow(mapNoRecRes.rows || []),
      duplicateBusinessTargetMap: (dupMapRes.rows || []).length,
      outboxByStatus,
    },
    categories: {
      done_but_missing_map: {
        count: doneMissingTotal,
        items: stripWindowCount(doneMissingRows),
      },
      map_revision_or_status_lag: {
        count: bizMissingTotal,
        items: businessMissingOrStaleMap,
      },
      stuck_processing_outbox: {
        count: totalFromWindow(stuckRows),
        items: stripWindowCount(stuckRows),
      },
      orphan_outbox: {
        count: orphanOutboxTotal,
        items: orphanOutbox,
      },
      duplicate_active_map: {
        count: (dupMapRes.rows || []).length,
        items: dupMapRes.rows || [],
      },
      synced_map_missing_record_id: {
        count: totalFromWindow(mapNoRecRes.rows || []),
        items: stripWindowCount(mapNoRecRes.rows || []),
      },
    },
    mapStatusSummary,
    sourcesChecked,
    sourcesSkipped,
    sourcesReport,
  };
}

/**
 * 纯只读差异扫描（带非阻塞会话级 advisory lock 互斥）。
 * options: { pool | dbPool | client, cursor | afterId | lastId, batchSize, sources, leaseMs, staleThresholdMs,
 *            aggregateType, lockName, hooks: { afterLockAcquired? } }
 */
async function scanReconciliationDiffs(options = {}) {
  const lockName = options.lockName || RECONCILIATION_LOCK_NAME;
  // 参数与 sources 白名单校验放在拿锁之前，非法参数不占用任何会话资源
  normalizeSources(options.sources);
  clampBatchSize(options.batchSize);

  let client = options.client || null;
  const pool = options.pool || options.dbPool || null;
  const ownsClient = !client;

  if (!client) {
    if (!pool || typeof pool.connect !== 'function') {
      throw new ReconciliationConfigError('scanReconciliationDiffs 需要传入 pool（具备 connect）或 client');
    }
    client = await pool.connect();
  }

  let lockAcquired = false;
  try {
    if (options.skipLock === true) {
      return await runReadOnlyScan(client, options);
    }

    const lockRes = await client.query('SELECT pg_try_advisory_lock(hashtextextended($1, 0)) AS locked', [lockName]);
    lockAcquired = Boolean(lockRes.rows && lockRes.rows[0] && lockRes.rows[0].locked);
    if (!lockAcquired) {
      return { ok: true, skipped: true, reason: 'lock_busy', dryRun: true };
    }

    if (options.hooks && typeof options.hooks.afterLockAcquired === 'function') {
      await options.hooks.afterLockAcquired();
    }

    return await runReadOnlyScan(client, options);
  } finally {
    try {
      if (lockAcquired) {
        await client.query('SELECT pg_advisory_unlock(hashtextextended($1, 0))', [lockName]);
      }
    } catch (_) {
      // 会话断开时 PG 会自动释放会话级锁
    } finally {
      if (ownsClient && client && typeof client.release === 'function') {
        client.release();
      }
    }
  }
}

/**
 * 补漏补发接口（默认关闭，GBD-04/GBD-05 BUSINESS_DECISION_REQUIRED 授权门）。
 * 必须同时满足：allowWrites === true、显式注入 enqueueFn(client, item) 回调。
 * 每条候选在独立事务内先查同聚合是否已有活跃 Outbox，有则跳过；绝不触碰飞书。
 */
async function requeueMissingOutbox(options = {}) {
  if (options.allowWrites !== true) {
    return {
      ok: false,
      code: 'BUSINESS_DECISION_REQUIRED',
      message: 'Outbox 补发/补偿写入默认关闭：须获 GBD-04/GBD-05 明确授权并显式传 allowWrites=true',
      retryable: false,
      attempted: 0,
      enqueued: 0,
      skippedActive: 0,
    };
  }

  if (typeof options.enqueueFn !== 'function') {
    return {
      ok: false,
      code: 'BUSINESS_DECISION_REQUIRED',
      message: '未注入受控 enqueueFn(client, item) 入队回调，拒绝执行任何补偿写入',
      retryable: false,
      attempted: 0,
      enqueued: 0,
      skippedActive: 0,
    };
  }

  const maxBackfillRaw = options.maxBackfill === undefined ? 100 : Number(options.maxBackfill);
  const maxBackfill = Math.min(2000, Math.max(1, Math.floor(Number.isFinite(maxBackfillRaw) ? maxBackfillRaw : 100)));

  let candidates = options.candidates;
  if (!Array.isArray(candidates)) {
    const scanRes = await scanReconciliationDiffs(options);
    if (scanRes.skipped) {
      return { ok: false, code: 'RECONCILIATION_LOCK_BUSY', retryable: true, enqueued: 0 };
    }
    candidates = [
      ...scanRes.categories.map_revision_or_status_lag.items.map((it) => ({
        aggregateType: it.aggregateType,
        aggregateId: it.id,
        syncRevision: Number(it.sync_revision) || 1,
        eventType: 'upsert',
      })),
      ...scanRes.categories.done_but_missing_map.items.map((it) => ({
        aggregateType: it.aggregate_type,
        aggregateId: it.aggregate_id,
        syncRevision: Number(it.sync_revision) || 1,
        eventType: it.event_type || 'upsert',
      })),
    ];
  }

  const pool = options.pool || options.dbPool || null;
  const runTx =
    typeof options.runInTransaction === 'function'
      ? options.runInTransaction
      : async (fn) => {
          if (!pool || typeof pool.connect !== 'function') {
            throw new ReconciliationConfigError('requeueMissingOutbox 需要 pool 或 runInTransaction');
          }
          const txClient = await pool.connect();
          try {
            await txClient.query('BEGIN');
            const out = await fn(txClient);
            await txClient.query('COMMIT');
            return out;
          } catch (err) {
            await txClient.query('ROLLBACK').catch(() => {});
            throw err;
          } finally {
            txClient.release();
          }
        };

  let attempted = 0;
  let enqueued = 0;
  let skippedActive = 0;
  const errors = [];
  const details = [];

  for (const item of candidates) {
    if (attempted >= maxBackfill) break;
    if (!item || !VALID_AGGREGATE_TYPES.has(item.aggregateType) || item.aggregateId == null) continue;
    attempted += 1;
    try {
      const r = await runTx(async (txClient) => {
        const active = await txClient.query(
          `SELECT id FROM public.pg_sync_outbox
            WHERE aggregate_type = $1 AND aggregate_id = $2
              AND status IN ('pending', 'processing', 'retry_wait')
            ORDER BY id ASC LIMIT 1`,
          [String(item.aggregateType), String(item.aggregateId)]
        );
        if (active.rows && active.rows.length > 0) {
          return { skippedActive: true, existingOutboxId: active.rows[0].id };
        }
        const out = await options.enqueueFn(txClient, {
          aggregateType: item.aggregateType,
          aggregateId: item.aggregateId,
          syncRevision: Number(item.syncRevision) > 0 ? Number(item.syncRevision) : 1,
          eventType: item.eventType === 'void' ? 'void' : 'upsert',
        });
        return { skippedActive: false, result: out };
      });
      if (r.skippedActive) skippedActive += 1;
      else enqueued += 1;
      details.push({ aggregateType: item.aggregateType, aggregateId: String(item.aggregateId), ...r });
    } catch (err) {
      errors.push({
        aggregateType: item.aggregateType,
        aggregateId: String(item.aggregateId),
        message: sanitizeErrorMessage((err && err.message) || String(err)),
      });
    }
  }

  return {
    ok: errors.length === 0,
    code: errors.length === 0 ? 'REQUEUE_COMPLETED' : 'REQUEUE_PARTIAL_ERROR',
    dryRun: false,
    attempted,
    enqueued,
    skippedActive,
    maxBackfill,
    errors,
    details,
  };
}

function createOutboxReconciliationService(defaults = {}) {
  return {
    lockName: defaults.lockName || RECONCILIATION_LOCK_NAME,
    scanReconciliationDiffs: (options = {}) =>
      scanReconciliationDiffs({ ...defaults, ...options }),
    requeueMissingOutbox: (options = {}) =>
      requeueMissingOutbox({ ...defaults, ...options }),
  };
}

module.exports = {
  RECONCILIATION_LOCK_NAME,
  DEFAULT_SERVER_SOURCES,
  ReconciliationConfigError,
  scanReconciliationDiffs,
  requeueMissingOutbox,
  createOutboxReconciliationService,
};
