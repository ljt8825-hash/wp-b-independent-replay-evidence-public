/**
 * 培训考核（/api/training）请求参数校验 Schema
 *
 * 仅覆盖 POST /plans（新增培训计划）。必填口径以现有业务契约为准：
 *  - 前端新增计划表单 formRules 强制：title（计划标题）、planType（计划类型）、trainingType（培训类型）；
 *  - training_plans 表 NOT NULL：title / plan_type / training_type / start_date / end_date；
 *  - 任务要求「培训时间、培训对象/适用范围」必须显式提供，不允许 service 层用当天日期/空串伪造默认值：
 *      startDate、endDate（培训时间）、targetAudience（培训对象/适用范围）。
 * 其余字段保持可选，仅在传入时校验类型。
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

const requiredDate = (label) =>
  z
    .string({
      error: (issue) => (issue.input === undefined ? `${label}不能为空` : `${label}格式必须为 YYYY-MM-DD`),
    })
    .refine(isValidDateText, `${label}格式必须为 YYYY-MM-DD 且为有效日期`);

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

const optionalNumber = (label, min, max) =>
  z.preprocess(
    (v) => (v === '' || v === null || v === undefined ? undefined : Number(v)),
    z
      .number({
        error: (issue) => (issue.input === undefined ? undefined : `${label}必须为数字`),
      })
      .finite(`${label}必须为有效数字`)
      .min(min, `${label}不能小于${min}`)
      .max(max, `${label}不能大于${max}`)
      .optional(),
  );

const createTrainingPlanSchema = z
  .object({
    // 必填：培训主题 / 计划类型 / 培训类型 / 培训对象 / 培训时间
    title: requiredText('培训主题', 255),
    planType: requiredText('计划类型', 32),
    trainingType: requiredText('培训类型', 64),
    targetAudience: requiredText('培训对象/适用范围', 255),
    startDate: requiredDate('培训开始时间'),
    endDate: requiredDate('培训结束时间'),
    // 可选字段
    trainerName: optionalText('培训师', 64),
    trainerId: optionalIntId('培训师'),
    plannedAttendees: optionalInt('计划人数', 0, 1000000),
    actualAttendees: optionalInt('实际人数', 0, 1000000),
    location: optionalText('培训地点', 255),
    durationHours: optionalNumber('培训时长', 0, 10000),
    content: optionalText('培训内容', 5000),
    examRequired: z.boolean({ error: () => '考试要求必须为布尔值' }).optional(),
    passScore: optionalInt('及格分数', 0, 100),
    status: optionalText('状态', 32),
    remark: optionalText('备注', 2000),
    trainingTime: optionalText('培训时间说明', 255),
    responsibleDept: optionalText('责任部门', 255),
  })
  .passthrough()
  .superRefine((val, ctx) => {
    if (val.startDate && val.endDate && val.startDate > val.endDate) {
      ctx.addIssue({
        code: 'custom',
        path: ['endDate'],
        message: '培训结束时间不能早于开始时间',
      });
    }
  });

module.exports = {
  createTrainingPlanSchema,
};
