'use strict';

/**
 * 声明式字段 / 状态选项映射契约（PKG-3 独占，GBD-03 BUSINESS_DECISION_REQUIRED）。
 *
 * 设计铁律：
 * - 本文件绝不内置任何猜测的生产飞书字段名（不内置中文或英文默认列名），绝不默认中英文双写。
 * - fields 中的每个 target（飞书字段名）、source（PG/事件取值路径）、type 以及状态 statusMap/optionMap
 *   全部来自显式配置（环境变量 FEISHU_SYNC_SCHEMA_JSON 或显式传入对象）。生产未获 GBD-03 确认前
 *   不配置即不投递（映射缺失一律返回 MAPPING_NOT_CONFIGURED，fail-closed）。
 * - 时间字段 type='datetime' 默认 format='epochMs' 输出整数毫秒：
 *   - Date / 毫秒数值 / ISO 字符串 → 确定性的 epoch ms；
 *   - 'YYYY-MM-DD' 纯日期字符串 → `${date}T00:00:00${timezoneOffset}`，timezoneOffset 默认 '+08:00'
 *     （仅作确定性的日期零点换算常量、与进程 TZ 无关；目标列是日期型写 epochMs 还是文本 YYYY-MM-DD、
 *     日期展示口径均由 GBD-03 裁决，业务要求文本格式须显式配置 format:'YYYY-MM-DD' 且 type:'text' 或 datetime format:'YYYY-MM-DD'）。
 * - resolveOutboxFields 统一返回（严格形状，无多余字段）：
 *     { ok: true, fields }
 *     { ok: false, code, message, retryable: false }
 */

const SUPPORTED_FIELD_TYPES = new Set([
  'text',
  'number',
  'datetime',
  'datetime_ms',
  'select',
  'multi_select',
  'bool',
  'boolean',
]);

const FORBIDDEN_TARGET_KEYS = new Set(['__proto__', 'prototype', 'constructor']);

class SyncSchemaConfigError extends Error {
  constructor(message, code = 'INVALID_SYNC_SCHEMA') {
    super(message);
    this.name = 'SyncSchemaConfigError';
    this.code = code;
    this.retryable = false;
  }
}

function isPlainObject(v) {
  return Boolean(v && typeof v === 'object' && !Array.isArray(v));
}

function nonEmptyString(v) {
  return typeof v === 'string' && v.trim().length > 0;
}

