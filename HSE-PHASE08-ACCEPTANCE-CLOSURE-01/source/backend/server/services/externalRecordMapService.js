'use strict';

/**
 * external_record_map 映射指针数据访问服务（PKG-3 独占，纯数据访问层）。
 *
 * 已核实真实表结构（001_r03_core_tables.sql 与 test_hse_t0b_pkg3_01 information_schema/pg_constraint/pg_indexes 一致）：
 * - 表：public.external_record_map
 * - 主键：id (bigserial)
 * - 业务+目标唯一约束 uq_external_map_pg_target：
 *     UNIQUE (biz_type, pg_table, pg_id, feishu_app_token, feishu_table_id)
 * - 远端指针防重部分唯一索引 ux_external_record_map_feishu_rec：
 *     UNIQUE (biz_type, feishu_app_token, feishu_table_id, feishu_record_id) WHERE feishu_record_id IS NOT NULL
 * - 真实状态列名为 sync_status，CHECK 允许值仅 'synced' | 'pending' | 'error' | 'manual_review'
 *   （表中不存在 status 列，也不存在 'failed' 状态枚举；失败状态落 'error'，404 等人工复核落 'manual_review'）。
 * - 无 DDL 变更需求：既有唯一约束已足够支撑 ON CONFLICT 幂等 upsert，未占用迁移 004 号段。
 *
 * 事务纪律：
 * - 全部函数支持传入事务 client（也兼容 pool 执行单条原子 SQL），参数化 SQL，绝不自行 BEGIN/COMMIT/ROLLBACK。
 * - 日志/last_error 一律脱敏，绝不把 token/secret 写库。
 */

const { AGGREGATE_TYPES, AGGREGATE_TABLE_MAP, SYNC_STATUS } = require('../constants/r03Contracts');
const { sanitizeErrorMessage } = require('./feishuSyncClient');

const VALID_BIZ_TYPES = new Set(Object.values(AGGREGATE_TYPES));
const VALID_PG_TABLES = new Set(Object.values(AGGREGATE_TABLE_MAP));
const VALID_SYNC_STATUSES = new Set(Object.values(SYNC_STATUS));

const BUSINESS_UNIQUE_COLUMNS = Object.freeze([
  'biz_type',
  'pg_table',
  'pg_id',
  'feishu_app_token',
  'feishu_table_id',
]);

class ExternalRecordMapError extends Error {
  constructor(message, { code = 'EXTERNAL_MAP_ERROR', retryable = false, pgCode, constraint, cause } = {}) {
    super(sanitizeErrorMessage(message).slice(0, 2000));
    this.name = 'ExternalRecordMapError';
    this.code = code;
    this.retryable = Boolean(retryable);
    if (pgCode !== undefined) this.pgCode = pgCode;
    if (constraint !== undefined) this.constraint = constraint;
    if (cause !== undefined) this.cause = cause;
  }
}

/**
 * PostgreSQL SQLSTATE 分类：
 * - 23xxx（唯一/外键/检查约束违反）与 22xxx（数据格式/超长/数值越界）为确定性数据错误 → 不可重试；
 * - 40P01（死锁）、40001（序列化失败）属于瞬时可重试冲突。
 */
function isNonRetryableSqlState(code) {
  return typeof code === 'string' && /^(23|22)[0-9A-Z]{3}$/i.test(code);
}

function wrapPgError(err) {
  if (err instanceof ExternalRecordMapError) return err;
  const sqlState = err && err.code;
  if (sqlState === '23505') {
    const constraint = err && err.constraint;
    const isPointerConflict = constraint === 'ux_external_record_map_feishu_rec';
    return new ExternalRecordMapError(
      isPointerConflict
        ? `external_record_map 远端指针唯一冲突（feishu_record_id 已被占用）: constraint=${constraint}`
        : `external_record_map 唯一约束冲突（非指针唯一索引）: constraint=${constraint || 'unknown'}`,
      {
        code: isPointerConflict ? 'MAP_RECORD_POINTER_CONFLICT' : 'MAP_DB_CONSTRAINT_VIOLATION',
        retryable: false,
        pgCode: sqlState,
        constraint,
      }
    );
  }
  if (isNonRetryableSqlState(sqlState)) {
    return new ExternalRecordMapError(
      `external_record_map 约束/数据值错误 (SQLSTATE=${sqlState}, constraint=${err.constraint || '-'}): ${err.message}`,
      {
        code: 'MAP_DB_CONSTRAINT_VIOLATION',
        retryable: false,
        pgCode: sqlState,
        constraint: err.constraint,
      }
    );
  }
  if (sqlState === '40P01' || sqlState === '40001') {
    return new ExternalRecordMapError(`external_record_map 并发事务冲突（可重试）: ${err.message}`, {
      code: 'MAP_TRANSACTION_CONFLICT_RETRYABLE',
      retryable: true,
      pgCode: sqlState,
    });
  }
  return new ExternalRecordMapError((err && err.message) || 'external_record_map 数据库操作失败', {
    code: 'MAP_DB_OPERATION_FAILED',
    retryable: true,
    pgCode: typeof sqlState === 'string' ? sqlState : undefined,
  });
}

