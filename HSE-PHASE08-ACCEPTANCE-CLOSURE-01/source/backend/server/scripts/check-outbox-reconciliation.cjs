#!/usr/bin/env node
'use strict';

/**
 * T5 Outbox / 外部映射只读对账 CLI（独立脚本，不挂载 app.js、不接调度器）。
 *
 * 安全边界：
 * 1. 必须显式传入 --db <name>，绝不加载 .env，也绝不使用进程环境变量里的库名作为默认库。
 * 2. 建立连接前强校验：库名必须匹配 /^test_[a-zA-Z0-9_]+$/ 且不等于 safety_dashboard，
 *    否则以退出码 2 终止且不构造、不连接任何数据库客户端。
 * 3. 连接后先核对 current_database() 与 --db 完全一致，再开启 BEGIN TRANSACTION READ ONLY
 *    并核对 SHOW transaction_read_only = on；结束时 ROLLBACK 并关闭客户端。
 *    - 整个扫描与补充统计均在同一个只读事务内执行，PG 层面对任何数据变更直接报错（SQLSTATE 25006）。
 *    - scanReconciliationDiffs 以 { client } 方式调用：service 内部只执行 SELECT 与
 *      会话级 pg_try_advisory_lock / pg_advisory_unlock（PG 17 实测在只读事务内可正常执行），
 *      不会调用 pool.connect() 或 client.release()，不会破坏只读事务。
 * 4. 仅做只读对账展示：只做读取，不做任何补偿入队或重发；不加载任何飞书客户端，不发任何外部网络请求。
 * 5. stdout 恒为单行合法 JSON；中文人类可读摘要（多行 "- 指标: 值"）输出到 stderr。
 *    发现差异本身属于正常对账结果（hasDiffs=true），退出码仍为 0；仅执行错误退出非 0。
 */

const { scanReconciliationDiffs } = require('../services/outboxReconciliationService');
const { isValidTestPort, resolveTestPort } = require('./integration-gate');

const TEST_DB_RE = /^test_[a-zA-Z0-9_]+$/;
const FORBIDDEN_DB_NAMES = new Set(['safety_dashboard']);
const DEFAULT_HOST = '127.0.0.1';
const DEFAULT_USER = 'postgres';
const DEFAULT_TIMEOUT_MS = 15000;
const DEFAULT_DETAIL_LIMIT = 1000;
const MAX_DETAIL_LIMIT = 10000;

const SOURCE_TABLES = Object.freeze([
  Object.freeze({ tableName: 'training_activity_records', aggregateType: 'activity', idColumn: 'id' }),
  Object.freeze({ tableName: 'employee_induction_records', aggregateType: 'induction_ledger', idColumn: 'employee_id' }),
  Object.freeze({ tableName: 'grid_inspection_records', aggregateType: 'patrol', idColumn: 'id' }),
  Object.freeze({ tableName: 'hazards', aggregateType: 'hazard', idColumn: 'id' }),
]);

// 表名/列名全部来自上方硬编码白名单，运行时不拼接任何外部输入。
const MISSING_OUTBOX_EVENT_SQL = Object.freeze({
  training_activity_records: `SELECT b.id::text AS id, 'activity'::text AS aggregate_type, 'training_activity_records'::text AS table_name,
       b.sync_revision::text AS sync_revision, COUNT(*) OVER()::int AS total_matches
  FROM public.training_activity_records b
 WHERE NOT EXISTS (
   SELECT 1 FROM public.pg_sync_outbox o
    WHERE o.aggregate_type = 'activity' AND o.aggregate_id = b.id
 )
 ORDER BY b.id ASC
 LIMIT $1`,
  employee_induction_records: `SELECT b.employee_id::text AS id, 'induction_ledger'::text AS aggregate_type, 'employee_induction_records'::text AS table_name,
       b.sync_revision::text AS sync_revision, COUNT(*) OVER()::int AS total_matches
  FROM public.employee_induction_records b
 WHERE NOT EXISTS (
   SELECT 1 FROM public.pg_sync_outbox o
    WHERE o.aggregate_type = 'induction_ledger' AND o.aggregate_id = b.employee_id
 )
 ORDER BY b.employee_id ASC
 LIMIT $1`,
  grid_inspection_records: `SELECT b.id::text AS id, 'patrol'::text AS aggregate_type, 'grid_inspection_records'::text AS table_name,
       b.sync_revision::text AS sync_revision, COUNT(*) OVER()::int AS total_matches
  FROM public.grid_inspection_records b
 WHERE NOT EXISTS (
   SELECT 1 FROM public.pg_sync_outbox o
    WHERE o.aggregate_type = 'patrol' AND o.aggregate_id = b.id
 )
 ORDER BY b.id ASC
 LIMIT $1`,
  hazards: `SELECT b.id::text AS id, 'hazard'::text AS aggregate_type, 'hazards'::text AS table_name,
       b.sync_revision::text AS sync_revision, COUNT(*) OVER()::int AS total_matches
  FROM public.hazards b
 WHERE NOT EXISTS (
   SELECT 1 FROM public.pg_sync_outbox o
    WHERE o.aggregate_type = 'hazard' AND o.aggregate_id = b.id
 )
 ORDER BY b.id ASC
 LIMIT $1`,
});

