'use strict';

/**
 * 飞书 Outbox 同步 Worker（PG → 飞书只读副本，单向同步，绝不删除飞书记录）。
 *
 * 目标路由安全契约：
 * - 飞书目标表只能来自服务端受控配置：Worker 选项 `targetMap`、环境变量
 *   `FEISHU_OUTBOX_TARGET_MAP`（JSON 对象），或运维显式配置的 `FEISHU_TARGET_RESOLVER_MODULE` /
 *   代码注入的自定义 `targetResolver`。
 * - 默认受控解析器 `defaultTargetResolver` 绝不读取 event.payload.target / feishuTableId /
 *   searchValue / fields 作为目标表或幂等键来源；payload 仅作追踪快照参考。
 * - 字段映射强制使用正式 `resolveOutboxFields`（PKG-3 适配器或显式 DI）：未配置时 fail-closed
 *   走 MAPPING_NOT_CONFIGURED 配置退避（retry_wait、attempts 不增长），绝不回退裸字段拼装。
 * - 所有目标 (appToken, tableId) 均强制经过 assertFeishuTargetAllowed（生产表黑名单 +
 *   test/prod 环境互斥 + allowedTargets 显式白名单）。
 */

const crypto = require('crypto');
const {
  AGGREGATE_TABLE_MAP,
  OUTBOX_STATUS,
  OUTBOX_EVENT_TYPE,
  SYNC_STATUS,
  ContractError,
} = require('../constants/r03Contracts');
const {
  FeishuSyncError,
  sanitizeErrorMessage,
  assertFeishuTargetAllowed,
} = require('../services/feishuSyncClient');
const { buildSslConfig } = require('../utils/deployConfig');

const OUTBOX_DONE_SQL = `UPDATE public.pg_sync_outbox
   SET status = 'done',
       processed_at = now(),
       last_error = NULL,
       locked_at = NULL,
       locked_by = NULL
 WHERE id = $1 AND status = 'processing' AND locked_by = $2`;

const OUTBOX_DEAD_SQL = `UPDATE public.pg_sync_outbox
   SET status = 'dead',
       last_error = $2,
       processed_at = now(),
       locked_at = NULL,
       locked_by = NULL
 WHERE id = $1 AND status = 'processing' AND locked_by = $3`;

const OUTBOX_RETRY_SQL = `UPDATE public.pg_sync_outbox
   SET status = 'retry_wait',
       next_retry_at = now() + ($2::bigint * interval '1 millisecond'),
       last_error = $3,
       locked_at = NULL,
       locked_by = NULL
 WHERE id = $1 AND status = 'processing' AND locked_by = $4`;

const MAP_UPSERT_SQL = `INSERT INTO public.external_record_map
   (biz_type, pg_table, pg_id, feishu_app_token, feishu_table_id,
    feishu_record_id, last_synced_sync_revision, sync_hash, sync_status, last_error, updated_at)
 VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, now())
 ON CONFLICT (biz_type, pg_table, pg_id, feishu_app_token, feishu_table_id)
 DO UPDATE SET
   feishu_record_id = EXCLUDED.feishu_record_id,
   last_synced_sync_revision = EXCLUDED.last_synced_sync_revision,
   sync_hash = EXCLUDED.sync_hash,
   sync_status = EXCLUDED.sync_status,
   last_error = EXCLUDED.last_error,
   updated_at = now()`;

const OUTBOX_CONFIG_RETRY_SQL = `UPDATE public.pg_sync_outbox
   SET status = 'retry_wait',
       next_retry_at = now() + ($2::bigint * interval '1 millisecond'),
       last_error = $3,
       attempts = GREATEST(attempts - 1, 0),
       locked_at = NULL,
       locked_by = NULL
 WHERE id = $1 AND status = 'processing' AND locked_by = $4`;

const OUTBOX_RELEASE_SQL = `UPDATE public.pg_sync_outbox
   SET status = 'retry_wait',
       next_retry_at = now() + ($2::bigint * interval '1 millisecond'),
       last_error = COALESCE(last_error, $3),
       attempts = GREATEST(attempts - 1, 0),
       locked_at = NULL,
       locked_by = NULL
 WHERE id = $1 AND status = 'processing' AND locked_by = $4`;

const OUTBOX_RENEW_SQL = `UPDATE public.pg_sync_outbox
   SET locked_at = now()
 WHERE id = $1 AND status = 'processing' AND locked_by = $2`;

const NON_RETRYABLE_CODES = new Set([
  'PROD_TARGET_FORBIDDEN',
  'TEST_TARGET_FORBIDDEN',
  'TARGET_NOT_ALLOWED',
  'INVALID_FEISHU_TARGET',
  'INVALID_SYNC_ENV',
  'MISSING_SEARCH_VALUE',
  'INVALID_FIELD_RESOLVER_RESULT',
]);

// 配置未就绪错误集合：目标表未配置或字段映射未配置均进入 configRetryDelayMs 退避（不消耗 attempts、不进 dead）
const MISSING_TARGET_CODES = new Set([
  'FEISHU_TARGET_NOT_CONFIGURED',
  'MISSING_FEISHU_TARGET',
  'MAPPING_NOT_CONFIGURED',
]);
const DEFAULT_CONFIG_RETRY_DELAY_MS = 30000;

function parsePayload(raw) {
  if (!raw) return {};
  if (typeof raw === 'string') {
    try {
      const parsed = JSON.parse(raw);
      return parsed && typeof parsed === 'object' ? parsed : {};
    } catch (_) {
      return {};
    }
  }
  return typeof raw === 'object' ? raw : {};
}

function computeSyncHash(fields) {
  return crypto.createHash('sha256').update(JSON.stringify(fields || {})).digest('hex');
}

function isRecordNotFoundError(err) {
  if (!err) return false;
  const status = Number(err.httpStatus || err.status || 0);
  return status === 404 || Number(err.code) === 1254043 || Number(err.feishuCode) === 1254043;
}

function isRetryableError(err) {
  // PostgreSQL 确定性数据/约束错误（22xxx 数据异常如 22001/22P02、23xxx 约束冲突如 23505/23503）
  // 必须最优先判定为不可重试：先于 FeishuSyncError 分支与 retryable:true 标记，防止包装错误绕过 SQLSTATE 规则。
  // 范围严格限于 22/23 开头的 5 位 SQLSTATE，40P01/40001/57014 等其他码不在此扩大。
  if (err && typeof err.code === 'string' && /^(22|23)[0-9A-Z]{3}$/i.test(err.code)) return false;
  if (err instanceof ContractError) return false;
  if (err && NON_RETRYABLE_CODES.has(err.code)) return false;
  if (err && err.retryable === false) return false;
  if (err instanceof FeishuSyncError) return err.retryable !== false;
  const status = Number(err && (err.httpStatus || err.status));
  if (Number.isFinite(status) && status > 0) {
    return !(status >= 400 && status < 500 && status !== 429);
  }
  // 未知网络错误 / ETIMEDOUT / ECONNRESET 默认可重试
  return true;
}

function extractRecordId(item) {
  if (!item || typeof item !== 'object') return null;
  const id = item.record_id || item.recordId;
  return id != null && String(id).trim() ? String(id) : null;
}

function isPlainObject(value) {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value));
}

function parseTargetMapEnv(raw) {
  if (raw == null || String(raw).trim() === '') {
    return { targetMap: null, error: null };
  }
  try {
    const parsed = JSON.parse(String(raw));
    if (!isPlainObject(parsed)) {
      return { targetMap: null, error: 'FEISHU_OUTBOX_TARGET_MAP 必须是 JSON 对象' };
    }
    return { targetMap: parsed, error: null };
  } catch (err) {
    return { targetMap: null, error: `FEISHU_OUTBOX_TARGET_MAP JSON 解析失败: ${err.name || 'SyntaxError'}` };
  }
}

function isMissingTargetConfigError(err) {
  return Boolean(err && MISSING_TARGET_CODES.has(err.code));
}

function lastErrorIndicatesMissingTarget(row) {
  const lastErr = String((row && row.last_error) || '');
  return (
    lastErr.includes('FEISHU_TARGET_NOT_CONFIGURED') ||
    lastErr.includes('MISSING_FEISHU_TARGET') ||
    lastErr.includes('MAPPING_NOT_CONFIGURED')
  );
}

