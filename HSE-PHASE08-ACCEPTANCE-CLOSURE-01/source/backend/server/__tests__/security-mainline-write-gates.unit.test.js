/**
 * HSE-DESKTOP-MAINLINE-INTEGRATION-01 安全路由专项测试
 *
 * 目的：验证 P0 角色/菜单/系统管理写接口的 admin 门禁在"真实挂载的 Express 路由"上生效。
 * 覆盖真实 middleware/auth.js（JWT 校验 + requireRole），不 mock 鉴权逻辑。
 * 数据库层使用内存 mock（config/db 的 pool.query / isConnected），不连接任何数据库。
 *
 * 矩阵：
 *   未登录 → 401
 *   admin  → 授权范围内 200
 *   hse_manager / production / viewer → 403
 * 拒绝请求不得产生任何数据库写副作用（INSERT/UPDATE/DELETE）。
 */
const express = require('express');
const request = require('supertest');
const jwt = require('jsonwebtoken');

jest.mock('../config/db', () => ({
  pool: { query: jest.fn() },
  isConnected: () => false,
}));

const { pool } = require('../config/db');
const { authMiddleware } = require('../middleware/auth');
const rolesRouter = require('../routes/roles');
const menusRouter = require('../routes/menus');
const systemMgmtRouter = require('../routes/system-mgmt');

const NON_ADMIN_ROLES = ['hse_manager', 'production', 'viewer'];

let authUser = { id: 1, username: 'admin', role: 'admin', is_active: true };
let writeQueries = [];

function buildApp() {
  const app = express();
  app.use(express.json());
  // 与 server/app.js 一致：/api 统一挂载认证中间件
  app.use('/api', authMiddleware);
  app.use('/api/core/roles', rolesRouter);
  app.use('/api/core/menus', menusRouter);
  app.use('/api/system-mgmt', systemMgmtRouter);
  return app;
}

function tokenFor(role, id = 1) {
  return jwt.sign(
    { id, username: `user-${role}`, role, realName: 'Test', type: 'access', jti: `jti-${role}-${id}` },
    process.env.JWT_SECRET,
    { expiresIn: '1h' }
  );
}

function as(role) {
  authUser = { id: role === 'admin' ? 1 : 2, username: `user-${role}`, role, is_active: true };
  return tokenFor(role, authUser.id);
}

