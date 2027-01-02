/**
 * 用户管理路由 (users.js)
 * 对应前端 api/modules/user.ts
 *
 * 阶段2完善: 接入 users / roles / user_role / departments 表实现真实 CRUD
 * P0-USER-MANAGEMENT-AUTH-CLOSURE-01:
 *   - 管理类接口（列表/详情/增删改/启停/重置密码/角色选项/部门树/导出）仅允许 admin；
 *   - 个人自助接口（PUT /profile、POST /change-password）任意登录用户可用；
 *   - 删除/批量删除/禁用/降级最后一个有效管理员时拒绝操作（事务内加锁校验）。
 */

const express = require('express');
const router = express.Router();
const bcrypt = require('bcryptjs');
const { success, error } = require('../middleware/response');
const { validateBody, validateQuery, validateParams } = require('../middleware/validate');
const { requireRole } = require('../middleware/auth');
const { pool } = require('../config/db');
const { getPasswordPolicy } = require('../config/hseRules');
const {
  userQuerySchema,
  userCreateSchema,
  userUpdateSchema,
  passwordResetSchema,
  batchDeleteSchema,
} = require('../schemas/users');
const { idParamSchema } = require('../schemas/common');
const { auditLog } = require('./audit');
const { encryptMiddleware, decryptMiddleware } = require('../middleware/encryption');

// 管理类接口统一守卫：仅 admin 可访问（未登录由全局 authMiddleware 返回 401）
const adminOnly = requireRole('admin');

// 重置密码强度最终门禁（复用路由 passwordResetSchema 与 hseRules 密码策略，不改清单外文件）。
// 规则：非空字符串，长度满足 passwordResetSchema 与策略 minLength（当前 8）且不超过 128，
// 同时包含大写字母、小写字母和数字，且不在常见弱口令黑名单内（不区分大小写精确匹配）。
// 不做任何默认密码/手机号尾号回退；密码不合规一律 400 且不写库。
const RESET_PASSWORD_MIN_LENGTH = Math.max(8, Number(getPasswordPolicy().minLength) || 8);
const COMMON_WEAK_PASSWORDS = new Set([
  '123456', '12345678', '123456789', '1234567890',
  'password', 'password1', 'password123', 'passw0rd', 'password!',
  'qwerty', 'qwerty123', 'qwertyuiop', 'abc123', 'abc12345', 'abc123456',
  'admin', 'admin123', 'admin1234', 'letmein', 'welcome', 'welcome1', 'iloveyou',
  '111111', '11111111', '000000', '00000000', '123123', 'aa123456', 'p@ssw0rd',
]);

function getResetPasswordWeakReason(password) {
  if (typeof password !== 'string' || !password || !password.trim()) {
    return '密码不能为空，且必须为字符串';
  }
  const parsed = passwordResetSchema.safeParse({ password });
  if (!parsed.success) {
    const firstIssue = parsed.error && parsed.error.issues && parsed.error.issues[0];
    return (firstIssue && firstIssue.message) || '密码强度不足：须为 8-128 位，且同时包含大写字母、小写字母和数字';
  }
  if (password.length < RESET_PASSWORD_MIN_LENGTH) {
    return `密码强度不足：长度至少 ${RESET_PASSWORD_MIN_LENGTH} 位`;
  }
  if (COMMON_WEAK_PASSWORDS.has(password.toLowerCase())) {
    return '密码强度不足：不能使用常见弱口令，请更换为更复杂的临时密码';
  }
  return '';
}

// 用户管理写操作的会话级 advisory lock 键：串行化"最后有效管理员"校验与写入，
// 避免并发请求各自读到旧计数后同时通过校验。
const ADMIN_GUARD_LOCK_KEY = 20261201;

/**
 * 开启带 advisory lock 的事务，返回独占的 client。
 * 调用方负责 COMMIT / ROLLBACK 并释放连接。
 */
