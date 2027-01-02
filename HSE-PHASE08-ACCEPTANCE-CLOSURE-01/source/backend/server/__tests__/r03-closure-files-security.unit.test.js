/**
 * HSE-R03-CLOSURE-01 WP-A — 旧附件接口 /api/files 与 upload.js 安全闭环单元测试
 * 纯内存 mock ../config/db，绝不连接真实 PostgreSQL；所有文件读写均在 os.tmpdir() 下本次专属临时目录，
 * 并在 afterAll 中通过 fs.rmSync 清理。
 */
'use strict';

process.env.JWT_SECRET = 'r03-wpa-unit-test-jwt-secret-0123456789abcdef';
process.env.JWT_REFRESH_SECRET = 'r03-wpa-unit-test-refresh-secret-0123456789abcdef';
process.env.NODE_ENV = 'test';

jest.mock('../config/db', () => ({
  pool: {
    query: jest.fn((...args) => {
      if (typeof globalThis.__wpaFilesMockQuery === 'function') return globalThis.__wpaFilesMockQuery(...args);
      return Promise.resolve({ rows: [], rowCount: 0 });
    }),
  },
  isConnected: jest.fn(() => false),
  testConnection: jest.fn(async () => false),
}));

const os = require('os');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const express = require('express');
const request = require('supertest');
const jwt = require('jsonwebtoken');

const { authMiddleware, requireRole } = require('../middleware/auth');
const { createFilesRouter } = require('../routes/files');
const { createProtectedUploadsStatic } = require('../middleware/uploadStaticAuth');
const {
  validateFileSignature,
  validateUploadedFile,
  createUploader,
  IMAGE_MAX_SIZE,
} = require('../middleware/upload');
const { bindAttachments } = require('../services/attachmentService');

// ---------- 测试二进制样本（真实魔数头）----------
const JPG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(128, 1)]);
const PNG = Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), Buffer.alloc(64, 2)]);
const PDF = Buffer.concat([Buffer.from('%PDF-1.4\n%test\n1 0 obj\n<<>>\nendobj\ntrailer\n%%EOF\n')]);
const DOCX = Buffer.concat([Buffer.from('504b030414000600', 'hex'), Buffer.alloc(64, 3)]);
const XLS = Buffer.concat([Buffer.from('d0cf11e0a1b11ae1', 'hex'), Buffer.alloc(64, 4)]);
const HTML_BYTES = Buffer.from('<!DOCTYPE html><html><script>alert(1)</script></html>', 'utf8');

const USERS = {
  admin: { id: 1, username: 'admin', role: 'admin', real_name: '管理员', is_active: true },
  sysadmin: { id: 4, username: 'sysadmin', role: 'system_admin', real_name: '系统管理员', is_active: true },
  hse: { id: 5, username: 'hsemgr', role: 'hse_manager', real_name: '安全经理', is_active: true },
  alice: { id: 101, username: 'alice', role: 'production', real_name: '张三', is_active: true },
  bob: { id: 102, username: 'bob', role: 'production', real_name: '李四', is_active: true },
  disabled: { id: 103, username: 'disabled', role: 'production', real_name: '停用账号', is_active: false },
};

function createMockDb(userMap) {
  const state = {
    users: userMap,
    blacklisted: new Set(),
    logs: [],
    auditCalls: 0,
    failAuditInsert: false,
  };
  const query = jest.fn(async (sql, params = []) => {
    const s = String(sql).replace(/\s+/g, ' ').trim();
    if (/^INSERT INTO (public\.)?sys_operation_log/i.test(s)) {
      state.auditCalls += 1;
      if (state.failAuditInsert) throw new Error('mock audit insert failure');
      state.logs.push({
        id: state.logs.length + 1,
        user_id: params[0],
        username: params[1],
        action: params[2],
        module: params[3],
        status_code: params[6],
        detail: typeof params[7] === 'string' ? JSON.parse(params[7]) : (params[7] || {}),
      });
      return { rows: [], rowCount: 1 };
    }
    if (/^SELECT 1 FROM token_blacklist/i.test(s)) {
      return state.blacklisted.has(params[0])
        ? { rows: [{ one: 1 }], rowCount: 1 }
        : { rows: [], rowCount: 0 };
    }
    if (/FROM users WHERE id = \$1/i.test(s)) {
      const u = Object.values(state.users).find((x) => Number(x.id) === Number(params[0]));
      return u ? { rows: [{ ...u }], rowCount: 1 } : { rows: [], rowCount: 0 };
    }
    if (/FROM sys_operation_log/i.test(s) && /detail->>'subDir'/i.test(s)) {
      const matched = state.logs.filter(
        (l) => l.module === 'files' && l.action === 'file_upload' && l.detail.subDir === params[2] && l.detail.filename === params[3]
      );
      const last = matched[matched.length - 1];
      return last ? { rows: [{ user_id: last.user_id, username: last.username }], rowCount: 1 } : { rows: [], rowCount: 0 };
    }
    // document_files / file_records 等容错返回空记录
    return { rows: [], rowCount: 0 };
  });
  return { state, query };
}

