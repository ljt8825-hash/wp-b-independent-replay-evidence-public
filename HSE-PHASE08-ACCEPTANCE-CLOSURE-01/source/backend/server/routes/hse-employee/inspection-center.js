/**
 * HSE 检查管理中心 (inspection_plan / inspection_task / inspection_record / hazard_record / 检查模板 表)
 * —— 纯绑定路由
 * 业务已下沉：controllers/hse-inspection-center.js（薄 handler）→ services/inspectionCenterService.js（业务+SQL）
 * 对外路由契约逐字节不变，由父路由 router.use('/', this) 挂载，最终契约 /api/hse/employee/inspection-*(...) / hazard-records(...) / checklist-*(...)
 */
const express = require('express');
const router = express.Router();

const { requireRole, requirePermission } = require('../../middleware/auth');
const {
  applyProductionScope,
  requireOwnInspectionTask,
  requireOwnRectificationHazard,
  bindRecordEmployee,
} = require('../../middleware/inspectionScope');
const {
  listInspectionPlans,
  getInspectionPlanStats,
  getInspectionPlan,
  createInspectionPlan,
  updateInspectionPlan,
  deleteInspectionPlan,
  generateInspectionTasks,
  batchGenerateInspectionTasks,
  listInspectionTasks,
  getInspectionTaskStats,
  getInspectionTask,
  listInspectionTasksByAssignee,
  createInspectionTask,
  updateInspectionTask,
  startInspectionTask,
  completeInspectionTask,
  approveInspectionTask,
  deleteInspectionTask,
  listInspectionRecords,
  getInspectionRecordStats,
  getInspectionRecord,
  listInspectionRecordsByTask,
  listInspectionRecordsByEmployee,
  createInspectionRecord,
  updateInspectionRecord,
  deleteInspectionRecord,
  batchCreateInspectionRecords,
  listHazardRecords,
  getHazardRecordStats,
  listOpenHazardRecords,
  listOverdueHazardRecords,
  listHazardRecordsByTask,
  listHazardRecordsByResponsible,
  getHazardRecord,
  createHazardRecord,
  updateHazardRecord,
  assignHazardRecord,
  completeHazardRecord,
  reviewHazardRecord,
  closeHazardRecord,
  deleteHazardRecord,
  listChecklistTemplates,
  getChecklistTemplate,
  createChecklistTemplate,
  updateChecklistTemplate,
  deleteChecklistTemplate,
  applyChecklistTemplate,
  listChecklistItemsByTemplate,
  createChecklistItem,
  updateChecklistItem,
  deleteChecklistItem,
  batchCreateChecklistItems,
  listHazardRecordsBySource,
  createHazardRecordFromInspection,
  confirmHazardRecord,
} = require('../../controllers/hse-inspection-center');

// ============================================================
// 一、inspection_plan — 检查计划
// ============================================================

// GET /inspection-plans
router.get('/inspection-plans', requireRole('admin', 'hse_manager'), listInspectionPlans);

// GET /inspection-plans/stats
router.get('/inspection-plans/stats', requireRole('admin', 'hse_manager'), getInspectionPlanStats);

// GET /inspection-plans/:id
router.get('/inspection-plans/:id', requireRole('admin', 'hse_manager'), getInspectionPlan);

// POST /inspection-plans
router.post('/inspection-plans', requireRole('admin', 'hse_manager'), requirePermission('hse:personnel:create'), createInspectionPlan);

// PUT /inspection-plans/:id
router.put('/inspection-plans/:id', requireRole('admin', 'hse_manager'), requirePermission('hse:personnel:update'), updateInspectionPlan);

// DELETE /inspection-plans/:id
router.delete('/inspection-plans/:id', requireRole('admin', 'hse_manager'), requirePermission('hse:personnel:delete'), deleteInspectionPlan);

// POST /inspection-plans/:id/generate-tasks — 生成检查任务
router.post('/inspection-plans/:id/generate-tasks', requireRole('admin', 'hse_manager'), requirePermission('hse:personnel:create'), generateInspectionTasks);

// POST /inspection-plans/batch-generate
router.post('/inspection-plans/batch-generate', requireRole('admin', 'hse_manager'), requirePermission('hse:personnel:create'), batchGenerateInspectionTasks);

