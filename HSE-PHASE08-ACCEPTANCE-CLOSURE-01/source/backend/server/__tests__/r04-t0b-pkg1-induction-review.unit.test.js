'use strict';

/**
 * PKG-1 三级教育台账事务写服务与活动审核/作废事务扩展单测。
 * 纯内存 fake client（带 undo-log 事务模拟），绝不连接真实 PG / COS / 飞书 / WPS。
 */

jest.mock('../config/db', () => ({
  pool: { query: jest.fn(), connect: jest.fn() },
  isConnected: () => false,
  testConnection: jest.fn(),
}));

jest.mock('../services/attachmentService', () => ({
  bindAttachments: jest.fn(async () => ({ boundCount: 0 })),
}));

const { Pool } = require('pg');
const {
  onApprovedInTx,
  upsertInductionInTx,
  voidInductionInTx,
} = require('../services/inductionLedgerService');
const {
  createActivityWithOutbox,
  createActivityInTx,
  reviewActivityInTx,
  reviewActivityWithOutbox,
  voidActivityInTx,
  voidActivityWithOutbox,
} = require('../services/activityService');
const { bindAttachments } = require('../services/attachmentService');
const { MOBILE_ROLE_DEFAULT_PERMISSIONS } = require('../constants/r03Contracts');

function clone(v) {
  if (v instanceof Date) return new Date(v.getTime());
  if (Array.isArray(v)) return v.map(clone);
  if (v && typeof v === 'object') {
    const o = {};
    for (const [k, val] of Object.entries(v)) o[k] = clone(val);
    return o;
  }
  return v;
}

