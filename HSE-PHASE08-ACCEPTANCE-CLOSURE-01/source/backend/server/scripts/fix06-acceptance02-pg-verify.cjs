'use strict';

/**
 * FIX06-ACCEPTANCE-02：真实隔离 PostgreSQL 专项验证（不退化为 mock）。
 *
 * 覆盖：
 *   - PC 创建/连续编辑/软删除 + 版本记录 + Outbox 同事务
 *   - 附件上传/删除原子提交、真实操作人、版本递增
 *   - 整改→提交复查→复查通过/退回→正式关闭 版本连续递增
 *   - 移动端 submit/assign/rectify/review 统一分配器 + 真实姓名
 *   - 风险点生成隐患版本记录 + 真实操作人
 *   - 版本写入失败回滚业务/审计/Outbox（创建/编辑/删除/附件上传/附件删除/移动端指派）
 *   - 无事务连接与缺少 actor 全部 fail-closed
 *   - 多路径并发写入同一隐患版本不重复、不倒退
 *
 * 用法（环境变量必须显式指向 test_* 隔离库与非默认端口）：
 *   DB_HOST=127.0.0.1 DB_PORT=55433 DB_USER=postgres DB_NAME=test_hse_fix06_acc02_func \
 *   NODE_ENV=test ACC_OUT=...json node server/scripts/fix06-acceptance02-pg-verify.cjs
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const DB_HOST = process.env.DB_HOST || '127.0.0.1';
const DB_PORT = Number(process.env.DB_PORT || 55433);
const DB_USER = process.env.DB_USER || 'postgres';
const DB_NAME = process.env.DB_NAME || 'test_hse_fix06_acc02_func';
const OUT = process.env.ACC_OUT || '';
const PREFIX = `FIX06-ACC02:${Date.now()}`;
const RUN = crypto.randomBytes(4).toString('hex');

function assertSafeEnv() {
  if (!/^(test_[A-Za-z0-9_]+|[A-Za-z0-9_]+_test)$/.test(DB_NAME || '')) {
    throw new Error(`[fix06-acc02] 拒绝在非隔离测试库执行: ${DB_NAME || '(empty)'}`);
  }
  if (!/^test_hse_fix06_acc02/.test(DB_NAME)) {
    throw new Error(`[fix06-acc02] 仅允许 test_hse_fix06_acc02* 隔离库，当前: ${DB_NAME}`);
  }
  if (!Number.isInteger(DB_PORT) || DB_PORT === 5432 || DB_PORT < 1024) {
    throw new Error(`[fix06-acc02] 端口必须是显式隔离端口，当前: ${DB_PORT}`);
  }
  if (!/^(127\.0\.0\.1|localhost)$/.test(DB_HOST)) {
    throw new Error(`[fix06-acc02] 仅允许本机隔离地址，当前: ${DB_HOST}`);
  }
}
assertSafeEnv();

const { pool, isConnected, testConnection } = require('../config/db');
const hazardService = require('../services/hazardService');
const riskControlService = require('../services/riskControlService');
const ops = require('../services/mobileV1OpsService');

const checks = [];
function check(name, ok, detail) {
  checks.push({ name, ok: Boolean(ok), detail });
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail !== undefined ? ' :: ' + JSON.stringify(detail) : ''}`);
}
const pcReq = (id, realName) => ({
  user: { id, username: `pc_user_${id}`, realName, role: 'admin' },
  ip: '127.0.0.1',
});
const PC_CREATE = pcReq(9001, '张安环');
const PC_EDIT = pcReq(9002, '李整改');
const PC_ATTACH = pcReq(9011, '王安全');
const PC_DEL_ATTACH = pcReq(9012, '李复核');
const PC_REVIEW = pcReq(9003, '王复核');
const PC_CLOSE = pcReq(9004, '赵关闭');
const MOBILE_ACTOR = { userId: 301, employeeId: 1, role: 'admin', username: 'mobile_admin', employeeName: '移动端管理员' };
const RISK_USER = { id: 9020, username: 'risk_admin', realName: '风险管理员', role: 'admin' };

async function versionsOf(id) {
  const r = await pool.query(
    'SELECT id, hazard_id, version, change_type, change_summary, changed_by FROM public.hazard_versions WHERE hazard_id=$1 ORDER BY id',
    [id]
  );
  return r.rows;
}
const vList = (rows) => rows.map((r) => r.version);
const vTypes = (rows) => rows.map((r) => r.change_type);
const vActors = (rows) => rows.map((r) => r.changed_by);
async function outboxRows(id) {
  const r = await pool.query(
    "SELECT id, aggregate_id, sync_revision, event_type, payload FROM public.pg_sync_outbox WHERE aggregate_type='hazard' AND aggregate_id=$1 ORDER BY id",
    [id]
  );
  return r.rows;
}
async function countLogs(id, action) {
  const r = await pool.query(
    'SELECT count(*)::int AS n FROM public.sys_operation_log WHERE target_type=\'hazard\' AND target_id::text=$1 AND ($2::text IS NULL OR action=$2)',
    [String(id), action || null]
  );
  return r.rows[0].n;
}
function expectSeq(rows, n) {
  const expected = Array.from({ length: n }, (_, i) => `1.${i}`);
  return JSON.stringify(vList(rows)) === JSON.stringify(expected) && new Set(vList(rows)).size === rows.length;
}

async function failTrigger({ hazardId, changeType, summaryLike, allSummary = false }) {
  await pool.query(`CREATE OR REPLACE FUNCTION public.acc02_fail_hv() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      IF (${allSummary ? 'TRUE' : `NEW.hazard_id = ${Number(hazardId)}`})
         AND NEW.change_type = '${String(changeType).replace(/'/g, "''")}'
         ${summaryLike ? `AND NEW.change_summary LIKE '${String(summaryLike).replace(/'/g, "''")}'` : ''} THEN
        RAISE EXCEPTION 'acc02 simulated hazard_versions failure' USING ERRCODE = 'P0001';
      END IF;
      RETURN NEW;
    END $$`);
  await pool.query('DROP TRIGGER IF EXISTS trg_acc02_fail_hv ON public.hazard_versions');
  await pool.query('CREATE TRIGGER trg_acc02_fail_hv BEFORE INSERT ON public.hazard_versions FOR EACH ROW EXECUTE FUNCTION public.acc02_fail_hv()');
}
async function clearFailTrigger() {
  await pool.query('DROP TRIGGER IF EXISTS trg_acc02_fail_hv ON public.hazard_versions').catch(() => {});
  await pool.query('DROP FUNCTION IF EXISTS public.acc02_fail_hv()').catch(() => {});
}

const uploadsDir = path.resolve(__dirname, '..', 'uploads', 'documents');
fs.mkdirSync(uploadsDir, { recursive: true });
const tempFiles = [];
function makeUploadReq(user, body = {}) {
  const filename = `acc02_${RUN}_${crypto.randomBytes(4).toString('hex')}.txt`;
  const full = path.join(uploadsDir, filename);
  fs.writeFileSync(full, `FIX06-ACC02 attachment test ${RUN}\n`, 'utf8');
  tempFiles.push(full);
  return {
    req: {
      user,
      body,
      file: { filename, path: full, originalname: '测试附件.txt', size: fs.statSync(full).size },
    },
    full,
  };
}

async function createHazard(label, req = PC_CREATE, extra = {}) {
  const res = await hazardService.create({
    description: `${PREFIX} ${label}`,
    location: '隔离测试地点',
    checker: '测试检查人',
    deadlineDays: 30,
    changedBy: '伪造客户端操作人',
    changed_by: '伪造操作人',
    ...extra,
  }, req);
  if (!res || !res.payload || res.payload.id == null) throw new Error(`createHazard failed: ${JSON.stringify(res)}`);
  return Number(res.payload.id);
}

// ============ 1. PC 创建 + 连续编辑 + 软删除 ============
async function suitePcCrud() {
  const beforeOutbox = (await pool.query("SELECT count(*)::int AS n FROM public.pg_sync_outbox WHERE aggregate_type='hazard'")).rows[0].n;
  const h = await createHazard('PC主流程');
  const hazardRow = (await pool.query('SELECT id, status, is_deleted, description FROM public.hazards WHERE id=$1', [h])).rows[0];
  const v0 = await versionsOf(h);
  const ob0 = await outboxRows(h);
  check('pc_create_business_record', Boolean(hazardRow) && hazardRow.status === 'discovered' && hazardRow.is_deleted === false, hazardRow);
  check('pc_create_version_1_0_and_real_actor', v0.length === 1 && v0[0].version === '1.0' && v0[0].change_type === 'create' && v0[0].changed_by === '张安环', { versions: vList(v0), types: vTypes(v0), actors: vActors(v0) });
  check('pc_create_outbox_same_tx', ob0.length === 1 && Number(ob0[0].sync_revision) === 1 && ob0[0].event_type === 'upsert' && ob0[0].payload && ob0[0].payload.action === 'create', { outbox: ob0, beforeOutbox });

  const u1 = await hazardService.update({ id: String(h) }, { description: `${PREFIX} PC主流程 edit 1` }, PC_EDIT);
  const u2 = await hazardService.update({ id: String(h) }, { remark: '第二次编辑' }, PC_EDIT);
  const v2 = await versionsOf(h);
  const ob2 = await outboxRows(h);
  check('pc_continuous_edit_versions_increment', !u1.error && !u2.error && JSON.stringify(vList(v2)) === JSON.stringify(['1.0', '1.1', '1.2']) && vTypes(v2).slice(1).every((t) => t === 'update') && vActors(v2).slice(1).every((a) => a === '李整改'), { versions: vList(v2), types: vTypes(v2), actors: vActors(v2) });
  check('pc_continuous_edit_outbox_revisions', ob2.length === 3 && JSON.stringify(ob2.map((o) => Number(o.sync_revision))) === JSON.stringify([1, 2, 3]), { revisions: ob2.map((o) => Number(o.sync_revision)) });

  const del = await hazardService.remove({ id: String(h) }, PC_EDIT);
  const afterDel = (await pool.query('SELECT is_deleted, status FROM public.hazards WHERE id=$1', [h])).rows[0];
  const v3 = await versionsOf(h);
  const ob3 = await outboxRows(h);
  check('pc_soft_delete_version_and_outbox', !del.error && afterDel.is_deleted === true && JSON.stringify(vList(v3)) === JSON.stringify(['1.0', '1.1', '1.2', '1.3']) && v3[3].change_type === 'delete' && v3[3].changed_by === '李整改' && ob3.length === 4 && ob3[3].event_type === 'void', { versions: vList(v3), types: vTypes(v3), actors: vActors(v3), outbox: ob3.map((o) => ({ rev: o.sync_revision, event: o.event_type, action: o.payload && o.payload.action })) });

  return h;
}

// ============ 2. 附件上传/删除事务 ============
async function suiteAttachments() {
  const h = await createHazard('附件事务');
  const { req: upReq, full: upFull } = makeUploadReq(PC_ATTACH.user, { uploaded_by: 'client_forged_admin', version: '3.0', changed_by: '伪造人' });
  const up = await hazardService.uploadAttachment(upReq, { id: String(h) });
  const v1 = await versionsOf(h);
  const att = (await pool.query('SELECT id, uploaded_by, version, is_latest, is_deleted FROM public.hazard_attachments WHERE hazard_id=$1', [h])).rows[0];
  check('attachment_upload_atomic_and_actor', !up.error && Boolean(att) && att.uploaded_by === '王安全' && att.is_latest === true && att.is_deleted === false && JSON.stringify(vList(v1)) === JSON.stringify(['1.0', '1.1']) && v1[1].change_type === 'create' && v1[1].changed_by === '王安全', { upload: up && up.message, attachment: att, versions: vList(v1), actors: vActors(v1) });

  const { req: delReq } = makeUploadReq({ id: 9012, username: 'li', realName: '李复核', role: 'admin' }, { changed_by: '伪造人' });
  // deleteAttachment 不使用文件，删除临时上传文件即可
  try { fs.unlinkSync(delReq.file.path); } catch (_e) { /* ignore */ }
  const del = await hazardService.deleteAttachment({ id: String(h), aid: String(att.id) }, delReq);
  const v2 = await versionsOf(h);
  const att2 = (await pool.query('SELECT is_deleted FROM public.hazard_attachments WHERE id=$1', [att.id])).rows[0];
  check('attachment_delete_atomic_and_actor_not_admin', !del.error && att2.is_deleted === true && JSON.stringify(vList(v2)) === JSON.stringify(['1.0', '1.1', '1.2']) && v2[2].change_type === 'delete' && v2[2].changed_by === '李复核' && v2[2].changed_by !== 'admin', { versions: vList(v2), types: vTypes(v2), actors: vActors(v2), attachment: att2 });

  try { fs.unlinkSync(upFull); } catch (_e) { /* ignore */ }
  return h;
}

