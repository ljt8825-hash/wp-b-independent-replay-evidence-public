'use strict';

/**
 * W2-D01 / XWP-13 并发验收（仅本地 test_* 隔离库）：
 * - 同键 20×5 并发收敛（含外层事务持锁 50ms 后提交）
 * - 50 组×5 不同业务键争抢同一 feishu_record_id：每组 1 胜 4 受控 MAP_RECORD_POINTER_CONFLICT
 * - 并发 5 个不同业务键抢已绑定指针：全拒且原绑定不变
 * - 混合 A/B 同键 20 组 + NULL 指针状态上报保留已绑非空指针 + 非目标 23505 分类
 * 全部测试内零重试、零 skip/todo。
 */
const crypto = require('crypto');
const { pool } = require('../config/db');
const {
  upsertExternalPointer,
  findExternalPointer,
  ExternalRecordMapError,
} = require('../services/externalRecordMapService');

const EXPECTED_DB = process.env.R03_TEST_PG_DBNAME || 'test_w2prep_d_w2d01';
const RUN = crypto.randomBytes(5).toString('hex');
const APP = `appW2D01${RUN}`;
const TBL = `tblW2D01${RUN}`;
let nextId = 810000000 + (parseInt(RUN.slice(0, 5), 16) % 1000000);

function newPgId() {
  nextId += 1;
  return String(nextId);
}

function baseParams(pgId, extra = {}) {
  return {
    bizType: 'activity',
    pgTable: 'training_activity_records',
    pgId,
    appToken: APP,
    tableId: TBL,
    ...extra,
  };
}

async function withTx(fn) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const out = await fn(client);
    await client.query('COMMIT');
    return out;
  } catch (e) {
    try { await client.query('ROLLBACK'); } catch (_) { /* ignore */ }
    throw e;
  } finally {
    client.release();
  }
}

