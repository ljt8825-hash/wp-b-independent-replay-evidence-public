/**
 * FIX-05 培训测试数据清理脚本（仅 safety_dashboard_dev，dev 专用）
 *
 * 相对 D 线原脚本的两处事实纠正：
 *  1. 原脚本仅 console.log('physical files to remove...')，从未 unlink；本脚本执行真实物理删除。
 *  2. 原脚本仅认 D-E2E- 前缀；本脚本同时认 FIX05-E2E- / D-E2E-，且两套标记均需显式匹配。
 *
 * 安全约束（fail-closed）：
 *  - 第一条 SQL 必为 SELECT current_database()，且必须等于 safety_dashboard_dev；
 *  - 数据库行与物理文件均只命中测试标记（FIX05-E2E- / D-E2E-），禁止跨线清理；
 *  - 物理文件删除前做严格路径校验（basename / 无 .. / file_url 路径一致 / 不逃逸 uploads/documents / 拒绝符号链接）；
 *  - 任一候选未通过校验即整体中止，不做任何删除；
 *  - 物理文件不存在时仅记 not_found，不扩大删除范围、不搜索其他目录；
 *  - 零残留断言同时覆盖数据库（records/attachments/versions）与物理文件，证据 JSON/TXT 落盘。
 *
 * 用法:
 *   DB_NAME=safety_dashboard_dev UPLOAD_DIR=<uploads 根目录> \
 *     node server/test/d-training-cleanup.cjs
 * 环境变量 UPLOAD_DIR 与 server/app.js 保持一致；绝对路径或相对 server/ 的路径均可。
 */
const fs = require('fs');
const path = require('path');
const { pool } = require('../config/db');

// ============================================================
// 常量
// ============================================================
const TEST_MARKERS = ['FIX05-E2E-', 'D-E2E-'];
const ALLOWED_DB = 'safety_dashboard_dev';
const SAFE_FILENAME = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const UPLOADS_ROOT = path.resolve(
  __dirname,
  '..',
  process.env.UPLOAD_DIR || 'uploads',
);
const UPLOADS_DOCUMENTS = path.join(UPLOADS_ROOT, 'documents');
const EVIDENCE_DIR = path.resolve(
  __dirname,
  '../../docs/AI智能分析/HSE-TRAINING-EXPORT-ATTACHMENT-FIX-05/evidence',
);

function nowIso() {
  return new Date().toISOString();
}

function hasMarker(...values) {
  return values.some(
    (v) =>
      typeof v === 'string' && TEST_MARKERS.some((m) => v.includes(m)),
  );
}

/** 为一组列名生成标记 LIKE 条件（每个标记对每列一次） */
function markerWhere(columns) {
  const parts = [];
  const params = [];
  for (const col of columns) {
    for (const marker of TEST_MARKERS) {
      params.push(`%${marker}%`);
      parts.push(`${col} LIKE $${params.length}`);
    }
  }
  return { sql: parts.join(' OR '), params };
}

/**
 * 严格物理路径校验：只允许 uploads/documents 下的普通 basename 文件。
 * 返回 { ok, path?, reason? }，绝不返回逃逸路径。
 */
function validateAttachmentPath(filename, fileUrl) {
  if (typeof filename !== 'string' || filename.length === 0) {
    return { ok: false, reason: 'filename 为空' };
  }
  if (path.basename(filename) !== filename) {
    return { ok: false, reason: 'filename 含路径分隔符' };
  }
  if (filename.includes('..') || filename.includes('/') || filename.includes('\\')) {
    return { ok: false, reason: 'filename 含 .. 或路径分隔符' };
  }
  if (!SAFE_FILENAME.test(filename)) {
    return { ok: false, reason: 'filename 含非法字符（仅允许字母数字._-）' };
  }
  if (fileUrl) {
    let parsed;
    try {
      parsed = new URL(fileUrl);
    } catch {
      return { ok: false, reason: 'file_url 不是合法 URL' };
    }
    const expected = `/uploads/documents/${filename}`;
    if (parsed.pathname !== expected) {
      return { ok: false, reason: `file_url 路径与 filename 不一致：${parsed.pathname}` };
    }
  }
  const full = path.resolve(UPLOADS_DOCUMENTS, filename);
  const base = path.resolve(UPLOADS_DOCUMENTS) + path.sep;
  if (!full.startsWith(base)) {
    return { ok: false, reason: '解析路径逃逸 uploads/documents' };
  }
  return { ok: true, path: full };
}

