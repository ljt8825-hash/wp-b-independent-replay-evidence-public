/**
 * FIX-05 附件清理边界测试（真实 dev 库 safety_dashboard_dev）
 *
 * 覆盖：
 *  - 标记匹配：FIX05-E2E- / D-E2E- 测试行与物理文件被清理
 *  - 非测试文件不被删（对照记录 + 对照物理文件）
 *  - 物理文件不存在时记 not_found，不扩大删除范围
 *  - 严格路径校验：../ 逃逸 / 子目录 / file_url 与 filename 不一致一律拒绝
 *  - 数据库行 + 物理文件双零残留，证据 JSON/TXT 实际落盘
 *
 * 用法（必须显式注入 dev 库与隔离 uploads）：
 *   DB_NAME=safety_dashboard_dev UPLOAD_DIR=<隔离目录> \
 *     NODE_PATH=<node_modules> node server/test/fix05-cleanup-boundary.test.cjs
 */
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

// 注意：UPLOAD_DIR / DB_NAME 必须在 require 之前注入（模块加载时求值）
const ISOLATED_UPLOADS = path.resolve(__dirname, '.fix05-uploads');
process.env.DB_NAME = 'safety_dashboard_dev';
process.env.UPLOAD_DIR = ISOLATED_UPLOADS;

const { pool } = require('../config/db');
const cleanupModule = require('./d-training-cleanup.cjs');

const {
  cleanup,
  EVIDENCE_DIR,
  UPLOADS_DOCUMENTS,
  validateAttachmentPath,
} = cleanupModule;

const results = [];
function check(name, cond, detail = '') {
  if (cond) {
    results.push(`PASS  ${name}`);
  } else {
    results.push(`FAIL  ${name}${detail ? ` :: ${detail}` : ''}`);
    throw new Error(`断言失败：${name} ${detail}`);
  }
}

const uid = String(Date.now());
const FIX_RECORD = `FIX05-E2E-记录-${uid}`;
const D_RECORD = `D-E2E-记录-${uid}`;
const CONTROL_RECORD = `FIX05-CTRL-${uid}`;
const FIX_FILE = `FIX05-E2E-${uid}-ok.pdf`;
const D_FILE = `D-E2E-${uid}-ok.pdf`;
const MISSING_FILE = `FIX05-E2E-${uid}-missing.pdf`;
const CONTROL_FILE = `FIX05-CONTROL-${uid}-keep.pdf`;

async function insertRecord(name) {
  const r = await pool.query(
    `INSERT INTO training_records (personnel_id, name, dept, trainer, content)
     VALUES ($1, $2, $3, $4, $5) RETURNING id`,
    [6698, name, `${name}-部门`, `${name}-讲师`, `${name}-内容`],
  );
  return r.rows[0].id;
}

async function insertAttachment(recordId, filename, originalName) {
  const fileUrl = `http://127.0.0.1:5895/uploads/documents/${filename}`;
  const r = await pool.query(
    `INSERT INTO training_attachments
       (record_id, filename, original_name, file_type, file_size, file_url, version, is_latest, is_deleted)
     VALUES ($1, $2, $3, 'document', 16, $4, '1.0', true, false) RETURNING id`,
    [recordId, filename, originalName, fileUrl],
  );
  return r.rows[0].id;
}

async function insertVersion(recordId, summary) {
  await pool.query(
    `INSERT INTO training_versions (record_id, version, change_type, change_summary, changed_by)
     VALUES ($1, '1.0', 'update', $2, 'fix05-test')`,
    [recordId, summary],
  );
}

