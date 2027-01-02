'use strict';

/**
 * PKG-3 字段/状态映射编译、external_record_map 数据访问契约、对账与调度器单测（纯 Mock 离线，不连库）。
 */

jest.mock('../config/db', () => ({
  pool: { query: jest.fn(), connect: jest.fn() },
  isConnected: () => false,
  testConnection: jest.fn(),
}));

const { spawnSync } = require('child_process');
const path = require('path');

const {
  SyncSchemaConfigError,
  validateSyncSchema,
  compileFieldMapper,
  createFieldMapperRegistry,
  loadSyncSchemaConfigFromEnv,
} = require('../config/feishuSyncSchemas');
const {
  isNonRetryableSqlState,
  upsertExternalPointer,
  clearPointerForReplay,
  findExternalPointer,
} = require('../services/externalRecordMapService');
const {
  scanReconciliationDiffs,
  requeueMissingOutbox,
} = require('../services/outboxReconciliationService');
const {
  createOutboxReconciliationScheduler,
} = require('../services/outboxReconciliationScheduler');

function makeDeferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe('feishuSyncSchemas - 声明式 schema 校验、编译与映射隔离', () => {
  const sampleSpec = {
    aggregateType: 'activity',
    fields: [
      { source: 'record_no', target: '活动编号', type: 'text', required: true },
      { source: 'activity_kind', target: '活动类别', type: 'text' },
      {
        source: 'review_status',
        target: '审核状态',
        type: 'select',
      },
      { source: 'train_date', target: '培训日期', type: 'datetime', format: 'epochMs' },
      { source: 'score', target: '分数', type: 'number' },
      { source: 'reject_reason', target: '驳回原因', type: 'text', clearOnNull: true },
      { source: 'remark', target: '备注', type: 'text', clearOnNull: false },
    ],
    statusMap: {
      review_status: {
        pending: '待审核',
        approved: '已通过',
        rejected: '未通过',
      },
    },
  };

  test('validateSyncSchema 拒绝非法/缺项/重复 target/不安全 target 定义', () => {
    expect(validateSyncSchema(null).ok).toBe(false);
    expect(validateSyncSchema({ fields: [] }).ok).toBe(false);
    expect(
      validateSyncSchema({
        aggregateType: 'activity',
        fields: [{ source: 'a', target: 'X' }],
      }).ok
    ).toBe(false); // type 必须显式指定
    expect(
      validateSyncSchema({
        aggregateType: 'activity',
        fields: [
          { source: 'a', target: '同名列', type: 'text' },
          { source: 'b', target: '同名列', type: 'text' },
        ],
      }).ok
    ).toBe(false);
    expect(
      validateSyncSchema({
        aggregateType: 'activity',
        fields: [{ source: 'a', target: '__proto__', type: 'text' }],
      }).ok
    ).toBe(false);
    expect(() => compileFieldMapper({ aggregateType: 'x', fields: [] })).toThrow(SyncSchemaConfigError);
  });

  test('正常字段/状态映射：只写显式 target，绝不产生中英文双写键', async () => {
    const mapper = compileFieldMapper(sampleSpec);
    const res = await mapper(
      { appToken: 'appX', tableId: 'tblX' },
      {
        record_no: 'REC-001',
        activity_kind: 'daily_training',
        review_status: 'approved',
        train_date: '2026-12-24',
        score: '12.5',
        reject_reason: null,
        remark: null,
      }
    );
    expect(res.ok).toBe(true);
    expect(Object.keys(res).sort()).toEqual(['fields', 'ok']);
    const fields = res.fields;
    // 只包含声明的 target，绝不出现 source 英文键
    expect(Object.keys(fields).sort()).toEqual(
      ['活动编号', '活动类别', '审核状态', '培训日期', '分数', '驳回原因'].sort()
    );
    expect(fields['活动编号']).toBe('REC-001');
    expect(fields['活动类别']).toBe('daily_training'); // 字段显式 type=text 才透传，select 才会强校验字典
    expect(fields['审核状态']).toBe('已通过');
    expect(fields['培训日期']).toBe(Date.parse('2026-12-24T00:00:00+08:00'));
    expect(Number.isInteger(fields['培训日期'])).toBe(true);
    expect(fields['分数']).toBe(12.5);
    expect(fields['驳回原因']).toBe(''); // clearOnNull:true 清空文本
    expect('备注' in fields).toBe(false); // clearOnNull:false 省略键
    expect('activity_kind' in fields).toBe(false);
    expect('review_status' in fields).toBe(false);
    expect('train_date' in fields).toBe(false);
  });

  test('datetime epochMs 换算在不同进程 TZ 下完全一致（不受服务器时区影响）', () => {
    const modPath = path.resolve(__dirname, '../config/feishuSyncSchemas.js').replace(/\\/g, '\\\\');
    const code = `
      const { compileFieldMapper } = require('${modPath}');
      (async () => {
        const m = compileFieldMapper({ aggregateType: 't', fields: [
          { source: 'd', target: 'D', type: 'datetime', format: 'epochMs' },
          { source: 'd2', target: 'D2', type: 'datetime_ms' }
        ] });
        const r = await m({}, { d: '2026-12-24', d2: '2026-12-24T12:34:56Z' });
        process.stdout.write(JSON.stringify(r));
      })();
    `;
    const outs = ['UTC', 'Asia/Shanghai', 'America/New_York'].map((tz) => {
      const r = spawnSync(process.execPath, ['-e', code], {
        env: { ...process.env, TZ: tz },
        encoding: 'utf8',
      });
      expect(r.status).toBe(0);
      return r.stdout;
    });
    expect(outs[0]).toBe(outs[1]);
    expect(outs[1]).toBe(outs[2]);
    const parsed = JSON.parse(outs[0]);
    expect(parsed.fields.D).toBe(Date.parse('2026-12-24T00:00:00+08:00'));
    expect(parsed.fields.D2).toBe(Date.parse('2026-12-24T12:34:56Z'));
  });

  test('未知状态选项 / 缺 statusMap / 必填缺失 / 非法数值一律 ok:false 且不硬写', async () => {
    const mapper = compileFieldMapper(sampleSpec);
    const baseRow = { record_no: 'R1', activity_kind: 'daily_training', review_status: 'approved' };

    const unmapped = await mapper({}, { ...baseRow, review_status: 'UNKNOWN_CODE' });
    expect(unmapped).toEqual({
      ok: false,
      code: 'STATUS_OPTION_UNMAPPED',
      message: expect.any(String),
      retryable: false,
    });

    const requiredMissing = await mapper({}, { ...baseRow, record_no: '' });
    expect(requiredMissing.ok).toBe(false);
    expect(requiredMissing.code).toBe('FIELD_VALUE_INVALID');
    expect(requiredMissing.retryable).toBe(false);

    const badNumber = await mapper({}, { ...baseRow, score: 'not-a-number' });
    expect(badNumber.code).toBe('FIELD_VALUE_INVALID');

    const noStatusMap = compileFieldMapper({
      aggregateType: 'activity',
      fields: [{ source: 'review_status', target: '审核状态', type: 'select' }],
    });
    const noSmRes = await noStatusMap({}, { review_status: 'approved' });
    expect(noSmRes.ok).toBe(false);
    expect(noSmRes.code).toBe('MAPPING_NOT_CONFIGURED');
    expect(noSmRes.retryable).toBe(false);
  });

  test('createFieldMapperRegistry 按 schemaKey/aggregateType/activity_kind 匹配，未注册域拒绝不猜字段', async () => {
    const reg = createFieldMapperRegistry({
      schemas: [
        sampleSpec,
        {
          schemaKey: 'activity:onboarding',
          aggregateType: 'activity',
          fields: [{ source: 'employee_code', target: '入职专用列', type: 'text' }],
        },
      ],
    });

    const byAgg = await reg.resolveOutboxFields({ aggregateType: 'activity' }, {
      record_no: 'R2',
      review_status: 'pending',
    });
    expect(byAgg.ok).toBe(true);
    expect(byAgg.fields['审核状态']).toBe('待审核');

    const byKind = await reg.resolveOutboxFields({ aggregateType: 'activity' }, {
      activity_kind: 'onboarding',
      employee_code: 'E009',
    });
    expect(byKind).toEqual({ ok: true, fields: { 入职专用列: 'E009' } });

    const byKey = await reg.resolveOutboxFields({ schemaKey: 'activity:onboarding' }, { employee_code: 'E010' });
    expect(byKey.fields['入职专用列']).toBe('E010');

    const missing = await reg.resolveOutboxFields({ aggregateType: 'patrol' }, { record_no: 'x', town: 'y' });
    expect(missing).toEqual({
      ok: false,
      code: 'MAPPING_NOT_CONFIGURED',
      message: expect.any(String),
      retryable: false,
    });

    // 未配置 searchField / 幂等键猜测：mapper 只返回 fields，不擅自塞入 searchValue 列
    expect('幂等键' in byKind.fields).toBe(false);

    const emptyReg = createFieldMapperRegistry({ schemas: [] });
    expect((await emptyReg.resolveOutboxFields({ aggregateType: 'activity' }, {})).code).toBe(
      'MAPPING_NOT_CONFIGURED'
    );
  });

  test('支持显式 valuePrefix 与 event. 路径构造独立幂等键文本', async () => {
    const mapper = compileFieldMapper({
      aggregateType: 'induction_ledger',
      fields: [
        { source: 'employee_id', target: '台账幂等键', type: 'text', valuePrefix: 'PG:induction_ledger:' },
        { source: 'event.aggregate_id', target: '事件聚合ID文本', type: 'text' },
        { source: 'employee_code_snapshot', target: '工号文本', type: 'text', clearOnNull: true },
      ],
    });
    const res = await mapper({}, { employee_id: 123, employee_code_snapshot: '007' }, { event: { aggregate_id: 123 } });
    expect(res).toEqual({
      ok: true,
      fields: {
        台账幂等键: 'PG:induction_ledger:123',
        事件聚合ID文本: '123',
        工号文本: '007',
      },
    });
  });

  test('loadSyncSchemaConfigFromEnv：未配置/非法 JSON 安全 fail-closed，合法配置显式解析', () => {
    const unset = loadSyncSchemaConfigFromEnv({});
    expect(unset.ok).toBe(true);
    expect(unset.configured).toBe(false);
    expect(unset.schemas).toEqual([]);
    expect(unset.allowedTargets).toEqual([]);

    const badJson = loadSyncSchemaConfigFromEnv({ FEISHU_SYNC_SCHEMA_JSON: '{broken json' });
    expect(badJson.ok).toBe(false);
    expect(badJson.code).toBe('INVALID_SYNC_SCHEMA_JSON');
    expect(badJson.schemas).toEqual([]);
    expect(badJson.allowedTargets).toEqual([]);

    const badTargetJson = loadSyncSchemaConfigFromEnv({
      FEISHU_ALLOWED_TARGETS_JSON: '[{not json]',
    });
    expect(badTargetJson.ok).toBe(false);
    expect(badTargetJson.allowedTargets).toEqual([]);

    const good = loadSyncSchemaConfigFromEnv({
      FEISHU_SYNC_SCHEMA_JSON: JSON.stringify([
        { aggregateType: 'activity', fields: [{ source: 'record_no', target: '自定义编号', type: 'text' }] },
      ]),
      FEISHU_ALLOWED_TARGETS_JSON: JSON.stringify([{ appToken: 'appX', tableId: 'tblY' }]),
    });
    expect(good.ok).toBe(true);
    expect(good.configured).toBe(true);
    expect(good.schemas).toHaveLength(1);
    expect(good.allowedTargets).toEqual([{ appToken: 'appX', tableId: 'tblY' }]);

    const reg = createFieldMapperRegistry({ schemas: good.schemas });
    return reg.resolveOutboxFields({ aggregateType: 'activity' }, { record_no: 'A1' }).then((r) => {
      expect(r).toEqual({ ok: true, fields: { 自定义编号: 'A1' } });
    });
  });
});