function writeEvidence(dir, evidence) {
  fs.mkdirSync(dir, { recursive: true });
  const stamp = (evidence.startedAt || nowIso()).replace(/[:.]/g, '-');
  const jsonPath = path.join(dir, `cleanup-${stamp}.json`);
  const txtPath = path.join(dir, `cleanup-${stamp}.txt`);
  fs.writeFileSync(jsonPath, `${JSON.stringify(evidence, null, 2)}\n`, 'utf8');

  const lines = [
    'FIX-05 培训测试数据清理证据',
    `startedAt=${evidence.startedAt}`,
    `finishedAt=${evidence.finishedAt || ''}`,
    `current_database=${evidence.db}`,
    `markers=${TEST_MARKERS.join(' | ')}`,
    `uploadsDocuments=${UPLOADS_DOCUMENTS}`,
    `scope.records=${(evidence.scope?.records || []).length}`,
    `scope.attachments=${(evidence.scope?.attachments || []).length}`,
    `dbBefore=${JSON.stringify(evidence.dbBefore || {})}`,
    `dbAfter=${JSON.stringify(evidence.dbAfter || {})}`,
    `dbDelete=${JSON.stringify(evidence.dbDelete || {})}`,
    '--- 物理文件处置 ---',
    ...(evidence.fileResults || []).map(
      (p) =>
        `attachment=${p.attachmentId} file=${p.filename} result=${p.result} existsBefore=${p.existsBefore} existsAfter=${p.existsAfter} path=${p.filePath}`,
    ),
    '--- 零残留断言 ---',
    `dbResidue=${evidence.residue?.db ?? 'n/a'}`,
    `fileResidue=${evidence.residue?.files ?? 'n/a'}`,
    `scanMatches=${JSON.stringify(evidence.residue?.scanMatches || [])}`,
    `zero=${evidence.residue?.zero === true}`,
    `ok=${evidence.ok === true}`,
    evidence.error ? `error=${evidence.error}` : '',
  ];
  fs.writeFileSync(txtPath, `${lines.join('\n')}\n`, 'utf8');

  // 稳定别名，便于验收直接取最新一次
  fs.writeFileSync(path.join(dir, 'cleanup-latest.json'), `${JSON.stringify(evidence, null, 2)}\n`, 'utf8');
  fs.writeFileSync(path.join(dir, 'cleanup-latest.txt'), `${lines.join('\n')}\n`, 'utf8');
  return { jsonPath, txtPath };
}

async function countMarkers() {
  const rec = markerWhere(['name', 'dept', 'trainer', 'content']);
  const att = markerWhere(['original_name']);
  const ver = markerWhere(['change_summary']);
  const [a, b, c] = await Promise.all([
    pool.query(`SELECT COUNT(*)::int AS n FROM training_records WHERE ${rec.sql}`, rec.params),
    pool.query(`SELECT COUNT(*)::int AS n FROM training_attachments WHERE ${att.sql}`, att.params),
    pool.query(`SELECT COUNT(*)::int AS n FROM training_versions WHERE ${ver.sql}`, ver.params),
  ]);
  const records = a.rows[0].n;
  const attachments = b.rows[0].n;
  const versions = c.rows[0].n;
  return { records, attachments, versions, total: records + attachments + versions };
}

/**
 * 主清理流程。可作为模块导入调用（测试用），也可直接 CLI 运行。
 * @param {{evidenceDir?: string}} options
 */