// ============ 3. 整改→提交复查→复查通过/退回→正式关闭 ============
async function suiteStateFlow() {
  const h = await createHazard('状态流转主流程');
  const r1 = await hazardService.rectify({ id: String(h) }, { rectification: '已整改' }, PC_EDIT);
  const r2 = await hazardService.submitReview({ id: String(h) }, PC_EDIT);
  const r3 = await hazardService.review({ id: String(h) }, { reviewResult: 'pass', reviewNote: '合格' }, PC_REVIEW);
  const r4 = await hazardService.close({ id: String(h) }, { closeNote: '同意关闭' }, PC_CLOSE);
  const v = await versionsOf(h);
  check('state_flow_pass_close_versions_increment',
    !r1.error && !r2.error && !r3.error && !r4.error
      && expectSeq(v, 9)
      && JSON.stringify(vTypes(v)) === JSON.stringify(['create', 'rectify', 'status_change', 'submit_review', 'status_change', 'review', 'status_change', 'close', 'status_change'])
      && v[1].changed_by === '李整改' && v[3].changed_by === '李整改' && v[5].changed_by === '王复核' && v[7].changed_by === '赵关闭',
    { versions: vList(v), types: vTypes(v), actors: vActors(v) });

  const h2 = await createHazard('状态流转退回流程');
  await hazardService.rectify({ id: String(h2) }, { rectification: '首次整改' }, PC_EDIT);
  await hazardService.submitReview({ id: String(h2) }, PC_EDIT);
  const reject = await hazardService.review({ id: String(h2) }, { reviewResult: 'fail', reviewNote: '退回重新整改' }, PC_REVIEW);
  const afterRejectStatus = (await pool.query('SELECT status, review_result FROM public.hazards WHERE id=$1', [h2])).rows[0];
  await hazardService.rectify({ id: String(h2) }, { rectification: '二次整改' }, PC_EDIT);
  await hazardService.submitReview({ id: String(h2) }, PC_EDIT);
  await hazardService.review({ id: String(h2) }, { reviewResult: 'pass', reviewNote: '二次合格' }, PC_REVIEW);
  const close2 = await hazardService.close({ id: String(h2) }, {}, PC_CLOSE);
  const v2 = await versionsOf(h2);
  const final2 = (await pool.query('SELECT status FROM public.hazards WHERE id=$1', [h2])).rows[0];
  check('state_flow_reject_then_pass_close_versions_increment',
    !reject.error && afterRejectStatus.status === 'processing' && afterRejectStatus.review_result === 'fail' && !close2.error && final2.status === 'closed' && expectSeq(v2, 13),
    { versions: vList(v2), types: vTypes(v2), afterRejectStatus, finalStatus: final2.status });
}