function mapEntryCandidates(event, aggregateRow) {
  const aggType = String((event && event.aggregate_type) || '');
  if (aggType === 'activity') {
    const pgKind =
      aggregateRow && aggregateRow.activity_kind != null
        ? String(aggregateRow.activity_kind).trim()
        : '';
    const fallbackKind = pgKind || (aggregateRow ? '' : String(parsePayload(event && event.payload).activityKind || '').trim());
    const keys = [];
    if (fallbackKind) keys.push(`activity:${fallbackKind}`);
    keys.push('activity');
    return keys;
  }
  if (aggType === 'induction_ledger') {
    return ['induction_ledger', 'induction'];
  }
  return aggType ? [aggType] : [];
}

function resolveSearchValueFromRow(aggregateRow, event, searchField, fieldMapping) {
  const mappedPgCol =
    fieldMapping && typeof fieldMapping[searchField] === 'string' ? fieldMapping[searchField] : null;
  if (mappedPgCol && aggregateRow[mappedPgCol] !== undefined && aggregateRow[mappedPgCol] !== null && String(aggregateRow[mappedPgCol]) !== '') {
    return String(aggregateRow[mappedPgCol]);
  }

  const defaultKey = `PG:${aggregateRow.biz_uuid || `${event.aggregate_type}:${event.aggregate_id}`}`;
  if (searchField === '员工工号') {
    if (aggregateRow.employee_code_snapshot != null && String(aggregateRow.employee_code_snapshot) !== '') {
      return String(aggregateRow.employee_code_snapshot);
    }
    return defaultKey;
  }
  if (searchField === '幂等键') {
    return defaultKey;
  }

  const aliasColumns = {
    记录编号: 'record_no',
    批次号: 'batch_no',
  };
  const pgCol = aliasColumns[searchField] || searchField;
  if (aggregateRow[pgCol] !== undefined && aggregateRow[pgCol] !== null && String(aggregateRow[pgCol]) !== '') {
    return String(aggregateRow[pgCol]);
  }
  return defaultKey;
}

/**
 * 默认受控目标解析器：只从服务端受控 targetMap（或环境变量 FEISHU_OUTBOX_TARGET_MAP）查找目标表。
 * - activity 优先按 PG aggregateRow.activity_kind 查 'activity:<kind>'，再回退 'activity'；
 * - patrol / hazard 查同名 key；induction_ledger 查 'induction_ledger' 或别名 'induction'；
 * - 未命中抛 FEISHU_TARGET_NOT_CONFIGURED（Worker 单独走 retry_wait 非死信退避）；
 * - 绝不信任 event.payload.target / feishuTableId / searchValue / fields。
 */
async function defaultTargetResolver({ event, aggregateRow, targetMap }) {
  if (!aggregateRow || typeof aggregateRow !== 'object') {
    throw new FeishuSyncError(
      `AGGREGATE_ROW_NOT_FOUND: PG 业务记录不存在 (aggregateType=${event && event.aggregate_type}, aggregateId=${event && event.aggregate_id})`,
      { retryable: true, code: 'AGGREGATE_ROW_NOT_FOUND' }
    );
  }

  let map = targetMap;
  if (!isPlainObject(map)) {
    const parsed = parseTargetMapEnv(process.env.FEISHU_OUTBOX_TARGET_MAP);
    map = parsed.targetMap || {};
  }

  const candidates = mapEntryCandidates(event, aggregateRow);
  const hitKey = candidates.find((key) => isPlainObject(map[key]));
  if (!hitKey) {
    throw new FeishuSyncError(
      `缺少受控飞书目标表映射（查找键: ${candidates.join(', ') || event.aggregate_type}）`,
      { retryable: false, code: 'FEISHU_TARGET_NOT_CONFIGURED' }
    );
  }

  const entry = map[hitKey];
  const appToken = typeof entry.appToken === 'string' ? entry.appToken.trim() : '';
  const tableId = typeof entry.tableId === 'string' ? entry.tableId.trim() : '';
  if (!appToken || !tableId) {
    throw new FeishuSyncError(`受控目标映射项 ${hitKey} 缺少有效 appToken/tableId`, {
      retryable: false,
      code: 'INVALID_FEISHU_TARGET',
    });
  }

  const searchField =
    typeof entry.searchField === 'string' && entry.searchField.trim()
      ? entry.searchField.trim()
      : event.aggregate_type === 'induction_ledger'
        ? '员工工号'
        : '幂等键';
  const searchValue = resolveSearchValueFromRow(aggregateRow, event, searchField, entry.fieldMapping);
  if (!searchValue) {
    throw new FeishuSyncError('无法从 PG 业务行生成飞书幂等键 searchValue', {
      retryable: false,
      code: 'MISSING_SEARCH_VALUE',
    });
  }

  const voidRecord = event.event_type === OUTBOX_EVENT_TYPE.VOID;

  return {
    appToken,
    tableId,
    searchField,
    searchValue: String(searchValue),
    voidRecord,
    voidFields: { 记录状态: '已作废' },
  };
}

/**
 * 创建飞书 Outbox Worker 实例。纯工厂：不启动定时器、不连库、不发请求。
 */