async function beginGuardedTx() {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('SELECT pg_advisory_xact_lock($1)', [ADMIN_GUARD_LOCK_KEY]);
    return client;
  } catch (err) {
    client.release();
    throw err;
  }
}

async function rollbackQuietly(client) {
  try {
    await client.query('ROLLBACK');
  } catch (_) {
    // 忽略回滚异常，交由上层记录原始错误
  }
}

/**
 * 统计除 excludeIds 外仍处于启用状态的管理员数量。
 * SELECT ... FOR UPDATE 锁定匹配的 admin 行，保证事务内计数不被并发改写。
 */
async function countOtherActiveAdmins(client, excludeIds) {
  const { rows } = await client.query(
    `SELECT id FROM users
     WHERE role = 'admin' AND is_active = true AND id <> ALL($1::int[])
     FOR UPDATE`,
    [excludeIds]
  );
  return rows.length;
}

/**
 * PUT /users/profile
 * 更新个人资料（加密 phone 字段）— 任意已登录用户可用；不允许修改 role
 */
router.put('/profile', encryptMiddleware('phone'), async (req, res, next) => {
  try {
    const profileData = req.body || {};
    const fields = [];
    const values = [];
    let paramIdx = 1;

    // 白名单字段：role / isActive 等权限相关字段不在此列，个人资料接口不可改角色
    const fieldMap = { realName: 'real_name', phone: 'phone', email: 'email', avatar: 'avatar', department: 'department' };
    for (const [key, col] of Object.entries(fieldMap)) {
      if (profileData[key] !== undefined) {
        fields.push(`${col} = $${paramIdx++}`);
        values.push(profileData[key]);
      }
    }

    if (fields.length === 0) {
      return res.status(400).json(error(400, '没有要更新的字段'));
    }

    fields.push('updated_at = NOW()');
    values.push(req.user?.id);

    const result = await pool.query(
      `UPDATE users SET ${fields.join(', ')} WHERE id = $${paramIdx}
       RETURNING id, username, real_name, role, department, phone, email, avatar`,
      values
    );

    if (result.rows.length === 0) {
      return res.status(404).json(error(404, '用户不存在'));
    }

    res.json(success(result.rows[0], '个人资料更新成功'));
  } catch (err) {
    next(err);
  }
});

/**
 * POST /users/change-password
 * 修改密码 — 任意已登录用户可用
 */
router.post('/change-password', async (req, res, next) => {
  try {
    const { oldPassword, newPassword } = req.body || {};

    if (!req.user?.id) {
      return res.status(401).json(error(401, '未登录'));
    }

    const result = await pool.query('SELECT password_hash FROM users WHERE id = $1', [req.user.id]);
    if (result.rows.length === 0) {
      return res.status(404).json(error(404, '用户不存在'));
    }

    const valid = await bcrypt.compare(oldPassword, result.rows[0].password_hash);
    if (!valid) {
      return res.status(400).json(error(400, '原密码不正确'));
    }

    const hash = await bcrypt.hash(newPassword, 12);
    await pool.query('UPDATE users SET password_hash = $1, updated_at = NOW() WHERE id = $2', [hash, req.user.id]);

    res.json(success(null, '密码修改成功'));
  } catch (err) {
    next(err);
  }
});

/**
 * GET /users/roles/options
 * 角色下拉选项（仅 admin）
 */
router.get('/roles/options', adminOnly, async (req, res, next) => {
  try {
    const result = await pool.query(
      'SELECT id, name, code, description FROM roles WHERE is_active = true ORDER BY id'
    );
    res.json(success(result.rows, '获取角色选项成功'));
  } catch (err) {
    next(err);
  }
});

/**
 * GET /users/depts/tree
 * 部门树形结构（仅 admin）
 */
