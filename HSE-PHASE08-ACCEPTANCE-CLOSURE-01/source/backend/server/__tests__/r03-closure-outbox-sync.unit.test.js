'use strict';

/**
 * HSE-R03-CLOSURE-01 WP-D：Outbox 到飞书只读副本同步闭环单元测试。
 * - 纯内存 fake DB（不连接任何 PostgreSQL、不读取 .env、不发起任何外部网络请求）
 * - 飞书侧仅使用 MockFeishuClient
 */

jest.mock('../config/db', () => ({
  pool: { query: jest.fn(), connect: jest.fn() },
  isConnected: () => false,
  testConnection: jest.fn(),
}));

const crypto = require('crypto');
const path = require('path');
const { spawnSync } = require('child_process');
const express = require('express');
const request = require('supertest');

const { enqueueOutbox, replayOutbox } = require('../services/syncOutboxService');
const {
  FeishuSyncError,
  PROD_FEISHU_TARGETS,
  TEST_FEISHU_TABLE_IDS,
  MockFeishuClient,
} = require('../services/feishuSyncClient');
const {
  createFeishuOutboxWorker,
  defaultTargetResolver,
} = require('../workers/feishuOutboxWorker');
const { createOutboxAdminRouter } = require('../routes/outboxAdmin');
const { createOutboxMappingAssembly } = require('../services/outboxMappingAssembly');

function cloneVal(v) {
  if (v instanceof Date) return new Date(v.getTime());
  if (Array.isArray(v)) return v.map(cloneVal);
  if (v && typeof v === 'object') {
    const out = {};
    for (const [k, val] of Object.entries(v)) out[k] = cloneVal(val);
    return out;
  }
  return v;
}

const ACTIVE_STATUSES = ['pending', 'processing', 'retry_wait'];

/**
 * 内存事务 fake DB：支持 BEGIN/COMMIT/ROLLBACK undo-log、FOR UPDATE SKIP LOCKED 行锁、
 * 跨 client 会话级 pg_advisory_lock 互斥队列、部分唯一索引去重与配置缺映射 attempts 回退 SQL。
 */
