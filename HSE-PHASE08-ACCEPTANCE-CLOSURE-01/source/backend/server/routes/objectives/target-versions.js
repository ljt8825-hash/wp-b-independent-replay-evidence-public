/**
 * 目标责任书版本管理子路由 —— 纯绑定层（OBJECTIVES-TARGET-DATA-ENABLE-01）
 * 挂载点：/api/objectives/target-versions（由 routes/objectives/main.js 在 goals
 * 通配 /:id 之前挂载，固定路径不受通配吞并影响）。
 * 读取端点公开只读（与 /api/hse/assessment-analysis 只读口径一致）；
 * 写入端点 requireRole('admin','hse_manager')（与既有 objectives 写端点权限一致，
 * 属既有 ALL_ROLES 集合，生产路由层放行口径不变）。
 */
const express = require('express');
const router = express.Router();
const { requireRole } = require('../../middleware/auth');
const ctl = require('../../controllers/targetVersionController');

// ---- 读取（只读） ----
router.get('/', ctl.versionList);
router.get('/stats', ctl.versionStats);
router.get('/catalog', ctl.indicatorCatalog);
router.get('/org-options', ctl.orgOptions);
router.get('/:id', ctl.versionDetail);

// ---- 写入（角色限制，与既有 objectives 写端点一致） ----
router.post('/', requireRole('admin', 'hse_manager'), ctl.versionCreate);
router.put('/:id', requireRole('admin', 'hse_manager'), ctl.versionUpdate);
router.put('/:id/indicators', requireRole('admin', 'hse_manager'), ctl.versionSaveIndicators);
router.put('/:id/activate', requireRole('admin', 'hse_manager'), ctl.versionActivate);
router.put('/:id/archive', requireRole('admin', 'hse_manager'), ctl.versionArchive);
router.put('/:id/void', requireRole('admin', 'hse_manager'), ctl.versionVoid);
router.delete('/:id', requireRole('admin', 'hse_manager'), ctl.versionDelete);

module.exports = router;
