/**
 * HSE-R03-CLOSURE-01 WP-A — /uploads 受保护静态中间件与 HMAC 路径令牌单元测试
 * 纯内存 mock ../config/db，临时目录独立创建于 os.tmpdir() 并在 afterAll 清理。
 */
'use strict';

process.env.JWT_SECRET = 'r03-wpa-static-jwt-secret-fedcba9876543210';
process.env.JWT_REFRESH_SECRET = 'r03-wpa-static-refresh-fedcba9876543210';
process.env.NODE_ENV = 'test';

jest.mock('../config/db', () => ({
  pool: {
    query: jest.fn((...args) => {
      if (typeof globalThis.__wpaStaticMockQuery === 'function') return globalThis.__wpaStaticMockQuery(...args);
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

const { authMiddleware } = require('../middleware/auth');
const {
  createProtectedUploadsStatic,
  signUploadPathToken,
  verifyUploadPathToken,
} = require('../middleware/uploadStaticAuth');
const filesDefaultRouter = require('../routes/files');

const JPG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.from('static-jpg-content', 'utf8')]);
const PNG = Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), Buffer.from('png-content', 'utf8')]);
const GIF = Buffer.from('GIF89a-static-gif', 'utf8');
const WEBP = Buffer.concat([Buffer.from('RIFF0000WEBP', 'utf8'), Buffer.from('vp8-webp-body', 'utf8')]);
const BMP = Buffer.concat([Buffer.from('BM', 'utf8'), Buffer.from('bmp-body-bytes', 'utf8')]);
const PDF = Buffer.from('%PDF-1.4\nstatic-pdf-body\n%%EOF\n', 'utf8');

const USERS = {
  admin: { id: 1, username: 'admin', role: 'admin', real_name: '管理员', is_active: true },
  hse: { id: 5, username: 'hsemgr', role: 'hse_manager', real_name: '安全经理', is_active: true },
  alice: { id: 101, username: 'alice', role: 'production', real_name: '张三', is_active: true },
  bob: { id: 102, username: 'bob', role: 'viewer', real_name: '李四', is_active: true },
};

function createMockDb() {
  const state = { users: USERS, logs: [], failAudit: false };
  const query = jest.fn(async (sql, params = []) => {
    const s = String(sql).replace(/\s+/g, ' ').trim();
    if (/^INSERT INTO (public\.)?sys_operation_log/i.test(s)) {
      if (state.failAudit) throw new Error('audit db down');
      state.logs.push({ action: params[2], user_id: params[0], status_code: params[6], detail: params[7] });
      return { rows: [], rowCount: 1 };
    }
    if (/^SELECT 1 FROM token_blacklist/i.test(s)) return { rows: [], rowCount: 0 };
    if (/FROM users WHERE id = \$1/i.test(s)) {
      const u = Object.values(state.users).find((x) => Number(x.id) === Number(params[0]));
      return u ? { rows: [{ ...u }], rowCount: 1 } : { rows: [], rowCount: 0 };
    }
    // 归属查询 SQL 若需要可在此映射；默认空结果（fail-closed 验证）
    return { rows: [], rowCount: 0 };
  });
  return { state, query };
}

function signFor(user) {
  return jwt.sign(
    { type: 'access', id: user.id, username: user.username, role: user.role },
    process.env.JWT_SECRET,
    { expiresIn: '1h', jwtid: crypto.randomUUID() }
  );
}

let tmpBase;
let mockDb;
let app;

beforeAll(() => {
  tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), 'r03-wpa-static-'));
  mockDb = createMockDb();

  const seed = (rel, buf) => {
    const p = path.join(tmpBase, rel);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, buf);
  };
  seed('images/a.jpg', JPG);
  seed('images/b.png', PNG);
  seed('images/c.gif', GIF);
  seed('images/d.webp', WEBP);
  seed('images/e.bmp', BMP);
  seed('images/other.jpg', JPG);
  seed('hazards/hz1.jpg', JPG);
  seed('documents/doc1.pdf', PDF);
  seed('excel/tbl1.xlsx', PDF); // 仅测试静态响应头/权限
  seed('default/d1.pdf', PDF);
  seed('images/evil.html', Buffer.from('<script>alert(1)</script>'));
  seed('images/evil.svg', Buffer.from('<svg><script>alert(1)</script></svg>'));
  seed('documents/evil.html', Buffer.from('<script>alert(1)</script>'));
  seed('documents/data.json', Buffer.from('{"a":1}'));
  seed('images/noext', Buffer.from('no extension'));

  globalThis.__wpaStaticMockQuery = mockDb.query;
  app = express();
  app.use(express.json());
  app.use('/api', authMiddleware);
  app.use('/uploads', createProtectedUploadsStatic({ baseDir: tmpBase, db: require('../config/db').pool }));
});