function createFakeDbPool() {
  const activityRows = [];
  const state = {
    outbox: [],
    maps: [],
    activities: activityRows,
    tables: {
      training_activity_records: activityRows,
      employee_induction_records: [],
      grid_inspection_records: [],
      hazards: [],
    },
    users: [
      { id: 1, username: 'admin', role: 'admin' },
      { id: 42, username: 'ops_admin_real', role: 'admin' },
      { id: 9, username: 'viewer_user', role: 'viewer' },
    ],
    audit: [],
    nextOutboxId: 1,
    nextMapId: 1,
    nextAuditId: 1,
    txRowLocks: new Map(),
    advisoryLocks: new Map(),
    faults: { nextAggregateError: null, failUserLookup: false },
  };

  let clientSeq = 0;

  function acquireAdvisory(key) {
    let entry = state.advisoryLocks.get(key);
    if (!entry) {
      entry = { locked: false, queue: [] };
      state.advisoryLocks.set(key, entry);
    }
    return new Promise((resolve) => {
      const grant = () => {
        entry.locked = true;
        let released = false;
        resolve(() => {
          if (released) return;
          released = true;
          const next = entry.queue.shift();
          if (next) next();
          else entry.locked = false;
        });
      };
      if (!entry.locked) grant();
      else entry.queue.push(grant);
    });
  }

  function trackInsert(client, collection, row) {
    collection.push(row);
    if (client && client._inTx) {
      client._undo.push({ kind: 'insert', collection, row });
    }
  }

  function trackUpdate(client, row, patch) {
    if (client && client._inTx) {
      client._undo.push({ kind: 'update', row, before: cloneVal(row) });
    }
    Object.assign(row, patch);
  }

  function releaseTxLocks(client) {
    state.txRowLocks.delete(client._clientKey);
    client._lockedRowIds.clear();
    for (const release of client._xactLocks.splice(0)) release();
  }

  function rollbackTx(client) {
    for (const op of client._undo.reverse()) {
      if (op.kind === 'insert') {
        const idx = op.collection.indexOf(op.row);
        if (idx !== -1) op.collection.splice(idx, 1);
      } else if (op.kind === 'update') {
        for (const k of Object.keys(op.row)) delete op.row[k];
        Object.assign(op.row, cloneVal(op.before));
      }
    }
    client._undo = [];
    client._inTx = false;
    releaseTxLocks(client);
  }

  function commitTx(client) {
    client._undo = [];
    client._inTx = false;
    releaseTxLocks(client);
  }

  function lockRowsForClient(client, rows) {
    let lockSet = state.txRowLocks.get(client._clientKey);
    if (!lockSet) {
      lockSet = new Set();
      state.txRowLocks.set(client._clientKey, lockSet);
    }
    for (const r of rows) {
      lockSet.add(Number(r.id));
      client._lockedRowIds.add(Number(r.id));
    }
  }

  function isLockedByOther(client, rowId) {
    for (const [ck, ids] of state.txRowLocks.entries()) {
      if (ck !== client._clientKey && ids.has(Number(rowId))) return true;
    }
    return false;
  }

  function makeClient() {
    clientSeq += 1;
    const client = {
      _clientKey: `c${clientSeq}`,
      _inTx: false,
      _undo: [],
      _lockedRowIds: new Set(),
      _xactLocks: [],
      _sessionLocks: [],
      release() {
        if (this._inTx) rollbackTx(this);
        releaseTxLocks(this);
        for (const item of this._sessionLocks.splice(0)) item.release();
      },
      async query(text, params = []) {
        const sql = String(text).replace(/\s+/g, ' ').trim();
        await Promise.resolve();

        if (sql === 'BEGIN') {
          if (this._inTx) throw new Error('嵌套 BEGIN 不允许');
          this._inTx = true;
          this._undo = [];
          return { rows: [], rowCount: 0 };
        }
        if (sql === 'COMMIT') {
          if (this._inTx) commitTx(this);
          return { rows: [], rowCount: 0 };
        }
        if (sql === 'ROLLBACK') {
          if (this._inTx) rollbackTx(this);
          return { rows: [], rowCount: 0 };
        }

        if (sql.includes('pg_advisory_lock(hashtextextended')) {
          const key = String(params[0]);
          const release = await acquireAdvisory(key);
          this._sessionLocks.push({ key, release });
          return { rows: [{ pg_advisory_lock: null }], rowCount: 1 };
        }
        if (sql.includes('pg_advisory_unlock(hashtextextended')) {
          const key = String(params[0]);
          for (let i = this._sessionLocks.length - 1; i >= 0; i -= 1) {
            if (this._sessionLocks[i].key === key) {
              const [item] = this._sessionLocks.splice(i, 1);
              item.release();
              break;
            }
          }
          return { rows: [{ pg_advisory_unlock: true }], rowCount: 1 };
        }

        // ---------- pg_sync_outbox ----------
        if (sql.startsWith('INSERT INTO public.pg_sync_outbox')) {
          const [aggregateType, aggregateId, syncRevision, eventType, payloadRaw] = params;
          const dup = state.outbox.find(
            (r) =>
              r.aggregate_type === aggregateType &&
              Number(r.aggregate_id) === Number(aggregateId) &&
              Number(r.sync_revision) === Number(syncRevision) &&
              r.event_type === eventType &&
              ACTIVE_STATUSES.includes(r.status)
          );
          if (dup) return { rows: [], rowCount: 0 };
          const now = new Date();
          const row = {
            id: state.nextOutboxId++,
            aggregate_type: aggregateType,
            aggregate_id: Number(aggregateId),
            sync_revision: Number(syncRevision),
            event_type: eventType,
            status: 'pending',
            attempts: 0,
            reclaim_count: 0,
            next_retry_at: now,
            locked_at: null,
            locked_by: null,
            payload: typeof payloadRaw === 'string' ? JSON.parse(payloadRaw) : cloneVal(payloadRaw || {}),
            last_error: null,
            created_at: now,
            processed_at: null,
          };
          trackInsert(this, state.outbox, row);
          return { rows: [{ id: row.id, sync_revision: row.sync_revision }], rowCount: 1 };
        }

        if (sql.includes('FOR UPDATE SKIP LOCKED') && sql.includes('prev_status')) {
          const leaseMs = Number(params[0]);
          const limit = Number(params[1]);
          const now = Date.now();
          const candidates = state.outbox
            .filter((r) => {
              if (isLockedByOther(this, r.id)) return false;
              if ((r.status === 'pending' || r.status === 'retry_wait') && r.next_retry_at.getTime() <= now) {
                return true;
              }
              if (r.status === 'processing') {
                if (!r.locked_at) return true;
                if (r.locked_at.getTime() < now - leaseMs) return true;
              }
              return false;
            })
            .sort((a, b) => a.next_retry_at.getTime() - b.next_retry_at.getTime() || a.id - b.id)
            .slice(0, limit);
          lockRowsForClient(this, candidates);
          return {
            rows: candidates.map((r) => ({ id: r.id, prev_status: r.status })),
            rowCount: candidates.length,
          };
        }

        if (sql.startsWith('SELECT id, status FROM public.pg_sync_outbox') && sql.includes('FOR UPDATE')) {
          const ids = params[0].map(Number);
          const found = state.outbox.filter(
            (r) => ids.includes(Number(r.id)) && !isLockedByOther(this, r.id)
          );
          // 非 SKIP LOCKED 查询若被其他事务锁定应等待；测试为单线程顺序重放，直接锁定空闲行
          lockRowsForClient(this, found);
          return {
            rows: found.map((r) => ({ id: r.id, status: r.status })),
            rowCount: found.length,
          };
        }

        if (sql.startsWith('UPDATE public.pg_sync_outbox AS o') && sql.includes('unnest')) {
          const [lockedBy, idsRaw, prevStatuses] = params;
          const ids = idsRaw.map(Number);
          let count = 0;
          for (const r of state.outbox) {
            const idx = ids.indexOf(Number(r.id));
            if (idx === -1) continue;
            if (!this._lockedRowIds.has(Number(r.id))) continue;
            const prevStatus = prevStatuses[idx];
            trackUpdate(this, r, {
              status: 'processing',
              locked_at: new Date(),
              locked_by: lockedBy,
              attempts: Number(r.attempts) + 1,
              reclaim_count: Number(r.reclaim_count || 0) + (prevStatus === 'processing' ? 1 : 0),
            });
            count += 1;
          }
          return { rows: [], rowCount: count };
        }

        if (sql.startsWith('UPDATE public.pg_sync_outbox') && sql.includes("SET status = 'done'")) {
          const [id, lockedBy] = params;
          const row = state.outbox.find((r) => Number(r.id) === Number(id));
          if (!row || row.status !== 'processing' || row.locked_by !== lockedBy) {
            return { rows: [], rowCount: 0 };
          }
          trackUpdate(this, row, {
            status: 'done',
            processed_at: new Date(),
            last_error: null,
            locked_at: null,
            locked_by: null,
          });
          return { rows: [], rowCount: 1 };
        }

        if (sql.startsWith('UPDATE public.pg_sync_outbox') && sql.includes("SET status = 'dead'")) {
          const [id, lastError, lockedBy] = params;
          const row = state.outbox.find((r) => Number(r.id) === Number(id));
          if (!row || row.status !== 'processing' || row.locked_by !== lockedBy) {
            return { rows: [], rowCount: 0 };
          }
          trackUpdate(this, row, {
            status: 'dead',
            last_error: lastError,
            processed_at: new Date(),
            locked_at: null,
            locked_by: null,
          });
          return { rows: [], rowCount: 1 };
        }

        if (sql.startsWith('UPDATE public.pg_sync_outbox') && sql.includes("SET status = 'retry_wait'")) {
          const [id, delayMs, lastError, lockedBy] = params;
          const row = state.outbox.find((r) => Number(r.id) === Number(id));
          if (!row || row.status !== 'processing' || row.locked_by !== lockedBy) {
            return { rows: [], rowCount: 0 };
          }
          const patch = {
            status: 'retry_wait',
            next_retry_at: new Date(Date.now() + Number(delayMs)),
            last_error: lastError,
            locked_at: null,
            locked_by: null,
          };
          if (sql.includes('GREATEST(attempts - 1, 0)')) {
            patch.attempts = Math.max(Number(row.attempts) - 1, 0);
          }
          trackUpdate(this, row, patch);
          return { rows: [], rowCount: 1 };
        }

        if (sql.startsWith('UPDATE public.pg_sync_outbox') && sql.includes("SET status = 'pending'")) {
          const ids = params[0].map(Number);
          let count = 0;
          for (const r of state.outbox) {
            if (!ids.includes(Number(r.id)) || r.status !== 'dead') continue;
            trackUpdate(this, r, {
              status: 'pending',
              attempts: 0,
              next_retry_at: new Date(),
              last_error: null,
              processed_at: null,
              locked_at: null,
              locked_by: null,
            });
            count += 1;
          }
          return { rows: [], rowCount: count };
        }

        if (sql.startsWith('SELECT * FROM public.pg_sync_outbox WHERE id = ANY')) {
          const ids = params[0].map(Number);
          const rows = state.outbox
            .filter((r) => ids.includes(Number(r.id)))
            .sort((a, b) => a.id - b.id)
            .map(cloneVal);
          return { rows, rowCount: rows.length };
        }

        if (sql.startsWith('SELECT id FROM public.pg_sync_outbox WHERE aggregate_type = $1')) {
          const [aggregateType, aggregateId, syncRevision, eventType] = params;
          const found = state.outbox.find(
            (r) =>
              r.aggregate_type === aggregateType &&
              Number(r.aggregate_id) === Number(aggregateId) &&
              Number(r.sync_revision) === Number(syncRevision) &&
              r.event_type === eventType &&
              ACTIVE_STATUSES.includes(r.status)
          );
          return { rows: found ? [{ id: found.id }] : [], rowCount: found ? 1 : 0 };
        }

        // ---------- external_record_map ----------
        if (sql.startsWith('SELECT * FROM public.external_record_map WHERE biz_type = $1')) {
          const [bizType, pgTable, pgId, appToken, tableId] = params;
          const found = state.maps.find(
            (m) =>
              m.biz_type === bizType &&
              m.pg_table === pgTable &&
              Number(m.pg_id) === Number(pgId) &&
              m.feishu_app_token === appToken &&
              m.feishu_table_id === tableId
          );
          return { rows: found ? [cloneVal(found)] : [], rowCount: found ? 1 : 0 };
        }

        if (sql.startsWith('INSERT INTO public.external_record_map')) {
          const [
            bizType,
            pgTable,
            pgId,
            appToken,
            tableId,
            recordId,
            lastRev,
            syncHash,
            syncStatus,
            lastError,
          ] = params;
          const now = new Date();
          const existing = state.maps.find(
            (m) =>
              m.biz_type === bizType &&
              m.pg_table === pgTable &&
              Number(m.pg_id) === Number(pgId) &&
              m.feishu_app_token === appToken &&
              m.feishu_table_id === tableId
          );
          if (existing) {
            trackUpdate(this, existing, {
              feishu_record_id: recordId,
              last_synced_sync_revision: Number(lastRev),
              sync_hash: syncHash,
              sync_status: syncStatus,
              last_error: lastError,
              updated_at: now,
            });
            return { rows: [cloneVal(existing)], rowCount: 1 };
          }
          const row = {
            id: state.nextMapId++,
            biz_type: bizType,
            pg_table: pgTable,
            pg_id: Number(pgId),
            feishu_app_token: appToken,
            feishu_table_id: tableId,
            feishu_record_id: recordId,
            last_synced_sync_revision: Number(lastRev),
            sync_hash: syncHash,
            sync_status: syncStatus,
            last_error: lastError,
            created_at: now,
            updated_at: now,
          };
          trackInsert(this, state.maps, row);
          return { rows: [cloneVal(row)], rowCount: 1 };
        }

        if (sql.startsWith('UPDATE public.external_record_map') && sql.includes('WHERE id = $1')) {
          const [id, syncStatus, lastError] = params;
          const row = state.maps.find((m) => Number(m.id) === Number(id));
          if (row) {
            trackUpdate(this, row, { sync_status: syncStatus, last_error: lastError, updated_at: new Date() });
          }
          return { rows: [], rowCount: row ? 1 : 0 };
        }

        if (sql.startsWith('UPDATE public.external_record_map') && sql.includes('WHERE biz_type = $1')) {
          const [bizType, pgTable, pgId, appToken, tableId, syncStatus, lastError] = params;
          let count = 0;
          for (const m of state.maps) {
            if (
              m.biz_type === bizType &&
              m.pg_table === pgTable &&
              Number(m.pg_id) === Number(pgId) &&
              m.feishu_app_token === appToken &&
              m.feishu_table_id === tableId
            ) {
              trackUpdate(this, m, {
                sync_status: syncStatus,
                last_error: lastError,
                updated_at: new Date(),
              });
              count += 1;
            }
          }
          return { rows: [], rowCount: count };
        }

        // ---------- 审计与 users ----------
        if (sql.startsWith('INSERT INTO public.sys_operation_log')) {
          const [userId, username, action, moduleName, description, detailRaw] = params;
          const row = {
            id: state.nextAuditId++,
            user_id: Number(userId),
            username,
            action,
            module: moduleName,
            description,
            detail: typeof detailRaw === 'string' ? JSON.parse(detailRaw) : cloneVal(detailRaw),
            created_at: new Date(),
          };
          trackInsert(this, state.audit, row);
          return { rows: [], rowCount: 1 };
        }

        if (sql.startsWith('SELECT username FROM public.users WHERE id = $1')) {
          if (state.faults.failUserLookup) {
            throw new Error('simulated users lookup failure');
          }
          const u = state.users.find((x) => Number(x.id) === Number(params[0]));
          return { rows: u ? [{ username: u.username }] : [], rowCount: u ? 1 : 0 };
        }

        // ---------- 业务聚合表 ----------
        const bizSelectMatch = sql.match(
          /^SELECT \* FROM public\.(training_activity_records|employee_induction_records|grid_inspection_records|hazards) WHERE (id|employee_id) = \$1$/
        );
        if (bizSelectMatch) {
          if (state.faults.nextAggregateError) {
            const err = state.faults.nextAggregateError;
            state.faults.nextAggregateError = null;
            throw err;
          }
          const [, tableName, pkCol] = bizSelectMatch;
          const found = state.tables[tableName].find(
            (r) => Number(r[pkCol]) === Number(params[0])
          );
          return { rows: found ? [cloneVal(found)] : [], rowCount: found ? 1 : 0 };
        }

        throw new Error(`FakeDb 未识别的 SQL: ${sql}`);
      },
    };
    return client;
  }

  return {
    _state: state,
    async connect() {
      return makeClient();
    },
    async query(text, params = []) {
      const client = makeClient();
      try {
        return await client.query(text, params);
      } finally {
        client.release();
      }
    },
  };
}

