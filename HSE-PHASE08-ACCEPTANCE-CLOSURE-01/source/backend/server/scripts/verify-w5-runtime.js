'use strict';

/**
 * HSE-CORE-FIVE-ACCEPTANCE-GAPS-CLOSURE-01 / D 线
 * 事故 / 应急 / 安全档案 —— 真实 HTTP 运行验证（隔离端口 + 专用测试库）
 *
 * 前置：后端已以 DB_NAME=safety_dashboard_closure_d、PORT=5887 启动，
 *       JWT_SECRET 与脚本一致（默认 d-line-local-test-secret-0123456789）。
 *
 * 用法：
 *   node server/scripts/verify-w5-runtime.js phase=1
 *   (重启后端)
 *   node server/scripts/verify-w5-runtime.js phase=2
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const jwt = require('jsonwebtoken');
const { Pool } = require('pg');
require('dotenv').config({ path: path.join(__dirname, '..', '.env') });
const { resolveTestPort } = require('./integration-gate');
const TEST_DB_PORT = resolveTestPort(process.env);
process.env.DB_PORT = String(TEST_DB_PORT);

const BASE = process.env.D_LINE_BASE || 'http://127.0.0.1:5887';
const SECRET = process.env.D_LINE_JWT_SECRET || 'd-line-local-test-secret-0123456789';
const DB_NAME = process.env.DB_NAME || 'safety_dashboard_closure_d';
const PHASE = (process.argv.find((a) => a.startsWith('phase=')) || 'phase=1').split('=')[1];
const STATE_FILE = path.join(__dirname, '.d-line-state.json');

if (!/^safety_dashboard_closure_|^test_/i.test(DB_NAME)) {
  console.error(JSON.stringify({ ok: false, reason: `拒绝在非测试库运行：${DB_NAME}` }));
  process.exit(2);
}

const results = [];
function check(name, pass, detail) {
  results.push({ name, pass: Boolean(pass), detail });
  console.log(`${pass ? 'PASS' : 'FAIL'} :: ${name}${detail !== undefined ? ' :: ' + JSON.stringify(detail) : ''}`);
}

function tokenFor(id, username, role) {
  return jwt.sign({ id, username, role, type: 'access' }, SECRET, {
    expiresIn: '1h', jwtid: crypto.randomUUID(),
  });
}

const ADMIN = tokenFor(1, 'admin', 'admin');
const USER_A = tokenFor(75, 'h2660', 'grid_inspector');
const USER_B = tokenFor(76, 'h9065', 'grid_inspector');

async function api(method, urlPath, token, body) {
  const headers = { Authorization: `Bearer ${token}` };
  let payload;
  if (body instanceof FormData) {
    payload = body;
  } else if (body !== undefined) {
    headers['Content-Type'] = 'application/json';
    payload = JSON.stringify(body);
  }
  const res = await fetch(`${BASE}${urlPath}`, { method, headers, body: payload });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch (_) { /* 非 JSON（下载） */ }
  return { status: res.status, json, text, headers: res.headers };
}

function blobFor(filename, content) {
  return new Blob([content], { type: 'text/plain' });
}

async function upload(token, fileContent, filename, extra = {}) {
  const fd = new FormData();
  fd.append('file', blobFor(filename, fileContent), filename);
  Object.entries(extra).forEach(([k, v]) => fd.append(k, String(v)));
  return api('POST', '/api/hse/documents/upload', token, fd);
}

async function uploadVersion(token, fileId, fileContent, filename) {
  const fd = new FormData();
  fd.append('file', blobFor(filename, fileContent), filename);
  return api('POST', `/api/hse/documents/${fileId}/versions`, token, fd);
}