// ============ 4. 移动端流程 ============
async function suiteMobile() {
  const submit = await ops.submitHazard(pool, MOBILE_ACTOR, { client_request_id: `${PREFIX}:m:submit`, description: `${PREFIX} 移动端流程`, township: '测试镇', source: 'acc02' });
  const h = Number(submit.data && (submit.data.hazardId || submit.data.record_id));
  const a = await ops.assignHazard(pool, MOBILE_ACTOR, { record_id: String(h), assignee_id: String(MOBILE_ACTOR.employeeId) });
  const r = await ops.rectifyHazard(pool, MOBILE_ACTOR, { record_id: String(h), note: '已整改', photo_tokens: ['acc02-photo'] });
  const p = await ops.reviewHazard(pool, MOBILE_ACTOR, { record_id: String(h), action: 'pass', comment: '通过' });
  const v = await versionsOf(h);
  const log = (await pool.query("SELECT count(*)::int AS n FROM public.sys_operation_log WHERE target_type='hazard' AND target_id::text=$1 AND action IN ('mobile_hazard_submit','mobile_hazard_assign','mobile_hazard_rectify','mobile_hazard_review_pass')", [String(h)])).rows[0].n;
  check('mobile_all_paths_versions_real_actor', submit.ok && a.ok && r.ok && p.ok && expectSeq(v, 4) && vActors(v).every((x) => x === '移动端管理员') && log === 4, { versions: vList(v), types: vTypes(v), actors: vActors(v), sysLogs: log });

  const submit2 = await ops.submitHazard(pool, MOBILE_ACTOR, { client_request_id: `${PREFIX}:m:submit2`, description: `${PREFIX} 移动端退回`, township: '测试镇', source: 'acc02' });
  const h2 = Number(submit2.data.hazardId || submit2.data.record_id);
  await ops.assignHazard(pool, MOBILE_ACTOR, { record_id: String(h2), assignee_id: String(MOBILE_ACTOR.employeeId) });
  await ops.rectifyHazard(pool, MOBILE_ACTOR, { record_id: String(h2), note: '首次整改', photo_tokens: ['acc02-photo2'] });
  await ops.reviewHazard(pool, MOBILE_ACTOR, { record_id: String(h2), action: 'reject', comment: '退回' });
  await ops.rectifyHazard(pool, MOBILE_ACTOR, { record_id: String(h2), note: '二次整改', photo_tokens: ['acc02-photo3'] });
  await ops.reviewHazard(pool, MOBILE_ACTOR, { record_id: String(h2), action: 'pass', comment: '通过' });
  const v2 = await versionsOf(h2);
  check('mobile_reject_then_pass_versions_increment', expectSeq(v2, 6), { versions: vList(v2), types: vTypes(v2) });
}