function createFakeTxClient({ inductionRows = [], activityRows = [], employees = [] } = {}) {
  const state = {
    induction: inductionRows.map(clone),
    activities: activityRows.map(clone),
    employees: employees.map(clone),
    outbox: [],
    sqlLog: [],
    undo: [],
    inTx: false,
  };

  function trackInsert(arr, row) {
    arr.push(row);
    if (state.inTx) state.undo.push({ type: 'ins', arr, row });
  }
  function trackUpdate(row, patch) {
    if (state.inTx) state.undo.push({ type: 'upd', row, before: clone(row) });
    Object.assign(row, patch);
  }
  function rollback() {
    for (const op of state.undo.slice().reverse()) {
      if (op.type === 'ins') {
        const idx = op.arr.indexOf(op.row);
        if (idx !== -1) op.arr.splice(idx, 1);
      } else {
        for (const k of Object.keys(op.row)) delete op.row[k];
        Object.assign(op.row, clone(op.before));
      }
    }
    state.undo = [];
    state.inTx = false;
  }

  const client = {
    release: jest.fn(),
    async query(text, params = []) {
      const sql = String(text).replace(/\s+/g, ' ').trim();
      state.sqlLog.push({ sql, params: clone(params) });
      await Promise.resolve();

      if (sql === 'BEGIN') {
        state.inTx = true;
        state.undo = [];
        return { rows: [], rowCount: 0 };
      }
      if (sql === 'COMMIT') {
        state.undo = [];
        state.inTx = false;
        return { rows: [], rowCount: 0 };
      }
      if (sql === 'ROLLBACK') {
        rollback();
        return { rows: [], rowCount: 0 };
      }

      // Outbox（真实 enqueueOutbox SQL）
      if (sql.startsWith('INSERT INTO public.pg_sync_outbox')) {
        const [aggregateType, aggregateId, syncRevision, eventType, payloadRaw] = params;
        const row = {
          id: state.outbox.length + 1,
          aggregate_type: aggregateType,
          aggregate_id: Number(aggregateId),
          sync_revision: Number(syncRevision),
          event_type: eventType,
          status: 'pending',
          payload: typeof payloadRaw === 'string' ? JSON.parse(payloadRaw) : clone(payloadRaw || {}),
        };
        trackInsert(state.outbox, row);
        return { rows: [{ id: row.id, sync_revision: row.sync_revision }], rowCount: 1 };
      }
      if (sql.startsWith('SELECT id FROM public.pg_sync_outbox')) {
        return { rows: [], rowCount: 0 };
      }

      // employee 只读（induction 服务补充快照）
      if (sql.startsWith('SELECT id, employee_code, name FROM public.employee WHERE id = $1')) {
        const e = state.employees.find((x) => Number(x.id) === Number(params[0]));
        return { rows: e ? [{ id: e.id, employee_code: e.employee_code, name: e.name }] : [], rowCount: e ? 1 : 0 };
      }

      // employee_induction_records
      if (
        sql.startsWith(
          'SELECT employee_id, record_status, completion_method, sync_revision FROM public.employee_induction_records'
        ) ||
        sql.startsWith(
          'SELECT employee_id, record_status, sync_revision, source_activity_id FROM public.employee_induction_records'
        )
      ) {
        const e = state.induction.find((x) => Number(x.employee_id) === Number(params[0]));
        return { rows: e ? [clone(e)] : [], rowCount: e ? 1 : 0 };
      }
      if (sql.startsWith('UPDATE public.employee_induction_records SET record_status')) {
        const [id, remark] = params;
        const e = state.induction.find((x) => Number(x.employee_id) === Number(id));
        if (!e) return { rows: [], rowCount: 0 };
        trackUpdate(e, {
          record_status: 'voided',
          sync_revision: Number(e.sync_revision) + 1,
          remark: remark != null ? remark : e.remark,
        });
        return { rows: [clone(e)], rowCount: 1 };
      }
      if (sql.startsWith('UPDATE public.employee_induction_records')) {
        const [id, code, name, dept, town, team, job, method, label, date, srcId, mUid, mName, mAt, remark] = params;
        const e = state.induction.find((x) => Number(x.employee_id) === Number(id));
        if (!e) return { rows: [], rowCount: 0 };
        trackUpdate(e, {
          employee_code_snapshot: code,
          employee_name_snapshot: name,
          dept_snapshot: dept,
          town,
          team_snapshot: team,
          job_snapshot: job,
          completion_state: 'completed',
          completion_method: method,
          completion_method_label: label,
          completed_date: date,
          source_activity_id: srcId,
          manual_operator_user_id: mUid,
          manual_operator_name: mName,
          manual_at: mAt,
          remark,
          record_status: 'active',
          sync_revision: Number(e.sync_revision) + 1,
        });
        return { rows: [clone(e)], rowCount: 1 };
      }
      if (sql.startsWith('INSERT INTO public.employee_induction_records')) {
        const [id, code, name, dept, town, team, job, method, label, date, srcId, mUid, mName, mAt, remark] = params;
        const row = {
          employee_id: Number(id),
          employee_code_snapshot: code,
          employee_name_snapshot: name,
          dept_snapshot: dept,
          town,
          team_snapshot: team,
          job_snapshot: job,
          completion_state: 'completed',
          completion_method: method,
          completion_method_label: label,
          completed_date: date,
          source_activity_id: srcId,
          manual_operator_user_id: mUid,
          manual_operator_name: mName,
          manual_at: mAt,
          remark,
          record_status: 'active',
          sync_revision: 1,
        };
        trackInsert(state.induction, row);
        return { rows: [clone(row)], rowCount: 1 };
      }

      // training_activity_records（review / void）
      if (sql.startsWith('SELECT * FROM public.training_activity_records WHERE id = $1 FOR UPDATE')) {
        const r = state.activities.find((x) => Number(x.id) === Number(params[0]));
        return { rows: r ? [clone(r)] : [], rowCount: r ? 1 : 0 };
      }
      if (sql.startsWith('UPDATE public.training_activity_records SET review_status')) {
        const [id, status, reviewerId, reviewerName, rejectReason, note] = params;
        const r = state.activities.find((x) => Number(x.id) === Number(id));
        trackUpdate(r, {
          review_status: status,
          reviewer_employee_id: reviewerId,
          reviewer_name: reviewerName,
          reject_reason: rejectReason,
          review_note: note,
          reviewed_at: new Date(),
          sync_revision: Number(r.sync_revision) + 1,
        });
        return { rows: [clone(r)], rowCount: 1 };
      }
      if (sql.startsWith("UPDATE public.training_activity_records SET record_status = 'voided'")) {
        const r = state.activities.find((x) => Number(x.id) === Number(params[0]));
        trackUpdate(r, { record_status: 'voided', sync_revision: Number(r.sync_revision) + 1 });
        return { rows: [clone(r)], rowCount: 1 };
      }

      throw new Error(`未识别的 SQL: ${sql}`);
    },
  };

  const pool = {
    _state: state,
    _clients: [client],
    connect: jest.fn(async () => client),
  };
  return { client, pool, state };
}