beforeEach(() => {
  writeQueries = [];
  authUser = { id: 1, username: 'admin', role: 'admin', is_active: true };
  pool.query.mockReset();
  pool.query.mockImplementation(async (sql) => {
    const s = String(sql);
    if (/token_blacklist/i.test(s)) return { rows: [] };
    if (/SELECT id, username, role, real_name, is_active FROM users WHERE id = \$1/i.test(s)) {
      return { rows: [authUser] };
    }
    if (/^\s*(INSERT|UPDATE|DELETE)/i.test(s)) {
      writeQueries.push(s);
      return { rows: [{ id: 5, code: 'test', name: 'test' }] };
    }
    if (/SELECT id FROM menus WHERE parent_id/i.test(s)) return { rows: [] };
    if (/SELECT id FROM roles WHERE id = \$1 AND code = \$2/i.test(s)) return { rows: [] };
    if (/SELECT id FROM roles WHERE id = \$1 AND is_deleted = false/i.test(s)) return { rows: [{ id: 5 }] };
    if (/SELECT id FROM roles WHERE code = \$1/i.test(s)) return { rows: [] };
    if (/COUNT\(/i.test(s)) return { rows: [{ total: '0', c: 0 }] };
    return { rows: [] };
  });
});

const app = buildApp();

function expectNoWrites() {
  expect(writeQueries).toEqual([]);
}

describe('角色写接口 admin 门禁 (/api/core/roles)', () => {
  const writes = [
    { method: 'post', path: '/api/core/roles', body: { code: 'x', name: 'x' } },
    { method: 'put', path: '/api/core/roles/5', body: { name: 'x' } },
    { method: 'delete', path: '/api/core/roles/5' },
    { method: 'put', path: '/api/core/roles/5/permissions', body: { menuIds: [] } },
  ];

  for (const w of writes) {
    it(`${w.method.toUpperCase()} ${w.path} 未登录 401`, async () => {
      const res = await request(app)[w.method](w.path).send(w.body || {});
      expect(res.status).toBe(401);
      expectNoWrites();
    });

    for (const role of NON_ADMIN_ROLES) {
      it(`${w.method.toUpperCase()} ${w.path} ${role} 403 且无写副作用`, async () => {
        const res = await request(app)[w.method](w.path)
          .set('Authorization', `Bearer ${as(role)}`)
          .send(w.body || {});
        expect(res.status).toBe(403);
        expectNoWrites();
      });
    }

    it(`${w.method.toUpperCase()} ${w.path} admin 授权范围内通过`, async () => {
      const res = await request(app)[w.method](w.path)
        .set('Authorization', `Bearer ${as('admin')}`)
        .send(w.body || {});
      expect(res.status).toBe(200);
      expect(res.body.success).toBe(true);
    });
  }
});

describe('菜单写接口 admin 门禁 (/api/core/menus)', () => {
  const writes = [
    { method: 'post', path: '/api/core/menus', body: { name: 'm' } },
    { method: 'put', path: '/api/core/menus/5', body: { name: 'm' } },
    { method: 'delete', path: '/api/core/menus/5' },
  ];

  for (const w of writes) {
    it(`${w.method.toUpperCase()} ${w.path} 未登录 401`, async () => {
      const res = await request(app)[w.method](w.path).send(w.body || {});
      expect(res.status).toBe(401);
      expectNoWrites();
    });

    for (const role of NON_ADMIN_ROLES) {
      it(`${w.method.toUpperCase()} ${w.path} ${role} 403 且无写副作用`, async () => {
        const res = await request(app)[w.method](w.path)
          .set('Authorization', `Bearer ${as(role)}`)
          .send(w.body || {});
        expect(res.status).toBe(403);
        expectNoWrites();
      });
    }

    it(`${w.method.toUpperCase()} ${w.path} admin 授权范围内通过`, async () => {
      const res = await request(app)[w.method](w.path)
        .set('Authorization', `Bearer ${as('admin')}`)
        .send(w.body || {});
      expect(res.status).toBe(200);
      expect(res.body.success).toBe(true);
    });
  }
});

describe('系统管理用户接口 admin 门禁 (/api/system-mgmt/users*)', () => {
  const cases = [
    { method: 'get', path: '/api/system-mgmt/users/stats' },
    { method: 'get', path: '/api/system-mgmt/users' },
    { method: 'post', path: '/api/system-mgmt/users', body: { username: 'u1', password: 'Abcdef12!', role: 'viewer' } },
    { method: 'put', path: '/api/system-mgmt/users/5/active', body: { is_active: true } },
    { method: 'put', path: '/api/system-mgmt/users/5/reset-password', body: { password: 'Abcdef12!' } },
    { method: 'put', path: '/api/system-mgmt/users/5/lock', body: { is_locked: true } },
  ];

  for (const w of cases) {
    it(`${w.method.toUpperCase()} ${w.path} 未登录 401`, async () => {
      const res = await request(app)[w.method](w.path).send(w.body || {});
      expect(res.status).toBe(401);
      expectNoWrites();
    });

    for (const role of NON_ADMIN_ROLES) {
      it(`${w.method.toUpperCase()} ${w.path} ${role} 403 且无写副作用`, async () => {
        const res = await request(app)[w.method](w.path)
          .set('Authorization', `Bearer ${as(role)}`)
          .send(w.body || {});
        expect(res.status).toBe(403);
        expectNoWrites();
      });
    }

    it(`${w.method.toUpperCase()} ${w.path} admin 授权范围内通过`, async () => {
      const res = await request(app)[w.method](w.path)
        .set('Authorization', `Bearer ${as('admin')}`)
        .send(w.body || {});
      expect(res.status).toBe(200);
    });
  }
});

describe('系统管理角色创建 admin 门禁 (/api/system-mgmt/roles)', () => {
  it('POST /api/system-mgmt/roles 未登录 401', async () => {
    const res = await request(app).post('/api/system-mgmt/roles').send({ code: 'x', name: 'x' });
    expect(res.status).toBe(401);
    expectNoWrites();
  });

  for (const role of NON_ADMIN_ROLES) {
    it(`POST /api/system-mgmt/roles ${role} 403 且无写副作用`, async () => {
      const res = await request(app).post('/api/system-mgmt/roles')
        .set('Authorization', `Bearer ${as(role)}`)
        .send({ code: 'x', name: 'x' });
      expect(res.status).toBe(403);
      expectNoWrites();
    });
  }

  it('POST /api/system-mgmt/roles admin 授权范围内通过', async () => {
    const res = await request(app).post('/api/system-mgmt/roles')
      .set('Authorization', `Bearer ${as('admin')}`)
      .send({ code: 'x', name: 'x' });
    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
  });
});