function signFor(user, overrides = {}, opts = {}) {
  const { jti, ...payloadOverrides } = overrides;
  return jwt.sign(
    { id: user.id, username: user.username, role: user.role, realName: user.real_name, type: 'access', ...payloadOverrides },
    process.env.JWT_SECRET,
    { expiresIn: '1h', jwtid: jti || crypto.randomUUID(), ...opts }
  );
}

function buildApp({ baseDir, db }) {
  const app = express();
  app.use(express.json({ limit: '10mb' }));
  app.use(express.urlencoded({ extended: true, limit: '10mb' }));

  // 与 app.js 258-276 完全一致的 /uploads/insurance 410 前置拦截
  app.use(
    '/uploads/insurance',
    authMiddleware,
    requireRole('admin', 'hse_manager'),
    (req, res, next) => {
      if (decodeURIComponent(req.path).includes('..')) {
        return res.status(400).json({ success: false, code: 400, message: '非法路径' });
      }
      next();
    },
    (req, res) => {
      res.status(410).json({ success: false, code: 410, message: '静态直链已终止，请通过受保护接口获取保单文件' });
    }
  );

  app.use('/uploads', createProtectedUploadsStatic({ baseDir, db }));
  app.use('/api', authMiddleware);
  // WP-B 夹具适配：默认硬文件数解析上限为 9（10 个文件触发 413 LIMIT_FILE_COUNT）；
  // 此处将测试路由解析上限设为 12，使 10 文件用例继续覆盖业务 maxCount（默认 5，客户端仍不可超过 9）返回 400 的原有断言。
  app.use('/api/files', createFilesRouter({ baseDir, db, uploadLimits: { maxFiles: 12 } }));
  return app;
}

let tmpRoot;
let mockDb;
let app;

function listFilesSafe(dir) {
  try {
    return fs.readdirSync(dir);
  } catch (e) {
    return [];
  }
}

beforeAll(() => {
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'r03-wpa-files-'));
  mockDb = createMockDb(USERS);
  globalThis.__wpaFilesMockQuery = mockDb.query;
  app = buildApp({ baseDir: tmpRoot, db: require('../config/db').pool });
});

afterAll(() => {
  globalThis.__wpaFilesMockQuery = undefined;
});

afterAll(() => {
  if (tmpRoot) fs.rmSync(tmpRoot, { recursive: true, force: true });
});

beforeEach(() => {
  mockDb.state.logs.length = 0;
  mockDb.state.auditCalls = 0;
  mockDb.state.failAuditInsert = false;
  mockDb.state.blacklisted.clear();
});

const bearer = (u) => `Bearer ${signFor(u)}`;

