'use strict';

const { Pool } = require('pg');
const { enqueueOutboxNextRevision } = require('../services/syncOutboxService');

describe('FIX03 enqueueOutboxNextRevision（事务内原子分配 revision）', () => {
  test('拒绝 pg.Pool，且不触发 query', async () => {
    const pool = new Pool({ host: '127.0.0.1', port: 1, user: 'none', database: 'none' });
    const querySpy = jest.spyOn(pool, 'query');
    await expect(
      enqueueOutboxNextRevision(pool, { aggregateType: 'hazard', aggregateId: 1 })
    ).rejects.toMatchObject({ errorCode: 'OUTBOX_TX_CLIENT_REQUIRED' });
    expect(querySpy).not.toHaveBeenCalled();
    await pool.end().catch(() => {});
  });

  test('在事务 client 上以单条 INSERT 原子计算 MAX+1 并返回 revision', async () => {
    const client = {
      query: jest.fn().mockResolvedValue({ rows: [{ id: '42', sync_revision: '7' }], rowCount: 1 }),
    };
    const r = await enqueueOutboxNextRevision(client, {
      aggregateType: 'hazard',
      aggregateId: 15,
      payload: { source: 'hse_express', action: 'state_change' },
    });
    expect(r).toEqual({ enqueued: true, id: '42', syncRevision: 7, deduplicated: false });
    const [sql, params] = client.query.mock.calls[0];
    expect(String(sql)).toContain('COALESCE(MAX(sync_revision), 0) + 1');
    expect(String(sql)).toContain('ON CONFLICT DO NOTHING');
    expect(params).toEqual([
      'hazard',
      15,
      'upsert',
      JSON.stringify({ source: 'hse_express', action: 'state_change' }),
    ]);
  });

  test('冲突去重返回 deduplicated，不伪造成功事件 id', async () => {
    const client = { query: jest.fn().mockResolvedValue({ rows: [], rowCount: 0 }) };
    const r = await enqueueOutboxNextRevision(client, {
      aggregateType: 'hazard',
      aggregateId: 15,
      eventType: 'void',
    });
    expect(r).toEqual({ enqueued: false, id: null, syncRevision: null, deduplicated: true });
  });
});