router.get('/depts/tree', adminOnly, async (req, res, next) => {
  try {
    const result = await pool.query(
      `SELECT DISTINCT department FROM users WHERE department IS NOT NULL AND department != '' ORDER BY department`
    );
    // 转换为树形结构（扁平列表，前端可自行展开）
    const tree = result.rows.map((r, i) => ({
      id: i + 1,
      name: r.department,
      children: [],
    }));
    res.json(success(tree, '获取部门树成功'));
  } catch (err) {
    next(err);
  }
});

/**
 * GET /users/export
 * 导出用户列表（解密 phone，仅 admin）
 * 注意：必须注册在 GET /:id 之前，否则会被 /:id 遮蔽。
 */
router.get('/export', adminOnly, decryptMiddleware('phone'), async (req, res, next) => {
  try {
    const result = await pool.query(
      `SELECT id, username, real_name, role, department, phone, email, is_active, last_login_at, created_at
       FROM users ORDER BY created_at DESC LIMIT 5000`
    );
    res.json(success({
      data: result.rows,
      total: result.rows.length,
      exportTime: new Date().toISOString(),
    }, '用户导出成功'));
  } catch (err) {
    next(err);
  }
});

/**
 * POST /users/batch-delete
 * 批量删除用户（仅 admin；防止删除全部有效管理员）
 */
router.post('/batch-delete', adminOnly, validateBody(batchDeleteSchema), async (req, res, next) => {
  let client;
  try {
    const { ids } = req.body;

    // 不允许删除自己
    if (req.user && ids.includes(req.user.id)) {
      return res.status(403).json(error(403, '不能删除自己的账号'));
    }

    client = await beginGuardedTx();

    const targets = await client.query(
      'SELECT id, username, role, is_active FROM users WHERE id = ANY($1::int[]) FOR UPDATE',
      [ids]
    );

    const removesActiveAdmin = targets.rows.some((t) => t.role === 'admin' && t.is_active);
    if (removesActiveAdmin) {
      const others = await countOtherActiveAdmins(client, ids);
      if (others === 0) {
        await rollbackQuietly(client);
        return res.status(400).json(error(400, '不能批量删除全部有效管理员'));
      }
    }

    await client.query('DELETE FROM user_role WHERE user_id = ANY($1::int[])', [ids]);
    const result = await client.query('DELETE FROM users WHERE id = ANY($1::int[]) RETURNING id', [ids]);
    await client.query('COMMIT');

    await auditLog({
      userId: req.user?.id,
      username: req.user?.username,
      action: 'batch_delete',
      module: 'users',
      description: `批量删除 ${result.rows.length} 个用户`,
      ip: req.ip,
    });

    res.json(success({ deletedCount: result.rows.length }, '批量删除成功'));
  } catch (err) {
    if (client) await rollbackQuietly(client);
    next(err);
  } finally {
    if (client) client.release();
  }
});

/**
 * 整合说明（HSE-DESKTOP-OVERALL-BLOCKER-CLOSURE-01 / WP-06）：
 * B 线在 users.js 顶部追加的 router 级 admin 守卫与 A 线逐路由 adminOnly 守卫完全等价，
 * 但两者同时存在会造成 `const adminOnly` 重复声明（SyntaxError）。此处保留 A 线实现：
 *   - 每个管理接口显式绑定 adminOnly（列表/详情/增删改/启停/重置密码/角色选项/部门树/导出/批量删除）；
 *   - PUT /profile、POST /change-password 不绑定 adminOnly，保持任意登录用户自助可用。
 */

/**
 * GET /users
 * 分页查询用户列表（支持关键词搜索、角色筛选、部门筛选，仅 admin）
 * 解密 phone 字段返回前端
 */