/** document_files.file_path 在现有实现中可能是绝对路径，也可能是 /uploads 相对路径 */
function resolveDiskPath(filePath) {
  if (!filePath) return null;
  if (path.isAbsolute(filePath)) return filePath;
  return path.join(__dirname, '..', filePath.replace(/^\//, ''));
}

async function phase1(db) {
  // ---------- 事故：读取可用 + 写入 503 ----------
  const before = await api('GET', '/api/accidents?page=1&pageSize=1', ADMIN);
  check('事故列表读取 200', before.status === 200 && before.json?.success === true, { status: before.status });
  const totalBefore = before.json?.data?.total ?? before.json?.data?.list?.length ?? 0;

  const list = await api('GET', '/api/accidents?page=1&pageSize=5', ADMIN);
  const sampleId = list.json?.data?.list?.[0]?.id;
  if (sampleId) {
    const detail = await api('GET', `/api/accidents/${sampleId}`, ADMIN);
    check('事故详情读取 200', detail.status === 200 && detail.json?.success === true, { status: detail.status, id: sampleId });
  } else {
    check('事故详情读取（无样本跳过）', true, 'no accident rows');
  }

  const createRes = await api('POST', '/api/accidents', ADMIN, {
    accident_date: '2026-12-01', level: '一般', description: 'D线结构缺失验证（不应落库）',
  });
  check('缺结构：事故新增返回 503 SCHEMA_NOT_READY',
    createRes.status === 503 && createRes.json?.code === 'SCHEMA_NOT_READY',
    { status: createRes.status, code: createRes.json?.code, missing: createRes.json?.data?.missingColumns });

  const after = await api('GET', '/api/accidents?page=1&pageSize=1', ADMIN);
  const totalAfter = after.json?.data?.total ?? after.json?.data?.list?.length ?? 0;
  check('事故新增无部分写入（总数不变）', Number(totalAfter) === Number(totalBefore), { totalBefore, totalAfter });

  if (sampleId) {
    const upd = await api('PUT', `/api/accidents/${sampleId}`, ADMIN, {
      accident_date: '2026-12-01', level: '一般', description: 'D线编辑结构缺失验证',
    });
    check('缺结构：事故编辑 503', upd.status === 503 && upd.json?.code === 'SCHEMA_NOT_READY', { status: upd.status });

    const rect = await api('POST', `/api/accidents/${sampleId}/rectifications`, ADMIN, {
      responsibleUnit: '责任单位', responsiblePerson: '张三', measure: '整改措施', deadline: '2026-12-30',
    });
    check('缺结构：事故整改 503', rect.status === 503 && rect.json?.code === 'SCHEMA_NOT_READY', { status: rect.status });

    const inv = await api('POST', `/api/accidents/${sampleId}/investigations`, ADMIN, { content: '调查记录' });
    check('缺结构：事故调查 503', inv.status === 503 && inv.json?.code === 'SCHEMA_NOT_READY', { status: inv.status });

    const close = await api('POST', `/api/accidents/${sampleId}/close`, ADMIN, { closeNote: '归档测试' });
    check('缺结构：事故归档/结案 503', close.status === 503 && close.json?.code === 'SCHEMA_NOT_READY', { status: close.status });
  }

  // ---------- 应急：预案 / 版本 / 演练 / 事件 ----------
  const planRes = await api('POST', '/api/emergency/plans', ADMIN, {
    name: `D线应急预案-${Date.now()}`,
    type: 'comprehensive',
    level: 'level4',
    department: 'D线测试单位',
    status: 'active',
    effective_date: '2026-12-01',
    remark: 'D线预案原始备注',
  });
  const planId = planRes.json?.data?.id;
  check('预案例创建成功', planRes.status === 200 && planRes.json?.success === true && !!planId, { status: planRes.status, planId });

  const verRes = await api('POST', `/api/emergency/plans/${planId}/versions`, ADMIN, {
    version: '2.0', changeType: 'update', changeSummary: 'D线版本更新',
  });
  check('预案版本新增成功', verRes.status === 200 && verRes.json?.success === true, { status: verRes.status });

  const drillRes = await api('POST', '/api/emergency/drills', ADMIN, {
    name: `D线演练-${Date.now()}`,
    drillDate: '2026-12-02',
    drillType: 'tabletop',
    location: 'D线演练场地',
    organizer: 'D线组织人',
    remark: 'D线演练原始备注',
  });
  const drillId = drillRes.json?.data?.id;
  check('演练新增成功', drillRes.status === 200 && drillRes.json?.success === true && !!drillId, { status: drillRes.status, drillId });

  const partRes = await api('PUT', `/api/emergency/drills/${drillId}/participants`, ADMIN, {
    participants: [{ name: '张三', role: '组长' }, { name: '李四', role: '组员' }],
  });
  check('演练参与人员更新成功', partRes.status === 200 && partRes.json?.success === true, { status: partRes.status });
  const evalRes = await api('PUT', `/api/emergency/drills/${drillId}/evaluation`, ADMIN, {
    score: 92, level: '优秀', summary: 'D线评估结论',
  });
  check('演练评估更新成功', evalRes.status === 200 && evalRes.json?.success === true, { status: evalRes.status });
  const issueRes = await api('PUT', `/api/emergency/drills/${drillId}/issues`, ADMIN, {
    issues: [{ content: 'D线问题1', status: 'pending' }],
  });
  check('演练问题整改更新成功', issueRes.status === 200 && issueRes.json?.success === true, { status: issueRes.status });

  const drillDetail = await api('GET', `/api/emergency/drills/${drillId}`, ADMIN);
  const d = drillDetail.json?.data || {};
  check('演练结构化字段可读（participantsDetail/evaluation/issues）',
    Number(d.participants) === 2 && Array.isArray(d.participantsDetail) && d.participantsDetail.length === 2
      && Number(d.evaluation?.score) === 92 && Array.isArray(d.issues),
    { participants: d.participants, participantsDetail: d.participantsDetail, evaluation: d.evaluation, issues: d.issues });
  check('演练原始备注未被结构化标记覆盖', String(d.remark || '').includes('D线演练原始备注'), d.remark);

  const eventRes = await api('POST', '/api/emergency/events', ADMIN, {
    title: `D线应急事件-${Date.now()}`,
    eventType: 'fire',
    eventLevel: 'level4',
    happenTime: '2026-12-03T10:00:00+08:00',
    location: 'D线事件地点',
    reporter: 'D线报告人',
    remark: 'D线事件原始备注',
    relatedPlanId: planId,
  });
  const eventId = eventRes.json?.data?.id;
  check('应急事件新增成功', eventRes.status === 200 && eventRes.json?.success === true && !!eventId, { status: eventRes.status, eventId });

  const procRes = await api('POST', `/api/emergency/events/${eventId}/process`, ADMIN, {
    content: 'D线处置过程记录', status: 'processing',
  });
  check('事件处置过程追加成功', procRes.status === 200 && procRes.json?.success === true, { status: procRes.status });
  const archRes = await api('POST', `/api/emergency/events/${eventId}/archive`, ADMIN, { note: 'D线归档', result: '处置完成' });
  check('事件归档成功', archRes.status === 200 && archRes.json?.success === true, { status: archRes.status });
  const eventDetail = await api('GET', `/api/emergency/events/${eventId}`, ADMIN);
  const ev = eventDetail.json?.data || {};
  check('事件归档后状态/结果一致', ev.status === '已结案' && String(ev.responseProcess || '').includes('D线处置过程记录'),
    { status: ev.status, responseProcess: ev.responseProcess });

  // ---------- 安全档案：上传 / 下载 / 版本 / 越权 / 作废 ----------
  const upA = await upload(USER_A, `D-LINE-ARCHIVE-${Date.now()}`, 'd-line-archive.txt', { summary: 'D线档案验证' });
  const fileId = upA.json?.data?.id;
  check('档案上传成功（A 用户）', upA.status === 200 && upA.json?.success === true && !!fileId, { status: upA.status, fileId });

  const fsRow = await db.query('SELECT file_path, original_name, uploaded_by FROM document_files WHERE id = $1', [fileId]);
  const diskPath = resolveDiskPath(fsRow.rows[0]?.file_path);
  check('数据库元数据存在且落盘文件存在', fsRow.rows.length === 1 && diskPath && fs.existsSync(diskPath), {
    db: fsRow.rows[0] || null, diskPath, exists: diskPath ? fs.existsSync(diskPath) : false,
  });

  const detA = await api('GET', `/api/hse/documents/${fileId}`, USER_A);
  check('A 用户可读本人档案详情', detA.status === 200 && detA.json?.success === true, { status: detA.status });
  const detB = await api('GET', `/api/hse/documents/${fileId}`, USER_B);
  check('B 用户读取 A 档案被拒绝', detB.json?.success === false, { status: detB.status, response: detB.json?.code });

  const dlA = await api('GET', `/api/hse/documents/${fileId}/download`, USER_A);
  check('A 用户可下载，内容非空', dlA.status === 200 && dlA.text.includes('D-LINE-ARCHIVE'), { status: dlA.status, length: dlA.text.length });
  const dlB = await api('GET', `/api/hse/documents/${fileId}/download`, USER_B);
  check('B 用户下载被拒绝', dlB.status !== 200 || !dlB.text.includes('D-LINE-ARCHIVE'), { status: dlB.status });

  const verUp = await uploadVersion(USER_A, fileId, `D-LINE-ARCHIVE-V2-${Date.now()}`, 'd-line-archive-v2.txt');
  const versionId = verUp.json?.data?.id;
  check('新版本上传成功', verUp.status === 200 && verUp.json?.success === true && !!versionId, { status: verUp.status, versionId, body: verUp.json });

  const verList = await api('GET', `/api/hse/documents/${fileId}/versions`, USER_A);
  const versions = verList.json?.data?.list || verList.json?.data || [];
  const latest = Array.isArray(versions) ? versions.find((v) => v.is_latest || v.isLatest) : null;
  // 说明：首次上传的文件作为基准文件记录，不强制生成 v1 行；手工新版本落 document_versions
  check('版本列表可读且存在最新版本指针', verList.status === 200 && Array.isArray(versions) && versions.length >= 1 && !!latest,
    { count: Array.isArray(versions) ? versions.length : null, latest: latest?.version_number || latest?.versionNumber });

  const targetVid = latest?.id;
  if (targetVid) {
    const delV = await api('DELETE', `/api/hse/documents/${fileId}/versions/${targetVid}`, USER_A);
    check('版本作废接口成功', delV.status === 200 && delV.json?.success === true, { status: delV.status });
    const afterDel = await api('GET', `/api/hse/documents/${fileId}/versions`, USER_A);
    const list2 = afterDel.json?.data?.list || afterDel.json?.data || [];
    const stillActive = Array.isArray(list2) && list2.some((v) => Number(v.id) === Number(targetVid));
    check('作废版本不再出现在有效版本列表', !stillActive, { targetVid, count: Array.isArray(list2) ? list2.length : null });
  }

  fs.writeFileSync(STATE_FILE, JSON.stringify({
    planId, drillId, eventId, fileId, accidentSampleId: sampleId || null, createdAt: new Date().toISOString(),
  }, null, 2));
  return true;
}

async function phase2(db) {
  const state = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
  const { planId, drillId, eventId, fileId } = state;

  const plan = await api('GET', `/api/emergency/plans/${planId}`, ADMIN);
  check('重启后预案仍存在', plan.status === 200 && plan.json?.success === true && Number(plan.json?.data?.id) === Number(planId), { status: plan.status });

  const drill = await api('GET', `/api/emergency/drills/${drillId}`, ADMIN);
  const d = drill.json?.data || {};
  check('重启后演练与结构化字段仍存在',
    drill.status === 200 && Array.isArray(d.participantsDetail) && d.participantsDetail.length === 2 && Number(d.evaluation?.score) === 92,
    { status: drill.status, participantsDetail: d.participantsDetail?.length, score: d.evaluation?.score });

  const event = await api('GET', `/api/emergency/events/${eventId}`, ADMIN);
  const ev = event.json?.data || {};
  check('重启后事件仍存在且已归档', event.status === 200 && ev.status === '已结案', { status: event.status, evStatus: ev.status });

  const doc = await api('GET', `/api/hse/documents/${fileId}`, USER_A);
  check('重启后档案仍可读', doc.status === 200 && doc.json?.success === true, { status: doc.status });

  const dl = await api('GET', `/api/hse/documents/${fileId}/download`, USER_A);
  check('重启后档案仍可下载', dl.status === 200 && dl.text.includes('D-LINE-ARCHIVE'), { status: dl.status });

  // ---------- 清理 ----------
  try {
    const files = await db.query('SELECT file_path FROM document_files WHERE id = $1', [fileId]);
    const vfiles = await db.query('SELECT file_path FROM document_versions WHERE file_id = $1', [fileId]);
    await db.query('DELETE FROM document_versions WHERE file_id = $1', [fileId]);
    await db.query('DELETE FROM document_files WHERE id = $1', [fileId]);
    for (const row of [...files.rows, ...vfiles.rows]) {
      const p = resolveDiskPath(row.file_path);
      try { if (p && fs.existsSync(p)) fs.unlinkSync(p); } catch (_) {}
    }
    await db.query('DELETE FROM emergency_plan_versions WHERE plan_id = $1', [planId]);
    await db.query('DELETE FROM emergency_drills WHERE id = $1', [drillId]);
    await db.query('DELETE FROM emergency_events WHERE id = $1', [eventId]);
    await db.query('DELETE FROM emergency_plans WHERE id = $1', [planId]);
    check('测试数据清理完成', true, { planId, drillId, eventId, fileId });
  } catch (e) {
    check('测试数据清理完成', false, e.message);
  }
  try { fs.unlinkSync(STATE_FILE); } catch (_) {}
  return true;
}

(async () => {
  const db = new Pool({
    host: process.env.DB_HOST || '127.0.0.1',
    port: TEST_DB_PORT,
    user: process.env.DB_USER || 'postgres',
    database: DB_NAME,
    ...(process.env.DB_PASSWORD ? { password: process.env.DB_PASSWORD } : {}),
  });
  try {
    if (PHASE === '1') await phase1(db);
    else await phase2(db);
  } finally {
    await db.end().catch(() => {});
  }
  const failed = results.filter((r) => !r.pass);
  console.log(JSON.stringify({
    phase: PHASE, base: BASE, database: DB_NAME,
    total: results.length, passed: results.length - failed.length,
    failed: failed.length, failedNames: failed.map((x) => x.name),
  }));
  process.exit(failed.length === 0 ? 0 : 1);
})().catch((err) => {
  console.error('FATAL', err);
  process.exit(1);
});
