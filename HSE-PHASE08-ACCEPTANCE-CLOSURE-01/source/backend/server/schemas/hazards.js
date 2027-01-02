/**
 * 隐患治理（/api/hazards）请求参数校验 Schema
 *
 * 必填口径以现有业务契约为准（不做臆造扩张）：
 *  - 前端新增隐患表单 formRules 强制：description（隐患描述）、measure（整改措施）、checkDate（检查时间）；
 *  - 其中 description 同时是 hazards.description NOT NULL 列。
 * hazardType / riskLevel / 责任人等字段在现有表单与库结构中均为可选，仅在传入时做类型校验，
 * 不因本次校验收口而把可选字段提升为必填（避免破坏正常创建路径）。
 *
 * 空对象 {}、必填字段缺失/空串/纯空白/类型错误一律由 zod 拒绝，路由层在任何 DB 写入前返回 400。
 */
const { z } = require('zod');

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

function isValidDateText(value) {
  if (!DATE_RE.test(value)) return false;
  const d = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === value;
}

/** 必填文本：缺失/非字符串/空串/纯空白均拒绝；保留原始值（不 trim 改写业务数据） */
function requiredText(label, max) {
  return z
    .string({
      error: (issue) => (issue.input === undefined ? `${label}不能为空` : `${label}必须为字符串`),
    })
    .max(max, `${label}长度不能超过${max}字符`)
    .refine((v) => v.trim() !== '', `${label}不能为空`);
}

/** 可选文本：接受字符串 / null / 缺省；数字、数组、对象等类型错误拒绝 */
function optionalText(label, max) {
  return z
    .string({
      error: (issue) => (issue.input === undefined ? undefined : `${label}必须为字符串`),
    })
    .max(max, `${label}长度不能超过${max}字符`)
    .optional()
    .nullable();
}

/** 单个有效日期字符串（不接受空串/null） */
const requiredDate = (label) =>
  z
    .string({
      error: (issue) => (issue.input === undefined ? `${label}不能为空` : `${label}格式必须为 YYYY-MM-DD`),
    })
    .refine(isValidDateText, `${label}格式必须为 YYYY-MM-DD 且为有效日期`);

/** 可选日期：缺省/null/空串视为未填；非空时必须是有效日期 */
const optionalDate = (label) =>
  requiredDate(label)
    .optional()
    .nullable()
    .or(z.literal(''));

/** 可选整数 ID：空串/null/缺省视为未传；数字字符串兼容（PG bigint 回传为字符串），非法值拒绝 */
const optionalIntId = (label) =>
  z.preprocess(
    (v) => (v === '' || v === null || v === undefined ? undefined : Number(v)),
    z
      .number({
        error: (issue) => (issue.input === undefined ? undefined : `${label}必须为整数`),
      })
      .int(`${label}必须为整数`)
      .positive(`${label}必须为正整数`)
      .optional(),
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

const createHazardObjectSchema = z
  .object({
    // 台账序号（可选）
    no: optionalInt('序号', 1, 2147483647),
    // 隐患描述（必填）
    description: requiredText('隐患描述', 5000),
    // 整改措施（必填，与前端表单规则一致）
    measure: requiredText('整改措施', 5000),
    // 检查时间（必填；hazard_date 为兼容别名，由外层 preprocess 归一为 checkDate）
    checkDate: requiredDate('检查时间'),
    fixDate: optionalDate('整改时间'),
    fix_date: optionalDate('整改时间'),
    // 可选文本字段
    checker: optionalText('检查人员', 128),
    fixer: optionalText('整改人员', 64),
    remark: optionalText('备注', 512),
    hazardType: optionalText('隐患类型', 64),
    hazard_type: optionalText('隐患类型', 64),
    riskLevel: optionalText('风险等级', 32),
    risk_level: optionalText('风险等级', 32),
    location: optionalText('隐患位置', 128),
    // 可选关联 ID
    relatedRiskId: optionalIntId('关联风险点'),
    related_risk_id: optionalIntId('关联风险点'),
    finderId: optionalIntId('发现人'),
    finder_id: optionalIntId('发现人'),
    responsibleId: optionalIntId('责任人'),
    responsible_id: optionalIntId('责任人'),
    correctorId: optionalIntId('整改人'),
    corrector_id: optionalIntId('整改人'),
    checkerId: optionalIntId('检查人员'),
    checker_id: optionalIntId('检查人员'),
    fixerId: optionalIntId('整改人员'),
    fixer_id: optionalIntId('整改人员'),
    gridId: optionalIntId('网格'),
    grid_id: optionalIntId('网格'),
    deadlineDays: optionalInt('整改期限(天)', 1, 365),
    deadline_days: optionalInt('整改期限(天)', 1, 365),
  })
  .passthrough();

/**
 * 兼容 checkDate / hazard_date 两种检查时间入参命名：
 * 在进入字段校验前把 hazard_date 归一为 checkDate，保证两者都缺失时错误信息明确指向 checkDate。
 */
const createHazardSchema = z.preprocess((body) => {
  if (body && typeof body === 'object' && !Array.isArray(body)) {
    if (body.checkDate === undefined && body.hazard_date !== undefined) {
      return { ...body, checkDate: body.hazard_date };
    }
  }
  return body;
}, createHazardObjectSchema);

module.exports = {
  createHazardSchema,
};
