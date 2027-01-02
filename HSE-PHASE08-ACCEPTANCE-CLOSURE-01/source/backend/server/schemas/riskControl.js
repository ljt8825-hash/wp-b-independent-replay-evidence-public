/**
 * 风险管控（/api/risk-control）请求参数校验 Schema
 *
 * 仅覆盖 POST /（新增风险点）。必填口径以现有业务契约为准：
 *  - 前端新增风险点表单 formRules 强制：name（风险点名称）、level（风险等级）、area（所属区域）、measures（管控措施）；
 *  - risk_sources.name 为 NOT NULL 列。
 * 服务层 PUT/导入等入口未在本任务范围，不在此收口。
 *
 * 坐标规则（任务要求）：
 *  - 未定位：lat/lng 缺省或显式 null → 允许，落库为 NULL（不自动补 0,0）；
 *  - 已定位：必须是有限数值（兼容数字字符串）；
 *  - 伪坐标：空串 ""、"abc"、NaN、Infinity、数组/布尔等 → 400 拒绝。
 */
const { z } = require('zod');

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

function isValidDateText(value) {
  if (!DATE_RE.test(value)) return false;
  const d = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === value;
}

function requiredText(label, max) {
  return z
    .string({
      error: (issue) => (issue.input === undefined ? `${label}不能为空` : `${label}必须为字符串`),
    })
    .max(max, `${label}长度不能超过${max}字符`)
    .refine((v) => v.trim() !== '', `${label}不能为空`);
}

function optionalText(label, max) {
  return z
    .string({
      error: (issue) => (issue.input === undefined ? undefined : `${label}必须为字符串`),
    })
    .max(max, `${label}长度不能超过${max}字符`)
    .optional()
    .nullable();
}

const optionalDate = (label) =>
  z.preprocess(
    // 空串统一归一为 null，避免 PostgreSQL 收到 "" 触发 date 语法错误
    (v) => (v === '' ? null : v),
    z
      .string({
        error: (issue) => (issue.input === undefined ? undefined : `${label}格式必须为 YYYY-MM-DD`),
      })
      .refine(isValidDateText, `${label}格式必须为 YYYY-MM-DD 且为有效日期`)
      .optional()
      .nullable(),
  );

const optionalInt = (label, min, max) =>
  z.preprocess(
    (v) => (v === '' || v === null || v === undefined ? undefined : Number(v)),
    z
      .number({
        error: (issue) => (issue.input === undefined ? undefined : `${label}必须为数字`),
      })
      .int(`${label}必须为整数`)
      .min(min, `${label}不能小于${min}`)
      .max(max, `${label}不能大于${max}`)
      .optional(),
  );

/** 坐标：缺省/null 视为未定位；有限数值或数字字符串视为已定位；空串、非数字串、越界值拒绝 */
const coordinate = (label, min, max) =>
  z.preprocess(
    (v) => {
      if (v === undefined || v === null) return v;
      if (typeof v === 'string') {
        const s = v.trim();
        if (s === '') return Number.NaN; // 空串不得被当作“未定位”静默吞掉
        return Number(s);
      }
      return v;
    },
    z
      .number({
        error: (issue) => (issue.input === undefined ? undefined : `${label}必须为有效数字`),
      })
      .finite(`${label}必须为有效数字`)
      .min(min, `${label}必须在 ${min} ~ ${max} 之间`)
      .max(max, `${label}必须在 ${min} ~ ${max} 之间`)
      .optional()
      .nullable(),
  );

const createRiskSourceSchema = z
  .object({
    // 必填：风险点名称 / 风险等级 / 所属区域 / 管控措施
    name: requiredText('风险点名称', 128),
    level: requiredText('风险等级', 16),
    area: requiredText('所属区域', 128),
    measures: requiredText('管控措施', 5000),
    // 坐标：允许未定位（null/缺省），拒绝伪坐标与越界值
    lat: coordinate('纬度', -90, 90),
    lng: coordinate('经度', -180, 180),
    // 可选字段
    sourceId: optionalText('风险点编号', 32),
    type: optionalText('风险类型', 64),
    category: optionalText('风险类别', 64),
    location: optionalText('位置', 256),
    accidentType: optionalText('事故类型', 64),
    emergency: optionalText('应急措施', 5000),
    status: optionalText('状态', 16),
    sheet: optionalText('工作表', 128),
    // 责任单位（风险地图/清单展示与维护）
    responsibleDept: optionalText('责任单位', 128),
    polygon: z.array(z.any(), { error: () => '坐标面必须为数组' }).optional().nullable(),
    assessmentDate: optionalDate('评估日期'),
    reviewCycle: optionalInt('复查周期(月)', 0, 1200),
    dataPeriod: optionalDate('数据周期'),
    sourceFileId: optionalInt('来源文件', 1, 2147483647),
    importJobId: optionalText('导入任务', 64),
    rowHash: optionalText('行哈希', 128),
    changedBy: optionalText('操作人', 128),
  })
  .passthrough();

// PUT /:id：字段均可选，但传入时必须通过与创建相同的校验（尤其经纬度范围）。
// 用途包含风险地图“补充/修改坐标”，保存前即拒绝伪坐标与越界值。
const updateRiskSourceSchema = createRiskSourceSchema.partial();

module.exports = {
  createRiskSourceSchema,
  updateRiskSourceSchema,
  coordinate,
};