function normalizeFields(rawFields, errors) {
  let list = [];
  if (Array.isArray(rawFields)) {
    list = rawFields.map((item) => ({ ...(item || {}) }));
  } else if (isPlainObject(rawFields)) {
    for (const [targetName, def] of Object.entries(rawFields)) {
      if (typeof def === 'string') {
        list.push({ target: targetName, source: def, type: 'text' });
      } else if (isPlainObject(def)) {
        list.push({ ...def, target: targetName });
      } else {
        errors.push(`fields.${targetName} 定义非法`);
      }
    }
  } else {
    errors.push('fields 必须为非空数组或对象映射');
    return [];
  }

  if (list.length === 0) {
    errors.push('fields 不能为空（禁止无字段契约写入）');
    return [];
  }

  const seenTargets = new Set();
  const normalized = [];
  for (let i = 0; i < list.length; i += 1) {
    const f = list[i];
    const prefix = `fields[${i}]`;
    if (!f || typeof f !== 'object' || Array.isArray(f)) {
      errors.push(`${prefix} 必须为对象`);
      continue;
    }
    const target = typeof f.target === 'string' ? f.target.trim() : '';
    if (!target || FORBIDDEN_TARGET_KEYS.has(target)) {
      errors.push(`${prefix}.target 缺失或非法（必须显式声明飞书字段名）`);
    } else if (seenTargets.has(target)) {
      errors.push(`${prefix}.target 重复: ${target}`);
    } else {
      seenTargets.add(target);
    }

    const hasLiteral = f.value !== undefined;
    if (!hasLiteral && !nonEmptyString(f.source)) {
      errors.push(`${prefix} 必须提供非空 source 路径或显式字面量 value`);
    }

    const type = f.type === undefined ? null : String(f.type);
    if (!type || !SUPPORTED_FIELD_TYPES.has(type)) {
      errors.push(`${prefix}.type 必须是 ${[...SUPPORTED_FIELD_TYPES].join('/')} 之一（显式指定）`);
    }

    if (type === 'select' || type === 'multi_select') {
      const om = f.optionMap || f.statusMap;
      if (om !== undefined && (!isPlainObject(om) || !validateOptionMapValues(om))) {
        errors.push(`${prefix}.optionMap/statusMap 必须是非空字符串值字典`);
      }
    }

    if (f.timezoneOffset !== undefined) {
      const okOffset = typeof f.timezoneOffset === 'string' && /^[+-]\d{2}:\d{2}$/.test(f.timezoneOffset);
      if (!okOffset && f.timezoneOffset !== 'Z') {
        errors.push(`${prefix}.timezoneOffset 格式须为 '+08:00' 或 'Z'`);
      }
    }
    if (f.format !== undefined) {
      const okFormat =
        f.format === 'epochMs' || f.format === 'epochSeconds' || f.format === 'YYYY-MM-DD';
      if (!okFormat) {
        errors.push(`${prefix}.format 仅支持 epochMs / epochSeconds / YYYY-MM-DD`);
      }
    }

    normalized.push({
      target,
      source: typeof f.source === 'string' ? f.source.trim() : undefined,
      value: hasLiteral ? f.value : undefined,
      hasLiteral,
      type: type || 'text',
      required: f.required === true,
      clearOnNull: f.clearOnNull !== false,
      format: f.format || (type === 'datetime_ms' ? 'epochMs' : undefined),
      timezoneOffset: f.timezoneOffset || '+08:00',
      valuePrefix: typeof f.valuePrefix === 'string' ? f.valuePrefix : '',
      valueSuffix: typeof f.valueSuffix === 'string' ? f.valueSuffix : '',
      optionMap: f.optionMap && isPlainObject(f.optionMap) ? { ...f.optionMap } : undefined,
      statusMap: f.statusMap && isPlainObject(f.statusMap) ? { ...f.statusMap } : undefined,
      statusMapKey: nonEmptyString(f.statusMapKey) ? f.statusMapKey.trim() : undefined,
    });
  }
  return normalized;
}

function validateOptionMapValues(om) {
  const keys = Object.keys(om);
  if (keys.length === 0) return false;
  return keys.every((k) => nonEmptyString(om[k]));
}

function validateStatusMap(sm, errors) {
  if (sm === undefined) return;
  if (!isPlainObject(sm)) {
    errors.push('statusMap 必须为对象');
    return;
  }
  for (const [k, v] of Object.entries(sm)) {
    if (isPlainObject(v)) {
      if (!validateOptionMapValues(v)) {
        errors.push(`statusMap.${k} 内层字典的值必须为非空字符串`);
      }
    } else if (!nonEmptyString(v)) {
      errors.push(`statusMap.${k} 的值必须为非空字符串`);
    }
  }
}

/**
 * 校验声明式映射 spec。返回 { ok:true, errors:[], value:normalizedSpec } 或 { ok:false, code, errors }。
 */