async function cleanup(options = {}) {
  const evidenceDir = options.evidenceDir || EVIDENCE_DIR;
  const evidence = {
    schemaVersion: '1.0',
    startedAt: nowIso(),
    db: null,
    markers: TEST_MARKERS,
    uploadsRoot: UPLOADS_ROOT,
    uploadsDocuments: UPLOADS_DOCUMENTS,
    scope: { records: [], attachments: [] },
    filePlan: [],
    fileResults: [],
    dbBefore: null,
    dbAfter: null,
    dbDelete: null,
    residue: null,
    ok: false,
  };

  // 1) 第一条件 SQL：数据库环境断言（fail-closed）
  const dbRow = await pool.query('SELECT current_database() AS db');
  evidence.db = dbRow.rows[0].db;
  if (evidence.db !== ALLOWED_DB) {
    evidence.error = `拒绝执行：current_database()=${evidence.db}，非 ${ALLOWED_DB}`;
    writeEvidence(evidenceDir, evidence);
    throw new Error(evidence.error);
  }

  // 2) 圈定测试记录（显式标记匹配）
  const recWhere = markerWhere(['name', 'dept', 'trainer', 'content']);
  const recResult = await pool.query(
    `SELECT id, name, dept, trainer, content FROM training_records WHERE ${recWhere.sql} ORDER BY id`,
    recWhere.params,
  );
  const scopedRecords = recResult.rows.filter((r) =>
    hasMarker(r.name, r.dept, r.trainer, r.content),
  );
  if (scopedRecords.length !== recResult.rows.length) {
    evidence.error = '记录预检失败：SQL 命中行存在未通过标记复核者，已中止';
    writeEvidence(evidenceDir, evidence);
    throw new Error(evidence.error);
  }
  evidence.scope.records = scopedRecords;

  const ids = scopedRecords.map((r) => String(r.id));
  const attResult = ids.length
    ? await pool.query(
        'SELECT id, record_id, filename, original_name, file_url, is_deleted FROM training_attachments WHERE record_id = ANY($1::bigint[]) ORDER BY id',
        [ids],
      )
    : { rows: [] };
  evidence.scope.attachments = attResult.rows;

  // 3) 物理文件预检：标记匹配 + 严格路径校验，全部通过才动手
  const filePlan = [];
  for (const att of attResult.rows) {
    const parent = scopedRecords.find(
      (r) => String(r.id) === String(att.record_id),
    );
    const markerMatched =
      hasMarker(att.original_name) ||
      (parent && hasMarker(parent.name, parent.dept, parent.trainer, parent.content));
    if (!markerMatched) {
      filePlan.push({
        attachmentId: att.id,
        recordId: att.record_id,
        filename: att.filename,
        action: 'skip',
        reason: '无测试标记（非测试附件），拒绝删除',
      });
      continue;
    }
    const validated = validateAttachmentPath(att.filename, att.file_url);
    if (!validated.ok) {
      filePlan.push({
        attachmentId: att.id,
        recordId: att.record_id,
        filename: att.filename,
        action: 'invalid',
        reason: validated.reason,
      });
      continue;
    }
    let isSymlink = false;
    try {
      isSymlink = fs.lstatSync(validated.path).isSymbolicLink();
    } catch {
      // 文件不存在时 lstatSync 抛错，按 not_found 处理，不扩大范围
    }
    if (isSymlink) {
      filePlan.push({
        attachmentId: att.id,
        recordId: att.record_id,
        filename: att.filename,
        action: 'invalid',
        reason: '物理文件为符号链接，拒绝删除',
      });
      continue;
    }
    const existsBefore = fs.existsSync(validated.path);
    filePlan.push({
      attachmentId: att.id,
      recordId: att.record_id,
      filename: att.filename,
      originalName: att.original_name,
      filePath: validated.path,
      markerMatched: true,
      existsBefore,
      action: existsBefore ? 'delete' : 'not_found',
    });
  }
  evidence.filePlan = filePlan;

  const invalid = filePlan.filter((p) => p.action === 'invalid');
  if (invalid.length > 0) {
    evidence.error = `预检失败：${invalid.length} 个附件未通过路径/标记校验，整体中止（未删除任何数据）`;
    writeEvidence(evidenceDir, evidence);
    throw new Error(evidence.error);
  }

  // 4) 删除前计数
  evidence.dbBefore = await countMarkers();

  // 5) 物理文件删除（仅限 delete 计划；not_found 仅记录）
  const fileResults = [];
  for (const p of filePlan.filter((x) => x.action === 'delete')) {
    try {
      fs.unlinkSync(p.filePath);
      fileResults.push({ ...p, result: 'deleted', existsAfter: fs.existsSync(p.filePath) });
    } catch (e) {
      fileResults.push({
        ...p,
        result: 'delete_failed',
        error: e.message,
        existsAfter: fs.existsSync(p.filePath),
      });
    }
  }
  for (const p of filePlan.filter((x) => x.action === 'not_found')) {
    fileResults.push({ ...p, result: 'not_found', existsAfter: false });
  }
  evidence.fileResults = fileResults;

  // 6) 数据库行删除（单事务，仅测试记录 id）
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    if (ids.length > 0) {
      await client.query(
        'DELETE FROM training_attachments WHERE record_id = ANY($1::bigint[])',
        [ids],
      );
      await client.query(
        'DELETE FROM training_versions WHERE record_id = ANY($1::bigint[])',
        [ids],
      );
      await client.query(
        'DELETE FROM training_records WHERE id = ANY($1::bigint[])',
        [ids],
      );
    }
    await client.query('COMMIT');
    evidence.dbDelete = {
      records: ids.length,
      attachments: attResult.rows.length,
      committed: true,
    };
  } catch (e) {
    await client.query('ROLLBACK');
    evidence.dbDelete = { committed: false, error: e.message };
    throw e;
  } finally {
    client.release();
  }

  // 7) 零残留断言：数据库 + 物理文件双证据
  evidence.dbAfter = await countMarkers();
  const fileResidue = fileResults.filter(
    (p) => p.existsAfter === true || p.result === 'delete_failed',
  );
  let scanMatches = [];
  try {
    const plannedNames = new Set(fileResults.map((p) => p.filename));
    scanMatches = fs.readdirSync(UPLOADS_DOCUMENTS).filter((n) => plannedNames.has(n));
  } catch (e) {
    evidence.scanError = e.message;
  }
  evidence.residue = {
    db: evidence.dbAfter.total,
    files: fileResidue.length,
    scanMatches,
    zero:
      evidence.dbAfter.total === 0 &&
      fileResidue.length === 0 &&
      scanMatches.length === 0,
  };
  evidence.ok =
    evidence.residue.zero &&
    fileResults.every((p) => p.result === 'deleted' || p.result === 'not_found');
  evidence.finishedAt = nowIso();

  writeEvidence(evidenceDir, evidence);
  return evidence;
}

if (require.main === module) {
  cleanup()
    .then((ev) => {
      console.log(`current_database=${ev.db}`);
      console.log(
        `zero-residue: db=${ev.residue.db} files=${ev.residue.files} scan=${ev.residue.scanMatches.length} zero=${ev.residue.zero}`,
      );
      console.log(`evidence: ${EVIDENCE_DIR}/cleanup-latest.json|txt`);
      process.exit(ev.ok ? 0 : 1);
    })
    .catch((e) => {
      console.error(e);
      process.exit(2);
    });
}

module.exports = {
  cleanup,
  TEST_MARKERS,
  ALLOWED_DB,
  UPLOADS_ROOT,
  UPLOADS_DOCUMENTS,
  EVIDENCE_DIR,
  hasMarker,
  markerWhere,
  validateAttachmentPath,
  countMarkers,
  writeEvidence,
};
