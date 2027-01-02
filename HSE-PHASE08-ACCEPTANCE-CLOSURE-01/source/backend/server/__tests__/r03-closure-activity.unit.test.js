'use strict';

/**
 * WP-C 活动提交数据真实性与幂等安全单元测试（纯内存 fake DB，绝不连接真实 PG / COS / 飞书）。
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

const { ContractError } = require('../constants/r03Contracts');
const { createActivityWithOutbox } = require('../services/activityService');
const {
  createMobileV1ActivitiesRouter,
} = require('../routes/mobileV1Activities');
const attachmentService = require('../services/attachmentService');
const { bindAttachments } = attachmentService;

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

/**
 * 与旧 r03-outbox-worker.unit.test.js 相同的严格 SQL 匹配风格：
 * 未识别的 SQL 直接抛错；支持 undo-log 事务回滚与事务级 advisory lock 跨连接互斥。
 * 原员工 SQL 只返回 name/employee_code（与旧 fake 一致），用于验证补充查询兼容性。
 */
function createFakeDbPool() {
  const state = {
    users: [
      { id: 1, username: 'admin', department: '安环管理部', role: 'admin' },
      { id: 2, username: 'town_a_mgr', department: '城关镇片区', role: 'township_manager' },
      { id: 3, username: 'town_b_mgr', department: '河东乡一班', role: 'township_manager' },
      { id: 4, username: 'town_a_manager', department: '城关镇一班', role: 'manager' },
      { id: 5, username: 'town_a_prod', department: '城关镇片区', role: 'production' },
      { id: 6, username: 'no_town_mgr', department: '安环管理部', role: 'manager' },
      { id: 7, username: 'null_dept_mgr', department: null, role: 'manager' },
      { id: 8, username: 'sys_admin', department: '信息中心', role: 'system_admin' },
      { id: 9, username: 'hse_mgr', department: '安环管理部', role: 'hse_manager' },
    ],
    employees: [
      { id: 100, name: '张三', employee_code: '0001', department: '城关镇片区', is_deleted: false },
      { id: 101, name: '李四', employee_code: '0002', department: '河东乡片区', is_deleted: false },
      { id: 102, name: '王五', employee_code: '0003', department: '城关镇片区', is_deleted: true },
      { id: 201, name: '赵主管', employee_code: '0201', department: '城关镇片区', is_deleted: false },
      { id: 202, name: '钱主管', employee_code: '0202', department: '河东乡一班', is_deleted: false },
      { id: 204, name: '孙经理', employee_code: '0204', department: '城关镇一班', is_deleted: false },
      { id: 205, name: '周生产', employee_code: '0205', department: '城关镇片区', is_deleted: false },
      { id: 206, name: '吴经理', employee_code: '0206', department: '安环管理部', is_deleted: false },
      { id: 208, name: '系统管理员', employee_code: '0208', department: '信息中心', is_deleted: false },
      { id: 209, name: '环安经理', employee_code: '0209', department: '安环管理部', is_deleted: false },
    ],
    attachments: [],
    activities: [],
    outbox: [],
    nextActivityId: 1,
    nextOutboxId: 1,
    advisoryLocks: new Map(),
    clients: new Set(),
    sqlLog: [],
    // 模拟快照后并发提交导致 INSERT 才撞唯一键：指定 client_request_id 的下 N 次预查返回空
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
    if (client._inTx) client._undo.push({ type: 'insert', collection, row });
  }

  function trackUpdate(client, row, patch) {
    if (client._inTx) client._undo.push({ type: 'update', row, before: cloneVal(row) });
    Object.assign(row, patch);
  }

  function releaseXactLocks(client) {
    for (const release of client._xactReleases.splice(0)) release();
  }

  function rollbackTx(client) {
    for (const op of client._undo.slice().reverse()) {
      if (op.type === 'insert') {
        const arr = state[op.collection];
        const idx = arr.indexOf(op.row);
        if (idx !== -1) arr.splice(idx, 1);
      } else if (op.type === 'update') {
        for (const k of Object.keys(op.row)) delete op.row[k];
        Object.assign(op.row, cloneVal(op.before));
      }
    }
    client._undo = [];
    client._inTx = false;
    releaseXactLocks(client);
  }

  function commitTx(client) {
    client._undo = [];
    client._inTx = false;
    releaseXactLocks(client);
  }

  function makeDuplicateError(constraint, message) {
    const e = new Error(message || `duplicate key value violates unique constraint "${constraint}"`);
    e.code = '23505';
    e.constraint = constraint;
    return e;
  }

  function makeClient() {
    const client = {
      _inTx: false,
      _undo: [],
      _xactReleases: [],
      _released: false,
      release() {
        if (this._inTx) rollbackTx(this);
        releaseXactLocks(this);
        this._released = true;
      },
      async query(text, params = []) {
        const sql = String(text).replace(/\s+/g, ' ').trim();
        state.sqlLog.push({ sql, params: cloneVal(params), inTx: this._inTx });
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

        if (sql.includes('pg_advisory_xact_lock')) {
          const key = `xact:${String(params[0])}`;
          const release = await acquireAdvisory(key);
          this._xactReleases.push(release);
          return { rows: [{ pg_advisory_xact_lock: null }], rowCount: 1 };
        }

        // ---------- Outbox（配合真实 enqueueOutbox） ----------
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
            payload:
              typeof payloadRaw === 'string'
                ? JSON.parse(payloadRaw)
                : cloneVal(payloadRaw || {}),
            created_at: new Date(),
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

        // ---------- 活动与基础表 ----------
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
          const m = sql.match(
            /INSERT INTO public\.training_activity_records \(([^)]+)\) VALUES \(([^)]+)\)/i
          );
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
            created_at: new Date(),
            updated_at: new Date(),
          };
          cols.forEach((col, idx) => {
            const match = vals[idx].match(/^\$(\d+)$/);
            row[col] = match ? cloneVal(params[Number(match[1]) - 1]) : null;
          });

          if (state.activities.some((r) => r.client_request_id === row.client_request_id)) {
            throw makeDuplicateError('training_activity_records_client_request_id_key');
          }
          if (state.activities.some((r) => r.record_no === row.record_no)) {
            throw makeDuplicateError('training_activity_records_record_no_key');
          }
          if (row.submitter_dept == null) {
            throw new Error('null value in column "submitter_dept" violates not-null constraint');
          }
          if (row.town == null || row.town === '') {
            throw new Error('null value in column "town" violates not-null constraint');
          }
          if (!state.employees.some((e) => Number(e.id) === Number(row.submitter_employee_id))) {
            throw new Error('insert or update on table violates foreign key constraint submitter_employee_id');
          }

          trackInsert(this, 'activities', row);
          return { rows: [cloneVal(row)], rowCount: 1 };
        }

        if (sql.startsWith('SELECT department FROM public.users WHERE id = $1')) {
          const u = state.users.find((x) => Number(x.id) === Number(params[0]));
          return { rows: u ? [{ department: u.department }] : [], rowCount: u ? 1 : 0 };
        }

        // WP-C FIX01 合并员工查询：直接返回 name / employee_code / department / is_deleted
        if (sql.startsWith('SELECT name, employee_code, department, is_deleted FROM public.employee WHERE id = $1')) {
          const e = state.employees.find((x) => Number(x.id) === Number(params[0]));
          return {
            rows: e
              ? [
                  {
                    name: e.name,
                    employee_code: e.employee_code,
                    department: e.department,
                    is_deleted: e.is_deleted,
                  },
                ]
              : [],
            rowCount: e ? 1 : 0,
          };
        }

        if (sql.startsWith('SELECT department, is_deleted FROM public.employee WHERE id = $1')) {
          const e = state.employees.find((x) => Number(x.id) === Number(params[0]));
          return {
            rows: e ? [{ department: e.department, is_deleted: e.is_deleted }] : [],
            rowCount: e ? 1 : 0,
          };
        }

        // WP-A bindAttachments 目标业务行存在性校验（同事务内可见刚 INSERT 的活动行）
        if (sql.startsWith('SELECT submitter_user_id, submitter_employee_id, subject_employee_id FROM public.training_activity_records WHERE id = $1')) {
          const found = state.activities.filter((r) => Number(r.id) === Number(params[0]));
          return {
            rows: found.map((r) => ({
              submitter_user_id: r.submitter_user_id,
              submitter_employee_id: r.submitter_employee_id,
              subject_employee_id: r.subject_employee_id,
            })),
            rowCount: found.length,
          };
        }

        // WP-D FIX01 幂等指纹：查询请求附件槽位与库内已绑定附件集合
        if (sql.startsWith('SELECT id, slot FROM public.biz_attachments WHERE id = ANY(')) {
          const ids = (params[0] || []).map(Number);
          const rows = state.attachments.filter((a) => ids.includes(Number(a.id)));
          return {
            rows: rows.map((a) => ({ id: a.id, slot: a.slot })),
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
            rows: rows.map((a) => ({ id: a.id, slot: a.slot })),
            rowCount: rows.length,
          };
        }

        // ---------- 供默认 bindAttachments mock 使用的事务内附件 SQL ----------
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