describe('externalRecordMapService - SQL 参数化与幂等/冲突契约（Mock client）', () => {
  test('isNonRetryableSqlState 区分约束冲突(23xxx/22xxx)与死锁/序列化(40P01/40001)', () => {
    expect(isNonRetryableSqlState('23505')).toBe(true);
    expect(isNonRetryableSqlState('23503')).toBe(true);
    expect(isNonRetryableSqlState('23514')).toBe(true);
    expect(isNonRetryableSqlState('22P02')).toBe(true);
    expect(isNonRetryableSqlState('40P01')).toBe(false);
    expect(isNonRetryableSqlState('40001')).toBe(false);
  });

  test('upsertExternalPointer 使用 ON CONFLICT 且已有不同指针时抛 MAP_RECORD_POINTER_CONFLICT 不覆盖', async () => {
    const queries = [];
    const fakeClient = {
      query: async (sql, params) => {
        queries.push({ sql, params });
        if (sql.includes('ON CONFLICT')) {
          // 模拟 ON CONFLICT ... WHERE 指针不同不命中返回 0 行
          return { rows: [], rowCount: 0 };
        }
        return { rows: [{ id: '1', feishu_record_id: 'rec_ORIGINAL' }] };
      },
    };
    await expect(
      upsertExternalPointer(fakeClient, {
        bizType: 'activity',
        pgId: 1001,
        appToken: 'appMapTest',
        tableId: 'tblMapTest',
        feishuRecordId: 'rec_DIFFERENT',
      })
    ).rejects.toMatchObject({ code: 'MAP_RECORD_POINTER_CONFLICT', retryable: false });
    expect(queries[0].sql).toContain('ON CONFLICT (biz_type, pg_table, pg_id, feishu_app_token, feishu_table_id)');
    expect(queries[0].sql).toContain('public.external_record_map.feishu_record_id = EXCLUDED.feishu_record_id');
    expect(queries[0].params).not.toContain('COMMIT');
    expect(queries.every((q) => !/BEGIN|COMMIT|ROLLBACK/.test(q.sql))).toBe(true);

    // 支持对象参数 + client 属性形式
    const found = await findExternalPointer({
      client: fakeClient,
      bizType: 'activity',
      pgId: 1001,
      appToken: 'appMapTest',
      tableId: 'tblMapTest',
    });
    expect(found.feishu_record_id).toBe('rec_ORIGINAL');
  });

  test('PG 23505 唯一冲突被包装为不可重试指针冲突错误', async () => {
    const fakeClient = {
      query: async () => {
        const err = new Error('duplicate key value violates unique constraint "ux_external_record_map_feishu_rec"');
        err.code = '23505';
        err.constraint = 'ux_external_record_map_feishu_rec';
        throw err;
      },
    };
    await expect(
      upsertExternalPointer(fakeClient, {
        bizType: 'activity',
        pgId: 2001,
        appToken: 'appMapTest',
        tableId: 'tblMapTest',
        feishuRecordId: 'rec_SHARED',
      })
    ).rejects.toMatchObject({
      code: 'MAP_RECORD_POINTER_CONFLICT',
      retryable: false,
      pgCode: '23505',
    });
  });

  test('clearPointerForReplay 拒绝缺失业务键的调用，绝不生成无条件清表 SQL', async () => {
    const fakeClient = { query: jest.fn(async () => ({ rows: [] })) };
    await expect(clearPointerForReplay(fakeClient, { bizType: 'activity' })).rejects.toThrow();
    await expect(clearPointerForReplay(fakeClient, { pgId: 1 })).rejects.toThrow();
    expect(fakeClient.query).not.toHaveBeenCalled();

    await clearPointerForReplay(fakeClient, { bizType: 'activity', pgId: 777, mode: 'reset' });
    const sql = fakeClient.query.mock.calls[0][0];
    expect(sql).toContain('WHERE biz_type = $1 AND pg_table = $2 AND pg_id = $3');
    expect(fakeClient.query.mock.calls[0][1]).toEqual(['activity', 'training_activity_records', '777']);
  });
});

