/**
 * Vben 官方前端兼容路由
 * --------------------------------------------------------------------------
 * 背景：删除 HSE 自定义前端后，剩余前端是「纯官方 Vben Admin」。
 * 官方 Vben 登录成功后会按框架约定请求以下接口：
 *   GET /api/user/info     —— 拉当前用户信息
 *   GET /api/access/codes  —— 拉权限码
 *   GET /api/menu/all      —— 拉菜单（accessMode=frontend 时前端不调用，仅兜底）
 *
 * 但本后端（为 HSE 业务编写）只实现了 /api/auth/current-user、/api/menus 等，
 * 并未实现上面这套官方路径，导致登录后拉用户信息失败、被踢回登录页（"进不去页面"）。
 *
 * 本文件做一层薄兼容：把官方接口映射到现有数据，不改前端官方代码。
 */
const express = require('express');
const { pool } = require('../config/db');
const { success, error } = require('../middleware/response');
const { getPermissionsForRole } = require('../middleware/auth');

const router = express.Router();

// 角色 → 默认首页（与前端 src/router/access-home.ts ROLE_HOME_CANDIDATES 保持一致；
// 前端守卫仍会在登录/刷新时按实际可访问路由兜底，后端只提供首选项）
const ROLE_HOME_PATHS = {
  admin: '/overview/safety-overview',
  hse_manager: '/overview/safety-overview',
  group_admin: '/overview/safety-overview',
  township_manager: '/overview/safety-overview',
  viewer: '/overview/safety-overview',
  production: '/inspection/tasks',
  grid_inspector: '/site/grid/mgmt',
};

// 未知角色 fail-closed：不指向任何业务首页，交给前端无权限页
const NO_ACCESS_PATH = '/no-access';

function getHomePathForRole(role) {
  return ROLE_HOME_PATHS[role] || NO_ACCESS_PATH;
}

// ─── GET /api/user/info ───
// 基于全局 authMiddleware 已解析的 req.user 返回真实用户信息；
// 无 token / 无效 token / 用户不存在或禁用 → 明确的 401/403，不做任何默认用户回退。
router.get('/user/info', async (req, res) => {
  try {
    if (!req.user) {
      return res.status(401).json(error(401, '用户不存在或未登录'));
    }
    const result = await pool.query(
      'SELECT id, username, real_name, role, department, phone, email, avatar, is_active FROM users WHERE id = $1',
      [req.user.id]
    );
    if (result.rows.length === 0) {
      return res.status(401).json(error(401, '用户不存在或未登录'));
    }
    const user = result.rows[0];
    if (!user.is_active) {
      return res.status(403).json(error(403, '账户已被禁用'));
    }
    const { authorization = '' } = req.headers;
    return res.json(
      success(
        {
          userId: user.id,
          username: user.username,
          realName: user.real_name,
          avatar: user.avatar,
          roles: [user.role],
          // 权限码与后端角色权限映射一致，禁止固定返回 ['all']
          permissions: getPermissionsForRole(user.role),
          desc: user.department || '',
          homePath: getHomePathForRole(user.role),
          token: authorization.replace('Bearer ', ''),
          department: user.department,
          phone: user.phone,
          email: user.email,
        },
        '获取用户信息成功'
      )
    );
  } catch (err) {
    console.error('[VbenCompat] user/info 异常:', err.message);
    res.status(500).json(error(500, '获取用户信息失败'));
  }
});

// ─── GET /api/access/codes 与 GET /api/auth/codes ───
// Vben 官方前端实际请求路径为 /api/auth/codes（见 api/core/auth.ts getAccessCodesApi）
// 权限码基于已认证用户身份返回，不做开发模式回退。
// BG-13 / XWP-07（P1-08）：不再下发角色名（如 ['admin'] / ['viewer']），改为与 /user/info 的 permissions
// 完全同口径（getPermissionsForRole(role)）。req.user.role 由全局 authMiddleware 查库校验 is_active 后
// 注入库中最新角色（auth.js:175-194）；未知角色由 getPermissionsForRole fail-closed 返回 []（不伪造权限码）；
// 匿名请求由 app.js:253 全局 authMiddleware 以 401 拦截，此处 !req.user 401 为兜底。
router.get(['/access/codes', '/auth/codes'], async (req, res) => {
  try {
    if (!req.user) {
      return res.status(401).json(error(401, '用户不存在或未登录'));
    }
    const codes = getPermissionsForRole(req.user.role);
    return res.json(success(codes, '获取权限码成功'));
  } catch (err) {
    console.error('[VbenCompat] access/codes 异常:', err.message);
    res.status(500).json(error(500, '获取权限码失败'));
  }
});

// ─── GET /api/menu/all ───
router.get('/menu/all', async (req, res) => {
  try {
    const result = await pool.query(
      `SELECT id, parent_id as "parentId", name, path, component, icon, permission, type,
              sort_order as "sortOrder", is_active as "isActive", hidden, keep_alive as "keepAlive",
              redirect
       FROM menus
       WHERE is_deleted = false AND is_active = true AND hidden = false
       ORDER BY sort_order ASC`
    );
    const buildTree = (menus, parentId = 0) =>
      menus
        .filter((m) => Number(m.parentId || 0) === Number(parentId))
        .map((m) => ({ ...m, children: buildTree(menus, m.id) }))
        .sort((a, b) => (a.sortOrder || 0) - (b.sortOrder || 0));
    res.json(success(buildTree(result.rows), '获取菜单成功'));
  } catch (err) {
    console.error('[VbenCompat] menu/all 异常:', err.message);
    res.status(500).json(error(500, '获取菜单失败'));
  }
});

module.exports = router;