// ============================================================
// 二、inspection_task — 检查任务
// ============================================================

// GET /inspection-tasks（production：仅本人 assignee，客户端传入他人 assignee 被忽略）
router.get('/inspection-tasks', requireRole('admin', 'hse_manager', 'production'), applyProductionScope, listInspectionTasks);

// GET /inspection-tasks/stats
router.get('/inspection-tasks/stats', requireRole('admin', 'hse_manager', 'production'), applyProductionScope, getInspectionTaskStats);

// GET /inspection-tasks/:id（production：非本人任务 403）
router.get('/inspection-tasks/:id', requireRole('admin', 'hse_manager', 'production'), applyProductionScope, requireOwnInspectionTask((req) => req.params.id), getInspectionTask);

// GET /inspection-tasks/assignee/:employeeId
router.get('/inspection-tasks/assignee/:employeeId', requireRole('admin', 'hse_manager'), listInspectionTasksByAssignee);

// POST /inspection-tasks
router.post('/inspection-tasks', requireRole('admin', 'hse_manager'), requirePermission('hse:personnel:create'), createInspectionTask);

// PUT /inspection-tasks/:id
router.put('/inspection-tasks/:id', requireRole('admin', 'hse_manager'), requirePermission('hse:personnel:update'), updateInspectionTask);

// PUT /inspection-tasks/:id/start（production：仅本人任务；专用权限码，不授予 personnel 权限）
router.put('/inspection-tasks/:id/start', requireRole('admin', 'production'), requirePermission('hse:inspection:task:execute'), applyProductionScope, requireOwnInspectionTask((req) => req.params.id), startInspectionTask);

// PUT /inspection-tasks/:id/complete
router.put('/inspection-tasks/:id/complete', requireRole('admin', 'production'), requirePermission('hse:inspection:task:execute'), applyProductionScope, requireOwnInspectionTask((req) => req.params.id), completeInspectionTask);

// PUT /inspection-tasks/:id/approve
router.put('/inspection-tasks/:id/approve', requireRole('admin', 'hse_manager'), requirePermission('hse:personnel:update'), approveInspectionTask);

// DELETE /inspection-tasks/:id
router.delete('/inspection-tasks/:id', requireRole('admin', 'hse_manager'), requirePermission('hse:personnel:delete'), deleteInspectionTask);

// ============================================================
// 三、inspection_record — 检查记录
// ============================================================

// GET /inspection-records（production：仅本人 employee_id 记录）
router.get('/inspection-records', requireRole('admin', 'hse_manager', 'production'), applyProductionScope, listInspectionRecords);

// GET /inspection-records/stats
router.get('/inspection-records/stats', requireRole('admin', 'hse_manager'), getInspectionRecordStats);

// GET /inspection-records/:id
router.get('/inspection-records/:id', requireRole('admin', 'hse_manager'), getInspectionRecord);

// GET /inspection-records/task/:taskId（production：非本人任务 403）
router.get('/inspection-records/task/:taskId', requireRole('admin', 'hse_manager', 'production'), applyProductionScope, requireOwnInspectionTask((req) => req.params.taskId), listInspectionRecordsByTask);

// GET /inspection-records/employee/:employeeId
router.get('/inspection-records/employee/:employeeId', requireRole('admin', 'hse_manager'), listInspectionRecordsByEmployee);

// POST /inspection-records（production：任务须为本人 + employee_id 强制本人；专用权限码）
// 生产执行边界（MAINLINE-01-FIX-01）：现场检查记录仅由 production 按本人/本单位范围录入，
// 或 admin 按系统管理授权录入；hse_manager 负责监督/协调/检查/复核，不得替代生产单位录入执行记录。
router.post('/inspection-records', requireRole('admin', 'production'), requirePermission('hse:inspection:record:create'), applyProductionScope, requireOwnInspectionTask((req) => (req.body || {}).task_id), bindRecordEmployee, createInspectionRecord);

// PUT /inspection-records/:id
router.put('/inspection-records/:id', requireRole('admin', 'hse_manager'), requirePermission('hse:personnel:update'), updateInspectionRecord);