async function run() {
  fs.mkdirSync(UPLOADS_DOCUMENTS, { recursive: true });

  // ---- A. 严格路径校验（纯函数边界，无 DB 写入）----
  check('拒绝 ../ 路径逃逸', validateAttachmentPath('../evil.pdf').ok === false);
  check('拒绝子目录路径', validateAttachmentPath('sub/dir/file.pdf').ok === false);
  check('拒绝 Windows 分隔符', validateAttachmentPath('..\\evil.pdf').ok === false);
  check(
    '拒绝 file_url 与 filename 不一致',
    validateAttachmentPath('ok.pdf', 'http://x/uploads/documents/other.pdf').ok === false,
  );
  check(
    '接受合法 basename + 一致 file_url',
    validateAttachmentPath(FIX_FILE, `http://x/uploads/documents/${FIX_FILE}`).ok === true,
  );

  // ---- B. 种子数据（DB + 物理文件）----
  const fixId = await insertRecord(FIX_RECORD);
  const dId = await insertRecord(D_RECORD);
  const controlId = await insertRecord(CONTROL_RECORD);

  const fixAtt = await insertAttachment(fixId, FIX_FILE, `${FIX_RECORD}-附件.pdf`);
  const dAtt = await insertAttachment(dId, D_FILE, `${D_RECORD}-附件.pdf`);
  const missingAtt = await insertAttachment(fixId, MISSING_FILE, `${FIX_RECORD}-缺失附件.pdf`);
  const controlAtt = await insertAttachment(controlId, CONTROL_FILE, '真实对照附件.pdf');
  // 注意：MISSING_FILE 故意不落物理文件

  await insertVersion(fixId, `${FIX_RECORD}-版本变更`);
  await insertVersion(dId, `${D_RECORD}-版本变更`);
  await insertVersion(controlId, '非测试版本变更（对照）');

  fs.writeFileSync(path.join(UPLOADS_DOCUMENTS, FIX_FILE), 'FIX05 test attachment', 'utf8');
  fs.writeFileSync(path.join(UPLOADS_DOCUMENTS, D_FILE), 'D-E2E test attachment', 'utf8');
  fs.writeFileSync(path.join(UPLOADS_DOCUMENTS, CONTROL_FILE), 'CONTROL non-test attachment', 'utf8');

  check('种子：FIX05 物理文件存在', fs.existsSync(path.join(UPLOADS_DOCUMENTS, FIX_FILE)));
  check('种子：D-E2E 物理文件存在', fs.existsSync(path.join(UPLOADS_DOCUMENTS, D_FILE)));
  check('种子：缺失文件确实不存在', !fs.existsSync(path.join(UPLOADS_DOCUMENTS, MISSING_FILE)));
  check('种子：对照物理文件存在', fs.existsSync(path.join(UPLOADS_DOCUMENTS, CONTROL_FILE)));

  const before = await cleanupModule.countMarkers();
  check(`种子：DB 标记行已就绪 (total=${before.total})`, before.total >= 6, JSON.stringify(before));

  // ---- C. 执行清理 ----
  const evidence = await cleanup({ evidenceDir: EVIDENCE_DIR });

  // ---- D. 断言 ----
  check('current_database() 断言为 safety_dashboard_dev', evidence.db === 'safety_dashboard_dev', evidence.db);
  check('清理整体成功 ok=true', evidence.ok === true, JSON.stringify(evidence.residue));
  check('DB 零残留', evidence.residue.db === 0, JSON.stringify(evidence.dbAfter));
  check('物理文件零残留', evidence.residue.files === 0);
  check('目录扫描零命中', evidence.residue.scanMatches.length === 0, JSON.stringify(evidence.residue.scanMatches));
  check('零残留断言 zero=true', evidence.residue.zero === true);

  const deleted = evidence.fileResults.filter((p) => p.result === 'deleted');
  const notFound = evidence.fileResults.filter((p) => p.result === 'not_found');
  const controlInPlan = evidence.filePlan.filter(
    (p) => p.filename === CONTROL_FILE || String(p.recordId) === String(controlId),
  );
  check('2 个测试物理文件被真实删除', deleted.length === 2, JSON.stringify(deleted.map((p) => p.filename)));
  check('1 个不存在文件记为 not_found（未扩大范围）', notFound.length === 1, JSON.stringify(notFound.map((p) => p.filename)));
  check('控制附件未被纳入物理删除计划（跨行零触及）', controlInPlan.length === 0, JSON.stringify(controlInPlan));

  check('FIX05 测试记录 DB 行已删除', !(await pool.query('SELECT 1 FROM training_records WHERE id = $1', [fixId])).rows.length);
  check('D-E2E 测试记录 DB 行已删除', !(await pool.query('SELECT 1 FROM training_records WHERE id = $1', [dId])).rows.length);
  check('对照记录 DB 行保留', (await pool.query('SELECT 1 FROM training_records WHERE id = $1', [controlId])).rows.length === 1);
  check('对照附件 DB 行保留', (await pool.query('SELECT 1 FROM training_attachments WHERE id = $1', [controlAtt])).rows.length === 1);
  check('对照物理文件保留', fs.existsSync(path.join(UPLOADS_DOCUMENTS, CONTROL_FILE)));

  // 证据必须真实落盘，不能只靠 stdout
  const latestJson = path.join(EVIDENCE_DIR, 'cleanup-latest.json');
  const latestTxt = path.join(EVIDENCE_DIR, 'cleanup-latest.txt');
  check('证据 JSON 落盘', fs.existsSync(latestJson));
  check('证据 TXT 落盘', fs.existsSync(latestTxt));
  const parsed = JSON.parse(fs.readFileSync(latestJson, 'utf8'));
  check('落盘证据含零残留断言', parsed.residue?.zero === true);
  check('落盘证据含物理删除结果', Array.isArray(parsed.fileResults) && parsed.fileResults.length >= 3);

  // ---- E. 清理对照数据（仅本测试自建，不触碰其他行）----
  await pool.query('DELETE FROM training_attachments WHERE record_id = $1', [controlId]);
  await pool.query('DELETE FROM training_versions WHERE record_id = $1', [controlId]);
  await pool.query('DELETE FROM training_records WHERE id = $1', [controlId]);
  const controlPath = path.join(UPLOADS_DOCUMENTS, CONTROL_FILE);
  if (fs.existsSync(controlPath)) fs.unlinkSync(controlPath);

  // 记录测试自身结果文件
  fs.mkdirSync(EVIDENCE_DIR, { recursive: true });
  const resultPath = path.join(EVIDENCE_DIR, 'cleanup-boundary-test-result.txt');
  fs.writeFileSync(
    resultPath,
    [
      `FIX-05 cleanup boundary test @ ${new Date().toISOString()}`,
      `DB_NAME=${process.env.DB_NAME}`,
      `UPLOADS_DOCUMENTS=${UPLOADS_DOCUMENTS}`,
      `total=${results.length} pass=${results.filter((r) => r.startsWith('PASS')).length} fail=${results.filter((r) => r.startsWith('FAIL')).length}`,
      ...results,
      '',
    ].join('\n'),
    'utf8',
  );
  console.log(`cleanup boundary: ${results.length}/${results.length} PASS -> ${resultPath}`);
}

run()
  .catch((e) => {
    results.push(`FAIL  测试异常 :: ${e.message}`);
    console.error(e);
    process.exitCode = 1;
  })
  .finally(async () => {
    await pool.end();
  });
