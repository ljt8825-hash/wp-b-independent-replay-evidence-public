/**
 * 事故管理子路由 —— 纯绑定（不承载业务）
 * 业务在 services/accidentService.js，薄 handler 在 controllers/accidentController.js，
 * 本文件仅按与原 routes/accidents.js 一致的注册顺序做 方法+路径+中间件 → controller 绑定。
 *
 * 注意：原文件将「参数路由 /:id」放在各固定路径之后，此处保持相同顺序，避免参数路由遮蔽固定路径。
 */
const express = require('express');
const router = express.Router();

const { requireRole } = require('../../middleware/auth');
const { validateBody } = require('../../middleware/validate');
const { uploadDocument } = require('../../middleware/upload');
const { createAccidentSchema, updateAccidentSchema } = require('../../schemas/accidents');
const { error } = require('../../middleware/response');
const accidentService = require('../../services/accidentService');
const ctl = require('../../controllers/accidentController');

// FINAL-FIX-01：结构未授权时，所有事故业务写入口统一 503 SCHEMA_NOT_READY。
// 写方法含 POST / PUT / PATCH / DELETE；GET/HEAD/OPTIONS 为安全读取，不受影响。
// 结构探测本身异常时同样 fail-closed（503），不得未探测就进入 controller 产生部分写入。
const ACCIDENT_WRITE_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

router.use(async (req, res, next) => {
  if (!ACCIDENT_WRITE_METHODS.has(req.method)) return next();
  try {
    const gate = await accidentService.requireSchema();
    if (gate) {
      return res.status(503).json(error('SCHEMA_NOT_READY', gate.message || '数据库结构未就绪', {
        missingTables: gate.missingTables || [],
        missingColumns: gate.missingColumns || [],
      }));
    }
    return next();
  } catch (err) {
    // 探测失败 = 结构可信性未知，按未就绪处理，禁止继续写入
    return res.status(503).json(error('SCHEMA_NOT_READY', '数据库结构探测失败，已拒绝写入（fail-closed）', {
      missingTables: [],
      missingColumns: [],
      reason: 'SCHEMA_PROBE_FAILED',
    }));
  }
});

// ---- 统计 & 列表（固定路径优先于 :id） ----
// 读取权限与事故模块业务边界一致：仅 admin / hse_manager（production、viewer 403）
const ACCIDENT_READER = requireRole('admin', 'hse_manager');
router.get('/stats/all', ACCIDENT_READER, ctl.statsAll);
router.get('/stats/yearly', ACCIDENT_READER, ctl.statsYearly);
router.get('/unsettled', ACCIDENT_READER, ctl.unsettled);
router.get('/stats', ACCIDENT_READER, ctl.statsLegacy);
router.get('/export', requireRole('admin', 'hse_manager'), ctl.exportCsv);
router.get('/', ACCIDENT_READER, ctl.list);
router.get('/teams', ACCIDENT_READER, ctl.teams);
router.get('/personnel-search', ACCIDENT_READER, ctl.personnelSearch);
router.get('/suggest-team', ACCIDENT_READER, ctl.suggestTeam);
router.get('/category-nature', ACCIDENT_READER, ctl.categoryNature);
router.get('/suggest-party', ACCIDENT_READER, ctl.suggestParty);

// ---- CRUD ----
router.get('/:id', ACCIDENT_READER, ctl.detail);
router.post('/', requireRole('admin', 'hse_manager'), validateBody(createAccidentSchema), ctl.create);
router.put('/:id', requireRole('admin', 'hse_manager'), validateBody(updateAccidentSchema), ctl.update);
router.delete('/:id', requireRole('admin', 'hse_manager'), ctl.remove);

// ---- A03/A04 整改措施 + 验证 + 结案 ----
router.get('/:id/rectifications', ACCIDENT_READER, ctl.rectifications);
router.post('/:id/rectifications', requireRole('admin', 'hse_manager'), ctl.createRectification);
router.put('/:id/rectifications/:rid', requireRole('admin', 'hse_manager'), ctl.updateRectification);
router.delete('/:id/rectifications/:rid', requireRole('admin', 'hse_manager'), ctl.deleteRectification);
router.post('/:id/rectifications/:rid/submit', requireRole('admin', 'hse_manager'), ctl.submitRectification);
router.post('/:id/rectifications/:rid/verify', requireRole('admin', 'hse_manager'), ctl.verifyRectification);
// ---- 调查记录维护（B线事故闭环02；结构化台账 accident_investigations）----
router.get('/:id/investigations', ACCIDENT_READER, ctl.listInvestigations);
router.post('/:id/investigations', requireRole('admin', 'hse_manager'), ctl.createInvestigation);
router.put('/:id/investigations/:iid', requireRole('admin', 'hse_manager'), ctl.updateInvestigationRecord);
router.delete('/:id/investigations/:iid', requireRole('admin', 'hse_manager'), ctl.deleteInvestigationRecord);
router.put('/:id/investigation', requireRole('admin', 'hse_manager'), ctl.updateInvestigation);
router.post('/:id/close', requireRole('admin', 'hse_manager'), ctl.closeAccident);

// ---- 附件 & 版本（两条段路径，不受 /:id 单段遮蔽） ----
router.get('/:id/attachments', ACCIDENT_READER, ctl.attachments);
router.post('/:id/attachments', requireRole('admin', 'hse_manager'), uploadDocument.single('file'), ctl.uploadAttachment);
router.delete('/:id/attachments/:aid', requireRole('admin', 'hse_manager'), ctl.deleteAttachment);
router.get('/:id/versions', ACCIDENT_READER, ctl.versions);

module.exports = router;