// ============ 5. 风险点生成隐患 ============
async function suiteRiskGenerate() {
  const riskIns = await pool.query(
    "INSERT INTO public.risk_sources (name, level, measures, is_deleted) VALUES ($1, '三级', '测试管控措施', false) RETURNING id",
    [`${PREFIX} 风险点`]
  );
  const riskId = riskIns.rows[0].id;
  const res = await riskControlService.generateHazard({ id: String(riskId) }, { description: `${PREFIX} 风险生成隐患`, changedBy: '伪造客户端' }, RISK_USER);
  const hid = res && res.__t === 'json' && res.payload ? Number(res.payload.id) : null;
  const v = hid ? await versionsOf(hid) : [];
  const hvRow = hid ? (await pool.query('SELECT id, description, related_risk_id FROM public.hazards WHERE id=$1', [hid])).rows[0] : null;
  check('risk_generate_hazard_version_real_actor', !res.error && Boolean(hid) && Boolean(hvRow) && v.length === 1 && v[0].version === '1.0' && v[0].change_type === 'create' && v[0].changed_by === '风险管理员', { response: res && res.message, hazard: hvRow, versions: vList(v), actors: vActors(v) });
}

// ============ 6. 版本写入失败回滚 ============
async function suiteRollbacks() {
  // 6.1 create failure：隐患 + Outbox 全部回滚
  const outboxBeforeCreate = (await pool.query('SELECT count(*)::int AS n FROM public.pg_sync_outbox')).rows[0].n;
  const hvBeforeCreate = (await pool.query('SELECT count(*)::int AS n FROM public.hazard_versions')).rows[0].n;
  const createDesc = `${PREFIX} 创建失败回滚-${RUN}`;
  await failTrigger({ changeType: 'create', summaryLike: '创建隐患%', allSummary: true });
  let createErr = null;
  try {
    await hazardService.create({ description: createDesc, location: '测试', checker: '测试' }, PC_CREATE);
  } catch (e) { createErr = e; } finally { await clearFailTrigger(); }
  const hRows = (await pool.query('SELECT count(*)::int AS n FROM public.hazards WHERE description=$1', [createDesc])).rows[0].n;
  const outboxAfterCreate = (await pool.query('SELECT count(*)::int AS n FROM public.pg_sync_outbox')).rows[0].n;
  const hvAfterCreate = (await pool.query('SELECT count(*)::int AS n FROM public.hazard_versions')).rows[0].n;
  check('version_failure_create_rolls_back_hazard_and_outbox', Boolean(createErr) && createErr.code === 'P0001' && hRows === 0 && outboxAfterCreate === outboxBeforeCreate && hvAfterCreate === hvBeforeCreate, { error: createErr && createErr.message, hazardRows: hRows, outboxBeforeCreate, outboxAfterCreate, hvBeforeCreate, hvAfterCreate });

  // 6.2 update failure：描述/Outbox/版本/log 全部回滚
  const hu = await createHazard('编辑失败回滚');
  const beforeU = (await pool.query('SELECT description FROM public.hazards WHERE id=$1', [hu])).rows[0];
  const outBeforeU = (await outboxRows(hu)).length;
  const vBeforeU = (await versionsOf(hu)).length;
  await failTrigger({ hazardId: hu, changeType: 'update', summaryLike: '编辑隐患%' });
  let updErr = null;
  try { await hazardService.update({ id: String(hu) }, { description: `${PREFIX} 不应提交的编辑` }, PC_EDIT); } catch (e) { updErr = e; } finally { await clearFailTrigger(); }
  const afterU = (await pool.query('SELECT description FROM public.hazards WHERE id=$1', [hu])).rows[0];
  const outAfterU = (await outboxRows(hu)).length;
  const vAfterU = (await versionsOf(hu));
  check('version_failure_update_rolls_back_business_outbox_and_versions', Boolean(updErr) && updErr.code === 'P0001' && afterU.description === beforeU.description && outAfterU === outBeforeU && vAfterU.length === vBeforeU && expectSeq(vAfterU, 1), { error: updErr && updErr.message, before: beforeU, after: afterU, outbox: [outBeforeU, outAfterU], versions: vList(vAfterU) });

  // 6.3 soft delete failure：is_deleted/Outbox 回滚
  const hd = await createHazard('删除失败回滚');
  const outBeforeD = (await outboxRows(hd)).length;
  await failTrigger({ hazardId: hd, changeType: 'delete', summaryLike: '软删除隐患%' });
  let delErr = null;
  try { await hazardService.remove({ id: String(hd) }, PC_EDIT); } catch (e) { delErr = e; } finally { await clearFailTrigger(); }
  const rowD = (await pool.query('SELECT is_deleted FROM public.hazards WHERE id=$1', [hd])).rows[0];
  const outAfterD = (await outboxRows(hd)).length;
  const vD = await versionsOf(hd);
  check('version_failure_delete_rolls_back_soft_delete_and_outbox', Boolean(delErr) && delErr.code === 'P0001' && rowD.is_deleted === false && outAfterD === outBeforeD && expectSeq(vD, 1), { error: delErr && delErr.message, isDeleted: rowD.is_deleted, outbox: [outBeforeD, outAfterD], versions: vList(vD) });

  // 6.4 attachment upload failure：附件行与文件清理
  const ha = await createHazard('附件上传失败回滚');
  const { req: failUpReq, full: failUpFull } = makeUploadReq(PC_ATTACH.user, {});
  await failTrigger({ hazardId: ha, changeType: 'create', summaryLike: '上传附件%' });
  let upErr = null;
  try { await hazardService.uploadAttachment(failUpReq, { id: String(ha) }); } catch (e) { upErr = e; } finally { await clearFailTrigger(); }
  const attCount = (await pool.query('SELECT count(*)::int AS n FROM public.hazard_attachments WHERE hazard_id=$1', [ha])).rows[0].n;
  const vA = await versionsOf(ha);
  const fileCleaned = !fs.existsSync(failUpFull);
  if (!fileCleaned) { try { fs.unlinkSync(failUpFull); } catch (_e) { /* ignore */ } }
  check('version_failure_attachment_upload_rolls_back_and_cleans_file', Boolean(upErr) && upErr.code === 'P0001' && attCount === 0 && expectSeq(vA, 1) && fileCleaned, { error: upErr && upErr.message, attachmentRows: attCount, versions: vList(vA), fileCleaned });

  // 6.5 attachment delete failure：附件状态保持未删除
  const ha2 = await createHazard('附件删除失败回滚');
  const { req: okUpReq, full: okUpFull } = makeUploadReq(PC_ATTACH.user, {});
  const okUp = await hazardService.uploadAttachment(okUpReq, { id: String(ha2) });
  const aid = okUp && okUp.payload ? okUp.payload.id : null;
  await failTrigger({ hazardId: ha2, changeType: 'delete', summaryLike: '删除附件%' });
  let delAttErr = null;
  try { await hazardService.deleteAttachment({ id: String(ha2), aid: String(aid) }, PC_DEL_ATTACH); } catch (e) { delAttErr = e; } finally { await clearFailTrigger(); }
  const attRow = aid ? (await pool.query('SELECT is_deleted FROM public.hazard_attachments WHERE id=$1', [aid])).rows[0] : null;
  const vA2 = await versionsOf(ha2);
  try { fs.unlinkSync(okUpFull); } catch (_e) { /* ignore */ }
  check('version_failure_attachment_delete_rolls_back_status', Boolean(delAttErr) && delAttErr.code === 'P0001' && Boolean(attRow) && attRow.is_deleted === false && JSON.stringify(vList(vA2)) === JSON.stringify(['1.0', '1.1']), { error: delAttErr && delAttErr.message, attachment: attRow, versions: vList(vA2) });

  // 6.6 mobile assign failure：状态/Outbox/审计日志全部回滚
  const submit = await ops.submitHazard(pool, MOBILE_ACTOR, { client_request_id: `${PREFIX}:m:fail`, description: `${PREFIX} 移动端失败回滚`, township: '测试镇', source: 'acc02' });
  const hm = Number(submit.data.hazardId || submit.data.record_id);
  const beforeM = (await pool.query('SELECT status, assigned_to_employee_id FROM public.hazards WHERE id=$1', [hm])).rows[0];
  const outBeforeM = (await outboxRows(hm)).length;
  const logBeforeM = await countLogs(hm, 'mobile_hazard_assign');
  await failTrigger({ hazardId: hm, changeType: 'mobile_hazard_assign' });
  let mobileErr = null;
  try { await ops.assignHazard(pool, MOBILE_ACTOR, { record_id: String(hm), assignee_id: String(MOBILE_ACTOR.employeeId) }); } catch (e) { mobileErr = e; } finally { await clearFailTrigger(); }
  const afterM = (await pool.query('SELECT status, assigned_to_employee_id FROM public.hazards WHERE id=$1', [hm])).rows[0];
  const outAfterM = (await outboxRows(hm)).length;
  const vM = await versionsOf(hm);
  const logAfterM = await countLogs(hm, 'mobile_hazard_assign');
  check('version_failure_mobile_assign_rolls_back_business_outbox_and_log', Boolean(mobileErr) && mobileErr.code === 'P0001' && afterM.status === beforeM.status && afterM.assigned_to_employee_id == null && outAfterM === outBeforeM && vM.length === 1 && logAfterM === logBeforeM, { error: mobileErr && mobileErr.message, before: beforeM, after: afterM, outbox: [outBeforeM, outAfterM], versions: vList(vM), logs: [logBeforeM, logAfterM] });
}

