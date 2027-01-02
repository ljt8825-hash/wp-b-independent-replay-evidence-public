const express = require('express');
const router = express.Router();
const { success, error } = require('../middleware/response');
const { requireRole } = require('../middleware/auth');
const hseRules = require('../config/hseRules');
const examService = require('../services/examService');

// ========== 规则API（只读影子数据，提示词-135 方案A：仅保留此 12 个端点） ==========
router.get('/rules/training-types', (req, res) => {
  res.json(success(hseRules.getTrainingTypes(), '获取培训类型成功'));
});
router.get('/rules/plan-status-flow', (req, res) => {
  res.json(success(hseRules.getPlanStatusFlow(), '获取计划状态流转成功'));
});
router.get('/rules/assessment-types', (req, res) => {
  res.json(success(hseRules.getAssessmentTypes(), '获取考核类型成功'));
});
router.get('/rules/assessment-grades', (req, res) => {
  res.json(success(hseRules.getAssessmentGrades(), '获取考核等级成功'));
});
router.get('/rules/assessment-pass-rule', (req, res) => {
  res.json(success(hseRules.getAssessmentPassRule(), '获取考核合格规则成功'));
});
router.get('/rules/certificate-types', (req, res) => {
  res.json(success(hseRules.getCertificateTypes(), '获取证书类型成功'));
});
router.get('/rules/certificate-status', (req, res) => {
  res.json(success(hseRules.getCertificateStatus(), '获取证书状态成功'));
});
router.get('/rules/expiry', (req, res) => {
  res.json(success(hseRules.getTrainingExpiryRules(), '获取时效规则成功'));
});
router.get('/rules/comprehensive-config', (req, res) => {
  res.json(success(hseRules.getComprehensiveAssessmentConfig(), '获取综合考核配置成功'));
});
router.get('/rules/hours', (req, res) => {
  res.json(success(hseRules.getHoursRules(), '获取学时规则成功'));
});
router.get('/rules/responsibility-matrix', (req, res) => {
  res.json(success(hseRules.getTrainingResponsibilityMatrix(), '获取责任矩阵成功'));
});
router.get('/rules/all', (req, res) => {
  const all = {
    trainingTypes: hseRules.getTrainingTypes(),
    planStatusFlow: hseRules.getPlanStatusFlow(),
    assessmentTypes: hseRules.getAssessmentTypes(),
    assessmentGrades: hseRules.getAssessmentGrades(),
    assessmentPassRule: hseRules.getAssessmentPassRule(),
    certificateTypes: hseRules.getCertificateTypes(),
    certificateStatus: hseRules.getCertificateStatus(),
    expiryRules: hseRules.getTrainingExpiryRules(),
    comprehensiveConfig: hseRules.getComprehensiveAssessmentConfig(),
    hoursRules: hseRules.getHoursRules(),
    responsibilityMatrix: hseRules.getTrainingResponsibilityMatrix(),
  };
  res.json(success(all, '获取培训考核全部规则成功'));
});

// ========== 考试结果（LINE B · 独立存储于 assessment_records，与 training_records 分离） ==========
// 注册顺序：固定路径（stats / options / training-record）先于 /:id，避免被参数路由吞掉。
//
// ⭐A3 权限矩阵（核对结论 + 本轮收紧）：
//   read   = admin / hse_manager / production / hr            只读查看，不扩大
//   create = admin / hse_manager / production                 培训执行岗位的登记职责，保持基线
//   update = admin / hse_manager                              ⭐本轮收紧：成绩修改权不再默认授予
//                                                             全部培训记录维护人员（production 可登记，
//                                                             修改/更正须由管理角色复核）
//   remove = admin / hse_manager                              软删除=作废，保持基线
// 显式声明在此并挂到 router 上，便于测试与交付核对实际生效值，避免权限散落。
const EXAM_PERMISSIONS = {
  read: ['admin', 'hse_manager', 'production', 'hr'],
  create: ['admin', 'hse_manager', 'production'],
  update: ['admin', 'hse_manager'],
  remove: ['admin', 'hse_manager'],
};
const EXAM_READER = requireRole(...EXAM_PERMISSIONS.read);
const EXAM_CREATOR = requireRole(...EXAM_PERMISSIONS.create);
const EXAM_UPDATER = requireRole(...EXAM_PERMISSIONS.update);
const EXAM_DELETER = requireRole(...EXAM_PERMISSIONS.remove);

