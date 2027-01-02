'use strict';

/**
 * PKG-1 Outbox 事务 client 防呆与 outboxPublishers 纯函数封装单测。
 * 纯内存 / Mock client，绝不连接任何真实 PostgreSQL、飞书或 WPS。
 */

const { Pool } = require('pg');
const {
  assertTransactionClient,
  enqueueOutbox,
  replayOutbox,
} = require('../services/syncOutboxService');
const publishers = require('../services/outboxPublishers');
const { AGGREGATE_TYPES } = require('../constants/r03Contracts');

function makeMockClient(queryImpl) {
  return {
    query: jest.fn(queryImpl || (async () => ({ rows: [{ id: 88, sync_revision: 1 }], rowCount: 1 }))),
    release: jest.fn(),
  };
}

describe('PKG-1 assertTransactionClient：Pool 拒绝边界与合法 client 放行', () => {
  let realPool;

  beforeAll(() => {
    realPool = new Pool({
      host: '127.0.0.1',
      port: 5432,
      user: 'postgres',
      database: 'test_hse_t0b_pkg1_01',
      connectionTimeoutMillis: 500,
    });
  });

  afterAll(async () => {
    if (realPool) await realPool.end().catch(() => {});
  });

  test('真实 pg.Pool 实例被 assertTransactionClient 与 enqueueOutbox 拒绝（OUTBOX_TX_CLIENT_REQUIRED），且不触发任何 query', async () => {
    const querySpy = jest.spyOn(realPool, 'query');
    expect(() => assertTransactionClient(realPool)).toThrow(
      expect.objectContaining({
        code: 'OUTBOX_TX_CLIENT_REQUIRED',
        errorCode: 'OUTBOX_TX_CLIENT_REQUIRED',
      })
    );

    await expect(
      enqueueOutbox(realPool, { aggregateType: 'activity', aggregateId: 1, syncRevision: 1 })
    ).rejects.toMatchObject({
      code: 'OUTBOX_TX_CLIENT_REQUIRED',
      errorCode: 'OUTBOX_TX_CLIENT_REQUIRED',
    });
    expect(querySpy).not.toHaveBeenCalled();
    querySpy.mockRestore();
  });

  test('结构特征为 Pool 的对象（connect+end 无 release / _clients 数组 / constructor.name=Pool）被拒绝', () => {
    const structuralPools = [
      { query: jest.fn(), connect: jest.fn(), end: jest.fn() },
      { query: jest.fn(), connect: jest.fn(), _clients: [] },
      { query: jest.fn(), connect: jest.fn(), getPoolName: () => 'x' },
    ];
    // 第三个改为 constructor.name === 'Pool'
    const fakeCtorPool = new (function PoolLike() {})();
    fakeCtorPool.query = jest.fn();
    fakeCtorPool.connect = jest.fn();
    Object.defineProperty(fakeCtorPool.constructor, 'name', { value: 'Pool' });
    structuralPools[2] = fakeCtorPool;

    for (const p of structuralPools) {
      expect(() => assertTransactionClient(p)).toThrow(
        expect.objectContaining({ code: 'OUTBOX_TX_CLIENT_REQUIRED' })
      );
    }
  });

  test('缺少 query / null / undefined 一律抛 OUTBOX_TX_CLIENT_REQUIRED', () => {
    for (const bad of [null, undefined, 123, 'client', {}, { connect: () => {} }]) {
      expect(() => assertTransactionClient(bad)).toThrow(
        expect.objectContaining({ code: 'OUTBOX_TX_CLIENT_REQUIRED' })
      );
    }
  });

  test('不误伤轻量 mock `{ query: jest.fn() }`、带 release 的 PoolClient（即使同时有 connect/end）、基线无 end 的 fake pool', () => {
    const lightClient = { query: jest.fn() };
    expect(assertTransactionClient(lightClient)).toBe(lightClient);

    const poolClientLike = {
      query: jest.fn(),
      release: jest.fn(),
      connect: jest.fn(),
      end: jest.fn(),
    };
    expect(assertTransactionClient(poolClientLike)).toBe(poolClientLike);

    const legacyFakePool = {
      _state: {},
      query: jest.fn(),
      connect: jest.fn(),
    };
    expect(assertTransactionClient(legacyFakePool)).toBe(legacyFakePool);
  });

  test('replayOutbox 内部取出的 client 也强制要求事务 client：若 connect 返回 Pool 则拒绝 BEGIN 并安全结束', async () => {
    const connectSpy = jest.spyOn(realPool, 'connect');
    const querySpy = jest.spyOn(realPool, 'query');
    const fakeDbPool = { connect: jest.fn(async () => realPool) };
    await expect(
      replayOutbox({ dbPool: fakeDbPool, ids: [1], actorUserId: 1 })
    ).rejects.toMatchObject({ code: 'OUTBOX_TX_CLIENT_REQUIRED' });
    expect(querySpy).not.toHaveBeenCalledWith('BEGIN');
    querySpy.mockRestore();
    connectSpy.mockRestore();
  });

  test('enqueueOutbox 在合法 client 上正常写入与去重；参数非法仍报 INVALID_OUTBOX_EVENT', async () => {
    const client = makeMockClient(async (sql) => {
      if (String(sql).includes('INSERT INTO')) return { rows: [], rowCount: 0 };
      return { rows: [{ id: 555 }], rowCount: 1 };
    });
    const r = await enqueueOutbox(client, {
      aggregateType: 'activity',
      aggregateId: 42,
      syncRevision: 3,
      eventType: 'upsert',
      payload: { a: 1 },
    });
    expect(r).toEqual({ enqueued: false, id: 555, deduplicated: true });
    expect(client.query).toHaveBeenCalledTimes(2);
    expect(client.query.mock.calls[0][1]).toEqual(['activity', 42, 3, 'upsert', '{"a":1}']);

    await expect(
      enqueueOutbox(client, { aggregateType: 'bad_type', aggregateId: 1, syncRevision: 1 })
    ).rejects.toMatchObject({ errorCode: 'INVALID_OUTBOX_EVENT' });
  });
});