const APP_TOKEN = 'WX9TbTqJKa7sywsgrU4cVoKdnXb';
const TEST_TABLE_ID_LIST = [...TEST_FEISHU_TABLE_IDS];
const TABLES5 = {
  daily_training: TEST_TABLE_ID_LIST[0],
  monthly_training: TEST_TABLE_ID_LIST[1],
  weekly_meeting: TEST_TABLE_ID_LIST[2],
  driver_three_check: TEST_TABLE_ID_LIST[3],
  onboarding: TEST_TABLE_ID_LIST[4],
};
const TABLE_FALLBACK = TEST_TABLE_ID_LIST[5];

function keyOf(tableId, appToken = APP_TOKEN) {
  return `${appToken}:${tableId}`;
}

const ALL_TEST_TARGETS = [...TEST_FEISHU_TABLE_IDS].map((t) => keyOf(t));

function fullTargetMap() {
  return {
    'activity:daily_training': { appToken: APP_TOKEN, tableId: TABLES5.daily_training },
    'activity:monthly_training': { appToken: APP_TOKEN, tableId: TABLES5.monthly_training },
    'activity:weekly_meeting': { appToken: APP_TOKEN, tableId: TABLES5.weekly_meeting },
    'activity:driver_three_check': { appToken: APP_TOKEN, tableId: TABLES5.driver_three_check },
    'activity:onboarding': { appToken: APP_TOKEN, tableId: TABLES5.onboarding },
  };
}

let seqId = 1000;
function seedActivity(dbPool, extra = {}) {
  seqId += 1;
  const row = {
    id: extra.id != null ? extra.id : seqId,
    biz_uuid: crypto.randomUUID(),
    record_no: `TR20261224-${String(seqId).slice(-4)}`,
    batch_no: `B20261224${String(seqId).slice(-6)}ABCDEF`.slice(0, 24),
    activity_kind: 'daily_training',
    training_category: '安全培训',
    state_code: 'uploaded',
    submitter_user_id: 1,
    submitter_employee_id: 100,
    submitter_name: '张三',
    submitter_dept: '安环管理部',
    town: '城关镇',
    month: '2026-12',
    train_date: '2026-12-20',
    review_status: 'pending',
    record_status: 'active',
    sync_revision: 1,
    created_at: new Date('2026-12-24T08:00:00Z'),
    ...extra,
  };
  dbPool._state.activities.push(row);
  return row;
}

async function seedOutbox(dbPool, activityRow, overrides = {}) {
  const aggregateType = overrides.aggregateType || 'activity';
  const aggregateId =
    overrides.aggregateId != null
      ? overrides.aggregateId
      : activityRow
        ? activityRow.id
        : seqId;
  const syncRevision =
    overrides.syncRevision != null
      ? overrides.syncRevision
      : activityRow && activityRow.sync_revision != null
        ? Number(activityRow.sync_revision)
        : 1;
  const res = await enqueueOutbox(dbPool, {
    aggregateType,
    aggregateId,
    syncRevision,
    eventType: overrides.eventType || 'upsert',
    payload: overrides.payload !== undefined ? overrides.payload : {},
  });
  if (overrides.patch && res.id != null) {
    const row = dbPool._state.outbox.find((r) => Number(r.id) === Number(res.id));
    Object.assign(row, overrides.patch);
  }
  return res;
}