function createFeishuOutboxWorker(options = {}) {
  const {
    dbPool,
    feishuClient,
    workerId = `worker-${process.pid}-${crypto.randomUUID().slice(0, 8)}`,
    leaseMs = 5 * 60 * 1000,
    batchSize = 5,
    maxAttempts = 20,
    baseBackoffMs = 5000,
    maxBackoffMs = 30 * 60 * 1000,
    jitterMs = 5000,
    random = Math.random,
    envMode = 'test',
    allowedTargets = [],
    targetMap: targetMapOption,
    targetResolver: targetResolverOption,
    requireAggregateRow: requireAggregateRowOption,
    aggregateLoader,
    configRetryDelayMs: configRetryDelayMsOption,
    resolveOutboxFields: resolveOutboxFieldsOption,
    advisoryLock: advisoryLockOption = 'blocking',
    lockBusyRetryMs: lockBusyRetryMsOption = 2000,
    heartbeatIntervalMs: heartbeatIntervalMsOption = 0,
    releaseDelayMs: releaseDelayMsOption = 0,
    setIntervalFn = setInterval,
    clearIntervalFn = clearInterval,
    hooks = {},
  } = options;

  const advisoryLockMode =
    advisoryLockOption === 'none'
      ? 'none'
      : advisoryLockOption === 'try' || advisoryLockOption === 'non_blocking'
        ? 'try'
        : 'blocking';
  const lockBusyRetryMs =
    Number.isFinite(Number(lockBusyRetryMsOption)) && Number(lockBusyRetryMsOption) >= 0
      ? Math.round(Number(lockBusyRetryMsOption))
      : 2000;
  const heartbeatIntervalMs =
    Number.isFinite(Number(heartbeatIntervalMsOption)) && Number(heartbeatIntervalMsOption) > 0
      ? Math.round(Number(heartbeatIntervalMsOption))
      : 0;
  const releaseDelayMs =
    Number.isFinite(Number(releaseDelayMsOption)) && Number(releaseDelayMsOption) >= 0
      ? Math.round(Number(releaseDelayMsOption))
      : 0;
  const resolveOutboxFields = typeof resolveOutboxFieldsOption === 'function'
    ? resolveOutboxFieldsOption
    : null;
  const ownedIds = new Set();

  const hasCustomTargetResolver = typeof targetResolverOption === 'function';
  const targetResolver = hasCustomTargetResolver ? targetResolverOption : defaultTargetResolver;
  const requireAggregateRow =
    requireAggregateRowOption !== undefined
      ? Boolean(requireAggregateRowOption)
      : !hasCustomTargetResolver;
  const configRetryDelayMs =
    Number.isFinite(Number(configRetryDelayMsOption)) && Number(configRetryDelayMsOption) > 0
      ? Math.round(Number(configRetryDelayMsOption))
      : DEFAULT_CONFIG_RETRY_DELAY_MS;

  let resolvedTargetMap = {};
  if (targetMapOption !== undefined && targetMapOption !== null) {
    if (!isPlainObject(targetMapOption)) {
      throw new TypeError('createFeishuOutboxWorker: targetMap 必须是普通对象');
    }
    resolvedTargetMap = targetMapOption;
  } else {
    const envMap = parseTargetMapEnv(process.env.FEISHU_OUTBOX_TARGET_MAP);
    resolvedTargetMap = envMap.targetMap || {};
  }

  if (!dbPool || typeof dbPool.connect !== 'function' || typeof dbPool.query !== 'function') {
    throw new TypeError('createFeishuOutboxWorker: dbPool 必须提供 connect() 与 query()');
  }
  if (
    !feishuClient ||
    typeof feishuClient.searchRecords !== 'function' ||
    typeof feishuClient.createRecord !== 'function' ||
    typeof feishuClient.updateRecord !== 'function'
  ) {
    throw new TypeError('createFeishuOutboxWorker: feishuClient 必须提供 searchRecords/createRecord/updateRecord');
  }

  async function loadAggregateRow(row, db) {
    const tableName = AGGREGATE_TABLE_MAP[row.aggregate_type];
    if (!tableName) return null;
    // induction_ledger 主键为 employee_id，其余三张业务表主键为 id
    const pkColumn = row.aggregate_type === 'induction_ledger' ? 'employee_id' : 'id';
    if (typeof aggregateLoader === 'function') {
      const loaded = await aggregateLoader({
        event: row,
        aggregateType: row.aggregate_type,
        aggregateId: row.aggregate_id,
        tableName,
        pkColumn,
        db,
      });
      return loaded || null;
    }
    try {
      const res = await db.query(`SELECT * FROM public.${tableName} WHERE ${pkColumn} = $1`, [
        row.aggregate_id,
      ]);
      return (res.rows && res.rows[0]) || null;
    } catch (err) {
      // DB 异常绝不吞掉返回 null（防止拿空字段覆盖远端）；
      // 仅在显式自定义 targetResolver 且不要求业务行的兼容模式下，目标业务表本身不存在(42P01)/主键列缺失(42703)
      // 才返回 null 交由自定义 resolver 自行处理；连接/超时/权限等任何运行时 DB 异常一律抛出重试。
      if (!requireAggregateRow && err && (err.code === '42P01' || err.code === '42703')) {
        return null;
      }
      throw err;
    }
  }

  async function claimBatch() {
    const client = await dbPool.connect();
    let inTx = false;
    try {
      await client.query('BEGIN');
      inTx = true;

      const selected = await client.query(
        `SELECT id, status AS prev_status
           FROM public.pg_sync_outbox
          WHERE (status IN ('pending', 'retry_wait') AND next_retry_at <= now())
             OR (status = 'processing' AND (locked_at IS NULL OR locked_at < now() - ($1::bigint * interval '1 millisecond')))
          ORDER BY next_retry_at ASC, id ASC
          LIMIT $2
          FOR UPDATE SKIP LOCKED`,
        [leaseMs, batchSize]
      );

      const candidates = selected.rows || [];
      if (candidates.length === 0) {
        await client.query('COMMIT');
        inTx = false;
        return [];
      }

      const ids = candidates.map((r) => String(r.id));
      const prevStatuses = candidates.map((r) => String(r.prev_status));

      await client.query(
        `UPDATE public.pg_sync_outbox AS o
            SET status = 'processing',
                locked_at = now(),
                locked_by = $1,
                attempts = o.attempts + 1,
                reclaim_count = o.reclaim_count
                  + CASE WHEN v.prev_status = 'processing' THEN 1 ELSE 0 END
           FROM unnest($2::bigint[], $3::text[]) AS v(id, prev_status)
          WHERE o.id = v.id`,
        [workerId, ids, prevStatuses]
      );

      const full = await client.query(
        `SELECT * FROM public.pg_sync_outbox
          WHERE id = ANY($1::bigint[])
          ORDER BY id ASC`,
        [ids]
      );

      await client.query('COMMIT');
      inTx = false;
      for (const r of full.rows || []) ownedIds.add(String(r.id));
      return full.rows || [];
    } catch (err) {
      if (inTx) {
        try {
          await client.query('ROLLBACK');
        } catch (_) {
          // 保留原始错误
        }
      }
      throw err;
    } finally {
      client.release();
    }
  }

  /**
   * 归还本实例持有但未完成处理的 processing 租约：退回 retry_wait 并回退一次预领取 attempts。
   * - ids 传入数组时仅归还这些 id 中仍由本 workerId 持有的行；
   * - ids 省略时归还本实例当前记录的全部持有行。
   * 返回 { requested, released }。所有更新带 status='processing' AND locked_by=workerId 守卫。
   */
  async function releaseUnprocessed(ids, opts = {}) {
    const delayMs =
      Number.isFinite(Number(opts.delayMs)) && Number(opts.delayMs) >= 0
        ? Math.round(Number(opts.delayMs))
        : releaseDelayMs;
    const reason = sanitizeErrorMessage(opts.reason || 'worker_released') || 'worker_released';
    const targetIds = Array.isArray(ids)
      ? [...new Set(ids.map((v) => String(v && typeof v === 'object' ? v.id : v)).filter((v) => v && v !== 'undefined' && v !== 'null'))]
      : [...ownedIds];

    let released = 0;
    const releasedIds = [];
    for (const id of targetIds) {
      try {
        const res = await dbPool.query(OUTBOX_RELEASE_SQL, [id, delayMs, reason, workerId]);
        const n = Number(res && res.rowCount) || 0;
        released += n;
        if (n > 0) releasedIds.push(String(id));
        ownedIds.delete(String(id));
      } catch (err) {
        console.error(
          `[FeishuOutboxWorker] 归还租约失败 id=${id}: ${sanitizeErrorMessage(err && err.message)}`
        );
      }
    }
    return { requested: targetIds.length, released, ids: releasedIds };
  }

  async function writeOutboxDeadAudit(db, row, safeReason, action = 'outbox_dead') {
    await db.query(
      `INSERT INTO public.sys_operation_log
         (user_id, username, action, module, description, detail)
       VALUES ($1, $2, $3, $4, $5, $6::jsonb)`,
      [
        0,
        'system-worker',
        action,
        'outbox',
        `Outbox 事件 #${row.id} 进入死信：${safeReason.slice(0, 300)}`,
        JSON.stringify({
          outboxId: String(row.id),
          aggregateType: row.aggregate_type,
          aggregateId: String(row.aggregate_id),
          syncRevision: Number(row.sync_revision),
          attempts: Number(row.attempts || 0),
          error: safeReason,
        }),
      ]
    );
  }

  async function markDeadTx(db, row, safeReason, context) {
    const updated = await db.query(OUTBOX_DEAD_SQL, [row.id, safeReason, workerId]);
    if (Number(updated.rowCount || 0) === 0) return false;

    // 与 outbox dead 同事务更新 map 与审计，失败抛出由外层事务整体回滚，避免永久不一致
    if (context.mapRow && context.mapRow.id != null) {
      await db.query(
        `UPDATE public.external_record_map
            SET sync_status = $2, last_error = $3, updated_at = now()
          WHERE id = $1`,
        [context.mapRow.id, context.mapDeadStatus || SYNC_STATUS.ERROR, safeReason]
      );
    } else if (context.appToken && context.tableId) {
      await db.query(
        `UPDATE public.external_record_map
            SET sync_status = $6, last_error = $7, updated_at = now()
          WHERE biz_type = $1 AND pg_table = $2 AND pg_id = $3
            AND feishu_app_token = $4 AND feishu_table_id = $5`,
        [
          row.aggregate_type,
          AGGREGATE_TABLE_MAP[row.aggregate_type],
          row.aggregate_id,
          context.appToken,
          context.tableId,
          context.mapDeadStatus || SYNC_STATUS.ERROR,
          safeReason,
        ]
      );
    }

    await writeOutboxDeadAudit(db, row, safeReason);
    return true;
  }

  /**
   * 将当前 worker 持有的 processing 事件标为 dead（带 locked_by 租约守卫）。
   * 未传 client 时自起短事务原子提交 outbox dead + map 状态 + 审计；传入 client 时由调用方事务包裹。
   * 返回 true 表示成功落 dead，false 表示租约已丢失。
   */
  async function markDead(row, reason, { client = null, context = {} } = {}) {
    const safeReason = sanitizeErrorMessage(reason || '未知错误') || '未知错误';
    if (client) {
      return markDeadTx(client, row, safeReason, context);
    }
    const ownClient = await dbPool.connect();
    try {
      await ownClient.query('BEGIN');
      const ok = await markDeadTx(ownClient, row, safeReason, context);
      if (!ok) {
        await ownClient.query('ROLLBACK');
        return false;
      }
      await ownClient.query('COMMIT');
      return true;
    } catch (err) {
      try {
        await ownClient.query('ROLLBACK');
      } catch (_) {
        // 忽略回滚二次异常
      }
      throw err;
    } finally {
      ownClient.release();
    }
  }

  async function upsertMapDone(client, values) {
    await client.query(MAP_UPSERT_SQL, values);
  }

  async function persistSuccessTransaction(client, mapValues, row) {
    await client.query('BEGIN');
    try {
      // 先做带 locked_by 的 CAS 状态更新，拿到写入权后再 upsert map，租约丢失时零 map 写入
      const doneRes = await client.query(OUTBOX_DONE_SQL, [row.id, workerId]);
      if (Number(doneRes.rowCount || 0) === 0) {
        await client.query('ROLLBACK');
        return false;
      }
      await upsertMapDone(client, mapValues);
      await client.query('COMMIT');
      return true;
    } catch (err) {
      try {
        await client.query('ROLLBACK');
      } catch (_) {
        // 忽略二次异常
      }
      throw err;
    }
  }

  async function handleRemoteRecordMissing(client, row, mapRow, err) {
    const safeReason = sanitizeErrorMessage(
      (err && (err.safeMessage || err.message)) || '飞书记录已被删除(404)'
    );
    await client.query('BEGIN');
    try {
      await client.query(
        `UPDATE public.external_record_map
            SET sync_status = $2, last_error = $3, updated_at = now()
          WHERE id = $1`,
        [mapRow.id, SYNC_STATUS.MANUAL_REVIEW, safeReason]
      );
      const deadRes = await client.query(OUTBOX_DEAD_SQL, [row.id, safeReason, workerId]);
      if (Number(deadRes.rowCount || 0) === 0) {
        await client.query('ROLLBACK');
        return 'lease_lost';
      }
      await writeOutboxDeadAudit(
        client,
        row,
        `远端飞书记录不存在(404)，需人工核查，禁止自动重建：${safeReason}`
      );
      await client.query('COMMIT');
    } catch (txErr) {
      try {
        await client.query('ROLLBACK');
      } catch (_) {
        // 忽略
      }
      throw txErr;
    }
    return 'dead';
  }

  async function handleFailure(row, err, context) {
    const rawMsg =
      sanitizeErrorMessage((err && (err.safeMessage || err.message)) || String(err)) || '未知同步错误';
    let safeMsg =
      err && err.code === 'FEISHU_TARGET_NOT_CONFIGURED' && !rawMsg.includes('FEISHU_TARGET_NOT_CONFIGURED')
        ? `[FEISHU_TARGET_NOT_CONFIGURED] aggregateType=${row.aggregate_type}: ${rawMsg}`
        : rawMsg;
    if (
      err &&
      err.code != null &&
      String(err.code).trim() &&
      !safeMsg.includes(`[${String(err.code)}]`)
    ) {
      safeMsg = `[${String(err.code)}] ${safeMsg}`;
    }

    // 缺受控目标映射：配置问题绝不进 dead，也不受 maxAttempts 限制；
    // 按 configRetryDelayMs 退避 retry_wait 并把 attempts 回退 1（不累积），首次进入写一次审计与明确告警。
    if (isMissingTargetConfigError(err)) {
      const wasMissingBefore = lastErrorIndicatesMissingTarget(row);
      const reason = safeMsg.includes('FEISHU_TARGET_NOT_CONFIGURED')
        ? safeMsg
        : `[FEISHU_TARGET_NOT_CONFIGURED] ${safeMsg}`;
      const updated = await context.db.query(OUTBOX_CONFIG_RETRY_SQL, [
        row.id,
        configRetryDelayMs,
        reason,
        workerId,
      ]);
      if (Number(updated.rowCount || 0) === 0) return 'lease_lost';

      console.error('[FeishuOutboxWorker] 告警：Outbox 缺少飞书目标映射（已进入待配置重试而非死信）', {
        outboxId: String(row.id),
        aggregateType: row.aggregate_type,
        aggregateId: String(row.aggregate_id),
        retryAfterMs: configRetryDelayMs,
        error: reason,
      });

      if (!wasMissingBefore) {
        try {
          await context.db.query(
            `INSERT INTO public.sys_operation_log
               (user_id, username, action, module, description, detail)
             VALUES ($1, $2, $3, $4, $5, $6::jsonb)`,
            [
              0,
              'system-worker',
              'outbox_target_missing',
              'outbox',
              `Outbox 事件 #${row.id} 缺少受控飞书目标表映射，进入待配置退避重试（非死信）：${reason.slice(0, 200)}`,
              JSON.stringify({
                outboxId: String(row.id),
                aggregateType: row.aggregate_type,
                aggregateId: String(row.aggregate_id),
                syncRevision: Number(row.sync_revision),
                attempts: Number(row.attempts || 0),
                configRetryDelayMs,
                error: reason,
              }),
            ]
          );
        } catch (auditErr) {
          console.error(
            `[FeishuOutboxWorker] outbox_target_missing 审计写入失败（不影响 retry_wait 状态）: ${sanitizeErrorMessage(auditErr && auditErr.message)}`
          );
        }
      }
      return 'retry_wait';
    }

    const retryable = isRetryableError(err);

    // 死信规则：
    // 1) 不可重试错误（4xx 非 429 / 配置与白名单拒绝 / ContractError）首次即 dead；
    // 2) 可重试错误达到 maxAttempts 后 dead；若反复崩溃回收导致领取时 attempts > maxAttempts 也会 dead，
    //    保证任何路径都不会无限重试或无限回收循环。
    if (!retryable || Number(row.attempts || 0) >= maxAttempts) {
      const reason =
        retryable && Number(row.attempts || 0) >= maxAttempts
          ? `超过最大自动尝试次数(${maxAttempts})：${safeMsg}`
          : safeMsg;
      const ok = await markDead(row, reason, { client: context.db, context });
      return ok ? 'dead' : 'lease_lost';
    }

    const attempt = Number(row.attempts || 1);
    const delayMs =
      Math.min(baseBackoffMs * Math.pow(2, Math.max(0, attempt - 1)), maxBackoffMs) +
      Math.floor(random() * (jitterMs || 0));

    const updated = await context.db.query(OUTBOX_RETRY_SQL, [
      row.id,
      Math.round(delayMs),
      safeMsg,
      workerId,
    ]);
    if (Number(updated.rowCount || 0) === 0) return 'lease_lost';
    return 'retry_wait';
  }

  async function runInShortTx(client, fn) {
    await client.query('BEGIN');
    try {
      const result = await fn(client);
      if (result === 'lease_lost') {
        await client.query('ROLLBACK');
        return result;
      }
      await client.query('COMMIT');
      return result;
    } catch (err) {
      try {
        await client.query('ROLLBACK');
      } catch (_) {
        // 忽略回滚二次异常
      }
      throw err;
    }
  }

  async function processEvent(inputRow, options = {}) {
    let row = inputRow;
    // 纯缺目标映射退避中的事件永不因 attempts 超限预检进入 dead
    if (Number(row.attempts || 0) > maxAttempts && !lastErrorIndicatesMissingTarget(row)) {
      try {
        const ok = await markDead(row, `超过最大自动尝试次数(${maxAttempts})`);
        return ok ? 'dead' : 'lease_lost';
      } catch (err) {
        console.error(
          `[FeishuOutboxWorker] 超次数死信预检失败 id=${row.id}: ${sanitizeErrorMessage(err && err.message)}`
        );
        return 'lease_lost';
      }
    }

    const lockKey = `sync:${row.aggregate_type}:${row.aggregate_id}`;
    const failureContext = { db: null, mapRow: null, appToken: null, tableId: null };
    let lockClient = null;
    let lockAcquired = false;
    let leaseLostByHeartbeat = false;
    let heartbeatTimer = null;

    const isStopRequested = () =>
      Boolean(options.signal && options.signal.aborted) ||
      (typeof options.shouldStop === 'function' && options.shouldStop());

    const stopHeartbeat = () => {
      if (heartbeatTimer) {
        try {
          clearIntervalFn(heartbeatTimer);
        } catch (_) {
          // 忽略清理异常
        }
        heartbeatTimer = null;
      }
    };

    const startHeartbeat = () => {
      if (!(heartbeatIntervalMs > 0) || heartbeatTimer) return;
      heartbeatTimer = setIntervalFn(async () => {
        if (leaseLostByHeartbeat) return;
        try {
          const r = await dbPool.query(OUTBOX_RENEW_SQL, [row.id, workerId]);
          if (Number((r && r.rowCount) || 0) === 0) {
            leaseLostByHeartbeat = true;
          }
        } catch (hbErr) {
          console.error(
            `[FeishuOutboxWorker] 租约心跳续租失败 id=${row.id}: ${sanitizeErrorMessage(hbErr && hbErr.message)}`
          );
        }
      }, heartbeatIntervalMs);
      if (heartbeatTimer && typeof heartbeatTimer.unref === 'function') heartbeatTimer.unref();
    };

    try {
      // connect() 位于 try 内：连接失败进入统一失败处理，不再裸抛漏归还
      lockClient = await dbPool.connect();
      failureContext.db = lockClient;

      if (advisoryLockMode === 'try') {
        const lockRes = await lockClient.query(
          'SELECT pg_try_advisory_lock(hashtextextended($1, 0)) AS ok',
          [lockKey]
        );
        lockAcquired = Boolean(lockRes && lockRes.rows && lockRes.rows[0] && lockRes.rows[0].ok);
        if (!lockAcquired) {
          // 同聚合已被其他实例处理：非阻塞立即退回 retry_wait 并回退预领取 attempts，不白扣次数
          await dbPool.query(OUTBOX_RELEASE_SQL, [
            row.id,
            lockBusyRetryMs,
            'aggregate_lock_busy',
            workerId,
          ]);
          ownedIds.delete(String(row.id));
          return 'retry_wait';
        }
      } else if (advisoryLockMode === 'blocking') {
        await lockClient.query('SELECT pg_advisory_lock(hashtextextended($1, 0))', [lockKey]);
        lockAcquired = true;
      }

      if (isStopRequested()) {
        await dbPool.query(OUTBOX_RELEASE_SQL, [row.id, 0, 'worker_stopping', workerId]);
        ownedIds.delete(String(row.id));
        return 'retry_wait';
      }

      // 业务行读取保持在自动提交模式（不进 BEGIN 块）：
      // loadAggregateRow 对自定义 resolver 兼容模式下 42P01/42703 容错返回 null，若在事务内捕获错误不 ROLLBACK，
      // PG 会把后续语句全部置为 25P02。事务外执行则保持基线语义，且外部 HTTP 前没有任何未提交事务。
      const aggregateRow = await loadAggregateRow(row, lockClient);
      if (!aggregateRow && requireAggregateRow) {
        throw new FeishuSyncError(
          `AGGREGATE_ROW_NOT_FOUND: PG 业务记录不存在，拒绝拿空行同步飞书 (aggregateType=${row.aggregate_type}, aggregateId=${row.aggregate_id})`,
          { retryable: true, code: 'AGGREGATE_ROW_NOT_FOUND' }
        );
      }

      const target = await targetResolver({
        event: row,
        aggregateRow,
        targetMap: resolvedTargetMap,
        db: lockClient,
      });
      if (!target || typeof target !== 'object') {
        throw new FeishuSyncError('targetResolver 未返回有效目标配置', {
          retryable: false,
          code: 'INVALID_FEISHU_TARGET',
        });
      }

      const appToken = target.appToken;
      const tableId = target.tableId;
      assertFeishuTargetAllowed({ appToken, tableId, envMode, allowedTargets });
      failureContext.appToken = appToken;
      failureContext.tableId = tableId;

      const searchField = target.searchField || '幂等键';
      const voidRecord = Boolean(
        target.voidRecord || row.event_type === OUTBOX_EVENT_TYPE.VOID
      );
      // GAP-1：白名单/目标校验之后强制要求正式字段映射适配器；未装配时 fail-closed 配置退避，
      // 绝不回退 target.fields 或 buildDefaultFieldsFromRow 裸字段拼装。
      if (typeof resolveOutboxFields !== 'function') {
        throw new FeishuSyncError(
          '未配置正式字段映射适配器（禁止回退默认裸字段拼装），进入待配置退避',
          { code: 'MAPPING_NOT_CONFIGURED', retryable: false }
        );
      }

      const defaultSearchValue =
        target.searchValue !== undefined && target.searchValue !== null
          ? target.searchValue
          : undefined;

      const mappedResult = await resolveOutboxFields(target, row, {
        aggregateRow,
        target,
        entry: target,
        targetMap: resolvedTargetMap,
        searchField,
        searchValue: defaultSearchValue,
        defaultFields: {},
        voidRecord,
        event: row,
      });
      if (!mappedResult || typeof mappedResult !== 'object') {
        throw new FeishuSyncError('resolveOutboxFields 返回非法结果（期望 { ok, ... } 对象）', {
          retryable: false,
          code: 'INVALID_FIELD_RESOLVER_RESULT',
        });
      }
      if (mappedResult.ok === false) {
        throw new FeishuSyncError(
          mappedResult.message || mappedResult.code || '字段映射失败',
          {
            code: mappedResult.code || 'OUTBOX_FIELD_MAPPING_FAILED',
            retryable:
              mappedResult.retryable !== undefined ? Boolean(mappedResult.retryable) : false,
          }
        );
      }
      if (mappedResult.ok !== true || !isPlainObject(mappedResult.fields)) {
        throw new FeishuSyncError('resolveOutboxFields 返回缺少 ok:true 或有效 fields 对象', {
          retryable: false,
          code: 'INVALID_FIELD_RESOLVER_RESULT',
        });
      }
      const fields = { ...mappedResult.fields };

      if (voidRecord && mappedResult.voidHandled !== true) {
        if (target.voidFields && typeof target.voidFields === 'object') {
          Object.assign(fields, target.voidFields);
        } else if (fields['记录状态'] === undefined) {
          fields['记录状态'] = '已作废';
        }
      }

      const searchValue =
        mappedResult.searchValue !== undefined
          ? mappedResult.searchValue
          : defaultSearchValue !== undefined
            ? defaultSearchValue
            : fields[searchField];

      const syncHash =
        mappedResult.syncHash != null && String(mappedResult.syncHash) !== ''
          ? String(mappedResult.syncHash)
          : computeSyncHash(fields);

      const pgTable = AGGREGATE_TABLE_MAP[row.aggregate_type];
      const eventRevision = Number(row.sync_revision) || 1;
      const pgRev =
        aggregateRow && aggregateRow.sync_revision !== undefined && aggregateRow.sync_revision !== null
          ? Number(aggregateRow.sync_revision)
          : null;
      const syncRevision =
        pgRev !== null && Number.isFinite(pgRev) && pgRev > 0 ? pgRev : eventRevision;

      // 短事务 #1（纯确定性合法 SQL）：行锁校验本实例租约归属并读取 map，立即 COMMIT 释放行锁
      const leaseAndMap = await runInShortTx(lockClient, async (db) => {
        const ownRes = await db.query(
          'SELECT * FROM public.pg_sync_outbox WHERE id = ANY($1::bigint[]) FOR UPDATE',
          [[String(row.id)]]
        );
        const ownRow = ownRes.rows && ownRes.rows[0];
        if (!ownRow || ownRow.status !== 'processing' || String(ownRow.locked_by) !== String(workerId)) {
          return 'lease_lost';
        }
        const mapRes = await db.query(
          `SELECT * FROM public.external_record_map
            WHERE biz_type = $1 AND pg_table = $2 AND pg_id = $3
              AND feishu_app_token = $4 AND feishu_table_id = $5`,
          [row.aggregate_type, pgTable, row.aggregate_id, appToken, tableId]
        );
        return { mapRow: (mapRes.rows && mapRes.rows[0]) || null };
      });

      if (leaseAndMap === 'lease_lost') {
        ownedIds.delete(String(row.id));
        return 'lease_lost';
      }
      const mapRow = leaseAndMap.mapRow;
      failureContext.mapRow = mapRow;

      // forceSync 只接受服务端 targetResolver / 注入字段解析器显式返回值，忽略 event.payload.forceSync
      const forceSync = Boolean(target.forceSync || (mappedResult && mappedResult.forceSync));

      // 幂等短路：单语句 CAS 自带原子性（无未提交长事务），只把当前事件标 done
      if (
        !forceSync &&
        mapRow &&
        mapRow.feishu_record_id &&
        Number(mapRow.last_synced_sync_revision) >= syncRevision &&
        mapRow.sync_hash === syncHash &&
        mapRow.sync_status === SYNC_STATUS.SYNCED
      ) {
        const doneRes = await lockClient.query(OUTBOX_DONE_SQL, [row.id, workerId]);
        if (Number(doneRes.rowCount || 0) > 0) {
          ownedIds.delete(String(row.id));
          return 'skipped_duplicate';
        }
        ownedIds.delete(String(row.id));
        return 'lease_lost';
      }

      // 外部网络阶段：事务已 COMMIT、行锁已释放，直接使用上方已就绪的局部变量执行远端同步
      startHeartbeat();
      try {
        // 已有远端 record_id：直接 update，不盲目 create
        if (mapRow && mapRow.feishu_record_id) {
          try {
            await feishuClient.updateRecord({
              appToken,
              tableId,
              recordId: mapRow.feishu_record_id,
              fields,
            });
          } catch (err) {
            stopHeartbeat();
            if (isRecordNotFoundError(err)) {
              if (leaseLostByHeartbeat) return 'lease_lost';
              return await handleRemoteRecordMissing(lockClient, row, mapRow, err);
            }
            throw err;
          }

          stopHeartbeat();
          if (leaseLostByHeartbeat) return 'lease_lost';
          const committed = await persistSuccessTransaction(
            lockClient,
            [
              row.aggregate_type,
              pgTable,
              row.aggregate_id,
              appToken,
              tableId,
              mapRow.feishu_record_id,
              Math.max(syncRevision, Number(mapRow.last_synced_sync_revision) || 0),
              syncHash,
              SYNC_STATUS.SYNCED,
              null,
            ],
            row
          );
          if (committed) ownedIds.delete(String(row.id));
          return committed ? 'done' : 'lease_lost';
        }

        // 无 feishu_record_id：Search-Before-Create（fail-closed）
        if (!searchField || searchValue === undefined || searchValue === null || String(searchValue) === '') {
          throw new FeishuSyncError('缺少飞书搜索幂等键 searchField/searchValue', {
            retryable: false,
            code: 'MISSING_SEARCH_VALUE',
          });
        }

        const searchRes = await feishuClient.searchRecords({
          appToken,
          tableId,
          fieldName: searchField,
          value: searchValue,
        });

        let items = null;
        if (searchRes && typeof searchRes === 'object') {
          if (Array.isArray(searchRes.items)) items = searchRes.items;
          else if (searchRes.data && Array.isArray(searchRes.data.items)) items = searchRes.data.items;
        }
        if (!items) {
          throw new FeishuSyncError('飞书 search 返回结构异常（缺少 items 数组），拒绝盲目 create', {
            retryable: true,
            code: 'INVALID_SEARCH_RESPONSE',
          });
        }

        if (items.length > 1) {
          const recordId = extractRecordId(items[0]);
          if (!recordId) {
            throw new FeishuSyncError('飞书 search 返回记录缺少 record_id', {
              retryable: true,
              code: 'INVALID_SEARCH_RESPONSE',
            });
          }
          await feishuClient.updateRecord({ appToken, tableId, recordId, fields });
          stopHeartbeat();
          if (leaseLostByHeartbeat) return 'lease_lost';
          const recordIdsText = items
            .slice(0, 20)
            .map((it) => extractRecordId(it) || '?')
            .join(', ');
          const dupMsg = sanitizeErrorMessage(
            `[DUPLICATE_REMOTE_ROWS] 发现 ${items.length} 条重复记录: ${recordIdsText}`.slice(0, 1000)
          );
          // 兼容既有契约：map 标 manual_review、outbox 标 done（不重复自动建卡），返回 manual_review
          const committed = await persistSuccessTransaction(
            lockClient,
            [
              row.aggregate_type,
              pgTable,
              row.aggregate_id,
              appToken,
              tableId,
              recordId,
              syncRevision,
              syncHash,
              SYNC_STATUS.MANUAL_REVIEW,
              dupMsg,
            ],
            row
          );
          if (committed) ownedIds.delete(String(row.id));
          return committed ? 'manual_review' : 'lease_lost';
        }

        if (items.length === 1) {
          const recordId = extractRecordId(items[0]);
          if (!recordId) {
            throw new FeishuSyncError('飞书 search 返回记录缺少 record_id', {
              retryable: true,
              code: 'INVALID_SEARCH_RESPONSE',
            });
          }
          await feishuClient.updateRecord({ appToken, tableId, recordId, fields });
          stopHeartbeat();
          if (leaseLostByHeartbeat) return 'lease_lost';
          const committed = await persistSuccessTransaction(
            lockClient,
            [
              row.aggregate_type,
              pgTable,
              row.aggregate_id,
              appToken,
              tableId,
              recordId,
              syncRevision,
              syncHash,
              SYNC_STATUS.SYNCED,
              null,
            ],
            row
          );
          if (committed) ownedIds.delete(String(row.id));
          return committed ? 'done_after_search' : 'lease_lost';
        }

        // 确认 0 命中才允许 create，并把幂等键字段显式写入
        const created = await feishuClient.createRecord({
          appToken,
          tableId,
          fields: { ...fields, [searchField]: searchValue },
        });
        const newRecordId = created && (created.recordId || created.record_id);
        if (!newRecordId || !String(newRecordId).trim()) {
          throw new FeishuSyncError('飞书 createRecord 返回缺少 recordId', {
            retryable: true,
            code: 'INVALID_CREATE_RESPONSE',
          });
        }

        if (typeof hooks.afterRemoteCreateBeforeCommit === 'function') {
          await hooks.afterRemoteCreateBeforeCommit({ event: row, recordId: String(newRecordId) });
        }

        stopHeartbeat();
        if (leaseLostByHeartbeat) return 'lease_lost';
        const committed = await persistSuccessTransaction(
          lockClient,
          [
            row.aggregate_type,
            pgTable,
            row.aggregate_id,
            appToken,
            tableId,
            String(newRecordId),
            syncRevision,
            syncHash,
            SYNC_STATUS.SYNCED,
            null,
          ],
          row
        );
        if (committed) ownedIds.delete(String(row.id));
        return committed ? 'done' : 'lease_lost';
      } finally {
        stopHeartbeat();
      }
    } catch (err) {
      stopHeartbeat();
      if (lockClient && failureContext.db) {
        try {
          const res = await runInShortTx(lockClient, (db) =>
            handleFailure(row, err, { ...failureContext, db })
          );
          if (res === 'dead' || res === 'retry_wait') ownedIds.delete(String(row.id));
          return res;
        } catch (txErr) {
          console.error(
            `[FeishuOutboxWorker] 失败状态事务回写异常 id=${row.id}: ${sanitizeErrorMessage(txErr && txErr.message)}`
          );
        }
      }
      // lockClient 连接失败或事务回写失败：退化为 pool 单语句 CAS 守卫回写，仍不丢守卫
      try {
        const res = await handleFailure(row, err, { ...failureContext, db: dbPool });
        if (res === 'dead' || res === 'retry_wait') ownedIds.delete(String(row.id));
        return res;
      } catch (persistErr) {
        console.error(
          `[FeishuOutboxWorker] 失败持久化异常（保留原租约待过期回收）id=${row.id}: ${sanitizeErrorMessage(persistErr && persistErr.message)}`
        );
        return 'lease_lost';
      }
    } finally {
      stopHeartbeat();
      if (lockAcquired && lockClient) {
        try {
          await lockClient.query('SELECT pg_advisory_unlock(hashtextextended($1, 0))', [lockKey]);
        } catch (_) {
          // release 回池时若会话断开 PG 会自动释放会话锁
        }
      }
      if (lockClient) {
        try {
          lockClient.release();
        } catch (_) {
          // 忽略释放异常
        }
      }
    }
  }

  async function runOnce(options = {}) {
    const signal = options && options.signal;
    const shouldStop = options && options.shouldStop;
    const isStoppingNow = () =>
      Boolean(signal && signal.aborted) ||
      (typeof shouldStop === 'function' && shouldStop());

    const rows = await claimBatch();
    const summary = {
      claimed: rows.length,
      done: 0,
      retry_wait: 0,
      dead: 0,
      skipped_duplicate: 0,
      lease_lost: 0,
      manual_review: 0,
      released: 0,
      results: [],
    };

    for (let i = 0; i < rows.length; i += 1) {
      if (isStoppingNow()) {
        const remaining = rows.slice(i);
        try {
          const rel = await releaseUnprocessed(
            remaining.map((r) => r.id),
            { reason: 'worker_stopping', delayMs: 0 }
          );
          summary.released += rel.released;
        } catch (relErr) {
          console.error(
            `[FeishuOutboxWorker] 停机归还剩余租约异常: ${sanitizeErrorMessage(relErr && relErr.message)}`
          );
        }
        for (const rest of remaining) {
          summary.results.push({ id: rest.id, result: 'released', status: 'retry_wait' });
        }
        break;
      }

      // 真实运行（开启心跳）下，处理每条前批量续租本批尚未处理尾部行，避免慢 HTTP 下尾部租约过期
      if (heartbeatIntervalMs > 0 && i > 0) {
        const remainingIds = rows.slice(i).map((r) => String(r.id));
        try {
          await dbPool.query(
            `UPDATE public.pg_sync_outbox
                SET locked_at = now()
              WHERE status = 'processing' AND locked_by = $1 AND id = ANY($2::bigint[])`,
            [workerId, remainingIds]
          );
        } catch (renewErr) {
          console.error(
            `[FeishuOutboxWorker] 批内尾部续租失败: ${sanitizeErrorMessage(renewErr && renewErr.message)}`
          );
        }
      }

      const row = rows[i];
      let result;
      try {
        result = await processEvent(row, { signal, shouldStop });
      } catch (err) {
        console.error(
          `[FeishuOutboxWorker] processEvent 未预期异常 id=${row.id}: ${sanitizeErrorMessage(err && err.message)}`
        );
        try {
          await releaseUnprocessed([row.id], { reason: 'process_event_exception' });
        } catch (_) {
          // 已在 releaseUnprocessed 内记录
        }
        result = 'lease_lost';
      }
      summary.results.push({ id: row.id, result, status: result });
      if (result === 'done' || result === 'done_after_search') {
        summary.done += 1;
      } else if (
        result === OUTBOX_STATUS.RETRY_WAIT ||
        result === OUTBOX_STATUS.DEAD ||
        result === 'skipped_duplicate' ||
        result === 'lease_lost' ||
        result === 'manual_review'
      ) {
        summary[result] += 1;
      }
    }

    return summary;
  }

  return {
    workerId,
    leaseMs,
    batchSize,
    maxAttempts,
    targetMap: resolvedTargetMap,
    requireAggregateRow,
    claimBatch,
    processEvent,
    runOnce,
    markDead,
    releaseUnprocessed,
    loadAggregateRow,
    replayOutbox: (replayOpts = {}) => replayOutboxEvents({ dbPool, ...replayOpts }),
  };
}

