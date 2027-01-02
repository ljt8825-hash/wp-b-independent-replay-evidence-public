'use strict';
const { resolveTestDatabaseName } = require('../../scripts/integration-gate');
const resolvedTestDb = resolveTestDatabaseName(process.env, 'test_hse_t0b_pkg3_01');
process.env.R03_TEST_PG_DBNAME = resolvedTestDb; process.env.DB_NAME = resolvedTestDb; process.env.DB_DATABASE = resolvedTestDb;
// PKG-3 专属隔离 PG 集成测试（默认 test_hse_t0b_pkg3_01，绝不访问生产库或任何非 test_* 库）。
// 覆盖：
// 1) external_record_map 真实唯一约束（uq_external_map_pg_target / ux_external_record_map_feishu_rec）下并发 upsert 幂等、
//    防指针静默覆盖（MAP_RECORD_POINTER_CONFLICT）、跨行远端指针冲突（23505）；
// 2) 重放清指针（clearPointerForReplay）业务键隔离性、目标表维度隔离性与事务可控性（不自行 commit）；
// 3) 只读对账 scanReconciliationDiffs 在真实库零 SQL 报错、只发 SELECT、产生准确差异统计；
// 4) advisory lock 互斥（lock_busy）与释放后可重新获取；
// 5) requeueMissingOutbox 未开 allowWrites 时零写入拒绝，开启显式授权+注入回调时去重补发。
// 可重复性：所有业务键/outbox/map 使用随机 RUN 标识与高段随机 pg_id，afterAll 精确清理，可连续运行多遍。
// 注意：XWP-13 并发 upsert 竞态属 P1-06 范围，本文件业务断言不做任何修改。

const crypto = require('crypto');
const { pool } = require('../../config/db');
const {
  findExternalPointer,
  listBusinessPointers,
  upsertExternalPointer,
  clearPointerForReplay,
  findStuckPointers,
} = require('../../services/externalRecordMapService');
const {
  scanReconciliationDiffs,
  requeueMissingOutbox,
} = require('../../services/outboxReconciliationService');

const EXPECTED_DB = process.env.R03_TEST_PG_DBNAME;
const RUN = crypto.randomBytes(6).toString('hex');
const APP_MAP = `appP3${RUN}`; // 18 字符 <= varchar(32)
const TBL_A = `tblP3A${RUN}`;
const TBL_B = `tblP3B${RUN}`;

let seq = 0;
const basePgId = 7_000_000_000 + Math.floor(Math.random() * 1_000_000) * 100;
const createdPgIds = new Set();
const createdOutboxIds = new Set();
const createdEmployeeIds = new Set();
const createdInductionEmpIds = new Set();

function nextPgId() {
  seq += 1;
  const id = basePgId + seq;
  createdPgIds.add(String(id));
  return id;
}

const SOURCES = [
  {
    aggregateType: 'induction_ledger',
    tableName: 'employee_induction_records',
    idColumn: 'employee_id',
    revisionColumn: 'sync_revision',
  },
];

async function insertOutbox({ pgId, syncRevision = 1, status = 'pending', lockedAtSql = 'NULL', eventType = 'upsert' }) {
  const lockedExpr = lockedAtSql === 'NULL' ? 'NULL' : lockedAtSql;
  const sql = `INSERT INTO public.pg_sync_outbox
     (aggregate_type, aggregate_id, sync_revision, event_type, status, locked_at, locked_by, payload)
   VALUES ('induction_ledger', $1::bigint, $2::bigint, $3::varchar, $4::varchar, ${lockedExpr},
           CASE WHEN $4::varchar = 'processing' THEN 'pkg3-test-lock' ELSE NULL END, $5::jsonb)
   RETURNING id, aggregate_id, sync_revision, status`;
  const res = await pool.query(sql, [
    String(pgId),
    syncRevision,
    eventType,
    status,
    JSON.stringify({ pkg3Run: RUN }),
  ]);
  const row = res.rows[0];
  createdOutboxIds.add(String(row.id));
  return row;
}

