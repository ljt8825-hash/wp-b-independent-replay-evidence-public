/**
 * P1-08（BG-13 / XWP-07）：vben-compat `/auth/codes`（及别名 `/access/codes`）权限码对齐单测
 *
 * 全部 mock `../config/db` 的 pool.query，不连接真实 PostgreSQL / Redis / 飞书 / WPS。
 * 挂载关系与生产入口完全一致（直接 require 真实 `../app`）：
 *   - server/app.js:253  app.use('/api', authMiddleware);   （全局 JWT 认证，匿名返回 401）
 *   - server/app.js:624  app.use('/api', vbenCompatRoutes); （因此外部完整路径为 /api/auth/codes、/api/user/info）
 * getPermissionsForRole 与 authMiddleware 均使用真实实现（不 mock 权限矩阵，权限矩阵本身属 WP-CODE-08/U-05 不在本任务修改）。
 */
jest.mock('../config/db', () => ({
  pool: { query: jest.fn() },
  isConnected: () => false,
  testConnection: jest.fn(),
}));

const express = require('express');
const request = require('supertest');
const jwt = require('jsonwebtoken');

const app = require('../app');
const vbenCompatRoutes = require('../routes/vben-compat');
const { getPermissionsForRole } = require('../middleware/auth');
const { pool } = require('../config/db');

function makeUserRow(overrides = {}) {
  return {
    id: 1,
    username: 'admin',
    real_name: '系统管理员',
    role: 'admin',
    department: '安全部',
    phone: '13800000000',
    email: 'admin@example.com',
    avatar: null,
    is_active: true,
    ...overrides,
  };
}

function signAccessToken(user, tokenRole) {
  return jwt.sign(
    {
      id: user.id,
      username: user.username,
      role: tokenRole || user.role,
      type: 'access',
    },
    process.env.JWT_SECRET,
    {
      expiresIn: '1h',
      jwtid: 'p108-jti-' + Math.random().toString(36).slice(2),
    },
  );
}

/**
 * 为真实 authMiddleware（黑名单查询 + 库中用户查询）及 /user/info 业务查询提供 mock 数据。
 * 按 SQL 内容分发，不依赖脆弱的固定调用次数。
 */
function mockPoolForUser(userRow) {
  pool.query.mockImplementation(async (sql) => {
    const s = String(sql);
    if (s.includes('token_blacklist')) {
      return { rows: [] };
    }
    if (s.includes('FROM users WHERE id')) {
      return { rows: [userRow] };
    }
    return { rows: [] };
  });
}

async function requestCodesAs(userRow, tokenRole, path = '/api/auth/codes') {
  pool.query.mockReset();
  mockPoolForUser(userRow);
  const token = signAccessToken(userRow, tokenRole);
  return request(app).get(path).set('Authorization', `Bearer ${token}`);
}

