'use strict';
const fs=require('fs'), path=require('path'), crypto=require('crypto'), { execFileSync }=require('child_process');
const OUT='F:\\hse-production-readiness-fix07-fixup01\\evidence\\wp-d\\pg';
fs.mkdirSync(OUT,{recursive:true});
const BIN='D:\\PostgreSQL\\17\\bin';
const pg=require('F:\\hse-sprint06\\nm\\node_modules\\pg');
const { Client }=pg;
const runner=require('F:\\hse-production-readiness-fix07-fixup01\\worktrees\\integration\\server\\db\\migrations\\run-migrations.cjs');
const HOST='127.0.0.1',PORT=5433,USER='postgres',PASS='postgres';
const SRC='test_fixup01_backup_src', DST='test_fixup01_restore_migrate', MOD='test_fixup01_restore_modified';
const env={...process.env,PGPASSWORD:PASS};
const log=[]; function L(...a){const s=a.join(' ');log.push(s);console.log(s);}
function assert(c,m){if(!c)throw new Error('ASSERT: '+m);}
async function admin(){const c=new Client({host:HOST,port:PORT,user:USER,password:PASS,database:'postgres'});await c.connect();return c;}
async function conn(db){const c=new Client({host:HOST,port:PORT,user:USER,password:PASS,database:db});await c.connect();return c;}
async function recreateEmpty(a,db){if(!/^test_[a-z0-9_]+$/.test(db))throw new Error('bad db '+db);await a.query(`DROP DATABASE IF EXISTS ${db} WITH (FORCE)`);await a.query(`CREATE DATABASE ${db}`);}
async function recreate(a,db){if(!/^test_[a-z0-9_]+$/.test(db))throw new Error('bad db '+db);await a.query(`DROP DATABASE IF EXISTS ${db} WITH (FORCE)`);await a.query(`CREATE DATABASE ${db}`);const c=await conn(db);try{await c.query(`CREATE TABLE public.users (id serial PRIMARY KEY, username varchar(64)); CREATE TABLE public.employee (id bigserial PRIMARY KEY);`);}finally{await c.end();}}
async function q(db,text,params){const c=await conn(db);try{return (await c.query(text,params));}finally{await c.end();}}
async function applyRange(db,versions){const c=await conn(db);try{return await runner.applyUp(c,{expectedDbName:db,onlyVersions:versions});}finally{await c.end();}}
async function apply010(db){const c=await conn(db);try{return await runner.applyUp(c,{expectedDbName:db});}finally{await c.end();}}
async function down010(db){const c=await conn(db);try{return await runner.applyDown(c,{version:'010',expectedDbName:db});}finally{await c.end();}}
const LEGACY_HAZARDS=`CREATE TABLE public.hazards (id bigserial PRIMARY KEY,no integer,hazard_date date,township varchar(64),category varchar(64),level varchar(16) DEFAULT '一般',description text NOT NULL,location varchar(128),measure text,deadline date,checker varchar(128),responsible_dept varchar(64),fixer varchar(64),fix_date date,status varchar(24) DEFAULT '未完成',verify_user varchar(64),verify_date date,remark varchar(512),created_at timestamptz NOT NULL DEFAULT now(),updated_at timestamptz NOT NULL DEFAULT now(),is_deleted boolean NOT NULL DEFAULT false);`;
const LEGACY_GIR=`CREATE TABLE public.grid_inspection_records (id bigserial PRIMARY KEY,area_team varchar(100),upload_time varchar(64),inspection_date date,personnel_name varchar(100),grid_level varchar(50),position varchar(100),violator_name varchar(100),violator_gender varchar(10),violator_age varchar(20),vehicle_type varchar(100),report_status varchar(50),image_content varchar(255),violation_behavior text,violation_type_result varchar(255),need_rectification varchar(50),rectifier varchar(100),rectified_photo varchar(255),schematic varchar(255),created_at timestamptz NOT NULL DEFAULT now(),updated_at timestamptz NOT NULL DEFAULT now(),is_deleted boolean NOT NULL DEFAULT false);`;
const CORE_TABLES=['hazards','grid_inspection_records','biz_attachments','pg_sync_outbox','wechat_user_bindings'];
function md5(s){return crypto.createHash('md5').update(s).digest('hex');}
function sha256File(p){return crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex');}
async function snapshot(db){
  const tables=(await q(db,`SELECT table_name FROM information_schema.tables WHERE table_schema='public' AND table_type='BASE TABLE' ORDER BY 1`)).rows.map(r=>r.table_name);
  const cols=(await q(db,`SELECT table_name,column_name,data_type,character_maximum_length,is_nullable,column_default FROM information_schema.columns WHERE table_schema='public' ORDER BY 1,2`)).rows;
  const idx=(await q(db,`SELECT indexname,tablename,indexdef FROM pg_indexes WHERE schemaname='public' ORDER BY 1,2`)).rows;
  const cons=(await q(db,`SELECT conname,conrelid::regclass::text AS tbl,contype FROM pg_constraint WHERE connamespace='public'::regnamespace ORDER BY 1,2`)).rows;
  const counts={}; for(const t of tables){counts[t]=Number((await q(db,`SELECT count(*)::int AS c FROM public."${t}"`)).rows[0].c);}
  const digest={};
  digest.hazards=md5(JSON.stringify((await q(db,`SELECT id,description,status,township,category,created_at::text FROM public.hazards ORDER BY id`)).rows));
  digest.grid_inspection_records=md5(JSON.stringify((await q(db,`SELECT id,area_team,violation_behavior,report_status,inspection_date::text FROM public.grid_inspection_records ORDER BY id`)).rows));
  digest.biz_attachments=md5(JSON.stringify((await q(db,`SELECT id,biz_type,slot,bucket,object_key,original_name,mime_type,size_bytes,sha256,status FROM public.biz_attachments ORDER BY id`)).rows));
  digest.pg_sync_outbox=md5(JSON.stringify((await q(db,`SELECT id,aggregate_type,aggregate_id,sync_revision,event_type,status,payload FROM public.pg_sync_outbox ORDER BY id`)).rows));
  digest.wechat_user_bindings=md5(JSON.stringify((await q(db,`SELECT id,appid,openid,user_id,employee_id,bind_status,bind_method FROM public.wechat_user_bindings ORDER BY id`)).rows));
  return {tables,cols,idx,cons,counts,digest};
}
function stripLedger(s){const x=JSON.parse(JSON.stringify(s));for(const t of ['schema_migrations','migration_010_created_objects']){delete x.counts[t];}x.tables=x.tables.filter(t=>!['schema_migrations','migration_010_created_objects'].includes(t));return x;}
const result={startedAt:new Date().toISOString(),environment:{host:HOST,port:PORT,pgVersion:null,databaseNames:[SRC,DST,MOD],note:'isolated local PostgreSQL 17.10 only; NOT production backup/restore'},steps:{}};
(async()=>{
 const a=await admin();
 try{
  result.environment.pgVersion=(await a.query('SELECT version()')).rows[0].version;
  // 1. source baseline
  await recreate(a,SRC); const pre=['001','005','006','007','008','009'];
  await applyRange(SRC,pre);
  await q(SRC,LEGACY_HAZARDS+LEGACY_GIR+`
    INSERT INTO public.users (username) VALUES ('fixup01_u1');
    INSERT INTO public.employee DEFAULT VALUES;
    INSERT INTO public.hazards (hazard_date,township,category,description,status,location)
      VALUES ('2026-11-01','城关镇','消防','历史隐患A','已整改','1号点'),('2026-11-02','宁城街道','用电','历史隐患B','未完成','2号点'),('2026-11-03','时集镇','机械','历史隐患C','待验收','3号点');
    INSERT INTO public.grid_inspection_records (area_team,inspection_date,personnel_name,violation_behavior,report_status)
      VALUES ('一队','2026-11-01','张三','占道经营','已上报'),('二队','2026-11-02','李四','乱倒垃圾','已整改');
    INSERT INTO public.biz_attachments (biz_type,biz_id,slot,storage_provider,bucket,object_key,original_name,mime_type,size_bytes,sha256,status,uploader_user_id,uploader_employee_id)
      VALUES ('hazard',1,'rectify_photo','cos','fix06-test-bucket','fix06/test/a.jpg','a.jpg','image/jpeg',1024,repeat('a',64),'bound',1,1),
             ('hazard',2,'scene_photo','cos','fix06-test-bucket','fix06/test/b.png','b.png','image/png',2048,repeat('b',64),'staging',1,1);
    INSERT INTO public.pg_sync_outbox (aggregate_type,aggregate_id,sync_revision,event_type,status,payload)
      VALUES ('hazard',1,1,'upsert','pending','{"title":"历史隐患A"}'::jsonb),('hazard',2,1,'upsert','done','{"title":"历史隐患B"}'::jsonb);
    INSERT INTO public.wechat_user_bindings (appid,openid,user_id,employee_id,bind_status,bind_method)
      VALUES ('wx_fixup01_test','openid_fixup01_1',1,1,'active','password');
  `);
  const srcSnap=await snapshot(SRC);
  result.steps.sourceSeed={tables:srcSnap.tables,counts:srcSnap.counts,digest:srcSnap.digest};
  L('SOURCE tables='+srcSnap.tables.length+' counts='+JSON.stringify(srcSnap.counts));
  // 2. backup
  const dump=path.join(OUT,'fixup01-backup-source.dump'); const list=path.join(OUT,'fixup01-backup-restore-list.txt');
  execFileSync(path.join(BIN,'pg_dump.exe'),['-h',HOST,'-p',String(PORT),'-U',USER,'-Fc','-f',dump,SRC],{env,stdio:'pipe'});
  execFileSync(path.join(BIN,'pg_restore.exe'),['--list',dump],{env,stdio:['ignore',fs.openSync(list,'w'),'pipe']});
  result.steps.backup={file:dump,sizeBytes:fs.statSync(dump).size,sha256:sha256File(dump),restoreListLineCount:fs.readFileSync(list,'utf8').split(/\r?\n/).length,pgDumpExit:0,pgRestoreListExit:0};
  L('BACKUP size='+result.steps.backup.sizeBytes+' sha='+result.steps.backup.sha256);
  // helper restore
  async function restoreTo(db){await recreateEmpty(a,db);execFileSync(path.join(BIN,'pg_restore.exe'),['-h',HOST,'-p',String(PORT),'-U',USER,'-d',db,'--no-owner','--exit-on-error',dump],{env,stdio:'pipe'});return await snapshot(db);}
  // 3. restore + migration
  const restored=await stripLedger(await restoreTo(DST));
  const srcNorm=stripLedger(srcSnap);
  assert(JSON.stringify(restored.counts)===JSON.stringify(srcNorm.counts),'restored counts differ');
  assert(JSON.stringify(restored.digest)===JSON.stringify(srcNorm.digest),'restored data digest differs');
  const colKey=s=>JSON.stringify(s.cols.map(c=>[c.table_name,c.column_name,c.data_type,c.character_maximum_length,c.is_nullable]));
  const idxKey=s=>JSON.stringify(s.idx.map(i=>[i.indexname,i.tablename]).sort());
  const conKey=s=>JSON.stringify(s.cons.map(x=>[x.conname,x.tbl,x.contype]).sort());
  assert(colKey(restored)===colKey(srcNorm),'restored columns differ');
  assert(idxKey(restored)===idxKey(srcNorm),'restored indexes differ');
  assert(conKey(restored)===conKey(srcNorm),'restored constraints differ');
  result.steps.restore={tables:restored.tables.length,counts:restored.counts,digest:restored.digest,matchesSource:true};
  L('RESTORE matched=true');
  const up=await apply010(DST);
  const afterUp=await snapshot(DST);
  const expIdx=['ux_hazards_client_request_id','idx_hazards_township','idx_hazards_submitter','idx_hazards_assignee','ux_gir_client_request_id','idx_gir_submitter','idx_gir_town','ux_mobile_dispatch_client_request_id','idx_mobile_dispatch_assignee','idx_mobile_dispatch_assigner','idx_mobile_dispatch_record'];
  const idxNames=afterUp.idx.map(x=>x.indexname);
  for(const n of expIdx) assert(idxNames.includes(n),'missing expected index '+n);
  const ledger=(await q(DST,`SELECT object_type,object_name,definition_fingerprint FROM public.migration_010_created_objects ORDER BY 1,2`)).rows;
  const idxLedger=ledger.filter(x=>x.object_type==='index');
  assert(idxLedger.length>=11,'ledger index rows');
  for(const r of idxLedger) assert(r.definition_fingerprint && r.definition_fingerprint.length>20,'fingerprint present for '+r.object_name);
  const migrations=(await q(DST,`SELECT version,name,sha256 FROM public.schema_migrations ORDER BY version`)).rows;
  assert(migrations.some(m=>m.version==='010'),'010 in schema_migrations');
  const baselineAfter=stripLedger(afterUp);
  for(const t of CORE_TABLES){assert(baselineAfter.counts[t]===srcNorm.counts[t],'row count changed after 010 for '+t);assert(baselineAfter.digest[t]===srcNorm.digest[t],'data digest changed after 010 for '+t);}
  result.steps.migration={applyResults:up,expectedIndexesFound:expIdx,ledgerCounts:{total:ledger.length,index:idxLedger.length,column:ledger.filter(x=>x.object_type==='column').length,table:ledger.filter(x=>x.object_type==='table').length},allIndexFingerprintsPresent:true,schemaMigrations:migrations.map(m=>m.version),historicalCountsPreserved:true,historicalDigestPreserved:true};
  L('MIGRATE 010 ok ledger='+ledger.length+' idx='+idxLedger.length);
  // 4. normal rollback
  const down=await down010(DST);
  const afterDown=await snapshot(DST);
  const idxAfter=afterDown.idx.map(x=>x.indexname);
  for(const n of expIdx){ assert(!idxAfter.includes(n),'010 index should be removed '+n); }
  assert(!afterDown.tables.includes('mobile_dispatch_tasks'),'mobile_dispatch_tasks should be dropped on normal rollback');
  for(const t of CORE_TABLES){assert(afterDown.counts[t]===srcNorm.counts[t],'row count changed after rollback for '+t);assert(afterDown.digest[t]===srcNorm.digest[t],'data digest changed after rollback for '+t);}
  result.steps.rollbackNormal={downResults:down,ledgerKept:true,mobileDispatchRemoved:true,addedColumnsRemoved:!afterDown.cols.some(c=>c.table_name==='hazards'&&c.column_name==='review_result'),historicalCountsPreserved:true,historicalDigestPreserved:true};
  L('ROLLBACK normal ok');
  // 5. modified index -> rollback must refuse zero DDL
  const restoredMod=await stripLedger(await restoreTo(MOD));
  assert(JSON.stringify(restoredMod.counts)===JSON.stringify(srcNorm.counts),'mod restore counts');
  await apply010(MOD);
  await q(MOD,`DROP INDEX public.idx_hazards_township; CREATE INDEX idx_hazards_township ON public.hazards (township DESC);`);
  let refused=false, errMsg='';
  try{await down010(MOD);}catch(e){refused=true;errMsg=e.message;}
  const afterMod=await snapshot(MOD);
  const idxMod=afterMod.idx.map(x=>x.indexname);
  for(const n of expIdx) assert(idxMod.includes(n),'zero-DDL refusal should keep 010 index '+n);
  assert(afterMod.tables.includes('mobile_dispatch_tasks'),'zero-DDL refusal keeps mobile_dispatch_tasks');
  assert(afterMod.cols.some(c=>c.table_name==='hazards'&&c.column_name==='review_result'),'zero-DDL refusal keeps added column');
  assert((await q(MOD,`SELECT count(*)::int c FROM public.migration_010_created_objects`)).rows[0].c>=11,'ledger kept');
  for(const t of CORE_TABLES){assert(afterMod.counts[t]===srcNorm.counts[t],'count after refused rollback '+t);assert(afterMod.digest[t]===srcNorm.digest[t],'digest after refused rollback '+t);}
  assert(refused && /UNKNOWN_ORIGIN|不匹配|指纹/i.test(errMsg),'rollback should refuse with UNKNOWN_ORIGIN, got '+errMsg);
  result.steps.rollbackModified={refused,error:errMsg,zeroDdlVerified:true,modifiedIndexKept:true,all010IndexesKept:true,ledgerKept:true,historicalCountsPreserved:true,historicalDigestPreserved:true};
  L('ROLLBACK modified refused ok: '+errMsg.slice(0,140));
  result.ok=true;
 }catch(e){result.ok=false;result.error=e.message;L('ERROR '+e.stack);}
 finally{await a.end();result.finishedAt=new Date().toISOString();fs.writeFileSync(path.join(OUT,'backup-restore-migration-drill.json'),JSON.stringify(result,null,2));fs.writeFileSync(path.join(OUT,'backup-restore-migration-drill.log'),log.join('\n')+'\n');process.exit(result.ok?0:1);}
})();