const POINTER_DIFF_SQL = `SELECT o.id::text AS outbox_id, o.aggregate_type, o.aggregate_id::text AS aggregate_id,
       o.sync_revision::text AS sync_revision, o.event_type, COUNT(*) OVER()::int AS total_matches
  FROM public.pg_sync_outbox o
 WHERE o.status = 'done'
   AND NOT EXISTS (
     SELECT 1 FROM public.external_record_map m
      WHERE m.biz_type = o.aggregate_type
        AND m.pg_id = o.aggregate_id
        AND m.sync_status = 'synced'
        AND m.feishu_record_id IS NOT NULL
        AND m.last_synced_sync_revision >= o.sync_revision
   )
 ORDER BY o.id ASC
 LIMIT $1`;

// ux_external_record_map_feishu_rec 为 (biz_type, feishu_app_token, feishu_table_id, feishu_record_id)
// 的 partial 唯一索引（WHERE feishu_record_id IS NOT NULL）：同 biz_type 内唯一由 DB 保证；
// 跨 biz_type 共享同一飞书 record_id 不被该索引禁止，故按三列分组可检出跨 biz_type 重复映射。
const DUPLICATE_MAPPING_SQL = `SELECT g.feishu_app_token, g.feishu_table_id, g.feishu_record_id, g.row_count, g.map_ids, g.biz_types,
       COUNT(*) OVER()::int AS total_groups
  FROM (
    SELECT feishu_app_token, feishu_table_id, feishu_record_id,
           COUNT(*)::int AS row_count,
           array_agg(id::text ORDER BY id) AS map_ids,
           array_agg(biz_type ORDER BY biz_type) AS biz_types
      FROM public.external_record_map
     WHERE feishu_record_id IS NOT NULL
     GROUP BY feishu_app_token, feishu_table_id, feishu_record_id
    HAVING COUNT(*) > 1
  ) g
 ORDER BY g.feishu_app_token, g.feishu_table_id, g.feishu_record_id
 LIMIT $1`;

const DUPLICATE_MAPPING_NOTE =
  '按 (feishu_app_token, feishu_table_id, feishu_record_id) 分组（排除 NULL feishu_record_id）。' +
  '唯一索引 ux_external_record_map_feishu_rec 包含 biz_type：同一 biz_type 内的重复由 DB 唯一约束保证为 0（无法插入）；' +
  '跨 biz_type 指向同一飞书 record_id 的重复不被该唯一索引禁止，由本查询如实检出并返回（若无跨 biz_type 重复则为空数组）。';

const DUPLICATE_BUSINESS_NOTE =
  '唯一约束 uq_external_map_pg_target (biz_type, pg_table, pg_id, feishu_app_token, feishu_table_id) ' +
  '保证同一业务目标重复映射在 DB 层为 0；scanReconciliationDiffs 中的 duplicate_active_map 仅作防御性复核。';

