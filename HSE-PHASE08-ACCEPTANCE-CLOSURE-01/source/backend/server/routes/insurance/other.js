/**
 * 保险模块 · 其他保险（other_insurance 表）—— 纯绑定路由
 * 业务已下沉：controllers/hse-insurance.js → services/insuranceOtherService.js
 * 由父聚合 server/routes/insurance.js（node ./insurance.js）以 router.use('/', ...) 挂载，
 * 再经 app.js 挂载到 /api/insurance，最终契约 /api/insurance/other(...)
 * 注意顺序：/other/stats、/other/export 静态路径必须注册在任何参数路由之前（本域当前无 GET /:id）。
 */
const express = require('express');
const router = express.Router();

const { requireRole } = require('../../middleware/auth');
const { uploadInsurance } = require('../../middleware/upload');
const { pool, isConnected } = require('../../config/db');
const {
  formatOtherInsurance,
  memoryStores,
} = require('../../services/insuranceShared');
const {
  listOther,
  otherStats,
  createOther,
  updateOther,
  deleteOther,
  importOtherPdf,
} = require('../../controllers/hse-insurance');

// 导出最大行数硬上限（防止无界导出拖垮内存/数据库）。
const OTHER_EXPORT_MAX_LIMIT = 1000;
const EXPIRY_STATUS_LABELS = { normal: '正常', expiring: '临期', expired: '过期', unknown: '未知' };

// 与列表服务 services/insuranceOtherService.js listOther 完全一致的 SQL WHERE 过滤构造
// （is_deleted = false + keyword(ILIKE insured_subject/policy_no) + insuranceType(= insurance_type)）。
function buildOtherListWhere(query = {}) {
  const { keyword, insuranceType } = query;
  let whereSql = ' WHERE is_deleted = false';
  const params = [];
  let paramIdx = 0;
  if (keyword) {
    paramIdx++;
    whereSql += ` AND (insured_subject ILIKE $${paramIdx} OR policy_no ILIKE $${paramIdx})`;
    params.push(`%${keyword}%`);
  }
  if (insuranceType) {
    paramIdx++;
    whereSql += ` AND insurance_type = $${paramIdx}`;
    params.push(insuranceType);
  }
  return { whereSql, params, paramIdx };
}

function csvCell(value) {
  const text = value === null || value === undefined ? '' : String(value);
  return `"${text.replace(/"/g, '""')}"`;
}

// GET /other/export —— 与 GET /other 列表相同的权限链路（仅继承全局 authMiddleware，无额外放宽）
// 与完全相同的 WHERE 过滤；强制参数化 LIMIT（≤1000 行），输出带 BOM 的 UTF-8 CSV。
async function exportOther(req, res, next) {
  try {
    const { keyword, insuranceType, expiryStatus } = req.query || {};
    const parsedLimit = parseInt(req.query?.limit, 10);
    const maxLimit = Number.isFinite(parsedLimit) && parsedLimit > 0
      ? Math.min(parsedLimit, OTHER_EXPORT_MAX_LIMIT)
      : OTHER_EXPORT_MAX_LIMIT;

    let list = [];
    if (isConnected()) {
      const { whereSql, params, paramIdx } = buildOtherListWhere({ keyword, insuranceType });
      const limitParamIdx = paramIdx + 1;
      const result = await pool.query(
        `SELECT * FROM other_insurance${whereSql} ORDER BY id ASC LIMIT $${limitParamIdx}`,
        [...params, maxLimit]
      );
      list = (result.rows || []).map((row) => formatOtherInsurance(row));
      // expiryStatus 与列表一致按计算后的时效状态过滤（结果仍受 maxLimit 上限约束）
      if (expiryStatus) {
        list = list.filter((r) => r.expiryStatus === expiryStatus);
      }
      list = list.slice(0, maxLimit);
    } else {
      let data = (memoryStores.other || []).filter((r) => !r.is_deleted);
      if (keyword) {
        const kw = String(keyword).toLowerCase();
        data = data.filter(
          (r) =>
            (r.insured_subject && r.insured_subject.toLowerCase().includes(kw)) ||
            (r.policy_no && r.policy_no.toLowerCase().includes(kw))
        );
      }
      if (insuranceType) data = data.filter((r) => r.insurance_type === insuranceType);
      list = data.map((row) => formatOtherInsurance(row));
      if (expiryStatus) {
        list = list.filter((r) => r.expiryStatus === expiryStatus);
      }
      list = list.slice(0, maxLimit);
    }

    const headers = [
      'ID', '保险类型', '保单号', '投保标的', '保额', '保费', '起保日期', '到期日期',
      '保险公司', '部门', '联系人', '联系电话', '状态', '时效状态', '备注', '创建时间',
    ];
    const rows = list.map((r) =>
      [
        r.id ?? '',
        r.insuranceType || '',
        r.policyNo || '',
        r.insuredSubject || '',
        r.coverageAmount ?? 0,
        r.premium ?? 0,
        r.startDate || '',
        r.expireDate || '',
        r.insuranceCompany || '',
        r.department || '',
        r.contactPerson || '',
        r.contactPhone || '',
        r.status || '',
        EXPIRY_STATUS_LABELS[r.expiryStatus] || r.expiryStatus || '',
        r.remark || '',
        r.createdAt || '',
      ]
        .map(csvCell)
        .join(',')
    );
    const csv = '\uFEFF' + headers.map(csvCell).join(',') + '\r\n' + rows.join('\r\n');

    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader(
      'Content-Disposition',
      `attachment; filename="other-insurance.csv"; filename*=UTF-8''${encodeURIComponent('其他保险清单.csv')}`
    );
    res.setHeader('X-Export-Row-Limit', String(OTHER_EXPORT_MAX_LIMIT));
    return res.status(200).send(csv);
  } catch (err) {
    return next(err);
  }
}

router.get('/other', listOther);
router.get('/other/stats', otherStats);
router.get('/other/export', exportOther);
router.post('/other', requireRole('admin', 'hse_manager'), createOther);
router.put('/other/:id', requireRole('admin', 'hse_manager'), updateOther);
router.delete('/other/:id', requireRole('admin', 'hse_manager'), deleteOther);
router.post('/other/import-pdf', requireRole('admin', 'hse_manager'), uploadInsurance.single('file'), importOtherPdf);

module.exports = router;