// 测试夹具专用显式 schema（非生产配置、非 Worker 内置默认）：替代已删除的 buildDefaultFieldsFromRow
const TEST_FIXTURE_SCHEMA = {
  schemas: {
    activity: {
      aggregateType: 'activity',
      fields: [
        { target: '幂等键', source: 'biz_uuid', type: 'text', valuePrefix: 'PG:' },
        { target: '记录编号', source: 'record_no', type: 'text' },
        { target: '批次号', source: 'batch_no', type: 'text' },
        { target: '所属乡镇', source: 'town', type: 'text' },
        { target: '所属月份', source: 'month', type: 'text' },
        { target: '提交人姓名', source: 'submitter_name', type: 'text' },
        {
          target: '审核状态',
          source: 'review_status',
          type: 'select',
          optionMap: { pending: '待审核', approved: '已通过', rejected: '未通过' },
        },
        { target: '记录状态', type: 'text', value: '有效' },
        { target: 'activity_kind', source: 'activity_kind', type: 'text' },
        { target: 'train_date', source: 'train_date', type: 'datetime', format: 'YYYY-MM-DD' },
      ],
    },
    induction_ledger: {
      aggregateType: 'induction_ledger',
      fields: [
        { target: '员工工号', source: 'employee_code_snapshot', type: 'text' },
        { target: '员工姓名', source: 'employee_name_snapshot', type: 'text' },
      ],
    },
  },
};

function makeControlledWorker(dbPool, feishuClient, targetMap, overrides = {}) {
  const { schemaConfig, ...workerOverrides } = overrides;
  const resolveOutboxFields =
    workerOverrides.resolveOutboxFields ||
    createOutboxMappingAssembly({ schemaConfig: schemaConfig || TEST_FIXTURE_SCHEMA }).resolveOutboxFields;
  return createFeishuOutboxWorker({
    dbPool,
    feishuClient,
    envMode: 'test',
    allowedTargets: ALL_TEST_TARGETS,
    targetMap,
    resolveOutboxFields,
    jitterMs: 0,
    ...workerOverrides,
  });
}

const ORIGINAL_ENV_TARGET_MAP = process.env.FEISHU_OUTBOX_TARGET_MAP;

afterEach(() => {
  jest.restoreAllMocks();
  if (ORIGINAL_ENV_TARGET_MAP === undefined) delete process.env.FEISHU_OUTBOX_TARGET_MAP;
  else process.env.FEISHU_OUTBOX_TARGET_MAP = ORIGINAL_ENV_TARGET_MAP;
});

describe('WP-D 受控目标映射（defaultTargetResolver + Worker 默认解析）', () => {
  test('五类活动按 PG activity_kind 分别落到 5 个不同受控测试表，字段来自 PG 行', async () => {
    const dbPool = createFakeDbPool();
    const feishu = new MockFeishuClient();
    const kinds = Object.keys(TABLES5);
    const rowsByKind = {};

    for (const kind of kinds) {
      // 故意让 payload 里的 activityKind 与 PG 不一致，验证以 PG 为准
      const act = seedActivity(dbPool, { activity_kind: kind, town: `乡镇-${kind}` });
      rowsByKind[kind] = act;
      await seedOutbox(dbPool, act, {
        payload: { activityKind: 'daily_training', bizUuid: 'fake-biz-uuid' },
      });
    }

    const worker = makeControlledWorker(dbPool, feishu, fullTargetMap());
    const summary = await worker.runOnce();

    expect(summary.done).toBe(5);
    expect(summary.dead).toBe(0);
    expect(feishu.countCreates()).toBe(5);
    expect(feishu.records.size).toBe(5);

    const usedTables = new Set();
    for (const kind of kinds) {
      const act = rowsByKind[kind];
      const expectedTable = TABLES5[kind];
      usedTables.add(expectedTable);
      const mapRow = dbPool._state.maps.find(
        (m) => Number(m.pg_id) === Number(act.id) && m.feishu_table_id === expectedTable
      );
      expect(mapRow).toBeTruthy();
      expect(mapRow.sync_status).toBe('synced');
      const rec = feishu.records.get(mapRow.feishu_record_id);
      expect(rec.tableId).toBe(expectedTable);
      expect(rec.appToken).toBe(APP_TOKEN);
      expect(rec.fields['幂等键']).toBe(`PG:${act.biz_uuid}`);
      expect(rec.fields['记录编号']).toBe(act.record_no);
      expect(rec.fields['批次号']).toBe(act.batch_no);
      expect(rec.fields['所属乡镇']).toBe(act.town);
      expect(rec.fields['所属月份']).toBe('2026-12');
      expect(rec.fields['提交人姓名']).toBe('张三');
      expect(rec.fields['审核状态']).toBe('待审核');
      expect(rec.fields['记录状态']).toBe('有效');
      expect(rec.fields['activity_kind']).toBe(kind);
      expect(rec.fields['train_date']).toBe('2026-12-20');
    }
    expect(usedTables.size).toBe(5);
    expect(dbPool._state.outbox.every((r) => r.status === 'done')).toBe(true);
  });

  test('查找优先级：activity:<kind> 优先于通用 activity 回退；缺 kind 映射回退 activity；induction 别名与工号幂等键', async () => {
    const map = {
      'activity:daily_training': { appToken: APP_TOKEN, tableId: TABLES5.daily_training },
      'activity:monthly_training': { appToken: APP_TOKEN, tableId: TABLES5.monthly_training },
      activity: { appToken: APP_TOKEN, tableId: TABLE_FALLBACK },
      induction: { appToken: APP_TOKEN, tableId: TABLE_FALLBACK },
    };
    const dbPool = createFakeDbPool();
    const feishu = new MockFeishuClient();

    // weekly_meeting 无专属键 -> 回退通用 activity 表
    const weekly = seedActivity(dbPool, { activity_kind: 'weekly_meeting' });
    await seedOutbox(dbPool, weekly);

    // monthly_training 有专属键 -> 走专属表而非通用表
    const monthly = seedActivity(dbPool, { activity_kind: 'monthly_training' });
    await seedOutbox(dbPool, monthly);

    // induction_ledger 无 'induction_ledger' 主键，别名 'induction' 命中，searchValue 用 employee_code_snapshot（保留前导零）
    const empRow = {
      employee_id: 777,
      employee_code_snapshot: '000777',
      employee_name_snapshot: '李四',
      town: '城关镇',
      record_status: 'active',
      sync_revision: 1,
    };
    dbPool._state.tables.employee_induction_records.push(empRow);
    await seedOutbox(dbPool, null, {
      aggregateType: 'induction_ledger',
      aggregateId: 777,
      syncRevision: 1,
    });

    const worker = makeControlledWorker(dbPool, feishu, map);
    const s = await worker.runOnce();
    expect(s.done).toBe(3);

    const weeklyMap = dbPool._state.maps.find((m) => Number(m.pg_id) === Number(weekly.id) && m.biz_type === 'activity');
    const monthlyMap = dbPool._state.maps.find((m) => Number(m.pg_id) === Number(monthly.id) && m.biz_type === 'activity');
    const empMap = dbPool._state.maps.find((m) => m.biz_type === 'induction_ledger');
    expect(weeklyMap.feishu_table_id).toBe(TABLE_FALLBACK);
    expect(monthlyMap.feishu_table_id).toBe(TABLES5.monthly_training);
    expect(empMap.feishu_table_id).toBe(TABLE_FALLBACK);

    const empRec = feishu.records.get(empMap.feishu_record_id);
    expect(empRec.fields['员工工号']).toBe('000777');
    expect(empRec.fields['员工姓名']).toBe('李四');
    const searchCall = feishu.calls.find(
      (c) => c.method === 'searchRecords' && c.value === '000777'
    );
    expect(searchCall).toBeTruthy();
    expect(searchCall.fieldName).toBe('员工工号');

    // induction_ledger 主键优先于 induction 别名
    const resolved = await defaultTargetResolver({
      event: { aggregate_type: 'induction_ledger', aggregate_id: 777, payload: {} },
      aggregateRow: empRow,
      targetMap: {
        induction_ledger: { appToken: APP_TOKEN, tableId: TABLES5.daily_training },
        induction: { appToken: APP_TOKEN, tableId: TABLE_FALLBACK },
      },
    });
    expect(resolved.tableId).toBe(TABLES5.daily_training);
  });

  test('支持自定义 searchField 与正式 schema 映射（忽略 targetMap.fieldMapping 与 payload 注入），defaultTargetResolver 不再返回裸 fields', async () => {
    const dbPool = createFakeDbPool();
    const feishu = new MockFeishuClient();
    const act = seedActivity(dbPool, { review_status: 'approved', record_no: 'TR20261224-8888' });
    await seedOutbox(dbPool, act, {
      payload: { searchValue: 'EVIL_SEARCH', fields: { 标题: 'EVIL_FIELD' } },
    });

    const map = {
      'activity:daily_training': {
        appToken: APP_TOKEN,
        tableId: TABLES5.daily_training,
        searchField: '记录编号',
        // 旧裸映射配置即使残留也不应被 Worker 默认路径采用
        fieldMapping: { 不应出现字段: 'town' },
      },
    };
    const resolvedTarget = await defaultTargetResolver({
      event: { aggregate_type: 'activity', aggregate_id: act.id, event_type: 'upsert' },
      aggregateRow: { ...dbPool._state.tables.training_activity_records.find((r) => r.id === act.id), biz_uuid: act.biz_uuid },
      targetMap: map,
    });
    expect(resolvedTarget.fields).toBeUndefined();

    const worker = makeControlledWorker(dbPool, feishu, map, {
      schemaConfig: {
        activity: {
          aggregateType: 'activity',
          fields: [
            { target: '标题', source: 'record_no', type: 'text' },
            { target: '记录编号', source: 'record_no', type: 'text' },
            { target: '乡镇', source: 'town', type: 'text' },
          ],
        },
      },
    });
    await worker.runOnce();

    const mapRow = dbPool._state.maps[0];
    const rec = feishu.records.get(mapRow.feishu_record_id);
    expect(rec.fields).toEqual({
      标题: 'TR20261224-8888',
      记录编号: 'TR20261224-8888',
      乡镇: '城关镇',
    });
    const searchCall = feishu.calls.find((c) => c.method === 'searchRecords');
    expect(searchCall.fieldName).toBe('记录编号');
    expect(searchCall.value).toBe('TR20261224-8888');
  });

  test('默认 targetMap 未传选项时可读取环境变量 FEISHU_OUTBOX_TARGET_MAP（JSON）', async () => {
    process.env.FEISHU_OUTBOX_TARGET_MAP = JSON.stringify(fullTargetMap());
    const dbPool = createFakeDbPool();
    const feishu = new MockFeishuClient();
    const act = seedActivity(dbPool, { activity_kind: 'onboarding' });
    await seedOutbox(dbPool, act);

    const worker = createFeishuOutboxWorker({
      dbPool,
      feishuClient: feishu,
      envMode: 'test',
      allowedTargets: ALL_TEST_TARGETS,
      jitterMs: 0,
      resolveOutboxFields: createOutboxMappingAssembly({ schemaConfig: TEST_FIXTURE_SCHEMA }).resolveOutboxFields,
    });
    await worker.runOnce();
    expect(feishu.countCreates()).toBe(1);
    expect(dbPool._state.maps[0].feishu_table_id).toBe(TABLES5.onboarding);
  });
});