function serviceResult(res, r, message) {
  // 集成口径（B 线原文 + A 线同一结论）：组织范围拒绝必须走 HTTP 403，不能混在
  // 200 + 业务码里，否则前端与审计日志都会把「越权被拒」记成「成功但没数据」；
  // 前端隐藏按钮不算鉴权。
  if (r && r.error === 403) return res.status(403).json(error(403, r.message));
  if (r && r.error) return res.json(error(r.error, r.message));
  return res.json(success(r, message));
}

// 筛选下拉数据（考试类型词表 + 授权可选组织）；词表真源在服务层，前端不硬编码
router.get('/exam-results/options', EXAM_READER, async (req, res) => {
  try {
    return res.json(success({
      examTypes: examService.examTypeOptions(),
      statuses: examService.EXAM_STATUSES,
      orgUnits: await examService.listOrgUnitOptions(),
    }, '获取考试结果筛选项成功'));
  } catch (err) {
    return res.json(error(-1, err.message));
  }
});

router.get('/exam-results', EXAM_READER, async (req, res) => {
  try {
    const r = await examService.listExamResults(req.query, req.user);
    if (r && r.error) return serviceResult(res, r, '获取考试结果成功');
    return res.json(success(r, '获取考试结果成功'));
  } catch (err) {
    return res.json(error(-1, err.message));
  }
});

router.get('/exam-results/stats', EXAM_READER, async (req, res) => {
  try {
    const r = await examService.getExamStats(req.query, req.user);
    if (r && r.error) return serviceResult(res, r, '获取考试统计成功');
    return res.json(success(r, '获取考试统计成功'));
  } catch (err) {
    return res.json(error(-1, err.message));
  }
});

router.get('/exam-results/training-record/:trainingRecordId', EXAM_READER, async (req, res) => {
  try {
    const r = await examService.listExamResultsByTrainingRecord(req.params.trainingRecordId, req.user);
    return serviceResult(res, r, '获取培训记录关联的考试结果成功');
  } catch (err) {
    return res.json(error(-1, err.message));
  }
});

router.get('/exam-results/:id', EXAM_READER, async (req, res) => {
  try {
    const r = await examService.getExamResult(req.params.id, req.user);
    return serviceResult(res, r, '获取考试结果详情成功');
  } catch (err) {
    return res.json(error(-1, err.message));
  }
});

router.post('/exam-results', EXAM_CREATOR, async (req, res) => {
  try {
    // 集成口径：第 2 参=操作人（服务端认证态，审计与 created_by_id 取自此），
    // 第 3 参=范围身份；两者同源，均不接受请求体传入。
    const r = await examService.createExamResult(req.body, req.user, req.user);
    return serviceResult(res, r, '新增考试结果成功');
  } catch (err) {
    return res.json(error(-1, err.message));
  }
});

router.put('/exam-results/:id', EXAM_UPDATER, async (req, res) => {
  try {
    const r = await examService.updateExamResult(req.params.id, req.body, req.user, req.user);
    return serviceResult(res, r, '更新考试结果成功');
  } catch (err) {
    return res.json(error(-1, err.message));
  }
});

router.delete('/exam-results/:id', EXAM_DELETER, async (req, res) => {
  try {
    const r = await examService.deleteExamResult(req.params.id, req.user);
    return serviceResult(res, r, '删除考试结果成功');
  } catch (err) {
    return res.json(error(-1, err.message));
  }
});

// 权限矩阵对外暴露（仅用于测试与交付核对，不参与运行时判定）
router.EXAM_PERMISSIONS = EXAM_PERMISSIONS;

module.exports = router;