const HELP_LINES = Object.freeze([
  'Outbox / 外部映射只读对账 CLI（仅用于 test_* 隔离测试库）',
  '用法: node scripts/check-outbox-reconciliation.cjs --db <test_库名> [选项]',
  '必选:',
  '  --db <name>          目标测试库名，必须匹配 ^test_[a-zA-Z0-9_]+$ 且不为 safety_dashboard（无默认值）',
  '可选:',
  '  --host <host>        默认 127.0.0.1',
  '  --port <port>        必填；1024..65535 且不得为 5432（无默认值，拒绝回落 5432）',
  '  --user <user>        默认 postgres',
  '  --password <pwd>     默认不传（仅显式指定时传给客户端）',
  '  --timeout-ms <ms>    连接超时毫秒数，默认 15000',
  '  --batch-size <n>     透传给只读扫描的 batchSize（正整数）',
  '  --json               兼容标志（stdout 始终只输出 JSON）',
  '  --help               输出本说明到 stderr（stdout 保持为空）并以 0 退出',
  '退出码: 0=扫描完成（含发现差异，见 hasDiffs）；2=参数或库名非法（未连接）；3=库名二次核对不一致；1=其他执行错误',
]);

function isValidTestDatabaseName(name) {
  return typeof name === 'string' && TEST_DB_RE.test(name) && !FORBIDDEN_DB_NAMES.has(name);
}

function parseArgs(argv) {
  const opts = {
    help: false,
    json: false,
    db: undefined,
    host: DEFAULT_HOST,
    port: undefined,
    user: DEFAULT_USER,
    password: undefined,
    timeoutMs: String(DEFAULT_TIMEOUT_MS),
    batchSize: undefined,
  };
  const argErrors = [];
  const valueFlags = new Map([
    ['--db', 'db'],
    ['--host', 'host'],
    ['--port', 'port'],
    ['--user', 'user'],
    ['--password', 'password'],
    ['--timeout-ms', 'timeoutMs'],
    ['--batch-size', 'batchSize'],
  ]);

  const list = Array.isArray(argv) ? argv : [];
  for (let i = 0; i < list.length; i += 1) {
    const raw = String(list[i]);
    if (raw === '--help' || raw === '-h') {
      opts.help = true;
      continue;
    }
    if (raw === '--json') {
      opts.json = true;
      continue;
    }
    if (!raw.startsWith('--')) {
      argErrors.push(`无法识别的位置参数: ${raw}`);
      continue;
    }
    let flag = raw;
    let value;
    const eq = raw.indexOf('=');
    if (eq !== -1) {
      flag = raw.slice(0, eq);
      value = raw.slice(eq + 1);
    } else if (i + 1 < list.length && !String(list[i + 1]).startsWith('--')) {
      value = String(list[i + 1]);
      i += 1;
    }

    if (!valueFlags.has(flag)) {
      argErrors.push(`未知参数: ${flag}`);
      continue;
    }
    const key = valueFlags.get(flag);
    if (value === undefined) {
      opts[key] = key === 'db' ? undefined : opts[key];
      argErrors.push(`参数 ${flag} 缺少取值`);
      continue;
    }
    opts[key] = value;
  }

  if (opts.port !== undefined && opts.port !== null) {
    const portStr = String(opts.port);
    if (!isValidTestPort(portStr)) {
      argErrors.push(`--port 必须为 1024..65535 且不得为默认 5432: ${portStr}`);
    }
  }
  if (opts.timeoutMs !== undefined && opts.timeoutMs !== null) {
    const tStr = String(opts.timeoutMs);
    if (!/^\d+$/.test(tStr) || Number(tStr) <= 0) {
      argErrors.push(`--timeout-ms 必须为正整数: ${tStr}`);
    }
  }
  if (opts.batchSize !== undefined && opts.batchSize !== null) {
    const bStr = String(opts.batchSize);
    if (!/^\d+$/.test(bStr) || Number(bStr) <= 0) {
      argErrors.push(`--batch-size 必须为正整数: ${bStr}`);
    }
  }

  return { opts, argErrors };
}

function defaultClientFactory(config) {
  // 延迟加载 pg：非法库名路径根本不会执行到这里，也不会构造 pg.Client / Pool。
  const { Client } = require('pg');
  return new Client(config);
}

function safeErrorMessage(err) {
  if (!err) return '未知错误';
  const msg = err instanceof Error ? err.message : String(err.message || err);
  return msg.slice(0, 1000);
}