describe('WP-D 恶意 payload 与目标表黑名单防护', () => {
  test('payload 塞生产表/其它表 target、feishuTableId、searchValue、fields 全部被忽略，绝不写非受控目标', async () => {
    const prodPair = 'WX9TbTqJKa7sywsgrU4cVoKdnXb:tbl8HRLDUoc2cGLH';
    const [prodApp, prodTable] = prodPair.split(':');
    const dbPool = createFakeDbPool();
    const feishu = new MockFeishuClient();
    const act = seedActivity(dbPool, { activity_kind: 'daily_training' });
    await seedOutbox(dbPool, act, {
      payload: {
        target: { appToken: prodApp, tableId: prodTable, searchValue: 'PWN', fields: { 幂等键: 'PWN' } },
        feishuAppToken: prodApp,
        feishuTableId: prodTable,
        feishu_table_id: prodTable,
        searchValue: 'PWN2',
        fields: { 幂等键: 'PWN3' },
        forceSync: true,
      },
    });

    const worker = makeControlledWorker(dbPool, feishu, fullTargetMap());
    const s = await worker.runOnce();
    expect(s.done).toBe(1);
    expect(feishu.countCreates()).toBe(1);
    for (const call of feishu.calls) {
      expect(call.tableId).toBe(TABLES5.daily_training);
      expect(call.appToken).toBe(APP_TOKEN);
    }
    const rec = [...feishu.records.values()][0];
    expect(rec.fields['幂等键']).toBe(`PG:${act.biz_uuid}`);
    expect(rec.fields['备注']).toBeUndefined();
    expect(feishu.records.size).toBe(1);
  });

  test('受控 targetMap 自身配置生产表时仍被 assertFeishuTargetAllowed 首次拦截 dead 且零远端调用', async () => {
    const prodKey = [...PROD_FEISHU_TARGETS][0];
    const [appToken, tableId] = prodKey.split(':');
    const dbPool = createFakeDbPool();
    const feishu = new MockFeishuClient();
    const act = seedActivity(dbPool);
    await seedOutbox(dbPool, act);

    const worker = makeControlledWorker(
      dbPool,
      feishu,
      { activity: { appToken, tableId } },
      { allowedTargets: [prodKey, ...ALL_TEST_TARGETS] }
    );
    const s = await worker.runOnce();
    expect(s.dead).toBe(1);
    expect(dbPool._state.outbox[0].status).toBe('dead');
    expect(dbPool._state.outbox[0].last_error).toContain('拒绝在 test 模式写生产飞书表');
    expect(feishu.calls).toHaveLength(0);
  });
});