// ============================================================================
describe('upload.js 魔数/类型/大小校验修复', () => {
  let sigTmp;

  beforeAll(() => {
    sigTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'r03-wpa-sig-'));
  });

  afterAll(() => {
    fs.rmSync(sigTmp, { recursive: true, force: true });
  });

  test('matchedSig 未命中与未知类型不再抛 TypeError，而是安全返回 false/拒绝', () => {
    const p1 = path.join(sigTmp, 'fake.jpg');
    fs.writeFileSync(p1, HTML_BYTES);
    expect(validateFileSignature(p1, 'image')).toBe(false);
    expect(() => validateFileSignature(p1, 'nonexistent-type')).not.toThrow();
    expect(validateFileSignature(p1, 'nonexistent-type')).toBe(false);
    expect(validateFileSignature(p1, 'pdf')).toBe(false);

    const rAll = validateUploadedFile({ path: p1, originalname: 'fake.jpg', mimetype: 'image/jpeg' }, 'all');
    expect(rAll.valid).toBe(false);

    const pHtml = path.join(sigTmp, 'page.html');
    fs.writeFileSync(pHtml, HTML_BYTES);
    expect(validateUploadedFile({ path: pHtml, originalname: 'page.html', mimetype: 'text/html' }, 'all').valid).toBe(false);
    expect(validateUploadedFile({ path: pHtml, originalname: 'page.html' }, '').valid).toBe(false);
  });

  test('insurance 签名表生效：真 PDF/PNG 通过，HTML 伪装失败', () => {
    const pPdf = path.join(sigTmp, 'ins.pdf');
    fs.writeFileSync(pPdf, PDF);
    expect(validateUploadedFile({ path: pPdf, originalname: 'ins.pdf', mimetype: 'application/pdf' }, 'insurance').valid).toBe(true);

    const pPng = path.join(sigTmp, 'ins.png');
    fs.writeFileSync(pPng, PNG);
    expect(validateUploadedFile({ path: pPng, originalname: 'ins.png', mimetype: 'image/png' }, 'insurance').valid).toBe(true);

    const pBad = path.join(sigTmp, 'ins-bad.pdf');
    fs.writeFileSync(pBad, HTML_BYTES);
    const badRes = validateUploadedFile({ path: pBad, originalname: 'ins-bad.pdf', mimetype: 'application/pdf' }, 'insurance');
    expect(badRes.valid).toBe(false);
    expect(fs.existsSync(pBad)).toBe(false); // 校验失败自动清理
  });

  test('document/word 校验 PDF 不误杀，excel 支持 csv 安全文本校验', () => {
    const pPdf = path.join(sigTmp, 'doc.pdf');
    fs.writeFileSync(pPdf, PDF);
    expect(validateUploadedFile({ path: pPdf, originalname: 'doc.pdf', mimetype: 'application/pdf' }, 'document').valid).toBe(true);

    const pPdf2 = path.join(sigTmp, 'doc-word.pdf');
    fs.writeFileSync(pPdf2, PDF);
    expect(validateUploadedFile({ path: pPdf2, originalname: 'doc-word.pdf', mimetype: 'application/pdf' }, 'word').valid).toBe(true);

    const pDocx = path.join(sigTmp, 'doc.docx');
    fs.writeFileSync(pDocx, DOCX);
    expect(validateUploadedFile({ path: pDocx, originalname: 'doc.docx', mimetype: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' }, 'document').valid).toBe(true);

    const pCsv = path.join(sigTmp, 'ok.csv');
    fs.writeFileSync(pCsv, Buffer.from('工号,姓名\n001,张三\n', 'utf8'));
    expect(validateUploadedFile({ path: pCsv, originalname: 'ok.csv', mimetype: 'text/csv' }, 'excel').valid).toBe(true);

    const pCsvBad = path.join(sigTmp, 'bad.csv');
    fs.writeFileSync(pCsvBad, Buffer.from('name\n<script>alert(1)</script>\n', 'utf8'));
    expect(validateUploadedFile({ path: pCsvBad, originalname: 'bad.csv', mimetype: 'text/csv' }, 'excel').valid).toBe(false);
  });

  test('validateUploadedFile 兼容 Express 三参数中间件形式（hse-roster-import 用法）', async () => {
    const pCsv = path.join(sigTmp, 'roster.csv');
    fs.writeFileSync(pCsv, Buffer.from('code,name\n1,a\n'));
    const req = { file: { path: pCsv, originalname: 'roster.csv', mimetype: 'text/csv' } };
    const res = { json: jest.fn() };
    const next = jest.fn();
    validateUploadedFile(req, res, next);
    expect(next).toHaveBeenCalledTimes(1);
    expect(res.json).not.toHaveBeenCalled();

    const pBad = path.join(sigTmp, 'roster-bad.csv');
    fs.writeFileSync(pBad, Buffer.from('<script>alert(1)</script>'));
    const req2 = { file: { path: pBad, originalname: 'roster-bad.csv', mimetype: 'text/csv' } };
    const res2 = { json: jest.fn() };
    const next2 = jest.fn();
    validateUploadedFile(req2, res2, next2);
    expect(next2).not.toHaveBeenCalled();
    expect(res2.json).toHaveBeenCalledTimes(1);
  });

  test('createUploader 未知 type 不回退 all 放行，subDir 防穿越在源头拦截', () => {
    const u = createUploader({ type: '../evil', subDir: 'default', baseDir: sigTmp });
    expect(u).toBeTruthy();
    expect(() => createUploader({ type: 'image', subDir: '../escape', baseDir: sigTmp })).toThrow();
    expect(() => createUploader({ type: 'image', subDir: '..\\escape', baseDir: sigTmp })).toThrow();
    expect(fs.existsSync(path.join(sigTmp, 'default'))).toBe(false); // 未上传时不预建目录
  });

  test('默认图片大小上限收紧为 5MB', () => {
    expect(IMAGE_MAX_SIZE).toBe(5 * 1024 * 1024);
  });
});

// ============================================================================
describe('匿名与身份认证边界', () => {
  test('匿名读 /uploads、下载、删除、上传全部 401', async () => {
    const someName = '1700000000000_abcdefgh.jpg';
    fs.mkdirSync(path.join(tmpRoot, 'images'), { recursive: true });
    fs.writeFileSync(path.join(tmpRoot, 'images', someName), JPG);

    const r1 = await request(app).get(`/uploads/images/${someName}`);
    const r2 = await request(app).get(`/api/files/download/images/${someName}`);
    const r3 = await request(app).post('/api/files/delete').send({ filename: someName, type: 'images' });
    const r4 = await request(app).post('/api/files/upload/image').attach('file', JPG, { filename: 'a.jpg', contentType: 'image/jpeg' });
    const r5 = await request(app).post('/api/files/upload/multi').field('type', 'image').attach('files', JPG, { filename: 'a.jpg', contentType: 'image/jpeg' });
    for (const r of [r1, r2, r3, r4, r5]) {
      expect(r.status).toBe(401);
      expect(r.body.success).toBe(false);
    }
    expect(fs.existsSync(path.join(tmpRoot, 'images', someName))).toBe(true);
  });

  test('匿名 /uploads/insurance 返回 401、admin 返回 410（不 fall through 到通用静态目录）', async () => {
    fs.mkdirSync(path.join(tmpRoot, 'insurance'), { recursive: true });
    fs.writeFileSync(path.join(tmpRoot, 'insurance', 'example.pdf'), PDF);

    const anon = await request(app).get('/uploads/insurance/example.pdf');
    expect(anon.status).toBe(401);

    const admin = await request(app).get('/uploads/insurance/example.pdf').set('Authorization', bearer(USERS.admin));
    expect(admin.status).toBe(410);

    const viewerLikeUser = await request(app).get('/uploads/insurance/example.pdf').set('Authorization', bearer(USERS.alice));
    expect(viewerLikeUser.status).toBe(403);
  });

  test('黑名单令牌 401、停用用户 403、伪造令牌 401', async () => {
    const tokenBlack = signFor(USERS.alice, { jti: 'blacklisted-jti-wpa' });
    mockDb.state.blacklisted.add('blacklisted-jti-wpa');
    const r1 = await request(app).get('/api/files/download/images/x.jpg').set('Authorization', `Bearer ${tokenBlack}`);
    expect(r1.status).toBe(401);

    const r2 = await request(app).get('/api/files/download/images/x.jpg').set('Authorization', bearer(USERS.disabled));
    expect(r2.status).toBe(403);

    const r3 = await request(app).get('/api/files/download/images/x.jpg').set('Authorization', 'Bearer invalid.token.value');
    expect(r3.status).toBe(401);

    const r4 = await request(app).get('/uploads/images/x.jpg').set('Authorization', `Bearer ${tokenBlack}`);
    expect(r4.status).toBe(401);
  });
});

// ============================================================================
describe('/api/files 上传安全与归属权限', () => {
  test('合法用户上传真 JPG 成功、url 相对且响应无服务器绝对 path', async () => {
    const res = await request(app)
      .post('/api/files/upload/image')
      .set('Authorization', bearer(USERS.alice))
      .attach('file', JPG, { filename: '现场照片.jpg', contentType: 'image/jpeg' });

    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    const d = res.body.data;
    expect(d.filename).toMatch(/^[A-Za-z0-9_-]+\.jpg$/);
    expect(d.originalName).toBe('现场照片.jpg');
    expect(d.mimetype).toBe('image/jpeg');
    expect(d.size).toBe(JPG.length);
    expect(d.url).toBe(`/uploads/images/${d.filename}`);
    expect('path' in d).toBe(false);
    expect(JSON.stringify(res.body)).not.toContain(tmpRoot.replace(/\\/g, '\\\\'));
    expect(JSON.stringify(res.body)).not.toContain('path":');
    expect(fs.readFileSync(path.join(tmpRoot, 'images', d.filename)).equals(JPG)).toBe(true);
  });

  test('upload/document 上传 PDF 与 DOCX 均成功（不误杀 pdf）且响应无绝对 path', async () => {
    const rPdf = await request(app)
      .post('/api/files/upload/document')
      .set('Authorization', bearer(USERS.alice))
      .attach('file', PDF, { filename: '说明文档.pdf', contentType: 'application/pdf' });
    expect(rPdf.status).toBe(200);
    expect(rPdf.body.success).toBe(true);
    expect(rPdf.body.data.url).toBe(`/uploads/documents/${rPdf.body.data.filename}`);
    expect(rPdf.body.data.path).toBeUndefined();

    const rDocx = await request(app)
      .post('/api/files/upload/document')
      .set('Authorization', bearer(USERS.alice))
      .attach('file', DOCX, { filename: '制度.docx', contentType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' });
    expect(rDocx.status).toBe(200);
    expect(rDocx.body.data.path).toBeUndefined();
  });

  test('upload/insurance 非管理员拒绝（403），admin 上传成功且无 path', async () => {
    const byUser = await request(app)
      .post('/api/files/upload/insurance')
      .set('Authorization', bearer(USERS.alice))
      .attach('file', PDF, { filename: '保单.pdf', contentType: 'application/pdf' });
    expect(byUser.status).toBe(403);

    const byAdmin = await request(app)
      .post('/api/files/upload/insurance')
      .set('Authorization', bearer(USERS.admin))
      .attach('file', PDF, { filename: '保单.pdf', contentType: 'application/pdf' });
    expect(byAdmin.status).toBe(200);
    expect(byAdmin.body.data.path).toBeUndefined();
    expect(byAdmin.body.data.url).toContain('/uploads/insurance/');
  });

  test('伪造魔数（HTML 改名 .jpg）、非白名单类型、MIME 不符、超大文件全部拒绝', async () => {
    const before = listFilesSafe(path.join(tmpRoot, 'images')).length;

    const rFake = await request(app)
      .post('/api/files/upload/image')
      .set('Authorization', bearer(USERS.alice))
      .attach('file', HTML_BYTES, { filename: 'evil.jpg', contentType: 'image/jpeg' });
    expect(rFake.status).toBe(400);
    expect(rFake.body.success).toBe(false);

    const rHtml = await request(app)
      .post('/api/files/upload/document')
      .set('Authorization', bearer(USERS.alice))
      .attach('file', HTML_BYTES, { filename: 'evil.html', contentType: 'text/html' });
    expect(rHtml.status).toBe(400);

    const rSvg = await request(app)
      .post('/api/files/upload/image')
      .set('Authorization', bearer(USERS.alice))
      .attach('file', Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>'), { filename: 'evil.svg', contentType: 'image/svg+xml' });
    expect(rSvg.status).toBe(400);

    const rMimeMismatch = await request(app)
      .post('/api/files/upload/image')
      .set('Authorization', bearer(USERS.alice))
      .attach('file', JPG, { filename: 'real.jpg', contentType: 'text/html' });
    expect(rMimeMismatch.status).toBe(400);

    const bigJpg = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(IMAGE_MAX_SIZE, 0)]);
    const rBig = await request(app)
      .post('/api/files/upload/image')
      .set('Authorization', bearer(USERS.alice))
      .attach('file', bigJpg, { filename: 'big.jpg', contentType: 'image/jpeg' });
    expect(rBig.status).toBe(413);

    expect(listFilesSafe(path.join(tmpRoot, 'images')).length).toBe(before);
  });

  test('/upload/multi 目录穿越 type、html 类型拒绝且不越目录建目录/写文件（字段前后顺序均测）', async () => {
    const evilOutside = path.resolve(tmpRoot, 'evil-outside');
    const beforeRootEntries = listFilesSafe(tmpRoot).slice().sort();

    const r1 = await request(app)
      .post('/api/files/upload/multi')
      .set('Authorization', bearer(USERS.alice))
      .field('type', '../evil-outside')
      .attach('files', JPG, { filename: 'a.jpg', contentType: 'image/jpeg' });
    expect(r1.status).toBe(400);

    const r2 = await request(app)
      .post('/api/files/upload/multi')
      .set('Authorization', bearer(USERS.alice))
      .attach('files', JPG, { filename: 'a.jpg', contentType: 'image/jpeg' })
      .field('type', '../evil-outside');
    expect(r2.status).toBe(400);

    const r3 = await request(app)
      .post('/api/files/upload/multi')
      .set('Authorization', bearer(USERS.alice))
      .field('type', 'html')
      .attach('files', HTML_BYTES, { filename: 'a.html', contentType: 'text/html' });
    expect(r3.status).toBe(400);

    const r4 = await request(app)
      .post('/api/files/upload/multi')
      .set('Authorization', bearer(USERS.alice))
      .field('type', 'image')
      .field('maxCount', '9')
      .attach('files', HTML_BYTES, { filename: 'x.jpg', contentType: 'image/jpeg' });
    expect(r4.status).toBe(400);

    // type=insurance 不允许在 multi 绕权上传
    const r5 = await request(app)
      .post('/api/files/upload/multi')
      .set('Authorization', bearer(USERS.alice))
      .field('type', 'insurance')
      .attach('files', PDF, { filename: 'p.pdf', contentType: 'application/pdf' });
    expect(r5.status).toBe(400);

    expect(fs.existsSync(evilOutside)).toBe(false);
    expect(listFilesSafe(tmpRoot).sort()).toEqual(beforeRootEntries);
  });

  test('/upload/multi 合法批量上传成功（type 字段在文件后到达也能识别 images），maxCount 强制 ≤9', async () => {
    const res = await request(app)
      .post('/api/files/upload/multi')
      .set('Authorization', bearer(USERS.alice))
      .attach('files', JPG, { filename: '1.jpg', contentType: 'image/jpeg' })
      .attach('files', PNG, { filename: '2.png', contentType: 'image/png' })
      .field('type', 'image')
      .field('maxCount', '2');
    expect(res.status).toBe(200);
    expect(res.body.data.count).toBe(2);
    for (const f of res.body.data.files) {
      expect(f.url.startsWith('/uploads/images/')).toBe(true);
      expect(f.path).toBeUndefined();
      expect(fs.existsSync(path.join(tmpRoot, 'images', f.filename))).toBe(true);
    }
    // 绝不在名为 type 原值的 'image' 目录落盘
    expect(fs.existsSync(path.join(tmpRoot, 'image'))).toBe(false);

    const tenFiles = request(app)
      .post('/api/files/upload/multi')
      .set('Authorization', bearer(USERS.alice))
      .field('type', 'image');
    for (let i = 0; i < 10; i++) {
      tenFiles.attach('files', JPG, { filename: `f${i}.jpg`, contentType: 'image/jpeg' });
    }
    const tooMany = await tenFiles;
    expect(tooMany.status).toBe(400);
  });

  test('/upload/multi 原子性：混入伪造魔数文件时整批拒绝且零落盘', async () => {
    const before = listFilesSafe(path.join(tmpRoot, 'images')).sort();
    const res = await request(app)
      .post('/api/files/upload/multi')
      .set('Authorization', bearer(USERS.alice))
      .field('type', 'image')
      .attach('files', JPG, { filename: 'good.jpg', contentType: 'image/jpeg' })
      .attach('files', HTML_BYTES, { filename: 'evil.jpg', contentType: 'image/jpeg' });
    expect(res.status).toBe(400);
    expect(listFilesSafe(path.join(tmpRoot, 'images')).sort()).toEqual(before);
  });

  test('路径穿越 /delete 与 /download 拒绝（400/404），不读取也不删除外部文件', async () => {
    // 在 tmpRoot 之外放一个哨兵文件（位于系统临时目录的本测试专属隔离父目录内）
    const sentinelName = `r03-wpa-sentinel-${crypto.randomBytes(4).toString('hex')}.txt`;
    const parentDir = path.dirname(tmpRoot);
    const sentinelPath = path.join(parentDir, sentinelName);
    fs.writeFileSync(sentinelPath, 'TOP_SECRET_SENTINEL_CONTENT');

    try {
      const traversalPayloads = [
        { filename: `../${sentinelName}`, type: 'images' },
        { filename: `..\\${sentinelName}`, type: 'images' },
        { filename: `..%2F${sentinelName}`, type: 'images' },
        { filename: '/app.js', type: 'images' },
        { filename: 'valid.jpg', type: '../..' },
        { filename: 'valid.jpg', type: '..\\..' },
        { filename: 'valid.jpg', type: '__proto__' },
      ];
      for (const body of traversalPayloads) {
        const r = await request(app).post('/api/files/delete').set('Authorization', bearer(USERS.admin)).send(body);
        expect([400, 404]).toContain(r.status);
      }

      const downloadUrls = [
        `/api/files/download/images/..%2F${sentinelName}`,
        `/api/files/download/images/..%5C${sentinelName}`,
        `/api/files/download/..%2F..%2Fetc/passwd`,
        `/api/files/download/images/${encodeURIComponent('../' + sentinelName)}`,
        `/api/files/download/__proto__/x.jpg`,
      ];
      for (const url of downloadUrls) {
        const r = await request(app).get(url).set('Authorization', bearer(USERS.admin));
        expect([400, 404]).toContain(r.status);
        expect(String(r.text || '')).not.toContain('TOP_SECRET_SENTINEL_CONTENT');
      }

      expect(fs.readFileSync(sentinelPath, 'utf8')).toBe('TOP_SECRET_SENTINEL_CONTENT');
    } finally {
      fs.rmSync(sentinelPath, { force: true });
    }
  });

  test('非所属用户下载/删除他人文件拒绝（403），属主本人与管理员可操作成功', async () => {
    const up = await request(app)
      .post('/api/files/upload/document')
      .set('Authorization', bearer(USERS.alice))
      .attach('file', PDF, { filename: 'alice-doc.pdf', contentType: 'application/pdf' });
    expect(up.status).toBe(200);
    const filename = up.body.data.filename;
    const filePath = path.join(tmpRoot, 'documents', filename);

    // B 下载拒绝 403
    const dlB = await request(app)
      .get(`/api/files/download/documents/${filename}`)
      .set('Authorization', bearer(USERS.bob));
    expect(dlB.status).toBe(403);
    expect(mockDb.state.logs.some((l) => l.action === 'file_download_denied')).toBe(true);

    // B 删除拒绝 403，文件仍在
    const delB = await request(app)
      .post('/api/files/delete')
      .set('Authorization', bearer(USERS.bob))
      .send({ filename, type: 'documents' });
    expect(delB.status).toBe(403);
    expect(fs.existsSync(filePath)).toBe(true);
    expect(mockDb.state.logs.some((l) => l.action === 'file_delete_denied')).toBe(true);

    // A 本人下载成功（attachment + nosniff）
    const dlA = await request(app)
      .get(`/api/files/download/documents/${filename}`)
      .set('Authorization', bearer(USERS.alice));
    expect(dlA.status).toBe(200);
    expect(dlA.headers['content-disposition']).toContain('attachment');
    expect(dlA.headers['x-content-type-options']).toBe('nosniff');
    expect(Buffer.from(dlA.body).equals(PDF)).toBe(true);

    // A 本人删除自己的文件成功
    const delA = await request(app)
      .post('/api/files/delete')
      .set('Authorization', bearer(USERS.alice))
      .send({ filename, type: 'documents' });
    expect(delA.status).toBe(200);
    expect(fs.existsSync(filePath)).toBe(false);

    // 管理员删除另一文件成功
    const up2 = await request(app)
      .post('/api/files/upload/image')
      .set('Authorization', bearer(USERS.alice))
      .attach('file', JPG, { filename: 'pic.jpg', contentType: 'image/jpeg' });
    const imgName = up2.body.data.filename;
    const delBImg = await request(app)
      .post('/api/files/delete')
      .set('Authorization', bearer(USERS.bob))
      .send({ filename: imgName, type: 'images' });
    expect(delBImg.status).toBe(403);

    const delAdminImg = await request(app)
      .post('/api/files/delete')
      .set('Authorization', bearer(USERS.sysadmin))
      .send({ filename: imgName, type: 'images' });
    expect(delAdminImg.status).toBe(200);
    expect(fs.existsSync(path.join(tmpRoot, 'images', imgName))).toBe(false);
  });

  test('查不到归属记录的遗留文件 fail-closed：普通用户 403，管理员可读可删', async () => {
    const legacyName = `legacy_${crypto.randomBytes(4).toString('hex')}.pdf`;
    const legacyPath = path.join(tmpRoot, 'documents', legacyName);
    fs.mkdirSync(path.dirname(legacyPath), { recursive: true });
    fs.writeFileSync(legacyPath, PDF);

    const rBobDl = await request(app).get(`/api/files/download/documents/${legacyName}`).set('Authorization', bearer(USERS.bob));
    expect(rBobDl.status).toBe(403);
    const rBobDel = await request(app).post('/api/files/delete').set('Authorization', bearer(USERS.bob)).send({ filename: legacyName, type: 'documents' });
    expect(rBobDel.status).toBe(403);

    const rAdminDl = await request(app).get(`/api/files/download/documents/${legacyName}`).set('Authorization', bearer(USERS.hse));
    expect(rAdminDl.status).toBe(200);
    expect(rAdminDl.headers['x-content-type-options']).toBe('nosniff');

    const rAdminDel = await request(app).post('/api/files/delete').set('Authorization', bearer(USERS.admin)).send({ filename: legacyName, type: 'documents' });
    expect(rAdminDel.status).toBe(200);
    expect(fs.existsSync(legacyPath)).toBe(false);
  });

  test('保险文件不通过通用 download 接口流出（即使 admin 也 403）', async () => {
    fs.mkdirSync(path.join(tmpRoot, 'insurance'), { recursive: true });
    const fn = `ins_${crypto.randomBytes(3).toString('hex')}.pdf`;
    fs.writeFileSync(path.join(tmpRoot, 'insurance', fn), PDF);
    const r = await request(app).get(`/api/files/download/insurance/${fn}`).set('Authorization', bearer(USERS.admin));
    expect(r.status).toBe(403);
  });

  test('审计表写入异常不中断上传/下载/删除主流程', async () => {
    mockDb.state.failAuditInsert = true;
    const up = await request(app)
      .post('/api/files/upload/image')
      .set('Authorization', bearer(USERS.alice))
      .attach('file', JPG, { filename: 'audit-fail.jpg', contentType: 'image/jpeg' });
    expect(up.status).toBe(200);
    const fn = up.body.data.filename;

    const dl = await request(app).get(`/api/files/download/images/${fn}`).set('Authorization', bearer(USERS.alice));
    expect(dl.status).toBe(200);

    const del = await request(app).post('/api/files/delete').set('Authorization', bearer(USERS.alice)).send({ filename: fn, type: 'images' });
    expect(del.status).toBe(200);
    mockDb.state.failAuditInsert = false;
  });
});

// ============================================================================
describe('attachmentService.bindAttachments slot 与业务行补强（不影响既有 scene/sign 断言）', () => {
  function makeBindClient({ rows, bizRows }) {
    const calls = [];
    return {
      calls,
      query: jest.fn(async (sql, params) => {
        calls.push({ sql, params });
        if (/FROM public\.biz_attachments WHERE id = ANY/i.test(sql)) return { rows, rowCount: rows.length };
        if (/UPDATE public\.biz_attachments SET status='bound'/i.test(sql)) return { rows: [], rowCount: 1 };
        if (/FROM public\.training_activity_records WHERE id = \$1/i.test(sql)) return { rows: bizRows, rowCount: bizRows.length };
        throw new Error('未预期 SQL: ' + sql);
      }),
    };
  }

  test('training_activity 业务行不存在时拒绝绑定，存在时 scene/sign/duty 槽位可正常绑定', async () => {
    const att = { id: '11', uploader_user_id: 101, status: 'staging', slot: 'sign' };

    const c1 = makeBindClient({ rows: [att], bizRows: [] });
    await expect(bindAttachments(c1, {
      attachmentIds: [11], bizType: 'training_activity', bizId: 9999, slotAssignments: { 11: 'scene' }, userId: 101,
    })).rejects.toMatchObject({ httpStatus: 404 });
    expect(c1.calls.some((c) => /UPDATE public\.biz_attachments/.test(c.sql))).toBe(false);

    const c2 = makeBindClient({ rows: [att], bizRows: [{ submitter_user_id: 101 }] });
    const ok = await bindAttachments(c2, {
      attachmentIds: [11], bizType: 'training_activity', bizId: 555, slotAssignments: { 11: 'scene' }, userId: 101,
    });
    expect(ok).toEqual({ boundCount: 1, attachmentIds: ['11'] });

    // employee_induction 不允许 training 专属 sign/scene 槽位
    const c3 = makeBindClient({ rows: [{ ...att, slot: 'duty' }], bizRows: [] });
    await expect(bindAttachments(c3, {
      attachmentIds: [11], bizType: 'employee_induction', bizId: 1001, slotAssignments: { 11: 'sign' }, userId: 101,
    })).rejects.toMatchObject({ httpStatus: 400 });
  });
});
