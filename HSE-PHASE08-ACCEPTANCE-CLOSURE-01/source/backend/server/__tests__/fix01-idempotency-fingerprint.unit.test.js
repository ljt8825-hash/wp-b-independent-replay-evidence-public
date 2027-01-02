'use strict';

/**
 * HSE-R03-CLOSURE-FIX01 WP-D：幂等键绑定请求内容（零 DDL 服务端规范化指纹）
 * 纯内存 fake DB（undo-log 事务回滚 + 跨连接 advisory xact lock 队列 + PG 类型模拟：
 * date 列返回本地零点 Date、bigint 列返回字符串），绝不连接真实 PG / COS / 飞书。
 * 覆盖任务书 D3 全部 10 项（D3-1 ~ D3-10），另附纯函数属性与路由 HTTP 契约专项。
 */

process.env.JWT_SECRET = process.env.JWT_SECRET || 'fix01-wpd-test-secret';
process.env.JWT_REFRESH_SECRET = process.env.JWT_REFRESH_SECRET || 'fix01-wpd-refresh-secret';

jest.mock('../config/db', () => ({
  pool: { query: jest.fn(), connect: jest.fn() },
  isConnected: () => false,
  testConnection: jest.fn(),
}));

jest.mock('../services/attachmentService', () => ({ bindAttachments: jest.fn() }));

const crypto = require('crypto');
const express = require('express');
const request = require('supertest');

const { ContractError } = require('../constants/r03Contracts');
const {
  createActivityWithOutbox,
  computeRequestFingerprint,
  canonicalizeForFingerprint,
  FINGERPRINT_FIELDS,
} = require('../services/activityService');
const { createMobileV1ActivitiesRouter } = require('../routes/mobileV1Activities');
const { bindAttachments } = require('../services/attachmentService');

const ALL_SUBMIT_PERMISSIONS = [
  'hse:mobile:activity:submit-town',
  'hse:mobile:activity:submit-monthly',
];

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

/** 模拟 postgres-date 包将 'YYYY-MM-DD' 解析为本地零点 Date */
function toPgDate(str) {
  if (str === null || str === undefined || str === '') return null;
  const [y, m, d] = String(str).slice(0, 10).split('-').map(Number);
  return new Date(y, m - 1, d);
}