function toCount(rows, field) {
  if (!rows || rows.length === 0) return 0;
  return Number(rows[0][field] || 0);
}

function stripWindowFields(rows, extraKey) {
  return (rows || []).map((r) => {
    const copy = { ...r };
    delete copy.total_matches;
    if (extraKey) delete copy[extraKey];
    return copy;
  });
}

function buildStatusCountMap(rows, keyField) {
  const out = {};
  for (const r of rows || []) {
    if (r && r[keyField] !== undefined && r[keyField] !== null) {
      out[String(r[keyField])] = Number(r.count) || 0;
    }
  }
  return out;
}

function formatStatusMap(obj) {
  const entries = Object.entries(obj || {});
  if (entries.length === 0) return '无记录';
  return entries.map(([k, v]) => `${k}=${v}`).join(', ');
}

function formatHumanSummary(payload) {
  const s = payload.summary || {};
  const d = payload.details || {};
  const lines = [
    `- 报告标题: Outbox / 外部映射只读对账报告`,
    `- 目标数据库: ${payload.database}`,
    `- 只读事务状态: transaction_read_only=${d.transactionReadOnly || 'on'} (readOnly=${payload.readOnly})`,
    `- 是否存在差异(hasDiffs): ${payload.hasDiffs}`,
    `- 缺失事件(业务有行但缺Outbox事件): ${s.missingEvents}`,
    `- 外部指针差异(done缺有效map或版本落后等): ${s.pointerDifferences}`,
    `- 重复映射(跨biz_type同飞书记录ID分组): ${s.duplicateMappings}`,
    `- 业务缺失map或版本落后(service口径): ${s.businessMissingOrStaleMap}`,
    `- done但缺有效map(service口径): ${s.doneButMissingMap}`,
    `- 滞留processing的Outbox(service口径): ${s.stuckProcessing}`,
    `- 孤儿活跃Outbox(service口径): ${s.orphanOutbox}`,
    `- synced但缺feishu_record_id的map(service口径): ${s.mapSyncedWithoutRecordId}`,
    `- Outbox状态计数: ${formatStatusMap(s.outboxByStatus)}`,
    `- Map同步状态计数: ${formatStatusMap(s.mapBySyncStatus)}`,
    `- 退出码说明: 发现差异不影响退出码(0=扫描执行成功，非0=执行错误)`,
  ];
  return lines.join('\n') + '\n';
}

/**
 * 可注入的只读对账主流程（不写 stdout/stderr，返回 { exitCode, payload, humanSummary?, errorText? }）。
 * deps:
 *   - clientFactory(config): 返回具备 connect/query/end 的客户端（默认 new pg.Client）
 *   - scanReconciliationDiffs(options): 默认 service 的 scanReconciliationDiffs
 */