describe('WP-D 缺目标映射：非死信退避、告警审计与恢复', () => {
  test('缺映射进入 retry_wait（非 dead）、远端 create=0、告警与一次审计；超过 maxAttempts 多次重试仍不死；补映射后成功 done', async () => {
    const dbPool = createFakeDbPool();
    const feishu = new MockFeishuClient();
    const errSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
    const act = seedActivity(dbPool, { activity_kind: 'weekly_meeting' });
    await seedOutbox(dbPool, act);

    const partialMap = { 'activity:daily_training': { appToken: APP_TOKEN, tableId: TABLES5.daily_training } };
    const worker = makeControlledWorker(dbPool, feishu, partialMap, {
      maxAttempts: 2,
      configRetryDelayMs: 15000,
      workerId: 'w-config',
    });
    const row = dbPool._state.outbox[0];

    for (let i = 0; i < 6; i += 1) {
      const before = Date.now();
      const s = await worker.runOnce();
      expect(s.retry_wait).toBe(1);
      expect(s.dead).toBe(0);
      expect(row.status).toBe('retry_wait');
      expect(row.status).not.toBe('dead');
      expect(row.last_error).toContain('FEISHU_TARGET_NOT_CONFIGURED');
      expect(row.next_retry_at.getTime()).toBeGreaterThan(before + 10000);
      expect(row.next_retry_at.getTime()).toBeLessThanOrEqual(before + 16000);
      expect(row.locked_by).toBeNull();
      expect(row.locked_at).toBeNull();
      // attempts 被 SQL 回退，不累积到 maxAttempts
      expect(Number(row.attempts)).toBe(0);
      row.next_retry_at = new Date(Date.now() - 1000);
    }

    expect(feishu.calls).toHaveLength(0);
    expect(feishu.countCreates()).toBe(0);
    expect(dbPool._state.maps).toHaveLength(0);
    expect(errSpy).toHaveBeenCalled();
    expect(
      errSpy.mock.calls.some((args) => String(args[0]).includes('缺少飞书目标映射'))
    ).toBe(true);

    const missingAudits = dbPool._state.audit.filter((a) => a.action === 'outbox_target_missing');
    expect(missingAudits).toHaveLength(1);
    expect(missingAudits[0]).toMatchObject({
      user_id: 0,
      username: 'system-worker',
      module: 'outbox',
      action: 'outbox_target_missing',
    });
    expect(dbPool._state.audit.filter((a) => a.action === 'outbox_dead')).toHaveLength(0);

    // 即便历史遗留 attempts 已远超 maxAttempts 且处于缺映射状态，预检也不会打死它
    row.attempts = 999;
    row.last_error = '[FEISHU_TARGET_NOT_CONFIGURED] previous';
    row.next_retry_at = new Date(Date.now() - 1000);
    const s999 = await worker.runOnce();
    expect(s999.dead).toBe(0);
    expect(s999.retry_wait).toBe(1);
    expect(row.status).toBe('retry_wait');
    expect(dbPool._state.audit.filter((a) => a.action === 'outbox_target_missing')).toHaveLength(1);

    // 补上缺失映射（重启加载新 targetMap）后再次运行成功 done
    row.next_retry_at = new Date(Date.now() - 1000);
    const recoveredWorker = makeControlledWorker(dbPool, feishu, fullTargetMap(), {
      workerId: 'w-config-fixed',
    });
    const sOk = await recoveredWorker.runOnce();
    expect(sOk.done).toBe(1);
    expect(sOk.dead).toBe(0);
    expect(row.status).toBe('done');
    expect(row.last_error).toBeNull();
    expect(feishu.countCreates()).toBe(1);
    expect(dbPool._state.maps[0].feishu_table_id).toBe(TABLES5.weekly_meeting);
  });

  test('hazard / patrol / induction_ledger 等其它聚合类型缺映射同样 retry_wait 不丢事件', async () => {
    const dbPool = createFakeDbPool();
    const feishu = new MockFeishuClient();
    jest.spyOn(console, 'error').mockImplementation(() => {});
    dbPool._state.tables.hazards.push({ id: 555, sync_revision: 1 });
    dbPool._state.tables.grid_inspection_records.push({ id: 556, sync_revision: 1 });
    dbPool._state.tables.employee_induction_records.push({
      employee_id: 557,
      employee_code_snapshot: '000557',
      sync_revision: 1,
    });
    await seedOutbox(dbPool, null, { aggregateType: 'hazard', aggregateId: 555, syncRevision: 1 });
    await seedOutbox(dbPool, null, { aggregateType: 'patrol', aggregateId: 556, syncRevision: 1 });
    await seedOutbox(dbPool, null, { aggregateType: 'induction_ledger', aggregateId: 557, syncRevision: 1 });

    const worker = makeControlledWorker(dbPool, feishu, {});
    const s = await worker.runOnce();
    expect(s.claimed).toBe(3);
    expect(s.retry_wait).toBe(3);
    expect(s.dead).toBe(0);
    expect(dbPool._state.outbox.every((r) => r.status === 'retry_wait')).toBe(true);
    expect(dbPool._state.outbox.every((r) => r.last_error.includes('FEISHU_TARGET_NOT_CONFIGURED'))).toBe(true);
    expect(feishu.calls).toHaveLength(0);
    expect(dbPool._state.audit.filter((a) => a.action === 'outbox_target_missing')).toHaveLength(3);
  });
});

describe('WP-D 按 PG 行与版本准确同步、DB 异常 fail-closed', () => {
  test('PG 业务行不存在（默认受控解析）：retry_wait 且 last_error 记 AGGREGATE_ROW_NOT_FOUND，零远端调用', async () => {
    const dbPool = createFakeDbPool();
    const feishu = new MockFeishuClient();
    await seedOutbox(dbPool, null, { aggregateId: 999999, syncRevision: 1 });

    const worker = makeControlledWorker(dbPool, feishu, fullTargetMap());
    const s = await worker.runOnce();
    expect(s.retry_wait).toBe(1);
    expect(s.dead).toBe(0);
    expect(dbPool._state.outbox[0].status).toBe('retry_wait');
    expect(dbPool._state.outbox[0].last_error).toContain('AGGREGATE_ROW_NOT_FOUND');
    expect(feishu.calls).toHaveLength(0);
  });

  test('loadAggregateRow 遇到 DB 运行异常不吞成 null：事件重试且绝不发远端写，恢复后正常同步', async () => {
    const dbPool = createFakeDbPool();
    const feishu = new MockFeishuClient();
    const act = seedActivity(dbPool);
    await seedOutbox(dbPool, act);
    const dbErr = new Error('connection terminated unexpectedly');
    dbErr.code = '08006';
    dbPool._state.faults.nextAggregateError = dbErr;

    const worker = makeControlledWorker(dbPool, feishu, fullTargetMap());
    const s = await worker.runOnce();
    expect(s.retry_wait).toBe(1);
    expect(dbPool._state.outbox[0].status).toBe('retry_wait');
    expect(dbPool._state.outbox[0].last_error).toContain('connection terminated unexpectedly');
    expect(feishu.calls).toHaveLength(0);

    dbPool._state.outbox[0].next_retry_at = new Date(Date.now() - 1000);
    await worker.runOnce();
    expect(dbPool._state.outbox[0].status).toBe('done');
    expect(feishu.countCreates()).toBe(1);
  });

  test('版本防倒退：滞后事件（rev=1）消费时 PG 已是 rev=3，以 PG 最新内容同步且 map.last_synced_sync_revision=3；后续旧事件短路不改写', async () => {
    const dbPool = createFakeDbPool();
    const feishu = new MockFeishuClient();
    const act = seedActivity(dbPool, { sync_revision: 3, town: '最新镇', review_status: 'approved' });
    // 滞后 revision=1 的事件，且 payload 试图携带旧字段
    await seedOutbox(dbPool, act, {
      syncRevision: 1,
      payload: { fields: { 所属乡镇: '旧镇' }, syncRevision: 1 },
    });

    const worker = makeControlledWorker(dbPool, feishu, fullTargetMap());
    const s1 = await worker.runOnce();
    expect(s1.done).toBe(1);
    expect(dbPool._state.maps[0].last_synced_sync_revision).toBe(3);
    const rec = [...feishu.records.values()][0];
    expect(rec.fields['所属乡镇']).toBe('最新镇');
    expect(rec.fields['审核状态']).toBe('已通过');

    // 再投递一条更低 revision 的旧事件：map 已同步 rev=3 且 hash 一致 -> skipped_duplicate，不 update 不回退
    const again = await seedOutbox(dbPool, act, { syncRevision: 1 });
    expect(again.enqueued).toBe(true);
    const s2 = await worker.runOnce();
    expect(s2.skipped_duplicate).toBe(1);
    expect(feishu.countCreates()).toBe(1);
    expect(feishu.countUpdates()).toBe(0);
    expect(dbPool._state.maps[0].last_synced_sync_revision).toBe(3);
    expect(rec.fields['所属乡镇']).toBe('最新镇');

    // PG 升级到 rev=4（仅最新 outbox 事件携带 rev=4），新事件同步新字段
    act.sync_revision = 4;
    act.town = '第四版镇';
    await seedOutbox(dbPool, act, { syncRevision: 4 });
    const s3 = await worker.runOnce();
    expect(s3.done).toBe(1);
    expect(feishu.countUpdates()).toBe(1);
    expect(dbPool._state.maps[0].last_synced_sync_revision).toBe(4);
    expect(rec.fields['所属乡镇']).toBe('第四版镇');
  });
});

