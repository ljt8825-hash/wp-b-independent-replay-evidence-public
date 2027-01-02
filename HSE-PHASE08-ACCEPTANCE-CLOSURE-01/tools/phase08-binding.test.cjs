#!/usr/bin/env node
/**
 * PHASE08 WP02 附件业务绑定闭环本地隔离集成测试。
 * 仅访问 127.0.0.1:5670 + 127.0.0.1:55439/test_hse_phase08_mp_20270102。
 * 覆盖 patrol/submit、patrol/attach、assign/complete、hazard/submit、hazard/rectify、training/submit、training/onboard/submit，
 * 验证事务回滚、幂等、跨角色附件读取权限（admin 上传 / hse_manager 审核 / viewer 无权），不修改生产。
 */
'use strict';
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const SERVER = 'G:/hse-dashboard/.worktrees/server-phase08-acceptance-closure-01/server';
const { Pool } = require(path.join(SERVER, 'node_modules/pg'));
const BASE = 'http://127.0.0.1:5670';
const OUT = process.argv[2] || 'G:/hse-dashboard/HSE-PHASE08-ACCEPTANCE-CLOSURE-01/logs/attachment-binding-results.json';
const DB = { host: '127.0.0.1', port: 55439, user: 'postgres', database: 'test_hse_phase08_mp_20270102' };
const POOL = new Pool({ ...DB, max: 2 });
const PASSWORD = 'Phase08!Test#2028';
const PHONES = { admin: '13800080001', reviewer: '13800080002', viewer: '13800080003' };
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');
const MONTH = new Date().toISOString().slice(0, 7);
const tag = Date.now().toString(36) + crypto.randomBytes(2).toString('hex');
const rid = (k) => `phase08-${k}-${tag}-${crypto.randomBytes(2).toString('hex')}`;
const results = [];
function rec(id, name, pass, status, detail) {
  results.push({ id, name, pass: !!pass, httpStatus: status, detail: detail || '' });
  console.log(`[${pass ? 'PASS' : 'FAIL'}] ${id} ${name} -> HTTP ${status} ${detail ? '| ' + detail : ''}`);
}
async function http(method, p, { token, json, form } = {}) {
  const headers = {};
  if (token) headers.Authorization = 'Bearer ' + token;
  let body;
  if (json !== undefined) { headers['Content-Type'] = 'application/json'; body = JSON.stringify(json); }
  else if (form) body = form;
  const res = await fetch(BASE + p, { method, headers, body });
  const text = await res.text();
  let b = null; try { b = text ? JSON.parse(text) : null; } catch (_) {}
  return { status: res.status, body: b, text: text.slice(0, 500) };
}
async function upload(token, name) {
  const form = new FormData();
  form.append('file', new Blob([PNG], { type: 'image/png' }), name || ('p08-' + tag + '.png'));
  const r = await http('POST', '/api/mobile/v1/attachments', { token, form });
  const id = String((r.body && r.body.data && r.body.data.attachmentId) || '');
  return { id, status: r.status, body: r.body };
}
async function login(phone) {
  const r = await http('POST', '/api/mobile/auth/login', { json: { phone, password: PASSWORD } });
  const b = r.body || {};
  return { status: r.status, token: (b.data && (b.data.token || b.data.accessToken)) || b.token || '', body: b };
}
async function attRow(id) { return (await POOL.query('SELECT id,status,biz_type,biz_id,slot,uploader_user_id FROM public.biz_attachments WHERE id=$1', [id])).rows[0] || null; }
async function count(table, where, params) { return Number((await POOL.query(`SELECT count(*)::int n FROM public.${table} WHERE ${where}`, params)).rows[0].n); }
async function main() {
  const health = await http('GET', '/api/health');
  const who = (await POOL.query("SELECT current_database() db, inet_server_addr()::text addr, inet_server_port() port")).rows[0];
  rec('BIND-00', '隔离环境与数据库确认', health.status === 200 && who.db === DB.database && String(who.addr).startsWith('127.0.0.1') && Number(who.port) === 55439, health.status, JSON.stringify(who));
  const admin = await login(PHONES.admin), review = await login(PHONES.reviewer), viewer = await login(PHONES.viewer);
  rec('BIND-01', '三角色本地隔离登录（admin/hse_manager/viewer）', admin.status === 200 && review.status === 200 && viewer.status === 200 && !!admin.token && !!review.token && !!viewer.token, 200, '密码不落日志');
  const A = admin.token, R = review.token, V = viewer.token;

  // ===== 1. patrol/submit 事务绑定 + 幂等 =====
  const pScene = await upload(A, 'patrol-scene.png');
  const pRect = await upload(A, 'patrol-rectify.png');
  const pTask = await upload(A, 'patrol-task.png');
  rec('PAT-01', '巡查/整改附件上传为 staging', pScene.status === 201 && pRect.status === 201 && pTask.status === 201 && (await attRow(pScene.id)).status === 'staging', 201, `ids=${pScene.id},${pRect.id},${pTask.id}`);
  // 绑定前 reviewer 对 staging 无权读取
  const stageReview = await http('GET', `/api/mobile/v1/attachments/${pScene.id}/url`, { token: R });
  rec('PERM-01', '绑定前审核员不可读取他人 staging 附件', stageReview.status === 403, stageReview.status, 'fail-closed 未放宽权限');

  const patrolReq = {
    inspection_time: '2027-01-02 18:00:00', grid: 'PHASE08测试作业单元·PHASE08测试管理员', problem_type: '三违',
    description: 'PHASE08绑定闭环巡查测试', is_violation: '是', violation_desc: '测试三违', violation_people: 'PHASE08测试管理员',
    violation_sex: '男', violation_age: '30', violation_job: '保洁员', client_request_id: rid('patrol'), source: '上报', photo_taken: true, photo_tokens: [pScene.id],
  };
  const pBefore = await count('grid_inspection_records', '1=1', []);
  const pRes = await http('POST', '/api/mobile/v1/patrol/submit', { token: A, json: patrolReq });
  const patrolId = pRes.body && pRes.body.record_id;
  const pRow = await attRow(pScene.id);
  const pCount = await count('grid_inspection_records', 'client_request_id=$1', [patrolReq.client_request_id]);
  rec('PAT-02', '巡查提交成功并同事务绑定附件（patrol/scene）', pRes.status === 200 && pRes.body.success === true && !!patrolId && pRow.status === 'bound' && pRow.biz_type === 'patrol' && String(pRow.biz_id) === String(patrolId) && pRow.slot === 'scene' && pCount === 1, pRes.status, `patrolId=${patrolId}, row=${JSON.stringify(pRow)}`);
  const pDup = await http('POST', '/api/mobile/v1/patrol/submit', { token: A, json: patrolReq });
  const pCount2 = await count('grid_inspection_records', 'client_request_id=$1', [patrolReq.client_request_id]);
  rec('PAT-03', '巡查同 client_request_id 重复提交幂等且不重复绑定/报错', pDup.status === 200 && pDup.body.success === true && pDup.body.idempotent === true && String(pDup.body.record_id) === String(patrolId) && pCount2 === 1 && (await attRow(pScene.id)).status === 'bound', pDup.status, `idempotent=${pDup.body && pDup.body.idempotent}, count=${pCount2}`);

  const attachRes = await http('POST', '/api/mobile/v1/patrol/attach', { token: A, json: { record_id: patrolId, kind: 'rectify', photo_tokens: [pRect.id] } });
  const rRow = await attRow(pRect.id);
  rec('PAT-04', '巡查整改追加附件绑定（patrol/rectify）', attachRes.status === 200 && attachRes.body.success === true && rRow.status === 'bound' && String(rRow.biz_id) === String(patrolId) && rRow.slot === 'rectify', attachRes.status, `row=${JSON.stringify(rRow)}`);
  const attachDup = await http('POST', '/api/mobile/v1/patrol/attach', { token: A, json: { record_id: patrolId, kind: 'rectify', photo_tokens: [pRect.id] } });
  const attachRows = await count('biz_attachments', "biz_type='patrol' AND biz_id=$1 AND status='bound'", [patrolId]);
  rec('PAT-05', '巡查整改重复追加幂等、无重复绑定或异常', attachDup.status === 200 && attachDup.body.success === true && attachRows === 2, attachDup.status, `boundRows=${attachRows}`);

  const taskRes = await http('POST', '/api/mobile/v1/assign', { token: A, json: { record_id: patrolId, employee_code: 'P08ADMIN', client_request_id: rid('task') } });
  const taskId = taskRes.body && taskRes.body.data && taskRes.body.data.task_id || taskRes.body && taskRes.body.task_id;
  const compRes = await http('POST', '/api/mobile/v1/assign/complete', { token: A, json: { record_id: patrolId, note: 'PHASE08任务完成', photo_tokens: [pTask.id] } });
  const tRow = await attRow(pTask.id);
  const taskDb = (await POOL.query('SELECT status FROM public.mobile_dispatch_tasks WHERE id=$1', [taskId])).rows[0];
  rec('PAT-06', '派发任务完成与整改照片同事务绑定（patrol/rectify）', taskRes.status === 200 && compRes.status === 200 && compRes.body.success === true && tRow.status === 'bound' && String(tRow.biz_id) === String(patrolId) && tRow.slot === 'rectify' && taskDb && taskDb.status === 'done', compRes.status, `task=${taskId}, taskStatus=${taskDb && taskDb.status}, att=${JSON.stringify(tRow)}`);
  const compDup = await http('POST', '/api/mobile/v1/assign/complete', { token: A, json: { record_id: patrolId, note: '重复', photo_tokens: [pTask.id] } });
  rec('PAT-07', '已完成任务重复提交幂等', compDup.status === 200 && compDup.body.success === true && compDup.body.idempotent === true, compDup.status, `idempotent=${compDup.body && compDup.body.idempotent}`);

  // ===== 2. hazard submit / rectify =====
  const hScene = await upload(A, 'hazard-scene.png');
  const hRect = await upload(A, 'hazard-rectify.png');
  const hazReq = {
    category: '环境卫生', level: '一般隐患', description: 'PHASE08绑定闭环隐患测试', location: '宁城街道',
    find_time: '2027-01-02 18:10:00', client_request_id: rid('hazard'), ai_raw: '', rectify_basis: '现场保洁标准',
    rectify_suggestion: '立即清理', risk_level: '一般风险', photo_tokens: [hScene.id],
  };
  const hRes = await http('POST', '/api/mobile/v1/hazard/submit', { token: A, json: hazReq });
  const hazId = String(hRes.body && (hRes.body.record_id || hRes.body.hazardId) || '');
  const hRow0 = await attRow(hScene.id);
  rec('HAZ-01', '隐患登记成功并同事务绑定附件（hazard/scene）', hRes.status === 200 && hRes.body.success === true && !!hazId && hRow0.status === 'bound' && hRow0.biz_type === 'hazard' && String(hRow0.biz_id) === hazId && hRow0.slot === 'scene', hRes.status, `hazardId=${hazId}, row=${JSON.stringify(hRow0)}`);
  const hDup = await http('POST', '/api/mobile/v1/hazard/submit', { token: A, json: hazReq });
  rec('HAZ-02', '隐患重复提交幂等且不因已绑定附件报错', hDup.status === 200 && hDup.body.success === true && hDup.body.idempotent === true && String(hDup.body.record_id || hDup.body.hazardId) === hazId, hDup.status, `idempotent=${hDup.body && hDup.body.idempotent}`);
  const assignRes = await http('POST', '/api/mobile/v1/hazard/assign', { token: A, json: { record_id: hazId, employee_code: 'P08ADMIN', note: 'PHASE08指派' } });
  const rectRes = await http('POST', '/api/mobile/v1/hazard/rectify', { token: A, json: { record_id: hazId, note: '已清理', photo_tokens: [hRect.id] } });
  const hRow1 = await attRow(hRect.id);
  const hDb = (await POOL.query('SELECT status, rectify_photos FROM public.hazards WHERE id=$1', [hazId])).rows[0] || {};
  rec('HAZ-03', '隐患指派后整改提交并同事务绑定附件（hazard/rectify）', assignRes.status === 200 && rectRes.status === 200 && rectRes.body.success === true && hRow1.status === 'bound' && String(hRow1.biz_id) === hazId && hRow1.slot === 'rectify' && String(hDb.status) === 'pending_review' && Array.isArray(hDb.rectify_photos) && hDb.rectify_photos.map(String).includes(String(hRect.id)), rectRes.status, `hazardStatus=${hDb.status}, row=${JSON.stringify(hRow1)}`);

  // ===== 3. training submit / onboard submit =====
  const tSign = await upload(A, 'train-sign.png');
  const tScene = await upload(A, 'train-scene.png');
  const trainReq = {
    month: MONTH, client_request_id: rid('training'),
    items: [{ category: '三检表', state: '已上传', reason: '', trainDate: '', signTokens: [tSign.id], sceneTokens: [tScene.id], originRecordId: '', empCode: 'P08ADMIN', empName: 'PHASE08测试管理员' }],
  };
  const tRes = await http('POST', '/api/mobile/v1/training/submit', { token: A, json: trainReq });
  const trainRec = tRes.body && (tRes.body.record || (tRes.body.data && tRes.body.data.created && tRes.body.data.created[0])) || {};
  const trainId = String(trainRec.recordId || (tRes.body && tRes.body.data && tRes.body.data.records && tRes.body.data.records[0] && tRes.body.data.records[0].recordId) || '');
  const tSignRow = await attRow(tSign.id), tSceneRow = await attRow(tScene.id);
  const signTokens = (trainRec.signTokens || []).map(String), sceneTokens = (trainRec.sceneTokens || []).map(String);
  rec('TRN-01', '日常培训提交并绑定 sign/scene 附件', tRes.status === 200 && tRes.body.success === true && !!trainId && tSignRow.status === 'bound' && tSignRow.slot === 'sign' && String(tSignRow.biz_id) === trainId && tSceneRow.status === 'bound' && tSceneRow.slot === 'scene' && String(tSceneRow.biz_id) === trainId && signTokens.includes(String(tSign.id)) && sceneTokens.includes(String(tScene.id)), tRes.status, `recordId=${trainId}, sign=${JSON.stringify(tSignRow)}, scene=${JSON.stringify(tSceneRow)}`);
  const tDup = await http('POST', '/api/mobile/v1/training/submit', { token: A, json: trainReq });
  const tDupRec = tDup.body && (tDup.body.record || (tDup.body.data && tDup.body.data.created && tDup.body.data.created[0])) || {};
  const trainCount = await count('training_activity_records', 'client_request_id=$1', [trainReq.client_request_id + '-0']);
  rec('TRN-02', '培训重复提交幂等，返回同一记录及已绑定 token', tDup.status === 200 && tDup.body.success === true && String(tDupRec.recordId) === trainId && trainCount === 1 && (tDupRec.signTokens || []).map(String).includes(String(tSign.id)), tDup.status, `recordId=${tDupRec.recordId}, count=${trainCount}`);
  const tDetail = await http('POST', '/api/mobile/v1/training/detail', { token: R, json: { kind: 'inspect', recordId: trainId } });
  const tDetailRec = tDetail.body && tDetail.body.record || {};
  rec('TRN-03', '审核员读取培训详情返回 sign/scene 已绑定 token', tDetail.status === 200 && tDetail.body.success === true && (tDetailRec.signTokens || []).map(String).includes(String(tSign.id)) && (tDetailRec.sceneTokens || []).map(String).includes(String(tScene.id)), tDetail.status, `sign=${JSON.stringify(tDetailRec.signTokens)}, scene=${JSON.stringify(tDetailRec.sceneTokens)}`);

  const slotKeys = ['duty', 'companyExam', 'deptExam', 'teamExam', 'threeViol', 'induction'];
  const onboardAtts = {};
  for (const k of slotKeys) onboardAtts[k] = await upload(A, `onboard-${k}.png`);
  const onboardEmp = { name: 'P08ADMIN', code: 'P08ADMIN', dept: '安环管理部', hireDate: '', originRecordId: '' };
  for (const k of slotKeys) onboardEmp[k] = onboardAtts[k].id;
  const onboardReq = { month: MONTH, client_request_id: rid('onboard'), employees: [onboardEmp] };
  const oRes = await http('POST', '/api/mobile/v1/training/onboard/submit', { token: A, json: onboardReq });
  const oRec = oRes.body && (oRes.body.record || (oRes.body.data && oRes.body.data.created && oRes.body.data.created[0])) || {};
  const onboardId = String(oRec.recordId || (oRes.body && oRes.body.data && oRes.body.data.records && oRes.body.data.records[0] && oRes.body.data.records[0].recordId) || '');
  const onboardRows = await POOL.query("SELECT id,status,biz_type,biz_id,slot FROM public.biz_attachments WHERE biz_type='training_activity' AND biz_id=$1 AND status='bound' ORDER BY id", [onboardId]);
  const boundSlots = onboardRows.rows.map((x) => x.slot).sort();
  const detailOk = slotKeys.every((k) => Array.isArray(oRec[k + 'Tokens']) && oRec[k + 'Tokens'].map(String).includes(String(onboardAtts[k].id)));
  rec('TRN-04', '入职培训六拍照位提交并逐槽位绑定 duty/companyExam/deptExam/teamExam/threeViol/induction', oRes.status === 200 && oRes.body.success === true && !!onboardId && onboardRows.rows.length === 6 && JSON.stringify(boundSlots) === JSON.stringify(slotKeys.slice().sort()) && detailOk, oRes.status, `recordId=${onboardId}, slots=${JSON.stringify(boundSlots)}`);
  const oDup = await http('POST', '/api/mobile/v1/training/onboard/submit', { token: A, json: onboardReq });
  const oDupRec = oDup.body && (oDup.body.record || (oDup.body.data && oDup.body.data.created && oDup.body.data.created[0])) || {};
  const onboardCount = await count('training_activity_records', 'client_request_id=$1', [onboardReq.client_request_id + '-0']);
  rec('TRN-05', '入职培训重复提交幂等且不重复绑定', oDup.status === 200 && oDup.body.success === true && String(oDupRec.recordId) === onboardId && onboardCount === 1 && Array.isArray(oDupRec.dutyTokens) && oDupRec.dutyTokens.map(String).includes(String(onboardAtts.duty.id)), oDup.status, `recordId=${oDupRec.recordId}, count=${onboardCount}`);
  const oDetail = await http('POST', '/api/mobile/v1/training/detail', { token: R, json: { kind: 'onboard', recordId: onboardId } });
  const oDetailRec = oDetail.body && oDetail.body.record || {};
  const oDetailOk = slotKeys.every((k) => Array.isArray(oDetailRec[k + 'Tokens']) && oDetailRec[k + 'Tokens'].map(String).includes(String(onboardAtts[k].id)));
  rec('TRN-06', '审核员读取入职培训详情返回六个槽位 token', oDetail.status === 200 && oDetail.body.success === true && oDetailOk, oDetail.status, `keys=${slotKeys.join(',')}`);

  // training rollback: invalid token does not leave record
  const badTrainReq = { month: MONTH, client_request_id: rid('train-bad'), items: [{ category: '三检表', state: '已上传', signTokens: ['999999999'], sceneTokens: [], empCode: 'P08ADMIN', empName: 'PHASE08测试管理员' }] };
  const badTrain = await http('POST', '/api/mobile/v1/training/submit', { token: A, json: badTrainReq });
  const badTrainCount = await count('training_activity_records', 'client_request_id=$1', [badTrainReq.client_request_id + '-0']);
  rec('TRN-07', '培训绑定失败（不存在附件）整批回滚，不落业务记录', badTrain.status >= 400 && badTrain.status < 500 && badTrain.body && badTrain.body.success === false && badTrainCount === 0, badTrain.status, `count=${badTrainCount}, msg=${badTrain.body && badTrain.body.message}`);

  // ===== 4. rollback / misbinding =====
  const foreign = await upload(R, 'reviewer-owned.png');
  const hazBeforeForeign = await count('hazards', '1=1', []);
  const foreignReq = { ...hazReq, client_request_id: rid('hazard-foreign'), description: '越权附件绑定回滚测试', photo_tokens: [foreign.id] };
  const foreignRes = await http('POST', '/api/mobile/v1/hazard/submit', { token: A, json: foreignReq });
  const hazAfterForeign = await count('hazards', '1=1', []);
  const foreignRow = await attRow(foreign.id);
  rec('ROLL-01', '绑定他人附件被拒且隐患事务回滚、附件仍 staging、无错误关联', foreignRes.status >= 400 && foreignRes.status < 500 && foreignRes.body && foreignRes.body.success === false && hazAfterForeign === hazBeforeForeign && foreignRow.status === 'staging' && !foreignRow.biz_id, foreignRes.status, `status=${foreignRes.status}, code=${foreignRes.body && (foreignRes.body.errorCode || foreignRes.body.code)}, hazards ${hazBeforeForeign}->${hazAfterForeign}, att=${JSON.stringify(foreignRow)}`);

  const mixedValid = await upload(A, 'mixed-valid.png');
  const hazBeforeMixed = await count('hazards', '1=1', []);
  const mixedRes = await http('POST', '/api/mobile/v1/hazard/submit', { token: A, json: { ...hazReq, client_request_id: rid('hazard-mixed'), description: '混合无效附件回滚测试', photo_tokens: [mixedValid.id, '999999999'] } });
  const hazAfterMixed = await count('hazards', '1=1', []);
  const mixedRow = await attRow(mixedValid.id);
  rec('ROLL-02', '同一事务部分有效+部分无效附件：全部回滚，有效附件不误绑定', mixedRes.status >= 400 && mixedRes.status < 500 && hazAfterMixed === hazBeforeMixed && mixedRow.status === 'staging' && !mixedRow.biz_id, mixedRes.status, `hazards ${hazBeforeMixed}->${hazAfterMixed}, validAtt=${JSON.stringify(mixedRow)}`);

  const patrolBeforeBad = await count('grid_inspection_records', '1=1', []);
  const badPatrol = await http('POST', '/api/mobile/v1/patrol/submit', { token: A, json: { ...patrolReq, client_request_id: rid('patrol-bad'), photo_tokens: ['999999999'] } });
  const patrolAfterBad = await count('grid_inspection_records', '1=1', []);
  rec('ROLL-03', '巡查绑定失败整条记录回滚', badPatrol.status >= 400 && badPatrol.status < 500 && patrolAfterBad === patrolBeforeBad, badPatrol.status, `records ${patrolBeforeBad}->${patrolAfterBad}`);

  // ===== 5. 跨角色权限：bound 后 reviewer 200 / viewer 403 / uploader 200 =====
  const permTargets = [
    { name: 'patrol', id: pScene.id },
    { name: 'hazard', id: hScene.id },
    { name: 'training-sign', id: tSign.id },
    { name: 'training-onboard-duty', id: onboardAtts.duty.id },
  ];
  for (const t of permTargets) {
    const rr = await http('GET', `/api/mobile/v1/attachments/${t.id}/url`, { token: R });
    const vr = await http('GET', `/api/mobile/v1/attachments/${t.id}/url`, { token: V });
    const ar = await http('GET', `/api/mobile/v1/attachments/${t.id}/url`, { token: A });
    rec('PERM-' + t.name, `${t.name} 已绑定附件：审核员 200 / 无权 viewer 403 / 上传者 200`, rr.status === 200 && vr.status === 403 && ar.status === 200, rr.status, `reviewer=${rr.status}, viewer=${vr.status}, uploader=${ar.status}`);
  }
  // 审核员对每个业务读取 URL 后，确认预签名 URL host 为 mock 对象存储，非 HSE API
  const rr = await http('GET', `/api/mobile/v1/attachments/${pScene.id}/url`, { token: R });
  const signedUrl = rr.body && rr.body.data && rr.body.data.url || '';
  let host = ''; try { host = new URL(signedUrl).host; } catch (_) {}
  rec('PERM-URL', '绑定附件预签名 URL 指向对象存储域名而非 HSE API', rr.status === 200 && signedUrl.startsWith('https://') && host !== '127.0.0.1:5670', rr.status, `host=${host}`);

  const passed = results.filter((x) => x.pass).length, failed = results.length - passed;
  fs.writeFileSync(OUT, JSON.stringify({ total: results.length, passed, failed, database: DB.database, base: BASE, results }, null, 2) + '\n');
  console.log(`SUMMARY total=${results.length} passed=${passed} failed=${failed}`);
  process.exit(failed === 0 ? 0 : 1);
}
main().catch((e) => { console.error('FATAL', e.stack || e); process.exit(2); }).finally(() => { setTimeout(() => POOL.end().catch(() => {}), 100); });