async function runReconciliationCheck(rawOptions = {}, deps = {}) {
  const opts = {
    db: rawOptions.db,
    host: rawOptions.host || DEFAULT_HOST,
    port: rawOptions.port,
    user: rawOptions.user || DEFAULT_USER,
    password: rawOptions.password,
    timeoutMs: rawOptions.timeoutMs === undefined ? DEFAULT_TIMEOUT_MS : rawOptions.timeoutMs,
    batchSize: rawOptions.batchSize,
  };

  if (!isValidTestDatabaseName(opts.db)) {
    const shownDb = opts.db === undefined ? null : opts.db;
    return {
      exitCode: 2,
      payload: {
        ok: false,
        code: 'INVALID_TEST_DATABASE_NAME',
        database: shownDb,
        connected: false,
      },
      humanSummary: null,
      errorText:
        `数据库名不合法：必须显式传入 --db，且匹配 ^test_[a-zA-Z0-9_]+$、不能为 safety_dashboard。` +
        `当前 --db=${shownDb === null ? '(未传)' : JSON.stringify(shownDb)}。已在连接前拒绝，未创建任何数据库连接。`,
    };
  }

  const timeoutNum = Number(opts.timeoutMs);
  const paramErrors = [];
  let portNum;
  try {
    if (opts.port === undefined || opts.port === null || opts.port === '') {
      throw new Error('必须显式传入 --port（1024..65535 且不得为默认 5432），拒绝回落默认端口');
    }
    portNum = resolveTestPort({ DB_PORT: String(opts.port) });
  } catch (err) {
    paramErrors.push(err && err.message ? err.message : 'port 未显式提供或非法');
  }
  if (!Number.isInteger(timeoutNum) || timeoutNum <= 0) {
    paramErrors.push(`timeoutMs 非法: ${opts.timeoutMs}`);
  }
  if (opts.batchSize !== undefined && opts.batchSize !== null) {
    if (!/^\d+$/.test(String(opts.batchSize)) || Number(opts.batchSize) <= 0) {
      paramErrors.push(`batchSize 非法: ${opts.batchSize}`);
    }
  }
  if (paramErrors.length > 0) {
    return {
      exitCode: 2,
      payload: { ok: false, code: 'INVALID_ARGUMENT', database: opts.db, connected: false },
      humanSummary: null,
      errorText: `参数校验失败（未连接数据库）: ${paramErrors.join('; ')}`,
    };
  }

  const clientFactory = deps.clientFactory || defaultClientFactory;
  const scanFn = deps.scanReconciliationDiffs || deps.scanFn || scanReconciliationDiffs;
  const clientConfig = {
    host: opts.host,
    port: portNum,
    user: opts.user,
    database: opts.db,
    connectionTimeoutMillis: timeoutNum,
    application_name: 'hse-outbox-reconciliation-cli',
  };
  if (opts.password !== undefined && opts.password !== null) {
    clientConfig.password = opts.password;
  }

  let client = null;
  let connected = false;
  let inTx = false;

  try {
    client = await clientFactory(clientConfig);
    if (!client || typeof client.connect !== 'function' || typeof client.query !== 'function') {
      throw new Error('clientFactory 返回的对象不具备 connect/query 方法');
    }
    await client.connect();
    connected = true;

    const dbRes = await client.query('SELECT current_database() AS dbname');
    const actualDb = dbRes && dbRes.rows && dbRes.rows[0] ? dbRes.rows[0].dbname : null;
    if (actualDb !== opts.db) {
      const mismatch = new Error(`连接后核对数据库不一致：期望 ${opts.db}，实际 ${String(actualDb)}`);
      mismatch.code = 'DATABASE_NAME_MISMATCH';
      mismatch.actualDb = actualDb === undefined ? null : actualDb;
      throw mismatch;
    }

    await client.query('BEGIN TRANSACTION READ ONLY');
    inTx = true;

    const roRes = await client.query('SHOW transaction_read_only');
    const roValue = roRes && roRes.rows && roRes.rows[0] ? roRes.rows[0].transaction_read_only : null;
    if (roValue !== 'on') {
      const roErr = new Error(`只读事务未生效：SHOW transaction_read_only = ${String(roValue)}，拒绝执行扫描`);
      roErr.code = 'READ_ONLY_TRANSACTION_NOT_ENFORCED';
      throw roErr;
    }

    const scanOptions = { client };
    if (opts.batchSize !== undefined && opts.batchSize !== null) {
      scanOptions.batchSize = Number(opts.batchSize);
    }
    // 只调用只读扫描入口；传入同一个 client，不会触发 pool.connect()/release()。
    const scanResult = await scanFn(scanOptions);

    const detailLimit = Math.min(
      MAX_DETAIL_LIMIT,
      Math.max(DEFAULT_DETAIL_LIMIT, Number(opts.batchSize) || 0)
    );

    // 补充纯 SELECT 1：业务行存在但缺 Outbox 事件（先核验表存在性，跳过不存在的源表）
    const presentRes = await client.query(
      `SELECT table_name FROM information_schema.tables WHERE table_schema = 'public' AND table_name = ANY($1::text[])`,
      [SOURCE_TABLES.map((s) => s.tableName)]
    );
    const presentSet = new Set(((presentRes && presentRes.rows) || []).map((r) => r.table_name));
    const sourcesCheckedForMissing = [];
    const missingEventItems = [];
    let missingEventsTotal = 0;
    for (const src of SOURCE_TABLES) {
      if (!presentSet.has(src.tableName)) continue;
      sourcesCheckedForMissing.push(src.tableName);
      const r = await client.query(MISSING_OUTBOX_EVENT_SQL[src.tableName], [detailLimit]);
      const rows = (r && r.rows) || [];
      missingEventsTotal += toCount(rows, 'total_matches');
      missingEventItems.push(...stripWindowFields(rows));
    }

    // 补充纯 SELECT 2：done 但缺有效外部指针（缺 map / 非 synced / 无 record_id / 版本落后）
    const ptrRes = await client.query(POINTER_DIFF_SQL, [detailLimit]);
    const ptrRows = (ptrRes && ptrRes.rows) || [];
    const pointerDiffTotal = toCount(ptrRows, 'total_matches');
    const pointerDiffItems = stripWindowFields(ptrRows);

    // 补充纯 SELECT 3：跨 biz_type 重复飞书记录映射（排除 NULL record_id）
    const dupRes = await client.query(DUPLICATE_MAPPING_SQL, [detailLimit]);
    const dupRows = (dupRes && dupRes.rows) || [];
    const dupGroupsTotal = toCount(dupRows, 'total_groups');
    const dupItems = stripWindowFields(dupRows, 'total_groups');

    // 补充纯 SELECT 4/5：Outbox 各 status 与 map 各 sync_status 摘要
    const outboxStatusRes = await client.query(
      `SELECT status, COUNT(*)::int AS count FROM public.pg_sync_outbox GROUP BY status ORDER BY status ASC`
    );
    const outboxByStatus = buildStatusCountMap(outboxStatusRes && outboxStatusRes.rows, 'status');

    const mapStatusRes = await client.query(
      `SELECT sync_status, COUNT(*)::int AS count FROM public.external_record_map GROUP BY sync_status ORDER BY sync_status ASC`
    );
    const mapBySyncStatus = buildStatusCountMap(mapStatusRes && mapStatusRes.rows, 'sync_status');

    const scanSummary = (scanResult && scanResult.summary) || {};
    const businessMissingOrStaleMap = Number(scanSummary.businessMissingOrStaleMap || 0);
    const doneButMissingMap = Number(scanSummary.doneButMissingMap || 0);
    const stuckProcessing = Number(scanSummary.stuckProcessing || 0);
    const orphanOutbox = Number(scanSummary.orphanOutbox || 0);
    const mapSyncedWithoutRecordId = Number(scanSummary.mapSyncedWithoutRecordId || 0);

    const hasDiffs = Boolean(
      missingEventsTotal > 0 ||
        pointerDiffTotal > 0 ||
        dupGroupsTotal > 0 ||
        businessMissingOrStaleMap > 0 ||
        doneButMissingMap > 0 ||
        stuckProcessing > 0 ||
        orphanOutbox > 0 ||
        mapSyncedWithoutRecordId > 0
    );

    const payload = {
      ok: true,
      database: opts.db,
      readOnly: true,
      hasDiffs,
      summary: {
        missingEvents: missingEventsTotal,
        missingOutboxEvents: missingEventsTotal,
        pointerDifferences: pointerDiffTotal,
        duplicateMappings: dupGroupsTotal,
        businessMissingOrStaleMap,
        doneButMissingMap,
        stuckProcessing,
        orphanOutbox,
        mapSyncedWithoutRecordId,
        outboxByStatus,
        mapBySyncStatus,
      },
      scanResult: scanResult === undefined ? null : scanResult,
      details: {
        transactionReadOnly: roValue,
        missingEvents: {
          count: missingEventsTotal,
          items: missingEventItems,
          sourcesChecked: sourcesCheckedForMissing,
          note: '业务源表存在业务行，但 pg_sync_outbox 不存在对应 aggregate_type + aggregate_id 事件（纯 SELECT NOT EXISTS 统计，与 service 一致未过滤 record_status）',
        },
        pointerDifferences: {
          count: pointerDiffTotal,
          items: pointerDiffItems,
          note: 'pg_sync_outbox status=done，但缺少满足 (sync_status=synced 且 feishu_record_id 非空 且 last_synced_sync_revision >= outbox.sync_revision) 的 external_record_map（含缺 map、状态非 synced、版本落后）',
        },
        duplicateMappings: {
          count: dupGroupsTotal,
          items: dupItems,
          note: DUPLICATE_MAPPING_NOTE,
          sameBizTargetConstraintNote: DUPLICATE_BUSINESS_NOTE,
        },
        outboxByStatus,
        mapBySyncStatus,
      },
    };

    return {
      exitCode: 0,
      payload,
      humanSummary: formatHumanSummary(payload),
      errorText: null,
    };
  } catch (err) {
    const rawCode = err && err.code ? String(err.code) : '';
    const code = /^[A-Z][A-Z0-9_]*$/.test(rawCode) ? rawCode : 'RECONCILIATION_CHECK_FAILED';
    const exitCode = code === 'DATABASE_NAME_MISMATCH' ? 3 : 1;
    const message = safeErrorMessage(err);
    const payload = { ok: false, code, database: opts.db, connected };
    if (code === 'DATABASE_NAME_MISMATCH') {
      payload.expected = opts.db;
      payload.actual = err && err.actualDb !== undefined ? err.actualDb : null;
    }
    payload.error = message;
    return {
      exitCode,
      payload,
      humanSummary: null,
      errorText: `Outbox 只读对账执行失败：code=${code}, database=${opts.db}, connected=${connected}, 原因=${message}`,
    };
  } finally {
    if (client) {
      if (inTx) {
        try {
          await client.query('ROLLBACK');
        } catch (_) {
          // ROLLBACK 失败时随后的 client.end() 断连也会由服务端回滚未结束事务
        }
        inTx = false;
      }
      try {
        if (typeof client.end === 'function') {
          await client.end();
        } else if (typeof client.release === 'function') {
          client.release();
        }
      } catch (_) {
        // 关闭连接异常不覆盖已得出的对账结果
      }
    }
  }
}