/** 默认附件绑定桩：在事务 client 内逐条校验并更新，模拟“前几条已绑定、后一条越权失败”的真实部分执行 */
async function fakeBindAttachmentsImpl(
  client,
  { attachmentIds, bizType, bizId, slotAssignments, userId }
) {
  const ids = Array.isArray(attachmentIds) ? attachmentIds.map(Number) : [];
  let boundCount = 0;
  for (const id of ids) {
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
    const slot = (slotAssignments && slotAssignments[String(id)]) || 'scene';
    await client.query(
      "UPDATE public.biz_attachments SET status='bound', biz_type=$2, biz_id=$3, slot=$4 WHERE id=$1",
      [id, bizType, Number(bizId), slot]
    );
    boundCount += 1;
  }
  return { boundCount, attachmentIds: ids };
}

function makeActor(userId, overrides = {}) {
  const base = {
    1: { employeeId: 100, employeeName: '张三', role: 'admin' },
    2: { employeeId: 201, employeeName: '赵主管', role: 'township_manager' },
    3: { employeeId: 202, employeeName: '钱主管', role: 'township_manager' },
    4: { employeeId: 204, employeeName: '孙经理', role: 'manager' },
    5: { employeeId: 205, employeeName: '周生产', role: 'production' },
    6: { employeeId: 206, employeeName: '吴经理', role: 'manager' },
    7: { employeeId: 206, employeeName: '吴经理', role: 'manager' },
    8: { employeeId: 208, employeeName: '系统管理员', role: 'system_admin' },
    9: { employeeId: 209, employeeName: '环安经理', role: 'hse_manager' },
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

function expectCleanDb(dbPool) {
  expect(dbPool._state.activities).toHaveLength(0);
  expect(dbPool._state.outbox).toHaveLength(0);
}

function expectAllClientsReleased(dbPool) {
  for (const c of dbPool._state.clients) {
    expect(c._inTx).toBe(false);
    expect(c._released).toBe(true);
    expect(c._xactReleases).toHaveLength(0);
  }
}

function expectNoVictimLeak(err, victimRow) {
  expect(err.httpStatus).toBe(409);
  expect(err.errorCode).toBe('CLIENT_REQUEST_ID_CONFLICT');
  const serialized = JSON.stringify({
    message: err.message,
    extra: err.extra,
    stack: err.stack,
    self: err,
  });
  expect(serialized).not.toContain(String(victimRow.biz_uuid));
  expect(serialized).not.toContain(String(victimRow.record_no));
  // 错误对象上也不直接/间接携带业务行字段
  expect(err.id).toBeUndefined();
  expect(err.bizUuid).toBeUndefined();
  expect(err.recordNo).toBeUndefined();
  expect(err.row).toBeUndefined();
}

beforeEach(() => {
  jest.clearAllMocks();
  bindAttachments.mockImplementation(fakeBindAttachmentsImpl);
});

describe('WP-C 提交人身份防伪（FORGED_SUBMITTER_IDENTITY）', () => {
  test('submitterUserId/submitterEmployeeId 及 snake_case 任一非空（含等于本人）一律 403，且事务前拒绝', async () => {
    const dbPool = createFakeDbPool();
    const actor = makeActor(2);
    const cases = [
      { submitterUserId: 1 },
      { submitterUserId: 2 },
      { submitterEmployeeId: 100 },
      { submitterEmployeeId: 201 },
      { submitter_user_id: 1 },
      { submitter_user_id: 2 },
      { submitter_employee_id: 100 },
      { submitter_employee_id: 201 },
    ];
    for (const extra of cases) {
      await expect(
        createActivityWithOutbox({ dbPool, actor, input: validInput(extra) })
      ).rejects.toMatchObject({ httpStatus: 403, errorCode: 'FORGED_SUBMITTER_IDENTITY' });
    }
    expect(dbPool._state.clients.size).toBe(0); // 进入事务/connect 前已拦截
    expectCleanDb(dbPool);
    expect(bindAttachments).not.toHaveBeenCalled();
  });

  test('userId/user_id/employeeId/employee_id 与 actor 不一致 403，一致时放行且入库取 actor', async () => {
    const dbPool = createFakeDbPool();
    const actor = makeActor(2);
    for (const extra of [
      { userId: 1 },
      { user_id: 99 },
      { employeeId: 100 },
      { employee_id: 999 },
      { userId: 'abc' },
    ]) {
      await expect(
        createActivityWithOutbox({ dbPool, actor, input: validInput(extra) })
      ).rejects.toMatchObject({ httpStatus: 403, errorCode: 'FORGED_SUBMITTER_IDENTITY' });
    }
    expectCleanDb(dbPool);

    const ok = await createActivityWithOutbox({
      dbPool,
      actor,
      input: validInput({ userId: 2, user_id: '2', employeeId: 201, employee_id: '201' }),
    });
    expect(ok.idempotentReplay).toBe(false);
    const row = dbPool._state.activities[0];
    expect(row.submitter_user_id).toBe(2);
    expect(row.submitter_employee_id).toBe(201);
    expect(row.submitter_name).toBe('赵主管');
  });

  test('submitterName/submitter_name 与 actor.employeeName 不一致 403，不误伤 subjectEmployeeId', async () => {
    const dbPool = createFakeDbPool();
    const actor = makeActor(2);
    for (const extra of [{ submitterName: '张三' }, { submitter_name: '张三' }]) {
      await expect(
        createActivityWithOutbox({ dbPool, actor, input: validInput(extra) })
      ).rejects.toMatchObject({ httpStatus: 403, errorCode: 'FORGED_SUBMITTER_IDENTITY' });
    }
    expectCleanDb(dbPool);

    // subjectEmployeeId 是业务对象，不是提交人；即使传了本人 employeeId 值作 subjectEmployeeId 也不触发 FORGED
    const ok = await createActivityWithOutbox({
      dbPool,
      actor,
      input: validInput({
        subjectEmployeeId: 201,
        submitterName: '赵主管',
        subjectCodeSnapshot: 'FAKE-CODE',
        subjectNameSnapshot: '伪造姓名',
      }),
    });
    expect(ok.idempotentReplay).toBe(false);
    const row = dbPool._state.activities[0];
    expect(row.subject_employee_id).toBe(201);
    expect(row.subject_code_snapshot).toBe('0201'); // 来自 employee DB 档案而非客户端
    expect(row.subject_name_snapshot).toBe('赵主管');
    expect(row.submitter_name).toBe('赵主管');
  });

  test('未提供 subjectEmployeeId 时，客户端 subjectCodeSnapshot/subjectNameSnapshot 一律不采信', async () => {
    const dbPool = createFakeDbPool();
    const actor = makeActor(2);
    const r = await createActivityWithOutbox({
      dbPool,
      actor,
      input: validInput({
        subjectCodeSnapshot: 'HACK',
        subjectNameSnapshot: '冒名',
        subjectCode: 'HACK2',
        subjectName: '冒名2',
      }),
    });
    expect(r.idempotentReplay).toBe(false);
    const row = dbPool._state.activities[0];
    expect(row.subject_employee_id).toBeNull();
    expect(row.subject_code_snapshot).toBeNull();
    expect(row.subject_name_snapshot).toBeNull();
  });
});

describe('WP-C 部门与乡镇真实性（服务端部门推导与跨乡镇拒绝）', () => {
  test('伪造 submitterDept/submitter_dept 403；与 serverDept 一致或省略时通过且入库 serverDept', async () => {
    const dbPool = createFakeDbPool();
    const actor = makeActor(2);

    for (const extra of [
      { submitterDept: '安环管理部' },
      { submitter_dept: '安环管理部' },
      { submitterDept: '河东乡片区' },
    ]) {
      await expect(
        createActivityWithOutbox({ dbPool, actor, input: validInput(extra) })
      ).rejects.toMatchObject({ httpStatus: 403, errorCode: 'SUBMITTER_DEPT_FORBIDDEN' });
    }

    await expect(
      createActivityWithOutbox({
        dbPool,
        actor,
        input: validInput({ submitterDept: 'x'.repeat(101) }),
      })
    ).rejects.toMatchObject({ httpStatus: 400, errorCode: 'INVALID_SUBMITTER_DEPT' });
    await expect(
      createActivityWithOutbox({
        dbPool,
        actor,
        input: validInput({ submitter_dept: 123 }),
      })
    ).rejects.toMatchObject({ httpStatus: 400, errorCode: 'INVALID_SUBMITTER_DEPT' });

    expectCleanDb(dbPool);

    const r1 = await createActivityWithOutbox({
      dbPool,
      actor,
      input: validInput({ submitterDept: '城关镇片区' }),
    });
    const r2 = await createActivityWithOutbox({
      dbPool,
      actor,
      input: validInput({ submitter_dept: '城关镇片区' }),
    });
    expect(r1.idempotentReplay).toBe(false);
    expect(r2.idempotentReplay).toBe(false);
    expect(dbPool._state.activities.map((r) => r.submitter_dept)).toEqual([
      '城关镇片区',
      '城关镇片区',
    ]);
  });

  test('普通用户伪造/跨乡镇 town 拒绝 403 TOWN_SCOPE_FORBIDDEN；省略 town 自动填 serverTown', async () => {
    const dbPool = createFakeDbPool();
    const actorA = makeActor(2);

    for (const badTown of ['河东乡', '其它镇', '城关镇片区', '城关镇 ' + 'x']) {
      await expect(
        createActivityWithOutbox({
          dbPool,
          actor: actorA,
          input: validInput({ town: badTown }),
        })
      ).rejects.toMatchObject({ httpStatus: 403, errorCode: 'TOWN_SCOPE_FORBIDDEN' });
    }
    expectCleanDb(dbPool);

    const omitted = await createActivityWithOutbox({
      dbPool,
      actor: actorA,
      input: validInput({ town: undefined }),
    });
    expect(omitted.idempotentReplay).toBe(false);
    expect(dbPool._state.activities[0].town).toBe('城关镇');

    const strippedSuffix = await createActivityWithOutbox({
      dbPool,
      actor: makeActor(3),
      input: validInput({ town: '河东乡' }), // users[3].department = '河东乡一班' -> serverTown = '河东乡'
    });
    expect(strippedSuffix.idempotentReplay).toBe(false);
    const rowB = dbPool._state.activities.find((r) => r.town === '河东乡');
    expect(rowB.submitter_dept).toBe('河东乡一班');
  });

  test('town 空白/超长/非字符串仍优先按格式 400 INVALID_TOWN（普通角色与 admin 均如此）', async () => {
    const dbPool = createFakeDbPool();
    for (const actor of [makeActor(2), makeActor(1)]) {
      for (const town of ['   ', '', null, 123, 'x'.repeat(65)]) {
        await expect(
          createActivityWithOutbox({ dbPool, actor, input: validInput({ town }) })
        ).rejects.toMatchObject({ httpStatus: 400, errorCode: 'INVALID_TOWN' });
      }
    }
    expectCleanDb(dbPool);
  });

  test('普通角色部门解析不出乡镇时抛 400 TOWN_UNRESOLVED（即使客户端传了合法格式 town）', async () => {
    const dbPool = createFakeDbPool();
    for (const userId of [6, 7]) {
      await expect(
        createActivityWithOutbox({
          dbPool,
          actor: makeActor(userId),
          input: validInput({ town: '城关镇' }),
        })
      ).rejects.toMatchObject({ httpStatus: 400, errorCode: 'TOWN_UNRESOLVED' });
    }
    expectCleanDb(dbPool);
  });

  test('全局角色 admin/system_admin/hse_manager 允许指定合法 town，submitter_dept 仍取服务端部门', async () => {
    const dbPool = createFakeDbPool();
    for (const [userId, expectedDept] of [
      [1, '安环管理部'],
      [8, '信息中心'],
      [9, '安环管理部'],
    ]) {
      const r = await createActivityWithOutbox({
        dbPool,
        actor: makeActor(userId),
        input: validInput({ town: '河东乡', submitterDept: expectedDept }),
      });
      expect(r.idempotentReplay).toBe(false);
    }
    expect(dbPool._state.activities.map((r) => [r.town, r.submitter_dept])).toEqual([
      ['河东乡', '安环管理部'],
      ['河东乡', '信息中心'],
      ['河东乡', '安环管理部'],
    ]);
  });

  test('客户端 body 伪造 role=admin 不能提权跨乡镇；admin 无部门时 submitter_dept 满足 NOT NULL', async () => {
    const dbPool = createFakeDbPool();
    await expect(
      createActivityWithOutbox({
        dbPool,
        actor: makeActor(2),
        input: validInput({ role: 'admin', town: '河东乡' }),
      })
    ).rejects.toMatchObject({ httpStatus: 403, errorCode: 'TOWN_SCOPE_FORBIDDEN' });
    expectCleanDb(dbPool);

    dbPool._state.users.find((u) => u.id === 1).department = null;
    const r = await createActivityWithOutbox({
      dbPool,
      actor: makeActor(1),
      input: validInput({ town: '城关镇' }),
    });
    expect(r.idempotentReplay).toBe(false);
    expect(dbPool._state.activities[0].submitter_dept).toBeTruthy();
    expect(dbPool._state.activities[0].town).toBe('城关镇');
  });
});

describe('WP-C 业务员工 subjectEmployeeId 校验与快照真实性', () => {
  test('员工不存在（admin 与普通角色）或已软删（普通角色）均拒绝，零写入', async () => {
    const dbPool = createFakeDbPool();

    await expect(
      createActivityWithOutbox({
        dbPool,
        actor: makeActor(1),
        input: validInput({ activityKind: 'onboarding', subjectEmployeeId: 99999 }),
      })
    ).rejects.toMatchObject({ httpStatus: 404, errorCode: 'SUBJECT_EMPLOYEE_NOT_FOUND' });

    await expect(
      createActivityWithOutbox({
        dbPool,
        actor: makeActor(2),
        input: validInput({ activityKind: 'onboarding', town: '城关镇', subjectEmployeeId: 99999 }),
      })
    ).rejects.toMatchObject({ httpStatus: 404, errorCode: 'SUBJECT_EMPLOYEE_NOT_FOUND' });

    await expect(
      createActivityWithOutbox({
        dbPool,
        actor: makeActor(2),
        input: validInput({ activityKind: 'onboarding', town: '城关镇', subjectEmployeeId: 102 }),
      })
    ).rejects.toMatchObject({ httpStatus: 404, errorCode: 'SUBJECT_EMPLOYEE_NOT_FOUND' });

    expectCleanDb(dbPool);
  });

  test('普通角色 onboarding 本乡镇员工成功、跨乡镇替人提交 403；admin 代管跨乡镇豁免但快照仍取 DB', async () => {
    const dbPool = createFakeDbPool();

    const ok = await createActivityWithOutbox({
      dbPool,
      actor: makeActor(2),
      input: validInput({
        activityKind: 'onboarding',
        town: '城关镇',
        subjectEmployeeId: 100,
        subjectCodeSnapshot: 'WRONG',
        subjectNameSnapshot: '李四',
      }),
    });
    expect(ok.recordNo.startsWith('TO')).toBe(true);
    const rowOk = dbPool._state.activities[0];
    expect(rowOk.subject_code_snapshot).toBe('0001');
    expect(rowOk.subject_name_snapshot).toBe('张三');

    await expect(
      createActivityWithOutbox({
        dbPool,
        actor: makeActor(2),
        input: validInput({
          activityKind: 'onboarding',
          town: '城关镇',
          subjectEmployeeId: 101, // 河东乡员工
        }),
      })
    ).rejects.toMatchObject({ httpStatus: 403, errorCode: 'TOWN_SCOPE_FORBIDDEN' });

    const adminCross = await createActivityWithOutbox({
      dbPool,
      actor: makeActor(1),
      input: validInput({
        activityKind: 'onboarding',
        town: '城关镇',
        subjectEmployeeId: 101,
      }),
    });
    expect(adminCross.idempotentReplay).toBe(false);
    expect(dbPool._state.activities).toHaveLength(2);
    const rowAdmin = dbPool._state.activities[1];
    expect(rowAdmin.subject_code_snapshot).toBe('0002');
    expect(rowAdmin.subject_name_snapshot).toBe('李四');
    expect(dbPool._state.outbox).toHaveLength(2);
  });
});

describe('WP-C 幂等归属安全、并发防双写与 Outbox 载荷', () => {
  test('同用户幂等重放只生成 1 条正式记录、1 条 Outbox、绑附件 1 次，Outbox payload 为非空摘要', async () => {
    const dbPool = createFakeDbPool();
    dbPool._state.attachments.push(
      { id: 11, uploader_user_id: 2, status: 'staging', biz_type: null, biz_id: null, slot: 'scene' },
      { id: 12, uploader_user_id: 2, status: 'staging', biz_type: null, biz_id: null, slot: 'sign' }
    );
    const actor = makeActor(2);
    const input = validInput({
      clientRequestId: 'req-same-user-001',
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

    const outbox = dbPool._state.outbox[0];
    expect(outbox.payload).toEqual({
      aggregateType: 'activity',
      bizUuid: dbPool._state.activities[0].biz_uuid,
      recordNo: dbPool._state.activities[0].record_no,
      activityKind: 'daily_training',
      syncRevision: 1,
    });
    expect(outbox.aggregate_type).toBe('activity');
    expect(outbox.aggregate_id).toBe(Number(r1.id));
    expectAllClientsReleased(dbPool);
  });

  test('同用户 5 路并发相同 clientRequestId：仅 1 次真实写入，其余幂等命中', async () => {
    const dbPool = createFakeDbPool();
    dbPool._state.attachments.push({
      id: 31,
      uploader_user_id: 2,
      status: 'staging',
      biz_type: null,
      biz_id: null,
      slot: 'scene',
    });
    const actor = makeActor(2);
    const input = validInput({ clientRequestId: 'req-concurrent-same', attachments: [31] });

    const results = await Promise.all(
      Array.from({ length: 5 }, () => createActivityWithOutbox({ dbPool, actor, input }))
    );
    const fresh = results.filter((r) => !r.idempotentReplay);
    const replays = results.filter((r) => r.idempotentReplay);
    expect(fresh).toHaveLength(1);
    expect(replays).toHaveLength(4);
    for (const r of results) {
      expect(r.id).toBe(fresh[0].id);
      expect(r.bizUuid).toBe(fresh[0].bizUuid);
    }
    expect(dbPool._state.activities).toHaveLength(1);
    expect(dbPool._state.outbox).toHaveLength(1);
    expect(bindAttachments).toHaveBeenCalledTimes(1);

    const log = dbPool._state.sqlLog;
    const firstLockIdx = log.findIndex((l) =>
      l.params[0] === 'client_request:req-concurrent-same'
    );
    const firstExistingIdx = log.findIndex((l) =>
      l.sql.includes('FROM public.training_activity_records WHERE client_request_id = $1')
    );
    expect(firstLockIdx).toBeGreaterThan(-1);
    expect(firstLockIdx).toBeLessThan(firstExistingIdx);
    expectAllClientsReleased(dbPool);
  });

  test('跨用户幂等键冲突（事务内预查命中）返回 409 且不泄露他人记录 id/bizUuid/recordNo', async () => {
    const dbPool = createFakeDbPool();
    dbPool._state.attachments.push({
      id: 41,
      uploader_user_id: 1,
      status: 'staging',
      biz_type: null,
      biz_id: null,
      slot: 'scene',
    });
    const owner = makeActor(1);
    const thief = makeActor(2);
    const reqId = 'req-cross-user-idem';

    const ownerRes = await createActivityWithOutbox({
      dbPool,
      actor: owner,
      input: validInput({ clientRequestId: reqId, town: '城关镇', attachments: [41] }),
    });
    expect(ownerRes.idempotentReplay).toBe(false);
    const victimRow = dbPool._state.activities[0];
    expect(bindAttachments).toHaveBeenCalledTimes(1);

    let caught = null;
    try {
      await createActivityWithOutbox({
        dbPool,
        actor: thief,
        input: validInput({
          clientRequestId: reqId,
          town: '城关镇', // thief 本乡镇，隔离变量确保只因幂等归属被拒
          attachments: [41],
        }),
      });
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(ContractError);
    expectNoVictimLeak(caught, victimRow);
    // 也确保响应式字段不泄露字符串形式的主键
    expect(caught.message).not.toContain(String(victimRow.id));

    expect(dbPool._state.activities).toHaveLength(1);
    expect(dbPool._state.outbox).toHaveLength(1);
    expect(bindAttachments).toHaveBeenCalledTimes(1);
    expectAllClientsReleased(dbPool);
  });

  test('23505 兜底重查分支：跨用户抛 409 不泄露；同用户返回幂等；record_no 23505 不误判为幂等', async () => {
    const dbPool = createFakeDbPool();
    const userA = makeActor(1);

    const reqCross = 'req-23505-cross';
    await createActivityWithOutbox({
      dbPool,
      actor: userA,
      input: validInput({ clientRequestId: reqCross, town: '城关镇' }),
    });
    const victimRow = dbPool._state.activities[0];

    // 模拟并发已提交但事务内 SELECT 未读到 -> INSERT 撞 23505 -> ROLLBACK 后 pool 重查
    dbPool._state.skipSelectForClientRequestId.set(reqCross, 1);
    let crossErr = null;
    try {
      await createActivityWithOutbox({
        dbPool,
        actor: makeActor(3), // 河东乡主管，确保通过自身 town 校验后在 INSERT 撞 23505
        input: validInput({ clientRequestId: reqCross, town: '河东乡' }),
      });
    } catch (err) {
      crossErr = err;
    }
    expect(crossErr).toBeInstanceOf(ContractError);
    expectNoVictimLeak(crossErr, victimRow);
    expect(dbPool._state.activities).toHaveLength(1);
    expect(dbPool._state.outbox).toHaveLength(1);

    // 同用户撞 23505 后重查 -> 正常幂等成功
    dbPool._state.skipSelectForClientRequestId.set(reqCross, 1);
    const replaySame = await createActivityWithOutbox({
      dbPool,
      actor: userA,
      input: validInput({ clientRequestId: reqCross, town: '城关镇' }), // 同内容幂等重放直接返回原记录（不同内容 409 由 fix01 单测覆盖）
    });
    expect(replaySame.idempotentReplay).toBe(true);
    expect(replaySame.id).toBe(String(victimRow.id));
    expect(dbPool._state.activities).toHaveLength(1);
    expect(dbPool._state.outbox).toHaveLength(1);

    // 非 client_request_id 的 23505（record_no 冲突）不能按幂等返回已有记录
    dbPool._state.injectInsertError = (() => {
      const e = new Error('duplicate key value violates unique constraint "training_activity_records_record_no_key"');
      e.code = '23505';
      e.constraint = 'training_activity_records_record_no_key';
      return e;
    })();
    await expect(
      createActivityWithOutbox({
        dbPool,
        actor: userA,
        input: validInput({ clientRequestId: crypto.randomUUID(), town: '城关镇' }),
      })
    ).rejects.toMatchObject({ code: '23505', constraint: 'training_activity_records_record_no_key' });
    expect(dbPool._state.activities).toHaveLength(1);
    expect(dbPool._state.outbox).toHaveLength(1);
    expectAllClientsReleased(dbPool);
  });

  test('跨用户并发争抢同一 clientRequestId：恰一人成功，另一人 409', async () => {
    const dbPool = createFakeDbPool();
    const reqId = 'req-concurrent-cross';
    const [ra, rb] = await Promise.allSettled([
      createActivityWithOutbox({
        dbPool,
        actor: makeActor(1),
        input: validInput({ clientRequestId: reqId, town: '城关镇' }),
      }),
      createActivityWithOutbox({
        dbPool,
        actor: makeActor(3),
        input: validInput({ clientRequestId: reqId, town: '河东乡' }),
      }),
    ]);
    const fulfilled = [ra, rb].filter((r) => r.status === 'fulfilled');
    const rejected = [ra, rb].filter((r) => r.status === 'rejected');
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect(rejected[0].reason).toMatchObject({
      httpStatus: 409,
      errorCode: 'CLIENT_REQUEST_ID_CONFLICT',
    });
    expect(dbPool._state.activities).toHaveLength(1);
    expect(dbPool._state.outbox).toHaveLength(1);
    expectAllClientsReleased(dbPool);
  });
});

describe('WP-C 同事务原子性：附件绑定或 Outbox 失败全部回滚', () => {
  test('附件跨用户绑定拒绝（前一条已绑、后一条越权抛错）：业务行、Outbox 回滚为 0，已绑附件也回滚 staging', async () => {
    const dbPool = createFakeDbPool();
    dbPool._state.attachments.push(
      { id: 51, uploader_user_id: 2, status: 'staging', biz_type: null, biz_id: null, slot: 'scene' },
      { id: 52, uploader_user_id: 1, status: 'staging', biz_type: null, biz_id: null, slot: 'scene' }
    );
    const inputB = validInput({
      clientRequestId: 'req-attach-rollback-cross',
      town: '城关镇',
      attachments: { scene: [51, 52] },
    });

    await expect(
      createActivityWithOutbox({ dbPool, actor: makeActor(2), input: inputB })
    ).rejects.toMatchObject({ httpStatus: 403, errorCode: 'ATTACHMENT_FORBIDDEN' });

    expectCleanDb(dbPool);
    expect(dbPool._state.attachments.find((a) => a.id === 51)).toMatchObject({
      status: 'staging',
      biz_id: null,
    });
    expect(dbPool._state.attachments.find((a) => a.id === 52)).toMatchObject({
      status: 'staging',
      biz_id: null,
    });
    expectAllClientsReleased(dbPool);

    // 原请求标识在回滚后未被占用：本人用自己附件换 clientRequestId 正常、或同键去掉越权附件可正常提交
    const retry = await createActivityWithOutbox({
      dbPool,
      actor: makeActor(2),
      input: validInput({
        clientRequestId: 'req-attach-rollback-cross',
        town: '城关镇',
        attachments: { scene: [51] },
      }),
    });
    expect(retry.idempotentReplay).toBe(false);
    expect(dbPool._state.activities).toHaveLength(1);
    expect(dbPool._state.outbox).toHaveLength(1);
    expect(dbPool._state.attachments.find((a) => a.id === 51).status).toBe('bound');
  });

  test('bindAttachments mock 直接抛 ATTACHMENT_FORBIDDEN 时整事务回滚业务行与 Outbox 为 0', async () => {
    const dbPool = createFakeDbPool();
    bindAttachments.mockRejectedValueOnce(
      new ContractError(403, 'ATTACHMENT_FORBIDDEN', '不能绑定他人上传的附件')
    );
    await expect(
      createActivityWithOutbox({
        dbPool,
        actor: makeActor(2),
        input: validInput({ attachmentIds: [901, 902] }),
      })
    ).rejects.toMatchObject({ httpStatus: 403, errorCode: 'ATTACHMENT_FORBIDDEN' });
    expectCleanDb(dbPool);
    expectAllClientsReleased(dbPool);
  });

  test('Outbox 入队异常时，业务行与已执行附件绑定同事务回滚', async () => {
    const dbPool = createFakeDbPool();
    dbPool._state.attachments.push({
      id: 61,
      uploader_user_id: 2,
      status: 'staging',
      biz_type: null,
      biz_id: null,
      slot: 'scene',
    });
    dbPool._state.failNextOutboxInsert = true;

    await expect(
      createActivityWithOutbox({
        dbPool,
        actor: makeActor(2),
        input: validInput({ attachments: [61] }),
      })
    ).rejects.toThrow('模拟 Outbox 写入故障');

    expectCleanDb(dbPool);
    expect(dbPool._state.attachments[0].status).toBe('staging');
    expectAllClientsReleased(dbPool);
  });
});

describe('WP-C 五类活动合法提交与权限边界', () => {
  const fiveKinds = [
    'daily_training',
    'monthly_training',
    'weekly_meeting',
    'driver_three_check',
    'onboarding',
  ];

  test('管理员可提交五类活动（含指定乡镇与代管入职），编号/Outbox 摘要正确', async () => {
    const dbPool = createFakeDbPool();
    const admin = makeActor(1);
    for (const kind of fiveKinds) {
      const extra = { activityKind: kind, town: '城关镇' };
      if (kind === 'weekly_meeting') {
        extra.weekStart = '2026-12-21';
        extra.weekEnd = '2026-12-27';
      }
      if (kind === 'onboarding') extra.subjectEmployeeId = 100;
      const r = await createActivityWithOutbox({
        dbPool,
        actor: admin,
        input: validInput(extra),
      });
      expect(r.idempotentReplay).toBe(false);
      expect(r.outboxEnqueued).toBe(true);
      expect(r.recordNo.startsWith(kind === 'onboarding' ? 'TO' : 'TR')).toBe(true);
    }
    expect(dbPool._state.activities).toHaveLength(5);
    expect(dbPool._state.outbox).toHaveLength(5);
    for (const ob of dbPool._state.outbox) {
      const biz = dbPool._state.activities.find((a) => Number(a.id) === ob.aggregate_id);
      expect(biz).toBeTruthy();
      expect(ob.payload).toEqual({
        aggregateType: 'activity',
        bizUuid: biz.biz_uuid,
        recordNo: biz.record_no,
        activityKind: biz.activity_kind,
        syncRevision: Number(biz.sync_revision),
      });
    }
  });

  test('各非全局角色（township_manager/manager/production）本乡镇提交五类活动合法；权限不足 403', async () => {
    const dbPool = createFakeDbPool();

    // township_manager（user 2）本乡镇五类全通
    for (const kind of fiveKinds) {
      const extra = { activityKind: kind, town: '城关镇' };
      if (kind === 'weekly_meeting') {
        extra.weekStart = '2026-12-07';
        extra.weekEnd = '2026-12-13';
      }
      if (kind === 'onboarding') extra.subjectEmployeeId = 100; // 同镇员工
      const r = await createActivityWithOutbox({
        dbPool,
        actor: makeActor(2),
        input: validInput(extra),
      });
      expect(r.idempotentReplay).toBe(false);
    }

    // manager（user 4）本乡镇省略 town 自动推导
    for (const kind of fiveKinds) {
      const extra = { activityKind: kind, town: undefined };
      if (kind === 'weekly_meeting') {
        extra.weekStart = '2026-12-07';
        extra.weekEnd = '2026-12-13';
      }
      if (kind === 'onboarding') extra.subjectEmployeeId = 100; // 城关镇员工，与 serverTown 一致
      await createActivityWithOutbox({ dbPool, actor: makeActor(4), input: validInput(extra) });
    }

    // production（user 5）显式授予对应权限时本乡镇可提交；默认无 submit-town 时 daily_training 拒绝 403
    await createActivityWithOutbox({
      dbPool,
      actor: makeActor(5),
      input: validInput({ activityKind: 'monthly_training', town: '城关镇' }),
    });
    for (const kind of ['daily_training', 'weekly_meeting', 'driver_three_check', 'onboarding']) {
      await createActivityWithOutbox({
        dbPool,
        actor: makeActor(5), // makeActor 默认给齐两种权限
        input: validInput({
          activityKind: kind,
          town: '城关镇',
          ...(kind === 'weekly_meeting' ? { weekStart: '2026-12-07', weekEnd: '2026-12-13' } : {}),
          ...(kind === 'onboarding' ? { subjectEmployeeId: 100 } : {}),
        }),
      });
    }
    await expect(
      createActivityWithOutbox({
        dbPool,
        actor: makeActor(5, { permissions: ['hse:mobile:activity:submit-monthly'] }),
        input: validInput({ activityKind: 'daily_training', town: '城关镇' }),
      })
    ).rejects.toMatchObject({ httpStatus: 403, errorCode: 'FORBIDDEN' });

    const beforeCount = dbPool._state.activities.length;
    expect(beforeCount).toBe(15);
    for (const row of dbPool._state.activities) {
      expect(['城关镇']).toContain(row.town);
      expect(row.town).not.toBe('河东乡');
    }
    expect(dbPool._state.outbox).toHaveLength(beforeCount);
  });
});

describe('WP-C mobileV1Activities 路由层：状态码透传、201 结构与权限', () => {
  function buildApp({ dbPool, user, actor }) {
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      if (user) req.user = user;
      if (actor) req.actor = actor;
      next();
    });
    app.use('/api/mobile/v1/activities', createMobileV1ActivitiesRouter({ dbPool }));
    return app;
  }

  test('普通用户伪造 town/dept/提交人均透传 HTTP 403 与业务 errorCode', async () => {
    const dbPool = createFakeDbPool();
    const user = { id: 2, username: 'town_a_mgr', role: 'township_manager' };
    const actor = { ...makeActor(2) };
    delete actor.permissions; // 路由层应按 req.user.role 重新计算权限
    const app = buildApp({ dbPool, user, actor });

    const forgedTown = await request(app)
      .post('/api/mobile/v1/activities')
      .send(validInput({ town: '河东乡' }));
    expect(forgedTown.status).toBe(403);
    expect(forgedTown.body.errorCode).toBe('TOWN_SCOPE_FORBIDDEN');

    const forgedDept = await request(app)
      .post('/api/mobile/v1/activities')
      .send(validInput({ town: '城关镇', submitterDept: '安环管理部' }));
    expect(forgedDept.status).toBe(403);
    expect(forgedDept.body.errorCode).toBe('SUBMITTER_DEPT_FORBIDDEN');

    const forgedUser = await request(app)
      .post('/api/mobile/v1/activities')
      .send(validInput({ town: '城关镇', submitterUserId: 1 }));
    expect(forgedUser.status).toBe(403);
    expect(forgedUser.body.errorCode).toBe('FORGED_SUBMITTER_IDENTITY');

    const forgedEmployee = await request(app)
      .post('/api/mobile/v1/activities')
      .send(validInput({ town: '城关镇', employeeId: 100 }));
    expect(forgedEmployee.status).toBe(403);
    expect(forgedEmployee.body.errorCode).toBe('FORGED_SUBMITTER_IDENTITY');

    expectCleanDb(dbPool);
  });

  test('跨用户幂等冲突路由返回 HTTP 409，响应体不含他人记录标识；本人重放 201 且 idempotentReplay=true', async () => {
    const dbPool = createFakeDbPool();
    const appA = buildApp({
      dbPool,
      user: { id: 1, username: 'admin', role: 'admin' },
      actor: { ...makeActor(1) },
    });
    const reqId = 'req-route-cross-409';

    const first = await request(appA)
      .post('/api/mobile/v1/activities')
      .send(validInput({ clientRequestId: reqId, town: '城关镇' }));
    expect(first.status).toBe(201);
    expect(first.body.success).toBe(true);
    expect(first.body.data.idempotentReplay).toBe(false);
    expect(first.body.data.recordNo).toBeTruthy();

    const replay = await request(appA)
      .post('/api/mobile/v1/activities')
      .send(validInput({ clientRequestId: reqId, town: '城关镇' }));
    expect(replay.status).toBe(201);
    expect(replay.body.data.idempotentReplay).toBe(true);
    expect(replay.body.data.id).toBe(first.body.data.id);

    const appB = buildApp({
      dbPool,
      user: { id: 3, username: 'town_b_mgr', role: 'township_manager' },
      actor: { ...makeActor(3) },
    });
    const conflict = await request(appB)
      .post('/api/mobile/v1/activities')
      .send(validInput({ clientRequestId: reqId, town: '河东乡' }));
    expect(conflict.status).toBe(409);
    expect(conflict.body.success).toBe(false);
    expect(conflict.body.errorCode).toBe('CLIENT_REQUEST_ID_CONFLICT');
    const rawBody = JSON.stringify(conflict.body);
    expect(rawBody).not.toContain(first.body.data.bizUuid);
    expect(rawBody).not.toContain(first.body.data.recordNo);
    expect(rawBody).not.toContain(`"id":"${first.body.data.id}"`);

    expect(dbPool._state.activities).toHaveLength(1);
    expect(dbPool._state.outbox).toHaveLength(1);
  });

  test('路由强制使用 req.user.role（服务端角色），viewer 无权限 403，req.actor.role 被污染也不提权', async () => {
    const dbPool = createFakeDbPool();
    const viewerApp = buildApp({
      dbPool,
      user: { id: 7, username: 'v', role: 'viewer' },
      actor: { userId: 7, employeeId: 206, employeeName: '吴经理', role: 'viewer' },
    });
    const viewerRes = await request(viewerApp)
      .post('/api/mobile/v1/activities')
      .send(validInput({ town: '城关镇' }));
    expect(viewerRes.status).toBe(403);
    expect(viewerRes.body.errorCode).toBe('FORBIDDEN');

    const pollutedApp = buildApp({
      dbPool,
      user: { id: 2, username: 'town_a_mgr', role: 'township_manager' },
      actor: { ...makeActor(2), role: 'admin' },
    });
    const pollutedRes = await request(pollutedApp)
      .post('/api/mobile/v1/activities')
      .send(validInput({ town: '河东乡' }));
    expect(pollutedRes.status).toBe(403);
    expect(pollutedRes.body.errorCode).toBe('TOWN_SCOPE_FORBIDDEN');

    expectCleanDb(dbPool);
  });
});
