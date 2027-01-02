/**
 * 培训模块（/api/training）子路由 —— 纯绑定（path+method+middleware→controller）
 * 业务已下沉：controllers/trainingController.js（薄 handler）→ services/training*.js（业务+SQL）。
 * 由父路由 routes/training.js 以 router.use('/', require('./training/main')) 挂载，
 * 对外契约 /api/training(...) 逐字节不变。
 *
 * 绑定顺序与拆分前 train/main.js 逐一对齐：
 *   - 导出端点（/records/export、/ledger/personnel-summary/export）必须先于对应 /:id 注册，
 *     避免被参数路由遮蔽；
 *   - 子路由工厂 createTrainingSubRoute 挂载 /ledger、/new-employees、/driver、/taihang，
 *     逻辑与内存态原样复用（trainingShared）。
 */
const express = require('express');
const path = require('path');
const os = require('os');
const fs = require('fs');
const multer = require('multer');
const router = express.Router();

const { uploadDocument } = require('../../middleware/upload');
const { requireRole, getPermissionsForRole } = require('../../middleware/auth');
const { validateBody } = require('../../middleware/validate');
const { createTrainingPlanSchema } = require('../../schemas/training');
const { createTrainingSubRoute } = require('../../services/trainingShared');
const controller = require('../../controllers/trainingController');
const { success, error } = require('../../middleware/response');
const { hasAnyPermission } = require('../../constants/r03Contracts');
const { voidActivityWithOutbox } = require('../../services/activityService');

// 月度培训台账导入专属 multer（与原实现一致：独立临时目录 + 磁盘存储 + 50MB 上限）
const _ledgerTmpDir = path.join(os.tmpdir(), 'hse-training-ledger');
if (!fs.existsSync(_ledgerTmpDir)) fs.mkdirSync(_ledgerTmpDir, { recursive: true });
const ledgerUpload = multer({
  storage: multer.diskStorage({
    destination: (req, file, cb) => cb(null, _ledgerTmpDir),
    filename: (req, file, cb) => cb(
      null,
      `${Date.now()}_${Math.round(Math.random() * 1e6)}${path.extname(file.originalname || '').toLowerCase() || '.xlsx'}`,
    ),
  }),
  limits: { fileSize: 50 * 1024 * 1024 },
});

// ============================================================
// /records
// ============================================================
router.get('/records', controller.listRecords);
router.get('/records/export', requireRole('admin', 'hse_manager'), controller.exportRecords);
router.get('/records/:id', controller.getRecord);
// 参训记录写入：HSE 管理组 + 生产执行（培训执行 / 参训记录）；删除仍限 HSE 管理组
router.post('/records', requireRole('admin', 'hse_manager', 'production'), controller.createRecord);
router.put('/records/:id', requireRole('admin', 'hse_manager', 'production'), controller.updateRecord);
router.delete('/records/:id', requireRole('admin', 'hse_manager'), controller.deleteRecord);

// ============================================================
// FIXUP02 WP-D：PC 管理端最小作废入口（复用同一 Express 权限/事务/Outbox/审计链路）
// 说明：小程序培训作废页面列入上线后迭代；管理端必须有不绕过权限与事务的可用入口。
// ============================================================
router.post('/activities/:id/void', requireRole('admin', 'hse_manager'), async (req, res) => {
  try {
    const db = require('../../config/db').pool;
    const empRes = await db.query(
      `SELECT e.id, e.employee_code, e.name
         FROM public.users u JOIN public.employee e ON e.id = u.employee_id
        WHERE u.id = $1 AND u.is_active = true AND COALESCE(e.is_deleted, false) = false
        LIMIT 1`,
      [req.user.id]
    );
    const emp = empRes.rows && empRes.rows[0];
    if (!emp) {
      return res.status(403).json({ ...error(403, '当前账号未绑定有效员工身份，禁止作废'), errorCode: 'EMPLOYEE_NOT_BOUND' });
    }
    const permissions = getPermissionsForRole(req.user.role);
    if (!hasAnyPermission(permissions, ['hse:mobile:activity:review'])) {
      return res.status(403).json({ ...error(403, '缺少活动审核权限（hse:mobile:activity:review）'), errorCode: 'FORBIDDEN' });
    }
    const body = req.body || {};
    const result = await voidActivityWithOutbox({
      dbPool: db,
      actor: {
        userId: req.user.id, username: req.user.username, role: req.user.role, permissions,
        employeeId: Number(emp.id), employeeCode: emp.employee_code, employeeName: emp.name,
      },
      activityId: req.params.id,
      voidReason: body.voidReason !== undefined ? body.voidReason : body.reason,
    });
    return res.status(200).json(success(result, '作废成功'));
  } catch (err) {
    const status = Number.isInteger(err && err.httpStatus) && err.httpStatus >= 400 && err.httpStatus <= 599 ? err.httpStatus : 500;
    return res.status(status).json({
      ...error(status, status === 500 ? '服务器内部错误' : err.message),
      errorCode: (err && err.errorCode) || 'ACTIVITY_VOID_FAILED',
    });
  }
});