router.get('/', adminOnly, decryptMiddleware('phone'), validateQuery(userQuerySchema), async (req, res, next) => {
  try {
    const { page = 1, pageSize = 10, keyword, role, department, isActive } = req.query;
    const pageNum = Math.max(1, parseInt(page) || 1);
    const limitNum = Math.min(Math.max(1, parseInt(pageSize) || 10), 200);
    const offset = (pageNum - 1) * limitNum;

    const conditions = [];
    const params = [];
    let paramIdx = 1;

    if (keyword) {
      conditions.push(`(u.username ILIKE $${paramIdx} OR u.real_name ILIKE $${paramIdx} OR u.phone ILIKE $${paramIdx})`);
      params.push(`%${keyword}%`);
    }
    if (role) {
      conditions.push(`u.role = $${paramIdx++}`);
      params.push(role);
    }
    if (department) {
      conditions.push(`u.department ILIKE $${paramIdx}`);
      params.push(`%${department}%`);
    }
    if (isActive !== undefined && isActive !== '') {
      conditions.push(`u.is_active = $${paramIdx++}`);
      params.push(isActive === 'true');
    }

    const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';

    // 总数
    const countResult = await pool.query(`SELECT COUNT(*) as total FROM users u ${whereClause}`, params);
    const total = parseInt(countResult.rows[0].total);

    // 查询数据（关联角色信息）
    params.push(limitNum);
    params.push(offset);
    const result = await pool.query(
      `SELECT u.id, u.username, u.real_name, u.role, u.department, u.phone, u.email,
              u.avatar, u.is_active, u.last_login_at, u.created_at, u.updated_at
       FROM users u ${whereClause}
       ORDER BY u.created_at DESC
       LIMIT $${paramIdx++} OFFSET $${paramIdx++}`,
      params
    );

    res.json(success({ list: result.rows, total, page: pageNum, pageSize: limitNum }, '获取用户列表成功'));
  } catch (err) {
    next(err);
  }
});

/**
 * GET /users/:id
 * 单个用户详情（解密 phone，仅 admin）
 */
router.get('/:id', adminOnly, decryptMiddleware('phone'), validateParams(idParamSchema), async (req, res, next) => {
  try {
    const { id } = req.params;
    const result = await pool.query(
      `SELECT id, username, real_name, role, department, phone, email, avatar, is_active, last_login_at, created_at
       FROM users WHERE id = $1`,
      [id]
    );

    if (result.rows.length === 0) {
      return res.status(404).json(error(404, '用户不存在'));
    }

    // 查询用户角色详情
    const rolesResult = await pool.query(
      `SELECT r.id, r.name, r.code, r.description
       FROM roles r
       JOIN user_role ur ON ur.role_id = r.id
       WHERE ur.user_id = $1`,
      [id]
    );

    const user = result.rows[0];
    res.json(success({ ...user, roles: rolesResult.rows }, '获取用户详情成功'));
  } catch (err) {
    next(err);
  }
});

/**
 * POST /users
 * 创建用户（加密 phone 字段，仅 admin）
 */
router.post('/', adminOnly, encryptMiddleware('phone'), validateBody(userCreateSchema), async (req, res, next) => {
  try {
    const { username, realName, password, role, department, phone, email, isActive } = req.body;

    // 检查用户名是否已存在
    const existing = await pool.query('SELECT id FROM users WHERE username = $1', [username]);
    if (existing.rows.length > 0) {
      return res.status(409).json(error(409, '用户名已存在'));
    }

    // 哈希密码
    const passwordHash = await bcrypt.hash(password, 12);

    // 创建用户
    const result = await pool.query(
      `INSERT INTO users (username, password_hash, real_name, role, department, phone, email, is_active)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
       RETURNING id, username, real_name, role, department, phone, email, is_active, created_at`,
      [username, passwordHash, realName, role || 'viewer', department || null, phone || null, email || null, isActive !== false]
    );

    const user = result.rows[0];

    // 记录审计日志
    await auditLog({
      userId: req.user?.id,
      username: req.user?.username,
      action: 'create',
      module: 'users',
      description: `创建用户: ${username} (${realName})`,
      ip: req.ip,
    });

    res.status(201).json(success(user, '用户创建成功'));
  } catch (err) {
    next(err);
  }
});

