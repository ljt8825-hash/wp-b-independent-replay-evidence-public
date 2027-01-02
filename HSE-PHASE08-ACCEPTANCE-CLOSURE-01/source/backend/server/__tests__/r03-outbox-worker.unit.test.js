'use strict';

/**
 * R03 WP3 纯内存单元测试：
 * - 绝不连接任何 PostgreSQL（config/db 已 mock，Worker/Service 仅注入内存 fakePool）
 * - 绝不向真实飞书发请求（仅使用 MockFeishuClient / 内存桩）
 */

jest.mock('../config/db', () => ({
  pool: { query: jest.fn(), connect: jest.fn() },
  isConnected: () => false,
  testConnection: jest.fn(),
}));

jest.mock('../services/attachmentService', () => ({ bindAttachments: jest.fn() }));

const crypto = require('crypto');
const express = require('express');
const request = require('supertest');

const {
  enqueueOutbox,
  replayOutbox,
  getOutboxStats,
} = require('../services/syncOutboxService');
const {
  FeishuSyncError,
  sanitizeErrorMessage,
  PROD_FEISHU_TARGETS,
  assertFeishuTargetAllowed,
  MockFeishuClient,
} = require('../services/feishuSyncClient');
const { createFeishuOutboxWorker } = require('../workers/feishuOutboxWorker');
const { createActivityWithOutbox } = require('../services/activityService');
const { createOutboxAdminRouter } = require('../routes/outboxAdmin');
const { ContractError } = require('../constants/r03Contracts');
const attachmentService = require('../services/attachmentService');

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
 * 事务 undo-log 内存 fake PG：支持 BEGIN/COMMIT/ROLLBACK、FOR UPDATE SKIP LOCKED、
 * 会话咨询锁（跨异步互斥）、部分唯一索引去重与全部业务/Outbox/Map SQL。
 */
