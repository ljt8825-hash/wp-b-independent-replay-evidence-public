/**
 * FIXUP01 WP-B：POST /api/mobile/v1/activities/:id/void 专项测试（Mock PG，零真实数据库/飞书）。
 * 验证：身份、权限、状态校验、事务、Outbox void 审计、重复作废 409、异常回滚。
 */
'use strict';

const { createMobileV1ActivitiesRouter } = require('../routes/mobileV1Activities');

function findVoidHandler(router) {
  const layer = router.stack.find((l) => l.route && l.route.path === '/:id/void' && l.route.methods.post);
  expect(layer).toBeDefined();
  return layer.route.stack[0].handle;
}

function makeRes() {
  const res = { statusCode: null, body: null };
  res.status = jest.fn((code) => { res.statusCode = code; return res; });
  res.json = jest.fn((body) => { res.body = body; return res; });
  return res;
}

function makeActiveRow(overrides = {}) {
  return {
    id: 602,
    biz_uuid: 'biz-602',
    record_no: 'TR-602',
    activity_kind: 'daily_training',
    record_status: 'active',
    review_status: 'pending',
    sync_revision: 1,
    town: '宁城街道',
    submitter_employee_id: 1001,
    ...overrides,
  };
}

function makeFakePool(opts = {}) {
  const calls = [];
  const row = opts.row || makeActiveRow();
  const client = {
    query: jest.fn(async (sql, params) => {
      calls.push({ sql, params });
      if (sql === 'BEGIN' || sql === 'COMMIT' || sql === 'ROLLBACK') return { rows: [] };
      if (/FOR UPDATE/.test(sql)) return { rows: opts.notFound ? [] : [row] };
      if (/UPDATE public\.training_activity_records/.test(sql)) {
        return { rows: [{ ...row, record_status: 'voided', sync_revision: Number(row.sync_revision) + 1 }] };
      }
      if (/INSERT INTO public\.pg_sync_outbox/.test(sql)) {
        if (opts.outboxFail) throw new Error('outbox insert failed');
        return { rows: [{ id: 1, aggregate_type: 'activity', aggregate_id: Number(row.id), event_type: 'void' }] };
      }
      return { rows: [] };
    }),
    release: jest.fn(),
  };
  return { dbPool: { connect: jest.fn(async () => client) }, client, calls };
}

function invoke(handler, req) {
  const res = makeRes();
  return handler(req, res).then(() => res);
}