afterAll(() => {
  globalThis.__wpaStaticMockQuery = undefined;
  if (tmpBase) fs.rmSync(tmpBase, { recursive: true, force: true });
});

beforeEach(() => {
  mockDb.state.failAudit = false;
  mockDb.state.logs.length = 0;
});

const authAs = (u) => `Bearer ${signFor(u)}`;

describe('静态 /uploads 认证与 st 签名令牌', () => {
  test('匿名读 images/hazards/documents 全部 401，不产生文件内容泄露', async () => {
    for (const p of ['/uploads/images/a.jpg', '/uploads/hazards/hz1.jpg', '/uploads/documents/doc1.pdf']) {
      const r = await request(app).get(p);
      expect(r.status).toBe(401);
      expect(r.headers['content-type']).toContain('application/json');
    }
    expect(mockDb.state.logs.some((l) => l.action === 'file_static_denied' && l.status_code === 401)).toBe(true);
  });

  test('signUploadPathToken / verifyUploadPathToken：绑定路径、有效期 ≤300s、防篡改与过期', () => {
    const token = signUploadPathToken('images/a.jpg', { expiresInSeconds: 999 });
    expect(verifyUploadPathToken(token, 'images/a.jpg')).toBe(true);
    expect(verifyUploadPathToken(token, 'images/other.jpg')).toBe(false); // 路径绑定防篡改
    expect(verifyUploadPathToken(token + 'x', 'images/a.jpg')).toBe(false);
    expect(verifyUploadPathToken('/uploads/images/a.jpg', 'images/a.jpg')).toBe(false);

    // 手工构造过期 token（模拟已过期签名 payload）验证 verify 严格拒绝
    const secret = process.env.JWT_SECRET;
    const bodyObj = { p: 'images/a.jpg', iat: Math.floor(Date.now() / 1000) - 400, exp: Math.floor(Date.now() / 1000) - 100 };
    const b64 = Buffer.from(JSON.stringify(bodyObj)).toString('base64url');
    const sig = crypto.createHmac('sha256', secret).update(b64).digest('base64url');
    expect(verifyUploadPathToken(`${b64}.${sig}`, 'images/a.jpg')).toBe(false);

    // 即使伪造 iat/exp 声称有效期 1 小时（>300s），也不予承认
    const bodyLong = { p: 'images/a.jpg', iat: Math.floor(Date.now() / 1000), exp: Math.floor(Date.now() / 1000) + 3600 };
    const b64Long = Buffer.from(JSON.stringify(bodyLong)).toString('base64url');
    const sigLong = crypto.createHmac('sha256', secret).update(b64Long).digest('base64url');
    expect(verifyUploadPathToken(`${b64Long}.${sigLong}`, 'images/a.jpg')).toBe(false);

    expect(() => signUploadPathToken('../secret.txt')).toThrow();
  });

  test('有效 st 可无 Header 读取绑定路径的安全图片（适配浏览器 <img>），篡改路径 401', async () => {
    const st = signUploadPathToken({ path: 'images/a.jpg', expiresInSeconds: 120 });
    const ok = await request(app).get(`/uploads/images/a.jpg?st=${encodeURIComponent(st)}`);
    expect(ok.status).toBe(200);
    expect(ok.headers['content-type']).toBe('image/jpeg');
    expect(ok.headers['content-disposition']).toContain('inline');
    expect(ok.headers['x-content-type-options']).toBe('nosniff');
    expect(Buffer.from(ok.body).equals(JPG)).toBe(true);

    const bad = await request(app).get(`/uploads/images/other.jpg?st=${encodeURIComponent(st)}`);
    expect(bad.status).toBe(401);

    const badToken = await request(app).get('/uploads/images/a.jpg?st=forged.token');
    expect(badToken.status).toBe(401);
  });
});