// DELETE /inspection-records/:id
router.delete('/inspection-records/:id', requireRole('admin', 'hse_manager'), requirePermission('hse:personnel:delete'), deleteInspectionRecord);

// POST /inspection-records/batch-create
// 批量录入同属现场执行记录写入，hse_manager 不得批量替代生产单位录入；仅保留 admin 管理授权。
router.post('/inspection-records/batch-create', requireRole('admin'), requirePermission('hse:personnel:create'), batchCreateInspectionRecords);

// ============================================================
// 四、hazard_record — 隐患记录
// ============================================================

// GET /hazard-records
router.get('/hazard-records', requireRole('admin', 'hse_manager'), listHazardRecords);

// GET /hazard-records/stats
router.get('/hazard-records/stats', requireRole('admin', 'hse_manager'), getHazardRecordStats);

// GET /hazard-records/open（必须在 /:id 之前）
router.get('/hazard-records/open', requireRole('admin', 'hse_manager'), listOpenHazardRecords);

// GET /hazard-records/overdue（必须在 /:id 之前）
router.get('/hazard-records/overdue', requireRole('admin', 'hse_manager'), listOverdueHazardRecords);

// GET /hazard-records/task/:taskId（必须在 /:id 之前）
// USABILITY-03-FIX-01：production 可读取本人检查任务下「本人负责」的隐患；
// 任务归属由 requireOwnInspectionTask 校验，行级范围由 service 按 responsible_id 过滤。
router.get('/hazard-records/task/:taskId',
  requireRole('admin', 'hse_manager', 'production'),
  applyProductionScope,
  requireOwnInspectionTask((req) => req.params.taskId),
  listHazardRecordsByTask);

// GET /hazard-records/responsible/:employeeId（必须在 /:id 之前）
router.get('/hazard-records/responsible/:employeeId', requireRole('admin', 'hse_manager'), listHazardRecordsByResponsible);

// GET /hazard-records/:id
router.get('/hazard-records/:id', requireRole('admin', 'hse_manager'), getHazardRecord);

// ============================================================
// W4：检查隐患 → 统一隐患管理（正式 hazards + hazardService 状态机）桥接
// 关联落库（迁移后走 hazard_record_id/inspection_record_id 列；
// 未迁移时走 hazards.hazard_source='inspection_record:<id>' 持久标记）。
// 仅建立关联/创建 discovered 正式隐患，后续状态一律走正式状态机。
// ============================================================
const inspectionHazardBridge = require('../../services/inspectionHazardBridgeService');
const { success, error } = require('../../middleware/response');

// GET /hazard-records/:id/formal-hazard — 查看是否已同步正式隐患及处理状态
router.get('/hazard-records/:id/formal-hazard',
  requireRole('admin', 'hse_manager'),
  async (req, res, next) => {
    try {
      const result = await inspectionHazardBridge.getFormalHazard(Number(req.params.id), req.user);
      if (!result.ok) {
        return res.status(result.httpStatus || 400).json(error(result.code, result.message));
      }
      return res.json(success(result.data, '查询成功'));
    } catch (e) {
      return next(e);
    }
  });

// POST /hazard-records/:id/formal-hazard — 同步为正式隐患（幂等，禁止重复创建）
router.post('/hazard-records/:id/formal-hazard',
  requireRole('admin', 'hse_manager'),
  async (req, res, next) => {
    try {
      const result = await inspectionHazardBridge.linkFormalHazard(Number(req.params.id), req);
      if (!result.ok) {
        return res.status(result.httpStatus || 400).json(error(result.code, result.message));
      }
      return res.json({
        ...success(result.data, result.message),
        alreadyLinked: result.alreadyLinked,
      });
    } catch (e) {
      return next(e);
    }
  });

// POST /hazard-records
router.post('/hazard-records', requireRole('admin', 'hse_manager'), requirePermission('hse:personnel:create'), createHazardRecord);

// PUT /hazard-records/:id
router.put('/hazard-records/:id', requireRole('admin', 'hse_manager'), requirePermission('hse:personnel:update'), updateHazardRecord);

