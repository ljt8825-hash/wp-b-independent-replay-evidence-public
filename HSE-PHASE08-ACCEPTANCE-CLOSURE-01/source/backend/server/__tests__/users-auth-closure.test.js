/**
 * P0-USER-MANAGEMENT-AUTH-CLOSURE-01 集成测试
 *
 * 覆盖：
 *  1. 权限矩阵：管理接口仅 admin；非 admin 403；未登录 401；
 *  2. admin 正常 CRUD / 启停 / 重置密码 / 批量删除仍可用；
 *  3. 个人自助接口（PUT /users/profile、POST /users/change-password）任意登录用户可用，
 *     且 profile 不能修改 role；
 *  4. 角色白名单：非法角色 400 且不写库，默认 viewer；
 *  5. 最后一个有效管理员保护：删除 / 禁用 / 降级均被拒，存在第二个有效管理员时允许。
 *
 * 使用真实 JWT + 隔离测试库 test_hse_fix_p0_user_01。
 * 运行方式（带集成门控）：
 *   npx cross-env NODE_ENV=test ALLOW_INTEGRATION_TESTS=true DB_NAME=test_hse_fix_p0_user_01 \
 *     npx jest --config jest.integration.config.js __tests__/users-auth-closure.test.js --runInBand
 */

// uuid@14 为 ESM-only、pdf-parse 级联加载原生模块，与 server/test/setup.js 保持一致地 mock，
// 避免 Jest CJS 运行时解析失败（不涉及本次被测逻辑）。
jest.mock('uuid', () => ({ v4: () => '00000000-0000-4000-8000-000000000000' }));
jest.mock('pdf-parse', () => jest.fn());

const express = require('express');
const request = require('supertest');
const bcrypt = require('bcryptjs');

const app = require('../app');
const { pool } = require('../config/db');
const { generateAccessToken } = require('../middleware/auth');

const API = request(app);
const BASE = '/api/core/users';
const TEST_PASSWORD = 'Hse@2026Test';

const createdUserIds = [];
let adminSnapshot = [];

let users = {};
let tokens = {};

function authHeader(token) {
  return { Authorization: `Bearer ${token}` };
}

async function getUser(username) {
  const { rows } = await pool.query(
    'SELECT id, username, role, real_name, is_active FROM users WHERE username = $1',
    [username]
  );
  return rows[0] || null;
}

async function ensureUser(username, role, realName) {
  let user = await getUser(username);
  if (!user) {
    const hash = await bcrypt.hash(TEST_PASSWORD, 12);
    const { rows } = await pool.query(
      `INSERT INTO users (username, password_hash, real_name, role, is_active)
       VALUES ($1, $2, $3, $4, true)
       RETURNING id, username, role, real_name, is_active`,
      [username, hash, realName || `P0 ${role}`, role]
    );
    user = rows[0];
    createdUserIds.push(user.id);
  }
  return user;
}

function tokenFor(user) {
  return generateAccessToken({
    id: user.id,
    username: user.username,
    role: user.role,
    realName: user.real_name,
  });
}

async function countUsers() {
  const { rows } = await pool.query('SELECT COUNT(*)::int AS c FROM users');
  return rows[0].c;
}

async function createUserViaApi(username, role) {
  const res = await API.post(BASE)
    .set(authHeader(tokens.admin))
    .send({
      username,
      realName: 'P0 测试用户',
      password: TEST_PASSWORD,
      role,
    });
  if (res.status === 201) createdUserIds.push(res.body.data.id);
  return res;
}

function uniq(prefix) {
  // username 上限 32 位，统一截断避免超长导致 400
  const suffix = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
  return `${prefix}_${suffix}`.slice(0, 32);
}

