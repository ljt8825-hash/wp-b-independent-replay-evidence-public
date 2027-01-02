'use strict';

/**
 * HSE-R03-CLOSURE-FIX01 WP-C：所有角色统一检查目标员工有效状态（is_deleted）
 * 纯内存 fake DB（undo-log 事务回滚 + advisory xact lock），绝不连接真实 PG / COS / 飞书。
 * 覆盖任务书 C2 全部 5 项（C2-1 ~ C2-5）。
 */

process.env.JWT_SECRET = process.env.JWT_SECRET || 'fix01-wpc-test-secret';
process.env.JWT_REFRESH_SECRET = process.env.JWT_REFRESH_SECRET || 'fix01-wpc-refresh-secret';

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
const { createActivityWithOutbox } = require('../services/activityService');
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

function toLocalDate(str) {
  if (str === null || str === undefined || str === '') return null;
  const [y, m, d] = String(str).slice(0, 10).split('-').map(Number);
  return new Date(y, m - 1, d);
}

function createFakeDbPool() {
  const state = {
    users: [
      { id: 1, username: 'admin', department: '安环管理部', role: 'admin' },
      { id: 2, username: 'sys_admin', department: '信息中心', role: 'system_admin' },
      { id: 3, username: 'hse_mgr', department: '安环管理部', role: 'hse_manager' },
      { id: 4, username: 'town_mgr', department: '城关镇片区', role: 'township_manager' },
      { id: 5, username: 'town_mgr2', department: '城关镇一班', role: 'manager' },
      { id: 6, username: 'prod', department: '城关镇片区', role: 'production' },
    ],
    employees: [
      { id: 101, name: '在岗甲', employee_code: 'E101', department: '城关镇片区', is_deleted: false },
      { id: 102, name: '软删乙', employee_code: 'E102', department: '城关镇片区', is_deleted: true },
      { id: 103, name: '软删外镇', employee_code: 'E103', department: '河东乡片区', is_deleted: true },
      { id: 104, name: '在岗丙', employee_code: 'E104', department: '河东乡片区', is_deleted: false },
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

  function makeClient() {
    let clientSeq = state.clients.size + 1;
    const client = {
      _id: clientSeq,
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
          else {
            state.transactions.push({
              clientId: this._id,
              open: false,
              committed: false,
              rolledBack: true,
              undo: [],
              sqls: ['ROLLBACK'],
            });
          }
          return { rows: [], rowCount: 0 };
        }

        if (sql.includes('pg_advisory_xact_lock')) {
          const release = await acquireAdvisory(String(params[0]));
          this._xactReleases.push(release);
          return { rows: [{ pg_advisory_xact_lock: null }], rowCount: 1 };
        }

        if (sql.startsWith('INSERT INTO public.pg_sync_outbox')) {
          if (state.failNextOutboxInsert) {
            state.failNextOutboxInsert = false;
            throw new Error('模拟 Outbox 写入故障');
          }
          const [aggregateType, aggregateId, syncRevision, eventType, payloadRaw] = params;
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
          };
          cols.forEach((col, idx) => {
            const match = vals[idx].match(/^\$(\d+)$/);
            row[col] = match ? cloneVal(params[Number(match[1]) - 1]) : null;
          });

          for (const dcol of ['train_date', 'week_start', 'week_end', 'hire_date_snapshot']) {
            row[dcol] = toLocalDate(row[dcol]);
          }
          row.submitter_user_id = row.submitter_user_id != null ? Number(row.submitter_user_id) : null;
          row.submitter_employee_id = row.submitter_employee_id != null ? String(row.submitter_employee_id) : null;
          row.subject_employee_id = row.subject_employee_id != null ? String(row.subject_employee_id) : null;

          if (state.activities.some((r) => r.client_request_id === row.client_request_id)) {
            const e = new Error('duplicate key value violates unique constraint "training_activity_records_client_request_id_key"');
            e.code = '23505';
            e.constraint = 'training_activity_records_client_request_id_key';
            throw e;
          }

          trackInsert(this, 'activities', row);
          return { rows: [cloneVal(row)], rowCount: 1 };
        }

        if (sql.startsWith('SELECT department FROM public.users WHERE id = $1')) {
          const u = state.users.find((x) => Number(x.id) === Number(params[0]));
          return { rows: u ? [{ department: u.department }] : [], rowCount: u ? 1 : 0 };
        }

        // WP-C 强制约束：任何员工查询 SQL 都必须直接包含 is_deleted，不存在绕过 is_deleted 的裸查询
        if (sql.includes('FROM public.employee')) {
          if (!sql.includes('is_deleted')) {
            throw new Error(`WP-C 违规：员工查询未直接包含 is_deleted: ${sql}`);
          }
          const e = state.employees.find((x) => Number(x.id) === Number(params[0]));
          if (!e) return { rows: [], rowCount: 0 };
          const full = {
            name: e.name,
            employee_code: e.employee_code,
            department: e.department,
            is_deleted: e.is_deleted,
          };
          if (sql.startsWith('SELECT name, employee_code, department, is_deleted')) {
            return { rows: [full], rowCount: 1 };
          }
          return { rows: [full], rowCount: 1 };
        }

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
          return { rows: [], rowCount: 0 };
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

function makeActor(userId, overrides = {}) {
  const base = {
    1: { employeeId: 9001, employeeName: '张管理员', role: 'admin' },
    2: { employeeId: 9002, employeeName: '系统管理员', role: 'system_admin' },
    3: { employeeId: 9003, employeeName: '环安经理', role: 'hse_manager' },
    4: { employeeId: 9004, employeeName: '城关主管', role: 'township_manager' },
    5: { employeeId: 9005, employeeName: '城关经理', role: 'manager' },
    6: { employeeId: 9006, employeeName: '城关生产', role: 'production' },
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
    month: '2026-12',
    town: '城关镇',
    clientRequestId: crypto.randomUUID(),
    ...extra,
  };
}

function expectZeroBusinessAndOutbox(dbPool) {
  expect(dbPool._state.activities).toHaveLength(0);
  expect(dbPool._state.outbox).toHaveLength(0);
  expect(bindAttachments).not.toHaveBeenCalled();
}

function expectLastTxRolledBackWithoutCommit(dbPool) {
  const txs = dbPool._state.transactions;
  expect(txs.length).toBeGreaterThan(0);
  const tx = txs[txs.length - 1];
  expect(tx.rolledBack).toBe(true);
  expect(tx.committed).toBe(false);
  expect(tx.sqls).toContain('ROLLBACK');
  expect(tx.sqls).not.toContain('COMMIT');
  for (const c of dbPool._state.clients) {
    expect(c._inTx).toBe(false);
    expect(c._released).toBe(true);
  }
}

beforeEach(() => {
  jest.clearAllMocks();
  bindAttachments.mockResolvedValue({ boundCount: 0, attachmentIds: [] });
});

describe('FIX01 WP-C 任务书 C2：所有角色统一拦截软删/不存在目标员工', () => {
  test('C2-1 admin 提交 is_deleted=true 目标员工被拒绝（404 SUBJECT_EMPLOYEE_NOT_FOUND），事务 ROLLBACK 且无 COMMIT，业务与 Outbox 零写入', async () => {
    const dbPool = createFakeDbPool();

    for (const kind of ['daily_training', 'onboarding']) {
      await expect(
        createActivityWithOutbox({
          dbPool,
          actor: makeActor(1),
          input: validInput({ activityKind: kind, subjectEmployeeId: 102, town: '城关镇' }),
        })
      ).rejects.toMatchObject({
        name: 'ContractError',
        httpStatus: 404,
        errorCode: 'SUBJECT_EMPLOYEE_NOT_FOUND',
      });
      expectLastTxRolledBackWithoutCommit(dbPool);
      expectZeroBusinessAndOutbox(dbPool);
    }

    // 员工 SELECT 直接携带 is_deleted（fake DB 已对不含 is_deleted 的员工 SQL 直接抛错兜底）
    const empSelects = dbPool._state.sqlLog.filter((l) => l.sql.includes('FROM public.employee'));
    expect(empSelects.length).toBe(2);
    for (const q of empSelects) {
      expect(q.sql).toContain('is_deleted');
      expect(q.inTx).toBe(true);
    }
  });

  test('C2-2 system_admin 与 hse_manager 提交软删目标员工同样被拒绝，不依赖非全局专属 department 补充查询兜底', async () => {
    const dbPool = createFakeDbPool();

    for (const userId of [2, 3]) {
      const actor = makeActor(userId); // system_admin / hse_manager
      await expect(
        createActivityWithOutbox({
          dbPool,
          actor,
          input: validInput({ activityKind: 'onboarding', subjectEmployeeId: 103, town: '河东乡' }),
        })
      ).rejects.toBeInstanceOf(ContractError);
      await expect(
        createActivityWithOutbox({
          dbPool,
          actor,
          input: validInput({ activityKind: 'onboarding', subjectEmployeeId: 103, town: '河东乡' }),
        })
      ).rejects.toMatchObject({ httpStatus: 404, errorCode: 'SUBJECT_EMPLOYEE_NOT_FOUND' });

      expectLastTxRolledBackWithoutCommit(dbPool);
    }

    expectZeroBusinessAndOutbox(dbPool);
    // 每次请求只发出 1 条员工 SELECT（合并查询且在角色分支前统一判断），没有第二次非全局补充查询
    const empSelects = dbPool._state.sqlLog.filter((l) => l.sql.includes('FROM public.employee'));
    expect(empSelects).toHaveLength(4);
    expect(empSelects.every((q) => q.sql === 'SELECT name, employee_code, department, is_deleted FROM public.employee WHERE id = $1')).toBe(true);
  });

  test('C2-3 非全局角色（township_manager/manager/production）提交本乡镇软删员工同样拒绝且零写入（证明全局边界未回退）', async () => {
    const dbPool = createFakeDbPool();

    for (const userId of [4, 5, 6]) {
      await expect(
        createActivityWithOutbox({
          dbPool,
          actor: makeActor(userId),
          input: validInput({
            activityKind: userId === 6 ? 'daily_training' : 'onboarding',
            subjectEmployeeId: 102, // 与本人同属城关镇，唯一拦截原因必须是 is_deleted=true
            town: '城关镇',
          }),
        })
      ).rejects.toMatchObject({ httpStatus: 404, errorCode: 'SUBJECT_EMPLOYEE_NOT_FOUND' });
      expectLastTxRolledBackWithoutCommit(dbPool);
    }

    // 非全局提交跨乡镇软删员工同样拒绝（404）
    await expect(
      createActivityWithOutbox({
        dbPool,
        actor: makeActor(4),
        input: validInput({ activityKind: 'onboarding', subjectEmployeeId: 103, town: '城关镇' }),
      })
    ).rejects.toMatchObject({ httpStatus: 404, errorCode: 'SUBJECT_EMPLOYEE_NOT_FOUND' });

    expectZeroBusinessAndOutbox(dbPool);
  });

  test('C2-4 目标员工不存在时所有角色均拒绝且路由透传非 2xx（404 + errorCode），零业务与零 Outbox 落库', async () => {
    const dbPool = createFakeDbPool();

    for (const userId of [1, 2, 3, 4, 5, 6]) {
      await expect(
        createActivityWithOutbox({
          dbPool,
          actor: makeActor(userId),
          input: validInput({ subjectEmployeeId: 999999 }),
        })
      ).rejects.toMatchObject({ httpStatus: 404, errorCode: 'SUBJECT_EMPLOYEE_NOT_FOUND' });
      expectLastTxRolledBackWithoutCommit(dbPool);
    }
    expectZeroBusinessAndOutbox(dbPool);

    // 路由层 HTTP 验证：admin 提交软删员工与不存在员工均返回 HTTP 404（非 2xx），无残留数据
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      req.user = { id: 1, username: 'admin', role: 'admin' };
      req.actor = { userId: 1, employeeId: 9001, employeeName: '张管理员' };
      next();
    });
    app.use('/api/mobile/v1/activities', createMobileV1ActivitiesRouter({ dbPool }));

    const softDeletedRes = await request(app)
      .post('/api/mobile/v1/activities')
      .send(validInput({ subjectEmployeeId: 102 }));
    expect(softDeletedRes.status).toBe(404);
    expect(softDeletedRes.status >= 200 && softDeletedRes.status < 300).toBe(false);
    expect(softDeletedRes.status >= 400).toBe(true);
    expect(softDeletedRes.body.success).toBe(false);
    expect(softDeletedRes.body.errorCode).toBe('SUBJECT_EMPLOYEE_NOT_FOUND');

    const missingRes = await request(app)
      .post('/api/mobile/v1/activities')
      .send(validInput({ subjectEmployeeId: 888888 }));
    expect(missingRes.status).toBe(404);
    expect(missingRes.body.errorCode).toBe('SUBJECT_EMPLOYEE_NOT_FOUND');

    expect(dbPool._state.activities).toHaveLength(0);
    expect(dbPool._state.outbox).toHaveLength(0);
  });

  test('C2-5 不改变原有全局/非全局乡镇授权边界：有效员工正常提交、非全局跨镇入职仍 403、回滚不占用 clientRequestId', async () => {
    const dbPool = createFakeDbPool();

    // admin 跨乡镇对有效员工（104 属河东乡）仍可提交，快照取 DB 真值，忽略客户端伪造快照
    const adminOk = await createActivityWithOutbox({
      dbPool,
      actor: makeActor(1),
      input: validInput({
        activityKind: 'onboarding',
        town: '城关镇',
        subjectEmployeeId: 104,
        subjectCodeSnapshot: 'FAKE',
        subjectNameSnapshot: '伪造',
      }),
    });
    expect(adminOk.idempotentReplay).toBe(false);
    expect(dbPool._state.activities[0]).toMatchObject({
      town: '城关镇',
      subject_employee_id: '104',
      subject_code_snapshot: 'E104',
      subject_name_snapshot: '在岗丙',
    });

    // 非全局对本乡镇有效员工（101 属城关镇）入职提交成功
    const townOk = await createActivityWithOutbox({
      dbPool,
      actor: makeActor(4),
      input: validInput({ activityKind: 'onboarding', town: '城关镇', subjectEmployeeId: 101 }),
    });
    expect(townOk.idempotentReplay).toBe(false);
    expect(dbPool._state.activities).toHaveLength(2);
    expect(dbPool._state.outbox).toHaveLength(2);

    // 原有非全局边界不变：跨乡镇有效员工 onboarding 仍 403 TOWN_SCOPE_FORBIDDEN（不被 WP-C 误改）
    await expect(
      createActivityWithOutbox({
        dbPool,
        actor: makeActor(4),
        input: validInput({ activityKind: 'onboarding', town: '城关镇', subjectEmployeeId: 104 }),
      })
    ).rejects.toMatchObject({ httpStatus: 403, errorCode: 'TOWN_SCOPE_FORBIDDEN' });
    await expect(
      createActivityWithOutbox({
        dbPool,
        actor: makeActor(4),
        input: validInput({ town: '河东乡', subjectEmployeeId: 101 }),
      })
    ).rejects.toMatchObject({ httpStatus: 403, errorCode: 'TOWN_SCOPE_FORBIDDEN' });

    // 软删员工拒绝回滚后，clientRequestId 未被占用：员工恢复有效后同键可成功提交
    const retryKey = crypto.randomUUID();
    await expect(
      createActivityWithOutbox({
        dbPool,
        actor: makeActor(1),
        input: validInput({ clientRequestId: retryKey, subjectEmployeeId: 102 }),
      })
    ).rejects.toMatchObject({ httpStatus: 404 });
    expect(dbPool._state.activities).toHaveLength(2);
    expect(dbPool._state.outbox).toHaveLength(2);

    dbPool._state.employees.find((e) => e.id === 102).is_deleted = false;
    const afterRestore = await createActivityWithOutbox({
      dbPool,
      actor: makeActor(1),
      input: validInput({ clientRequestId: retryKey, subjectEmployeeId: 102 }),
    });
    expect(afterRestore.idempotentReplay).toBe(false);
    expect(dbPool._state.activities).toHaveLength(3);
    expect(dbPool._state.outbox).toHaveLength(3);
  });
});