describe('目录级与文件类型权限、安全响应头', () => {
  test('普通 JWT 读孤儿 images/hazards 安全图片拒绝 403；管理员可读且 mime/inline/bmp attachment 正确', async () => {
    const cases = [
      ['/uploads/images/a.jpg', 'image/jpeg', 'inline', JPG],
      ['/uploads/images/b.png', 'image/png', 'inline', PNG],
      ['/uploads/images/c.gif', 'image/gif', 'inline', GIF],
      ['/uploads/images/d.webp', 'image/webp', 'inline', WEBP],
      ['/uploads/hazards/hz1.jpg', 'image/jpeg', 'inline', JPG],
      ['/uploads/images/e.bmp', 'image/bmp', 'attachment', BMP],
    ];
    for (const [url, mime, disp, buf] of cases) {
      // FIX01-A3 收紧：无归属/未绑定业务记录的孤儿安全图片对普通 JWT（viewer）一律 403，不泄露字节
      const r = await request(app).get(url).set('Authorization', authAs(USERS.bob));
      expect(r.status).toBe(403);
      expect(r.headers['content-type']).toContain('application/json');
      expect(r.headers['content-disposition']).toBeUndefined();
      expect(Buffer.isBuffer(r.body) && r.body.equals(buf)).toBe(false);

      // 保留原全部 MIME / inline / bmp attachment / nosniff / 字节一致性断言（在授权主体上验证）
      const adminRes = await request(app).get(url).set('Authorization', authAs(USERS.admin));
      expect(adminRes.status).toBe(200);
      expect(adminRes.headers['content-type']).toBe(mime);
      expect(adminRes.headers['content-disposition']).toContain(disp);
      expect(adminRes.headers['x-content-type-options']).toBe('nosniff');
      expect(Buffer.from(adminRes.body).equals(buf)).toBe(true);
    }
  });

  test('documents/excel/default 非图片目录：无归属普通用户 403，管理员 200 且强制 attachment + nosniff', async () => {
    for (const p of ['/uploads/documents/doc1.pdf', '/uploads/excel/tbl1.xlsx', '/uploads/default/d1.pdf']) {
      const normal = await request(app).get(p).set('Authorization', authAs(USERS.bob));
      expect(normal.status).toBe(403);
      const alice = await request(app).get(p).set('Authorization', authAs(USERS.alice));
      expect(alice.status).toBe(403);

      const admin = await request(app).get(p).set('Authorization', authAs(USERS.admin));
      expect(admin.status).toBe(200);
      expect(admin.headers['content-disposition']).toContain('attachment');
      expect(admin.headers['x-content-type-options']).toBe('nosniff');
      expect(admin.headers['content-security-policy']).toContain('sandbox');
    }
    // 裸 st（无 uid）对非图片目录同样不能绕过角色控制
    const st = signUploadPathToken('documents/doc1.pdf');
    const viaSt = await request(app).get(`/uploads/documents/doc1.pdf?st=${encodeURIComponent(st)}`);
    expect(viaSt.status).toBe(403);
  });

  test('html/svg/json/无扩展名等活动或非白名单类型即使 admin 读取也一律 403（绝不内联或分发）', async () => {
    for (const p of [
      '/uploads/images/evil.html',
      '/uploads/images/evil.svg',
      '/uploads/documents/evil.html',
      '/uploads/documents/data.json',
      '/uploads/images/noext',
    ]) {
      const r = await request(app).get(p).set('Authorization', authAs(USERS.admin));
      expect(r.status).toBe(403);
      expect(r.headers['content-disposition']).toBeUndefined();
      expect(String(r.text || '')).not.toContain('<script>');
    }
  });

  test('防路径穿越、编码斜杠、反斜杠、空字节、dotfiles 与目录列表', async () => {
    const badUrls = [
      '/uploads/images/%2e%2e%2fapp.js',
      '/uploads/images/..%2Fapp.js',
      '/uploads/images/..%5Capp.js',
      '/uploads/images/%252e%252e%252fapp.js',
      '/uploads/images/a%00.jpg',
      '/uploads/images/..',
    ];
    for (const u of badUrls) {
      const r = await request(app).get(u).set('Authorization', authAs(USERS.admin));
      // .. 字面量可能被客户端归一化为目录根路径（403），编码穿越/空字节则明确 400，总之绝不返回 200 文件内容
      expect([400, 403, 404]).toContain(r.status);
      expect(r.headers['content-disposition']).toBeUndefined();
    }

    const dotfile = await request(app).get('/uploads/images/.env').set('Authorization', authAs(USERS.admin));
    expect([403, 404]).toContain(dotfile.status);
    const dotRoot = await request(app).get('/uploads/.env').set('Authorization', authAs(USERS.admin));
    expect([403, 404]).toContain(dotRoot.status);

    for (const dirUrl of ['/uploads/images/', '/uploads/images']) {
      const r = await request(app).get(dirUrl).set('Authorization', authAs(USERS.admin));
      expect([403, 404]).toContain(r.status);
    }

    const postMethod = await request(app).post('/uploads/images/a.jpg').set('Authorization', authAs(USERS.admin));
    expect(postMethod.status).toBe(405);
  });

  test('文件不存在时（已授权用户）返回 404，审计 DB 故障不影响主响应', async () => {
    const nf = await request(app).get('/uploads/images/not-exist-12345.jpg').set('Authorization', authAs(USERS.admin));
    expect(nf.status).toBe(404);

    mockDb.state.failAudit = true;
    try {
      // FIX01-A3 收紧：无归属普通用户对孤儿安全图片仍 403（审计 DB 故障不影响权限拒绝，也不泄露图片字节）
      const ok = await request(app).get('/uploads/images/a.jpg').set('Authorization', authAs(USERS.bob));
      expect(ok.status).toBe(403);
      expect(ok.headers['content-type']).toContain('application/json');
      expect(Buffer.isBuffer(ok.body) && ok.body.equals(JPG)).toBe(false);

      const denied = await request(app).get('/uploads/documents/doc1.pdf').set('Authorization', authAs(USERS.bob));
      expect(denied.status).toBe(403);

      // 「审计 DB 故障不影响主响应」在已授权主体上继续严格验证：200 + 完整字节
      const adminOk = await request(app).get('/uploads/images/a.jpg').set('Authorization', authAs(USERS.admin));
      expect(adminOk.status).toBe(200);
      expect(Buffer.isBuffer(adminOk.body) && adminOk.body.equals(JPG)).toBe(true);
    } finally {
      mockDb.state.failAudit = false;
    }
  });

  test('默认导出兼容：module.exports 为 Express Router 且挂载 createFilesRouter 工厂，require 时无副作用目录', () => {
    expect(typeof filesDefaultRouter).toBe('function');
    expect(typeof filesDefaultRouter.use).toBe('function');
    expect(typeof filesDefaultRouter.createFilesRouter).toBe('function');
  });
});