// 隔离应用：仅挂载 users 路由 + 注入指定操作者，用于验证无法通过真实登录
// 构造出来的"删除最后一个管理员"场景（任何能登录的 admin 本身就是一个有效管理员）。
function buildIsolatedApp(actor) {
  const isolated = express();
  isolated.use(express.json());
  isolated.use('/api/core/users', (req, res, next) => {
    req.user = actor;
    next();
  }, require('../routes/users'));
  isolated.use((err, req, res, next) => {
    res.status(err.status || 500).json({ success: false, code: err.status || 500, message: err.message });
  });
  return isolated;
}

beforeAll(async () => {
  users.admin = await ensureUser('qa_admin', 'admin', 'P0 管理员');
  users.hse = await ensureUser('qa_hse', 'hse_manager', 'P0 HSE管理员');
  users.prod = await ensureUser('qa_prod', 'production', 'P0 生产');
  users.group = await ensureUser('qa_group', 'group_admin', 'P0 集团管理员');
  users.viewer = await ensureUser('qa_viewer', 'viewer', 'P0 只读');

  tokens.admin = tokenFor(users.admin);
  tokens.hse = tokenFor(users.hse);
  tokens.prod = tokenFor(users.prod);
  tokens.group = tokenFor(users.group);
  tokens.viewer = tokenFor(users.viewer);

  const snapshot = await pool.query('SELECT id, role, is_active FROM users WHERE role = $1', ['admin']);
  adminSnapshot = snapshot.rows;
});

afterAll(async () => {
  // 恢复 admin 角色/启用状态快照，避免影响既有数据
  for (const row of adminSnapshot) {
    await pool.query('UPDATE users SET role = $1, is_active = $2 WHERE id = $3', [
      row.role,
      row.is_active,
      row.id,
    ]);
  }

  if (createdUserIds.length > 0) {
    await pool.query('DELETE FROM user_role WHERE user_id = ANY($1::int[])', [createdUserIds]);
    await pool.query('DELETE FROM users WHERE id = ANY($1::int[])', [createdUserIds]);
  }

  await pool.end();
});

describe('权限矩阵：未登录一律 401', () => {
  const endpoints = [
    ['get', BASE],
    ['get', `${BASE}/1`],
    ['post', BASE],
    ['put', `${BASE}/1`],
    ['delete', `${BASE}/1`],
    ['post', `${BASE}/batch-delete`],
    ['patch', `${BASE}/1/status`],
    ['post', `${BASE}/1/reset-password`],
    ['get', `${BASE}/roles/options`],
    ['get', `${BASE}/depts/tree`],
    ['get', `${BASE}/export`],
  ];

  test.each(endpoints)('%s %s 未登录返回 401', async (method, url) => {
    const res = await API[method](url).send({});
    expect(res.status).toBe(401);
  });
});

describe('权限矩阵：非 admin 角色一律 403', () => {
  const nonAdmins = [
    ['hse_manager', 'hse'],
    ['production', 'prod'],
    ['group_admin', 'group'],
    ['viewer', 'viewer'],
  ];

  test.each(nonAdmins)('%s 全部管理接口返回 403', async (role, key) => {
    const token = tokens[key];
    const target = users.viewer.id;
    const payload = {
      username: uniq('qa_p0_forbidden'),
      realName: '越权用户',
      password: TEST_PASSWORD,
      role: 'admin',
    };

    const calls = [
      await API.get(BASE).set(authHeader(token)),
      await API.get(`${BASE}/${target}`).set(authHeader(token)),
      await API.post(BASE).set(authHeader(token)).send(payload),
      await API.put(`${BASE}/${target}`).set(authHeader(token)).send({ role: 'admin' }),
      await API.delete(`${BASE}/${target}`).set(authHeader(token)),
      await API.post(`${BASE}/batch-delete`).set(authHeader(token)).send({ ids: [target] }),
      await API.patch(`${BASE}/${target}/status`).set(authHeader(token)).send({ status: false }),
      await API.post(`${BASE}/${target}/reset-password`).set(authHeader(token)).send({ password: TEST_PASSWORD }),
      await API.get(`${BASE}/roles/options`).set(authHeader(token)),
      await API.get(`${BASE}/depts/tree`).set(authHeader(token)),
      await API.get(`${BASE}/export`).set(authHeader(token)),
    ];

    for (const res of calls) {
      expect(res.status).toBe(403);
      expect(res.body.success).toBe(false);
      // 非管理员读列表不得拿到用户数据
      expect(res.body.data).toBeUndefined();
    }
  });

  test('viewer 不能创建 admin，且不会写入数据库', async () => {
    const username = uniq('qa_p0_viewer_admin');
    const before = await countUsers();
    const res = await API.post(BASE)
      .set(authHeader(tokens.viewer))
      .send({ username, realName: '越权管理员', password: TEST_PASSWORD, role: 'admin' });

    expect(res.status).toBe(403);
    expect(await countUsers()).toBe(before);
    expect(await getUser(username)).toBeNull();
  });
});