function normalizeArgs(first, second) {
  if (first && typeof first.query === 'function') {
    return { db: first, params: second || {} };
  }
  if (first && typeof first === 'object') {
    const db = first.client || first.db || first.pool || first.dbPool;
    if (db && typeof db.query === 'function') return { db, params: first };
  }
  throw new ExternalRecordMapError(
    '必须传入具备 query() 的 client/pool（fn(client, params) 或 fn({ client, ...params })）',
    { code: 'INVALID_DB_HANDLE', retryable: false }
  );
}

function toPositiveBigIntString(v, label) {
  if (typeof v === 'string' && /^[1-9]\d*$/.test(v.trim())) {
    const n = Number(v.trim());
    if (!Number.isSafeInteger(n)) {
      throw new ExternalRecordMapError(`${label} 超出安全整数范围`, { code: 'INVALID_PG_ID', retryable: false });
    }
    return String(n);
  }
  if (typeof v === 'number' && Number.isSafeInteger(v) && v > 0) return String(v);
  throw new ExternalRecordMapError(`${label} 必须为正整数`, { code: 'INVALID_PG_ID', retryable: false });
}

function toNonNegativeBigIntString(v, label) {
  if (v === undefined || v === null || v === '') return '0';
  if (typeof v === 'string' && /^(0|[1-9]\d*)$/.test(v.trim())) {
    const n = Number(v.trim());
    if (!Number.isSafeInteger(n)) {
      throw new ExternalRecordMapError(`${label} 超出安全整数范围`, {
        code: 'INVALID_SYNC_REVISION',
        retryable: false,
      });
    }
    return String(n);
  }
  if (typeof v === 'number' && Number.isSafeInteger(v) && v >= 0) return String(v);
  throw new ExternalRecordMapError(`${label} 必须为非负整数`, {
    code: 'INVALID_SYNC_REVISION',
    retryable: false,
  });
}

function resolveBizAndTable(params) {
  const bizType = params.bizType || params.biz_type || params.aggregateType || params.aggregate_type;
  if (!VALID_BIZ_TYPES.has(bizType)) {
    throw new ExternalRecordMapError(`非法 biz_type: ${String(bizType)}`, {
      code: 'INVALID_BIZ_TYPE',
      retryable: false,
    });
  }
  const pgTable = params.pgTable || params.pg_table || AGGREGATE_TABLE_MAP[bizType];
  if (!VALID_PG_TABLES.has(pgTable)) {
    throw new ExternalRecordMapError(`非法 pg_table: ${String(pgTable)}`, {
      code: 'INVALID_PG_TABLE',
      retryable: false,
    });
  }
  return { bizType, pgTable };
}

function resolveTarget(params) {
  const appToken = params.appToken || params.feishuAppToken || params.feishu_app_token;
  const tableId = params.tableId || params.feishuTableId || params.feishu_table_id;
  if (
    typeof appToken !== 'string' ||
    !appToken.trim() ||
    appToken.trim().length > 32 ||
    typeof tableId !== 'string' ||
    !tableId.trim() ||
    tableId.trim().length > 32
  ) {
    throw new ExternalRecordMapError('feishu_app_token / feishu_table_id 必须为 1~32 字符的非空字符串', {
      code: 'INVALID_FEISHU_TARGET',
      retryable: false,
    });
  }
  return { appToken: appToken.trim(), tableId: tableId.trim() };
}