function resolveWriteFn(streamOrFn, fallbackStream, method) {
  if (typeof streamOrFn === 'function') return streamOrFn;
  if (streamOrFn && typeof streamOrFn.write === 'function') {
    return (text) => streamOrFn.write(text);
  }
  return (text) => fallbackStream[method](text);
}

/**
 * CLI 入口（可注入 stdout / stderr 捕获函数或流，返回退出码，不调用 process.exit）。
 */
async function runCli(argv = process.argv.slice(2), deps = {}) {
  const stdoutWrite = resolveWriteFn(deps.stdout, process.stdout, 'write');
  const stderrWrite = resolveWriteFn(deps.stderr, process.stderr, 'write');

  const { opts, argErrors } = parseArgs(argv);
  if (opts.help) {
    stderrWrite(HELP_LINES.join('\n') + '\n');
    return 0;
  }

  // 优先按库名规则拦截（保证任何非法 --db 都返回 INVALID_TEST_DATABASE_NAME）
  if (!isValidTestDatabaseName(opts.db)) {
    const res = await runReconciliationCheck({ ...opts, db: opts.db }, deps);
    stdoutWrite(JSON.stringify(res.payload) + '\n');
    if (res.errorText) stderrWrite(res.errorText + '\n');
    return res.exitCode;
  }

  if (argErrors.length > 0) {
    const payload = { ok: false, code: 'INVALID_ARGUMENT', database: opts.db, connected: false };
    stdoutWrite(JSON.stringify(payload) + '\n');
    stderrWrite(`参数解析失败（未连接数据库）：${argErrors.join('; ')}\n`);
    return 2;
  }

  const res = await runReconciliationCheck(opts, deps);
  stdoutWrite(JSON.stringify(res.payload) + '\n');
  if (res.humanSummary) stderrWrite(res.humanSummary);
  if (res.errorText) stderrWrite(res.errorText + '\n');
  return res.exitCode;
}

module.exports = {
  parseArgs,
  isValidTestDatabaseName,
  runReconciliationCheck,
  runCli,
  formatHumanSummary,
  defaultClientFactory,
};

if (require.main === module) {
  runCli(process.argv.slice(2)).then(
    (code) => {
      process.exitCode = code;
    },
    (err) => {
      process.stderr.write(`未预期的 CLI 异常: ${safeErrorMessage(err)}\n`);
      process.stdout.write(JSON.stringify({ ok: false, code: 'UNEXPECTED_ERROR', connected: false }) + '\n');
      process.exitCode = 1;
    }
  );
}