function createFakeDbPool() {
  const state = {
    users: [
      { id: 1, username: 'admin', department: '安环管理部', role: 'admin' },
      { id: 2, username: 'town_mgr', department: '城关镇片区', role: 'township_manager' },
      { id: 3, username: 'town_mgr_b', department: '河东乡片区', role: 'township_manager' },
    ],
    employees: [
      { id: 1001, name: '张管理员', employee_code: 'A001', department: '安环管理部', is_deleted: false },
      { id: 1002, name: '城关主管', employee_code: 'B001', department: '城关镇片区', is_deleted: false },
      { id: 1003, name: '河东主管', employee_code: 'C001', department: '河东乡片区', is_deleted: false },
      { id: 2001, name: '学员甲', employee_code: '0088', department: '城关镇片区', is_deleted: false },
      { id: 2002, name: '学员乙', employee_code: '0099', department: '城关镇片区', is_deleted: false },
    ],
    attachments: [],
    activities: [],
    outbox: [],
    nextActivityId: 1,
    nextOutboxId: 1,
    advisoryLocks: new Map(),
    clients: new Set(),
    transactions: [],
    sqlLog: [],
    skipSelectForClientRequestId: new Map(),
    injectInsertError: null,
    failNextOutboxInsert: false,
  };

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
    state[collection].push(row);
    if (client._inTx && client._tx) client._tx.undo.push({ kind: 'insert', collection, row });
  }

  function trackUpdate(client, row, patch) {
    if (client._inTx && client._tx) {
      client._tx.undo.push({ kind: 'update', row, before: cloneVal(row) });
    }
    Object.assign(row, patch);
  }

  function releaseXactLocks(client) {
    for (const release of client._xactReleases.splice(0)) release();
  }

  function rollbackTx(client) {
    const undo = client._tx ? client._tx.undo : [];
    for (const op of undo.slice().reverse()) {
      if (op.kind === 'insert') {
        const arr = state[op.collection];
        const idx = arr.indexOf(op.row);
        if (idx !== -1) arr.splice(idx, 1);
      } else if (op.kind === 'update') {
        for (const k of Object.keys(op.row)) delete op.row[k];
        Object.assign(op.row, cloneVal(op.before));
      }
    }
    if (client._tx) {
      client._tx.rolledBack = true;
      client._tx.open = false;
      client._tx.undo = [];
    }
    client._inTx = false;
    releaseXactLocks(client);
  }

  function commitTx(client) {
    if (client._tx) {
      client._tx.committed = true;
      client._tx.open = false;
      client._tx.undo = [];
    }
    client._inTx = false;
    releaseXactLocks(client);
  }

  function makeDuplicateError(constraint) {
    const e = new Error(`duplicate key value violates unique constraint "${constraint}"`);
    e.code = '23505';
    e.constraint = constraint;
    return e;
  }

  function makeClient() {
    const client = {
      _id: state.clients.size + 1,
      _inTx: false,
      _tx: null,
      _xactReleases: [],
      _released: false,
      release() {
        if (this._inTx) rollbackTx(this);
        releaseXactLocks(this);
        this._released = true;
      },
      async query(text, params = []) {
        const sql = String(text).replace(/\s+/g, ' ').trim();
        state.sqlLog.push({ clientId: this._id, sql, params: cloneVal(params), inTx: this._inTx });
        if (this._inTx && this._tx) this._tx.sqls.push(sql);
        await new Promise((resolve) => setImmediate(resolve));

        if (sql === 'BEGIN') {
          if (this._inTx) throw new Error('嵌套 BEGIN 不允许');
          this._inTx = true;
          this._tx = { clientId: this._id, open: true, committed: false, rolledBack: false, undo: [], sqls: [] };
          state.transactions.push(this._tx);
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

        if (sql.includes('pg_advisory_xact_lock')) {
          const release = await acquireAdvisory(String(params[0]));
          this._xactReleases.push(release);
          return { rows: [{ pg_advisory_xact_lock: null }], rowCount: 1 };
        }

        // ---------- Outbox ----------
        if (sql.startsWith('INSERT INTO public.pg_sync_outbox')) {
          if (state.failNextOutboxInsert) {
            state.failNextOutboxInsert = false;
            throw new Error('模拟 Outbox 写入故障');
          }
          const [aggregateType, aggregateId, syncRevision, eventType, payloadRaw] = params;
          const activeStatuses = ['pending', 'processing', 'retry_wait'];
          const dup = state.outbox.find(
            (r) =>
              r.aggregate_type === aggregateType &&
              Number(r.aggregate_id) === Number(aggregateId) &&
              Number(r.sync_revision) === Number(syncRevision) &&
              r.event_type === eventType &&
              activeStatuses.includes(r.status)
          );
          if (dup) return { rows: [], rowCount: 0 };
          const row = {
            id: state.nextOutboxId++,
            aggregate_type: aggregateType,
            aggregate_id: Number(aggregateId),
            sync_revision: Number(syncRevision),
            event_type: eventType,
            status: 'pending',
            payload: typeof payloadRaw === 'string' ? JSON.parse(payloadRaw) : cloneVal(payloadRaw || {}),
          };
          trackInsert(this, 'outbox', row);
          return { rows: [{ id: row.id, sync_revision: row.sync_revision }], rowCount: 1 };
        }

        if (sql.startsWith('SELECT id FROM public.pg_sync_outbox WHERE aggregate_type = $1')) {
          const [aggregateType, aggregateId, syncRevision, eventType] = params;
          const found = state.outbox.find(
            (r) =>
              r.aggregate_type === aggregateType &&
              Number(r.aggregate_id) === Number(aggregateId) &&
              Number(r.sync_revision) === Number(syncRevision) &&
              r.event_type === eventType &&
              ['pending', 'processing', 'retry_wait'].includes(r.status)
          );
          return { rows: found ? [{ id: found.id }] : [], rowCount: found ? 1 : 0 };
        }

        // ---------- 活动表 ----------
        if (sql.includes('FROM public.training_activity_records WHERE client_request_id = $1')) {
          const skipCount = state.skipSelectForClientRequestId.get(params[0]) || 0;
          if (skipCount > 0) {
            state.skipSelectForClientRequestId.set(params[0], skipCount - 1);
            return { rows: [], rowCount: 0 };
          }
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
          if (state.injectInsertError) {
            const err = state.injectInsertError;
            state.injectInsertError = null;
            throw err;
          }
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
          };
          cols.forEach((col, idx) => {
            const match = vals[idx].match(/^\$(\d+)$/);
            row[col] = match ? cloneVal(params[Number(match[1]) - 1]) : null;
          });

          // 模拟真实 PG + node-postgres 返回类型：date -> Date（本地零点），bigint -> string
          for (const dcol of ['train_date', 'week_start', 'week_end', 'hire_date_snapshot']) {
            row[dcol] = toPgDate(row[dcol]);
          }
          row.submitter_user_id = row.submitter_user_id != null ? Number(row.submitter_user_id) : null;
          row.submitter_employee_id = row.submitter_employee_id != null ? String(row.submitter_employee_id) : null;
          row.subject_employee_id = row.subject_employee_id != null ? String(row.subject_employee_id) : null;

          if (state.activities.some((r) => r.client_request_id === row.client_request_id)) {
            throw makeDuplicateError('training_activity_records_client_request_id_key');
          }
          if (state.activities.some((r) => r.record_no === row.record_no)) {
            throw makeDuplicateError('training_activity_records_record_no_key');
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
              ? [{ name: e.name, employee_code: e.employee_code, department: e.department, is_deleted: e.is_deleted }]
              : [],
            rowCount: e ? 1 : 0,
          };
        }

        // ---------- biz_attachments ----------
        if (sql.startsWith('SELECT id, slot FROM public.biz_attachments WHERE id = ANY(')) {
          const ids = (params[0] || []).map(Number);
          const rows = state.attachments.filter((a) => ids.includes(Number(a.id)));
          return {
            rows: rows.map((a) => ({ id: String(a.id), slot: a.slot })),
            rowCount: rows.length,
          };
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
          return {
            rows: rows.map((a) => ({ id: String(a.id), slot: a.slot })),
            rowCount: rows.length,
          };
        }

        if (sql.startsWith('SELECT * FROM public.biz_attachments WHERE id = ANY(')) {
          const ids = (params[0] || []).map(Number);
          const rows = state.attachments.filter((a) => ids.includes(Number(a.id)));
          return { rows: rows.map(cloneVal), rowCount: rows.length };
        }

        if (sql.startsWith("UPDATE public.biz_attachments SET status='bound'")) {
          const [id, bizType, bizId, slot] = params;
          const row = state.attachments.find((a) => Number(a.id) === Number(id));
          if (row) {
            trackUpdate(this, row, {
              status: 'bound',
              biz_type: bizType,
              biz_id: Number(bizId),
              slot,
            });
          }
          return { rows: [], rowCount: row ? 1 : 0 };
        }

        if (sql.includes('FROM public.training_activity_records WHERE id = $1')) {
          const found = state.activities.filter((r) => Number(r.id) === Number(params[0]));
          return { rows: found.map(cloneVal), rowCount: found.length };
        }

        throw new Error(`FakeDb 未识别的 SQL: ${sql}`);
      },
    };
    state.clients.add(client);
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

/** 模拟真实 bindAttachments 的槽位解析（slotAssignments 优先，回退附件 row.slot || 'scene'）与归属校验 */
async function fakeBindAttachmentsImpl(client, { attachmentIds, bizType, bizId, slotAssignments, userId }) {
  for (const rawId of attachmentIds) {
    const id = String(rawId);
    const sel = await client.query(
      'SELECT * FROM public.biz_attachments WHERE id = ANY($1::bigint[]) FOR UPDATE',
      [[id]]
    );
    const row = sel.rows[0];
    if (!row) throw new ContractError(404, 'ATTACHMENT_NOT_FOUND', '附件不存在');
    if (Number(row.uploader_user_id) !== Number(userId)) {
      throw new ContractError(403, 'ATTACHMENT_FORBIDDEN', '不能绑定他人上传的附件');
    }
    if (row.status !== 'staging') {
      throw new ContractError(400, 'ATTACHMENT_INVALID_STATE', '附件已被绑定');
    }
    const slot =
      slotAssignments && slotAssignments[String(id)] != null
        ? slotAssignments[String(id)]
        : row.slot || 'scene';
    await client.query(
      "UPDATE public.biz_attachments SET status='bound', biz_type=$2, biz_id=$3, slot=$4 WHERE id=$1",
      [id, bizType, Number(bizId), slot]
    );
  }
  return { boundCount: attachmentIds.length, attachmentIds };
}

function seedAttachments(dbPool, specs) {
  for (const s of specs) {
    dbPool._state.attachments.push({
      id: s.id,
      uploader_user_id: s.uploaderUserId,
      status: 'staging',
      biz_type: null,
      biz_id: null,
      slot: s.slot || 'scene',
    });
  }
}

function makeActor(userId, overrides = {}) {
  const base = {
    1: { employeeId: 1001, employeeName: '张管理员', role: 'admin' },
    2: { employeeId: 1002, employeeName: '城关主管', role: 'township_manager' },
    3: { employeeId: 1003, employeeName: '河东主管', role: 'township_manager' },
  }[userId];
  return {
    userId,
    employeeId: base.employeeId,
    employeeName: base.employeeName,
    role: base.role,
    permissions: [...ALL_SUBMIT_PERMISSIONS],
    ...overrides,
  };
}

function validInput(extra = {}) {
  return {
    activityKind: 'daily_training',
    month: '2026-11',
    town: '城关镇',
    clientRequestId: crypto.randomUUID(),
    ...extra,
  };
}

function expectLastTxRolledBack(dbPool) {
  const txs = dbPool._state.transactions;
  const tx = txs[txs.length - 1];
  expect(tx.rolledBack).toBe(true);
  expect(tx.committed).toBe(false);
  expect(tx.sqls).toContain('ROLLBACK');
  expect(tx.sqls).not.toContain('COMMIT');
}

function expectAllClientsClean(dbPool) {
  for (const c of dbPool._state.clients) {
    expect(c._inTx).toBe(false);
    expect(c._released).toBe(true);
    expect(c._xactReleases).toHaveLength(0);
  }
}

function expectNoVictimLeak(err, victimRow) {
  expect(err).toBeInstanceOf(ContractError);
  expect(err.httpStatus).toBe(409);
  expect(err.errorCode).toBe('CLIENT_REQUEST_ID_CONFLICT');
  const serialized = JSON.stringify({
    message: err.message,
    extra: err.extra,
    self: err,
  });
  expect(serialized).not.toContain(String(victimRow.biz_uuid));
  expect(serialized).not.toContain(String(victimRow.record_no));
  expect(err.message).not.toContain(String(victimRow.id));
  expect(err.id).toBeUndefined();
  expect(err.bizUuid).toBeUndefined();
  expect(err.recordNo).toBeUndefined();
  expect(err.row).toBeUndefined();
}

beforeEach(() => {
  jest.clearAllMocks();
  bindAttachments.mockImplementation(fakeBindAttachmentsImpl);
});

describe('FIX01 WP-D 任务书 D3：幂等键绑定规范化请求内容', () => {
  test('D3-1 同用户同键同内容重放成功返回原记录（含 Date 型日期列与字符串 bigint），仅 1 行业务、1 条 Outbox、绑定 1 次', async () => {
    const dbPool = createFakeDbPool();
    seedAttachments(dbPool, [
      { id: 11, uploaderUserId: 1, slot: 'scene' },
      { id: 12, uploaderUserId: 1, slot: 'sign' },
    ]);
    const actor = makeActor(1);
    const input = validInput({
      clientRequestId: 'req-d3-1-replay',
      trainingCategory: '日常安全',
      trainDate: '2026-11-10',
      hireDateSnapshot: '2026-10-01',
      subjectEmployeeId: 2001,
      attachments: { scene: [11], sign: [12] },
    });

    const r1 = await createActivityWithOutbox({ dbPool, actor, input });
    expect(r1.idempotentReplay).toBe(false);
    const r2 = await createActivityWithOutbox({ dbPool, actor, input });
    expect(r2).toMatchObject({
      id: r1.id,
      bizUuid: r1.bizUuid,
      recordNo: r1.recordNo,
      idempotentReplay: true,
    });

    expect(dbPool._state.activities).toHaveLength(1);
    expect(dbPool._state.outbox).toHaveLength(1);
    expect(bindAttachments).toHaveBeenCalledTimes(1);
    expect(dbPool._state.attachments.every((a) => a.status === 'bound')).toBe(true);
    expectAllClientsClean(dbPool);
  });

  test('D3-2 同用户同键变更任一业务字段（month/activityKind/stateCode/noReason/trainingCategory/week/trainDate/remark/hireDateSnapshot）一律 409 且回滚', async () => {
    const cases = [
      { label: 'month', first: { month: '2026-11' }, second: { month: '2026-12' } },
      { label: 'activityKind', first: { activityKind: 'daily_training' }, second: { activityKind: 'driver_three_check' } },
      { label: 'stateCode+noReason', first: { stateCode: 'uploaded' }, second: { stateCode: 'not_held', noReason: '雨雪天气未开展' } },
      { label: 'noReason 内容变化', first: { stateCode: 'not_held', noReason: '原因甲' }, second: { stateCode: 'not_held', noReason: '原因乙' } },
      { label: 'trainingCategory', first: { trainingCategory: '类别A' }, second: { trainingCategory: '类别B' } },
      {
        label: 'weekStart/weekEnd',
        first: { activityKind: 'weekly_meeting', weekStart: '2026-11-02', weekEnd: '2026-11-08' },
        second: { activityKind: 'weekly_meeting', weekStart: '2026-11-09', weekEnd: '2026-11-15' },
      },
      { label: 'trainDate', first: { trainDate: '2026-11-10' }, second: { trainDate: '2026-11-11' } },
      { label: 'remark', first: { remark: '备注一' }, second: { remark: '备注二' } },
      { label: 'hireDateSnapshot', first: { hireDateSnapshot: '2026-01-01' }, second: { hireDateSnapshot: '2026-01-02' } },
    ];

    for (const c of cases) {
      const dbPool = createFakeDbPool();
      const actor = makeActor(1);
      const reqId = `req-d3-2-${c.label}`;
      const base = { clientRequestId: reqId, ...c.first };

      const first = await createActivityWithOutbox({ dbPool, actor, input: validInput(base) });
      expect(first.idempotentReplay).toBe(false);

      await expect(
        createActivityWithOutbox({ dbPool, actor, input: validInput({ ...base, ...c.second }) })
      ).rejects.toMatchObject({ httpStatus: 409, errorCode: 'CLIENT_REQUEST_ID_CONFLICT' });

      expectLastTxRolledBack(dbPool);
      expect(dbPool._state.activities).toHaveLength(1);
      expect(dbPool._state.outbox).toHaveLength(1);
    }
  });

  test('D3-3 同用户同键变更 town、submitterDept（服务端部门变化）、subjectEmployeeId 均 409；伪造快照串不影响幂等', async () => {
    // town 不同（admin 可指定不同合法 town）
    const dbPool = createFakeDbPool();
    const actor = makeActor(1);
    const reqTown = 'req-d3-3-town';
    await createActivityWithOutbox({
      dbPool,
      actor,
      input: validInput({ clientRequestId: reqTown, town: '青山镇' }),
    });
    await expect(
      createActivityWithOutbox({
        dbPool,
        actor,
        input: validInput({ clientRequestId: reqTown, town: '临河镇' }),
      })
    ).rejects.toMatchObject({ httpStatus: 409, errorCode: 'CLIENT_REQUEST_ID_CONFLICT' });
    expectLastTxRolledBack(dbPool);
    expect(dbPool._state.activities).toHaveLength(1);

    // subjectEmployeeId 不同或增删 -> 409
    const reqSub = 'req-d3-3-subject';
    await createActivityWithOutbox({
      dbPool,
      actor,
      input: validInput({ clientRequestId: reqSub, subjectEmployeeId: 2001 }),
    });
    await expect(
      createActivityWithOutbox({
        dbPool,
        actor,
        input: validInput({ clientRequestId: reqSub, subjectEmployeeId: 2002 }),
      })
    ).rejects.toMatchObject({ httpStatus: 409, errorCode: 'CLIENT_REQUEST_ID_CONFLICT' });
    await expect(
      createActivityWithOutbox({
        dbPool,
        actor,
        input: validInput({ clientRequestId: reqSub }), // 省略 subjectEmployeeId -> null
      })
    ).rejects.toMatchObject({ httpStatus: 409, errorCode: 'CLIENT_REQUEST_ID_CONFLICT' });
    expect(dbPool._state.activities).toHaveLength(2);
    expect(dbPool._state.outbox).toHaveLength(2);

    // 客户端传不同伪造快照字符串，但 subjectEmployeeId 相同 -> 指纹取 DB 真值，幂等成功
    const replayForgedSnapshot = await createActivityWithOutbox({
      dbPool,
      actor,
      input: validInput({
        clientRequestId: reqSub,
        subjectEmployeeId: 2001,
        subjectCodeSnapshot: 'FORGED-999',
        subjectNameSnapshot: '伪造姓名',
      }),
    });
    expect(replayForgedSnapshot.idempotentReplay).toBe(true);

    // submitterDept：服务端用户部门从 '城关镇片区' 改为 '城关镇一班'（town 均推导为 '城关镇'）-> 409
    const dbPool2 = createFakeDbPool();
    const actor2 = makeActor(2);
    const reqDept = 'req-d3-3-dept';
    await createActivityWithOutbox({
      dbPool: dbPool2,
      actor: actor2,
      input: validInput({ clientRequestId: reqDept }), // 省略 town 自动填城关镇
    });
    dbPool2._state.users.find((u) => u.id === 2).department = '城关镇一班';
    await expect(
      createActivityWithOutbox({
        dbPool: dbPool2,
        actor: actor2,
        input: validInput({ clientRequestId: reqDept }),
      })
    ).rejects.toMatchObject({ httpStatus: 409, errorCode: 'CLIENT_REQUEST_ID_CONFLICT' });
    expectLastTxRolledBack(dbPool2);
    expect(dbPool2._state.activities).toHaveLength(1);
  });

  test('D3-4 跨用户使用相同幂等键（无论内容是否相同）均 409 且不泄露原记录 id/bizUuid/recordNo，附件不被绑走', async () => {
    const dbPool = createFakeDbPool();
    seedAttachments(dbPool, [
      { id: 21, uploaderUserId: 1, slot: 'scene' },
      { id: 22, uploaderUserId: 2, slot: 'scene' },
    ]);
    const reqId = 'req-d3-4-cross-user';

    const first = await createActivityWithOutbox({
      dbPool,
      actor: makeActor(1),
      input: validInput({ clientRequestId: reqId, town: '城关镇', attachments: { scene: [21] } }),
    });
    expect(first.idempotentReplay).toBe(false);
    const victimRow = dbPool._state.activities[0];

    // 跨用户 + 不同附件/不同内容
    let err1 = null;
    try {
      await createActivityWithOutbox({
        dbPool,
        actor: makeActor(2),
        input: validInput({ clientRequestId: reqId, town: '城关镇', attachments: { scene: [22] } }),
      });
    } catch (e) {
      err1 = e;
    }
    expectNoVictimLeak(err1, victimRow);
    expectLastTxRolledBack(dbPool);

    // 跨用户 + 业务内容完全相同（除附件）：先查归属即 409
    let err2 = null;
    try {
      await createActivityWithOutbox({
        dbPool,
        actor: makeActor(2),
        input: validInput({
          clientRequestId: reqId,
          town: '城关镇',
          activityKind: 'daily_training',
          month: '2026-11',
          attachments: { scene: [21] },
        }),
      });
    } catch (e) {
      err2 = e;
    }
    expectNoVictimLeak(err2, victimRow);

    expect(dbPool._state.activities).toHaveLength(1);
    expect(dbPool._state.outbox).toHaveLength(1);
    expect(dbPool._state.attachments.find((a) => a.id === 22)).toMatchObject({
      status: 'staging',
      biz_id: null,
    });
    expect(bindAttachments).toHaveBeenCalledTimes(1);
    expectAllClientsClean(dbPool);
  });

  test('D3-5 服务端规范化后等价的请求不误判 409（省略 town vs 显式 town、ID 字符串/数字、多余字段）', async () => {
    const dbPool = createFakeDbPool();
    const actor = makeActor(2); // township_manager 城关镇
    const reqId = 'req-d3-5-normalized';

    const r1 = await createActivityWithOutbox({
      dbPool,
      actor,
      input: validInput({
        clientRequestId: reqId,
        town: undefined, // 省略 town -> 服务端自动填 '城关镇'
        trainDate: '2026-11-10',
        subjectEmployeeId: 2001,
      }),
    });
    expect(r1.idempotentReplay).toBe(false);

    const r2 = await createActivityWithOutbox({
      dbPool,
      actor,
      input: validInput({
        clientRequestId: reqId,
        town: ' 城关镇 ', // 显式传同值（含首尾空白 trim 后等价）
        submitterDept: '城关镇片区', // 显式传与 serverDept 一致的部门
        trainDate: '2026-11-10',
        subjectEmployeeId: '2001', // 字符串数字等价于数字
        subjectCodeSnapshot: '客户端乱写',
        unrelatedExtraField: '不影响业务内容的多余字段',
      }),
    });
    expect(r2.idempotentReplay).toBe(true);
    expect(r2.id).toBe(r1.id);
    expect(dbPool._state.activities).toHaveLength(1);
    expect(dbPool._state.outbox).toHaveLength(1);
  });

  test('D3-6 不同附件集合一律 409（省略/新增/替换/改槽位）；相同附件集合顺序不同或等价写法幂等成功', async () => {
    const dbPool = createFakeDbPool();
    seedAttachments(dbPool, [
      { id: 31, uploaderUserId: 1, slot: 'scene' },
      { id: 32, uploaderUserId: 1, slot: 'scene' },
      { id: 33, uploaderUserId: 1, slot: 'sign' },
      { id: 34, uploaderUserId: 1, slot: 'sign' },
    ]);
    const actor = makeActor(1);
    const reqId = 'req-d3-6-attachments';

    // 首次：scene 槽位绑定 31、32（数组顺序 [31, 32]）
    const r1 = await createActivityWithOutbox({
      dbPool,
      actor,
      input: validInput({ clientRequestId: reqId, attachments: { scene: [31, 32] } }),
    });
    expect(r1.idempotentReplay).toBe(false);

    // 1) 相同附件集合但数组顺序不同 -> 幂等成功
    const rSameDiffOrder = await createActivityWithOutbox({
      dbPool,
      actor,
      input: validInput({ clientRequestId: reqId, attachments: { scene: [32, 31] } }),
    });
    expect(rSameDiffOrder.idempotentReplay).toBe(true);

    // 2) 不同附件集合场景逐一验证 409 且回滚、原附件集合不被改动
    const conflictVariants = [
      undefined, // 重放省略 attachments（曾被旧逻辑静默忽略）
      [], // 空集合
      { scene: [31] }, // 少一个附件
      { scene: [31, 32, 34] }, // 多一个附件（34 为 staging 本人附件也不允许静默加绑）
      { scene: [31, 33] }, // 替换其中一个附件
      { sign: [31, 32] }, // 相同附件 ID 但 slot 不同
    ];
    for (const att of conflictVariants) {
      await expect(
        createActivityWithOutbox({
          dbPool,
          actor,
          input: validInput({ clientRequestId: reqId, attachments: att }),
        })
      ).rejects.toMatchObject({ httpStatus: 409, errorCode: 'CLIENT_REQUEST_ID_CONFLICT' });
      expectLastTxRolledBack(dbPool);
      expect(dbPool._state.activities).toHaveLength(1);
      expect(dbPool._state.outbox).toHaveLength(1);
    }

    // 34 仍是 staging 未被部分绑定，31/32 仍绑定原活动且 slot 未被改成 sign
    expect(dbPool._state.attachments.find((a) => a.id === 34).status).toBe('staging');
    for (const id of [31, 32]) {
      expect(dbPool._state.attachments.find((a) => a.id === id)).toMatchObject({
        status: 'bound',
        slot: 'scene',
        biz_id: Number(r1.id),
      });
    }
    expect(bindAttachments).toHaveBeenCalledTimes(1);

    // 3) 附件自带 slot 默认解析一致性：数组形式 [33]（33.slot='sign'）与显式 { sign: [33] } 指纹一致
    const reqSlotDefault = 'req-d3-6-slot-default';
    const firstArr = await createActivityWithOutbox({
      dbPool,
      actor,
      input: validInput({ clientRequestId: reqSlotDefault, attachments: [33] }),
    });
    expect(firstArr.idempotentReplay).toBe(false);
    const replayExplicit = await createActivityWithOutbox({
      dbPool,
      actor,
      input: validInput({ clientRequestId: reqSlotDefault, attachments: { sign: [33] } }),
    });
    expect(replayExplicit.idempotentReplay).toBe(true);
    // 反之改成 scene 槽位则 409
    await expect(
      createActivityWithOutbox({
        dbPool,
        actor,
        input: validInput({ clientRequestId: reqSlotDefault, attachments: { scene: [33] } }),
      })
    ).rejects.toMatchObject({ httpStatus: 409, errorCode: 'CLIENT_REQUEST_ID_CONFLICT' });
  });

  test('D3-7 并发 6 路完全相同内容同键：全部成功、仅 1 个非 replay，业务表 1 行、Outbox 1 条、只绑 1 次附件', async () => {
    const dbPool = createFakeDbPool();
    seedAttachments(dbPool, [{ id: 41, uploaderUserId: 1, slot: 'scene' }]);
    const actor = makeActor(1);
    const input = validInput({ clientRequestId: 'req-d3-7-same-race', attachments: { scene: [41] } });

    const results = await Promise.all(
      Array.from({ length: 6 }, () => createActivityWithOutbox({ dbPool, actor, input }))
    );

    const fresh = results.filter((r) => !r.idempotentReplay);
    const replays = results.filter((r) => r.idempotentReplay);
    expect(fresh).toHaveLength(1);
    expect(replays).toHaveLength(5);
    for (const r of results) {
      expect(r.id).toBe(fresh[0].id);
      expect(r.bizUuid).toBe(fresh[0].bizUuid);
      expect(r.recordNo).toBe(fresh[0].recordNo);
    }
    expect(dbPool._state.activities).toHaveLength(1);
    expect(dbPool._state.outbox).toHaveLength(1);
    expect(bindAttachments).toHaveBeenCalledTimes(1);
    expect(dbPool._state.transactions.filter((t) => t.committed)).toHaveLength(6);
    expectAllClientsClean(dbPool);
  });

  test('D3-8 并发同键不同内容：两两互异请求恰好 1 成功其余全 409；两组内容并发落库仅 1 行且同组幂等、异组 409', async () => {
    // A. 8 个载荷两两互异（month 各不相同 + 各自独有 staging 附件）并发争抢同一 clientRequestId
    const dbPool = createFakeDbPool();
    const actor = makeActor(1);
    const months = ['2026-01', '2026-02', '2026-03', '2026-04', '2026-05', '2026-06', '2026-07', '2026-08'];
    seedAttachments(
      dbPool,
      months.map((_, i) => ({ id: 100 + i, uploaderUserId: 1, slot: 'scene' }))
    );
    const reqId = 'req-d3-8-all-distinct';

    const settled = await Promise.allSettled(
      months.map((month, i) =>
        createActivityWithOutbox({
          dbPool,
          actor,
          input: validInput({ clientRequestId: reqId, month, attachments: { scene: [100 + i] } }),
        })
      )
    );

    const fulfilled = settled.filter((s) => s.status === 'fulfilled');
    const rejected = settled.filter((s) => s.status === 'rejected');
    expect(fulfilled).toHaveLength(1);
    expect(fulfilled[0].value.idempotentReplay).toBe(false);
    expect(rejected).toHaveLength(7);
    for (const r of rejected) {
      expect(r.reason).toMatchObject({ httpStatus: 409, errorCode: 'CLIENT_REQUEST_ID_CONFLICT' });
    }

    expect(dbPool._state.activities).toHaveLength(1);
    expect(dbPool._state.outbox).toHaveLength(1);
    const storedMonth = dbPool._state.activities[0].month;
    const winnerIdx = months.indexOf(storedMonth);
    expect(winnerIdx).toBeGreaterThanOrEqual(0);
    // 成功返回与库内落库一致
    expect(fulfilled[0].value.recordNo).toBe(dbPool._state.activities[0].record_no);
    // 只有获胜者的附件被绑定，其余 7 个失败请求的附件全部保持 staging 无残留
    const boundAtts = dbPool._state.attachments.filter((a) => a.status === 'bound');
    expect(boundAtts).toHaveLength(1);
    expect(boundAtts[0].id).toBe(100 + winnerIdx);
    for (const a of dbPool._state.attachments) {
      if (a.id !== 100 + winnerIdx) expect(a.status).toBe('staging');
    }
    expect(dbPool._state.transactions.filter((t) => t.committed)).toHaveLength(1);
    expect(dbPool._state.transactions.filter((t) => t.rolledBack)).toHaveLength(7);
    expect(bindAttachments).toHaveBeenCalledTimes(1);
    expectAllClientsClean(dbPool);

    // B. 两组内容并发（month '2026-11' ×5 与 '2026-12' ×5）：同组幂等成功、异组全部 409，库内始终只有 1 行
    const dbPool2 = createFakeDbPool();
    const reqId2 = 'req-d3-8-two-groups';
    const groupA = Array.from({ length: 5 }, () =>
      createActivityWithOutbox({
        dbPool: dbPool2,
        actor,
        input: validInput({ clientRequestId: reqId2, month: '2026-11' }),
      })
    );
    const groupB = Array.from({ length: 5 }, () =>
      createActivityWithOutbox({
        dbPool: dbPool2,
        actor,
        input: validInput({ clientRequestId: reqId2, month: '2026-12' }),
      })
    );
    const settled2 = await Promise.allSettled([...groupA, ...groupB]);
    const ok2 = settled2.filter((s) => s.status === 'fulfilled');
    const err2 = settled2.filter((s) => s.status === 'rejected');
    expect(dbPool2._state.activities).toHaveLength(1);
    expect(dbPool2._state.outbox).toHaveLength(1);
    expect(err2).toHaveLength(5);
    expect(ok2).toHaveLength(5);
    for (const e of err2) {
      expect(e.reason).toMatchObject({ httpStatus: 409, errorCode: 'CLIENT_REQUEST_ID_CONFLICT' });
    }
    expect(dbPool2._state.activities[0].month).toBeTruthy();
    // 两路不同内容并发（1 个 2026-11、1 个 2026-12）-> 恰好 1 成功 1 个 409
    const dbPool3 = createFakeDbPool();
    const pair = await Promise.allSettled([
      createActivityWithOutbox({
        dbPool: dbPool3,
        actor,
        input: validInput({ clientRequestId: 'req-d3-8-pair', month: '2026-11' }),
      }),
      createActivityWithOutbox({
        dbPool: dbPool3,
        actor,
        input: validInput({ clientRequestId: 'req-d3-8-pair', month: '2026-12' }),
      }),
    ]);
    expect(pair.filter((p) => p.status === 'fulfilled')).toHaveLength(1);
    const rejPair = pair.filter((p) => p.status === 'rejected');
    expect(rejPair).toHaveLength(1);
    expect(rejPair[0].reason).toMatchObject({ httpStatus: 409, errorCode: 'CLIENT_REQUEST_ID_CONFLICT' });
    expect(dbPool3._state.activities).toHaveLength(1);
    expect(dbPool3._state.outbox).toHaveLength(1);
  });

  test('D3-9 23505 兜底分支同样核对归属与指纹：同内容幂等成功，不同内容或不同附件 409，跨用户 409 不泄露', async () => {
    const dbPool = createFakeDbPool();
    seedAttachments(dbPool, [
      { id: 51, uploaderUserId: 1, slot: 'scene' },
      { id: 52, uploaderUserId: 1, slot: 'scene' },
      { id: 53, uploaderUserId: 2, slot: 'scene' },
    ]);
    const owner = makeActor(1);
    const reqId = 'req-d3-9-23505';

    await createActivityWithOutbox({
      dbPool,
      actor: owner,
      input: validInput({ clientRequestId: reqId, attachments: { scene: [51] } }),
    });
    const victimRow = dbPool._state.activities[0];

    // a) 同用户同内容撞 23505 -> 正常幂等返回原记录
    dbPool._state.skipSelectForClientRequestId.set(reqId, 1);
    const okReplay = await createActivityWithOutbox({
      dbPool,
      actor: owner,
      input: validInput({ clientRequestId: reqId, attachments: { scene: [51] } }),
    });
    expect(okReplay.idempotentReplay).toBe(true);
    expect(okReplay.id).toBe(String(victimRow.id));

    // b) 同用户不同业务内容撞 23505 -> 409，库内不新增
    dbPool._state.skipSelectForClientRequestId.set(reqId, 1);
    await expect(
      createActivityWithOutbox({
        dbPool,
        actor: owner,
        input: validInput({ clientRequestId: reqId, month: '2026-12', attachments: { scene: [51] } }),
      })
    ).rejects.toMatchObject({ httpStatus: 409, errorCode: 'CLIENT_REQUEST_ID_CONFLICT' });
    expectLastTxRolledBack(dbPool);

    // c) 同用户不同附件集合撞 23505 -> 409
    dbPool._state.skipSelectForClientRequestId.set(reqId, 1);
    await expect(
      createActivityWithOutbox({
        dbPool,
        actor: owner,
        input: validInput({ clientRequestId: reqId, attachments: { scene: [52] } }),
      })
    ).rejects.toMatchObject({ httpStatus: 409, errorCode: 'CLIENT_REQUEST_ID_CONFLICT' });
    expectLastTxRolledBack(dbPool);

    // d) 跨用户撞 23505 -> 409 不泄露
    dbPool._state.skipSelectForClientRequestId.set(reqId, 1);
    let crossErr = null;
    try {
      await createActivityWithOutbox({
        dbPool,
        actor: makeActor(2),
        input: validInput({ clientRequestId: reqId, attachments: { scene: [53] } }),
      });
    } catch (e) {
      crossErr = e;
    }
    expectNoVictimLeak(crossErr, victimRow);
    expectLastTxRolledBack(dbPool);

    expect(dbPool._state.activities).toHaveLength(1);
    expect(dbPool._state.outbox).toHaveLength(1);
    // 仅首次真正绑定过 51，52/53 仍为 staging
    expect(dbPool._state.attachments.find((a) => a.id === 52).status).toBe('staging');
    expect(dbPool._state.attachments.find((a) => a.id === 53).status).toBe('staging');
    expect(bindAttachments).toHaveBeenCalledTimes(1);
    expectAllClientsClean(dbPool);
  });

  test('D3-10 事务失败与冲突严格 ROLLBACK 无 COMMIT：业务/Outbox/附件绑定无残留，回滚后同键可重试成功', async () => {
    // 场景 1：新建时前一条附件已绑、后一条他人附件抛错 -> 全事务回滚（含附件状态回滚）
    const dbPool = createFakeDbPool();
    seedAttachments(dbPool, [
      { id: 61, uploaderUserId: 2, slot: 'scene' },
      { id: 62, uploaderUserId: 1, slot: 'scene' }, // 属于他人 userId=1，而当前 actor 是 userId=2
    ]);
    const actor = makeActor(2);
    const reqId = 'req-d3-10-atomic';
    const txCountBefore = dbPool._state.transactions.length;

    await expect(
      createActivityWithOutbox({
        dbPool,
        actor,
        input: validInput({ clientRequestId: reqId, attachments: { scene: [61, 62] } }),
      })
    ).rejects.toMatchObject({ httpStatus: 403, errorCode: 'ATTACHMENT_FORBIDDEN' });

    expectLastTxRolledBack(dbPool);
    expect(dbPool._state.transactions).toHaveLength(txCountBefore + 1);
    expect(dbPool._state.activities).toHaveLength(0);
    expect(dbPool._state.outbox).toHaveLength(0);
    for (const a of dbPool._state.attachments) {
      expect(a.status).toBe('staging');
      expect(a.biz_id).toBeNull();
    }

    // Outbox 写入故障同样全回滚（业务行与已绑附件全部撤销）
    dbPool._state.failNextOutboxInsert = true;
    await expect(
      createActivityWithOutbox({
        dbPool,
        actor,
        input: validInput({ clientRequestId: reqId, attachments: { scene: [61] } }),
      })
    ).rejects.toThrow('模拟 Outbox 写入故障');
    expectLastTxRolledBack(dbPool);
    expect(dbPool._state.activities).toHaveLength(0);
    expect(dbPool._state.outbox).toHaveLength(0);
    expect(dbPool._state.attachments.find((a) => a.id === 61).status).toBe('staging');

    // 故障消除后同 clientRequestId 可重新提交成功（证明失败事务未残留占用幂等键）
    const retry = await createActivityWithOutbox({
      dbPool,
      actor,
      input: validInput({ clientRequestId: reqId, attachments: { scene: [61] } }),
    });
    expect(retry.idempotentReplay).toBe(false);
    expect(dbPool._state.activities).toHaveLength(1);
    expect(dbPool._state.outbox).toHaveLength(1);
    expect(dbPool._state.attachments.find((a) => a.id === 61).status).toBe('bound');
    expectAllClientsClean(dbPool);
  });
});

describe('FIX01 WP-D 纯函数 computeRequestFingerprint / canonicalizeForFingerprint', () => {
  const baseObj = {
    submitterUserId: 2,
    submitterEmployeeId: 1002,
    activityKind: 'weekly_meeting',
    month: '2026-12',
    weekStart: '2026-12-21',
    weekEnd: '2026-12-27',
    trainDate: null,
    town: '城关镇',
    submitterDept: '城关镇片区',
    stateCode: 'uploaded',
    trainingCategory: '周例会',
    subjectEmployeeId: 2001,
    subjectCodeSnapshot: '0088',
    subjectNameSnapshot: '学员甲',
    attachments: [
      { slot: 'scene', attachmentId: '12' },
      { slot: 'sign', attachmentId: '11' },
    ],
  };

  test('返回 64 位 sha256 hex，属性插入顺序无关，canonicalizeForFingerprint 输出固定顺序数组', () => {
    const fp1 = computeRequestFingerprint(baseObj);
    expect(fp1).toMatch(/^[0-9a-f]{64}$/);

    const reversedEntries = Object.entries(baseObj).reverse();
    const reversedObj = {};
    for (const [k, v] of reversedEntries) reversedObj[k] = v;
    expect(computeRequestFingerprint(reversedObj)).toBe(fp1);

    const arr = canonicalizeForFingerprint(baseObj);
    expect(Array.isArray(arr)).toBe(true);
    expect(arr).toHaveLength(FINGERPRINT_FIELDS.length);
    expect(arr[arr.length - 1]).toEqual([
      ['scene', '12'],
      ['sign', '11'],
    ]);
  });

  test('规范化对称：数字/字符串 ID、Date/YYYY-MM-DD 日期、null/undefined、字符串 trim 等价', () => {
    const a = computeRequestFingerprint({
      ...baseObj,
      submitterUserId: '2',
      subjectEmployeeId: '2001',
      weekStart: new Date(2026, 11, 21), // 本地零点 Date，模拟 pg date 返回
      town: ' 城关镇 ',
      trainingCategory: ' 周例会 ',
    });
    expect(a).toBe(computeRequestFingerprint(baseObj));

    expect(computeRequestFingerprint({ ...baseObj, remark: undefined })).toBe(
      computeRequestFingerprint({ ...baseObj, remark: null })
    );

    // 附件数组顺序不同、attachmentId 数字/字符串混合 -> 指纹一致
    expect(
      computeRequestFingerprint({
        ...baseObj,
        attachments: [
          { slot: 'sign', attachmentId: 11 },
          { slot: 'scene', attachmentId: 12 },
        ],
      })
    ).toBe(computeRequestFingerprint(baseObj));
  });

  test('对 FINGERPRINT_FIELDS 中每个业务字段单独扰动均改变指纹（字段敏感）', () => {
    const baseline = computeRequestFingerprint(baseObj);
    const perturbations = {
      submitterUserId: 99,
      submitterEmployeeId: 99,
      activityKind: 'daily_training',
      month: '2026-11',
      weekStart: '2026-12-14',
      weekEnd: '2026-12-20',
      trainDate: '2026-12-22',
      town: '河东乡',
      submitterDept: '安环管理部',
      stateCode: 'not_held',
      trainingCategory: '其他类别',
      noReason: '未开展原因',
      remark: '备注内容',
      hireDateSnapshot: '2026-01-01',
      subjectEmployeeId: 2002,
      subjectCodeSnapshot: '0099',
      subjectNameSnapshot: '学员乙',
      attachments: [{ slot: 'scene', attachmentId: '999' }],
    };

    for (const key of FINGERPRINT_FIELDS) {
      expect(perturbations).toHaveProperty(key);
      const next = computeRequestFingerprint({ ...baseObj, [key]: perturbations[key] });
      expect(next).not.toBe(baseline);
    }
  });
});

describe('FIX01 WP-D 路由层 HTTP 状态码与响应契约', () => {
  function buildApp({ dbPool, userId, role }) {
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      req.user = { id: userId, username: `u${userId}`, role };
      req.actor = { userId, employeeId: userId === 1 ? 1001 : 1002, employeeName: userId === 1 ? '张管理员' : '城关主管' };
      next();
    });
    app.use('/api/mobile/v1/activities', createMobileV1ActivitiesRouter({ dbPool }));
    return app;
  }

  test('同键同内容 HTTP 201（重放 idempotentReplay=true）；同键不同内容 HTTP 409 errorCode=CLIENT_REQUEST_ID_CONFLICT 且不泄露', async () => {
    const dbPool = createFakeDbPool();
    const appA = buildApp({ dbPool, userId: 2, role: 'township_manager' });
    const reqId = 'req-route-fix01-idem';

    const first = await request(appA)
      .post('/api/mobile/v1/activities')
      .send(validInput({ clientRequestId: reqId, month: '2026-11' }));
    expect(first.status).toBe(201);
    expect(first.body.data.idempotentReplay).toBe(false);

    const replay = await request(appA)
      .post('/api/mobile/v1/activities')
      .send(validInput({ clientRequestId: reqId, month: '2026-11' }));
    expect(replay.status).toBe(201);
    expect(replay.body.data.idempotentReplay).toBe(true);
    expect(replay.body.data.id).toBe(first.body.data.id);

    const conflict = await request(appA)
      .post('/api/mobile/v1/activities')
      .send(validInput({ clientRequestId: reqId, month: '2026-12' }));
    expect(conflict.status).toBe(409);
    expect(conflict.body.success).toBe(false);
    expect(conflict.body.errorCode).toBe('CLIENT_REQUEST_ID_CONFLICT');
    expect(conflict.body.data).toBeNull();
    const raw = JSON.stringify(conflict.body);
    expect(raw).not.toContain(first.body.data.bizUuid);
    expect(raw).not.toContain(first.body.data.recordNo);

    // 跨用户同键 -> HTTP 409 不泄露
    const appB = buildApp({ dbPool, userId: 3, role: 'township_manager' });
    const cross = await request(appB)
      .post('/api/mobile/v1/activities')
      .send(validInput({ clientRequestId: reqId, town: '河东乡' }));
    expect(cross.status).toBe(409);
    expect(cross.body.errorCode).toBe('CLIENT_REQUEST_ID_CONFLICT');
    expect(JSON.stringify(cross.body)).not.toContain(first.body.data.bizUuid);

    expect(dbPool._state.activities).toHaveLength(1);
    expect(dbPool._state.outbox).toHaveLength(1);
  });
});