describe('FIXUP01 WP-B 活动作废路由（真实 activityService + Mock PG）', () => {
  test('管理员作废 active 活动：FOR UPDATE 行锁 → UPDATE voided/sync_revision+1 → 同事务 Outbox void → 200', async () => {
    const { dbPool, client, calls } = makeFakePool();
    const router = createMobileV1ActivitiesRouter({ dbPool });
    const handler = findVoidHandler(router);
    const res = await invoke(handler, {
      user: { id: 1, role: 'admin' },
      actor: { employeeId: 1001, employeeName: '管理员', userId: 1 },
      params: { id: '602' },
      body: { voidReason: '  重复提交作废  ' },
    });
    expect(res.statusCode).toBe(200);
    expect(res.body.success).toBe(true);
    expect(res.body.data.voided).toBe(true);
    expect(res.body.data.activity.record_status).toBe('voided');
    expect(res.body.data.syncRevision).toBe(2);
    expect(res.body.data.outbox).toBeTruthy();
    expect(client.query.mock.calls.map((c) => c[0])).toEqual(expect.arrayContaining([
      'BEGIN',
      'COMMIT',
    ]));
    const lockCall = calls.find((c) => /FOR UPDATE/.test(c.sql));
    expect(lockCall.params).toEqual([602]);
    const updateCall = calls.find((c) => /UPDATE public\.training_activity_records/.test(c.sql));
    expect(updateCall.sql).toContain("SET record_status = 'voided'");
    expect(updateCall.sql).toContain('sync_revision = sync_revision + 1');
    const outboxCall = calls.find((c) => /INSERT INTO public\.pg_sync_outbox/.test(c.sql));
    expect(outboxCall).toBeTruthy();
    expect(outboxCall.params[0]).toBe('activity');
    expect(outboxCall.params[1]).toBe(602);
    expect(outboxCall.params[2]).toBe(2);
    expect(outboxCall.params[3]).toBe('void');
    const payload = JSON.parse(outboxCall.params[4]);
    expect(payload).toEqual(expect.objectContaining({
      aggregateType: 'activity',
      recordNo: 'TR-602',
      recordStatus: 'voided',
      syncRevision: 2,
      voidReason: '重复提交作废',
    }));
    expect(client.release).toHaveBeenCalledTimes(1);
  });

  test('缺少身份 401；无审核权限（grid_inspector）403 且不连接数据库', async () => {
    const { dbPool } = makeFakePool();
    const router = createMobileV1ActivitiesRouter({ dbPool });
    const handler = findVoidHandler(router);
    const r401 = await invoke(handler, { params: { id: '602' }, body: {} });
    expect(r401.statusCode).toBe(401);
    const r403 = await invoke(handler, {
      user: { id: 2, role: 'grid_inspector' },
      actor: { employeeId: 2002 },
      params: { id: '602' },
      body: { reason: 'x' },
    });
    expect(r403.statusCode).toBe(403);
    expect(r403.body.errorCode).toBe('FORBIDDEN');
    expect(dbPool.connect).not.toHaveBeenCalled();
  });

  test('非法 ID → 400 INVALID_ACTIVITY_ID；记录不存在 → 404 ACTIVITY_NOT_FOUND；已作废 → 409 ACTIVITY_ALREADY_VOIDED', async () => {
    const h1 = findVoidHandler(createMobileV1ActivitiesRouter({ dbPool: makeFakePool().dbPool }));
    const r400 = await invoke(h1, {
      user: { id: 1, role: 'admin' }, actor: { employeeId: 1001 }, params: { id: 'abc' }, body: {},
    });
    expect(r400.statusCode).toBe(400);
    expect(r400.body.errorCode).toBe('INVALID_ACTIVITY_ID');

    const h2 = findVoidHandler(createMobileV1ActivitiesRouter({ dbPool: makeFakePool({ notFound: true }).dbPool }));
    const r404 = await invoke(h2, {
      user: { id: 1, role: 'admin' }, actor: { employeeId: 1001 }, params: { id: '999' }, body: {},
    });
    expect(r404.statusCode).toBe(404);
    expect(r404.body.errorCode).toBe('ACTIVITY_NOT_FOUND');

    const h3 = findVoidHandler(createMobileV1ActivitiesRouter({
      dbPool: makeFakePool({ row: makeActiveRow({ record_status: 'voided', sync_revision: 2 }) }).dbPool,
    }));
    const r409 = await invoke(h3, {
      user: { id: 1, role: 'admin' }, actor: { employeeId: 1001 }, params: { id: '602' }, body: {},
    });
    expect(r409.statusCode).toBe(409);
    expect(r409.body.errorCode).toBe('ACTIVITY_ALREADY_VOIDED');
  });

  test('同事务 Outbox 写入失败 → 整体 ROLLBACK、不产生成功响应（PG 正式状态不脏写）', async () => {
    const { dbPool, client, calls } = makeFakePool({ outboxFail: true });
    const handler = findVoidHandler(createMobileV1ActivitiesRouter({ dbPool }));
    const res = await invoke(handler, {
      user: { id: 1, role: 'admin' },
      actor: { employeeId: 1001 },
      params: { id: '602' },
      body: { reason: 'x' },
    });
    expect(res.statusCode).toBe(500);
    expect(res.body.errorCode).toBe('ACTIVITY_VOID_FAILED');
    expect(client.query.mock.calls.map((c) => c[0])).toContain('ROLLBACK');
    expect(client.query.mock.calls.map((c) => c[0])).not.toContain('COMMIT');
    expect(calls.some((c) => /INSERT INTO public\.pg_sync_outbox/.test(c.sql))).toBe(true);
    expect(client.release).toHaveBeenCalledTimes(1);
  });
});