function validateSyncSchema(spec) {
  const errors = [];
  if (!isPlainObject(spec)) {
    return { ok: false, code: 'INVALID_SYNC_SCHEMA', errors: ['spec 必须为对象'] };
  }

  const key =
    (nonEmptyString(spec.schemaKey) && spec.schemaKey.trim()) ||
    (nonEmptyString(spec.aggregateType) && spec.aggregateType.trim()) ||
    (nonEmptyString(spec.domain) && spec.domain.trim()) ||
    (nonEmptyString(spec.key) && spec.key.trim()) ||
    '';

  if (!key) {
    errors.push('spec 必须显式提供 aggregateType（或 schemaKey/domain/key）');
  }

  const fields = normalizeFields(spec.fields, errors);
  validateStatusMap(spec.statusMap, errors);

  if (spec.searchField !== undefined && !nonEmptyString(spec.searchField)) {
    errors.push('searchField 若提供必须为非空字符串');
  }

  const normalized = {
    key,
    aggregateType: nonEmptyString(spec.aggregateType) ? spec.aggregateType.trim() : key,
    schemaKey: key,
    fields,
    statusMap: spec.statusMap ? JSON.parse(JSON.stringify(spec.statusMap)) : undefined,
    searchField: nonEmptyString(spec.searchField) ? spec.searchField.trim() : undefined,
  };

  if (errors.length > 0) {
    return { ok: false, code: 'INVALID_SYNC_SCHEMA', errors };
  }
  return { ok: true, code: null, errors: [], value: normalized };
}

function getByPath(obj, dotPath) {
  if (!obj || typeof obj !== 'object' || !dotPath) return undefined;
  const parts = dotPath.split('.').filter(Boolean);
  let cur = obj;
  for (const part of parts) {
    if (cur == null || typeof cur !== 'object') return undefined;
    if (!Object.prototype.hasOwnProperty.call(cur, part)) return undefined;
    cur = cur[part];
  }
  return cur;
}

function resolveRawValue(field, row, options) {
  if (field.hasLiteral) return field.value;
  const src = field.source;
  const eventObj =
    (options && options.event) ||
    (entryEventOf(row)) ||
    {};
  if (src.startsWith('event.')) {
    return getByPath(eventObj, src.slice('event.'.length));
  }
  if (src.startsWith('row.')) {
    return getByPath(row, src.slice('row.'.length));
  }
  return getByPath(row, src);
}

function entryEventOf(row) {
  return row && typeof row === 'object' && row.event && typeof row.event === 'object'
    ? row.event
    : undefined;
}

function resolveOptionMapForField(spec, field) {
  if (field.optionMap) return field.optionMap;
  if (field.statusMap) return field.statusMap;
  const sm = spec.statusMap;
  if (isPlainObject(sm)) {
    const sub = sm[field.statusMapKey || field.source];
    if (isPlainObject(sub)) return sub;
    const hasNested = Object.values(sm).some((v) => isPlainObject(v));
    if (!hasNested) {
      if (
        !spec.statusField ||
        spec.statusField === field.source ||
        spec.statusField === field.target
      ) {
        return sm;
      }
    }
  }
  return null;
}

function parseOffsetMinutes(tz) {
  if (tz === 'Z') return 0;
  const m = /^([+-])(\d{2}):(\d{2})$/.exec(tz || '+08:00');
  if (!m) return 480;
  const mins = Number(m[2]) * 60 + Number(m[3]);
  return m[1] === '-' ? -mins : mins;
}

function toEpochMs(v, tzOffset) {
  if (v instanceof Date) {
    const t = v.getTime();
    return Number.isFinite(t) ? t : NaN;
  }
  if (typeof v === 'number') {
    return Number.isFinite(v) ? Math.round(v) : NaN;
  }
  if (typeof v === 'string') {
    const s = v.trim();
    if (/^\d{4}-\d{2}-\d{2}$/.test(s)) {
      const t = Date.parse(`${s}T00:00:00${tzOffset || '+08:00'}`);
      return Number.isFinite(t) ? t : NaN;
    }
    if (/^-?\d+(\.\d+)?$/.test(s)) {
      const n = Number(s);
      return Number.isFinite(n) ? Math.round(n) : NaN;
    }
    const t = Date.parse(s);
    return Number.isFinite(t) ? t : NaN;
  }
  return NaN;
}