function normalizeBusinessKey(params, { requireTarget = false } = {}) {
  const { bizType, pgTable } = resolveBizAndTable(params);
  const rawId =
    params.pgId !== undefined
      ? params.pgId
      : params.pg_id !== undefined
        ? params.pg_id
        : params.aggregateId;
  const pgId = toPositiveBigIntString(rawId, 'pg_id');
  const hasAnyTarget =
    params.appToken != null ||
    params.tableId != null ||
    params.feishuAppToken != null ||
    params.feishuTableId != null ||
    params.feishu_app_token != null ||
    params.feishu_table_id != null;
  if (requireTarget || hasAnyTarget) {
    const { appToken, tableId } = resolveTarget(params);
    return { bizType, pgTable, pgId, appToken, tableId, hasTarget: true };
  }
  return { bizType, pgTable, pgId, hasTarget: false };
}

/**
 * 按业务键 + 目标表精确查询映射指针，返回行或 null。
 */
async function findExternalPointer(first, second) {
  const { db, params } = normalizeArgs(first, second);
  const key = normalizeBusinessKey(params, { requireTarget: true });
  const res = await db.query(
    `SELECT * FROM public.external_record_map
      WHERE biz_type = $1 AND pg_table = $2 AND pg_id = $3
        AND feishu_app_token = $4 AND feishu_table_id = $5`,
    [key.bizType, key.pgTable, key.pgId, key.appToken, key.tableId]
  );
  return (res.rows && res.rows[0]) || null;
}

/**
 * 列出指定 PG 业务键下的全部目标映射（一对多目标场景）。
 */
async function listBusinessPointers(first, second) {
  const { db, params } = normalizeArgs(first, second);
  const key = normalizeBusinessKey(params, { requireTarget: false });
  const res = await db.query(
    `SELECT * FROM public.external_record_map
      WHERE biz_type = $1 AND pg_table = $2 AND pg_id = $3
      ORDER BY id ASC`,
    [key.bizType, key.pgTable, key.pgId]
  );
  return res.rows || [];
}

/**
 * 幂等写入/更新映射指针（不自行 commit）。
 * 使用既有唯一约束 ON CONFLICT (biz_type, pg_table, pg_id, feishu_app_token, feishu_table_id) DO UPDATE。
 * 防指针覆盖：已有非空 feishu_record_id 与新写入值不同（且新值非空）时 WHERE 条件不命中、rowCount=0，
 * 抛出 code='MAP_RECORD_POINTER_CONFLICT'、retryable=false 错误，绝不静默改指另一张飞书记录。
 * attachment_sync_state 与 migration_batch_id 未显式传入时保留原值（避免文本字段同步覆盖附件状态）。
 */