/**
 * Outbox 死信重放（支持远端指针安全处理与默认只读预检）。
 *
 * 安全契约：
 * - 仅允许全部指定 id 均存在且处于 dead，否则整事务回滚抛 ContractError(OUTBOX_REPLAY_INVALID_STATE)；
 * - dryRun 参数默认 true（函数级安全默认：只读预检不写入，显式传 dryRun:false 才执行）。
 *   HTTP 路由为兼容既有契约在未显式传 dryRun 时执行，显式 dryRun:true 时走本函数只读分支；
 * - mode='retry'（默认）：仅重置 Outbox 为 pending，不清除 map.feishu_record_id（避免健康指针被误改）；
 * - mode='relink_remote'（或 clearRemotePointer:true）：在同一事务内锁定对应业务聚合的 map 行（按主键精确更新），
 *   将其 feishu_record_id 置 NULL、last_synced_sync_revision=0、sync_hash=NULL、sync_status='pending'，
 *   使 Worker 下次走 Search-Before-Create（先查远端幂等键，命中已有远端行则 update 复用不新建，远端确已删除才新建），
 *   避免远端 404 后带旧指针死循环 updateRecord 或错误覆盖无关远端行。绝不触碰无关业务 map 行；
 * - 审计写入 sys_operation_log(action='outbox_replay')，detail 记录 mode 与被清理的旧远端 record_id 列表，全程留痕。
 */