describe('WP-D 可靠投递闭环：业务隔离、崩溃恢复、重复/并发、超时丢失、死信重放', () => {
  test('PG 业务事务已提交成功但飞书 500/超时失败：业务行完全不变，飞书恢复后同步成功', async () => {
    const dbPool = createFakeDbPool();
    const feishu = new MockFeishuClient();

    // 模拟业务接口事务：写业务行 + 同事务 enqueueOutbox 后 COMMIT
    const client = await dbPool.connect();
    await client.query('BEGIN');
    const act = seedActivity(dbPool, { activity_kind: 'monthly_training', remark: '业务原始备注' });
    await enqueueOutbox(client, {
      aggregateType: 'activity',
      aggregateId: act.id,
      syncRevision: 1,
      payload: { aggregateType: 'activity', bizUuid: act.biz_uuid, recordNo: act.record_no, activityKind: 'monthly_training', syncRevision: 1 },
    });
    await client.query('COMMIT');
    client.release();

    const bizSnapshot = cloneVal(dbPool._state.activities[0]);

    // 飞书 search 超时一次 + create 500 一次
    feishu.failNext('searchRecords', new FeishuSyncError('ETIMEDOUT connect timeout', { retryable: true, httpStatus: 0 }));
    feishu.failNext('createRecord', new FeishuSyncError('feishu 500 internal error', { retryable: true, httpStatus: 500 }));

    const worker = makeControlledWorker(dbPool, feishu, fullTargetMap());
    const s1 = await worker.runOnce();
    expect(s1.retry_wait).toBe(1);
    expect(dbPool._state.outbox[0].status).toBe('retry_wait');
    expect(feishu.records.size).toBe(0);
    expect(dbPool._state.activities).toHaveLength(1);
    expect(dbPool._state.activities[0]).toEqual(bizSnapshot);

    dbPool._state.outbox[0].next_retry_at = new Date(Date.now() - 1000);
    const s2 = await worker.runOnce();
    expect(s2.retry_wait).toBe(1); // create 500 进入重试
    expect(dbPool._state.outbox[0].status).toBe('retry_wait');
    expect(feishu.countCreates()).toBe(1); // 尝试了 1 次 create 但 500 未建成
    expect(feishu.records.size).toBe(0);
    expect(dbPool._state.activities[0]).toEqual(bizSnapshot);

    // 飞书恢复后成功同步
    dbPool._state.outbox[0].next_retry_at = new Date(Date.now() - 1000);
    const s3 = await worker.runOnce();
    expect(s3.done).toBe(1);
    expect(dbPool._state.outbox[0].status).toBe('done');
    expect(feishu.records.size).toBe(1);
    expect(dbPool._state.activities[0]).toEqual(bizSnapshot);
  });

  test('Worker 重启恢复：afterRemoteCreateBeforeCommit 崩溃后新建 Worker 实例重跑 Search 找回同 record_id，create 总数 1', async () => {
    const dbPool = createFakeDbPool();
    const feishu = new MockFeishuClient();
    const act = seedActivity(dbPool);
    await seedOutbox(dbPool, act);

    let crashed = false;
    const worker1 = makeControlledWorker(dbPool, feishu, fullTargetMap(), {
      workerId: 'worker-before-crash',
      hooks: {
        afterRemoteCreateBeforeCommit: async ({ recordId }) => {
          if (!crashed) {
            crashed = true;
            throw new Error(`SIMULATED_CRASH_AFTER_REMOTE_CREATE ${recordId}`);
          }
        },
      },
    });
    const s1 = await worker1.runOnce();
    expect(crashed).toBe(true);
    expect(s1.retry_wait).toBe(1);
    expect(feishu.records.size).toBe(1);
    expect(feishu.countCreates()).toBe(1);
    expect(dbPool._state.maps).toHaveLength(0);
    expect(dbPool._state.outbox[0].status).toBe('retry_wait');
    const createdRecordId = [...feishu.records.keys()][0];

    // 进程重启：创建全新 Worker 实例（不同 workerId，无崩溃 hook）
    dbPool._state.outbox[0].next_retry_at = new Date(Date.now() - 1000);
    const worker2 = makeControlledWorker(dbPool, feishu, fullTargetMap(), {
      workerId: 'worker-after-restart',
    });
    const s2 = await worker2.runOnce();
    expect(s2.done).toBe(1);
    expect(s2.results[0].result).toBe('done_after_search');
    expect(feishu.countCreates()).toBe(1);
    expect(feishu.records.size).toBe(1);
    expect(dbPool._state.maps).toHaveLength(1);
    expect(dbPool._state.maps[0].feishu_record_id).toBe(createdRecordId);
    expect(dbPool._state.maps[0].sync_status).toBe('synced');
    expect(dbPool._state.outbox[0].status).toBe('done');
  });

  test('同版本重复消费不重复 create/update（幂等短路 skipped_duplicate）', async () => {
    const dbPool = createFakeDbPool();
    const feishu = new MockFeishuClient();
    const act = seedActivity(dbPool);
    await seedOutbox(dbPool, act, { syncRevision: 1 });

    const worker = makeControlledWorker(dbPool, feishu, fullTargetMap());
    await worker.runOnce();
    expect(feishu.countCreates()).toBe(1);
    expect(feishu.countUpdates()).toBe(0);

    // 同版本再次投递（前一条已 done，可再次入队）
    await seedOutbox(dbPool, act, { syncRevision: 1 });
    await seedOutbox(dbPool, act, { syncRevision: 1 }); // active 去重 -> 仅 1 条新事件
    expect(dbPool._state.outbox).toHaveLength(2);

    const s = await worker.runOnce();
    expect(s.claimed).toBe(1);
    expect(s.skipped_duplicate).toBe(1);
    expect(dbPool._state.outbox.every((r) => r.status === 'done')).toBe(true);
    expect(feishu.countCreates()).toBe(1);
    expect(feishu.countUpdates()).toBe(0);
  });

  test('并发消费：两个 worker 同时 runOnce（单条与批量）均不重复 create', async () => {
    // 单行并发
    const dbPool1 = createFakeDbPool();
    const feishu1 = new MockFeishuClient();
    const a1 = seedActivity(dbPool1);
    await seedOutbox(dbPool1, a1);
    const wA = makeControlledWorker(dbPool1, feishu1, fullTargetMap(), { workerId: 'cA', batchSize: 10 });
    const wB = makeControlledWorker(dbPool1, feishu1, fullTargetMap(), { workerId: 'cB', batchSize: 10 });
    const [sumA, sumB] = await Promise.all([wA.runOnce(), wB.runOnce()]);
    expect(sumA.claimed + sumB.claimed).toBe(1);
    expect(feishu1.countCreates()).toBe(1);
    expect(feishu1.records.size).toBe(1);
    expect(dbPool1._state.outbox[0].status).toBe('done');
    expect(dbPool1._state.maps).toHaveLength(1);

    // 批量 8 条并发
    const dbPool2 = createFakeDbPool();
    const feishu2 = new MockFeishuClient();
    for (let i = 0; i < 8; i += 1) {
      const act = seedActivity(dbPool2);
      await seedOutbox(dbPool2, act);
    }
    const w1 = makeControlledWorker(dbPool2, feishu2, fullTargetMap(), { workerId: 'batch-1', batchSize: 20 });
    const w2 = makeControlledWorker(dbPool2, feishu2, fullTargetMap(), { workerId: 'batch-2', batchSize: 20 });
    await Promise.all([w1.runOnce(), w2.runOnce()]);
    expect(feishu2.countCreates()).toBe(8);
    expect(feishu2.records.size).toBe(8);
    expect(dbPool2._state.maps).toHaveLength(8);
    expect(dbPool2._state.outbox.every((r) => r.status === 'done')).toBe(true);
  });

  test('飞书 create 超时响应丢失（写入成功但响应未达）：重试通过 Search 找回，不重复 create', async () => {
    const dbPool = createFakeDbPool();
    const feishu = new MockFeishuClient();
    const act = seedActivity(dbPool);
    await seedOutbox(dbPool, act);
    feishu.failNextAfterWrite('createRecord', new Error('ETIMEDOUT response lost after write'));

    const worker = makeControlledWorker(dbPool, feishu, fullTargetMap());
    await worker.runOnce();
    expect(feishu.records.size).toBe(1); // 远端实际已写入
    expect(feishu.countCreates()).toBe(1);
    expect(dbPool._state.maps).toHaveLength(0);
    expect(dbPool._state.outbox[0].status).toBe('retry_wait');

    // 重启新实例或重试均通过 Search 恢复
    dbPool._state.outbox[0].next_retry_at = new Date(Date.now() - 1000);
    const worker2 = makeControlledWorker(dbPool, feishu, fullTargetMap(), { workerId: 'after-timeout' });
    const s = await worker2.runOnce();
    expect(s.done).toBe(1);
    expect(dbPool._state.outbox[0].status).toBe('done');
    expect(feishu.countCreates()).toBe(1);
    expect(feishu.records.size).toBe(1);
    expect(dbPool._state.maps[0].feishu_record_id).toBe('rec_1');
  });

  test('死信重放成功与审计：非死信/普通用户拒绝重放，admin 重放后审计记录真实 username（非硬编码 admin），Worker 随后同步成功', async () => {
    const dbPool = createFakeDbPool();
    const feishu = new MockFeishuClient();
    const act = seedActivity(dbPool);
    await seedOutbox(dbPool, act);

    // 不可重试 400 首次即 dead
    feishu.failNext('createRecord', new FeishuSyncError('field option not found', { retryable: false, httpStatus: 400 }));
    const worker = makeControlledWorker(dbPool, feishu, fullTargetMap());
    const s1 = await worker.runOnce();
    expect(s1.dead).toBe(1);
    const deadRow = dbPool._state.outbox[0];
    expect(deadRow.status).toBe('dead');
    expect(dbPool._state.audit.some((a) => a.action === 'outbox_dead')).toBe(true);

    const app = express();
    app.use(express.json());
    const holder = { user: null };
    app.use((req, res, next) => {
      if (holder.user) req.user = holder.user;
      next();
    });
    app.use('/api/admin/outbox', createOutboxAdminRouter({ dbPool }));

    // 匿名 401
    expect((await request(app).post('/api/admin/outbox/replay').send({ ids: [deadRow.id] })).status).toBe(401);
    // 普通用户 403，且状态不变
    holder.user = { id: 9, username: 'viewer_user', role: 'viewer' };
    expect((await request(app).post('/api/admin/outbox/replay').send({ ids: [deadRow.id] })).status).toBe(403);
    // 直接调用 service 传非 dead id 也拒绝
    await expect(
      replayOutbox({ dbPool, ids: [deadRow.id + 999], actorUserId: 1 })
    ).rejects.toMatchObject({ errorCode: 'OUTBOX_REPLAY_INVALID_STATE' });
    expect(deadRow.status).toBe('dead');

    // 管理员重放：req.user.username 故意伪造为 'spoofed_http_name'，审计必须取 users 表内真实 username 'ops_admin_real'
    holder.user = { id: 42, username: 'spoofed_http_name', role: 'admin' };
    const rep = await request(app).post('/api/admin/outbox/replay').send({ ids: [String(deadRow.id)] });
    expect(rep.status).toBe(200);
    expect(rep.body.data).toEqual({ replayed: 1 });
    expect(deadRow.status).toBe('pending');
    expect(deadRow.attempts).toBe(0);
    expect(deadRow.last_error).toBeNull();

    const replayAudit = dbPool._state.audit.find((a) => a.action === 'outbox_replay');
    expect(replayAudit).toBeTruthy();
    expect(replayAudit.user_id).toBe(42);
    expect(replayAudit.username).toBe('ops_admin_real');

    // 用户名查库失败时安全回退 'admin' 且不阻断重放
    dbPool._state.faults.failUserLookup = true;
    deadRow.status = 'dead';
    const fb = await replayOutbox({ dbPool, ids: [deadRow.id], actorUserId: 42 });
    expect(fb.replayed).toBe(1);
    const fbAudit = dbPool._state.audit.filter((a) => a.action === 'outbox_replay').pop();
    expect(fbAudit.username).toBe('admin');
    dbPool._state.faults.failUserLookup = false;

    // 重放后同步成功
    const s2 = await worker.runOnce();
    expect(s2.done).toBe(1);
    expect(deadRow.status).toBe('done');
    expect(feishu.countCreates()).toBe(2); // 首次 400 未建 + 重放后建成 1
    expect(feishu.records.size).toBe(1);
    // PG 业务数据始终完整
    expect(dbPool._state.activities[0].id).toBe(act.id);
  });
});