function createFakeDbPool() {
  const state = {
    outbox: [],
    maps: [],
    activities: [],
    attachments: [],
    users: [
      { id: 1, username: 'admin', department: '安环管理部', role: 'admin' },
      { id: 2, username: 'zhangsan', department: '城关镇安监办', role: 'township_manager' },
    ],
    employees: [{ id: 100, name: '张三', employee_code: '0001', department: '城关镇片区', is_deleted: false }],
    audit: [],
    nextOutboxId: 1,
    nextMapId: 1,
    nextActivityId: 1,
    nextAuditId: 1,
    txRowLocks: new Map(), // clientKey -> Set(outboxId)
    advisoryLocks: new Map(), // key -> { locked, queue }
    clients: new Set(),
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

  function trackInsert(client, collectionName, row) {
    state[collectionName].push(row);
    if (client && client._inTx) {
      client._undo.push({ kind: 'insert', collectionName, row });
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
        const arr = state[op.collectionName];
        const idx = arr.indexOf(op.row);
        if (idx !== -1) arr.splice(idx, 1);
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

  function addClient(client, lockName, release) {
    void lockName;
    const wrappedRelease = () => {
      const idx = client._xactLocks.indexOf(wrappedRelease);
      if (idx !== -1) client._xactLocks.splice(idx, 1);
      release();
    };
    client._xactLocks.push(wrappedRelease);
  }

  function makeClient() {
    clientSeq += 1;
    const client = {
      _clientKey: `c${clientSeq}`,
      _state: state,
      _inTx: false,
      _undo: [],
      _lockedRowIds: new Set(),
      _xactLocks: [],
      _sessionLocks: [], // { key, release }
      _released: false,
      release() {
        if (this._inTx) rollbackTx(this);
        releaseTxLocks(this);
        for (const item of this._sessionLocks.splice(0)) item.release();
        this._released = true;
      },
      async query(text, params = []) {
        const sql = String(text).replace(/\s+/g, ' ').trim();
        await Promise.resolve(); // 让出微任务，模拟真实异步 IO 交错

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
          let idx = -1;
          for (let i = this._sessionLocks.length - 1; i >= 0; i -= 1) {
            if (this._sessionLocks[i].key === key) {
              idx = i;
              break;
            }
          }
          if (idx !== -1) {
            const [item] = this._sessionLocks.splice(idx, 1);
            item.release();
          }
          return { rows: [{ pg_advisory_unlock: true }], rowCount: 1 };
        }
        if (sql.includes('pg_advisory_xact_lock')) {
          const key = String(params[0]);
          const release = await acquireAdvisory(`xact:${key}`);
          addClient(this, key, release);
          return { rows: [{ pg_advisory_xact_lock: null }], rowCount: 1 };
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
          trackInsert(this, 'outbox', row);
          return { rows: [{ id: row.id, sync_revision: row.sync_revision }], rowCount: 1 };
        }

        if (sql.includes('FOR UPDATE SKIP LOCKED') && sql.includes('prev_status')) {
          const leaseMs = Number(params[0]);
          const limit = Number(params[1]);
          const lockedByOthers = new Set();
          for (const [ck, ids] of state.txRowLocks.entries()) {
            if (ck !== this._clientKey) for (const id of ids) lockedByOthers.add(id);
          }
          const now = Date.now();
          const candidates = state.outbox
            .filter((r) => {
              if (lockedByOthers.has(Number(r.id))) return false;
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

          let lockSet = state.txRowLocks.get(this._clientKey);
          if (!lockSet) {
            lockSet = new Set();
            state.txRowLocks.set(this._clientKey, lockSet);
          }
          for (const r of candidates) {
            lockSet.add(Number(r.id));
            this._lockedRowIds.add(Number(r.id));
          }
          return {
            rows: candidates.map((r) => ({ id: r.id, prev_status: r.status })),
            rowCount: candidates.length,
          };
        }

        if (sql.startsWith('SELECT id, status FROM public.pg_sync_outbox') && sql.includes('FOR UPDATE')) {
          const ids = params[0].map(Number);
          const found = state.outbox.filter((r) => ids.includes(Number(r.id)));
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
          trackUpdate(this, row, {
            status: 'retry_wait',
            next_retry_at: new Date(Date.now() + Number(delayMs)),
            last_error: lastError,
            locked_at: null,
            locked_by: null,
          });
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

        if (sql.includes('oldest_pending_age_seconds')) {
          const pending = state.outbox.filter((r) => r.status === 'pending' || r.status === 'retry_wait');
          let age = 0;
          if (pending.length > 0) {
            const minCreated = Math.min(...pending.map((r) => r.created_at.getTime()));
            age = Math.max(0, (Date.now() - minCreated) / 1000);
          }
          return { rows: [{ oldest_pending_age_seconds: age }], rowCount: 1 };
        }

        if (sql.includes('FROM public.pg_sync_outbox GROUP BY status')) {
          const counts = new Map();
          for (const r of state.outbox) counts.set(r.status, (counts.get(r.status) || 0) + 1);
          const rows = [...counts.entries()].map(([status, count]) => ({ status, count }));
          return { rows, rowCount: rows.length };
        }

        if (sql.includes('FROM public.pg_sync_outbox') && sql.includes('LIMIT 100') && sql.includes('WHERE status = $1')) {
          const status = params[0];
          const rows = state.outbox
            .filter((r) => r.status === status)
            .sort((a, b) => b.id - a.id)
            .slice(0, 100)
            .map(cloneVal);
          return { rows, rowCount: rows.length };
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
            attachment_sync_state: {},
            migration_batch_id: null,
            last_error: lastError,
            created_at: now,
            updated_at: now,
          };
          trackInsert(this, 'maps', row);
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

        if (sql.includes('FROM public.external_record_map GROUP BY sync_status')) {
          const counts = new Map();
          for (const m of state.maps) {
            counts.set(m.sync_status, (counts.get(m.sync_status) || 0) + 1);
          }
          const rows = [...counts.entries()].map(([sync_status, count]) => ({ sync_status, count }));
          return { rows, rowCount: rows.length };
        }

        // ---------- 审计 ----------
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
          trackInsert(this, 'audit', row);
          return { rows: [], rowCount: 1 };
        }

        // ---------- 活动批次与基础表 ----------
        if (sql.includes('FROM public.training_activity_records WHERE client_request_id = $1')) {
          const found = state.activities.find((r) => r.client_request_id === params[0]);
          return { rows: found ? [cloneVal(found)] : [], rowCount: found ? 1 : 0 };
        }

        if (sql.includes('AS next_no') && sql.includes('training_activity_records')) {
          const likePrefix = String(params[0]).replace(/%$/, '');
          let maxNo = 0;
          for (const r of state.activities) {
            if (r.record_no.startsWith(likePrefix)) {
              const tail = Number(r.record_no.slice(-4));
              if (Number.isFinite(tail) && tail > maxNo) maxNo = tail;
            }
          }
          return { rows: [{ next_no: maxNo + 1 }], rowCount: 1 };
        }

        if (sql.startsWith('INSERT INTO public.training_activity_records')) {
          const m = sql.match(/INSERT INTO public\.training_activity_records \(([^)]+)\) VALUES \(([^)]+)\)/i);
          if (!m) throw new Error('无法解析活动 INSERT 列清单');
          const cols = m[1].split(',').map((s) => s.trim());
          const vals = m[2].split(',').map((s) => s.trim());
          const row = {
            id: state.nextActivityId++,
            biz_uuid: crypto.randomUUID(),
            review_status: 'pending',
            record_status: 'active',
            version: 1,
            sync_revision: 1,
            origin_activity_id: null,
            migration_batch_id: null,
            created_at: new Date(),
            updated_at: new Date(),
          };
          cols.forEach((col, idx) => {
            const ph = vals[idx];
            const match = ph.match(/^\$(\d+)$/);
            row[col] = match ? cloneVal(params[Number(match[1]) - 1]) : null;
          });

          const dupReq = state.activities.find((r) => r.client_request_id === row.client_request_id);
          if (dupReq) {
            const e = new Error('duplicate key value violates unique constraint');
            e.code = '23505';
            e.constraint = 'training_activity_records_client_request_id_key';
            throw e;
          }
          const dupNo = state.activities.find((r) => r.record_no === row.record_no);
          if (dupNo) {
            const e = new Error('duplicate record_no');
            e.code = '23505';
            e.constraint = 'training_activity_records_record_no_key';
            throw e;
          }

          trackInsert(this, 'activities', row);
          return { rows: [cloneVal(row)], rowCount: 1 };
        }

        if (sql.startsWith('SELECT department FROM public.users WHERE id = $1')) {
          const u = state.users.find((x) => Number(x.id) === Number(params[0]));
          return { rows: u ? [{ department: u.department }] : [], rowCount: u ? 1 : 0 };
        }

        if (sql.startsWith('SELECT name, employee_code, department, is_deleted FROM public.employee WHERE id = $1')) {
          const e = state.employees.find((x) => Number(x.id) === Number(params[0]));
          return {
            rows: e
              ? [
                  {
                    name: e.name,
                    employee_code: e.employee_code,
                    department: e.department != null ? e.department : null,
                    is_deleted: e.is_deleted === true,
                  },
                ]
              : [],
            rowCount: e ? 1 : 0,
          };
        }

        // WP-D FIX01 幂等指纹查询：请求附件槽位与库内已绑定附件集合
        if (sql.startsWith('SELECT id, slot FROM public.biz_attachments WHERE id = ANY(')) {
          const ids = (params[0] || []).map(Number);
          const rows = state.attachments.filter((a) => ids.includes(Number(a.id)));
          return { rows: rows.map((a) => ({ id: a.id, slot: a.slot })), rowCount: rows.length };
        }

        if (
          sql.startsWith(
            "SELECT id, slot FROM public.biz_attachments WHERE biz_type = 'training_activity' AND biz_id = $1 AND status = 'bound'"
          )
        ) {
          const rows = state.attachments
            .filter(
              (a) =>
                a.biz_type === 'training_activity' &&
                Number(a.biz_id) === Number(params[0]) &&
                a.status === 'bound'
            )
            .sort((a, b) => Number(a.id) - Number(b.id));
          return { rows: rows.map((a) => ({ id: a.id, slot: a.slot })), rowCount: rows.length };
        }

        if (sql.startsWith('SELECT * FROM public.training_activity_records WHERE id = $1')) {
          const found = state.activities.find((r) => Number(r.id) === Number(params[0]));
          return { rows: found ? [cloneVal(found)] : [], rowCount: found ? 1 : 0 };
        }
        if (
          sql.startsWith('SELECT * FROM public.grid_inspection_records') ||
          sql.startsWith('SELECT * FROM public.hazards') ||
          sql.startsWith('SELECT * FROM public.employee_induction_records')
        ) {
          return { rows: [], rowCount: 0 };
        }

        throw new Error(`FakeDb 未识别的 SQL: ${sql}`);
      },
    };
    state.clients.add(client);
    return client;
  }

  const pool = {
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
  return pool;
}

const APP_TOKEN = 'testAppToken01';
const TABLE_ID = 'tblTestDaily01';
const TARGET_KEY = `${APP_TOKEN}:${TABLE_ID}`;

function makeTargetResolver(extra = {}) {
  return async ({ event }) => ({
    appToken: APP_TOKEN,
    tableId: TABLE_ID,
    searchField: '幂等键',
    searchValue: `PG:agg-${event.aggregate_type}-${event.aggregate_id}`,
    fields: {
      备注: 'v1',
      ...extra,
    },
  });
}

// 测试夹具显式映射：仅透传自定义 targetResolver 已显式声明的 target.fields（替代已删除的裸默认拼装）
const passthroughTargetFields = async (target) => ({
  ok: true,
  fields: { ...((target && target.fields) || {}) },
});

function makeWorker(dbPool, feishuClient, overrides = {}) {
  return createFeishuOutboxWorker({
    dbPool,
    feishuClient,
    envMode: 'test',
    allowedTargets: [TARGET_KEY],
    targetResolver: makeTargetResolver(),
    resolveOutboxFields: passthroughTargetFields,
    jitterMs: 0,
    ...overrides,
  });
}

async function seedOutbox(dbPool, overrides = {}) {
  const res = await enqueueOutbox(dbPool, {
    aggregateType: overrides.aggregateType || 'activity',
    aggregateId: overrides.aggregateId || 501,
    syncRevision: overrides.syncRevision || 1,
    eventType: overrides.eventType || 'upsert',
    payload: overrides.payload || {},
  });
  if (overrides.patch && res.id != null) {
    const row = dbPool._state.outbox.find((r) => Number(r.id) === Number(res.id));
    Object.assign(row, overrides.patch);
  }
  return res;
}

beforeEach(() => {
  jest.clearAllMocks();
  // 模拟真实 bindAttachments 将附件写入 biz_attachments(status='bound')，供 WP-D 幂等指纹核对库内绑定集合
  attachmentService.bindAttachments.mockImplementation(async (client, args = {}) => {
    const ids = (args.attachmentIds || []).map(Number);
    const slotAssignments = args.slotAssignments || {};
    const targetState = client && client._state ? client._state : null;
    if (targetState) {
      for (const id of ids) {
        const slot = slotAssignments[String(id)] != null ? slotAssignments[String(id)] : 'scene';
        const existing = targetState.attachments.find((a) => Number(a.id) === id);
        if (existing) {
          if (client && client._inTx) client._undo.push({ kind: 'update', row: existing, before: cloneVal(existing) });
          Object.assign(existing, {
            status: 'bound',
            biz_type: args.bizType || 'training_activity',
            biz_id: Number(args.bizId),
            slot,
          });
        } else {
          const row = {
            id,
            status: 'bound',
            biz_type: args.bizType || 'training_activity',
            biz_id: Number(args.bizId),
            slot,
          };
          targetState.attachments.push(row);
          if (client && client._inTx) {
            client._undo.push({ kind: 'insert', collectionName: 'attachments', row });
          }
        }
      }
    }
    return { boundCount: ids.length, attachmentIds: ids };
  });
});

describe('syncOutboxService.enqueueOutbox（同事务写入 + 部分唯一索引去重）', () => {
  test('只在传入 client 内写入；同 active 版本去重，done 后可再次投递同 revision', async () => {
    const dbPool = createFakeDbPool();
    const r1 = await enqueueOutbox(dbPool, {
      aggregateType: 'activity',
      aggregateId: 10,
      syncRevision: 1,
    });
    expect(r1).toMatchObject({ enqueued: true, deduplicated: false });
    expect(dbPool._state.outbox).toHaveLength(1);

    const r2 = await enqueueOutbox(dbPool, {
      aggregateType: 'activity',
      aggregateId: '10',
      syncRevision: 1,
      eventType: 'upsert',
    });
    expect(r2).toEqual({ enqueued: false, id: r1.id, deduplicated: true });
    expect(dbPool._state.outbox).toHaveLength(1);

    dbPool._state.outbox[0].status = 'done';
    const r3 = await enqueueOutbox(dbPool, {
      aggregateType: 'activity',
      aggregateId: 10,
      syncRevision: 1,
    });
    expect(r3.enqueued).toBe(true);
    expect(dbPool._state.outbox).toHaveLength(2);
  });

  test('非法参数抛 ContractError(400, INVALID_OUTBOX_EVENT) 且不写库', async () => {
    const dbPool = createFakeDbPool();
    const invalids = [
      { aggregateType: 'unknown', aggregateId: 1, syncRevision: 1 },
      { aggregateType: 'activity', aggregateId: 0, syncRevision: 1 },
      { aggregateType: 'activity', aggregateId: -1, syncRevision: 1 },
      { aggregateType: 'activity', aggregateId: 1.5, syncRevision: 1 },
      { aggregateType: 'activity', aggregateId: 1, syncRevision: 0 },
      { aggregateType: 'activity', aggregateId: 1, syncRevision: 1, eventType: 'delete' },
    ];
    for (const params of invalids) {
      await expect(enqueueOutbox(dbPool, params)).rejects.toMatchObject({
        name: 'ContractError',
        httpStatus: 400,
        errorCode: 'INVALID_OUTBOX_EVENT',
      });
    }
    await expect(enqueueOutbox(null, invalids[0])).rejects.toBeInstanceOf(ContractError);
    expect(dbPool._state.outbox).toHaveLength(0);
  });
});

describe('FeishuSyncClient：目标白名单 fail-closed 与错误脱敏', () => {
  test('test 模式拒绝正式生产表（含周例会跨 base 正式表）', () => {
    expect(PROD_FEISHU_TARGETS.has('BDEZbeKIyamlzvso4Yhcv601nLg:tbl3MFCHnsi1Oe8M')).toBe(true);
    expect(PROD_FEISHU_TARGETS.has('WX9TbTqJKa7sywsgrU4cVoKdnXb:tbl8HRLDUoc2cGLH')).toBe(true);

    for (const key of [
      'WX9TbTqJKa7sywsgrU4cVoKdnXb:tbl8HRLDUoc2cGLH',
      'BDEZbeKIyamlzvso4Yhcv601nLg:tbl3MFCHnsi1Oe8M',
      'WX9TbTqJKa7sywsgrU4cVoKdnXb:tbl5QiCv5Qbal044',
    ]) {
      const [appToken, tableId] = key.split(':');
      expect(() =>
        assertFeishuTargetAllowed({ appToken, tableId, envMode: 'test', allowedTargets: [key] })
      ).toThrow(
        expect.objectContaining({
          name: 'FeishuSyncError',
          retryable: false,
          code: 'PROD_TARGET_FORBIDDEN',
        })
      );
    }
  });

  test('allowedTargets 为空或非显式包含目标时一律拒绝一切写飞书目标', () => {
    expect(() =>
      assertFeishuTargetAllowed({ appToken: APP_TOKEN, tableId: TABLE_ID, envMode: 'test', allowedTargets: [] })
    ).toThrow(expect.objectContaining({ retryable: false, code: 'TARGET_NOT_ALLOWED' }));

    expect(() =>
      assertFeishuTargetAllowed({
        appToken: APP_TOKEN,
        tableId: TABLE_ID,
        envMode: 'test',
        allowedTargets: [`${APP_TOKEN}:otherTable`],
      })
    ).toThrow(expect.objectContaining({ retryable: false }));

    expect(
      assertFeishuTargetAllowed({
        appToken: APP_TOKEN,
        tableId: TABLE_ID,
        envMode: 'test',
        allowedTargets: [TARGET_KEY],
      })
    ).toBe(true);
  });

  test('prod 模式拒绝测试黑名单表（如 tblxHeIFr2KJBhZT）', () => {
    expect(() =>
      assertFeishuTargetAllowed({
        appToken: 'WX9TbTqJKa7sywsgrU4cVoKdnXb',
        tableId: 'tblxHeIFr2KJBhZT',
        envMode: 'prod',
        allowedTargets: ['WX9TbTqJKa7sywsgrU4cVoKdnXb:tblxHeIFr2KJBhZT'],
      })
    ).toThrow(expect.objectContaining({ retryable: false, code: 'TEST_TARGET_FORBIDDEN' }));
  });

  test('Worker 层面命中生产表保护时直接 dead 且零远端调用；sanitizeErrorMessage 脱敏截断', async () => {
    const dbPool = createFakeDbPool();
    const feishuClient = new MockFeishuClient();
    const prodKey = 'WX9TbTqJKa7sywsgrU4cVoKdnXb:tbl8HRLDUoc2cGLH';
    await seedOutbox(dbPool, { aggregateId: 77 });
    const worker = makeWorker(dbPool, feishuClient, {
      envMode: 'test',
      allowedTargets: [prodKey],
      targetResolver: async () => ({
        appToken: 'WX9TbTqJKa7sywsgrU4cVoKdnXb',
        tableId: 'tbl8HRLDUoc2cGLH',
        searchField: '幂等键',
        searchValue: 'PG:x',
        fields: { 幂等键: 'PG:x' },
      }),
    });
    const summary = await worker.runOnce();
    expect(summary.dead).toBe(1);
    expect(dbPool._state.outbox[0].status).toBe('dead');
    expect(dbPool._state.outbox[0].last_error).toContain('拒绝在 test 模式写生产飞书表');
    expect(feishuClient.calls).toHaveLength(0);

    const dirty = 'timeout token=tokSecret123 Authorization: Bearer abc.def.ghi app_secret=shhhSecret';
    const clean = sanitizeErrorMessage(dirty);
    expect(clean).not.toContain('tokSecret123');
    expect(clean).not.toContain('abc.def.ghi');
    expect(clean).not.toContain('shhhSecret');
    expect(sanitizeErrorMessage('x'.repeat(5000))).toHaveLength(2000);
  });
});

describe('Worker：Search-Before-Create fail-closed、幂等与崩溃恢复', () => {
  test('1. searchRecords 超时/报错时绝不 create，事件进入 retry_wait 且 next_retry_at 在未来', async () => {
    const dbPool = createFakeDbPool();
    const feishuClient = new MockFeishuClient();
    feishuClient.failNext('searchRecords', new Error('ETIMEDOUT token=shouldHide'));

    await seedOutbox(dbPool, { aggregateId: 101 });
    const worker = makeWorker(dbPool, feishuClient);
    const summary = await worker.runOnce();

    expect(summary).toMatchObject({ claimed: 1, retry_wait: 1, dead: 0, done: 0 });
    expect(feishuClient.countCreates()).toBe(0);
    const row = dbPool._state.outbox[0];
    expect(row.status).toBe('retry_wait');
    expect(row.next_retry_at.getTime()).toBeGreaterThan(Date.now());
    expect(row.locked_by).toBeNull();
    expect(row.locked_at).toBeNull();
    expect(row.last_error).toContain('ETIMEDOUT');
    expect(row.last_error).not.toContain('shouldHide');
  });

  test('1b. search 返回无 items 数组的异常对象同样 fail-closed 不 create', async () => {
    const dbPool = createFakeDbPool();
    const feishuClient = new MockFeishuClient();
    feishuClient.searchRecords = async function (args) {
      this.calls.push({ method: 'searchRecords', ...args });
      return { code: 1254290, msg: 'rate limited or malformed' };
    };
    await seedOutbox(dbPool, { aggregateId: 102 });
    const worker = makeWorker(dbPool, feishuClient);
    const summary = await worker.runOnce();
    expect(summary.retry_wait).toBe(1);
    expect(feishuClient.countCreates()).toBe(0);
    expect(dbPool._state.maps).toHaveLength(0);
  });

  test('2. 首次 0 命中 create 成功 + map 写入 + outbox done；重复投递命中幂等短路 create 仍为 1', async () => {
    const dbPool = createFakeDbPool();
    const feishuClient = new MockFeishuClient();
    await seedOutbox(dbPool, { aggregateId: 201, syncRevision: 1 });
    const worker = makeWorker(dbPool, feishuClient);

    const s1 = await worker.runOnce();
    expect(s1).toMatchObject({ claimed: 1, done: 1 });
    expect(feishuClient.countCreates()).toBe(1);
    expect(dbPool._state.outbox[0].status).toBe('done');
    expect(dbPool._state.outbox[0].locked_by).toBeNull();
    expect(dbPool._state.maps).toHaveLength(1);
    const mapRow = dbPool._state.maps[0];
    expect(mapRow.feishu_record_id).toBe('rec_1');
    expect(mapRow.sync_status).toBe('synced');
    expect(Number(mapRow.last_synced_sync_revision)).toBe(1);
    expect(String(mapRow.sync_hash)).toHaveLength(64);

    // 前一条已 done（不在部分唯一索引内），同 revision 可再次入队 -> 命中 map 幂等短路
    const re = await seedOutbox(dbPool, { aggregateId: 201, syncRevision: 1 });
    expect(re.enqueued).toBe(true);
    const s2 = await worker.runOnce();
    expect(s2.skipped_duplicate).toBe(1);
    expect(s2.results[0].result).toBe('skipped_duplicate');
    expect(feishuClient.countCreates()).toBe(1);
    expect(dbPool._state.outbox.every((r) => r.status === 'done')).toBe(true);
  });

  test('3. 远端 create 成功但本地持久化前崩溃 -> 重试先 Search 命中找回同一 record_id，create 总数仍 1', async () => {
    const dbPool = createFakeDbPool();
    const feishuClient = new MockFeishuClient();
    let crashed = false;
    await seedOutbox(dbPool, { aggregateId: 301, syncRevision: 1 });

    const worker = makeWorker(dbPool, feishuClient, {
      hooks: {
        afterRemoteCreateBeforeCommit: async ({ recordId }) => {
          if (!crashed) {
            crashed = true;
            throw new Error(`simulated process crash after remote create ${recordId}`);
          }
        },
      },
    });

    const s1 = await worker.runOnce();
    expect(s1.retry_wait).toBe(1);
    expect(feishuClient.records.size).toBe(1);
    expect(feishuClient.countCreates()).toBe(1);
    // 本地 PG map 尚未持久化（事务回滚）
    expect(dbPool._state.maps).toHaveLength(0);
    expect(dbPool._state.outbox[0].status).toBe('retry_wait');

    // 把下次重试时间改到过去，立即触发第二次调度
    dbPool._state.outbox[0].next_retry_at = new Date(Date.now() - 1000);
    const s2 = await worker.runOnce();
    expect(s2.done).toBe(1);
    expect(s2.results[0].result).toBe('done_after_search');
    expect(feishuClient.countCreates()).toBe(1);
    expect(dbPool._state.maps).toHaveLength(1);
    expect(dbPool._state.maps[0].feishu_record_id).toBe('rec_1');
    expect(dbPool._state.maps[0].sync_status).toBe('synced');
    expect(dbPool._state.outbox[0].status).toBe('done');
  });

  test('3b. Mock failNextAfterWrite 模拟响应丢失：重试通过 Search 恢复不重复建', async () => {
    const dbPool = createFakeDbPool();
    const feishuClient = new MockFeishuClient();
    feishuClient.failNextAfterWrite('createRecord', new Error('socket hang up after write'));
    await seedOutbox(dbPool, { aggregateId: 302 });

    const worker = makeWorker(dbPool, feishuClient);
    await worker.runOnce();
    expect(feishuClient.countCreates()).toBe(1);
    expect(dbPool._state.outbox[0].status).toBe('retry_wait');
    expect(dbPool._state.maps).toHaveLength(0);

    dbPool._state.outbox[0].next_retry_at = new Date(Date.now() - 1000);
    await worker.runOnce();
    expect(feishuClient.countCreates()).toBe(1);
    expect(dbPool._state.maps[0].feishu_record_id).toBe('rec_1');
    expect(dbPool._state.outbox[0].status).toBe('done');
  });

  test('3c. 非创建分支：Search 命中 1 条对齐并回填；命中多条标 manual_review 且 outbox done；已有 map 远端 404 不重建', async () => {
    const dbPool = createFakeDbPool();
    const feishuClient = new MockFeishuClient();
    // 预置一条同幂等键远端记录
    feishuClient.records.set('rec_existing', {
      record_id: 'rec_existing',
      appToken: APP_TOKEN,
      tableId: TABLE_ID,
      fields: { 幂等键: 'PG:agg-activity-310', 备注: '旧值' },
    });
    await seedOutbox(dbPool, { aggregateId: 310 });
    const worker = makeWorker(dbPool, feishuClient);
    const s = await worker.runOnce();
    expect(s.done).toBe(1);
    expect(s.results[0].result).toBe('done_after_search');
    expect(feishuClient.countCreates()).toBe(0);
    expect(dbPool._state.maps[0].feishu_record_id).toBe('rec_existing');
    expect(feishuClient.records.get('rec_existing').fields.备注).toBe('v1');

    // 重复记录：再插入第二条同幂等键远端记录
    await seedOutbox(dbPool, { aggregateId: 311, syncRevision: 1 });
    const customResolver = makeWorker(dbPool, feishuClient, {
      targetResolver: async () => ({
        appToken: APP_TOKEN,
        tableId: TABLE_ID,
        searchField: '幂等键',
        searchValue: 'PG:dup-key',
        fields: { 备注: 'align' },
      }),
    });
    feishuClient.records.set('rec_dup1', {
      record_id: 'rec_dup1',
      appToken: APP_TOKEN,
      tableId: TABLE_ID,
      fields: { 幂等键: 'PG:dup-key' },
    });
    feishuClient.records.set('rec_dup2', {
      record_id: 'rec_dup2',
      appToken: APP_TOKEN,
      tableId: TABLE_ID,
      fields: { 幂等键: 'PG:dup-key' },
    });
    const sDup = await customResolver.runOnce();
    expect(sDup.manual_review).toBe(1);
    expect(feishuClient.countCreates()).toBe(0);
    const dupMap = dbPool._state.maps.find((m) => Number(m.pg_id) === 311);
    expect(dupMap.sync_status).toBe('manual_review');
    expect(dupMap.last_error).toContain('重复');
    expect(dupMap.feishu_record_id).toBe('rec_dup1');
    const dupOutbox = dbPool._state.outbox.find((r) => Number(r.aggregate_id) === 311);
    expect(dupOutbox.status).toBe('done');

    // 404 分支：删掉 map 对应的远端记录，Worker 重跑新版本时应标 map manual_review + outbox dead 且不 create
    feishuClient.records.delete('rec_existing');
    await seedOutbox(dbPool, { aggregateId: 310, syncRevision: 2 });
    const beforeCreates = feishuClient.countCreates();
    const s404 = await worker.runOnce();
    expect(s404.dead).toBe(1);
    expect(feishuClient.countCreates()).toBe(beforeCreates);
    const map310 = dbPool._state.maps.find((m) => Number(m.pg_id) === 310);
    expect(map310.sync_status).toBe('manual_review');
    const outbox404 = dbPool._state.outbox.find(
      (r) => Number(r.aggregate_id) === 310 && Number(r.sync_revision) === 2
    );
    expect(outbox404.status).toBe('dead');
  });
});

describe('Worker：租约领取、回收、并发互斥与 locked_by 守卫', () => {
  test('4a. 超时 processing 租约可被回收且 reclaim_count + 1，attempts 每次领取 +1', async () => {
    const dbPool = createFakeDbPool();
    const feishuClient = new MockFeishuClient();
    await seedOutbox(dbPool, {
      aggregateId: 401,
      patch: {
        status: 'processing',
        locked_at: new Date(Date.now() - 10 * 60 * 1000),
        locked_by: 'crashed-worker',
        attempts: 1,
        reclaim_count: 0,
      },
    });

    const worker = makeWorker(dbPool, feishuClient, { workerId: 'recovery-worker', leaseMs: 5 * 60 * 1000 });
    const claimed = await worker.claimBatch();
    expect(claimed).toHaveLength(1);
    expect(claimed[0].locked_by).toBe('recovery-worker');
    expect(Number(claimed[0].reclaim_count)).toBe(1);
    expect(Number(claimed[0].attempts)).toBe(2);

    const result = await worker.processEvent(claimed[0]);
    expect(result).toBe('done');
    expect(dbPool._state.outbox[0].status).toBe('done');
    expect(dbPool._state.outbox[0].locked_by).toBeNull();
  });

  test('4b. 不同 workerId 并发 claim / runOnce 不重复领取同一行（SKIP LOCKED + 状态守卫）', async () => {
    const dbPool = createFakeDbPool();
    const feishuClient = new MockFeishuClient();
    for (let i = 1; i <= 10; i += 1) {
      await seedOutbox(dbPool, { aggregateId: 1000 + i });
    }

    const wA = makeWorker(dbPool, feishuClient, { workerId: 'worker-A', batchSize: 10 });
    const wB = makeWorker(dbPool, feishuClient, { workerId: 'worker-B', batchSize: 10 });
    const [cA, cB] = await Promise.all([wA.claimBatch(), wB.claimBatch()]);
    const idsA = cA.map((r) => Number(r.id));
    const idsB = cB.map((r) => Number(r.id));
    expect(idsA.length + idsB.length).toBe(10);
    expect(idsA.filter((id) => idsB.includes(id))).toEqual([]);

    // 单行并发 runOnce：只处理一次、只 create 一次
    const dbPool2 = createFakeDbPool();
    const feishu2 = new MockFeishuClient();
    await seedOutbox(dbPool2, { aggregateId: 2001 });
    const rA = makeWorker(dbPool2, feishu2, { workerId: 'worker-A' });
    const rB = makeWorker(dbPool2, feishu2, { workerId: 'worker-B' });
    const [sumA, sumB] = await Promise.all([rA.runOnce(), rB.runOnce()]);
    expect(sumA.claimed + sumB.claimed).toBe(1);
    expect(feishu2.countCreates()).toBe(1);
    expect(dbPool2._state.outbox[0].status).toBe('done');
  });

  test('4c. A 领取后假死被 B 租约过期接管完成；A 迟到成功/失败均因 locked_by 守卫返回 lease_lost 不覆盖', async () => {
    const dbPool = createFakeDbPool();
    const feishuClient = new MockFeishuClient();
    await seedOutbox(dbPool, { aggregateId: 410, syncRevision: 1 });

    const wA = makeWorker(dbPool, feishuClient, { workerId: 'worker-A', leaseMs: 5 * 60 * 1000 });
    const aClaimed = await wA.claimBatch();
    expect(aClaimed).toHaveLength(1);
    expect(dbPool._state.outbox[0].locked_by).toBe('worker-A');

    // A 假死，租约时间推进 10 分钟过期；B 接管并完成
    dbPool._state.outbox[0].locked_at = new Date(Date.now() - 10 * 60 * 1000);
    const wB = makeWorker(dbPool, feishuClient, { workerId: 'worker-B', leaseMs: 5 * 60 * 1000 });
    const bSummary = await wB.runOnce();
    expect(bSummary.done).toBe(1);
    expect(dbPool._state.outbox[0].status).toBe('done');
    expect(dbPool._state.outbox[0].locked_by).toBeNull();
    expect(Number(dbPool._state.outbox[0].reclaim_count)).toBe(1);

    // A 迟到回来走成功路径（幂等短路后尝试标 done），locked_by 不匹配不能覆盖已完成状态
    const lateSuccess = await wA.processEvent(aClaimed[0]);
    expect(lateSuccess).toBe('lease_lost');
    expect(dbPool._state.outbox[0].status).toBe('done');
    expect(dbPool._state.outbox[0].locked_by).toBeNull();
    expect(feishuClient.countCreates()).toBe(1);

    // 第二条：A 迟到回来走失败路径（不同 fields 绕过短路 + update 失败），也不能把 done 改成 dead/retry_wait
    await seedOutbox(dbPool, { aggregateId: 411, syncRevision: 1 });
    const wA2 = makeWorker(dbPool, feishuClient, {
      workerId: 'worker-A',
      leaseMs: 5 * 60 * 1000,
      targetResolver: async () => ({
        appToken: APP_TOKEN,
        tableId: TABLE_ID,
        searchField: '幂等键',
        searchValue: 'PG:agg-activity-411',
        fields: { 备注: 'A-old-payload' },
      }),
    });
    const aClaimed2 = await wA2.claimBatch();
    dbPool._state.outbox.find((r) => r.aggregate_id === 411).locked_at = new Date(Date.now() - 10 * 60 * 1000);
    await wB.runOnce();
    const row411 = dbPool._state.outbox.find((r) => r.aggregate_id === 411);
    expect(row411.status).toBe('done');
    expect(dbPool._state.maps.find((m) => Number(m.pg_id) === 411).sync_status).toBe('synced');

    feishuClient.failNext('updateRecord', new FeishuSyncError('late 400 failure', { retryable: false, httpStatus: 400 }));
    const lateFail = await wA2.processEvent(aClaimed2[0]);
    expect(lateFail).toBe('lease_lost');
    expect(row411.status).toBe('done');
    expect(row411.locked_by).toBeNull();
    expect(dbPool._state.maps.find((m) => Number(m.pg_id) === 411).sync_status).toBe('synced');
  });
});

describe('Worker：指数退避、死信与重放', () => {
  test('5. 可重试错误按指数退避（固定 random 消除 jitter），达到 maxAttempts 进 dead；不可重试首次即 dead', async () => {
    const dbPool = createFakeDbPool();
    const feishuClient = new MockFeishuClient();
    for (let i = 0; i < 5; i += 1) feishuClient.failNext('searchRecords', new Error('ETIMEDOUT'));

    await seedOutbox(dbPool, { aggregateId: 501 });
    const worker = makeWorker(dbPool, feishuClient, {
      maxAttempts: 3,
      baseBackoffMs: 5000,
      maxBackoffMs: 30 * 60 * 1000,
      jitterMs: 5000,
      random: () => 0,
    });
    const row = dbPool._state.outbox[0];

    let before = Date.now();
    let s = await worker.runOnce();
    expect(s.retry_wait).toBe(1);
    expect(row.attempts).toBe(1);
    expect(row.next_retry_at.getTime() - before).toBeGreaterThanOrEqual(4950);
    expect(row.next_retry_at.getTime() - before).toBeLessThan(6000);

    row.next_retry_at = new Date(Date.now() - 1000);
    before = Date.now();
    s = await worker.runOnce();
    expect(s.retry_wait).toBe(1);
    expect(row.attempts).toBe(2);
    expect(row.next_retry_at.getTime() - before).toBeGreaterThanOrEqual(9950);
    expect(row.next_retry_at.getTime() - before).toBeLessThan(11000);

    row.next_retry_at = new Date(Date.now() - 1000);
    s = await worker.runOnce();
    expect(s.dead).toBe(1);
    expect(row.status).toBe('dead');
    expect(row.attempts).toBe(3);
    expect(row.processed_at).toBeInstanceOf(Date);
    expect(row.locked_by).toBeNull();

    const deadAudit = dbPool._state.audit.find((a) => a.action === 'outbox_dead');
    expect(deadAudit).toBeTruthy();
    expect(deadAudit.user_id).toBe(0);
    expect(deadAudit.username).toBe('system-worker');
    expect(deadAudit.module).toBe('outbox');

    // 不可重试错误：第一次即 dead（即使 maxAttempts 很大）
    const feishuClient2 = new MockFeishuClient();
    feishuClient2.failNext('searchRecords', new FeishuSyncError('SingleSelect 选项不存在', { retryable: false, httpStatus: 400 }));
    await seedOutbox(dbPool, { aggregateId: 502 });
    const worker2 = makeWorker(dbPool, feishuClient2, { maxAttempts: 20 });
    const s2 = await worker2.runOnce();
    expect(s2.dead).toBe(1);
    expect(s2.retry_wait).toBe(0);
    expect(feishuClient2.countCreates()).toBe(0);

    // 普通 4xx 非 429 不可重试；429 可重试
    expect(feishuClient2.countCreates()).toBe(0);
  });

  test('5b. HTTP 状态码默认可重试分类（4xx 非 429 dead、429 与 5xx retry_wait）', async () => {
    for (const [httpStatus, expectedStatus] of [
      [400, 'dead'],
      [422, 'dead'],
      [429, 'retry_wait'],
      [503, 'retry_wait'],
    ]) {
      const dbPool = createFakeDbPool();
      const feishuClient = new MockFeishuClient();
      const err = new Error(`HTTP ${httpStatus}`);
      err.httpStatus = httpStatus;
      feishuClient.failNext('searchRecords', err);
      await seedOutbox(dbPool, { aggregateId: 510 + httpStatus });
      const worker = makeWorker(dbPool, feishuClient);
      await worker.runOnce();
      expect(dbPool._state.outbox[0].status).toBe(expectedStatus);
      expect(feishuClient.countCreates()).toBe(0);
    }
  });

  test('6. replayOutbox 仅重放 dead 并完整重置；混入非 dead/不存在 id 整体回滚抛错', async () => {
    const dbPool = createFakeDbPool();
    await seedOutbox(dbPool, {
      aggregateId: 601,
      patch: {
        status: 'dead',
        attempts: 7,
        last_error: 'previous error',
        processed_at: new Date(),
      },
    });
    await seedOutbox(dbPool, {
      aggregateId: 602,
      patch: {
        status: 'dead',
        attempts: 4,
        last_error: 'second dead',
      },
    });
    await seedOutbox(dbPool, { aggregateId: 603, patch: { status: 'pending', attempts: 1 } });

    const [dead1, dead2, pendingRow] = dbPool._state.outbox;

    // 混入 pending -> 整体拒绝，dead2 也不得被重置
    await expect(
      replayOutbox({ dbPool, ids: [dead2.id, pendingRow.id], actorUserId: 1 })
    ).rejects.toMatchObject({
      name: 'ContractError',
      httpStatus: 400,
      errorCode: 'OUTBOX_REPLAY_INVALID_STATE',
    });
    expect(dead2.status).toBe('dead');
    expect(dead2.attempts).toBe(4);
    expect(dbPool._state.audit.filter((a) => a.action === 'outbox_replay')).toHaveLength(0);

    // 不存在的 id 同样整体拒绝
    await expect(replayOutbox({ dbPool, ids: [999999], actorUserId: 1 })).rejects.toMatchObject({
      errorCode: 'OUTBOX_REPLAY_INVALID_STATE',
    });

    // 非法 ids 形状
    for (const badIds of [[], [0], ['abc'], new Array(101).fill(1)]) {
      await expect(replayOutbox({ dbPool, ids: badIds, actorUserId: 1 })).rejects.toMatchObject({
        errorCode: 'OUTBOX_REPLAY_INVALID_STATE',
      });
    }

    const result = await replayOutbox({ dbPool, ids: [String(dead1.id)], actorUserId: 1 });
    expect(result).toEqual({ replayed: 1 });
    expect(dead1.status).toBe('pending');
    expect(dead1.attempts).toBe(0);
    expect(dead1.last_error).toBeNull();
    expect(dead1.processed_at).toBeNull();
    expect(dead1.locked_at).toBeNull();
    expect(dead1.locked_by).toBeNull();
    expect(dead1.next_retry_at.getTime()).toBeLessThanOrEqual(Date.now());

    const audit = dbPool._state.audit.find((a) => a.action === 'outbox_replay');
    expect(audit).toMatchObject({ user_id: 1, username: 'admin', module: 'outbox' });
    expect(audit.detail.replayedCount).toBe(1);

    // dead2 依然是 dead 可独立重放
    const r2 = await replayOutbox({ dbPool, ids: [dead2.id], actorUserId: 1 });
    expect(r2.replayed).toBe(1);
    expect(dead2.status).toBe('pending');
  });
});

describe('activityService：同事务绑定附件与 Outbox + 幂等与权限校验', () => {
  const actor = {
    userId: 1,
    employeeId: 100,
    employeeName: '张三',
    role: 'admin',
    permissions: ['*'],
  };

  function validInput(extra = {}) {
    return {
      activityKind: 'daily_training',
      month: '2026-12',
      town: '城关镇',
      clientRequestId: crypto.randomUUID(),
      ...extra,
    };
  }

  test('正常提交：活动行 + 附件绑定 + Outbox 同事务成功，clientRequestId 重放不重复建行/入队', async () => {
    const dbPool = createFakeDbPool();
    const input = validInput({
      clientRequestId: 'req-activity-0001',
      attachments: { scene: [11, 12], sign: [13] },
      subjectEmployeeId: 100,
    });

    const r1 = await createActivityWithOutbox({ dbPool, actor, input });
    expect(r1.idempotentReplay).toBe(false);
    expect(r1.outboxEnqueued).toBe(true);
    expect(r1.recordNo).toMatch(/^TR\d{8}-0001$/);
    expect(r1.batchNo).toMatch(/^B\d{14}-[0-9A-F]{6}$/);
    expect(r1.batchNo.length).toBeLessThanOrEqual(32);
    expect(r1.syncRevision).toBe(1);

    expect(dbPool._state.activities).toHaveLength(1);
    const bizRow = dbPool._state.activities[0];
    expect(bizRow.review_status).toBe('pending');
    expect(bizRow.record_status).toBe('active');
    expect(bizRow.version).toBe(1);
    expect(bizRow.sync_revision).toBe(1);
    expect(bizRow.submitter_dept).toBe('安环管理部');
    expect(bizRow.subject_code_snapshot).toBe('0001');
    expect(bizRow.subject_name_snapshot).toBe('张三');

    expect(dbPool._state.outbox).toHaveLength(1);
    expect(dbPool._state.outbox[0]).toMatchObject({
      aggregate_type: 'activity',
      aggregate_id: Number(r1.id),
      sync_revision: 1,
      event_type: 'upsert',
      status: 'pending',
    });

    expect(attachmentService.bindAttachments).toHaveBeenCalledTimes(1);
    const [bindClient, bindArgs] = attachmentService.bindAttachments.mock.calls[0];
    expect(typeof bindClient.query).toBe('function');
    expect(bindArgs).toMatchObject({
      bizType: 'training_activity',
      bizId: Number(r1.id),
      userId: 1,
    });
    expect(bindArgs.attachmentIds).toEqual(expect.arrayContaining([11, 12, 13]));
    expect(bindArgs.slotAssignments).toMatchObject({ 11: 'scene', 12: 'scene', 13: 'sign' });

    // 幂等重放
    const r2 = await createActivityWithOutbox({ dbPool, actor, input });
    expect(r2).toMatchObject({
      id: r1.id,
      bizUuid: r1.bizUuid,
      recordNo: r1.recordNo,
      syncRevision: 1,
      idempotentReplay: true,
    });
    expect(dbPool._state.activities).toHaveLength(1);
    expect(dbPool._state.outbox).toHaveLength(1);
    expect(attachmentService.bindAttachments).toHaveBeenCalledTimes(1);
  });

  test('8. bindAttachments 抛错时整个事务 ROLLBACK，业务行与 Outbox 均为 0', async () => {
    const dbPool = createFakeDbPool();
    attachmentService.bindAttachments.mockRejectedValueOnce(
      new ContractError(403, 'ATTACHMENT_FORBIDDEN', '附件不属于当前上传人')
    );
    const input = validInput({
      clientRequestId: 'req-activity-rollback-1',
      attachmentIds: [901, 902],
    });

    await expect(createActivityWithOutbox({ dbPool, actor, input })).rejects.toMatchObject({
      errorCode: 'ATTACHMENT_FORBIDDEN',
    });

    expect(dbPool._state.activities).toHaveLength(0);
    expect(dbPool._state.outbox).toHaveLength(0);
    // 回滚后新请求仍可正常提交（附件仍 staging 可重试）
    attachmentService.bindAttachments.mockResolvedValueOnce({ bound: 2 });
    const retryRes = await createActivityWithOutbox({ dbPool, actor, input });
    expect(retryRes.idempotentReplay).toBe(false);
    expect(dbPool._state.activities).toHaveLength(1);
    expect(dbPool._state.outbox).toHaveLength(1);
  });

  test('权限矩阵与字段校验：不足权限 403 FORBIDDEN，非法字段 400 且不产生任何写入', async () => {
    const dbPool = createFakeDbPool();
    const townOnlyActor = { ...actor, permissions: ['hse:mobile:activity:submit-town'] };
    const monthlyOnlyActor = { ...actor, permissions: ['hse:mobile:activity:submit-monthly'] };

    await expect(
      createActivityWithOutbox({
        dbPool,
        actor: townOnlyActor,
        input: validInput({ activityKind: 'monthly_training' }),
      })
    ).rejects.toMatchObject({ httpStatus: 403, errorCode: 'FORBIDDEN' });

    await expect(
      createActivityWithOutbox({
        dbPool,
        actor: monthlyOnlyActor,
        input: validInput({ activityKind: 'weekly_meeting' }),
      })
    ).rejects.toMatchObject({ httpStatus: 403, errorCode: 'FORBIDDEN' });

    const badInputs = [
      validInput({ activityKind: 'bad_kind' }),
      validInput({ stateCode: 'not_held' }),
      validInput({ stateCode: 'not_held', noReason: 'x'.repeat(101) }),
      validInput({ month: '2026-13' }),
      validInput({ town: '   ' }),
      validInput({ weekStart: '2026-12-21', weekEnd: '2026-12-26' }),
      validInput({ weekStart: '2026-12-21' }),
      validInput({ clientRequestId: 'x'.repeat(65) }),
    ];
    for (const bad of badInputs) {
      await expect(createActivityWithOutbox({ dbPool, actor, input: bad })).rejects.toMatchObject({
        httpStatus: 400,
      });
    }

    expect(dbPool._state.activities).toHaveLength(0);
    expect(dbPool._state.outbox).toHaveLength(0);
    expect(attachmentService.bindAttachments).not.toHaveBeenCalled();

    // 正向：not_held 合法原因、周例会周区间相差 6 天、入职 TO 前缀与工号保留前导零
    const weekly = await createActivityWithOutbox({
      dbPool,
      actor: townOnlyActor,
      input: validInput({
        activityKind: 'weekly_meeting',
        weekStart: '2026-12-21',
        weekEnd: '2026-12-27',
        clientRequestId: 'req-weekly-001',
      }),
    });
    expect(weekly.recordNo.startsWith('TR')).toBe(true);

    const onboard = await createActivityWithOutbox({
      dbPool,
      actor: townOnlyActor,
      input: validInput({
        activityKind: 'onboarding',
        stateCode: 'not_held',
        noReason: '新员工暂未报到',
        subjectEmployeeId: 100,
        subjectCodeSnapshot: undefined,
        clientRequestId: 'req-onboard-001',
      }),
    });
    expect(onboard.recordNo.startsWith('TO')).toBe(true);
    const onboardRow = dbPool._state.activities.find((r) => r.client_request_id === 'req-onboard-001');
    expect(onboardRow.subject_code_snapshot).toBe('0001');
    expect(dbPool._state.activities).toHaveLength(2);
    expect(dbPool._state.outbox).toHaveLength(2);
  });
});

describe('outboxAdmin 路由与 getOutboxStats', () => {
  function buildApp(dbPool) {
    const app = express();
    app.use(express.json());
    const holder = { user: null };
    app.use((req, res, next) => {
      if (holder.user) req.user = holder.user;
      next();
    });
    app.use('/api/admin/outbox', createOutboxAdminRouter({ dbPool }));
    return { app, holder };
  }

  test('路由强制 admin/system_admin 角色；/stats、/dead（id 字符串化）、/replay（错误码映射）', async () => {
    const dbPool = createFakeDbPool();
    await seedOutbox(dbPool, { aggregateId: 801, patch: { status: 'dead', last_error: 'bad' } });
    await seedOutbox(dbPool, { aggregateId: 802, patch: { status: 'pending', attempts: 1 } });
    dbPool._state.maps.push(
      { biz_type: 'activity', sync_status: 'synced' },
      { biz_type: 'activity', sync_status: 'error' }
    );

    const { app, holder } = buildApp(dbPool);

    // 未登录 401
    expect((await request(app).get('/api/admin/outbox/stats')).status).toBe(401);

    // 非管理员 403
    holder.user = { id: 9, role: 'viewer' };
    expect((await request(app).get('/api/admin/outbox/stats')).status).toBe(403);
    expect((await request(app).post('/api/admin/outbox/replay').send({ ids: [1] })).status).toBe(403);

    // system_admin 可读统计与死信
    holder.user = { id: 1, role: 'system_admin', username: 'admin' };
    const statsRes = await request(app).get('/api/admin/outbox/stats');
    expect(statsRes.status).toBe(200);
    expect(statsRes.body.code).toBe(0);
    expect(statsRes.body.data.outboxByStatus).toMatchObject({ dead: 1, pending: 1, done: 0, processing: 0, retry_wait: 0 });
    expect(statsRes.body.data.mapByStatus).toMatchObject({ synced: 1, error: 1, pending: 0, manual_review: 0 });
    expect(statsRes.body.data.oldestPendingAgeSeconds).toBeGreaterThanOrEqual(0);

    const deadRes = await request(app).get('/api/admin/outbox/dead');
    expect(deadRes.status).toBe(200);
    expect(deadRes.body.data).toHaveLength(1);
    expect(typeof deadRes.body.data[0].id).toBe('string');

    // ContractError 映射为 HTTP 状态码与 errorCode
    const badReplay = await request(app)
      .post('/api/admin/outbox/replay')
      .send({ ids: [dbPool._state.outbox[1].id] });
    expect(badReplay.status).toBe(400);
    expect(badReplay.body.success).toBe(false);
    expect(badReplay.body.errorCode).toBe('OUTBOX_REPLAY_INVALID_STATE');

    const deadId = dbPool._state.outbox[0].id;
    const okReplay = await request(app).post('/api/admin/outbox/replay').send({ ids: [deadId] });
    expect(okReplay.status).toBe(200);
    expect(okReplay.body.data).toEqual({ replayed: 1 });
    expect(dbPool._state.outbox[0].status).toBe('pending');

    // 直接调用 getOutboxStats
    const direct = await getOutboxStats({ dbPool });
    expect(direct.outboxByStatus.pending).toBe(2);
  });
});