/**
 * PUT /users/:id
 * 更新用户（加密 phone 字段，仅 admin；防止降级/禁用最后一个有效管理员）
 */
router.put('/:id', adminOnly, encryptMiddleware('phone'), validateParams(idParamSchema), validateBody(userUpdateSchema), async (req, res, next) => {
  let client;
  try {
    const { id } = req.params;
    const updates = req.body;

    // 构建动态更新
    const fields = [];
    const values = [];
    let paramIdx = 1;

    if (updates.realName !== undefined) {
      fields.push(`real_name = $${paramIdx++}`);
      values.push(updates.realName);
    }
    if (updates.role !== undefined) {
      fields.push(`role = $${paramIdx++}`);
      values.push(updates.role);
    }
    if (updates.department !== undefined) {
      fields.push(`department = $${paramIdx++}`);
      values.push(updates.department);
    }
    if (updates.phone !== undefined) {
      fields.push(`phone = $${paramIdx++}`);
      values.push(updates.phone);
    }
    if (updates.email !== undefined) {
      fields.push(`email = $${paramIdx++}`);
      values.push(updates.email);
    }
    if (updates.isActive !== undefined) {
      fields.push(`is_active = $${paramIdx++}`);
      values.push(updates.isActive);
    }

    if (fields.length === 0) {
      return res.status(400).json(error(400, '没有要更新的字段'));
    }

    client = await beginGuardedTx();

    const targetResult = await client.query(
      'SELECT id, username, role, is_active FROM users WHERE id = $1 FOR UPDATE',
      [id]
    );
    if (targetResult.rows.length === 0) {
      await rollbackQuietly(client);
      return res.status(404).json(error(404, '用户不存在'));
    }
    const target = targetResult.rows[0];

    const resultingRole = updates.role !== undefined ? updates.role : target.role;
    const resultingActive = updates.isActive !== undefined ? updates.isActive : target.is_active;
    const losesActiveAdmin = target.role === 'admin' && target.is_active
      && !(resultingRole === 'admin' && resultingActive === true);

    if (losesActiveAdmin) {
      const others = await countOtherActiveAdmins(client, [target.id]);
      if (others === 0) {
        await rollbackQuietly(client);
        return res.status(400).json(error(400, '不能禁用或降级最后一个有效管理员'));
      }
    }

    fields.push(`updated_at = NOW()`);
    values.push(id);

    const result = await client.query(
      `UPDATE users SET ${fields.join(', ')} WHERE id = $${paramIdx}
       RETURNING id, username, real_name, role, department, phone, email, is_active, updated_at`,
      values
    );
    await client.query('COMMIT');

    await auditLog({
      userId: req.user?.id,
      username: req.user?.username,
      action: 'update',
      module: 'users',
      description: `更新用户 ID=${id}: ${JSON.stringify(updates)}`,
      ip: req.ip,
    });

    res.json(success(result.rows[0], '用户更新成功'));
  } catch (err) {
    if (client) await rollbackQuietly(client);
    next(err);
  } finally {
    if (client) client.release();
  }
});

/**
 * DELETE /users/:id
 * 删除用户（仅 admin；防止删除最后一个有效管理员）
 */