describe('WP-D runCli 配置 fail-closed', () => {
  test('runCli 对非法 JSON 的 FEISHU_OUTBOX_TARGET_MAP 与指向生产表的映射均退出码 1（脱敏报错，不连库）', () => {
    const workerScript = path.resolve(__dirname, '../workers/feishuOutboxWorker.js');
    const baseEnv = {
      ...process.env,
      FEISHU_SYNC_ENABLED: 'true',
      FEISHU_SYNC_ENV: 'test',
      FEISHU_SYNC_ALLOWED_TARGETS: keyOf(TABLES5.daily_training),
    };

    const badJson = spawnSync(process.execPath, [workerScript], {
      env: { ...baseEnv, FEISHU_OUTBOX_TARGET_MAP: '{not-valid-json token=superSecretValue' },
      encoding: 'utf8',
      timeout: 10000,
    });
    expect(badJson.status).toBe(1);
    expect(badJson.stderr).toContain('FEISHU_OUTBOX_TARGET_MAP');
    expect(badJson.stderr).not.toContain('superSecretValue');

    const prodMap = spawnSync(process.execPath, [workerScript], {
      env: {
        ...baseEnv,
        FEISHU_OUTBOX_TARGET_MAP: JSON.stringify({
          activity: { appToken: APP_TOKEN, tableId: 'tbl8HRLDUoc2cGLH' },
        }),
      },
      encoding: 'utf8',
      timeout: 10000,
    });
    expect(prodMap.status).toBe(1);
    expect(prodMap.stderr).toContain('拒绝在 test 模式写生产飞书表');

    const missingMap = spawnSync(process.execPath, [workerScript], {
      env: { ...baseEnv, FEISHU_OUTBOX_TARGET_MAP: '' },
      encoding: 'utf8',
      timeout: 10000,
    });
    expect(missingMap.status).toBe(1);
    expect(missingMap.stderr).toContain('未配置 FEISHU_OUTBOX_TARGET_MAP');
  });
});