function convertFieldValue(spec, field, row, options) {
  const raw = resolveRawValue(field, row, options);
  const isEmpty = raw === undefined || raw === null || (typeof raw === 'string' && raw.trim() === '');

  if (isEmpty) {
    if (field.required) {
      return {
        ok: false,
        code: 'FIELD_VALUE_INVALID',
        message: `必填映射字段 ${field.target}（源 ${field.source || 'value'}）值为空`,
      };
    }
    if (!field.clearOnNull) return { ok: true, omit: true };
    const clearValue =
      field.type === 'text'
        ? ''
        : field.type === 'multi_select'
          ? []
          : field.type === 'bool' || field.type === 'boolean'
            ? false
            : null;
    return { ok: true, value: clearValue };
  }

  switch (field.type) {
    case 'text': {
      const base =
        raw instanceof Date
          ? raw.toISOString()
          : typeof raw === 'object'
            ? JSON.stringify(raw)
            : String(raw);
      return { ok: true, value: `${field.valuePrefix}${base}${field.valueSuffix}` };
    }
    case 'number': {
      const n = typeof raw === 'boolean' ? NaN : Number(raw);
      if (!Number.isFinite(n)) {
        return {
          ok: false,
          code: 'FIELD_VALUE_INVALID',
          message: `字段 ${field.target} 值不是有效数值: ${typeof raw}`,
        };
      }
      return { ok: true, value: n };
    }
    case 'datetime':
    case 'datetime_ms': {
      const fmt = field.format || 'epochMs';
      if (fmt === 'YYYY-MM-DD') {
        if (typeof raw === 'string' && /^\d{4}-\d{2}-\d{2}/.test(raw.trim())) {
          return { ok: true, value: raw.trim().slice(0, 10) };
        }
        const ms = toEpochMs(raw, field.timezoneOffset);
        if (!Number.isFinite(ms)) {
          return {
            ok: false,
            code: 'FIELD_VALUE_INVALID',
            message: `字段 ${field.target} 日期值无法解析`,
          };
        }
        const shifted = new Date(ms + parseOffsetMinutes(field.timezoneOffset) * 60000);
        return { ok: true, value: shifted.toISOString().slice(0, 10) };
      }
      // 默认显式 epochMs
      let ms = toEpochMs(raw, field.timezoneOffset);
      if (fmt === 'epochSeconds' && Number.isFinite(ms) && typeof raw !== 'number') {
        // 秒级字符串换算兜底：仅当显式 format='epochSeconds' 且数值较小时按秒处理
        if (ms < 1e11) ms = ms * 1000;
      } else if (fmt === 'epochSeconds' && typeof raw === 'number' && Math.abs(raw) < 1e11) {
        ms = Math.round(raw * 1000);
      }
      if (!Number.isFinite(ms)) {
        return {
          ok: false,
          code: 'FIELD_VALUE_INVALID',
          message: `字段 ${field.target} datetime 值无法转换为 epochMs`,
        };
      }
      return { ok: true, value: Math.round(ms) };
    }
    case 'select': {
      const om = resolveOptionMapForField(spec, field);
      if (!om) {
        return {
          ok: false,
          code: 'MAPPING_NOT_CONFIGURED',
          message: `select 字段 ${field.target} 未配置显式 statusMap/optionMap`,
        };
      }
      const k = String(raw);
      if (!Object.prototype.hasOwnProperty.call(om, k) || !nonEmptyString(om[k])) {
        return {
          ok: false,
          code: 'STATUS_OPTION_UNMAPPED',
          message: `字段 ${field.target} 的状态/选项值在 statusMap 中无对应选项`,
        };
      }
      return { ok: true, value: om[k] };
    }
    case 'multi_select': {
      const om = resolveOptionMapForField(spec, field);
      if (!om) {
        return {
          ok: false,
          code: 'MAPPING_NOT_CONFIGURED',
          message: `multi_select 字段 ${field.target} 未配置显式 optionMap`,
        };
      }
      const arr = Array.isArray(raw)
        ? raw
        : String(raw)
            .split(',')
            .map((s) => s.trim())
            .filter(Boolean);
      const out = [];
      for (const item of arr) {
        const k = String(item);
        if (!Object.prototype.hasOwnProperty.call(om, k) || !nonEmptyString(om[k])) {
          return {
            ok: false,
            code: 'STATUS_OPTION_UNMAPPED',
            message: `字段 ${field.target} 的多选值在 optionMap 中存在未配置选项`,
          };
        }
        out.push(om[k]);
      }
      return { ok: true, value: out };
    }
    case 'bool':
    case 'boolean': {
      if (typeof raw === 'boolean') return { ok: true, value: raw };
      if (raw === 1 || raw === '1' || raw === 'true') return { ok: true, value: true };
      if (raw === 0 || raw === '0' || raw === 'false') return { ok: true, value: false };
      return {
        ok: false,
        code: 'FIELD_VALUE_INVALID',
        message: `字段 ${field.target} 布尔值无法识别`,
      };
    }
    default:
      return {
        ok: false,
        code: 'MAPPING_NOT_CONFIGURED',
        message: `不支持的字段映射类型 ${field.type}`,
      };
  }
}

