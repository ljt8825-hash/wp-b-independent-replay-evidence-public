'use strict';

/**
 * Outbox → PKG-3 字段映射注册表 正式跨包适配器（T0B-INTEGRATION-FIX01 WP-A/WP-B）。
 *
 * 解决跨包接口错位：
 * - PKG-2 Worker 调用签名：resolveOutboxFields(target, outboxEventRow, ctx)，
 *   其中第二参数是 pg_sync_outbox 事件行，业务主表行在 ctx.aggregateRow，target 不一定含 aggregateType；
 * - PKG-3 compileFieldMapper / createFieldMapperRegistry 调用签名：
 *   resolveOutboxFields(entry, sourceRow, options)，第二参数才是业务映射数据源。
 *
 * 安全与决策门契约：
 * - 业务字段只从 ctx.aggregateRow 读取；缺失时 fail-closed（AGGREGATE_ROW_MISSING），
 *   绝不回退拿 Outbox 事件行冒充业务行（避免裸透传把业务列映射成空字符串却标 done）。
 * - Outbox 事件行仅作为事件上下文保留在 options.event / options.outboxEvent
 *   （schema 中 source 以 'event.' 开头的显式声明仍可读取事件字段）。
 * - 本文件绝不内置任何默认业务字段名、飞书列名或选项值（GBD-03 BUSINESS_DECISION_REQUIRED）；
 *   仅对显式 schema 与调用方显式传入的 requiredFields 做完整性校验，不改字段名、不改值。
 * - MAPPING_NOT_CONFIGURED（含 select/multi_select 未配置 optionMap）视为配置未就绪，
 *   交由 Worker 配置退避通道处理；FIELD_VALUE_INVALID、STATUS_OPTION_UNMAPPED、权限/白名单错误
 *   保持原 code 与 retryable=false，绝不放宽为可重试。
 */

function isPlainObject(v) {
  return Boolean(v && typeof v === 'object' && !Array.isArray(v));
}

function nonEmptyString(v) {
  return typeof v === 'string' && v.trim().length > 0;
}

function isEmptyValue(v) {
  if (v === undefined || v === null) return true;
  if (typeof v === 'string') return v.trim().length === 0;
  if (Array.isArray(v)) return v.length === 0;
  return false;
}

/**
 * 统一提取 aggregateType：target.aggregateType → ctx.aggregateType → Outbox 事件行 aggregate_type。
 */
function resolveAggregateType(target, outboxEventRow, ctx = {}) {
  const candidates = [
    target && target.aggregateType,
    ctx && ctx.aggregateType,
    outboxEventRow && outboxEventRow.aggregate_type,
    outboxEventRow && outboxEventRow.aggregateType,
    ctx && ctx.event && ctx.event.aggregate_type,
  ];
  for (const candidate of candidates) {
    if (nonEmptyString(candidate)) return candidate.trim();
  }
  return null;
}

/**
 * 归一化双层白名单入参为 'appToken:tableId' 字符串数组。
 */
function normalizeAllowedTargetStrings(targets) {
  if (!Array.isArray(targets)) return [];
  return targets.map((t) => {
    if (typeof t === 'string') return t;
    if (t && t.appToken && t.tableId) return `${t.appToken}:${t.tableId}`;
    return String(t);
  });
}

/**
 * 创建正式 Outbox 字段映射适配器（可直接作为 Worker 的 resolveOutboxFields 选项）。
 *
 * @param {object|Function} registryOrProvider 具备 resolveOutboxFields(entry,row,opts) 的注册表实例，
 *   或零参（可异步）函数 () => registry。传入函数时每次事件动态求值，配置补齐后替换 registry 即可恢复，无需重启 Worker。
 * @param {object} [options]
 * @param {string[]} [options.requiredFields=[]] 额外要求的目标飞书列 key 白名单（必须由调用方显式给出，本模块不设默认）。
 * @param {boolean} [options.missingMappingRetryable=true] MAPPING_NOT_CONFIGURED 返回的 retryable 标记；
 *   无论 true/false，Worker 侧 MISSING_TARGET_CODES 均保证其进入配置退避而非死信。
 */