async function replayOutboxEvents({
  dbPool,
  ids,
  actorUserId,
  mode = 'retry',
  dryRun = true,
  clearRemotePointer = false,
} = {}) {
  const toPositiveInt = (v) => {
    if (typeof v === 'string' && /^[1-9]\d*$/.test(v.trim())) {
      const n = Number(v.trim());
      return Number.isSafeInteger(n) ? n : null;
    }
    if (typeof v === 'number' && Number.isSafeInteger(v) && v > 0) return v;
    return null;
  };

  if (
    !dbPool ||
    typeof dbPool.connect !== 'function' ||
    !Array.isArray(ids) ||
    ids.length === 0 ||
    ids.length > 100 ||
    ids.some((v) => toPositiveInt(v) === null)
  ) {
    throw new ContractError(400, 'OUTBOX_REPLAY_INVALID_STATE', '重放 ids 必须是长度 1~100 的正整数数组');
  }

  const effectiveMode = mode || 'retry';
  if (effectiveMode !== 'retry' && effectiveMode !== 'relink_remote') {
    throw new ContractError(400, 'OUTBOX_REPLAY_INVALID_MODE', "mode 仅支持 'retry' 或 'relink_remote'");
  }
  if (typeof dryRun !== 'boolean') {
    throw new ContractError(400, 'OUTBOX_REPLAY_INVALID_STATE', 'dryRun 必须是布尔值');
  }

  const uniqueIds = [...new Set(ids.map((v) => String(toPositiveInt(v))))].sort(
    (a, b) => Number(a) - Number(b)
  );
  const auditUserId = toPositiveInt(actorUserId) || 0;
  const willClearPointer = effectiveMode === 'relink_remote' || Boolean(clearRemotePointer);

  const client = await dbPool.connect();
  let inTx = false;
  try {
    let actorUsername = 'admin';
    if (auditUserId > 0) {
      try {
        const userRes = await client.query('SELECT username FROM public.users WHERE id = $1', [auditUserId]);
        const uname = userRes && userRes.rows && userRes.rows[0] && userRes.rows[0].username;
        if (uname != null && String(uname).trim() !== '') actorUsername = String(uname).trim();
      } catch (_) {
        actorUsername = 'admin';
      }
    }

    await client.query('BEGIN');
    inTx = true;

    const found = await client.query(
      `SELECT id, status
         FROM public.pg_sync_outbox
        WHERE id = ANY($1::bigint[])
        FOR UPDATE`,
      [uniqueIds]
    );
    const rows = found.rows || [];
    const foundIds = new Set(rows.map((r) => String(r.id)));
    const allExistAndDead =
      rows.length === uniqueIds.length &&
      uniqueIds.every((id) => foundIds.has(String(id))) &&
      rows.every((r) => r.status === OUTBOX_STATUS.DEAD);

    if (!allExistAndDead) {
      throw new ContractError(
        400,
        'OUTBOX_REPLAY_INVALID_STATE',
        '仅允许重放全部存在且当前处于 dead 状态的 Outbox 事件'
      );
    }

    if (dryRun) {
      await client.query('ROLLBACK');
      inTx = false;
      return {
        dryRun: true,
        replayed: 0,
        eligible: uniqueIds.length,
        ids: uniqueIds,
        mode: willClearPointer ? 'relink_remote' : effectiveMode,
        wouldClearRemotePointer: willClearPointer,
      };
    }

    const clearedPointers = [];
    if (willClearPointer) {
      const fullRes = await client.query(
        `SELECT * FROM public.pg_sync_outbox
          WHERE id = ANY($1::bigint[])
          ORDER BY id ASC`,
        [uniqueIds]
      );
      const outboxRows = fullRes.rows || [];
      const mapIdsToClear = new Set();
      for (const ob of outboxRows) {
        const pgTable = AGGREGATE_TABLE_MAP[ob.aggregate_type];
        if (!pgTable) continue;
        const mapRes = await client.query(
          `SELECT id, biz_type, pg_table, pg_id, feishu_record_id
             FROM public.external_record_map
            WHERE biz_type = $1 AND pg_table = $2 AND pg_id = $3
            ORDER BY id ASC
            FOR UPDATE`,
          [ob.aggregate_type, pgTable, ob.aggregate_id]
        );
        for (const m of mapRes.rows || []) {
          if (mapIdsToClear.has(String(m.id))) continue;
          mapIdsToClear.add(String(m.id));
          await client.query(
            `UPDATE public.external_record_map
                SET feishu_record_id = NULL,
                    last_synced_sync_revision = 0,
                    sync_hash = NULL,
                    sync_status = 'pending',
                    last_error = NULL,
                    updated_at = now()
              WHERE id = $1`,
            [m.id]
          );
          if (m.feishu_record_id != null) {
            clearedPointers.push({
              mapId: String(m.id),
              bizType: m.biz_type,
              pgId: String(m.pg_id),
              oldFeishuRecordId: String(m.feishu_record_id),
            });
          }
        }
      }
    }

    const updated = await client.query(
      `UPDATE public.pg_sync_outbox
          SET status = 'pending',
              attempts = 0,
              next_retry_at = now(),
              last_error = NULL,
              processed_at = NULL,
              locked_at = NULL,
              locked_by = NULL
        WHERE id = ANY($1::bigint[]) AND status = 'dead'`,
      [uniqueIds]
    );

    if (Number(updated.rowCount || 0) !== uniqueIds.length) {
      throw new ContractError(
        400,
        'OUTBOX_REPLAY_INVALID_STATE',
        '重放期间 Outbox 状态发生变化，已整体回滚'
      );
    }

    await client.query(
      `INSERT INTO public.sys_operation_log
         (user_id, username, action, module, description, detail)
       VALUES ($1, $2, $3, $4, $5, $6::jsonb)`,
      [
        auditUserId,
        actorUsername,
        'outbox_replay',
        'outbox',
        `管理员重放 ${uniqueIds.length} 条死信 Outbox 事件（mode=${willClearPointer ? 'relink_remote' : effectiveMode}）`,
        JSON.stringify({
          ids: uniqueIds,
          replayedCount: uniqueIds.length,
          mode: willClearPointer ? 'relink_remote' : effectiveMode,
          clearRemotePointer: willClearPointer,
          clearedRemotePointerCount: clearedPointers.length,
          clearedRecordIds: clearedPointers.map((p) => p.oldFeishuRecordId),
        }),
      ]
    );

    await client.query('COMMIT');
    inTx = false;

    if (willClearPointer || effectiveMode === 'relink_remote') {
      return {
        replayed: Number(updated.rowCount),
        mode: 'relink_remote',
        clearedRemotePointers: clearedPointers.length,
      };
    }
    return { replayed: Number(updated.rowCount) };
  } catch (err) {
    if (inTx) {
      try {
        await client.query('ROLLBACK');
      } catch (_) {
        // 忽略回滚异常，保留原始业务错误
      }
    }
    throw err;
  } finally {
    client.release();
  }
}

