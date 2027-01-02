/**
 * R03 WP2：小程序端权限码、角色画像（personas）与首页菜单解析。
 * 口径红线：
 *   - 权限仅来自后端 ROLE_PERMISSIONS_MAP ∩ MOBILE_PERMISSION_CODES（system_admin / '*' 展开全部移动端权限）；
 *   - personas 按系统 role 集中映射，严禁按姓名/中文岗位字符串推断。
 */
'use strict';

const { getPermissionsForRole } = require('../middleware/auth');
const { MOBILE_PERMISSION_CODES, MOBILE_MENUS, hasAnyPermission } = require('../constants/r03Contracts');

const ROLE_PERSONAS_MAP = Object.freeze({
  admin: ['EMPLOYEE', 'HSE_AUDITOR', 'PROJECT_MANAGER'],
  system_admin: ['EMPLOYEE', 'HSE_AUDITOR', 'PROJECT_MANAGER'],
  hse_manager: ['EMPLOYEE', 'HSE_AUDITOR', 'PROJECT_MANAGER'],
  township_manager: ['EMPLOYEE', 'GRID_LEADER', 'TOWNSHIP_MANAGER'],
  grid_inspector: ['EMPLOYEE', 'GRID_LEADER'],
  manager: ['EMPLOYEE', 'PROJECT_MANAGER'],
  production: ['EMPLOYEE', 'PROJECT_MANAGER'],
  group_admin: ['EMPLOYEE', 'PROJECT_MANAGER'],
});

const DEFAULT_PERSONAS = Object.freeze(['EMPLOYEE']);

/**
 * @param {{ role?: string, user?: { role?: string } } | string} [input]
 * @returns {{ permissions: string[], personas: string[], menus: Array<{ key: string, title: string, path: string }> }}
 */
function resolveMobileCapabilities(input) {
  let role = '';
  if (typeof input === 'string') {
    role = input;
  } else if (input && typeof input === 'object') {
    if (typeof input.role === 'string' && input.role) role = input.role;
    else if (input.user && typeof input.user.role === 'string') role = input.user.role;
  }

  const rolePerms = getPermissionsForRole(role) || [];
  let permissions;
  if (role === 'system_admin' || rolePerms.includes('*')) {
    permissions = [...MOBILE_PERMISSION_CODES];
  } else {
    permissions = MOBILE_PERMISSION_CODES.filter((code) => rolePerms.includes(code));
  }

  const rawPersonas = ROLE_PERSONAS_MAP[role] || DEFAULT_PERSONAS;
  const personas = Array.from(new Set(rawPersonas));

  const menus = MOBILE_MENUS
    .filter((menu) => hasAnyPermission(permissions, menu.permissions))
    .map((menu) => ({ key: menu.key, title: menu.title, path: menu.path }));

  return { permissions, personas, menus };
}

/**
 * @param {string} role
 * @param {string} code
 * @returns {boolean}
 */
function hasMobilePermission(role, code) {
  if (typeof code !== 'string' || !code) return false;
  return resolveMobileCapabilities({ role }).permissions.includes(code);
}

module.exports = {
  resolveMobileCapabilities,
  hasMobilePermission,
};