async function insertInductionBusinessRow(pgId = nextPgId(), syncRevision = 3) {
  const empRes = await pool.query(
    'INSERT INTO public.employee (employee_code, name, department) VALUES ($1, $2, $3) RETURNING id',
    [`E${RUN.slice(0, 8)}_${pgId.toString().slice(-6)}`.slice(0, 40), `PKG3测试${String(pgId).slice(-4)}`, 'PKG3隔离测试部门']
  );
  const empId = Number(empRes.rows[0].id);
  createdEmployeeIds.add(empId);
  createdInductionEmpIds.add(empId);
  await pool.query(
    `INSERT INTO public.employee_induction_records
       (employee_id, employee_name_snapshot, completion_method, completed_date, sync_revision, record_status)
     VALUES ($1, $2, 'review_approved', '2026-12-20', $3, 'active')`,
    [empId, `PKG3测试${String(empId).slice(-4)}`, syncRevision]
  );
  return empId;
}

beforeAll(async () => {
  const idRes = await pool.query('SELECT current_database() AS db');
  expect(idRes.rows[0].db).toBe(EXPECTED_DB);
  expect(idRes.rows[0].db).not.toBe('safety_dashboard');
  console.log(`[PKG3 PG IDENTITY] db=${idRes.rows[0].db} run=${RUN} appMap=${APP_MAP}`);
});

afterAll(async () => {
  try {
    // 精确清理本套件插入的数据（不影响基线数据）
    if (createdOutboxIds.size > 0) {
      await pool.query('DELETE FROM public.pg_sync_outbox WHERE id = ANY($1::bigint[])', [[...createdOutboxIds]]).catch(() => {});
    }
    await pool.query("DELETE FROM public.pg_sync_outbox WHERE payload->>'pkg3Run' = $1", [RUN]).catch(() => {});
    await pool.query('DELETE FROM public.external_record_map WHERE feishu_app_token = $1', [APP_MAP]).catch(() => {});
    for (const pgId of createdPgIds) {
      await pool.query('DELETE FROM public.external_record_map WHERE feishu_app_token = $1 AND pg_id = $2', [APP_MAP, pgId]).catch(() => {});
    }
    if (createdInductionEmpIds.size > 0) {
      await pool.query('DELETE FROM public.employee_induction_records WHERE employee_id = ANY($1::bigint[])', [[...createdInductionEmpIds]]).catch(() => {});
    }
    if (createdEmployeeIds.size > 0) {
      await pool.query('DELETE FROM public.employee WHERE id = ANY($1::bigint[])', [[...createdEmployeeIds]]).catch(() => {});
    }
  } finally {
    await pool.end().catch(() => {});
  }
});

