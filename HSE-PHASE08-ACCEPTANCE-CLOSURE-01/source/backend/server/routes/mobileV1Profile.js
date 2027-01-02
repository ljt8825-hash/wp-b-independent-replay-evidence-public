/**
 * R03 WP2：小程序个人资料与权限菜单路由（由 mobileV1.js 挂载于 /api/mobile/v1）。
 * 外层已经过全局 authMiddleware 与 mobileAuthGuard：req.user / req.actor 可用。
 */
'use strict';

const express = require('express');
const { success, error } = require('../middleware/response');
const { WECHAT_APPID } = require('../constants/r03Contracts');
const { resolveMobileCapabilities } = require('../services/mobilePermissionService');

function createMobileV1ProfileRouter(options = {}) {
  const appid = options.appid || WECHAT_APPID;
  const dbOption = options.db || null;
  const getDb = () => dbOption || require('../config/db').pool;

  const router = express.Router();

  router.get('/me', async (req, res) => {
    if (!req.user || !req.actor) {
      return res.status(401).json(error(401, '未登录或令牌无效'));
    }
    try {
      const db = getDb();
      const userId = req.user.id;

      const deptResult = await db.query('SELECT department FROM users WHERE id = $1', [userId]);
      const deptRow = deptResult.rows[0] || {};

      const bindingResult = await db.query(
        `SELECT id, bind_status, bound_at
           FROM public.wechat_user_bindings
          WHERE appid = $1 AND user_id = $2
          ORDER BY updated_at DESC, id DESC
          LIMIT 1`,
        [appid, userId]
      );
      const bindingRow = bindingResult.rows[0] || null;
      const binding = bindingRow
        ? { bound: bindingRow.bind_status === 'active', boundAt: bindingRow.bound_at || null }
        : { bound: false };

      const capabilities = resolveMobileCapabilities({ role: req.user.role || req.actor.role });

      return res.json({
        ...success({
          user: {
            id: req.user.id,
            username: req.user.username,
            realName: req.user.realName,
            role: req.user.role,
          },
          employee: {
            employeeId: req.actor.employeeId,
            employeeCode: req.actor.employeeCode,
            employeeName: req.actor.employeeName,
            department: deptRow.department || '',
            name: req.actor.employeeName,
            employee_code: req.actor.employeeCode,
            phone: req.user.phone || deptRow.phone || '',
          },
          appid,
          binding,
          personas: capabilities.personas,
          permissions: capabilities.permissions,
          menus: capabilities.menus,
        }),
        employee: {
          employeeId: req.actor.employeeId,
          employeeCode: req.actor.employeeCode,
          employeeName: req.actor.employeeName,
          department: deptRow.department || '',
          name: req.actor.employeeName,
          employee_code: req.actor.employeeCode,
          phone: req.user.phone || deptRow.phone || '',
          role: req.user.role || '',
        },
        permissions: capabilities.permissions,
        personas: capabilities.personas,
        menus: capabilities.menus,
      });
    } catch (err) {
      console.error('[mobileV1Profile] /me 查询失败:', err && err.message);
      return res.status(500).json(error(500, '获取个人信息失败，请稍后重试'));
    }
  });

  router.get('/menus', async (req, res) => {
    const role = (req.user && req.user.role) || (req.actor && req.actor.role) || '';
    const capabilities = resolveMobileCapabilities({ role });
    return res.json(success({
      menus: capabilities.menus,
      permissions: capabilities.permissions,
      personas: capabilities.personas,
    }));
  });

  return router;
}

module.exports = createMobileV1ProfileRouter();
module.exports.createMobileV1ProfileRouter = createMobileV1ProfileRouter;