describe('PKG-1 outboxPublishers：四域纯函数入队参数透传与固定枚举', () => {
  test.each([
    ['enqueueActivityOutbox', AGGREGATE_TYPES.ACTIVITY],
    ['enqueueInductionLedgerOutbox', AGGREGATE_TYPES.INDUCTION_LEDGER],
    ['enqueuePatrolOutbox', AGGREGATE_TYPES.PATROL],
    ['enqueueHazardOutbox', AGGREGATE_TYPES.HAZARD],
  ])('%s 固定 aggregateType=%s，在传入 client 上调用 enqueueOutbox 并透传参数', async (fnName, aggType) => {
    const client = makeMockClient();
    const res = await publishers[fnName](client, {
      aggregateId: 777,
      syncRevision: 5,
      eventType: 'void',
      payload: { reason: 'unit' },
    });
    expect(res).toMatchObject({ enqueued: true });
    expect(client.query).toHaveBeenCalledTimes(1);
    expect(client.query.mock.calls[0][1]).toEqual([aggType, 777, 5, 'void', '{"reason":"unit"}']);
    // 绝不自开事务
    expect(client.query.mock.calls.some(([sql]) => /^(BEGIN|COMMIT|ROLLBACK)\b/.test(String(sql)))).toBe(false);
  });

  test('显式注入 enqueueFn 时原样透传 (client, event)，不做字段映射猜测', async () => {
    const client = { query: jest.fn() };
    const customEnvelope = { custom: true };
    const enqueueFn = jest.fn().mockResolvedValue(customEnvelope);
    const eventParams = { aggregateId: 321, syncRevision: 2, payload: { k: 'v' } };

    const out = await publishers.enqueuePatrolOutbox(client, eventParams, { enqueueFn });
    expect(out).toBe(customEnvelope);
    expect(enqueueFn).toHaveBeenCalledTimes(1);
    expect(enqueueFn).toHaveBeenCalledWith(client, {
      aggregateType: 'patrol',
      aggregateId: 321,
      syncRevision: 2,
      eventType: 'upsert',
      payload: { k: 'v' },
    });

    // 参数内注入 enqueueFn 同样支持
    await publishers.enqueueHazardOutbox(client, { ...eventParams, enqueueFn });
    expect(enqueueFn).toHaveBeenLastCalledWith(
      client,
      expect.objectContaining({ aggregateType: 'hazard', aggregateId: 321, syncRevision: 2 })
    );

    // Pool 传给默认 publisher 直接拒绝
    const poolLike = { query: jest.fn(), connect: jest.fn(), end: jest.fn() };
    await expect(
      publishers.enqueueActivityOutbox(poolLike, { aggregateId: 1, syncRevision: 1 })
    ).rejects.toMatchObject({ code: 'OUTBOX_TX_CLIENT_REQUIRED' });
  });
});