// ============================================================
// 子路由工厂：/ledger、/new-employees、/driver、/taihang（帮带四类培训实体 CRUD）
// ============================================================
createTrainingSubRoute(router, 'ledger', null, 'records');
createTrainingSubRoute(router, 'new-employees', '新员工', 'records');
createTrainingSubRoute(router, 'driver', '驾驶员', 'records');
createTrainingSubRoute(router, 'taihang', '太行', 'records');

// ============================================================
// /ledger（台账相关）
// ============================================================
router.get('/ledger/export', requireRole('admin', 'hse_manager'), controller.exportLedger);
router.get('/ledger/months', controller.getLedgerMonths);
router.get('/ledger/personnel-summary', controller.getPersonnelSummary);
router.get('/ledger/personnel-summary/export', requireRole('admin', 'hse_manager'), controller.exportPersonnelSummary);
router.post('/ledger/monthly-import', requireRole('admin', 'hse_manager'), ledgerUpload.single('file'), controller.importMonthlyLedger);
router.get('/ledger/personnel-summary/:employeeId/records', controller.getPersonnelRecords);
router.get('/ledger/plan-content-options', controller.getPlanContentOptions);
router.get('/ledger/training-type-options', controller.getTrainingTypeOptions);
router.get('/ledger/personnel-summary/:employeeId/untrained', controller.getUntrained);

// ============================================================
// /ledger/signin & /ledger/personnel-summary/batch-*
// ============================================================
router.post('/ledger/signin/recognize', requireRole('admin', 'hse_manager'), controller.recognize);
router.post('/ledger/signin/confirm', requireRole('admin', 'hse_manager'), controller.confirm);
router.post('/ledger/personnel-summary/batch-create', requireRole('admin', 'hse_manager'), controller.batchCreate);
router.post('/ledger/personnel-summary/batch-delete', requireRole('admin', 'hse_manager'), controller.batchDelete);

// ============================================================
// /stats & /stats/enhanced
// ============================================================
router.get('/stats', controller.getStats);
router.get('/stats/enhanced', controller.getStatsEnhanced);

// ============================================================
// /records/:id/attachments & /records/:id/versions
// ============================================================
router.get('/records/:id/attachments', controller.listAttachments);
router.post('/records/:id/attachments', requireRole('admin', 'hse_manager'), uploadDocument.single('file'), controller.uploadAttachment);
router.delete('/records/:id/attachments/:aid', requireRole('admin', 'hse_manager'), controller.deleteAttachment);
router.get('/records/:id/versions', controller.listVersions);

// ============================================================
// /requirements（Sprint5.10）
// ============================================================
router.get('/requirements', controller.listRequirements);
router.get('/requirements/:id', controller.getRequirement);
router.post('/requirements', requireRole('admin', 'hse_manager'), controller.createRequirement);
router.put('/requirements/:id', requireRole('admin', 'hse_manager'), controller.updateRequirement);
router.delete('/requirements/:id', requireRole('admin', 'hse_manager'), controller.deleteRequirement);

// ============================================================
// /plans（含 /plans/:id/execute）
// ============================================================
// 培训计划管理（读取）属 HSE 管理组职责：仅 admin / hse_manager。
// production 保留其培训记录执行/维护能力（见 /records 与各子台账），此处不授予计划管理读取。
const TRAINING_PLAN_READER = requireRole('admin', 'hse_manager');
router.get('/plans', TRAINING_PLAN_READER, controller.listPlans);
router.get('/plans/:id', TRAINING_PLAN_READER, controller.getPlan);
// HSE-P1-BUSINESS-WRITE-VALIDATION-CLOSURE-01：必填字段校验在任何 DB 写入之前完成（400）
// 角色授权以 B 线统一口径为准（admin / hse_manager），不使用 safety_manager。
router.post('/plans', requireRole('admin', 'hse_manager'), validateBody(createTrainingPlanSchema), controller.createPlan);
router.put('/plans/:id', requireRole('admin', 'hse_manager'), controller.updatePlan);
router.delete('/plans/:id', requireRole('admin', 'hse_manager'), controller.deletePlan);
router.post('/plans/:id/execute', requireRole('admin', 'hse_manager'), controller.executePlan);

// ============================================================
// /reminders/* & /analysis/enhanced
// ============================================================
router.get('/reminders/expiry', controller.getExpiryReminders);
router.get('/reminders/new-employee', controller.getNewEmployeeReminders);
router.get('/analysis/enhanced', controller.getAnalysisEnhanced);

// ============================================================
// 未匹配 → 404（保护层：避免上方带参路由误吞后无处返回）
// ============================================================
router.use((req, res) => res.status(404).json({ code: -1, success: false, message: '接口不存在', data: null }));

module.exports = router;