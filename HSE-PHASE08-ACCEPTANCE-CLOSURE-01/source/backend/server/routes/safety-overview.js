/**
 * 安全总览聚合路由（HSE-SAFETY-OVERVIEW-REAL-IMPLEMENTATION-01）
 * 挂载点：/api/hse/safety-overview
 *
 * 权限口径（HSE-DESKTOP-OVERALL-BLOCKER-CLOSURE-01 / WP-02+WP-04 整合修正）：
 *   本接口为只读公司级聚合，授权口径以 ROLE_PERMISSIONS_MAP 的 `hse:overview:view` 为准，
 *   与前端页面 authority（admin / hse_manager / group_admin / township_manager / viewer）一致。
 *   此前使用角色白名单导致 township_manager / viewer 登录后在首页被 403，属前后端授权不一致，
 *   这里改为权限码校验（admin / hse_manager / group_admin / township_manager / viewer 均持有该码）。
 *   未知角色无该权限码 → 403（fail-closed）。不涉及任何写操作。
 */
const express = require('express');
const router = express.Router();
const { requirePermission } = require('../middleware/auth');
const ctl = require('../controllers/safetyOverviewController');

router.get('/summary', requirePermission('hse:overview:view'), ctl.summary);

module.exports = router;