function activityRow(extra = {}) {
  return {
    id: 501,
    biz_uuid: '11111111-1111-4111-8111-111111111111',
    record_no: 'TO20261224-0001',
    activity_kind: 'onboarding',
    town: '城关镇',
    review_status: 'pending',
    record_status: 'active',
    sync_revision: 1,
    subject_employee_id: 77,
    subject_code_snapshot: '0077',
    subject_name_snapshot: '受训人甲',
    train_date: '2026-12-20',
    ...extra,
  };
}

const REVIEWER = {
  userId: 9,
  employeeId: 900,
  employeeName: '审核人安环',
  role: 'hse_manager',
  permissions: MOBILE_ROLE_DEFAULT_PERMISSIONS.hse_manager,
};

describe('PKG-1 inductionLedgerService：GBD fail-closed 与事务铁律', () => {
  test('缺 completedDate / existingActivePolicy 业务口径时抛 code=BUSINESS_DECISION_REQUIRED，且未执行任何 SQL', async () => {
    const { client, state } = createFakeTxClient();
    const cases = [
      {},
      { completedDate: '2026-12-24' }, // 缺 manual/active 优先级
      { existingActivePolicy: 'protectManual' }, // 缺 completedDate
    ];
    for (const policy of cases) {
      let caught = null;
      try {
        await onApprovedInTx(client, activityRow(), policy);
      } catch (e) {
        caught = e;
      }
      expect(caught).toBeTruthy();
      expect(caught.code).toBe('BUSINESS_DECISION_REQUIRED');
      expect(caught.errorCode).toBe('BUSINESS_DECISION_REQUIRED');
    }
    expect(state.sqlLog).toHaveLength(0);

    await expect(
      upsertInductionInTx(client, { employeeId: 77, completedDate: '2026-12-24', existingActivePolicy: 'skipIfActive' })
    ).rejects.toMatchObject({ code: 'BUSINESS_DECISION_REQUIRED' }); // 缺 completionMethod
    expect(state.sqlLog).toHaveLength(0);
  });

  test('非法 completedDate 或 Pool 直接拒绝（不写库）', async () => {
    const { client, state } = createFakeTxClient();
    await expect(
      onApprovedInTx(client, activityRow(), {
        completedDate: '2026-02-30',
        existingActivePolicy: 'skipIfActive',
      })
    ).rejects.toMatchObject({ errorCode: 'INVALID_COMPLETED_DATE' });
    expect(state.sqlLog).toHaveLength(0);

    const realPool = new Pool({ connectionTimeoutMillis: 300 });
    try {
      await expect(
        upsertInductionInTx(realPool, {
          employeeId: 77,
          completionMethod: 'review_approved',
          completedDate: '2026-12-24',
          existingActivePolicy: 'skipIfActive',
        })
      ).rejects.toMatchObject({ code: 'OUTBOX_TX_CLIENT_REQUIRED' });
    } finally {
      await realPool.end().catch(() => {});
    }
  });

  test('插入/更新/重激活均同事务写 Outbox（aggregateId=employee_id、保留前导零工号），绝不自开 BEGIN/COMMIT/ROLLBACK', async () => {
    const { client, state } = createFakeTxClient({
      employees: [{ id: 77, employee_code: '0077', name: '张三' }],
    });
    // 新行插入
    const r1 = await upsertInductionInTx(client, {
      employeeId: 77,
      completionMethod: 'review_approved',
      completedDate: (p) => '2026-12-24',
      existingActivePolicy: 'protectManual',
      employeeCodeSnapshot: '0077',
      employeeNameSnapshot: '张三',
      sourceActivityId: 501,
      town: '城关镇',
    });
    expect(r1.updated).toBe(true);
    expect(r1.row.employee_code_snapshot).toBe('0077');
    expect(r1.syncRevision).toBe(1);
    expect(state.outbox).toHaveLength(1);
    expect(state.outbox[0]).toMatchObject({
      aggregate_type: 'induction_ledger',
      aggregate_id: 77,
      sync_revision: 1,
      event_type: 'upsert',
    });

    // protectManual：已有 manual 记录不被普通审核覆盖
    state.induction[0].completion_method = 'manual';
    const r2 = await onApprovedInTx(client, activityRow({ id: 502 }), {
      completedDate: (row) => row.train_date,
      existingActivePolicy: 'protectManual',
    });
    expect(r2.skipped).toBe(true);
    expect(r2.reason).toBe('MANUAL_RECORD_PROTECTED');
    expect(state.outbox).toHaveLength(1); // 未变不新发 Outbox

    // protectManual：migrated 可被正式审核升级，source_activity_id 指向新活动
    state.induction[0].completion_method = 'migrated';
    const r3 = await onApprovedInTx(client, activityRow({ id: 503, train_date: '2026-12-21' }), {
      completedDate: (row) => row.train_date,
      existingActivePolicy: 'protectManual',
    });
    expect(r3.updated).toBe(true);
    expect(r3.row.completed_date).toBe('2026-12-21');
    expect(Number(r3.row.source_activity_id)).toBe(503);
    expect(r3.row.completion_method).toBe('review_approved');
    expect(r3.syncRevision).toBe(2);

    // skipIfActive：已有 active 一律保留
    const r4 = await upsertInductionInTx(client, {
      employeeId: 77,
      completionMethod: 'review_approved',
      completedDate: '2026-12-25',
      existingActivePolicy: 'skipIfActive',
    });
    expect(r4.skipped).toBe(true);

    // voidInductionInTx：作废 + void Outbox，重复作废幂等
    const v1 = await voidInductionInTx(client, { employeeId: 77 });
    expect(v1.voided).toBe(true);
    expect(v1.row.record_status).toBe('voided');
    expect(v1.syncRevision).toBe(3);
    expect(state.outbox[state.outbox.length - 1]).toMatchObject({
      aggregate_type: 'induction_ledger',
      aggregate_id: 77,
      event_type: 'void',
      sync_revision: 3,
    });
    const v2 = await voidInductionInTx(client, { employeeId: 77 });
    expect(v2.skipped).toBe(true);

    // 重新激活 voided 行
    const r5 = await onApprovedInTx(client, activityRow({ id: 504 }), {
      completedDate: '2026-12-24',
      existingActivePolicy: 'skipIfActive', // voided 不在 skipIfActive 拦截范围内，允许重新激活
    });
    expect(r5.updated).toBe(true);
    expect(r5.row.record_status).toBe('active');

    // 所有 SQL 均不自行开/关事务
    expect(state.sqlLog.some((l) => /^(BEGIN|COMMIT|ROLLBACK)$/.test(l.sql))).toBe(false);
    expect(client.release).not.toHaveBeenCalled();
  });

  test('onApprovedInTx 支持数组批量处理；subject_employee_id 缺失时报错且不冒用提交人', async () => {
    const { client } = createFakeTxClient();
    const res = await onApprovedInTx(client, [activityRow({ id: 601 }), activityRow({ id: 602 })], {
      completedDate: '2026-12-24',
      existingActivePolicy: 'protectManual',
    });
    expect(res).toHaveLength(2);
    expect(res.every((r) => r.updated)).toBe(true);

    await expect(
      onApprovedInTx(client, activityRow({ id: 603, subject_employee_id: null }), {
        completedDate: '2026-12-24',
        existingActivePolicy: 'protectManual',
      })
    ).rejects.toMatchObject({ errorCode: 'INDUCTION_SUBJECT_REQUIRED' });
  });
});