/**
 * 编译单个 schema spec 为字段映射函数 resolveOutboxFields(entry, row, options?)。
 * spec 结构非法时在编译期立即抛 SyncSchemaConfigError（启动期 fail-fast，不带病上线）；
 * 运行期映射/取值/状态选项问题一律返回 { ok:false, code, message, retryable:false }，绝不静默硬写。
 */
function compileFieldMapper(spec) {
  const validation = validateSyncSchema(spec);
  if (!validation.ok) {
    throw new SyncSchemaConfigError(`无效的字段映射 schema: ${validation.errors.join('; ')}`);
  }
  const normalized = validation.value;
  // 保留 spec.statusField 供扁平 statusMap 匹配（normalize 时未改值语义，单独透传）
  if (spec.statusField) normalized.statusField = spec.statusField;

  const resolveOutboxFields = async function resolveOutboxFields(entry, row, options = {}) {
    const sourceRow = row && typeof row === 'object' ? row : {};
    try {
      const fields = {};
      for (const field of normalized.fields) {
        const r = convertFieldValue(normalized, field, sourceRow, options || {});
        if (!r.ok) {
          return {
            ok: false,
            code: r.code || 'FIELD_VALUE_INVALID',
            message: r.message || '字段映射失败',
            retryable: false,
          };
        }
        if (!r.omit) {
          fields[field.target] = r.value;
        }
      }
      return { ok: true, fields };
    } catch (err) {
      return {
        ok: false,
        code: 'FIELD_VALUE_INVALID',
        message: `字段映射执行异常: ${err && err.name ? err.name : 'Error'}`,
        retryable: false,
      };
    }
  };

  Object.defineProperty(resolveOutboxFields, 'spec', {
    value: normalized,
    enumerable: false,
  });
  return resolveOutboxFields;
}

/**
 * 创建按 aggregateType / schemaKey 查找的字段映射注册表。
 * config 支持：{ schemas: [spec...] }、{ schemas: { key: spec } } 或直接 { key: spec }。
 * 返回 { resolveOutboxFields, getMapper, listKeys }，其中 resolveOutboxFields(entry, row, options?)
 * 与 T0B-PKG2 约定的 createFeishuOutboxWorker({ resolveOutboxFields }) DI 签名完全对齐。
 */
