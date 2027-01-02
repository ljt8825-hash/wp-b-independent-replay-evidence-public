/**
 * 风险地图真实数据子路由（LINE D）
 *
 * 挂载于 /api/risk-control/map，由 routes/risk-control/main.js 在 GET /:id 之前 use。
 * 本文件只做鉴权 / 参数提取 / 响应包装，业务与 SQL 全在 services/riskMapService.js。
 * 写端点使用真实 requireRole('admin','hse_manager')，操作人只取 req.user，不接受客户端伪造。
 */
const express = require('express');
const router = express.Router();

const { requireRole } = require('../../middleware/auth');
const { success, error } = require('../../middleware/response');
const service = require('../../services/riskMapService');

function respond(res, result) {
  if (!result) return res.json(error(-1, '服务无返回'));
  if (result.error) return res.json(error(result.error.code, result.error.message));
  return res.json(success(result.payload, result.message));
}

function wrap(fn) {
  return async (req, res, next) => {
    try {
      respond(res, await fn(req));
    } catch (e) {
      next(e);
    }
  };
}

/** 当前登录操作人：用户名优先，回退显示名；绝不信任请求体里的 changedBy/operator */
function operatorOf(req) {
  return String(req.user?.username || req.user?.realName || '').trim();
}

// GET /api/risk-control/map/points —— 真实风险点（筛选/统计/分页同源）
router.get(
  '/points',
  wrap((req) => service.getPoints(req.query)),
);

// GET /api/risk-control/map/points/:id —— 真实风险详情 + 坐标变更留痕
router.get(
  '/points/:id',
  wrap((req) => service.getPointDetail(req.params.id)),
);

// POST /api/risk-control/map/points/:id/coordinates —— 显式坐标补录业务入口（含审计）
router.post(
  '/points/:id/coordinates',
  requireRole('admin', 'hse_manager'),
  wrap((req) =>
    service.saveCoordinates(req.params.id, {
      lat: req.body?.lat,
      lng: req.body?.lng,
      changeSummary: req.body?.changeSummary,
      operator: operatorOf(req),
    }),
  ),
);

module.exports = router;