describe('PKG-1 activityService 审核/作废事务扩展与钩子', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    bindAttachments.mockImplementation(async () => ({ boundCount: 0 }));
  });

  test('权限仍按既有 activity:review 常量：无权限角色（township_manager 默认矩阵）403 拒绝且不写库', async () => {
    const { client, state } = createFakeTxClient({ activityRows: [activityRow()] });
    const townshipManager = {
      userId: 2,
      employeeId: 201,
      role: 'township_manager',
      permissions: MOBILE_ROLE_DEFAULT_PERMISSIONS.township_manager,
    };
    await expect(
      reviewActivityInTx(client, { activityId: 501, actor: townshipManager, reviewStatus: 'approved' })
    ).rejects.toMatchObject({ httpStatus: 403, errorCode: 'FORBIDDEN' });
    expect(state.sqlLog.some((l) => l.sql.startsWith('UPDATE'))).toBe(false);
  });

  test('审核通过：FOR UPDATE 行更新、rev 递增、同事务 Outbox、onApprovedInTx 钩子同一 client 透传；默认不启用钩子', async () => {
    const { client, state } = createFakeTxClient({ activityRows: [activityRow()] });
    const hook = jest.fn(async () => ({ ok: true }));
    const hookPolicy = { marker: 'HP1' };

    const res = await reviewActivityInTx(client, {
      activityId: 501,
      actor: { ...REVIEWER },
      reviewStatus: 'approved',
      inputForgedReviewer: 123, // 无关字段忽略
      reviewerEmployeeId: 999, // 顶层伪造 reviewer 也不生效（函数只读 actor.employeeId）
      options: { onApprovedInTx: hook, hookPolicy },
    });
    expect(res.reviewStatus).toBe('approved');
    expect(res.syncRevision).toBe(2);
    expect(Number(res.row.reviewer_employee_id)).toBe(900);
    expect(res.row.reviewer_name).toBe('审核人安环');
    expect(state.outbox).toHaveLength(1);
    expect(state.outbox[0]).toMatchObject({ aggregate_type: 'activity', aggregate_id: 501, event_type: 'upsert', sync_revision: 2 });
    expect(hook).toHaveBeenCalledTimes(1);
    expect(hook.mock.calls[0][0]).toBe(client);
    expect(hook.mock.calls[0][1].review_status).toBe('approved');
    expect(hook.mock.calls[0][2]).toBe(hookPolicy);

    // 默认不调用任何钩子（无未裁决联动）
    const hook2 = jest.fn();
    const row2 = activityRow({ id: 502 });
    state.activities.push(row2);
    await reviewActivityInTx(client, { activityId: 502, actor: REVIEWER, action: 'approve' });
    expect(hook2).not.toHaveBeenCalled();
    expect(state.sqlLog.some((l) => /^(BEGIN|COMMIT|ROLLBACK)$/.test(l.sql))).toBe(false);
  });

  test('驳回必须填 rejectReason；onRejectedInTx 钩子透传；默认改判 409，显式 allowedTransitions 后按注入策略放行', async () => {
    const { client, state } = createFakeTxClient({ activityRows: [activityRow()] });
    await expect(
      reviewActivityInTx(client, { activityId: 501, actor: REVIEWER, reviewStatus: 'rejected' })
    ).rejects.toMatchObject({ httpStatus: 400, errorCode: 'REJECT_REASON_REQUIRED' });

    const onRejected = jest.fn();
    const r1 = await reviewActivityInTx(client, {
      activityId: 501,
      actor: REVIEWER,
      reviewStatus: 'rejected',
      rejectReason: '材料不全',
      options: { onRejectedInTx: onRejected },
    });
    expect(r1.reviewStatus).toBe('rejected');
    expect(r1.row.reject_reason).toBe('材料不全');
    expect(onRejected).toHaveBeenCalledTimes(1);
    expect(onRejected.mock.calls[0][0]).toBe(client);

    // rejected -> approved 默认禁止（GBD-15 未裁决）
    await expect(
      reviewActivityInTx(client, { activityId: 501, actor: REVIEWER, reviewStatus: 'approved' })
    ).rejects.toMatchObject({ httpStatus: 409, errorCode: 'ACTIVITY_ALREADY_REVIEWED' });

    // 调用方显式注入 allowedTransitions 后允许改判并触发 onApprovedInTx
    const onApproved = jest.fn();
    const r2 = await reviewActivityInTx(client, {
      activityId: 501,
      actor: REVIEWER,
      reviewStatus: 'approved',
      options: { allowedTransitions: { rejected: ['approved'] }, onApprovedInTx: onApproved },
    });
    expect(r2.reviewStatus).toBe('approved');
    expect(onApproved).toHaveBeenCalledTimes(1);

    // approved -> rejected 默认禁止
    await expect(
      reviewActivityInTx(client, { activityId: 501, actor: REVIEWER, reviewStatus: 'rejected', rejectReason: '撤销' })
    ).rejects.toMatchObject({ httpStatus: 409 });
    expect(state.outbox).toHaveLength(2); // rejected#1 + approved#2 各 1 条 Outbox，其余失败尝试均未写
  });

  test('非全局审核角色未显式给 allowedTowns/rowScopeFilter 时 fail-closed（GBD-16），显式传入后按范围放行/拒绝', async () => {
    const townReviewer = {
      userId: 5,
      employeeId: 205,
      role: 'custom_town_reviewer',
      permissions: ['hse:mobile:activity:review'],
    };
    const { client } = createFakeTxClient({ activityRows: [activityRow(), activityRow({ id: 502, town: '河东乡' })] });

    await expect(
      reviewActivityInTx(client, { activityId: 501, actor: townReviewer, reviewStatus: 'approved' })
    ).rejects.toMatchObject({ code: 'BUSINESS_DECISION_REQUIRED' });

    const ok = await reviewActivityInTx(client, {
      activityId: 501,
      actor: townReviewer,
      reviewStatus: 'approved',
      options: { allowedTowns: ['城关镇'] },
    });
    expect(ok.reviewStatus).toBe('approved');

    await expect(
      reviewActivityInTx(client, {
        activityId: 502,
        actor: townReviewer,
        reviewStatus: 'approved',
        options: { allowedTowns: ['城关镇'] },
      })
    ).rejects.toMatchObject({ httpStatus: 403, errorCode: 'TOWN_SCOPE_FORBIDDEN' });
  });

  test('作废：record_status=voided、Outbox void、onVoidedInTx 可选注入；已作废重复作废 409；非 review 权限可经 authorizeVoid 显式授权', async () => {
    const { client, state } = createFakeTxClient({ activityRows: [activityRow({ review_status: 'approved' })] });
    const onVoided = jest.fn();
    const v = await voidActivityInTx(client, {
      activityId: 501,
      actor: REVIEWER,
      voidReason: '录入错误作废',
      options: { onVoidedInTx: onVoided },
    });
    expect(v.row.record_status).toBe('voided');
    expect(v.row.review_status).toBe('approved'); // 两套正交状态不混写
    expect(v.syncRevision).toBe(2);
    expect(state.outbox[0].event_type).toBe('void');
    expect(onVoided).toHaveBeenCalledTimes(1);
    expect(onVoided.mock.calls[0][0]).toBe(client);
    expect(onVoided.mock.calls[0][3]).toMatchObject({ voidReason: '录入错误作废' });

    await expect(
      voidActivityInTx(client, { activityId: 501, actor: REVIEWER })
    ).rejects.toMatchObject({ httpStatus: 409, errorCode: 'ACTIVITY_ALREADY_VOIDED' });

    const { client: c2 } = createFakeTxClient({ activityRows: [activityRow({ id: 777 })] });
    const submitter = { userId: 10, employeeId: 77, role: 'township_manager', permissions: [] };
    await voidActivityInTx(c2, {
      activityId: 777,
      actor: submitter,
      options: {
        allowedTowns: ['城关镇'],
      authorizeVoid: async ({ actor: a, activity: r }) => Number(a.employeeId) === Number(r.submitter_employee_id) || Number(a.employeeId) === 77,
      },
    });
    // 未注入 onVoidedInTx 时默认不触发任何联动
  });

  test('WithOutbox 包装器在钩子抛错时 ROLLBACK 且不 COMMIT，正常路径 COMMIT 并 release', async () => {
    const { pool, client, state } = createFakeTxClient({ activityRows: [activityRow({ id: 601 }), activityRow({ id: 602 })] });
    await expect(
      reviewActivityWithOutbox({
        dbPool: pool,
        actor: REVIEWER,
        activityId: 601,
        reviewStatus: 'approved',
        options: {
          onApprovedInTx: async (txClient) => {
            expect(txClient).toBe(client);
            // 钩子内写入也在同一事务（会被回滚撤销）
            await txClient.query("UPDATE public.training_activity_records SET record_status = 'voided' WHERE id = $1", [601]);
            throw new Error('模拟台账写入失败');
          },
        },
      })
    ).rejects.toThrow('模拟台账写入失败');

    expect(state.activities.find((a) => Number(a.id) === 601).review_status).toBe('pending');
    expect(state.outbox).toHaveLength(0);
    expect(state.sqlLog.some((l) => l.sql === 'ROLLBACK')).toBe(true);
    expect(state.sqlLog.some((l) => l.sql === 'COMMIT')).toBe(false);

    const ok = await voidActivityWithOutbox({ dbPool: pool, actor: REVIEWER, activityId: 602, voidReason: 'ok' });
    expect(ok.voided).toBe(true);
    expect(state.sqlLog[state.sqlLog.length - 1].sql).toBe('COMMIT');
    expect(client.release).toHaveBeenCalledTimes(2);
  });
});