describe('个人自助接口：任意登录用户可用且不能改角色', () => {
  test('viewer 可更新个人资料，但 body 中的 role 被忽略', async () => {
    const before = await getUser('qa_viewer');
    const res = await API.put(`${BASE}/profile`)
      .set(authHeader(tokens.viewer))
      .send({ realName: before.real_name, role: 'admin' });

    expect(res.status).toBe(200);
    expect(res.body.data.role).toBe('viewer');

    const after = await getUser('qa_viewer');
    expect(after.role).toBe('viewer');
    expect(after.real_name).toBe(before.real_name);
  });

  test('viewer 可调用修改密码接口（原密码错误返回 400 而非 403）', async () => {
    const res = await API.post(`${BASE}/change-password`)
      .set(authHeader(tokens.viewer))
      .send({ oldPassword: 'wrong-password', newPassword: TEST_PASSWORD });

    expect(res.status).toBe(400);
  });
});

describe('admin 正常管理操作', () => {
  let createdId;

  test('GET / 返回用户列表', async () => {
    const res = await API.get(BASE).set(authHeader(tokens.admin));
    expect(res.status).toBe(200);
    expect(Array.isArray(res.body.data.list)).toBe(true);
    expect(res.body.data.total).toBeGreaterThan(0);
  });

  test('GET /:id 返回用户详情', async () => {
    const res = await API.get(`${BASE}/${users.viewer.id}`).set(authHeader(tokens.admin));
    expect(res.status).toBe(200);
    expect(res.body.data.username).toBe('qa_viewer');
  });

  test('GET /roles/options 与 /depts/tree 可用', async () => {
    const roles = await API.get(`${BASE}/roles/options`).set(authHeader(tokens.admin));
    expect(roles.status).toBe(200);
    expect(Array.isArray(roles.body.data)).toBe(true);

    const depts = await API.get(`${BASE}/depts/tree`).set(authHeader(tokens.admin));
    expect(depts.status).toBe(200);
    expect(Array.isArray(depts.body.data)).toBe(true);
  });

  test('GET /export 可用（不再被 /:id 遮蔽）', async () => {
    const res = await API.get(`${BASE}/export`).set(authHeader(tokens.admin));
    expect(res.status).toBe(200);
    expect(Array.isArray(res.body.data.data)).toBe(true);
  });

  test('POST / 创建用户（默认 viewer）并写入数据库', async () => {
    const username = uniq('qa_p0_create');
    const res = await API.post(BASE)
      .set(authHeader(tokens.admin))
      .send({ username, realName: 'P0 创建用户', password: TEST_PASSWORD });

    expect(res.status).toBe(201);
    expect(res.body.data.role).toBe('viewer');
    createdId = res.body.data.id;
    createdUserIds.push(createdId);

    const row = await getUser(username);
    expect(row).not.toBeNull();
    expect(row.role).toBe('viewer');
  });

  test('PUT /:id 修改用户', async () => {
    const res = await API.put(`${BASE}/${createdId}`)
      .set(authHeader(tokens.admin))
      .send({ realName: 'P0 已修改' });
    expect(res.status).toBe(200);
    expect(res.body.data.real_name).toBe('P0 已修改');
  });

  test('PATCH /:id/status 启停用户', async () => {
    const disable = await API.patch(`${BASE}/${createdId}/status`)
      .set(authHeader(tokens.admin))
      .send({ status: false });
    expect(disable.status).toBe(200);
    expect(disable.body.data.is_active).toBe(false);

    const enable = await API.patch(`${BASE}/${createdId}/status`)
      .set(authHeader(tokens.admin))
      .send({ status: true });
    expect(enable.status).toBe(200);
    expect(enable.body.data.is_active).toBe(true);
  });

  test('POST /:id/reset-password 重置密码', async () => {
    const res = await API.post(`${BASE}/${createdId}/reset-password`)
      .set(authHeader(tokens.admin))
      .send({ password: TEST_PASSWORD });
    expect(res.status).toBe(200);
  });

  test('DELETE /:id 删除非管理员用户', async () => {
    const res = await API.delete(`${BASE}/${createdId}`).set(authHeader(tokens.admin));
    expect(res.status).toBe(200);

    const { rows } = await pool.query('SELECT id FROM users WHERE id = $1', [createdId]);
    expect(rows).toHaveLength(0);
  });

  test('POST /batch-delete 批量删除普通用户', async () => {
    const a = await createUserViaApi(uniq('qa_p0_batch_a'), 'viewer');
    const b = await createUserViaApi(uniq('qa_p0_batch_b'), 'viewer');
    expect(a.status).toBe(201);
    expect(b.status).toBe(201);

    const res = await API.post(`${BASE}/batch-delete`)
      .set(authHeader(tokens.admin))
      .send({ ids: [a.body.data.id, b.body.data.id] });

    expect(res.status).toBe(200);
    expect(res.body.data.deletedCount).toBe(2);
  });
});