async function upsertExternalPointer(first, second) {
  const { db, params } = normalizeArgs(first, second);
  let key;
  try {
    key = normalizeBusinessKey(params, { requireTarget: true });
  } catch (err) {
    throw wrapPgError(err);
  }

  const feishuRecordIdRaw =
    params.feishuRecordId !== undefined ? params.feishuRecordId : params.feishu_record_id;
  const feishuRecordId =
    feishuRecordIdRaw === undefined || feishuRecordIdRaw === null || feishuRecordIdRaw === ''
      ? null
      : String(feishuRecordIdRaw).trim();
  if (feishuRecordId !== null && feishuRecordId.length > 32) {
    throw new ExternalRecordMapError('feishu_record_id 长度超过列上限 32', {
      code: 'INVALID_FEISHU_RECORD_ID',
      retryable: false,
    });
  }

  const syncStatus =
    params.syncStatus || params.sync_status || (feishuRecordId ? SYNC_STATUS.SYNCED : SYNC_STATUS.PENDING);
  if (!VALID_SYNC_STATUSES.has(syncStatus)) {
    throw new ExternalRecordMapError(`非法 sync_status: ${String(syncStatus)}`, {
      code: 'INVALID_SYNC_STATUS',
      retryable: false,
    });
  }

  const revision = toNonNegativeBigIntString(
    params.lastSyncedSyncRevision !== undefined
      ? params.lastSyncedSyncRevision
      : params.last_synced_sync_revision !== undefined
        ? params.last_synced_sync_revision
        : params.syncRevision,
    'last_synced_sync_revision'
  );

  const syncHashRaw =
    params.syncHash !== undefined ? params.syncHash : params.sync_hash;
  const syncHash =
    syncHashRaw === undefined || syncHashRaw === null ? null : String(syncHashRaw).slice(0, 64);

  const lastErrorRaw =
    params.lastError !== undefined ? params.lastError : params.last_error;
  const lastError =
    lastErrorRaw === undefined || lastErrorRaw === null || lastErrorRaw === ''
      ? null
      : sanitizeErrorMessage(lastErrorRaw).slice(0, 2000);

  const hasAttachmentState =
    params.attachmentSyncState !== undefined || params.attachment_sync_state !== undefined;
  const attachmentStateVal = hasAttachmentState
    ? params.attachmentSyncState !== undefined
      ? params.attachmentSyncState
      : params.attachment_sync_state
    : {};
  const attachmentStateJson =
    attachmentStateVal && typeof attachmentStateVal === 'object'
      ? JSON.stringify(attachmentStateVal)
      : '{}';

  const migrationBatchIdRaw =
    params.migrationBatchId !== undefined ? params.migrationBatchId : params.migration_batch_id;
  const migrationBatchId =
    migrationBatchIdRaw === undefined || migrationBatchIdRaw === null
      ? null
      : String(migrationBatchIdRaw).slice(0, 40);

  const protectPointer = params.protectPointer !== false;
  const conflictWhere = protectPointer
    ? `WHERE public.external_record_map.feishu_record_id IS NULL
        OR EXCLUDED.feishu_record_id IS NULL
        OR public.external_record_map.feishu_record_id = EXCLUDED.feishu_record_id`
    : '';

  const lockKey = `external_record_map:${JSON.stringify([
    key.bizType,
    key.pgTable,
    key.pgId,
    key.appToken,
    key.tableId,
  ])}`;

  const sql = `WITH map_lock AS MATERIALIZED (
     SELECT pg_advisory_xact_lock(hashtextextended($14, 0)) AS locked
   )
   INSERT INTO public.external_record_map
     (biz_type, pg_table, pg_id, feishu_app_token, feishu_table_id,
      feishu_record_id, last_synced_sync_revision, sync_hash, sync_status,
      last_error, attachment_sync_state, migration_batch_id, updated_at)
   SELECT $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, COALESCE($11::jsonb, '{}'::jsonb), $12, now()
   FROM map_lock
   ON CONFLICT (biz_type, pg_table, pg_id, feishu_app_token, feishu_table_id)
   DO UPDATE SET
     feishu_record_id = COALESCE(EXCLUDED.feishu_record_id, public.external_record_map.feishu_record_id),
     last_synced_sync_revision = EXCLUDED.last_synced_sync_revision,
     sync_hash = EXCLUDED.sync_hash,
     sync_status = EXCLUDED.sync_status,
     last_error = EXCLUDED.last_error,
     attachment_sync_state = CASE
       WHEN $13::boolean THEN EXCLUDED.attachment_sync_state
       ELSE public.external_record_map.attachment_sync_state
     END,
     migration_batch_id = COALESCE(EXCLUDED.migration_batch_id, public.external_record_map.migration_batch_id),
     updated_at = now()
   ${conflictWhere}
   RETURNING *`;

  try {
    const res = await db.query(sql, [
      key.bizType,
      key.pgTable,
      key.pgId,
      key.appToken,
      key.tableId,
      feishuRecordId,
      revision,
      syncHash,
      syncStatus,
      lastError,
      attachmentStateJson,
      migrationBatchId,
      hasAttachmentState,
      lockKey,
    ]);

    if (!res.rows || res.rows.length === 0) {
      throw new ExternalRecordMapError(
        `映射指针冲突：业务键 (${key.bizType}, ${key.pgTable}, ${key.pgId}) 已绑定不同的远端 feishu_record_id，拒绝静默覆盖`,
        { code: 'MAP_RECORD_POINTER_CONFLICT', retryable: false }
      );
    }
    return { ok: true, row: res.rows[0] };
  } catch (err) {
    throw wrapPgError(err);
  }
}