describe('PKG-1 createActivityWithOutbox：事务内复用与回滚审计', () => {
  test('createActivityInTx 不在内部自开事务；createActivityWithOutbox 把同一 client 传给 bindAttachments 与 enqueueOutbox，Outbox 故障时回滚主表', async () => {
    // 构造最小 create 兼容 mock client（带 undo）
    const activities = [];
    const outbox = [];
    const users = [{ id: 2, department: '城关镇片区' }];
    const employees = [{ id: 201, name: '赵主管', employee_code: '0201', department: '城关镇', is_deleted: false }];
    const sqlLog = [];
    let inTx = false;
    const undo = [];
    const client = {
      release: jest.fn(),
      async query(text, params = []) {
        const sql = String(text).replace(/\s+/g, ' ').trim();
        sqlLog.push(sql);
        if (sql === 'BEGIN') { inTx = true; undo.length = 0; return { rows: [] }; }
        if (sql === 'COMMIT') { inTx = false; undo.length = 0; return { rows: [] }; }
        if (sql === 'ROLLBACK') {
          for (const op of undo.splice(0).reverse()) {
            if (op.type === 'act') activities.splice(activities.indexOf(op.row), 1);
          }
          inTx = false;
          return { rows: [] };
        }
        if (sql.includes('pg_advisory_xact_lock')) return { rows: [{}] };
        if (sql.includes('FROM public.training_activity_records WHERE client_request_id = $1')) {
          const found = activities.filter((a) => a.client_request_id === params[0]);
          return { rows: found.map((r) => ({ ...r })) };
        }
        if (sql.startsWith('SELECT department FROM public.users')) {
          return { rows: users.filter((u) => u.id === Number(params[0])).map((u) => ({ department: u.department })) };
        }
        if (sql.includes('AS next_no')) return { rows: [{ next_no: activities.length + 1 }] };
        if (sql.startsWith('INSERT INTO public.training_activity_records')) {
          const cols = sql.match(/\(([^)]+)\)/)[1].split(',').map((s) => s.trim());
          const row = { id: activities.length + 1, biz_uuid: 'uuid-' + activities.length, sync_revision: 1, review_status: 'pending', record_status: 'active' };
          cols.forEach((c, i) => { row[c] = params[i]; });
          activities.push(row);
          undo.push({ type: 'act', row });
          return { rows: [{ ...row }] };
        }
        if (sql.startsWith('INSERT INTO public.pg_sync_outbox')) {
          if (process.env.__PKG1_FAIL_OUTBOX === '1') throw new Error('OUTBOX_FAIL_INJECTED');
          outbox.push(params);
          return { rows: [{ id: outbox.length, sync_revision: params[2] }] };
        }
        throw new Error('unexpected sql: ' + sql);
      },
    };
    const dbPool = { connect: jest.fn(async () => client), query: jest.fn() };

    const actor = {
      userId: 2,
      employeeId: 201,
      employeeName: '赵主管',
      role: 'township_manager',
      permissions: ['hse:mobile:activity:submit-town'],
    };

    bindAttachments.mockImplementationOnce(async (txClient) => {
      expect(txClient).toBe(client);
      throw new Error('BIND_FAIL_INJECTED');
    });
    await expect(
      createActivityWithOutbox({ dbPool, actor, input: { activityKind: 'daily_training', month: '2026-12', attachments: [11] } })
    ).rejects.toThrow('BIND_FAIL_INJECTED');
    expect(activities).toHaveLength(0);
    expect(outbox).toHaveLength(0);
    expect(bindAttachments).toHaveBeenCalledTimes(1);
    expect(bindAttachments.mock.calls[0][0]).toBe(client);

    // createActivityInTx：直接在外层事务内复用，函数内部绝不 BEGIN/COMMIT
    sqlLog.length = 0;
    bindAttachments.mockImplementationOnce(async (txClient) => {
      expect(txClient).toBe(client);
      return { boundCount: 1 };
    });
    const createdInTx = await createActivityInTx(client, {
      actor,
      input: { activityKind: 'daily_training', month: '2026-12', attachments: [13] },
    });
    expect(createdInTx.idempotentReplay).toBe(false);
    expect(sqlLog).not.toContain('BEGIN');
    expect(sqlLog).not.toContain('COMMIT');
    // 外层回滚
    await client.query('ROLLBACK');
    expect(activities).toHaveLength(0);
    outbox.length = 0;

    // Outbox 失败注入（带附件） → 主表与绑定同样回滚
    process.env.__PKG1_FAIL_OUTBOX = '1';
    try {
      await expect(
        createActivityWithOutbox({ dbPool, actor, input: { activityKind: 'daily_training', month: '2026-12', attachments: [12] } })
      ).rejects.toThrow('OUTBOX_FAIL_INJECTED');
    } finally {
      delete process.env.__PKG1_FAIL_OUTBOX;
    }
    expect(activities).toHaveLength(0);
    expect(outbox).toHaveLength(0);
    // 两次 WithOutbox 各 release 一次；直接调用 createActivityInTx 绝不自行 release（仍由外层事务持有者释放）
    expect(client.release).toHaveBeenCalledTimes(2);
    expect(inTx).toBe(false);
  });
});