describe('角色白名单', () => {
  const invalidRoles = ['safety_manager', 'hacker', 'system_admin', ''];

  test.each(invalidRoles)('创建时非法角色 %p 返回 400 且不写库', async (role) => {
    const username = uniq('qa_p0_invalid');
    const before = await countUsers();
    const res = await API.post(BASE)
      .set(authHeader(tokens.admin))
      .send({ username, realName: '非法角色', password: TEST_PASSWORD, role });

    expect(res.status).toBe(400);
    expect(await countUsers()).toBe(before);
    expect(await getUser(username)).toBeNull();
  });

  test('修改时非法角色返回 400 且数据库角色不变', async () => {
    const created = await createUserViaApi(uniq('qa_p0_role_update'), 'viewer');
    expect(created.status).toBe(201);
    const id = created.body.data.id;

    const res = await API.put(`${BASE}/${id}`)
      .set(authHeader(tokens.admin))
      .send({ role: 'safety_manager' });

    expect(res.status).toBe(400);
    const { rows } = await pool.query('SELECT role FROM users WHERE id = $1', [id]);
    expect(rows[0].role).toBe('viewer');
  });

  test('七个真实角色均可创建', async () => {
    const roles = ['admin', 'hse_manager', 'production', 'group_admin', 'township_manager', 'grid_inspector', 'viewer'];
    for (const role of roles) {
      const res = await createUserViaApi(uniq(`qa_p0_role_${role}`), role);
      expect(res.status).toBe(201);
      expect(res.body.data.role).toBe(role);
    }
  });
});