// ============ 7. 缺少 actor / 无事务连接 ============
async function suiteFailClosed() {
  const h = await createHazard('身份与事务校验');
  const vBefore = (await versionsOf(h)).length;
  const hazardsBefore = (await pool.query('SELECT count(*)::int AS n FROM public.hazards')).rows[0].n;
  const missingActorResults = {};
  for (const [name, fn] of [
    ['create', () => hazardService.create({ description: `${PREFIX} 无操作人` }, { user: null })],
    ['update', () => hazardService.update({ id: String(h) }, { description: '无操作人修改' }, { user: null })],
    ['remove', () => hazardService.remove({ id: String(h) }, { user: null })],
    ['rectify', () => hazardService.rectify({ id: String(h) }, { rectification: 'x' }, { user: null })],
    ['submitReview', () => hazardService.submitReview({ id: String(h) }, { user: null })],
    ['review', () => hazardService.review({ id: String(h) }, { reviewResult: 'pass' }, { user: null })],
    ['close', () => hazardService.close({ id: String(h) }, {}, { user: null })],
  ]) {
    missingActorResults[name] = await fn();
  }
  const { req: noActorUp, full: noActorFile } = makeUploadReq({ id: 1, username: '', realName: '', role: 'admin' }, {});
  missingActorResults.uploadZeroName = await hazardService.uploadAttachment(noActorUp, { id: String(h) });
  const uploadFileCleaned = !fs.existsSync(noActorFile);
  if (!uploadFileCleaned) { try { fs.unlinkSync(noActorFile); } catch (_e) { /* ignore */ } }
  const delActorRes = await hazardService.deleteAttachment({ id: String(h), aid: '1' }, { user: { id: 1, username: '', realName: '', role: 'admin' } });
  missingActorResults.deleteAttachment = delActorRes;
  const allRejected = Object.values(missingActorResults).every((r) => r && r.error && r.error.code !== undefined);
  const descAfter = (await pool.query('SELECT description FROM public.hazards WHERE id=$1', [h])).rows[0].description;
  const vAfter = (await versionsOf(h)).length;
  const hazardsAfter = (await pool.query('SELECT count(*)::int AS n FROM public.hazards')).rows[0].n;
  check('missing_actor_rejects_all_formal_writes', allRejected && descAfter === `${PREFIX} 身份与事务校验` && vAfter === vBefore && hazardsAfter === hazardsBefore && uploadFileCleaned, { codes: Object.fromEntries(Object.entries(missingActorResults).map(([k, r]) => [k, r && r.error && r.error.code])), uploadFileCleaned, versions: [vBefore, vAfter], hazards: [hazardsBefore, hazardsAfter] });

  const mobileResults = {};
  for (const [name, fn] of [
    ['submitHazard', () => ops.submitHazard(pool, { userId: null }, { client_request_id: `${PREFIX}:noactor`, description: 'x' })],
    ['assignHazard', () => ops.assignHazard(pool, { userId: 301, employeeName: '' }, { record_id: String(h), assignee_id: '1' })],
    ['rectifyHazard', () => ops.rectifyHazard(pool, { userId: 0, employeeName: '无' }, { record_id: String(h), photo_tokens: ['x'] })],
    ['reviewHazard', () => ops.reviewHazard(pool, { userId: 301, employeeName: 'unknown' }, { record_id: String(h), action: 'pass' })],
  ]) {
    try { await fn(); mobileResults[name] = 'NO_ERROR'; } catch (e) { mobileResults[name] = e.code || e.message; }
  }
  check('missing_actor_rejects_mobile_writes', Object.values(mobileResults).every((x) => x === 'HAZARD_AUDIT_ACTOR_REQUIRED'), mobileResults);

  const riskNoActor = await riskControlService.generateHazard({ id: '1' }, { description: '无操作人风险生成', changedBy: '伪造' }, null);
  check('missing_actor_rejects_risk_generate', Boolean(riskNoActor && riskNoActor.error && riskNoActor.error.code === -3), riskNoActor && riskNoActor.error);

  // 无事务连接：hazardService 全部正式写入拒绝且无部分写入
  const stateBefore = {
    hazards: (await pool.query('SELECT count(*)::int AS n FROM public.hazards')).rows[0].n,
    attachments: (await pool.query('SELECT count(*)::int AS n FROM public.hazard_attachments')).rows[0].n,
    versions: (await pool.query('SELECT count(*)::int AS n FROM public.hazard_versions')).rows[0].n,
  };
  const origConnect = pool.connect;
  const noTx = {};
  const { req: noTxUp, full: noTxFile } = makeUploadReq(PC_ATTACH.user, {});
  try {
    pool.connect = undefined;
    for (const [name, fn] of [
      ['create', () => hazardService.create({ description: `${PREFIX} 无事务连接` }, PC_CREATE)],
      ['update', () => hazardService.update({ id: String(h) }, { description: '无事务修改' }, PC_EDIT)],
      ['remove', () => hazardService.remove({ id: String(h) }, PC_EDIT)],
      ['uploadAttachment', () => hazardService.uploadAttachment(noTxUp, { id: String(h) })],
      ['deleteAttachment', () => hazardService.deleteAttachment({ id: String(h), aid: '1' }, PC_DEL_ATTACH)],
      ['riskGenerate', () => riskControlService.generateHazard({ id: '1' }, { description: `${PREFIX} 无事务风险生成` }, RISK_USER)],
    ]) {
      try { await fn(); noTx[name] = 'NO_ERROR'; } catch (e) { noTx[name] = e.code || e.message; }
    }
  } finally {
    pool.connect = origConnect;
  }
  const fileCleanedNoTx = !fs.existsSync(noTxFile);
  if (!fileCleanedNoTx) { try { fs.unlinkSync(noTxFile); } catch (_e) { /* ignore */ } }
  const stateAfter = {
    hazards: (await pool.query('SELECT count(*)::int AS n FROM public.hazards')).rows[0].n,
    attachments: (await pool.query('SELECT count(*)::int AS n FROM public.hazard_attachments')).rows[0].n,
    versions: (await pool.query('SELECT count(*)::int AS n FROM public.hazard_versions')).rows[0].n,
  };
  check('missing_transaction_connection_rejects_all_hazard_writes', Object.values(noTx).every((x) => x === 'DB_TRANSACTION_REQUIRED') && stateBefore.hazards === stateAfter.hazards && stateBefore.attachments === stateAfter.attachments && stateBefore.versions === stateAfter.versions && fileCleanedNoTx, { results: noTx, before: stateBefore, after: stateAfter, fileCleanedNoTx });

  let mobileQueries = 0;
  const dbNoTx = { query: async () => { mobileQueries += 1; throw new Error('不应查询'); } };
  const mobileNoTx = {};
  for (const [name, fn] of [
    ['submitHazard', () => ops.submitHazard(dbNoTx, MOBILE_ACTOR, { client_request_id: `${PREFIX}:notx`, description: 'x' })],
    ['assignHazard', () => ops.assignHazard(dbNoTx, MOBILE_ACTOR, { record_id: String(h), assignee_id: '1' })],
    ['rectifyHazard', () => ops.rectifyHazard(dbNoTx, MOBILE_ACTOR, { record_id: String(h), photo_tokens: ['x'] })],
    ['reviewHazard', () => ops.reviewHazard(dbNoTx, MOBILE_ACTOR, { record_id: String(h), action: 'pass' })],
  ]) {
    try { await fn(); mobileNoTx[name] = 'NO_ERROR'; } catch (e) { mobileNoTx[name] = e.code || e.message; }
  }
  check('missing_transaction_connection_rejects_mobile_writes', Object.values(mobileNoTx).every((x) => x === 'DB_TRANSACTION_REQUIRED') && mobileQueries === 0, { results: mobileNoTx, queries: mobileQueries });
}