/**
 * 重放前清理/失效指定业务键的旧指针。
 * 强制要求完整业务键 (biz_type, pg_table, pg_id)，绝不接受空过滤清全表；
 * 可选同时传 appToken + tableId 只清理某个目标表（只传一个会拒绝，防止误清其他目标）。
 * mode:
 *   - 'reset'（默认）：保留映射行审计，置 feishu_record_id=NULL, sync_status='pending',
 *     last_synced_sync_revision=0, sync_hash=NULL, last_error=NULL，下次由 Worker 走 Search-Before-Create 重建指针；
 *   - 'delete'：物理删除该业务键（及可选指定目标）的映射行。
 */
async function clearPointerForReplay(first, second) {
  const { db, params } = normalizeArgs(first, second);
  const key = normalizeBusinessKey(params, { requireTarget: false });
  const mode = params.mode === 'delete' ? 'delete' : 'reset';
  const targetFilterSql = key.hasTarget
    ? ' AND feishu_app_token = $4 AND feishu_table_id = $5'
    : '';
  const values = key.hasTarget
    ? [key.bizType, key.pgTable, key.pgId, key.appToken, key.tableId]
    : [key.bizType, key.pgTable, key.pgId];

  const sql =
    mode === 'delete'
      ? `DELETE FROM public.external_record_map
          WHERE biz_type = $1 AND pg_table = $2 AND pg_id = $3${targetFilterSql}
          RETURNING *`
      : `UPDATE public.external_record_map
            SET feishu_record_id = NULL,
                last_synced_sync_revision = 0,
                sync_hash = NULL,
                sync_status = 'pending',
                last_error = NULL,
                updated_at = now()
          WHERE biz_type = $1 AND pg_table = $2 AND pg_id = $3${targetFilterSql}
          RETURNING *`;

  const res = await db.query(sql, values);
  const rows = res.rows || [];
  return { ok: true, mode, cleared: rows.length, rows };
}

/**
 * 按真实状态列 sync_status 查询异常/卡死指针。
 * statuses 仅允许 CHECK 约束真实值 ('synced','pending','error','manual_review')，默认 ['error','manual_review']。
 */
async function findStuckPointers(first, second) {
  const { db, params } = normalizeArgs(first, second);
  const rawStatuses = params.statuses || params.syncStatuses;
  const statuses = rawStatuses === undefined ? ['error', 'manual_review'] : rawStatuses;
  if (!Array.isArray(statuses) || statuses.length === 0 || statuses.some((s) => !VALID_SYNC_STATUSES.has(s))) {
    throw new ExternalRecordMapError(
      `statuses 必须是非空数组且取值属于 ${[...VALID_SYNC_STATUSES].join('/')}`,
      { code: 'INVALID_SYNC_STATUS', retryable: false }
    );
  }

  const limitRaw = params.limit === undefined ? 100 : Number(params.limit);
  if (!Number.isInteger(limitRaw) || limitRaw <= 0 || limitRaw > 1000) {
    throw new ExternalRecordMapError('limit 必须是 1~1000 的整数', {
      code: 'INVALID_LIMIT',
      retryable: false,
    });
  }

  const conditions = ['sync_status = ANY($1::varchar[])'];
  const values = [statuses];

  if (params.olderThanMs !== undefined && params.olderThanMs !== null) {
    const ms = Number(params.olderThanMs);
    if (!Number.isFinite(ms) || ms < 0) {
      throw new ExternalRecordMapError('olderThanMs 必须为非负有限数', {
        code: 'INVALID_AGE_THRESHOLD',
        retryable: false,
      });
    }
    values.push(Math.round(ms));
    conditions.push(`updated_at < now() - ($${values.length}::bigint * interval '1 millisecond')`);
  }

  if (params.cursorId !== undefined && params.cursorId !== null && params.cursorId !== '') {
    values.push(toPositiveBigIntString(params.cursorId, 'cursorId'));
    conditions.push(`id > $${values.length}::bigint`);
  }

  values.push(limitRaw);
  const limitIdx = values.length;

  const res = await db.query(
    `SELECT * FROM public.external_record_map
      WHERE ${conditions.join(' AND ')}
      ORDER BY id ASC
      LIMIT $${limitIdx}`,
    values
  );
  return res.rows || [];
}

module.exports = {
  BUSINESS_UNIQUE_COLUMNS,
  ExternalRecordMapError,
  isNonRetryableSqlState,
  findExternalPointer,
  listBusinessPointers,
  upsertExternalPointer,
  clearPointerForReplay,
  findStuckPointers,
};