function createOutboxFieldMappingAdapter(registryOrProvider, options = {}) {
  const baseRequiredFields = Array.isArray(options.requiredFields) ? [...options.requiredFields] : [];
  const missingMappingRetryable =
    options.missingMappingRetryable !== undefined ? Boolean(options.missingMappingRetryable) : true;

  return async function resolveOutboxFields(target, outboxEventRow, ctx = {}) {
    const context = isPlainObject(ctx) ? ctx : {};
    const outboxRow = isPlainObject(outboxEventRow)
      ? outboxEventRow
      : isPlainObject(context.event)
        ? context.event
        : {};

    const businessRow = context.aggregateRow;
    if (!isPlainObject(businessRow)) {
      return {
        ok: false,
        code: 'AGGREGATE_ROW_MISSING',
        message: '缺少 ctx.aggregateRow 业务主表行，拒绝使用 Outbox 事件行冒充业务行进行映射',
        retryable: false,
      };
    }

    let registry;
    try {
      registry =
        typeof registryOrProvider === 'function'
          ? await registryOrProvider()
          : registryOrProvider;
    } catch (err) {
      // 仅“schema 配置尚未就绪/不合法”归为配置等待；其余异常原样抛出由 Worker 统一错误分类处理
      if (err && err.code === 'INVALID_SYNC_SCHEMA') {
        return {
          ok: false,
          code: 'MAPPING_NOT_CONFIGURED',
          message: `字段映射配置尚未就绪：${err.message || 'schema 配置校验失败'}`,
          retryable: missingMappingRetryable,
        };
      }
      throw err;
    }

    if (!registry || typeof registry.resolveOutboxFields !== 'function') {
      return {
        ok: false,
        code: 'MAPPING_NOT_CONFIGURED',
        message: '字段映射注册表未就绪或未配置 resolveOutboxFields',
        retryable: missingMappingRetryable,
      };
    }

    const aggregateType = resolveAggregateType(target, outboxRow, context);
    const baseTarget = isPlainObject(target) ? target : {};
    const entry = { ...baseTarget };
    if (aggregateType) entry.aggregateType = aggregateType;

    const opts = {
      ...context,
      aggregateRow: businessRow,
      event: outboxRow,
      outboxEvent: outboxRow,
    };
    if (aggregateType) opts.aggregateType = aggregateType;

    const res = await registry.resolveOutboxFields(entry, businessRow, opts);

    if (!isPlainObject(res)) {
      return {
        ok: false,
        code: 'INVALID_FIELD_RESOLVER_RESULT',
        message: '字段映射器返回了非对象结果，fail-closed 拒绝投递',
        retryable: false,
      };
    }

    if (res.ok === false) {
      if (res.code === 'MAPPING_NOT_CONFIGURED') {
        return {
          ok: false,
          code: 'MAPPING_NOT_CONFIGURED',
          message: res.message || '未找到显式字段映射配置',
          retryable: missingMappingRetryable,
        };
      }
      // 真实业务数据错误、字段值错误、选项未映射、权限/配置白名单拒绝：原样保留 code 与不可重试语义
      return {
        ...res,
        ok: false,
        code: res.code || 'OUTBOX_FIELD_MAPPING_FAILED',
        message: res.message || '字段映射失败',
        retryable: res.retryable !== undefined ? Boolean(res.retryable) : false,
      };
    }

    if (res.ok !== true || !isPlainObject(res.fields)) {
      return {
        ok: false,
        code: 'INVALID_FIELD_RESOLVER_RESULT',
        message: '字段映射器未返回 ok:true 及有效 fields 对象，fail-closed 拒绝投递',
        retryable: false,
      };
    }

    const fields = res.fields;
    if (res.voidHandled !== true) {
      const keys = Object.keys(fields);
      if (keys.length === 0 || keys.every((k) => isEmptyValue(fields[k]))) {
        return {
          ok: false,
          code: 'MAPPING_EMPTY_FIELDS',
          message: '映射结果字段为空或全部为空值，fail-closed 拒绝将空字段当作成功同步',
          retryable: false,
        };
      }

      const ctxRequired = Array.isArray(context.requiredFields) ? context.requiredFields : [];
      const requiredFields = [...new Set([...baseRequiredFields, ...ctxRequired])];
      for (const key of requiredFields) {
        if (!nonEmptyString(key)) continue;
        if (!Object.prototype.hasOwnProperty.call(fields, key) || isEmptyValue(fields[key])) {
          return {
            ok: false,
            code: 'MAPPING_REQUIRED_FIELD_EMPTY',
            message: `必填映射目标字段 ${key} 在结果中缺失或值为空，fail-closed 拒绝投递`,
            retryable: false,
          };
        }
      }
    }

    // 不改字段名、不改飞书列名、不改选项值，仅浅拷贝结果
    return {
      ...res,
      ok: true,
      fields: { ...fields },
    };
  };
}

module.exports = {
  createOutboxFieldMappingAdapter,
  resolveAggregateType,
  normalizeAllowedTargetStrings,
};