function createFieldMapperRegistry(config = {}) {
  let rawSchemas;
  if (Array.isArray(config)) {
    rawSchemas = config;
  } else if (config && config.schemas !== undefined) {
    rawSchemas = config.schemas;
  } else {
    rawSchemas = config;
  }

  const list = Array.isArray(rawSchemas)
    ? rawSchemas
    : isPlainObject(rawSchemas)
      ? Object.entries(rawSchemas).map(([k, v]) => ({ schemaKey: k, ...v }))
      : [];

  const mappers = new Map();
  const declared = [];
  for (const spec of list) {
    const mapper = compileFieldMapper(spec);
    const key = mapper.spec.schemaKey || mapper.spec.aggregateType;
    if (mappers.has(key)) {
      throw new SyncSchemaConfigError(`重复的映射 schemaKey: ${key}`);
    }
    mappers.set(key, mapper);
    declared.push(mapper);
  }
  // 若声明了独立 schemaKey 且 aggregateType 本身未显式注册，提供 aggregateType 查找回退
  for (const mapper of declared) {
    const key = mapper.spec.schemaKey;
    const agg = mapper.spec.aggregateType;
    if (agg && agg !== key && !mappers.has(agg)) {
      mappers.set(agg, mapper);
    }
  }

  function resolveSchemaKey(entry, row, options) {
    if (options && nonEmptyString(options.schemaKey)) return options.schemaKey.trim();
    if (entry && nonEmptyString(entry.schemaKey)) return entry.schemaKey.trim();
    if (entry && nonEmptyString(entry.mappingKey)) return entry.mappingKey.trim();
    const aggType =
      (entry && nonEmptyString(entry.aggregateType) && entry.aggregateType) ||
      (options && nonEmptyString(options.aggregateType) && options.aggregateType) ||
      (options && options.event && options.event.aggregate_type) ||
      (entry && entry.event && entry.event.aggregate_type) ||
      null;
    if (aggType && row && row.activity_kind != null) {
      const subKey = `${aggType}:${String(row.activity_kind)}`;
      if (mappers.has(subKey)) return subKey;
    }
    return aggType ? String(aggType) : null;
  }

  async function resolveOutboxFields(entry, row, options = {}) {
    const key = resolveSchemaKey(entry || {}, row, options);
    if (!key || !mappers.has(key)) {
      return {
        ok: false,
        code: 'MAPPING_NOT_CONFIGURED',
        message: `未找到 aggregateType/schemaKey=${key || '(空)'} 的显式字段映射配置`,
        retryable: false,
      };
    }
    return mappers.get(key)(entry, row, options);
  }

  return {
    resolveOutboxFields,
    getMapper: (key) => mappers.get(String(key)) || null,
    listKeys: () => [...new Set(mappers.values())].map((m) => m.spec.schemaKey),
  };
}

function parseAllowedTargetsFromEnvValue(raw) {
  if (raw == null || String(raw).trim() === '') {
    return { ok: true, allowedTargets: [], error: null };
  }
  const text = String(raw).trim();
  let parsed = text;
  if (text.startsWith('[') || text.startsWith('{')) {
    try {
      parsed = JSON.parse(text);
    } catch (_) {
      return { ok: false, allowedTargets: [], error: '飞书目标白名单环境变量不是合法 JSON' };
    }
  }
  let list;
  if (Array.isArray(parsed)) list = parsed;
  else if (typeof parsed === 'string') list = parsed.split(',').map((s) => s.trim()).filter(Boolean);
  else return { ok: false, allowedTargets: [], error: 'allowedTargets JSON 必须为数组' };

  const out = [];
  for (const item of list) {
    if (typeof item === 'string') {
      const s = item.trim();
      const idx = s.indexOf(':');
      if (idx <= 0 || idx === s.length - 1) {
        return { ok: false, allowedTargets: [], error: `白名单项缺少 appToken:tableId 格式: ${s}` };
      }
      out.push({ appToken: s.slice(0, idx), tableId: s.slice(idx + 1) });
    } else if (isPlainObject(item) && nonEmptyString(item.appToken) && nonEmptyString(item.tableId)) {
      out.push({ appToken: item.appToken.trim(), tableId: item.tableId.trim() });
    } else {
      return { ok: false, allowedTargets: [], error: '白名单数组项必须为 {appToken, tableId} 或 "appToken:tableId"' };
    }
  }
  return { ok: true, allowedTargets: out, error: null };
}

