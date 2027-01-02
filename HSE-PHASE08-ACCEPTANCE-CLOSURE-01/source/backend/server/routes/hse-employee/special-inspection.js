/**
 * 专项检查路由（G 线 · SPECIAL-INSPECTION）
 *
 * ⭐边界：本路由只提供【专项检查只读聚合端点】；全部写操作复用既有
 *   ./inspection-center 契约（POST/PUT/DELETE /inspection-plans|tasks|records ...），
 *   权限/校验/审计由既有路由层保证，此处不重复实现。
 * 挂载于 /api/hse/employee/special-inspection
 */
const express = require('express');
const router = express.Router();

const { requireRole } = require('../../middleware/auth');
const { success, error } = require('../../middleware/response');
const { camelKeys } = require('../../utils/commonResponse');
const specialInspectionService = require('../../services/specialInspectionService');

// GET /special-inspection/overview — 专项检查总览统计（只读）
router.get('/special-inspection/overview', requireRole('admin', 'hse_manager'), async (req, res) => {
  try {
    const r = await specialInspectionService.getSpecialOverview();
    return res.json(success(camelKeys(r)));
  } catch (err) {
    return res.json(error(-1, err.message));
  }
});

// GET /special-inspection/plans/:id — 专项计划详情聚合（只读；非专项类型拒绝）
router.get('/special-inspection/plans/:id', requireRole('admin', 'hse_manager'), async (req, res) => {
  try {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) return res.json(error(-3, '无效的计划 ID'));
    const r = await specialInspectionService.getSpecialPlanDetail(id, req.user);
    if (r.error) return res.json(error(r.error, r.message));
    return res.json(success(camelKeys(r)));
  } catch (err) {
    return res.json(error(-1, err.message));
  }
});

module.exports = router;