// ============ 8. 多路径并发写入同一隐患 ============
async function suiteConcurrency() {
  const h = await createHazard('多路径并发');
  // 3 个 PC 编辑 + 1 个移动端指派 同时写入同一隐患；全部成功且版本 1.1..1.4 不重复
  const results = await Promise.allSettled([
    hazardService.update({ id: String(h) }, { description: `${PREFIX} 并发编辑 1` }, PC_EDIT),
    hazardService.update({ id: String(h) }, { remark: '并发编辑 2' }, PC_EDIT),
    hazardService.update({ id: String(h) }, { location: '并发编辑 3地点' }, PC_EDIT),
    ops.assignHazard(pool, MOBILE_ACTOR, { record_id: String(h), assignee_id: String(MOBILE_ACTOR.employeeId) }),
  ]);
  const okCount = results.filter((x) => x.status === 'fulfilled' && !(x.value && x.value.error) && !(x.value && x.value.ok === false)).length;
  const v = await versionsOf(h);
  const seqOk = v.length === 5 && new Set(vList(v)).size === 5 && JSON.stringify(vList(v)) === JSON.stringify(['1.0', '1.1', '1.2', '1.3', '1.4']);
  check('multi_path_concurrency_same_hazard_no_duplicate_or_regression', okCount === 4 && seqOk, { outcomes: results.map((r) => r.status === 'fulfilled' ? (r.value && r.value.error ? { error: r.value.error } : (r.value && r.value.ok === false ? { ok: false, status: r.value.status, code: r.value.code } : { ok: true })) : { rejected: r.reason && r.reason.message }), versions: vList(v), types: vTypes(v), actors: vActors(v) });
}

