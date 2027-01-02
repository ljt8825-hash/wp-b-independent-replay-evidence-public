/**
 * 领导视角统一看板路由 —— 纯聚合入口（不再承载业务 handler）
 * 业务已按三层下沉至 services/leaderDashboardService.js + controllers/leaderDashboardController.js。
 * 全部端点只读，权限：admin / hse_manager / group_admin（公司管理层只读）。
 */
const express = require('express');
const router = express.Router();
const { requireRole } = require('../middleware/auth');
const ctl = require('../controllers/leaderDashboardController');

router.get('/centers', requireRole('admin', 'hse_manager', 'group_admin'), ctl.centers);
router.get('/centers/:id/towns', requireRole('admin', 'hse_manager', 'group_admin'), ctl.townsByCenter);
router.get('/centers/:centerId/towns/:townId/trend', requireRole('admin', 'hse_manager', 'group_admin'), ctl.townTrend);
router.get('/towns/:id/roles', requireRole('admin', 'hse_manager', 'group_admin'), ctl.rolesByTown);
router.get('/towns/:id/managers', requireRole('admin', 'hse_manager', 'group_admin'), ctl.townManagers);
router.get('/managers/:employeeId/overview', requireRole('admin', 'hse_manager', 'group_admin'), ctl.managerOverview);
router.get('/managers/:employeeId/month-detail', requireRole('admin', 'hse_manager', 'group_admin'), ctl.managerMonthDetail);
router.get('/employees/:id', requireRole('admin', 'hse_manager', 'group_admin'), ctl.employeeDetail);
router.get('/dim-records', requireRole('admin', 'hse_manager', 'group_admin'), ctl.dimRecords);

module.exports = router;