describe('PKG-3 PG: 真实约束核验与映射指针并发幂等', () => {
  test('核实 external_record_map 真实主键、唯一约束、部分唯一索引与状态 CHECK 值', async () => {
    const cons = await pool.query(
      `SELECT conname, contype, pg_get_constraintdef(oid) AS def
         FROM pg_constraint
        WHERE conrelid = 'public.external_record_map'::regclass`
    );
    const byName = new Map(cons.rows.map((r) => [r.conname, r]));
    expect(byName.get('external_record_map_pkey').def).toBe('PRIMARY KEY (id)');
    expect(byName.get('uq_external_map_pg_target').def).toContain('UNIQUE (biz_type, pg_table, pg_id, feishu_app_token, feishu_table_id)');
    const statusCheck = byName.get('external_record_map_sync_status_check').def;
    for (const s of ['synced', 'pending', 'error', 'manual_review']) {
      expect(statusCheck).toContain(`'${s}'`);
    }
    expect(statusCheck).not.toContain("'failed'");

    const idx = await pool.query(`SELECT indexname FROM pg_indexes WHERE schemaname='public' AND tablename='external_record_map'`);
    expect(idx.rows.map((r) => r.indexname)).toContain('ux_external_record_map_feishu_rec');
  });

  test('5 个并发事务对同一业务键 upsert 同一远端指针后收敛为唯一有效记录', async () => {
    const pgId = nextPgId();
    const params = {
      bizType: 'induction_ledger',
      pgId,
      appToken: APP_MAP,
      tableId: TBL_A,
      feishuRecordId: 'rec_converged_001',
      lastSyncedSyncRevision: 5,
      syncHash: 'hash_a',
      syncStatus: 'synced',
    };

    async function runOne() {
      const c = await pool.connect();
      try {
        await c.query('BEGIN');
        const r = await upsertExternalPointer(c, params);
        await c.query('COMMIT');
        return r;
      } catch (e) {
        await c.query('ROLLBACK').catch(() => {});
        throw e;
      } finally {
        c.release();
      }
    }

    const results = await Promise.all(Array.from({ length: 5 }, () => runOne()));
    expect(results.every((r) => r.ok)).toBe(true);

    const all = await listBusinessPointers(pool, { bizType: 'induction_ledger', pgId });
    expect(all).toHaveLength(1);
    expect(all[0].feishu_record_id).toBe('rec_converged_001');
    expect(Number(all[0].last_synced_sync_revision)).toBe(5);

    // 同业务键不同目标表允许并存（复合业务唯一键含 feishu_app_token + feishu_table_id）
    await upsertExternalPointer(pool, { ...params, tableId: TBL_B, feishuRecordId: 'rec_target_b_002' });
    const twoTargets = await listBusinessPointers(pool, { bizType: 'induction_ledger', pgId });
    expect(twoTargets).toHaveLength(2);
  });

  test('并发竞争不同远端指针时绝不静默覆盖已绑定指针；跨行远端指针冲突落 23505 不可重试', async () => {
    const pgId = nextPgId();
    await upsertExternalPointer(pool, {
      bizType: 'induction_ledger',
      pgId,
      appToken: APP_MAP,
      tableId: TBL_A,
      feishuRecordId: 'rec_locked_first',
      lastSyncedSyncRevision: 2,
      syncStatus: 'synced',
    });

    // 试图改指到不同 feishu_record_id → 被拒绝且 DB 不变
    await expect(
      upsertExternalPointer(pool, {
        bizType: 'induction_ledger',
        pgId,
        appToken: APP_MAP,
        tableId: TBL_A,
        feishuRecordId: 'rec_hijack_attempt',
        lastSyncedSyncRevision: 3,
      })
    ).rejects.toMatchObject({ code: 'MAP_RECORD_POINTER_CONFLICT', retryable: false });

    const after = await findExternalPointer(pool, {
      bizType: 'induction_ledger',
      pgId,
      appToken: APP_MAP,
      tableId: TBL_A,
    });
    expect(after.feishu_record_id).toBe('rec_locked_first');

    // 另一个 PG 行试图绑定同一远端 feishu_record_id → 触发 ux_external_record_map_feishu_rec 23505
    const pgId2 = nextPgId();
    await expect(
      upsertExternalPointer(pool, {
        bizType: 'induction_ledger',
        pgId: pgId2,
        appToken: APP_MAP,
        tableId: TBL_A,
        feishuRecordId: 'rec_locked_first',
      })
    ).rejects.toMatchObject({
      code: 'MAP_RECORD_POINTER_CONFLICT',
      retryable: false,
      pgCode: '23505',
    });

    // 多线程并发竞争同一空闲指针（混合 rec_race_A / rec_race_B）：最终行数恒为 1 且指针一致
    const pgIdRace = nextPgId();
    async function raceOnce(recId) {
      const c = await pool.connect();
      try {
        await c.query('BEGIN');
        await upsertExternalPointer(c, {
          bizType: 'induction_ledger',
          pgId: pgIdRace,
          appToken: APP_MAP,
          tableId: TBL_A,
          feishuRecordId: recId,
        });
        await c.query('COMMIT');
        return 'ok';
      } catch (e) {
        await c.query('ROLLBACK').catch(() => {});
        return e.code;
      } finally {
        c.release();
      }
    }
    const raceResults = await Promise.all([
      raceOnce('rec_race_A'),
      raceOnce('rec_race_B'),
      raceOnce('rec_race_A'),
      raceOnce('rec_race_B'),
      raceOnce('rec_race_A'),
    ]);
    expect(raceResults).toContain('ok');
    for (const r of raceResults) {
      expect(r === 'ok' || r === 'MAP_RECORD_POINTER_CONFLICT').toBe(true);
    }
    const raceRows = await listBusinessPointers(pool, { bizType: 'induction_ledger', pgId: pgIdRace });
    expect(raceRows).toHaveLength(1);
    expect(['rec_race_A', 'rec_race_B']).toContain(raceRows[0].feishu_record_id);
  });

  test('重放清指针只清指定业务键/指定目标且由调用方控制事务回滚', async () => {
    const pgA = nextPgId();
    const pgB = nextPgId();
    for (const tbl of [TBL_A, TBL_B]) {
      await upsertExternalPointer(pool, {
        bizType: 'induction_ledger',
        pgId: pgA,
        appToken: APP_MAP,
        tableId: tbl,
        feishuRecordId: `rec_A_${tbl.slice(4, 6)}`,
        lastSyncedSyncRevision: 4,
        syncStatus: 'synced',
      });
    }
    await upsertExternalPointer(pool, {
      bizType: 'induction_ledger',
      pgId: pgB,
      appToken: APP_MAP,
      tableId: TBL_A,
      feishuRecordId: 'rec_B_target_a',
      lastSyncedSyncRevision: 9,
      syncStatus: 'synced',
    });

    // 指定目标清指针：只清 pgA 的 TBL_A，pgA 的 TBL_B 与 pgB 均不动
    const clearOne = await clearPointerForReplay(pool, {
      bizType: 'induction_ledger',
      pgId: pgA,
      appToken: APP_MAP,
      tableId: TBL_A,
      mode: 'reset',
    });
    expect(clearOne.cleared).toBe(1);
    expect(clearOne.rows[0].feishu_record_id).toBeNull();
    expect(clearOne.rows[0].sync_status).toBe('pending');

    expect(
      (await findExternalPointer(pool, { bizType: 'induction_ledger', pgId: pgA, appToken: APP_MAP, tableId: TBL_B })).feishu_record_id
    ).toContain('rec_A_');
    expect(
      (await findExternalPointer(pool, { bizType: 'induction_ledger', pgId: pgB, appToken: APP_MAP, tableId: TBL_A })).feishu_record_id
    ).toBe('rec_B_target_a');

    // 事务内清理 + ROLLBACK 不自行提交：验证原指针完整恢复
    const txClient = await pool.connect();
    try {
      await txClient.query('BEGIN');
      const inTx = await clearPointerForReplay(txClient, { bizType: 'induction_ledger', pgId: pgA, mode: 'reset' });
      expect(inTx.cleared).toBe(2);
      await txClient.query('ROLLBACK');
    } finally {
      txClient.release();
    }
    const restored = await findExternalPointer(pool, {
      bizType: 'induction_ledger',
      pgId: pgA,
      appToken: APP_MAP,
      tableId: TBL_B,
    });
    expect(restored.feishu_record_id).toContain('rec_A_');
    expect(restored.sync_status).toBe('synced');

    // 清指针后重新 upsert 新指针成功（不被旧非空指针保护阻挡，因为 reset 已置 NULL）
    await clearPointerForReplay(pool, { bizType: 'induction_ledger', pgId: pgA, appToken: APP_MAP, tableId: TBL_A });
    const reUpsert = await upsertExternalPointer(pool, {
      bizType: 'induction_ledger',
      pgId: pgA,
      appToken: APP_MAP,
      tableId: TBL_A,
      feishuRecordId: 'rec_after_replay_ok',
      syncStatus: 'synced',
      lastSyncedSyncRevision: 5,
    });
    expect(reUpsert.row.feishu_record_id).toBe('rec_after_replay_ok');

    // findStuckPointers 按真实 sync_status 查询且拒绝不存在的 'failed' 枚举
    await upsertExternalPointer(pool, {
      bizType: 'induction_ledger',
      pgId: pgB,
      appToken: APP_MAP,
      tableId: TBL_B,
      feishuRecordId: null,
      syncStatus: 'error',
      lastError: 'token=shouldHide123 模拟错误',
    });
    const stuck = await findStuckPointers(pool, { statuses: ['error', 'manual_review'], limit: 500 });
    const ourStuck = stuck.filter((r) => r.feishu_app_token === APP_MAP);
    expect(ourStuck.length).toBeGreaterThanOrEqual(1);
    expect(ourStuck.every((r) => ['error', 'manual_review'].includes(r.sync_status))).toBe(true);
    expect(ourStuck[0].last_error.includes('shouldHide123')).toBe(false);
    await expect(findStuckPointers(pool, { statuses: ['failed'] })).rejects.toMatchObject({
      code: 'INVALID_SYNC_STATUS',
    });
  });
});

