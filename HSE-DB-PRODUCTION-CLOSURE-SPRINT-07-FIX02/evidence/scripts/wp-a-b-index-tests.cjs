#!/usr/bin/env node
/* Sprint-07-FIX02 WP-A/WP-B · migration 010 full index definition / rollback safety test harness
 * 仅在本地 PostgreSQL 回环实例的隔离 test_* 库执行；不连接任何生产库。
 */
'use strict';
const fs = require('fs');
const path = require('path');
process.env.DB_PORT = process.env.DB_PORT || '5433';
process.env.DB_HOST = process.env.DB_HOST || '127.0.0.1';
const WPA = process.env.WPA_ROOT || 'F:\\hse-sprint07\\worktrees\\wt-fix02-int';
const pg = require('F:\\hse-sprint06\\nm\\node_modules\\pg');
const { Client } = pg;
const runner = require(path.join(WPA, 'server', 'db', 'migrations', 'run-migrations.cjs'));

const HOST = '127.0.0.1', PORT = 5433, USER = 'postgres', PASS = 'postgres';
const OUT_DIR = process.env.OUT_DIR || 'F:\\hse-sprint07-fix02\\evidence\\wp-b';
fs.mkdirSync(OUT_DIR, { recursive: true });

async function adminConn() {
  const c = new Client({ host: HOST, port: PORT, user: USER, password: PASS, database: 'postgres' });
  await c.connect();
  return c;
}
async function dbConn(db) {
  const c = new Client({ host: HOST, port: PORT, user: USER, password: PASS, database: db });
  await c.connect();
  return c;
}
async function recreateDb(admin, name) {
  if (!/^test_[a-z0-9_]+$/.test(name)) throw new Error('bad test db name ' + name);
  await admin.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
  await admin.query(`CREATE DATABASE ${name}`);
  const c = await dbConn(name);
  try {
    // 001 迁移的外键依赖桩表（仅隔离库测试夹具，模拟生产既有基础表）
    await c.query(`CREATE TABLE public.users (id serial PRIMARY KEY, username varchar(64));
                   CREATE TABLE public.employee (id bigserial PRIMARY KEY);`);
  } finally { await c.end(); }
}
async function snapshot(db) {
  const client = await dbConn(db);
  try {
  const tables = (await client.query(`SELECT table_name FROM information_schema.tables WHERE table_schema='public' ORDER BY 1`)).rows.map(r => r.table_name);
  const cols = (await client.query(`SELECT table_name, column_name, data_type, character_maximum_length, is_nullable, column_default FROM information_schema.columns WHERE table_schema='public' ORDER BY 1,2`)).rows;
  const idx = (await client.query(`SELECT indexname, tablename FROM pg_indexes WHERE schemaname='public' ORDER BY 1`)).rows;
  const cons = (await client.query(`SELECT conname, conrelid::regclass::text AS tbl, contype FROM pg_constraint WHERE connamespace='public'::regnamespace ORDER BY 1`)).rows;
  let prov = null;
  if (tables.includes('migration_010_created_objects')) {
    prov = (await client.query(`SELECT object_type, object_name FROM migration_010_created_objects ORDER BY 1,2`)).rows;
  }
  let ledger = null;
  if (tables.includes('schema_migrations')) {
    ledger = (await client.query(`SELECT version FROM schema_migrations ORDER BY 1`)).rows.map(r => r.version);
  }
  return { tables, cols, idx, cons, prov, ledger };
  } finally { await client.end(); }
}
async function applyRange(db, versions) {
  const c = await dbConn(db);
  try {
    return await runner.applyUp(c, { expectedDbName: db, onlyVersions: versions });
  } finally { await c.end(); }
}
async function apply010(db) {
  const c = await dbConn(db);
  try { return await runner.applyUp(c, { expectedDbName: db }); } finally { await c.end(); }
}
async function down010(db) {
  const c = await dbConn(db);
  try { return await runner.applyDown(c, { version: '010', expectedDbName: db }); } finally { await c.end(); }
}
async function sql(db, text, params) {
  const c = await dbConn(db);
  try { return await c.query(text, params); } finally { await c.end(); }
}
function hasCol(snap, t, c) { return snap.cols.some(x => x.table_name === t && x.column_name === c); }
function hasIdx(snap, n) { return snap.idx.some(x => x.indexname === n); }
function hasCon(snap, n) { return snap.cons.some(x => x.conname === n); }
function provHas(snap, type, name) { return (snap.prov || []).some(x => x.object_type === type && x.object_name === name); }

const results = [];
async function runCase(id, title, fn, admin) {
  const rec = { id, title, pass: false, details: {} };
  try {
    await fn(rec);
    rec.pass = true;
  } catch (e) {
    rec.error = e.message; rec.stack = (e.stack || '').split('\n').slice(0,6).join(' | '); console.log('STACK', rec.stack);
  }
  results.push(rec);
  console.log((rec.pass ? 'PASS' : 'FAIL') + ' ' + id + ' ' + title + (rec.error ? ' :: ' + rec.error : ''));
  return rec;
}
function assert(cond, msg) { if (!cond) throw new Error('ASSERT: ' + msg); }

const LEGACY_HAZARDS_009 = `
CREATE TABLE public.hazards (
  id bigserial PRIMARY KEY, no integer, hazard_date date, township varchar(64), category varchar(64),
  level varchar(16) DEFAULT '一般', description text NOT NULL, location varchar(128), measure text,
  deadline date, checker varchar(128), responsible_dept varchar(64), fixer varchar(64), fix_date date,
  status varchar(24) DEFAULT '未完成', verify_user varchar(64), verify_date date, remark varchar(512),
  created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(),
  is_deleted boolean NOT NULL DEFAULT false
);`;
const LEGACY_GIR_009 = `
CREATE TABLE public.grid_inspection_records (
  id bigserial PRIMARY KEY, area_team varchar(100), upload_time varchar(64), inspection_date date,
  personnel_name varchar(100), grid_level varchar(50), position varchar(100), violator_name varchar(100),
  violator_gender varchar(10), violator_age varchar(20), vehicle_type varchar(100), report_status varchar(50),
  image_content varchar(255), violation_behavior text, violation_type_result varchar(255),
  need_rectification varchar(50), rectifier varchar(100), rectified_photo varchar(255), schematic varchar(255),
  created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(),
  is_deleted boolean NOT NULL DEFAULT false
);`;