// ============ 9. 新代码不得生成 admin 虚假操作人 ============
async function suiteNoAdminFabrication() {
  const r = await pool.query(
    `SELECT count(*)::int AS n FROM public.hazard_versions hv
      JOIN public.hazards h ON h.id = hv.hazard_id
     WHERE h.description LIKE $1 AND (hv.changed_by IS NULL OR hv.changed_by IN ('admin','unknown','system'))`,
    [`${PREFIX}%`]
  );
  check('no_fabricated_admin_or_unknown_changed_by', r.rows[0].n === 0, r.rows[0]);
}

async function main() {
  const out = { startedAt: new Date().toISOString(), host: DB_HOST, port: DB_PORT, database: DB_NAME, checks: [] };
  await testConnection();
  const conn = await pool.query('SELECT current_database() AS db, inet_server_port() AS port, current_user AS usr');
  if (conn.rows[0].db !== DB_NAME || Number(conn.rows[0].port) !== DB_PORT) {
    throw new Error(`连接目标不符: ${JSON.stringify(conn.rows[0])}`);
  }
  if (!isConnected()) throw new Error('isConnected() 在隔离库连接后仍为 false');
  try {
    await suitePcCrud();
    await suiteAttachments();
    await suiteStateFlow();
    await suiteMobile();
    await suiteRiskGenerate();
    await suiteRollbacks();
    await suiteFailClosed();
    await suiteConcurrency();
    await suiteNoAdminFabrication();
  } finally {
    for (const f of tempFiles) { try { fs.unlinkSync(f); } catch (_e) { /* ignore */ } }
  }
  out.finishedAt = new Date().toISOString();
  out.connection = conn.rows[0];
  out.checks = checks;
  out.allPass = checks.length > 0 && checks.every((c) => c.ok);
  if (OUT) {
    fs.mkdirSync(path.dirname(path.resolve(OUT)), { recursive: true });
    fs.writeFileSync(path.resolve(OUT), JSON.stringify(out, null, 2) + '\n', 'utf8');
  }
  console.log(`SUMMARY allPass=${out.allPass} checks=${checks.length}`);
  if (!out.allPass) process.exitCode = 1;
}

main().catch((e) => { console.error('FATAL', e && (e.stack || e.message)); process.exit(1); }).finally(async () => {
  try { await pool.end(); } catch (_e) { /* ignore */ }
});
