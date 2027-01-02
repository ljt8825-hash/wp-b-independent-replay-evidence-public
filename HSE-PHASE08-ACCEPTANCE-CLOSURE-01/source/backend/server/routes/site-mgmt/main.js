/**
 * 现场管理子路由 —— 纯绑定（不承载业务）
 * 业务在 services/siteMgmtService.js，薄 handler 在 controllers/siteMgmtController.js，
 * 本文件仅按与原 routes/site-mgmt.js 一致的注册顺序做 方法+路径+中间件 → controller 绑定。
 *
 * 数据范围/权限中间件（requirePermission / requireRole）留在本层绑定，不搬进 service；
 * service 内的 resolveGridScope / buildScopeSqlCondition / deriveGridIdForEmployee / SCOPE
 * 属纯计算业务，不触碰 res，故留在 service。
 *
 * 顺序约束（务必保持）：
 *  - 固定路径（/driver-assessments/renumber、/grid-areas/filter-options、/grid-records/filter-options、
 *    /grid-records/all）定义在对应 /:id 之前，避免参数路由遮蔽固定路径；
 *  - grid-areas 系列原实现未挂 requirePermission（与原文件一致）；GET 列表/详情/筛选
 *    在 service 层按 resolveGridScope 收敛组织范围，grid-records 系列挂 requirePermission；
 *  - grid-records/all 为固定路径，注册在 DELETE /grid-records 之后（路径段数不同，不会被遮蔽）。
 */
const express = require('express');
const router = express.Router();

const { requirePermission, requireRole } = require('../../middleware/auth');
const ctl = require('../../controllers/siteMgmtController');

// ---- 三违管理（遗留内存实现，已安全废弃） ----
// 正式三违页使用 /api/violations（violation_records 真表 + 行级范围 + 身份链）。
// 此处原 GET/POST/PUT/DELETE 为纯内存假数据，且 GET 长期无功能权限码/组织范围，
// 任意登录用户可读写；为避免继续被误用，统一返回 410 Gone 并指明正式端点。
function deprecatedLegacyViolations(req, res) {
  return res.status(410).json({
    success: false,
    code: 410,
    message: '该接口为遗留内存实现，已废弃；请使用正式三违接口 /api/violations',
  });
}
router.get('/violations', deprecatedLegacyViolations);
router.get('/violations/:id', deprecatedLegacyViolations);
router.post('/violations', deprecatedLegacyViolations);
router.put('/violations/:id', deprecatedLegacyViolations);
router.delete('/violations/:id', deprecatedLegacyViolations);

// ---- 消防设施管理 ----
router.get('/fire-equipment', ctl.fireEquipmentList);
router.get('/fire-equipment/:id', ctl.fireEquipmentDetail);
router.post('/fire-equipment', requirePermission('hse:site:fire:create'), ctl.fireEquipmentCreate);
router.put('/fire-equipment/:id', requirePermission('hse:site:fire:update'), ctl.fireEquipmentUpdate);
router.delete('/fire-equipment/:id', requirePermission('hse:site:fire:delete'), ctl.fireEquipmentDelete);

// ---- 交通安全评估档案（固定路径 /renumber 定义于 CRUD 之后；无同名参数化 POST，故不被遮蔽，与原注册顺序一致） ----
router.get('/driver-assessments', ctl.driverAssessmentList);
router.get('/driver-assessments/:id', ctl.driverAssessmentDetail);
router.post('/driver-assessments', requirePermission('hse:site:driver-assessment:create'), ctl.driverAssessmentCreate);
router.put('/driver-assessments/:id', requirePermission('hse:site:driver-assessment:update'), ctl.driverAssessmentUpdate);
router.delete('/driver-assessments/:id', requirePermission('hse:site:driver-assessment:delete'), ctl.driverAssessmentDelete);
// 重编号属更新类操作，单独校验 update 权限（不与 create/delete 互相替代）
router.post('/driver-assessments/renumber', requirePermission('hse:site:driver-assessment:update'), ctl.driverAssessmentRenumber);

// ---- 驾驶员违章记录 ----
router.get('/driver-violations', ctl.driverViolationList);
router.get('/driver-violations/:id', ctl.driverViolationDetail);
router.post('/driver-violations', requirePermission('hse:site:driver-violation:create'), ctl.driverViolationCreate);
router.put('/driver-violations/:id', requirePermission('hse:site:driver-violation:update'), ctl.driverViolationUpdate);
router.delete('/driver-violations/:id', requirePermission('hse:site:driver-violation:delete'), ctl.driverViolationDelete);

// ---- 三违扣分记录 ----
router.get('/driver-three-violations', ctl.driverThreeViolationList);
router.get('/driver-three-violations/:id', ctl.driverThreeViolationDetail);
router.post('/driver-three-violations', requirePermission('hse:site:driver-three-violation:create'), ctl.driverThreeViolationCreate);
router.put('/driver-three-violations/:id', requirePermission('hse:site:driver-three-violation:update'), ctl.driverThreeViolationUpdate);
router.delete('/driver-three-violations/:id', requirePermission('hse:site:driver-three-violation:delete'), ctl.driverThreeViolationDelete);

// ---- 驾驶员月度考核 ----
router.get('/driver-monthly', ctl.driverMonthlyList);
router.get('/driver-monthly/:id', ctl.driverMonthlyDetail);
router.post('/driver-monthly', requirePermission('hse:site:driver-monthly:create'), ctl.driverMonthlyCreate);
router.put('/driver-monthly/:id', requirePermission('hse:site:driver-monthly:update'), ctl.driverMonthlyUpdate);
router.delete('/driver-monthly/:id', requirePermission('hse:site:driver-monthly:delete'), ctl.driverMonthlyDelete);

// ---- 网格管理（GET 无功能权限码，范围由 service 的 resolveGridScope 按登录角色收敛；写接口挂权限码） ----
router.get('/grid-areas', ctl.gridAreaList);
router.get('/grid-areas/filter-options', ctl.gridAreaFilterOptions);
router.get('/grid-areas/:id', ctl.gridAreaDetail);
router.post('/grid-areas', requirePermission('hse:site:grid-area:create'), ctl.gridAreaCreate);
router.put('/grid-areas/:id', requirePermission('hse:site:grid-area:update'), ctl.gridAreaUpdate);
router.delete('/grid-areas/:id', requirePermission('hse:site:grid-area:delete'), ctl.gridAreaDelete);

// ---- 网格长巡查台账（requirePermission 功能权限门禁；固定路径先于参数化：filter-options 在无 GET :id 前注册，all 在 DELETE 批量后） ----
router.get('/grid-records', requirePermission('hse:site:grid:view'), ctl.gridRecordList);
router.get('/grid-records/filter-options', requirePermission('hse:site:grid:view'), ctl.gridRecordFilterOptions);
router.get('/grid-records/:id', requirePermission('hse:site:grid:view'), ctl.gridRecordDetail);
router.put('/grid-records/:id', requirePermission('hse:site:grid:update'), ctl.gridRecordUpdate);
router.post('/grid-records', requirePermission('hse:site:grid:create'), ctl.gridRecordCreate);
router.delete('/grid-records', requirePermission('hse:site:grid:delete'), ctl.gridRecordDelete);
// 固定路径 /grid-records/all（路径段数不同，不会被 DELETE /grid-records 遮蔽）
router.delete(
  '/grid-records/all',
  requirePermission('hse:site:grid:purge'),
  requireRole('system_admin', 'admin'),
  ctl.gridRecordPurge
);

// ---- 统计 ----
router.get('/stats', ctl.siteStats);

module.exports = router;