(async () => {
  const admin = await adminConn();
  const PRE = ['001', '005', '006', '007', '008', '009'];
  try {
    // S1 pre-existing empty same-named column + same-named index
    await runCase('T01', '010执行前已存在同名空列 + 同名索引：不登记来源，回滚不删除历史结构', async (rec) => {
      const db = 'test_sprint07_wpa_01'; await recreateDb(admin, db); await applyRange(db, PRE);
      await sql(db, LEGACY_HAZARDS_009 + LEGACY_GIR_009 + `
        ALTER TABLE public.hazards ADD COLUMN client_request_id varchar(80);
        CREATE INDEX idx_hazards_township ON public.hazards (township);
        ALTER TABLE public.grid_inspection_records ADD COLUMN submitter_employee_id bigint;
        CREATE INDEX idx_gir_submitter ON public.grid_inspection_records (submitter_employee_id);`);
      await sql(db, `INSERT INTO public.hazards (description) VALUES ('legacy row')`);
      await apply010(db);
      let s = await snapshot(db);
      assert(hasCol(s, 'hazards', 'client_request_id'), 'legacy client_request_id kept after up');
      assert(!provHas(s, 'column', 'public.hazards.client_request_id'), 'legacy col NOT recorded in provenance');
      assert(!provHas(s, 'index', 'public.idx_hazards_township'), 'legacy index NOT recorded in provenance');
      assert(provHas(s, 'column', 'public.hazards.review_result'), 'new col recorded');
      assert(provHas(s, 'index', 'public.idx_hazards_assignee'), 'new index recorded');
      const before = s;
      await down010(db);
      s = await snapshot(db);
      assert(hasCol(s, 'hazards', 'client_request_id'), 'legacy empty col survives rollback');
      assert(!hasCol(s, 'hazards', 'review_result'), '010 col dropped');
      assert(!hasCol(s, 'hazards', 'review_note'), '010 col dropped 2');
      assert(hasIdx(s, 'idx_hazards_township'), 'legacy same-named index survives rollback');
      assert(hasIdx(s, 'idx_gir_submitter'), 'legacy same-named gir index survives rollback');
      assert(!hasIdx(s, 'idx_hazards_assignee'), '010 index dropped');
      assert(!s.tables.includes('mobile_dispatch_tasks'), '010 table dropped (empty)');
      assert(s.tables.includes('hazards'), 'hazards table body kept');
      assert(!s.ledger.includes('010'), 'ledger 010 removed');
      rec.details.legacyColDefault = before.cols.find(c => c.column_name === 'client_request_id' && c.table_name === 'hazards').character_maximum_length;
    }, admin);

    // S2 pre-existing non-empty same-named column with data (also with legacy constraint)
    await runCase('T02', '010执行前已存在同名非空列 + 同名约束：保留列与数据与约束', async () => {
      const db = 'test_sprint07_wpa_02'; await recreateDb(admin, db); await applyRange(db, PRE);
      await sql(db, LEGACY_HAZARDS_009 + `
        ALTER TABLE public.hazards ADD COLUMN review_result varchar(24);
        ALTER TABLE public.hazards ADD CONSTRAINT ck_hazards_legacy_review CHECK (review_result IS NULL OR length(review_result) > 0);`);
      await sql(db, `INSERT INTO public.hazards (description, review_result) VALUES ('legacy', '历史复核结论')`);
      await sql(db, LEGACY_GIR_009);
      await apply010(db);
      let s = await snapshot(db);
      assert(!provHas(s, 'column', 'public.hazards.review_result'), 'pre-existing non-empty col not recorded');
      await down010(db);
      s = await snapshot(db);
      assert(hasCol(s, 'hazards', 'review_result'), 'pre-existing non-empty col survives');
      assert(hasCon(s, 'ck_hazards_legacy_review'), 'pre-existing constraint survives');
      const row = (await sql(db, 'SELECT review_result FROM public.hazards')).rows[0];
      assert(row && row.review_result === '历史复核结论', 'legacy data intact: ' + JSON.stringify(row));
    });

    // S3 pre-existing same-named index (unique index) + table-created same-name cases
    await runCase('T03', '010执行前已存在同名索引（含唯一索引）：不登记、不删除', async () => {
      const db = 'test_sprint07_wpa_03'; await recreateDb(admin, db); await applyRange(db, PRE);
      await sql(db, LEGACY_HAZARDS_009 + `
        ALTER TABLE public.hazards ADD COLUMN client_request_id varchar(64);
        CREATE UNIQUE INDEX ux_hazards_client_request_id ON public.hazards (client_request_id) WHERE client_request_id IS NOT NULL;`);
      await sql(db, LEGACY_GIR_009);
      await apply010(db);
      let s = await snapshot(db);
      assert(!provHas(s, 'index', 'public.ux_hazards_client_request_id'), 'pre-existing same-named index not recorded');
      await down010(db);
      s = await snapshot(db);
      assert(hasIdx(s, 'ux_hazards_client_request_id'), 'pre-existing same-named unique index survives');
      assert(hasCol(s, 'hazards', 'client_request_id'), 'pre-existing col survives');
    });

    // S4 010-created column with business data -> compensation mode
    await runCase('T04', '010新增列已写入业务数据：拒绝破坏性回滚并进入保表保列补偿模式', async () => {
      const db = 'test_sprint07_wpa_04'; await recreateDb(admin, db); await apply010(db);
      await sql(db, `INSERT INTO public.hazards (description, client_request_id) VALUES ('new data', 'req-001')`);
      let s0 = await snapshot(db);
      let errMsg = '';
      try { await down010(db); } catch (e) { errMsg = e.message; }
      assert(/COMPENSATION_MODE/.test(errMsg), 'expect COMPENSATION_MODE, got: ' + errMsg);
      const s = await snapshot(db);
      assert(JSON.stringify(s.tables) === JSON.stringify(s0.tables), 'no table dropped');
      assert(JSON.stringify(s.cols) === JSON.stringify(s0.cols), 'no column dropped');
      assert(JSON.stringify(s.idx) === JSON.stringify(s0.idx), 'no index dropped');
      assert(JSON.stringify(s.prov) === JSON.stringify(s0.prov), 'provenance intact');
      assert(s.ledger.includes('010'), 'ledger 010 retained');
      const row = (await sql(db, 'SELECT count(*)::int AS c FROM public.hazards')).rows[0];
      assert(row.c === 1, 'data intact');
    });

    // S5 010-created table with data -> compensation mode
    await runCase('T05', '010新增表 mobile_dispatch_tasks 已有数据：进入保表保列补偿模式不删表', async () => {
      const db = 'test_sprint07_wpa_05'; await recreateDb(admin, db); await apply010(db);
      await sql(db, `INSERT INTO public.mobile_dispatch_tasks (record_type, record_id, assigner_employee_id, assignee_employee_id) VALUES ('patrol', 1, 10, 11)`);
      let errMsg = '';
      try { await down010(db); } catch (e) { errMsg = e.message; }
      assert(/COMPENSATION_MODE/.test(errMsg), 'expect COMPENSATION_MODE: ' + errMsg);
      const s = await snapshot(db);
      assert(s.tables.includes('mobile_dispatch_tasks'), 'table intact');
      const row = (await sql(db, 'SELECT count(*)::int AS c FROM public.mobile_dispatch_tasks')).rows[0];
      assert(row.c === 1, 'row intact');
      assert(s.ledger.includes('010'), 'ledger retained');
    });

    // S6 legacy hazards missing township -> 010 fails atomically, no provenance/ledger residue
    await runCase('T06', '旧 hazards 缺少 township：010 失败且整事务原子回滚（无部分对象/无账本/无来源残留）', async () => {
      const db = 'test_sprint07_wpa_06'; await recreateDb(admin, db); await applyRange(db, PRE);
      await sql(db, `CREATE TABLE public.hazards (id bigserial PRIMARY KEY, description text NOT NULL, remark varchar(100))`);
      await sql(db, LEGACY_GIR_009);
      let errMsg = '';
      try { await apply010(db); } catch (e) { errMsg = e.message; }
      assert(/township/.test(errMsg), 'expect township error, got: ' + errMsg);
      const s = await snapshot(db);
      assert(!s.tables.includes('migration_010_created_objects'), 'provenance table rolled back');
      assert(!s.ledger.includes('010'), 'ledger 010 absent');
      assert(!hasCol(s, 'hazards', 'client_request_id'), 'no partial columns on hazards');
      assert(!hasCol(s, 'hazards', 'source'), 'no partial columns on hazards 2');
      assert(!hasCol(s, 'grid_inspection_records', 'town'), 'no partial columns on gir');
      assert(!s.tables.includes('mobile_dispatch_tasks'), 'no mobile_dispatch_tasks');
    });

    // S7 empty shell rollback + idempotent re-apply
    await runCase('T07', '空壳结构正常回滚并重新应用（结构一致、幂等）', async () => {
      const db = 'test_sprint07_wpa_07'; await recreateDb(admin, db); await apply010(db);
      const up1 = await snapshot(db);
      assert(provHas(up1, 'table', 'public.hazards') && provHas(up1, 'table', 'public.grid_inspection_records') && provHas(up1, 'table', 'public.mobile_dispatch_tasks'), 'all 3 tables recorded');
      const r1 = await down010(db);
      assert(r1.status === 'rolled_back', 'down status');
      const down1 = await snapshot(db);
      assert(down1.tables.includes('hazards') && down1.tables.includes('grid_inspection_records'), 'hazards/gir bodies retained');
      assert(!down1.tables.includes('mobile_dispatch_tasks'), 'mdt dropped');
      assert(!hasCol(down1, 'hazards', 'client_request_id') && !hasCol(down1, 'grid_inspection_records', 'town'), '010 cols dropped');
      assert(!hasIdx(down1, 'idx_hazards_township') && !hasIdx(down1, 'ux_gir_client_request_id'), '010 idx dropped');
      assert(provHas(down1, 'table', 'public.hazards') && provHas(down1, 'table', 'public.grid_inspection_records'), 'created-by-010 body provenance kept');
      assert(!provHas(down1, 'column', 'public.hazards.client_request_id'), 'dropped col provenance cleared');
      // re-apply
      const re = await apply010(db);
      assert(re.length === 1 && re[0].status === 'applied', 're-apply applied');
      const up2 = await snapshot(db);
      assert(JSON.stringify(up2.cols) === JSON.stringify(up1.cols), 'cols identical after re-apply');
      assert(JSON.stringify(up2.idx) === JSON.stringify(up1.idx), 'idx identical after re-apply');
      assert(JSON.stringify(up2.tables) === JSON.stringify(up1.tables), 'tables identical after re-apply');
      // second down then second down again -> NOOP success
      await down010(db);
      const r3 = await down010(db); // 010 ledger already gone; runner deletes nothing, script NOOP
      assert(r3.status === 'rolled_back', 'repeat down success');
      // re-apply again after repeat
      const re2 = await apply010(db);
      assert(re2.length === 1 && re2[0].status === 'applied', 're-apply after repeat down');
    });

    // S8 interruption recovery (objects missing / provenance partial)
    await runCase('T08', '回滚中断后的重复执行：部分对象已被移除/账本部分清理时仍可安全完成，且重复执行幂等', async () => {
      const db = 'test_sprint07_wpa_08'; await recreateDb(admin, db); await apply010(db);
      // simulate interrupted manual/partial rollback: one index & one column already gone; one provenance row already deleted
      await sql(db, `DROP INDEX public.idx_hazards_assignee; ALTER TABLE public.hazards DROP COLUMN reviewer_employee_id;
        DELETE FROM public.migration_010_created_objects WHERE object_type='column' AND object_name='public.hazards.reviewer_employee_id';`);
      await down010(db);
      let s = await snapshot(db);
      assert(!hasCol(s, 'hazards', 'client_request_id'), 'remaining recorded cols dropped');
      assert(!s.tables.includes('mobile_dispatch_tasks'), 'mdt dropped');
      assert(!provHas(s, 'column', 'public.hazards.client_request_id'), 'provenance cleaned');
      // re-apply works even though provenance had been partially cleaned
      const re = await apply010(db); assert(re.length === 1, 're-apply after interruption');
      const s2 = await snapshot(db);
      assert(hasCol(s2, 'hazards', 'reviewer_employee_id') && hasIdx(s2, 'idx_hazards_assignee'), 're-created');
      const r = await down010(db); assert(r.status === 'rolled_back', 'down after re-apply');
    });

    // S9 unknown origin -> refuse, zero DDL
    await runCase('T09', '无法确认对象来源（来源账本缺失）时拒绝破坏性回滚，零 DDL', async () => {
      const db = 'test_sprint07_wpa_09'; await recreateDb(admin, db); await apply010(db);
      const before = await snapshot(db);
      await sql(db, `DROP TABLE public.migration_010_created_objects`);
      let errMsg = '';
      try { await down010(db); } catch (e) { errMsg = e.message; }
      assert(/UNKNOWN_ORIGIN/.test(errMsg), 'expect UNKNOWN_ORIGIN: ' + errMsg);
      const after = await snapshot(db);
      assert(JSON.stringify(after.cols.filter(c => c.table_name !== 'migration_010_created_objects')) === JSON.stringify(before.cols.filter(c => c.table_name !== 'migration_010_created_objects')), 'zero column DDL');
      assert(JSON.stringify(after.idx.filter(i => i.tablename !== 'migration_010_created_objects')) === JSON.stringify(before.idx.filter(i => i.tablename !== 'migration_010_created_objects')), 'zero index DDL');
      assert(JSON.stringify(after.tables.filter(t => t !== 'migration_010_created_objects')) === JSON.stringify(before.tables.filter(t => t !== 'migration_010_created_objects')), 'zero table DDL');
      assert(after.ledger.includes('010'), 'ledger retained');
    });

    // T10（Sprint-07-FIX01 修正错误验收口径）：同名索引建在其它表 → 必须报错并整笔迁移回滚，绝不允许跳过
    await runCase('T10', 'T10修正：010执行前同名索引位于其它表→明确报错并整笔迁移回滚（不再“跳过创建”判通过）', async (rec) => {
      const db = 'test_sprint07_wpa_10'; await recreateDb(admin, db); await applyRange(db, PRE);
      await sql(db, LEGACY_HAZARDS_009 + `CREATE TABLE public.legacy_other (x varchar(10)); CREATE INDEX idx_hazards_submitter ON public.legacy_other (x);`);
      await sql(db, LEGACY_GIR_009);
      let errMsg = '';
      try { await apply010(db); } catch (e) { errMsg = e.message; }
      assert(/INDEX_NAME_CONFLICT_OTHER_TABLE/.test(errMsg), 'expect INDEX_NAME_CONFLICT_OTHER_TABLE, got: ' + errMsg);
      const s = await snapshot(db);
      assert(!s.tables.includes('migration_010_created_objects'), 'provenance table rolled back');
      assert(!s.ledger.includes('010'), 'ledger 010 absent');
      assert(!hasCol(s, 'hazards', 'client_request_id'), 'no partial columns on hazards');
      assert(!hasCol(s, 'hazards', 'source'), 'no partial columns on hazards 2');
      assert(!s.tables.includes('mobile_dispatch_tasks'), 'no mobile_dispatch_tasks');
      const def = (await sql(db, `SELECT tablename FROM pg_indexes WHERE schemaname='public' AND indexname='idx_hazards_submitter'`)).rows[0];
      assert(def && def.tablename === 'legacy_other', 'pre-existing index still belongs to legacy_other');
      rec.details.error = errMsg.split('\n')[0];
    });

    // S11 010 re-apply idempotency on already-applied DB
    await runCase('T11', '010 在已应用库重复 --up：返回空列表（账本幂等）', async () => {
      const db = 'test_sprint07_wpa_11'; await recreateDb(admin, db); await apply010(db);
      const again = await apply010(db);
      assert(Array.isArray(again) && again.length === 0, 'second up returns []: ' + JSON.stringify(again));
      const s = await snapshot(db);
      assert(provHas(s, 'column', 'public.hazards.client_request_id') && s.ledger.includes('010'), 'state stable');
    });

    // S12 目标表同名索引但字段不同 -> mismatch error, rollback whole migration
    await runCase('T12', '目标表存在同名索引但字段不同：明确报错并整笔迁移回滚', async (rec) => {
      const db = 'test_sprint07_wpa_12'; await recreateDb(admin, db); await applyRange(db, PRE);
      await sql(db, LEGACY_HAZARDS_009 + `CREATE INDEX idx_hazards_submitter ON public.hazards (township);` + LEGACY_GIR_009);
      let errMsg = '';
      try { await apply010(db); } catch (e) { errMsg = e.message; }
      assert(/INDEX_DEFINITION_MISMATCH/.test(errMsg), 'expect INDEX_DEFINITION_MISMATCH, got: ' + errMsg);
      const s = await snapshot(db);
      assert(!s.tables.includes('migration_010_created_objects') && !s.ledger.includes('010'), 'transaction fully rolled back');
      assert(!s.tables.includes('mobile_dispatch_tasks') && !hasCol(s, 'hazards', 'client_request_id'), 'no partial objects');
      const def = (await sql(db, `SELECT indexdef FROM pg_indexes WHERE schemaname='public' AND indexname='idx_hazards_submitter'`)).rows[0].indexdef;
      assert(/\(township\)/.test(def), 'legacy mismatched index untouched: ' + def);
      rec.details.error = errMsg.split('\n')[0];
    });

    // S13 uniqueness mismatch
    await runCase('T13', '目标表同名索引唯一性不一致：明确报错并整笔迁移回滚', async (rec) => {
      const db = 'test_sprint07_wpa_13'; await recreateDb(admin, db); await applyRange(db, PRE);
      await sql(db, LEGACY_HAZARDS_009 + `ALTER TABLE public.hazards ADD COLUMN client_request_id varchar(64);
        CREATE INDEX ux_hazards_client_request_id ON public.hazards (client_request_id) WHERE client_request_id IS NOT NULL;` + LEGACY_GIR_009);
      let errMsg = '';
      try { await apply010(db); } catch (e) { errMsg = e.message; }
      assert(/INDEX_DEFINITION_MISMATCH/.test(errMsg), 'expect INDEX_DEFINITION_MISMATCH, got: ' + errMsg);
      const s = await snapshot(db);
      assert(!s.tables.includes('migration_010_created_objects') && !s.ledger.includes('010'), 'transaction fully rolled back');
      assert(!hasCol(s, 'hazards', 'review_result') && !s.tables.includes('mobile_dispatch_tasks'), 'no partial objects');
      rec.details.error = errMsg.split('\n')[0];
    });

    // S14 partial predicate mismatch
    await runCase('T14', '目标表同名部分索引谓词不一致：明确报错并整笔迁移回滚', async (rec) => {
      const db = 'test_sprint07_wpa_14'; await recreateDb(admin, db); await applyRange(db, PRE);
      await sql(db, LEGACY_HAZARDS_009 + `ALTER TABLE public.hazards ADD COLUMN client_request_id varchar(64);
        CREATE UNIQUE INDEX ux_hazards_client_request_id ON public.hazards (client_request_id);` + LEGACY_GIR_009);
      let errMsg = '';
      try { await apply010(db); } catch (e) { errMsg = e.message; }
      assert(/INDEX_DEFINITION_MISMATCH/.test(errMsg), 'expect INDEX_DEFINITION_MISMATCH, got: ' + errMsg);
      const s = await snapshot(db);
      assert(!s.tables.includes('migration_010_created_objects') && !s.ledger.includes('010'), 'transaction fully rolled back');
      assert(!s.tables.includes('mobile_dispatch_tasks') && !hasCol(s, 'hazards', 'review_result'), 'no partial objects');
      rec.details.error = errMsg.split('\n')[0];
    });

    // S15 ledger index manually modified/replaced -> rollback refuses, zero DDL
    await runCase('T15', '010创建索引后被人为替换为同名不同定义：回滚拒绝删除且零 DDL（全部对象/账本保留）', async (rec) => {
      const db = 'test_sprint07_wpa_15'; await recreateDb(admin, db); await apply010(db);
      await sql(db, `DROP INDEX public.idx_hazards_township; CREATE INDEX idx_hazards_township ON public.hazards (category);`);
      const before = await snapshot(db);
      const defBefore = (await sql(db, `SELECT indexdef FROM pg_indexes WHERE schemaname='public' AND indexname='idx_hazards_township'`)).rows[0].indexdef;
      let errMsg = '';
      try { await down010(db); } catch (e) { errMsg = e.message; }
      assert(/UNKNOWN_ORIGIN/.test(errMsg), 'expect UNKNOWN_ORIGIN, got: ' + errMsg);
      const after = await snapshot(db);
      assert(JSON.stringify(after.tables) === JSON.stringify(before.tables), 'zero table DDL');
      assert(JSON.stringify(after.cols) === JSON.stringify(before.cols), 'zero column DDL');
      assert(JSON.stringify(after.idx) === JSON.stringify(before.idx), 'zero index DDL');
      assert(JSON.stringify(after.prov) === JSON.stringify(before.prov), 'provenance intact');
      assert(after.ledger.includes('010'), 'schema_migrations 010 intact');
      assert(hasIdx(after, 'idx_hazards_assignee') && hasIdx(after, 'ux_gir_client_request_id') && after.tables.includes('mobile_dispatch_tasks'), 'other 010 objects not partially dropped');
      const defAfter = (await sql(db, `SELECT indexdef FROM pg_indexes WHERE schemaname='public' AND indexname='idx_hazards_township'`)).rows[0].indexdef;
      assert(defAfter === defBefore, 'altered index left intact');
      rec.details.error = errMsg.split('\n')[0];
    });

    // S16 unknown ledger index not in expected list -> rollback refuses, zero DDL
    await runCase('T16', '来源账本含010预期清单外的索引名：无法确认来源，回滚拒绝删除且零 DDL', async (rec) => {
      const db = 'test_sprint07_wpa_16'; await recreateDb(admin, db); await apply010(db);
      await sql(db, `CREATE INDEX idx_manual_unknown ON public.hazards (category);
        INSERT INTO public.migration_010_created_objects (object_type, object_name) VALUES ('index', 'public.idx_manual_unknown');`);
      const before = await snapshot(db);
      let errMsg = '';
      try { await down010(db); } catch (e) { errMsg = e.message; }
      assert(/UNKNOWN_ORIGIN/.test(errMsg), 'expect UNKNOWN_ORIGIN, got: ' + errMsg);
      const after = await snapshot(db);
      assert(JSON.stringify(after.tables) === JSON.stringify(before.tables) && JSON.stringify(after.cols) === JSON.stringify(before.cols) && JSON.stringify(after.idx) === JSON.stringify(before.idx), 'zero DDL');
      assert(hasIdx(after, 'idx_manual_unknown') && after.tables.includes('mobile_dispatch_tasks') && after.ledger.includes('010'), 'all kept');
      rec.details.error = errMsg.split('\n')[0];
    });

    // S17 ledger index moved to another table -> rollback refuses, zero DDL
    await runCase('T17', '010创建索引后同名索引被迁移到其它表：归属变化，回滚拒绝删除且零 DDL', async (rec) => {
      const db = 'test_sprint07_wpa_17'; await recreateDb(admin, db); await apply010(db);
      await sql(db, `CREATE TABLE public.legacy_other (x varchar(10)); DROP INDEX public.idx_gir_town; CREATE INDEX idx_gir_town ON public.legacy_other (x);`);
      const before = await snapshot(db);
      let errMsg = '';
      try { await down010(db); } catch (e) { errMsg = e.message; }
      assert(/UNKNOWN_ORIGIN/.test(errMsg), 'expect UNKNOWN_ORIGIN, got: ' + errMsg);
      const after = await snapshot(db);
      assert(JSON.stringify(after.tables) === JSON.stringify(before.tables) && JSON.stringify(after.cols) === JSON.stringify(before.cols) && JSON.stringify(after.idx) === JSON.stringify(before.idx), 'zero DDL');
      assert(hasIdx(after, 'idx_gir_town') && after.tables.includes('mobile_dispatch_tasks') && after.ledger.includes('010'), 'all kept');
      rec.details.error = errMsg.split('\n')[0];
    });

    // S18 conflict late in index loop (after tables/columns/earlier indexes were created) -> entire transaction rollback
    await runCase('T18', '索引冲突发生在循环末尾（此前已创建表/列/前序索引）：整笔事务回滚，无任何部分残留', async (rec) => {
      const db = 'test_sprint07_wpa_18'; await recreateDb(admin, db); await applyRange(db, PRE);
      await sql(db, LEGACY_HAZARDS_009 + `CREATE TABLE public.legacy_other (x varchar(10)); CREATE INDEX idx_mobile_dispatch_record ON public.legacy_other (x);` + LEGACY_GIR_009);
      const before = await snapshot(db);
      let errMsg = '';
      try { await apply010(db); } catch (e) { errMsg = e.message; }
      assert(/INDEX_NAME_CONFLICT_OTHER_TABLE/.test(errMsg), 'expect INDEX_NAME_CONFLICT_OTHER_TABLE, got: ' + errMsg);
      const after = await snapshot(db);
      assert(JSON.stringify(after.tables) === JSON.stringify(before.tables), 'tables identical after rollback');
      assert(JSON.stringify(after.cols) === JSON.stringify(before.cols), 'columns identical after rollback');
      assert(JSON.stringify(after.idx) === JSON.stringify(before.idx), 'indexes identical after rollback');
      assert(!after.ledger.includes('010'), 'schema_migrations 010 absent');
      rec.details.error = errMsg.split('\n')[0];
    });

    // S19 normal creation ledger records exactly the 11 created indexes with correct target tables
    await runCase('T19', '正常创建：来源账本精确登记11个010索引，目标表/定义全部正确', async () => {
      const db = 'test_sprint07_wpa_19'; await recreateDb(admin, db); await apply010(db);
      const s = await snapshot(db);
      const expected = ['idx_gir_submitter','idx_gir_town','idx_hazards_assignee','idx_hazards_submitter','idx_hazards_township','idx_mobile_dispatch_assignee','idx_mobile_dispatch_assigner','idx_mobile_dispatch_record','ux_gir_client_request_id','ux_hazards_client_request_id','ux_mobile_dispatch_client_request_id'];
      const recorded = (s.prov || []).filter(x => x.object_type === 'index').map(x => x.object_name).sort();
      assert(JSON.stringify(recorded) === JSON.stringify(expected.map(n => 'public.' + n).sort()), 'ledger indexes exact: ' + JSON.stringify(recorded));
      const idxRows = (await sql(db, `SELECT indexname, tablename FROM pg_indexes WHERE schemaname='public' AND indexname = ANY($1::text[]) ORDER BY indexname`, [expected])).rows;
      assert(idxRows.length === 11, '11 indexes exist');
      for (const n of ['ux_hazards_client_request_id','idx_hazards_township','idx_hazards_submitter','idx_hazards_assignee']) assert(idxRows.find(r => r.indexname === n).tablename === 'hazards', n + ' on hazards');
      for (const n of ['ux_gir_client_request_id','idx_gir_submitter','idx_gir_town']) assert(idxRows.find(r => r.indexname === n).tablename === 'grid_inspection_records', n + ' on gir');
      for (const n of ['ux_mobile_dispatch_client_request_id','idx_mobile_dispatch_assignee','idx_mobile_dispatch_assigner','idx_mobile_dispatch_record']) assert(idxRows.find(r => r.indexname === n).tablename === 'mobile_dispatch_tasks', n + ' on mdt');
    });

// ================= Sprint-07-FIX02 WP-B 新增：完整索引定义核验 =================
    const INDEX_NAMES_11 = ['idx_gir_submitter','idx_gir_town','idx_hazards_assignee','idx_hazards_submitter','idx_hazards_township','idx_mobile_dispatch_assignee','idx_mobile_dispatch_assigner','idx_mobile_dispatch_record','ux_gir_client_request_id','ux_hazards_client_request_id','ux_mobile_dispatch_client_request_id'];
    async function runPreexistingConflict(id, title, badIdxSql, expectRe, rec, extraCheck) {
      const db = 'test_sprint07_fix02_' + id.replace(/^T/, 't');
      await recreateDb(admin, db); await applyRange(db, PRE);
      await sql(db, LEGACY_HAZARDS_009 + badIdxSql + LEGACY_GIR_009);
      const before = await snapshot(db);
      let errMsg = '';
      try { await apply010(db); } catch (e) { errMsg = e.message; }
      assert(expectRe.test(errMsg), 'expect ' + expectRe + ', got: ' + errMsg);
      const after = await snapshot(db);
      assert(JSON.stringify(after.tables) === JSON.stringify(before.tables), 'tables identical after atomic rollback');
      assert(JSON.stringify(after.cols) === JSON.stringify(before.cols), 'columns identical after atomic rollback');
      assert(JSON.stringify(after.idx) === JSON.stringify(before.idx), 'indexes identical after atomic rollback');
      assert(JSON.stringify(after.cons) === JSON.stringify(before.cons), 'constraints identical after atomic rollback');
      assert(JSON.stringify(after.ledger) === JSON.stringify(before.ledger) && !after.ledger.includes('010'), 'schema_migrations 010 absent');
      assert(!after.tables.includes('migration_010_created_objects'), 'provenance table rolled back');
      if (extraCheck) await extraCheck(db, after);
      rec.details = Object.assign(rec.details || {}, { error: errMsg.split('\n')[0], expectRe: String(expectRe) });
    }
    async function runRollbackRefusal(id, title, mutateSql, expectRe, rec, idxName) {
      const db = 'test_sprint07_fix02_' + id.replace(/^T/, 't');
      await recreateDb(admin, db); await apply010(db);
      await sql(db, mutateSql);
      const before = await snapshot(db);
      const ledgerBefore = (await sql(db, `SELECT object_type, object_name FROM public.migration_010_created_objects ORDER BY 1,2`)).rows;
      let errMsg = '';
      try { await down010(db); } catch (e) { errMsg = e.message; }
      assert(expectRe.test(errMsg), 'expect ' + expectRe + ', got: ' + errMsg);
      const after = await snapshot(db);
      assert(JSON.stringify(after.tables) === JSON.stringify(before.tables), 'zero table DDL');
      assert(JSON.stringify(after.cols) === JSON.stringify(before.cols), 'zero column DDL');
      assert(JSON.stringify(after.idx) === JSON.stringify(before.idx), 'zero index DDL');
      assert(JSON.stringify(after.cons) === JSON.stringify(before.cons), 'zero constraint DDL');
      assert(JSON.stringify(after.prov) === JSON.stringify(before.prov), 'provenance intact');
      assert(after.ledger.includes('010'), 'schema_migrations 010 intact');
      const ledgerAfter = (await sql(db, `SELECT object_type, object_name FROM public.migration_010_created_objects ORDER BY 1,2`)).rows;
      assert(JSON.stringify(ledgerAfter) === JSON.stringify(ledgerBefore), 'ledger rows intact');
      assert(hasIdx(after, idxName), 'altered/replaced index still present: ' + idxName);
      assert(hasIdx(after, 'idx_hazards_assignee') && hasIdx(after, 'ux_gir_client_request_id') && after.tables.includes('mobile_dispatch_tasks'), 'other 010 objects not partially dropped');
      rec.details = Object.assign(rec.details || {}, { error: errMsg.split('\n')[0], expectRe: String(expectRe), index: idxName });
    }

    // T20 同名字段相同但 opclass 不同（varchar 默认 text_ops vs text_pattern_ops）
    await runCase('T20', '同名同字段但操作符类不同（text_pattern_ops）：明确报 INDEX_DEFINITION_MISMATCH 并整笔回滚', async (rec) => {
      await runPreexistingConflict('T20', '', `CREATE INDEX idx_hazards_township ON public.hazards (township text_pattern_ops);`, /INDEX_DEFINITION_MISMATCH/, rec,
        async (db) => { const r = (await sql(db, `SELECT opcname FROM pg_index i JOIN pg_class ic ON ic.oid=i.indexrelid JOIN pg_opclass oc ON oc.oid=i.indclass[0] WHERE ic.relname='idx_hazards_township'`)).rows[0]; assert(r && r.opcname === 'text_pattern_ops', 'legacy opclass index preserved: ' + JSON.stringify(r)); });
    });

    // T21 同名字段相同但 collation 不同（列默认 collation vs "C"）
    await runCase('T21', '同名同字段但排序规则不同（COLLATE "C"）：明确报 INDEX_DEFINITION_MISMATCH 并整笔回滚', async (rec) => {
      await runPreexistingConflict('T21', '', `CREATE INDEX idx_hazards_township ON public.hazards (township COLLATE "C");`, /INDEX_DEFINITION_MISMATCH/, rec,
        async (db) => { const r = (await sql(db, `SELECT cn.nspname||'.'||c.collname AS coll FROM pg_index i JOIN pg_class ic ON ic.oid=i.indexrelid JOIN pg_collation c ON c.oid=i.indcollation[0] JOIN pg_namespace cn ON cn.oid=c.collnamespace WHERE ic.relname='idx_hazards_township'`)).rows[0]; assert(r && /\.C$/.test(r.coll), 'legacy collation index preserved: ' + JSON.stringify(r)); });
    });

    // T22 同名字段相同但 DESC
    await runCase('T22', '同名同字段但排序选项 DESC 不同（indoption 非 0）：明确报 INDEX_DEFINITION_MISMATCH 并整笔回滚', async (rec) => {
      await runPreexistingConflict('T22', '', `CREATE INDEX idx_hazards_township ON public.hazards (township DESC);`, /INDEX_DEFINITION_MISMATCH/, rec,
        async (db) => { const r = (await sql(db, `SELECT i.indoption::int2[] AS opts FROM pg_index i JOIN pg_class ic ON ic.oid=i.indexrelid WHERE ic.relname='idx_hazards_township'`)).rows[0]; assert(r && r.opts[0] === 3, 'legacy DESC index indoption=3 preserved: ' + JSON.stringify(r)); });
    });

    // T23 同名字段相同但 NULLS FIRST
    await runCase('T23', '同名同字段但排序选项 NULLS FIRST 不同（ASC NULLS FIRST，indoption=2）：明确报错并整笔回滚', async (rec) => {
      await runPreexistingConflict('T23', '', `CREATE INDEX idx_hazards_township ON public.hazards (township ASC NULLS FIRST);`, /INDEX_DEFINITION_MISMATCH/, rec,
        async (db) => { const r = (await sql(db, `SELECT i.indoption::int2[] AS opts FROM pg_index i JOIN pg_class ic ON ic.oid=i.indexrelid WHERE ic.relname='idx_hazards_township'`)).rows[0]; assert(r && r.opts[0] === 2, 'legacy NULLS FIRST index indoption=2 preserved: ' + JSON.stringify(r)); });
    });

    // T24 回滚：010 创建索引被人工替换为同名字段但 opclass 不同 -> 拒绝删除，零 DDL
    await runCase('T24', '回滚安全：010索引被人工替换为同字段但 opclass 不同（text_pattern_ops）→ UNKNOWN_ORIGIN 零 DDL', async (rec) => {
      await runRollbackRefusal('T24', '', `DROP INDEX public.idx_hazards_township; CREATE INDEX idx_hazards_township ON public.hazards (township text_pattern_ops);`, /UNKNOWN_ORIGIN/, rec, 'idx_hazards_township');
    });

    // T25 回滚：collation 被人工改变 -> 拒绝删除，零 DDL
    await runCase('T25', '回滚安全：010索引被人工改变 collation（COLLATE "C"）→ UNKNOWN_ORIGIN 零 DDL', async (rec) => {
      await runRollbackRefusal('T25', '', `DROP INDEX public.idx_hazards_township; CREATE INDEX idx_hazards_township ON public.hazards (township COLLATE "C");`, /UNKNOWN_ORIGIN/, rec, 'idx_hazards_township');
    });

    // T26 回滚：DESC 被人工改变 -> 拒绝删除，零 DDL
    await runCase('T26', '回滚安全：010索引被人工改为 DESC（indoption=3）→ UNKNOWN_ORIGIN 零 DDL', async (rec) => {
      await runRollbackRefusal('T26', '', `DROP INDEX public.idx_hazards_township; CREATE INDEX idx_hazards_township ON public.hazards (township DESC);`, /UNKNOWN_ORIGIN/, rec, 'idx_hazards_township');
    });

    // T27 回滚：NULLS FIRST 被人工改变 -> 拒绝删除，零 DDL
    await runCase('T27', '回滚安全：010索引被人工改为 NULLS FIRST（indoption=2）→ UNKNOWN_ORIGIN 零 DDL', async (rec) => {
      await runRollbackRefusal('T27', '', `DROP INDEX public.idx_hazards_township; CREATE INDEX idx_hazards_township ON public.hazards (township ASC NULLS FIRST);`, /UNKNOWN_ORIGIN/, rec, 'idx_hazards_township');
    });

    // T28 表达式索引不能绕过核验
    await runCase('T28', '表达式索引不能绕过核验：同名索引建为 (lower(township)) → INDEX_DEFINITION_MISMATCH 并整笔回滚', async (rec) => {
      await runPreexistingConflict('T28', '', `CREATE INDEX idx_hazards_township ON public.hazards ((lower(township)));`, /INDEX_DEFINITION_MISMATCH/, rec,
        async (db) => { const r = (await sql(db, `SELECT i.indexprs IS NOT NULL AS has_expr, i.indkey::int2[] AS keys FROM pg_index i JOIN pg_class ic ON ic.oid=i.indexrelid WHERE ic.relname='idx_hazards_township'`)).rows[0]; assert(r && r.has_expr === true && r.keys[0] === 0, 'legacy expression index preserved: ' + JSON.stringify(r)); });
    });

    // T29 INCLUDE 列不能绕过核验
    await runCase('T29', 'INCLUDE 列不能绕过核验：同名索引增加 INCLUDE (category) → INDEX_DEFINITION_MISMATCH 并整笔回滚', async (rec) => {
      await runPreexistingConflict('T29', '', `CREATE INDEX idx_hazards_township ON public.hazards (township) INCLUDE (category);`, /INDEX_DEFINITION_MISMATCH/, rec,
        async (db) => { const r = (await sql(db, `SELECT i.indnatts, i.indnkeyatts, i.indkey::int2[] AS keys FROM pg_index i JOIN pg_class ic ON ic.oid=i.indexrelid WHERE ic.relname='idx_hazards_township'`)).rows[0]; assert(r && r.indnatts === 2 && r.indnkeyatts === 1 && r.keys.length === 2, 'legacy INCLUDE index preserved: ' + JSON.stringify(r)); });
    });

    // T30 回滚：010 索引被替换为表达式索引 -> 拒绝删除，零 DDL
    await runCase('T30', '回滚安全：010索引被人工替换为表达式索引 → UNKNOWN_ORIGIN 零 DDL', async (rec) => {
      await runRollbackRefusal('T30', '', `DROP INDEX public.idx_hazards_township; CREATE INDEX idx_hazards_township ON public.hazards ((lower(township)));`, /UNKNOWN_ORIGIN/, rec, 'idx_hazards_township');
    });

    // T31 回滚：010 索引被替换为带 INCLUDE 的同名索引 -> 拒绝删除，零 DDL
    await runCase('T31', '回滚安全：010索引被人工替换为带 INCLUDE 列索引 → UNKNOWN_ORIGIN 零 DDL', async (rec) => {
      await runRollbackRefusal('T31', '', `DROP INDEX public.idx_hazards_township; CREATE INDEX idx_hazards_township ON public.hazards (township) INCLUDE (category);`, /UNKNOWN_ORIGIN/, rec, 'idx_hazards_township');
    });

    // T32 循环末尾冲突（FIX01 T18 已在 FIX02 复跑）：再覆盖唯一性/opclass 类冲突在循环最后一项前/中均整笔回滚
    await runCase('T32', '正常创建全部11索引：按列数据类型解析默认 opclass（varchar→text_ops / bigint→int8_ops）、collation、indoption、状态、无表达式/INCLUDE', async () => {
      const db = 'test_sprint07_fix02_t32'; await recreateDb(admin, db); await apply010(db);
      const rows = (await sql(db, `
        SELECT ic.relname,
               i.indrelid::regclass::text AS tbl,
               i.indnatts, i.indnkeyatts, i.indisvalid, i.indisready, i.indislive,
               (i.indexprs IS NOT NULL) AS has_expr,
               ARRAY(SELECT oc.opcnamespace::regnamespace::text || '.' || oc.opcname
                       FROM unnest(i.indclass::oid[]) WITH ORDINALITY AS u(oc_oid, ord)
                       JOIN pg_opclass oc ON oc.oid = u.oc_oid ORDER BY u.ord) AS opclasses,
               ARRAY(SELECT a.attcollation::oid
                       FROM unnest(i.indkey::int2[]) WITH ORDINALITY AS k(attnum, ord)
                       JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = k.attnum
                      WHERE k.ord <= i.indnkeyatts ORDER BY k.ord) AS collations,
               ARRAY(SELECT x::int FROM unnest(i.indoption::int2[]) WITH ORDINALITY AS u(x, ord) ORDER BY u.ord) AS options
          FROM pg_index i JOIN pg_class ic ON ic.oid = i.indexrelid
         WHERE ic.relname = ANY($1::text[])
         ORDER BY ic.relname`, [INDEX_NAMES_11])).rows;
      assert(rows.length === 11, 'all 11 indexes exist');
      const varcharCols = new Set(['client_request_id', 'township', 'submitter_employee_id' /* explicit below */]);
      const typeByIndex = {
        ux_hazards_client_request_id: ['varchar'], idx_hazards_township: ['varchar'], idx_hazards_submitter: ['bigint'], idx_hazards_assignee: ['bigint'],
        ux_gir_client_request_id: ['varchar'], idx_gir_submitter: ['bigint'], idx_gir_town: ['varchar'],
        ux_mobile_dispatch_client_request_id: ['varchar'], idx_mobile_dispatch_assignee: ['bigint', 'varchar'], idx_mobile_dispatch_assigner: ['bigint', 'varchar'], idx_mobile_dispatch_record: ['varchar', 'bigint']
      };
      let sawTextOps = false, sawInt8Ops = false;
      for (const r of rows) {
        const types = typeByIndex[r.relname];
        assert(types, 'known index ' + r.relname);
        assert(r.indnatts === types.length && r.indnkeyatts === types.length, r.relname + ' key count/no INCLUDE');
        assert(r.indisvalid && r.indisready && r.indislive, r.relname + ' valid/ready/live true');
        assert(r.has_expr === false, r.relname + ' no expression');
        assert(JSON.stringify(r.options.map(Number)) === JSON.stringify(types.map(() => 0)), r.relname + ' indoption all 0 (ASC NULLS LAST): ' + JSON.stringify(r.options));
        assert(r.opclasses.length === types.length && r.collations.length === types.length, r.relname + ' vector lengths');
        types.forEach((t, i) => {
          if (t === 'varchar') { assert(r.opclasses[i] === 'pg_catalog.text_ops', r.relname + ' col' + i + ' varchar default text_ops: ' + r.opclasses[i]); assert(Number(r.collations[i]) > 0, r.relname + ' col' + i + ' varchar collation set'); sawTextOps = true; }
          if (t === 'bigint') { assert(r.opclasses[i] === 'pg_catalog.int8_ops', r.relname + ' col' + i + ' bigint default int8_ops: ' + r.opclasses[i]); assert(Number(r.collations[i]) === 0, r.relname + ' col' + i + ' bigint collation 0'); sawInt8Ops = true; }
        });
        assert(r.tbl === (r.relname.startsWith('idx_gir') || r.relname.startsWith('ux_gir') ? 'grid_inspection_records' : r.relname.includes('mobile_dispatch') ? 'mobile_dispatch_tasks' : 'hazards'), r.relname + ' target table: ' + r.tbl);
      }
      assert(sawTextOps && sawInt8Ops, 'both text_ops and int8_ops observed (type-dependent default opclass)');
    });

    // T33-T35 索引状态异常（indisvalid / indisready / indislive = false）在 010 迁移时均不得视为满足
    for (const [id, flag] of [['T33', 'indisvalid'], ['T34', 'indisready'], ['T35', 'indislive']]) {
      await runCase(id, `目标表同名同字段索引 ${flag}=false：不得视为定义一致 → INDEX_DEFINITION_MISMATCH 并整笔回滚`, async (rec) => {
        const db = 'test_sprint07_fix02_' + id.toLowerCase();
        await recreateDb(admin, db); await applyRange(db, PRE);
        await sql(db, LEGACY_HAZARDS_009 + `CREATE INDEX idx_hazards_township ON public.hazards (township); UPDATE pg_index SET ${flag}=false WHERE indexrelid='public.idx_hazards_township'::regclass;` + LEGACY_GIR_009);
        const before = await snapshot(db);
        let errMsg = '';
        try { await apply010(db); } catch (e) { errMsg = e.message; }
        assert(/INDEX_DEFINITION_MISMATCH/.test(errMsg), 'expect INDEX_DEFINITION_MISMATCH, got: ' + errMsg);
        const after = await snapshot(db);
        assert(JSON.stringify(after.tables) === JSON.stringify(before.tables) && JSON.stringify(after.cols) === JSON.stringify(before.cols) && JSON.stringify(after.idx) === JSON.stringify(before.idx) && JSON.stringify(after.ledger) === JSON.stringify(before.ledger), 'atomic rollback identical');
        assert(!after.ledger.includes('010'), 'schema_migrations 010 absent');
        rec.details = { error: errMsg.split('\n')[0], flag };
      });
    }

    // T36-T38 回滚：010 创建的索引状态被人工改为 false -> 拒绝删除，零 DDL
    for (const [id, flag] of [['T36', 'indisvalid'], ['T37', 'indisready'], ['T38', 'indislive']]) {
      await runCase(id, `回滚安全：010创建索引被人工改为 ${flag}=false → 完整定义不一致，UNKNOWN_ORIGIN 拒绝删除且零 DDL`, async (rec) => {
        const db = 'test_sprint07_fix02_' + id.toLowerCase();
        await recreateDb(admin, db); await apply010(db);
        await sql(db, `UPDATE pg_index SET ${flag}=false WHERE indexrelid='public.idx_hazards_township'::regclass`);
        const before = await snapshot(db);
        let errMsg = '';
        try { await down010(db); } catch (e) { errMsg = e.message; }
        assert(/UNKNOWN_ORIGIN/.test(errMsg), 'expect UNKNOWN_ORIGIN, got: ' + errMsg);
        const after = await snapshot(db);
        assert(JSON.stringify(after.tables) === JSON.stringify(before.tables) && JSON.stringify(after.cols) === JSON.stringify(before.cols) && JSON.stringify(after.idx) === JSON.stringify(before.idx) && JSON.stringify(after.prov) === JSON.stringify(before.prov), 'zero DDL / ledger intact');
        assert(after.ledger.includes('010'), 'schema_migrations 010 intact');
        const idx = (await sql(db, `SELECT to_regclass('public.idx_hazards_township')::text AS idx`)).rows[0].idx;
        assert(idx === 'idx_hazards_township', 'altered index retained: ' + idx);
        rec.details = { error: errMsg.split('\n')[0], flag };
      });
    }

    const passed = results.filter(r => r.pass).length;
    fs.writeFileSync(path.join(OUT_DIR, 'index-definition-tests.json'), JSON.stringify({ executedAt: new Date().toISOString(), node: process.version, pgHost: HOST, total: results.length, passed, failed: results.length - passed, results }, null, 2));
    console.log(`SUMMARY total=${results.length} passed=${passed} failed=${results.length - passed}`);
    if (results.length - passed > 0) { process.exitCode = 1; }
  } finally {
    await admin.end();
  }
})().catch(e => { console.error('HARNESS ERROR', e); process.exit(1); });