describe('outboxReconciliationService 与 Scheduler（Mock 单测）', () => {
  test('sources 非白名单标识符/表名在发 SQL 前直接拒绝', async () => {
    const pool = { connect: jest.fn() };
    await expect(
      scanReconciliationDiffs({ pool, sources: [{ aggregateType: 'activity', tableName: 'users; DROP TABLE users--', idColumn: 'id' }] })
    ).rejects.toMatchObject({ code: 'INVALID_SOURCE_IDENTIFIER' });
    await expect(
      scanReconciliationDiffs({ pool, sources: [{ aggregateType: 'activity', tableName: 'users', idColumn: 'id' }] })
    ).rejects.toMatchObject({ code: 'INVALID_SOURCE_IDENTIFIER' });
    await expect(
      scanReconciliationDiffs({ pool, sources: [{ aggregateType: 'activity', tableName: 'training_activity_records', idColumn: 'id; --' }] })
    ).rejects.toMatchObject({ code: 'INVALID_SOURCE_IDENTIFIER' });
    expect(pool.connect).not.toHaveBeenCalled();
  });

  test('requeueMissingOutbox 默认拒绝写（allowWrites 未开或未注入 enqueueFn 均返回 BUSINESS_DECISION_REQUIRED）', async () => {
    const pool = { query: jest.fn(), connect: jest.fn() };
    const r1 = await requeueMissingOutbox({ pool, candidates: [{ aggregateType: 'activity', aggregateId: 1, syncRevision: 2 }] });
    expect(r1).toMatchObject({ ok: false, code: 'BUSINESS_DECISION_REQUIRED', retryable: false, enqueued: 0 });

    const r2 = await requeueMissingOutbox({
      pool,
      allowWrites: true,
      candidates: [{ aggregateType: 'activity', aggregateId: 1, syncRevision: 2 }],
    });
    expect(r2.ok).toBe(false);
    expect(r2.code).toBe('BUSINESS_DECISION_REQUIRED');
    expect(pool.connect).not.toHaveBeenCalled();
    expect(pool.query).not.toHaveBeenCalled();
  });

  test('requeueMissingOutbox 在 allowWrites=true 且注入事务/回调时去重补发并受 maxBackfill 限制', async () => {
    const enqueued = [];
    const runInTransaction = async (fn) => {
      const txClient = {
        query: async (_sql, params) => {
          // aggregateId 为 101 的已有活跃 Outbox
          if (Number(params[1]) === 101) return { rows: [{ id: '999' }] };
          return { rows: [] };
        },
      };
      return fn(txClient);
    };
    const candidates = [
      { aggregateType: 'activity', aggregateId: 101, syncRevision: 3 },
      { aggregateType: 'activity', aggregateId: 102, syncRevision: 3 },
      { aggregateType: 'activity', aggregateId: 103, syncRevision: 3 },
    ];
    const res = await requeueMissingOutbox({
      allowWrites: true,
      runInTransaction,
      maxBackfill: 2,
      candidates,
      enqueueFn: async (_client, item) => {
        enqueued.push(item);
        return { enqueued: true, id: '1000' };
      },
    });
    expect(res.ok).toBe(true);
    expect(res.attempted).toBe(2); // 受 maxBackfill=2 限制
    expect(res.skippedActive).toBe(1); // 101 已有活跃事件不重复入队
    expect(res.enqueued).toBe(1); // 102 入队，103 因 maxBackfill 未处理
    expect(enqueued).toHaveLength(1);
    expect(enqueued[0]).toMatchObject({ aggregateType: 'activity', aggregateId: 102, syncRevision: 3 });
  });

  test('scheduler 默认不启动、防 start 重入、防重叠执行、stop 等待在途完成', async () => {
    const scheduled = new Map();
    let timerSeq = 0;
    const fakeSetTimeout = jest.fn((fn, ms) => {
      timerSeq += 1;
      scheduled.set(timerSeq, { fn, ms });
      return timerSeq;
    });
    const fakeClearTimeout = jest.fn((id) => {
      scheduled.delete(id);
    });

    const gate = makeDeferred();
    let concurrentPeak = 0;
    let activeNow = 0;
    const runFn = jest.fn(async () => {
      activeNow += 1;
      concurrentPeak = Math.max(concurrentPeak, activeNow);
      await gate.promise;
      activeNow -= 1;
      return { ok: true };
    });

    const scheduler = createOutboxReconciliationScheduler({
      service: null,
      runFn,
      intervalMs: 5000,
      setTimeoutFn: fakeSetTimeout,
      clearTimeoutFn: fakeClearTimeout,
    });
    expect(scheduler.isRunning()).toBe(false);
    expect(fakeSetTimeout).not.toHaveBeenCalled();

    expect(scheduler.start()).toBe(true);
    expect(scheduler.start()).toBe(false); // 防重入 start
    expect(fakeSetTimeout).toHaveBeenCalledTimes(1);

    // 手动触发在途任务，再尝试并发触发
    const p1 = scheduler.runOnce();
    expect(scheduler.isBusy()).toBe(true);
    const rOverlap = await scheduler.runOnce();
    expect(rOverlap).toEqual({ skipped: true, reason: 'already_running' });
    expect(runFn).toHaveBeenCalledTimes(1);

    // 调用 stop：定时器被清，stop 必须等待 in-flight 完成才 resolve
    let stopResolved = false;
    const stopP = scheduler.stop().then(() => {
      stopResolved = true;
    });
    await new Promise((r) => setImmediate(r));
    expect(stopResolved).toBe(false);
    expect(fakeClearTimeout).toHaveBeenCalled();
    expect(scheduler.isRunning()).toBe(false);

    gate.resolve();
    await Promise.all([p1, stopP]);
    expect(stopResolved).toBe(true);
    expect(activeNow).toBe(0);
    expect(concurrentPeak).toBe(1);
    expect(scheduled.size).toBe(0); // stop 后不再排新定时器
  });

  test('scheduler 定时触发在完成后才排下一次（链式 setTimeout 不重入重叠），异常被脱敏捕获', async () => {
    const scheduled = [];
    const fakeSetTimeout = (fn, ms) => {
      const item = { fn, ms, cleared: false };
      scheduled.push(item);
      return item;
    };
    const fakeClearTimeout = (item) => {
      item.cleared = true;
    };
    const logs = [];
    let calls = 0;
    const runFn = jest.fn(async () => {
      calls += 1;
      if (calls === 1) throw new Error('network boom token=should_be_hidden');
      return { ok: true, run: calls };
    });
    const scheduler = createOutboxReconciliationScheduler({
      runFn,
      intervalMs: 1000,
      setTimeoutFn: fakeSetTimeout,
      clearTimeoutFn: fakeClearTimeout,
      logger: { error: (m) => logs.push(m) },
    });
    scheduler.start();
    expect(scheduled).toHaveLength(1);
    // 触发第 1 次定时回调（内部抛错被捕获，返回 { ok:false }）
    await scheduled[0].fn();
    await new Promise((r) => setImmediate(r));
    expect(calls).toBe(1);
    expect(logs.join('\n').indexOf('should_be_hidden')).toBe(-1);
    // 完成后排下一次
    expect(scheduled).toHaveLength(2);
    await scheduler.stop();
  });
});