/**
 * 从显式环境变量 JSON 加载映射与白名单配置，绝不使用默认生产字段/目标：
 * - FEISHU_SYNC_SCHEMA_JSON：spec 数组、{ schemas: [...] } 或 { [aggregateType]: spec } 对象；
 * - FEISHU_ALLOWED_TARGETS_JSON：{appToken,tableId} 数组或 "appToken:tableId" 数组（也兼容逗号分隔字符串）。
 *
 * 返回（永不抛异常）：
 *   { ok, code, error, configured, schemas, allowedTargets }
 * 未配置 schemas 时 configured=false、schemas=[]（安全空配置）；生产未获 GBD-02/03 授权前不配置即不投递。
 */
function loadSyncSchemaConfigFromEnv(env = process.env) {
  const source = env || {};
  const targetRes = parseAllowedTargetsFromEnvValue(source.FEISHU_ALLOWED_TARGETS_JSON);
  const allowedTargets = targetRes.allowedTargets;
  const allowedTargetsError = targetRes.ok ? null : targetRes.error;

  const rawSchemaEnv = source.FEISHU_SYNC_SCHEMA_JSON;
  if (rawSchemaEnv == null || String(rawSchemaEnv).trim() === '') {
    if (allowedTargetsError) {
      return {
        ok: false,
        code: 'INVALID_ALLOWED_TARGETS_JSON',
        error: allowedTargetsError,
        configured: false,
        schemas: [],
        allowedTargets: [],
      };
    }
    return {
      ok: true,
      code: null,
      error: null,
      configured: false,
      schemas: [],
      allowedTargets,
    };
  }

  let parsed;
  try {
    parsed = typeof rawSchemaEnv === 'string' ? JSON.parse(rawSchemaEnv) : rawSchemaEnv;
  } catch (_) {
    return {
      ok: false,
      code: 'INVALID_SYNC_SCHEMA_JSON',
      error: 'FEISHU_SYNC_SCHEMA_JSON 不是合法 JSON',
      configured: false,
      schemas: [],
      allowedTargets: targetRes.ok ? allowedTargets : [],
    };
  }

  let list = null;
  if (Array.isArray(parsed)) list = parsed;
  else if (isPlainObject(parsed) && Array.isArray(parsed.schemas)) list = parsed.schemas;
  else if (isPlainObject(parsed)) {
    list = Object.entries(parsed).map(([k, v]) => ({ schemaKey: k, ...(v || {}) }));
  }

  if (!list) {
    return {
      ok: false,
      code: 'INVALID_SYNC_SCHEMA_SPEC',
      error: 'FEISHU_SYNC_SCHEMA_JSON 必须为 spec 数组、{schemas:[...]} 或 aggregateType 映射对象',
      configured: false,
      schemas: [],
      allowedTargets: targetRes.ok ? allowedTargets : [],
    };
  }

  const validatedSpecs = [];
  for (const item of list) {
    const v = validateSyncSchema(item);
    if (!v.ok) {
      return {
        ok: false,
        code: 'INVALID_SYNC_SCHEMA_SPEC',
        error: `映射配置校验失败: ${v.errors.join('; ')}`,
        configured: false,
        schemas: [],
        allowedTargets: targetRes.ok ? allowedTargets : [],
      };
    }
    validatedSpecs.push(item);
  }

  if (allowedTargetsError) {
    return {
      ok: false,
      code: 'INVALID_ALLOWED_TARGETS_JSON',
      error: allowedTargetsError,
      configured: false,
      schemas: [],
      allowedTargets: [],
    };
  }

  return {
    ok: true,
    code: null,
    error: null,
    configured: validatedSpecs.length > 0,
    schemas: validatedSpecs,
    allowedTargets,
  };
}

module.exports = {
  SUPPORTED_FIELD_TYPES,
  SyncSchemaConfigError,
  validateSyncSchema,
  compileFieldMapper,
  createFieldMapperRegistry,
  loadSyncSchemaConfigFromEnv,
};