describe('P1-08 /api/auth/codes 权限码对齐 getPermissionsForRole(role)', () => {
  beforeEach(() => {
    pool.query.mockReset();
  });

  test('管理员 GET /api/auth/codes（app.js:624 挂载）返回非空权限码数组且每项属于 getPermissionsForRole(admin)', async () => {
    const user = makeUserRow({ role: 'admin' });
    const expected = getPermissionsForRole('admin');
    expect(expected.length).toBeGreaterThan(0);

    const res = await requestCodesAs(user);
    expect(res.statusCode).toBe(200);
    expect(res.body.code).toBe(0);
    expect(res.body.success).toBe(true);
    expect(Array.isArray(res.body.data)).toBe(true);
    expect(res.body.data.length).toBeGreaterThan(0);
    for (const code of res.body.data) {
      expect(typeof code).toBe('string');
      expect(code.length).toBeGreaterThan(0);
      expect(expected).toContain(code);
    }
    expect(res.body.data).toEqual(expected);
    // 不再返回角色名本身
    expect(res.body.data).not.toEqual(['admin']);
  });

  test('普通角色 viewer GET /api/auth/codes 返回非空权限码数组且每项属于 getPermissionsForRole(viewer)', async () => {
    const user = makeUserRow({ id: 2, username: 'viewer1', role: 'viewer', real_name: '查看者' });
    const expected = getPermissionsForRole('viewer');
    expect(expected.length).toBeGreaterThan(0);

    const res = await requestCodesAs(user);
    expect(res.statusCode).toBe(200);
    expect(res.body.success).toBe(true);
    expect(Array.isArray(res.body.data)).toBe(true);
    expect(res.body.data.length).toBeGreaterThan(0);
    for (const code of res.body.data) {
      expect(expected).toContain(code);
    }
    expect(res.body.data).toEqual(expected);
    expect(res.body.data).not.toEqual(['viewer']);
    expect(res.body.data).not.toContain('viewer');
    expect(res.body.data).not.toContain('all');
  });

  test.each(['production', 'hse_manager', 'grid_inspector'])(
    '角色 %s GET /api/auth/codes 返回非空权限码且与 getPermissionsForRole(role) 一致',
    async (role) => {
      const user = makeUserRow({ id: 10, username: role + '_u', role, real_name: role });
      const expected = getPermissionsForRole(role);
      expect(expected.length).toBeGreaterThan(0);

      const res = await requestCodesAs(user);
      expect(res.statusCode).toBe(200);
      expect(Array.isArray(res.body.data)).toBe(true);
      expect(res.body.data.length).toBeGreaterThan(0);
      for (const code of res.body.data) {
        expect(expected).toContain(code);
      }
      expect(res.body.data).toEqual(expected);
      expect(res.body.data).not.toEqual([role]);
    },
  );

  test('Vben 旧别名 GET /api/access/codes 与 /api/auth/codes 返回完全相同的权限码数组', async () => {
    const user = makeUserRow({ role: 'viewer' });
    const r1 = await requestCodesAs(user, undefined, '/api/auth/codes');
    const r2 = await requestCodesAs(user, undefined, '/api/access/codes');
    expect(r1.statusCode).toBe(200);
    expect(r2.statusCode).toBe(200);
    expect(r1.body.data).toEqual(getPermissionsForRole('viewer'));
    expect(r2.body.data).toEqual(r1.body.data);
  });

  test.each(['admin', 'viewer', 'production', 'hse_manager'])(
    '/user/info permissions 与 /auth/codes 口径一致回归（角色 %s 完全相等）',
    async (role) => {
      const user = makeUserRow({ id: 30, username: role + '_info', role, real_name: role });

      pool.query.mockReset();
      mockPoolForUser(user);
      const infoRes = await request(app)
        .get('/api/user/info')
        .set('Authorization', `Bearer ${signAccessToken(user)}`);
      expect(infoRes.statusCode).toBe(200);

      const codesRes = await requestCodesAs(user);
      expect(codesRes.statusCode).toBe(200);
      expect(infoRes.body.data.permissions).toEqual(getPermissionsForRole(role));
      expect(codesRes.body.data).toEqual(infoRes.body.data.permissions);
    },
  );

  test('角色取库中最新角色而非 JWT payload 旧角色（token=viewer、DB=hse_manager 时 codes 与 user/info 均为 hse_manager 权限码）', async () => {
    const dbUser = makeUserRow({ id: 40, username: 'promoted', role: 'hse_manager', real_name: '晋升角色' });
    const res = await requestCodesAs(dbUser, 'viewer');
    expect(res.statusCode).toBe(200);
    expect(res.body.data).toEqual(getPermissionsForRole('hse_manager'));
    expect(res.body.data).not.toEqual(getPermissionsForRole('viewer'));

    pool.query.mockReset();
    mockPoolForUser(dbUser);
    const infoRes = await request(app)
      .get('/api/user/info')
      .set('Authorization', `Bearer ${signAccessToken(dbUser, 'viewer')}`);
    expect(infoRes.statusCode).toBe(200);
    expect(res.body.data).toEqual(infoRes.body.data.permissions);
  });

  test('未知脏角色安全默认：对齐 getPermissionsForRole 返回 []（fail-closed 不回退 viewer 也不返回角色名），与 /user/info 一致', async () => {
    const unknownRole = 'unknown_legacy_dirty_role';
    const expected = getPermissionsForRole(unknownRole);
    // auth.js getPermissionsForRole 对未知角色 fail-closed 返回 []（不回落 viewer，不伪造权限码）
    expect(expected).toEqual([]);

    const user = makeUserRow({ id: 50, username: 'dirty', role: unknownRole });
    const res = await requestCodesAs(user);
    expect(res.statusCode).toBe(200);
    expect(res.body.code).toBe(0);
    expect(Array.isArray(res.body.data)).toBe(true);
    expect(res.body.data).toEqual(expected);
    expect(res.body.data).not.toEqual([unknownRole]);

    pool.query.mockReset();
    mockPoolForUser(user);
    const infoRes = await request(app)
      .get('/api/user/info')
      .set('Authorization', `Bearer ${signAccessToken(user)}`);
    expect(infoRes.statusCode).toBe(200);
    expect(res.body.data).toEqual(infoRes.body.data.permissions);
  });

  test('匿名无 token 请求 GET /api/auth/codes 被真实全局 authMiddleware 拦截返回 401，未进入 handler/未查库', async () => {
    const res = await request(app).get('/api/auth/codes');
    expect(res.statusCode).toBe(401);
    expect(res.body.success).toBe(false);
    expect(Array.isArray(res.body.data)).toBe(false);
    expect(res.body.data).not.toEqual(getPermissionsForRole('admin'));
    // authMiddleware 在无 Bearer 头时于 L220-226 直接 return 401，连黑名单查询都不发生，证明未进入业务 handler
    expect(pool.query).not.toHaveBeenCalled();
  });

  test('匿名无 token 请求 GET /api/access/codes 返回 401', async () => {
    const res = await request(app).get('/api/access/codes');
    expect(res.statusCode).toBe(401);
    expect(res.body.success).toBe(false);
    expect(pool.query).not.toHaveBeenCalled();
  });

  test('无效 token 请求 /api/auth/codes 返回 401', async () => {
    const res = await request(app)
      .get('/api/auth/codes')
      .set('Authorization', 'Bearer not-a-valid-jwt-token');
    expect(res.statusCode).toBe(401);
    expect(res.body.success).toBe(false);
  });

  test('黑名单命中 token 请求 /api/auth/codes 返回 401（不进入权限码 handler）', async () => {
    const user = makeUserRow({ role: 'viewer' });
    pool.query.mockReset();
    pool.query.mockImplementation(async (sql) => {
      if (String(sql).includes('token_blacklist')) {
        return { rows: [{ token_jti: 'blacklisted' }] };
      }
      return { rows: [user] };
    });
    const res = await request(app)
      .get('/api/auth/codes')
      .set('Authorization', `Bearer ${signAccessToken(user)}`);
    expect(res.statusCode).toBe(401);
    expect(res.body.success).toBe(false);
  });

  test('禁用账户（is_active=false）携带有效 token 请求 /api/auth/codes 返回 403（authMiddleware 拦截）', async () => {
    const user = makeUserRow({ id: 60, role: 'admin', is_active: false });
    pool.query.mockReset();
    pool.query.mockImplementation(async (sql) => {
      if (String(sql).includes('token_blacklist')) return { rows: [] };
      return { rows: [user] };
    });
    const res = await request(app)
      .get('/api/auth/codes')
      .set('Authorization', `Bearer ${signAccessToken(user)}`);
    expect(res.statusCode).toBe(403);
    expect(res.body.success).toBe(false);
    expect(Array.isArray(res.body.data)).toBe(false);
  });

  test('绕过全局 authMiddleware 直接挂载 vbenCompatRoutes 时，handler 内部 !req.user 兜底返回 401', async () => {
    const bareApp = express();
    // 与 app.js:624 相同前缀挂载，但故意不加 authMiddleware，验证 handler 自身兜底
    bareApp.use('/api', vbenCompatRoutes);
    const res = await request(bareApp).get('/api/auth/codes');
    expect(res.statusCode).toBe(401);
    expect(res.body.success).toBe(false);
    expect(res.body.data).toBeNull();
  });
});
