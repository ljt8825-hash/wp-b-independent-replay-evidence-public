/**
 * 隐患排查治理（/api/hazards）—— 子路由绑定层
 * 仅绑定路径 → 方法 → 中间件 → controller 函数，严格按原 routes/hazards.js 的端点注册顺序。
 * 权限（requirePermission）与文件上传（uploadDocument.single）在此层绑定。
 *
 * 关键顺序约束（与原文件一致，不可调整）：
 *  - /stats、/export 必须注册在 /:id 之前，避免被参数路由遮蔽。
 *  - /:id/related-risk 注册在 /export 之前（两者无冲突，保持原序）。
 *
 * HSE-DESKTOP-LEGACY-HAZARD-READ-PERMISSION-CLOSURE-01（WP-01/WP-02）：
 *   旧隐患域全部只读接口补齐后端权限码校验（全局 JWT 只证明已登录，不代表拥有隐患读取权限）：
 *   - 普通读取（列表/详情/关联风险/附件/版本/提醒）：hse:hazard:view
 *   - 统计与分析（stats / analysis/*）：hse:hazard:statistics:view（与普通读取分开判断）
 *   - 导出（export）：hse:hazard:export（独立导出权限，不复用 hazards:view）
 *   - 静态规则（rules/*）：hse:hazard:view（同属旧隐患域只读数据）
 *   行级数据范围仍由 services/hazardScope.js 在 service 层强制（production 本单位），
 *   路由层权限码不替代、也不放宽行级范围。
 */
const express = require('express');
const router = express.Router();
const { requirePermission } = require('../../middleware/auth');
const { uploadDocument } = require('../../middleware/upload');
const { validateBody } = require('../../middleware/validate');
const { createHazardSchema } = require('../../schemas/hazards');
const ctl = require('../../controllers/hazardController');

// 只读权限中间件（复用同一实例；requirePermission 无状态）
const requireHazardView = requirePermission('hse:hazard:view');
const requireHazardStatisticsView = requirePermission('hse:hazard:statistics:view');
const requireHazardExport = requirePermission('hse:hazard:export');

// 1-2. 列表 + 统计
router.get('/', requireHazardView, ctl.list);
router.get('/stats', requireHazardStatisticsView, ctl.stats);

// 3. 关联风险点（/export 之前注册，保持原序）
router.get('/:id/related-risk', requireHazardView, ctl.relatedRisk);

// W4：隐患管理追溯来源现场检查记录（只读，行级范围沿用隐患域）
const inspectionHazardBridge = require('../../services/inspectionHazardBridgeService');
const { success, error } = require('../../middleware/response');
router.get('/:id/inspection-source', requireHazardView, async (req, res, next) => {
  try {
    const result = await inspectionHazardBridge.getInspectionSource(Number(req.params.id), req.user);
    if (!result.ok) {
      return res.status(result.httpStatus || 400).json(error(result.code, result.message));
    }
    return res.json(success(result.data, '查询成功'));
  } catch (e) {
    return next(e);
  }
});

// 4. 导出 CSV
router.get('/export', requireHazardExport, ctl.exportCsv);

// 5-8. 单条 CRUD
router.get('/:id', requireHazardView, ctl.detail);
// HSE-P1-BUSINESS-WRITE-VALIDATION-CLOSURE-01：必填字段校验在任何 DB 写入之前完成（400）
router.post('/', requirePermission('hse:hazard:create'), validateBody(createHazardSchema), ctl.create);
router.put('/:id', requirePermission('hse:hazard:update'), ctl.update);
router.delete('/:id', requirePermission('hse:hazard:delete'), ctl.remove);

// 9-12. 治理闭环
router.put('/:id/rectify', requirePermission('hse:hazard:update'), ctl.rectify);
router.put('/:id/submit-review', requirePermission('hse:hazard:update'), ctl.submitReview);
// FIX-09：复查与正式关闭改用专用高危权限码，与普通编辑（hse:hazard:update）权限分离。
router.put('/:id/review', requirePermission('hse:hazard:review'), ctl.review);
router.put('/:id/close', requirePermission('hse:hazard:close'), ctl.close);

// 13-16. 提醒 + 分析
// 提醒暴露隐患记录本身（与列表同等敏感度）→ 隐患读取权限；分析与统计口径一致 → 统计读取权限。
router.get('/reminders/high-risk', requireHazardView, ctl.remindersHighRisk);
router.get('/reminders/overdue', requireHazardView, ctl.remindersOverdue);
router.get('/analysis/repeated', requireHazardStatisticsView, ctl.analysisRepeated);
router.get('/analysis/responsible-overdue', requireHazardStatisticsView, ctl.analysisResponsibleOverdue);

// 17-20. 附件 + 版本
router.get('/:id/attachments', requireHazardView, ctl.attachments);
router.post('/:id/attachments', requirePermission('hse:hazard:create'), uploadDocument.single('file'), ctl.uploadAttachment);
router.delete('/:id/attachments/:aid', requirePermission('hse:hazard:delete'), ctl.deleteAttachment);
router.get('/:id/versions', requireHazardView, ctl.versions);

// 21-27. 规则（levels/status-flow/sources/categories/expiry/responsibility-matrix/all）
// 静态规则属旧隐患域只读数据，与普通隐患读取同一权限码（不额外放宽给无隐患读取权限的角色）
router.get('/rules/levels', requireHazardView, ctl.rulesLevels);
router.get('/rules/status-flow', requireHazardView, ctl.rulesStatusFlow);
router.get('/rules/sources', requireHazardView, ctl.rulesSources);
router.get('/rules/categories', requireHazardView, ctl.rulesCategories);
router.get('/rules/expiry', requireHazardView, ctl.rulesExpiry);
router.get('/rules/responsibility-matrix', requireHazardView, ctl.rulesResponsibilityMatrix);
router.get('/rules/all', requireHazardView, ctl.rulesAll);

module.exports = router;