describe('W2-D01 XWP-13 external_record_map 并发原子收敛与冲突分类', () => {
  beforeAll(async () => {
    const cur = await pool.query('SELECT current_database() AS db');
    expect(cur.rows[0].db).toBe(EXPECTED_DB);
    expect(EXPECTED_DB).toMatch(/^test_/);
    expect(EXPECTED_DB).not.toBe('safety_dashboard');
  });

  afterAll(async () => {
    try {
      await pool.query('DELETE FROM public.external_record_map WHERE feishu_app_token = $1', [APP]);
    } finally {
      await pool.end();
    }
  });

  test('20 轮×5 同键并发收敛：id 全部相等、DB 行数 1、预置 attachment_sync_state 不被误擦', async () => {
    for (let round = 0; round < 20; round++) {
      const pgId = newPgId();
      const presetState = { preset: true, round, owner: 'w2d01' };
      await upsertExternalPointer(pool, baseParams(pgId, {
        syncStatus: 'pending',
        attachmentSyncState: presetState,
        lastSyncedSyncRevision: 0,
      }));
      const rec = `recA${RUN}${round}`.slice(0, 32);
      const results = await Promise.all(Array.from({ length: 5 }, (_, i) => upsertExternalPointer(pool, baseParams(pgId, {
        feishuRecordId: rec,
        syncStatus: 'synced',
        lastSyncedSyncRevision: round + i + 1,
        syncHash: `hash_${round}_${i}_${RUN}`.slice(0, 64),
        lastError: i === 0 ? 'noise-error-a' : null,
      }))));
      const ids = new Set(results.map((r) => String(r.row.id)));
      expect(ids.size).toBe(1);
      expect(results.every((r) => r.ok === true)).toBe(true);
      const dbRows = await pool.query(
        'SELECT id, feishu_record_id, attachment_sync_state, sync_status, last_synced_sync_revision FROM public.external_record_map WHERE biz_type=$1 AND pg_table=$2 AND pg_id=$3 AND feishu_app_token=$4 AND feishu_table_id=$5',
        ['activity', 'training_activity_records', pgId, APP, TBL]
      );
      expect(dbRows.rows).toHaveLength(1);
      expect(dbRows.rows[0].id).toBe(results[0].row.id);
      expect(dbRows.rows[0].feishu_record_id).toBe(rec);
      expect(dbRows.rows[0].attachment_sync_state).toEqual(presetState);
      expect(dbRows.rows[0].sync_status).toBe('synced');
    }
  });

  test('20 轮×5 外层事务持锁约 50ms 后提交：同键并发收敛为 1 行且指针/版本正确', async () => {
    for (let round = 0; round < 20; round++) {
      const pgId = newPgId();
      const rec = `recT${RUN}${round}`.slice(0, 32);
      await upsertExternalPointer(pool, baseParams(pgId, { feishuRecordId: rec, syncStatus: 'synced', lastSyncedSyncRevision: 1 }));
      const results = await Promise.all(Array.from({ length: 5 }, (_, i) => withTx(async (client) => {
        const r = await upsertExternalPointer(client, baseParams(pgId, {
          feishuRecordId: rec,
          syncStatus: 'synced',
          lastSyncedSyncRevision: 10 + round + i,
          syncHash: `tx_${round}_${i}_${RUN}`.slice(0, 64),
        }));
        await new Promise((resolve) => setTimeout(resolve, 50));
        return r;
      })));
      expect(new Set(results.map((r) => String(r.row.id))).size).toBe(1);
      const dbRows = await pool.query(
        'SELECT id, feishu_record_id, sync_status, last_synced_sync_revision FROM public.external_record_map WHERE feishu_app_token=$1 AND feishu_table_id=$2 AND pg_id=$3',
        [APP, TBL, pgId]
      );
      expect(dbRows.rows).toHaveLength(1);
      expect(dbRows.rows[0].feishu_record_id).toBe(rec);
      expect(dbRows.rows[0].sync_status).toBe('synced');
      expect(Number(dbRows.rows[0].last_synced_sync_revision)).toBeGreaterThanOrEqual(10 + round);
    }
  });

  test('50 组×5 不同 pg_target 争抢同一 feishu_record_id：每组恰 1 胜 4 受控拒绝，无死锁，败者 0 行', async () => {
    for (let group = 0; group < 50; group++) {
      const sharedRec = `recS${RUN}${group}`.slice(0, 32);
      const ids = Array.from({ length: 5 }, () => newPgId());
      const settled = await Promise.allSettled(ids.map((pgId) => upsertExternalPointer(pool, baseParams(pgId, {
        feishuRecordId: sharedRec,
        syncStatus: 'synced',
        lastSyncedSyncRevision: 1,
      }))));
      const winners = settled.map((s, i) => ({ s, i })).filter((x) => x.s.status === 'fulfilled');
      const losers = settled.map((s, i) => ({ s, i })).filter((x) => x.s.status === 'rejected');
      expect(winners).toHaveLength(1);
      expect(losers).toHaveLength(4);
      for (const loser of losers) {
        const err = loser.s.reason;
        expect(err).toBeInstanceOf(ExternalRecordMapError);
        expect(err.code).toBe('MAP_RECORD_POINTER_CONFLICT');
        expect(err.retryable).toBe(false);
        expect(err.pgCode).toBe('23505');
        expect(err.constraint).toBe('ux_external_record_map_feishu_rec');
      }
      const winnerPgId = ids[winners[0].i];
      const winnerRowId = winners[0].s.value.row.id;
      const dbRows = await pool.query(
        'SELECT id, pg_id FROM public.external_record_map WHERE biz_type=$1 AND feishu_app_token=$2 AND feishu_table_id=$3 AND feishu_record_id=$4',
        ['activity', APP, TBL, sharedRec]
      );
      expect(dbRows.rows).toHaveLength(1);
      expect(String(dbRows.rows[0].id)).toBe(String(winnerRowId));
      expect(String(dbRows.rows[0].pg_id)).toBe(winnerPgId);
      for (const loser of losers) {
        const loserPgId = ids[loser.i];
        const loserRows = await pool.query(
          'SELECT COUNT(*)::int AS c FROM public.external_record_map WHERE feishu_app_token=$1 AND feishu_table_id=$2 AND pg_id=$3',
          [APP, TBL, loserPgId]
        );
        expect(loserRows.rows[0].c).toBe(0);
      }
      const alive = await pool.query('SELECT 1 AS ok');
      expect(alive.rows[0].ok).toBe(1);
    }
  });

  test('并发 5 个不同业务键抢已绑定指针：0 成功、5 受控拒绝、原绑定不变', async () => {
    const originalPgId = newPgId();
    const boundRec = `recB${RUN}`.slice(0, 32);
    const original = await upsertExternalPointer(pool, baseParams(originalPgId, {
      feishuRecordId: boundRec, syncStatus: 'synced', lastSyncedSyncRevision: 7,
    }));
    const rivalIds = Array.from({ length: 5 }, () => newPgId());
    const settled = await Promise.allSettled(rivalIds.map((pgId) => upsertExternalPointer(pool, baseParams(pgId, {
      feishuRecordId: boundRec, syncStatus: 'synced', lastSyncedSyncRevision: 1,
    }))));
    expect(settled.every((s) => s.status === 'rejected')).toBe(true);
    for (const s of settled) {
      expect(s.reason).toBeInstanceOf(ExternalRecordMapError);
      expect(s.reason.code).toBe('MAP_RECORD_POINTER_CONFLICT');
      expect(s.reason.pgCode).toBe('23505');
      expect(s.reason.constraint).toBe('ux_external_record_map_feishu_rec');
    }
    const originalAfter = await findExternalPointer(pool, baseParams(originalPgId));
    expect(String(originalAfter.id)).toBe(String(original.row.id));
    expect(originalAfter.feishu_record_id).toBe(boundRec);
    for (const pgId of rivalIds) {
      expect(await findExternalPointer(pool, baseParams(pgId))).toBeNull();
    }
  });

  test('混合 A/B 同键 20 组：非空指针并发与 NULL 状态上报均成功且保留已绑指针', async () => {
    for (let round = 0; round < 20; round++) {
      const pgId = newPgId();
      const rec = `recM${RUN}${round}`.slice(0, 32);
      await upsertExternalPointer(pool, baseParams(pgId, { feishuRecordId: rec, syncStatus: 'synced', lastSyncedSyncRevision: 1 }));
      const operations = [
        () => upsertExternalPointer(pool, baseParams(pgId, { feishuRecordId: null, syncStatus: 'pending', lastSyncedSyncRevision: 2 })),
        () => upsertExternalPointer(pool, baseParams(pgId, { feishuRecordId: rec, syncStatus: 'synced', lastSyncedSyncRevision: 3 })),
        () => upsertExternalPointer(pool, baseParams(pgId, { syncStatus: 'pending' })),
        () => upsertExternalPointer(pool, baseParams(pgId, { feishuRecordId: rec, syncStatus: 'synced', lastSyncedSyncRevision: 4 })),
        () => upsertExternalPointer(pool, baseParams(pgId, { feishuRecordId: '', syncStatus: 'pending' })),
      ];
      const results = await Promise.all(operations.map((fn) => fn()));
      expect(results.every((r) => r.ok === true)).toBe(true);
      const row = await findExternalPointer(pool, baseParams(pgId));
      expect(row.feishu_record_id).toBe(rec);
      expect(row.attachment_sync_state).toEqual({});
    }
  });

  test('非目标 23505 精确分类为 MAP_DB_CONSTRAINT_VIOLATION（不误标指针抢占、不泄裸 pg Error）', async () => {
    const fakeDb = {
      query: async () => {
        const err = new Error('duplicate key value violates unique constraint "uq_external_map_pg_target"');
        err.code = '23505';
        err.constraint = 'uq_external_map_pg_target';
        throw err;
      },
    };
    let caught = null;
    try {
      await upsertExternalPointer(fakeDb, baseParams(newPgId(), {
        feishuRecordId: `recN${RUN}`.slice(0, 32),
        syncStatus: 'synced',
      }));
    } catch (e) {
      caught = e;
    }
    expect(caught).toBeInstanceOf(ExternalRecordMapError);
    expect(caught.code).toBe('MAP_DB_CONSTRAINT_VIOLATION');
    expect(caught.retryable).toBe(false);
    expect(caught.pgCode).toBe('23505');
    expect(caught.constraint).toBe('uq_external_map_pg_target');
  });
});