describe('PKG-3 PG: 只读对账差异扫描、准确统计与 advisory lock 互斥', () => {
  let doneMissingPg;
  let doneSyncedPg;
  let stuckProcessingPg;
  let orphanOutboxPg;
  let bizLagEmpId;
  let nonOrphanEmpId;

  beforeAll(async () => {
    doneMissingPg = nextPgId();
    doneSyncedPg = nextPgId();
    stuckProcessingPg = nextPgId();
    orphanOutboxPg = 6_660_000_000 + Math.floor(Math.random() * 100000);

    // 1. done 但完全无 map → 差异
    await insertOutbox({ pgId: doneMissingPg, syncRevision: 2, status: 'done' });

    // 2. done 且有满足版本的 synced map → 非差异
    await insertOutbox({ pgId: doneSyncedPg, syncRevision: 2, status: 'done' });
    await upsertExternalPointer(pool, {
      bizType: 'induction_ledger',
      pgId: doneSyncedPg,
      appToken: APP_MAP,
      tableId: TBL_A,
      feishuRecordId: 'rec_done_synced_ok',
      lastSyncedSyncRevision: 2,
      syncStatus: 'synced',
    });

    // 3. 长期滞留 processing（locked_at 20 分钟前，超过 leaseMs=5min）→ 差异
    await insertOutbox({ pgId: stuckProcessingPg, syncRevision: 1, status: 'processing', lockedAtSql: "now() - interval '20 minutes'" });

    // 4. 业务行不存在的活跃 Outbox（孤儿）→ 差异
    await insertOutbox({ pgId: orphanOutboxPg, syncRevision: 1, status: 'pending' });

    // 5. 业务表有 sync_revision=5，map 只有 last_synced_sync_revision=1 → 版本落后差异
    bizLagEmpId = await insertInductionBusinessRow(nextPgId(), 5);
    await upsertExternalPointer(pool, {
      bizType: 'induction_ledger',
      pgId: bizLagEmpId,
      appToken: APP_MAP,
      tableId: TBL_A,
      feishuRecordId: 'rec_biz_lag_1',
      lastSyncedSyncRevision: 1,
      syncStatus: 'synced',
    });

    // 6. 业务表有行且 map 已同步到最新且无活跃孤儿 outbox → 不在业务差异中
    nonOrphanEmpId = await insertInductionBusinessRow(nextPgId(), 1);
    await upsertExternalPointer(pool, {
      bizType: 'induction_ledger',
      pgId: nonOrphanEmpId,
      appToken: APP_MAP,
      tableId: TBL_A,
      feishuRecordId: 'rec_non_orphan_ok',
      lastSyncedSyncRevision: 1,
      syncStatus: 'synced',
    });
  });

  test('scanReconciliationDiffs 在真实 PG 只执行 SELECT、不修改任何行且统计准确', async () => {
    const realClient = await pool.connect();
    const executedSql = [];
    const spyClient = {
      query: (sql, params) => {
        executedSql.push(String(sql));
        return realClient.query(sql, params);
      },
    };

    try {
      const report = await scanReconciliationDiffs({
        client: spyClient,
        aggregateType: 'induction_ledger',
        batchSize: 1000,
        sources: SOURCES,
      });

      // 全程只有 SELECT（外加会话锁/解锁 SELECT），无任何写库语句
      expect(executedSql.length).toBeGreaterThan(5);
      for (const s of executedSql) {
        expect(s.trim().toUpperCase().startsWith('SELECT')).toBe(true);
      }
      expect(executedSql.join('\n')).not.toMatch(/\b(INSERT\s+INTO|UPDATE\s+public|DELETE\s+FROM|TRUNCATE|ALTER\s+TABLE|DROP\s+TABLE)\b/i);

      expect(report.ok).toBe(true);
      expect(report.skipped).toBe(false);
      expect(report.dryRun).toBe(true);

      const doneIds = report.categories.done_but_missing_map.items.map((r) => String(r.aggregate_id));
      expect(doneIds).toContain(String(doneMissingPg));
      expect(doneIds).not.toContain(String(doneSyncedPg));

      const stuckIds = report.categories.stuck_processing_outbox.items.map((r) => String(r.aggregate_id));
      expect(stuckIds).toContain(String(stuckProcessingPg));

      const orphanIds = report.categories.orphan_outbox.items.map((r) => String(r.aggregate_id));
      expect(orphanIds).toContain(String(orphanOutboxPg));

      const lagIds = report.categories.map_revision_or_status_lag.items.map((r) => String(r.id));
      expect(lagIds).toContain(String(bizLagEmpId));
      expect(lagIds).not.toContain(String(nonOrphanEmpId));

      // 用独立直接 SQL 复核差异总数，断言对账服务 summary 给出精确一致的统计值
      const directDoneMissing = await pool.query(
        `SELECT COUNT(*)::int AS c FROM public.pg_sync_outbox o
          WHERE o.status = 'done' AND o.aggregate_type = 'induction_ledger'
            AND NOT EXISTS (
              SELECT 1 FROM public.external_record_map m
               WHERE m.biz_type = o.aggregate_type AND m.pg_id = o.aggregate_id
                 AND m.sync_status = 'synced' AND m.feishu_record_id IS NOT NULL
                 AND m.last_synced_sync_revision >= o.sync_revision
            )`
      );
      expect(report.summary.doneButMissingMap).toBe(directDoneMissing.rows[0].c);

      const directStuck = await pool.query(
        `SELECT COUNT(*)::int AS c FROM public.pg_sync_outbox
          WHERE status = 'processing' AND aggregate_type = 'induction_ledger'
            AND (locked_at IS NULL OR locked_at < now() - ($1::bigint * interval '1 millisecond'))`,
        [String(5 * 60 * 1000)]
      );
      expect(report.summary.stuckProcessing).toBe(directStuck.rows[0].c);

      // 不存在的表通过 sources 检查记入 sourcesSkipped 而不抛出 SQL 错误
      // （grid_inspection_records / hazards 在本隔离基线库不存在，用真实白名单源验证跳过逻辑）
      const withMissingTable = await scanReconciliationDiffs({
        pool,
        aggregateType: 'induction_ledger',
        sources: [
          ...SOURCES,
          { aggregateType: 'patrol', tableName: 'grid_inspection_records', idColumn: 'id', revisionColumn: 'sync_revision' },
        ],
      });
      expect(withMissingTable.skipped).toBe(false);
      expect(Array.isArray(withMissingTable.sourcesSkipped)).toBe(true);
      if (withMissingTable.sourcesSkipped.some((s) => s.tableName === 'grid_inspection_records')) {
        expect(withMissingTable.sourcesSkipped.find((s) => s.tableName === 'grid_inspection_records').reason).toBe('TABLE_NOT_FOUND');
      }
    } finally {
      realClient.release();
    }
  });

  test('pg_try_advisory_lock 互斥：第一个扫描持有期间第二个立即返回 lock_busy，结束后可再次获得', async () => {
    let releaseFirst;
    const gate = new Promise((resolve) => {
      releaseFirst = resolve;
    });
    let notifyLocked;
    const lockedPromise = new Promise((resolve) => {
      notifyLocked = resolve;
    });

    const firstPromise = scanReconciliationDiffs({
      pool,
      sources: SOURCES,
      hooks: {
        afterLockAcquired: async () => {
          notifyLocked();
          await gate;
        },
      },
    });

    await lockedPromise;
    const second = await scanReconciliationDiffs({ pool, sources: SOURCES });
    expect(second.skipped).toBe(true);
    expect(second.reason).toBe('lock_busy');

    releaseFirst();
    const firstResult = await firstPromise;
    expect(firstResult.ok).toBe(true);
    expect(firstResult.skipped).toBe(false);

    const third = await scanReconciliationDiffs({ pool, sources: SOURCES });
    expect(third.skipped).toBe(false);
    expect(third.ok).toBe(true);
  });

  test('requeueMissingOutbox 未开 allowWrites 时真实库零写入，显式开启+回调后去重补发', async () => {
    const targetPg = nextPgId();
    const beforeCount = await pool.query(
      `SELECT COUNT(*)::int AS c FROM public.pg_sync_outbox WHERE aggregate_type = 'induction_ledger' AND aggregate_id = $1`,
      [String(targetPg)]
    );

    const denied = await requeueMissingOutbox({
      pool,
      candidates: [{ aggregateType: 'induction_ledger', aggregateId: targetPg, syncRevision: 2 }],
    });
    expect(denied).toMatchObject({ ok: false, code: 'BUSINESS_DECISION_REQUIRED', enqueued: 0 });

    const afterDenyCount = await pool.query(
      `SELECT COUNT(*)::int AS c FROM public.pg_sync_outbox WHERE aggregate_type = 'induction_ledger' AND aggregate_id = $1`,
      [String(targetPg)]
    );
    expect(afterDenyCount.rows[0].c).toBe(beforeCount.rows[0].c);

    // 显式授权 + 注入事务入队回调：候选含 2 个，但第 2 个预置活跃 outbox 验证去重跳过
    const busyPg = nextPgId();
    await insertOutbox({ pgId: busyPg, syncRevision: 2, status: 'pending' });

    const allowed = await requeueMissingOutbox({
      pool,
      allowWrites: true,
      candidates: [
        { aggregateType: 'induction_ledger', aggregateId: targetPg, syncRevision: 2 },
        { aggregateType: 'induction_ledger', aggregateId: busyPg, syncRevision: 2 },
      ],
      enqueueFn: async (txClient, item) => {
        const r = await txClient.query(
          `INSERT INTO public.pg_sync_outbox
             (aggregate_type, aggregate_id, sync_revision, event_type, payload)
           VALUES ($1, $2, $3, $4, $5::jsonb)
           ON CONFLICT DO NOTHING
           RETURNING id`,
          [
            item.aggregateType,
            String(item.aggregateId),
            item.syncRevision,
            item.eventType,
            JSON.stringify({ pkg3Run: RUN, requeuedBy: 'pkg3-test' }),
          ]
        );
        if (r.rows && r.rows[0]) createdOutboxIds.add(String(r.rows[0].id));
        return { enqueued: r.rows.length > 0 };
      },
    });
    expect(allowed.ok).toBe(true);
    expect(allowed.attempted).toBe(2);
    expect(allowed.enqueued).toBe(1);
    expect(allowed.skippedActive).toBe(1);

    const checkTarget = await pool.query(
      `SELECT sync_revision, status FROM public.pg_sync_outbox WHERE aggregate_type = 'induction_ledger' AND aggregate_id = $1 AND payload->>'requeuedBy' = 'pkg3-test'`,
      [String(targetPg)]
    );
    expect(checkTarget.rows).toHaveLength(1);
    expect(Number(checkTarget.rows[0].sync_revision)).toBe(2);
  });
});