// PUT /hazard-records/:id/assign
router.put('/hazard-records/:id/assign', requireRole('admin', 'hse_manager'), requirePermission('hse:personnel:update'), assignHazardRecord);

// PUT /hazard-records/:id/complete
// USABILITY-03-B：整改提交按现有权限码 hse:hazard:update 授权（production 已持有），
// production 仅能提交本人负责的隐患（requireOwnRectificationHazard）；复核仍由 admin/hse_manager 完成。
// 整改提交属于生产执行：production 仅能提交本人负责的隐患；admin 保留管理授权；
// hse_manager 负责复核（review），不得替代生产单位提交整改。
router.put('/hazard-records/:id/complete',
  requireRole('admin', 'production'),
  requirePermission('hse:hazard:update'),
  applyProductionScope,
  requireOwnRectificationHazard((req) => req.params.id),
  completeHazardRecord);

// PUT /hazard-records/:id/review
router.put('/hazard-records/:id/review', requireRole('admin', 'hse_manager'), requirePermission('hse:personnel:update'), reviewHazardRecord);

// PUT /hazard-records/:id/close
router.put('/hazard-records/:id/close', requireRole('admin', 'hse_manager'), requirePermission('hse:personnel:update'), closeHazardRecord);

// DELETE /hazard-records/:id
router.delete('/hazard-records/:id', requireRole('admin', 'hse_manager'), requirePermission('hse:personnel:delete'), deleteHazardRecord);

// ============================================================
// 五、检查清单模板 API
// ============================================================

// GET /checklist-templates
router.get('/checklist-templates', requireRole('admin', 'hse_manager'), listChecklistTemplates);

// GET /checklist-templates/:id
router.get('/checklist-templates/:id', requireRole('admin', 'hse_manager'), getChecklistTemplate);

// POST /checklist-templates
router.post('/checklist-templates', requireRole('admin', 'hse_manager'), requirePermission('hse:personnel:create'), createChecklistTemplate);

// PUT /checklist-templates/:id
router.put('/checklist-templates/:id', requireRole('admin', 'hse_manager'), requirePermission('hse:personnel:update'), updateChecklistTemplate);

// DELETE /checklist-templates/:id
router.delete('/checklist-templates/:id', requireRole('admin', 'hse_manager'), requirePermission('hse:personnel:delete'), deleteChecklistTemplate);

// POST /checklist-templates/:id/apply — 应用模板到计划
router.post('/checklist-templates/:id/apply', requireRole('admin', 'hse_manager'), requirePermission('hse:personnel:create'), applyChecklistTemplate);

// ============================================================
// 六、检查项模板 API
// ============================================================

// GET /checklist-items/template/:templateId
router.get('/checklist-items/template/:templateId', requireRole('admin', 'hse_manager'), listChecklistItemsByTemplate);

// POST /checklist-items
router.post('/checklist-items', requireRole('admin', 'hse_manager'), requirePermission('hse:personnel:create'), createChecklistItem);

// PUT /checklist-items/:id
router.put('/checklist-items/:id', requireRole('admin', 'hse_manager'), requirePermission('hse:personnel:update'), updateChecklistItem);

// DELETE /checklist-items/:id
router.delete('/checklist-items/:id', requireRole('admin', 'hse_manager'), requirePermission('hse:personnel:delete'), deleteChecklistItem);

// POST /checklist-items/batch-create
router.post('/checklist-items/batch-create', requireRole('admin', 'hse_manager'), requirePermission('hse:personnel:create'), batchCreateChecklistItems);

// ============================================================
// 七、隐患来源追踪 API
// ============================================================

// GET /hazard-records/source/:sourceType/:sourceId
router.get('/hazard-records/source/:sourceType/:sourceId', requireRole('admin', 'hse_manager'), listHazardRecordsBySource);

// POST /hazard-records/from-inspection — 从检查记录创建隐患
router.post('/hazard-records/from-inspection', requireRole('admin', 'hse_manager'), requirePermission('hse:personnel:create'), createHazardRecordFromInspection);

// PUT /hazard-records/:id/confirm — 确认隐患
router.put('/hazard-records/:id/confirm', requireRole('admin', 'hse_manager'), requirePermission('hse:personnel:update'), confirmHazardRecord);

module.exports = router;