describe('最后一个有效管理员保护', () => {
  let lastAdminId;

  beforeAll(async () => {
    lastAdminId = users.admin.id;

    // 仅保留 qa_admin 为唯一有效管理员（其它 admin 临时置为禁用）
    await pool.query(
      "UPDATE users SET is_active = false WHERE role = 'admin' AND id <> $1",
      [lastAdminId]
    );
    await pool.query("UPDATE users SET is_active = true WHERE id = $1", [lastAdminId]);
  });

  test('禁用最后一个有效管理员被拒绝', async () => {
    const res = await API.patch(`${BASE}/${lastAdminId}/status`)
      .set(authHeader(tokens.admin))
      .send({ status: false });

    expect(res.status).toBe(400);
    expect(res.body.message).toContain('最后一个有效管理员');

    const { rows } = await pool.query('SELECT is_active FROM users WHERE id = $1', [lastAdminId]);
    expect(rows[0].is_active).toBe(true);
  });

  test('把最后一个有效管理员降级为其它角色被拒绝', async () => {
    const res = await API.put(`${BASE}/${lastAdminId}`)
      .set(authHeader(tokens.admin))
      .send({ role: 'viewer' });

    expect(res.status).toBe(400);
    expect(res.body.message).toContain('最后一个有效管理员');

    const { rows } = await pool.query('SELECT role FROM users WHERE id = $1', [lastAdminId]);
    expect(rows[0].role).toBe('admin');
  });

  test('通过 PUT 将最后一个有效管理员置为禁用也被拒绝', async () => {
    const res = await API.put(`${BASE}/${lastAdminId}`)
      .set(authHeader(tokens.admin))
      .send({ isActive: false });

    expect(res.status).toBe(400);
    expect(res.body.message).toContain('最后一个有效管理员');
  });

  test('删除最后一个有效管理员被拒绝（隔离注入操作者，验证路由守卫本身）', async () => {
    // 真实登录的 admin 本身必然是有效管理员，因此"删除最后一个"只能在路由层
    // 用非库内操作者构造；这里直接挂载 users 路由并注入 admin 身份。
    const isolated = buildIsolatedApp({ id: -1, username: 'p0_guard_actor', role: 'admin' });
    const res = await request(isolated).delete(`${BASE}/${lastAdminId}`);

    expect(res.status).toBe(400);
    expect(res.body.message).toContain('最后一个有效管理员');

    const { rows } = await pool.query('SELECT id FROM users WHERE id = $1', [lastAdminId]);
    expect(rows).toHaveLength(1);
  });

  test('存在第二个有效管理员时，删除/禁用/降级均允许', async () => {
    // 恢复另一个 admin，使有效管理员数变为 2
    const other = adminSnapshot.find((row) => row.id !== lastAdminId);
    expect(other).toBeDefined();
    await pool.query('UPDATE users SET is_active = true WHERE id = $1', [other.id]);

    // 删除临时管理员：允许
    const tempAdmin = await createUserViaApi(uniq('qa_p0_temp_admin_delete'), 'admin');
    expect(tempAdmin.status).toBe(201);
    const del = await API.delete(`${BASE}/${tempAdmin.body.data.id}`).set(authHeader(tokens.admin));
    expect(del.status).toBe(200);

    // 禁用临时管理员：允许
    const tempDisable = await createUserViaApi(uniq('qa_p0_temp_admin_disable'), 'admin');
    expect(tempDisable.status).toBe(201);
    const disable = await API.patch(`${BASE}/${tempDisable.body.data.id}/status`)
      .set(authHeader(tokens.admin))
      .send({ status: false });
    expect(disable.status).toBe(200);

    // 降级临时管理员：允许
    const tempDemote = await createUserViaApi(uniq('qa_p0_temp_admin_demote'), 'admin');
    expect(tempDemote.status).toBe(201);
    const demote = await API.put(`${BASE}/${tempDemote.body.data.id}`)
      .set(authHeader(tokens.admin))
      .send({ role: 'viewer' });
    expect(demote.status).toBe(200);
    expect(demote.body.data.role).toBe('viewer');
  });

  test('重置密码不受最后管理员保护限制', async () => {
    const res = await API.post(`${BASE}/${lastAdminId}/reset-password`)
      .set(authHeader(tokens.admin))
      .send({ password: TEST_PASSWORD });
    expect(res.status).toBe(200);
  });
});