router.delete('/:id', adminOnly, validateParams(idParamSchema), async (req, res, next) => {
  let client;
  try {
    const { id } = req.params;

    // 不允许删除自己
    if (req.user && parseInt(id) === req.user.id) {
      return res.status(403).json(error(403, '不能删除自己的账号'));
    }

    client = await beginGuardedTx();

    const targetResult = await client.query(
      'SELECT id, username, role, is_active FROM users WHERE id = $1 FOR UPDATE',
      [id]
    );
    if (targetResult.rows.length === 0) {
      await rollbackQuietly(client);
      return res.status(404).json(error(404, '用户不存在'));
    }
    const target = targetResult.rows[0];

    if (target.role === 'admin' && target.is_active) {
      const others = await countOtherActiveAdmins(client, [target.id]);
      if (others === 0) {
        await rollbackQuietly(client);
        return res.status(400).json(error(400, '不能删除最后一个有效管理员'));
      }
    }

    await client.query('DELETE FROM user_role WHERE user_id = $1', [id]);
    await client.query('DELETE FROM users WHERE id = $1', [id]);
    await client.query('COMMIT');

    await auditLog({
      userId: req.user?.id,
      username: req.user?.username,
      action: 'delete',
      module: 'users',
      description: `删除用户: ${target.username} (ID=${id})`,
      ip: req.ip,
    });

    res.json(success(null, '用户删除成功'));
  } catch (err) {
    if (client) await rollbackQuietly(client);
    next(err);
  } finally {
    if (client) client.release();
  }
});

/**
 * PATCH /users/:id/status
 * 修改用户状态（仅 admin；禁用时防止失去最后一个有效管理员）
 */
router.patch('/:id/status', adminOnly, async (req, res, next) => {
  let client;
  try {
    const { id } = req.params;
    const { status } = req.body || {};

    if (typeof status !== 'boolean') {
      return res.status(400).json(error(400, 'status 必须为布尔值'));
    }

    client = await beginGuardedTx();

    const targetResult = await client.query(
      'SELECT id, username, role, is_active FROM users WHERE id = $1 FOR UPDATE',
      [id]
    );
    if (targetResult.rows.length === 0) {
      await rollbackQuietly(client);
      return res.status(404).json(error(404, '用户不存在'));
    }
    const target = targetResult.rows[0];

    if (status === false && target.role === 'admin' && target.is_active) {
      const others = await countOtherActiveAdmins(client, [target.id]);
      if (others === 0) {
        await rollbackQuietly(client);
        return res.status(400).json(error(400, '不能禁用最后一个有效管理员'));
      }
    }

    const result = await client.query(
      'UPDATE users SET is_active = $1, updated_at = NOW() WHERE id = $2 RETURNING id, username, is_active',
      [status, id]
    );
    await client.query('COMMIT');

    await auditLog({
      userId: req.user?.id,
      username: req.user?.username,
      action: status ? 'enable' : 'disable',
      module: 'users',
      description: `${status ? '启用' : '禁用'}用户: ${result.rows[0].username}`,
      ip: req.ip,
    });

    res.json(success(result.rows[0], '状态修改成功'));
  } catch (err) {
    if (client) await rollbackQuietly(client);
    next(err);
  } finally {
    if (client) client.release();
  }
});

/**
 * POST /users/:id/reset-password
 * 管理员重置密码（仅 admin；重置密码不改变角色/启用状态，不受最后管理员保护限制）
 */
router.post('/:id/reset-password', adminOnly, validateParams(idParamSchema), validateBody(passwordResetSchema), async (req, res, next) => {
  try {
    const { id } = req.params;
    const { password } = req.body || {};

    const weakReason = getResetPasswordWeakReason(password);
    if (weakReason) {
      return res.status(400).json(error(400, weakReason));
    }

    const passwordHash = await bcrypt.hash(password, 12);

    const result = await pool.query(
      'UPDATE users SET password_hash = $1, updated_at = NOW() WHERE id = $2 RETURNING id, username',
      [passwordHash, id]
    );

    if (result.rows.length === 0) {
      return res.status(404).json(error(404, '用户不存在'));
    }

    await auditLog({
      userId: req.user?.id,
      username: req.user?.username,
      action: 'reset_password',
      module: 'users',
      description: `重置用户密码: ${result.rows[0].username}`,
      ip: req.ip,
    });

    res.json(success(null, '密码重置成功'));
  } catch (err) {
    next(err);
  }
});

module.exports = router;