async function runCli() {
  if (process.env.FEISHU_SYNC_ENABLED !== 'true') {
    console.error('[feishuOutboxWorker] 拒绝启动：必须显式设置 FEISHU_SYNC_ENABLED=true');
    process.exit(1);
  }

  const envMode = process.env.FEISHU_SYNC_ENV || 'test';
  const rawTargets = process.env.FEISHU_SYNC_ALLOWED_TARGETS || '';
  let allowedTargets = [];
  try {
    const trimmed = rawTargets.trim();
    if (trimmed.startsWith('[')) {
      const parsed = JSON.parse(trimmed);
      allowedTargets = Array.isArray(parsed) ? parsed.map((v) => String(v).trim()) : [];
    } else {
      allowedTargets = trimmed.split(',').map((v) => v.trim()).filter(Boolean);
    }
  } catch (err) {
    console.error(`[feishuOutboxWorker] FEISHU_SYNC_ALLOWED_TARGETS 解析失败: ${sanitizeErrorMessage(err.message)}`);
    process.exit(1);
  }

  if (allowedTargets.length === 0) {
    console.error('[feishuOutboxWorker] 拒绝启动：FEISHU_SYNC_ALLOWED_TARGETS 白名单为空（fail-closed）');
    process.exit(1);
  }

  try {
    for (const key of allowedTargets) {
      const sep = key.indexOf(':');
      const appToken = sep > 0 ? key.slice(0, sep) : '';
      const tableId = sep > 0 ? key.slice(sep + 1) : '';
      assertFeishuTargetAllowed({ appToken, tableId, envMode, allowedTargets });
    }
  } catch (err) {
    console.error(`[feishuOutboxWorker] 目标白名单与环境互斥校验失败: ${sanitizeErrorMessage(err.message)}`);
    process.exit(1);
  }

  // 受控目标映射只能来自服务端环境变量（绝不来自 HTTP 请求体或事件 payload）
  const parsedTargetMap = parseTargetMapEnv(process.env.FEISHU_OUTBOX_TARGET_MAP);
  if (parsedTargetMap.error) {
    console.error(`[feishuOutboxWorker] ${sanitizeErrorMessage(parsedTargetMap.error)}（要求 JSON 对象格式）`);
    process.exit(1);
  }
  const targetMap = parsedTargetMap.targetMap || {};
  const hasCustomResolverModule = Boolean(process.env.FEISHU_TARGET_RESOLVER_MODULE);
  if (!hasCustomResolverModule && Object.keys(targetMap).length === 0) {
    console.error('[feishuOutboxWorker] 拒绝启动：未配置 FEISHU_OUTBOX_TARGET_MAP 受控目标映射（fail-closed）');
    process.exit(1);
  }
  try {
    for (const [mapKey, entry] of Object.entries(targetMap)) {
      if (!isPlainObject(entry) || !entry.appToken || !entry.tableId) {
        throw new Error(`映射键 ${mapKey} 缺少 appToken/tableId`);
      }
      assertFeishuTargetAllowed({
        appToken: String(entry.appToken).trim(),
        tableId: String(entry.tableId).trim(),
        envMode,
        allowedTargets,
      });
    }
  } catch (err) {
    console.error(`[feishuOutboxWorker] FEISHU_OUTBOX_TARGET_MAP 目标校验失败: ${sanitizeErrorMessage(err.message)}`);
    process.exit(1);
  }

  if (!process.env.DB_NAME) {
    console.error('[feishuOutboxWorker] 拒绝启动：必须显式配置 DB_NAME');
    process.exit(1);
  }

  // 正式运行必须显式配置真实飞书客户端模块（导出 feishuClient 实例或返回实例的 createFeishuClient()），
  // 本 WP 不提供内置真实凭证客户端；未配置时明确报错退出，绝不连接未知目标。
  if (!process.env.FEISHU_CLIENT_MODULE) {
    console.error(
      '[feishuOutboxWorker] 未配置真实 feishuClient（FEISHU_CLIENT_MODULE），拒绝启动；正式运行须配置真实 client 与 FEISHU_SYNC_ENABLED=true'
    );
    process.exit(1);
  }

  const { Pool } = require('pg');
  const workerSslConfig = buildSslConfig(process.env);
  const dbPool = new Pool({
    host: process.env.DB_HOST || '127.0.0.1',
    port: Number(process.env.DB_PORT || 5432),
    user: process.env.DB_USER,
    password: process.env.DB_PASSWORD,
    database: process.env.DB_NAME,
    max: 5,
    ...(workerSslConfig ? { ssl: workerSslConfig } : {}),
  });

  const clientModule = require(process.env.FEISHU_CLIENT_MODULE);
  const feishuClient =
    typeof clientModule.createFeishuClient === 'function'
      ? await clientModule.createFeishuClient()
      : clientModule.feishuClient || clientModule.default || clientModule;

  const worker = createFeishuOutboxWorker({
    dbPool,
    feishuClient,
    envMode,
    allowedTargets,
    targetMap,
    targetResolver: process.env.FEISHU_TARGET_RESOLVER_MODULE
      ? require(process.env.FEISHU_TARGET_RESOLVER_MODULE).targetResolver
      : undefined,
    resolveOutboxFields: require('../services/outboxMappingAssembly').buildOutboxMappingResolver({
      env: process.env,
      overrides: {},
    }),
  });

  const pollMs = Number(process.env.FEISHU_SYNC_POLL_MS || 3000);
  let stopping = false;
  const stop = async () => {
    stopping = true;
    await dbPool.end();
    process.exit(0);
  };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);

  while (!stopping) {
    try {
      await worker.runOnce();
    } catch (err) {
      console.error(`[feishuOutboxWorker] 轮询异常: ${sanitizeErrorMessage(err.message)}`);
    }
    await new Promise((resolve) => setTimeout(resolve, pollMs));
  }
}

if (require.main === module) {
  runCli().catch((err) => {
    console.error(`[feishuOutboxWorker] 启动失败: ${sanitizeErrorMessage(err && err.message)}`);
    process.exit(1);
  });
}

module.exports = {
  createFeishuOutboxWorker,
  defaultTargetResolver,
  replayOutboxEvents,
  isRetryableError,
  isMissingTargetConfigError,
};
