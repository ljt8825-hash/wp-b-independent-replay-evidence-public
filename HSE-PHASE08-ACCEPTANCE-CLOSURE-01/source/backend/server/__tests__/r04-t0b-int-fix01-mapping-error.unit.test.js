'use strict';

/**
 * T0B-INTEGRATION-FIX01 WP-A / WP-B / WP-C 纯单元测试（不连数据库、不发任何真实 HTTP）。
 */

const {
  createOutboxFieldMappingAdapter,
  resolveAggregateType,
  normalizeAllowedTargetStrings,
} = require('../services/outboxFieldMappingAdapter');
const { createFieldMapperRegistry } = require('../config/feishuSyncSchemas');
const {
  isRetryableError,
  isMissingTargetConfigError,
} = require('../workers/feishuOutboxWorker');
const { FeishuSyncError } = require('../services/feishuSyncClient');
const { ContractError } = require('../constants/r03Contracts');

describe('WP-A 正式 Outbox 字段映射适配器', () => {
  test('参数错位根因修复：第二参数为 Outbox 事件行时，业务字段取自 ctx.aggregateRow 且 target 无 aggregateType 也能定位 schema', async () => {
    const businessRow = {
      id: 8801,
      record_no: 'TR20261224-0001',
      town: '青山镇',
      activity_kind: 'daily_training',
    };
    const outboxRow = {
      id: 55,
      aggregate_type: 'activity',
      aggregate_id: '8801',
      payload: JSON.stringify({ recordNo: 'PAYLOAD_SNAPSHOT_SHOULD_NOT_BE_USED' }),
    };
    const innerSpy = jest.fn();
    const registry = createFieldMapperRegistry({
      schemas: {
        activity: {
          aggregateType: 'activity',
          fields: [
            { source: 'record_no', target: '测试列_业务单号', type: 'text', required: true },
            { source: 'town', target: '测试列_乡镇', type: 'text', required: true },
            { source: 'event.aggregate_id', target: '测试列_事件聚合ID', type: 'text' },
          ],
        },
      },
    });
    const wrapped = {
      resolveOutboxFields: async (entry, row, opts) => {
        innerSpy(entry, row, opts);
        return registry.resolveOutboxFields(entry, row, opts);
      },
    };
    const adapter = createOutboxFieldMappingAdapter(wrapped);
    const target = { appToken: 'app_test_only', tableId: 'tbl_test_only' }; // 无 aggregateType
    const res = await adapter(target, outboxRow, { aggregateRow: businessRow });

    expect(res.ok).toBe(true);
    expect(res.fields).toEqual({
      测试列_业务单号: 'TR20261224-0001',
      测试列_乡镇: '青山镇',
      测试列_事件聚合ID: '8801',
    });
    // 不得多出未声明的默认业务列或把 Outbox payload 当业务行
    expect(res.fields).not.toHaveProperty('业务标题');
    expect(res.fields.测试列_业务单号).not.toBe('PAYLOAD_SNAPSHOT_SHOULD_NOT_BE_USED');

    expect(innerSpy).toHaveBeenCalledTimes(1);
    const [entryArg, rowArg, optsArg] = innerSpy.mock.calls[0];
    expect(entryArg.aggregateType).toBe('activity');
    expect(rowArg).toBe(businessRow);
    expect(optsArg.aggregateRow).toBe(businessRow);
    expect(optsArg.event).toBe(outboxRow);
    expect(optsArg.outboxEvent).toBe(outboxRow);
  });

  test('统一 aggregateType 提取优先级与 normalizeAllowedTargetStrings', () => {
    expect(resolveAggregateType({ aggregateType: 'hazard' }, { aggregate_type: 'activity' }, {})).toBe('hazard');
    expect(resolveAggregateType({}, { aggregate_type: 'activity' }, { aggregateType: 'patrol' })).toBe('patrol');
    expect(resolveAggregateType({}, { aggregate_type: 'activity' }, {})).toBe('activity');
    expect(resolveAggregateType({}, {}, { event: { aggregate_type: 'induction_ledger' } })).toBe('induction_ledger');
    expect(resolveAggregateType({}, {}, {})).toBeNull();
    expect(normalizeAllowedTargetStrings(['app1:tbl1', { appToken: 'app2', tableId: 'tbl2' }])).toEqual([
      'app1:tbl1',
      'app2:tbl2',
    ]);
  });

  test('缺少 ctx.aggregateRow 时 fail-closed，绝不拿 Outbox 事件行兜底且零调用 registry', async () => {
    const resolveMock = jest.fn().mockResolvedValue({ ok: true, fields: { A: 'x' } });
    const adapter = createOutboxFieldMappingAdapter({ resolveOutboxFields: resolveMock });
    const outboxRow = { aggregate_type: 'activity', aggregate_id: '1', record_no: 'OUTBOX_FAKE' };
    for (const badCtx of [{}, { aggregateRow: null }, { aggregateRow: [] }, { aggregateRow: 'x' }]) {
      const res = await adapter({ appToken: 'a', tableId: 't' }, outboxRow, badCtx);
      expect(res.ok).toBe(false);
      expect(res.code).toBe('AGGREGATE_ROW_MISSING');
      expect(res.retryable).toBe(false);
    }
    expect(resolveMock).not.toHaveBeenCalled();
  });

  test('schema required 必填业务字段为空时返回 FIELD_VALUE_INVALID(retryable:false)', async () => {
    const registry = createFieldMapperRegistry({
      schemas: {
        activity: {
          aggregateType: 'activity',
          fields: [
            { source: 'record_no', target: '测试必填单号', type: 'text', required: true },
            { source: 'town', target: '测试乡镇', type: 'text' },
          ],
        },
      },
    });
    const adapter = createOutboxFieldMappingAdapter(registry);
    const res = await adapter(
      { appToken: 'a', tableId: 't' },
      { aggregate_type: 'activity', id: 1 },
      { aggregateRow: { record_no: '   ', town: '青山镇' } }
    );
    expect(res.ok).toBe(false);
    expect(res.code).toBe('FIELD_VALUE_INVALID');
    expect(res.retryable).toBe(false);
  });

  test('空 fields 对象或全空值字段 fail-closed（MAPPING_EMPTY_FIELDS），不当成成功', async () => {
    for (const fields of [{}, { 测试甲: '', 测试乙: '   ' }, { 测试甲: null, 测试乙: undefined }]) {
      const adapter = createOutboxFieldMappingAdapter({
        resolveOutboxFields: async () => ({ ok: true, fields }),
      });
      const res = await adapter(
        { appToken: 'a', tableId: 't', aggregateType: 'activity' },
        { aggregate_type: 'activity' },
        { aggregateRow: { id: 1 } }
      );
      expect(res.ok).toBe(false);
      expect(res.code).toBe('MAPPING_EMPTY_FIELDS');
      expect(res.retryable).toBe(false);
      expect(res.fields).toBeUndefined();
    }
  });

  test('适配器 requiredFields 选项校验目标 key 必须存在且非空，且不改字段名', async () => {
    const registry = createFieldMapperRegistry({
      schemas: {
        activity: {
          aggregateType: 'activity',
          fields: [
            { source: 'record_no', target: '自定义目标列X', type: 'text' },
            { source: 'town', target: '自定义目标列Y', type: 'text' },
          ],
        },
      },
    });
    const adapter = createOutboxFieldMappingAdapter(registry, { requiredFields: ['自定义目标列X'] });
    const bad = await adapter({}, { aggregate_type: 'activity' }, { aggregateRow: { town: '有值但无X' } });
    expect(bad.ok).toBe(false);
    expect(bad.code).toBe('MAPPING_REQUIRED_FIELD_EMPTY');
    expect(bad.retryable).toBe(false);

    const okRes = await adapter({}, { aggregate_type: 'activity' }, { aggregateRow: { record_no: 'R-9', town: '青山镇' } });
    expect(okRes.ok).toBe(true);
    expect(Object.keys(okRes.fields).sort()).toEqual(['自定义目标列X', '自定义目标列Y']);
  });

  test('选项值严格使用显式 optionMap 结果，未配置 optionMap 为 MAPPING_NOT_CONFIGURED，未命中选项为 STATUS_OPTION_UNMAPPED(retryable:false)', async () => {
    const mappedReg = createFieldMapperRegistry({
      schemas: {
        activity: {
          aggregateType: 'activity',
          fields: [{ source: 'review_status', target: '测试审核选项列', type: 'select', optionMap: { pending: '待审核' } }],
        },
      },
    });
    const adapter = createOutboxFieldMappingAdapter(mappedReg);
    const ok = await adapter({}, { aggregate_type: 'activity' }, { aggregateRow: { review_status: 'pending' } });
    expect(ok).toEqual({ ok: true, fields: { 测试审核选项列: '待审核' } });

    const unmappedOption = await adapter({}, { aggregate_type: 'activity' }, { aggregateRow: { review_status: 'rejected' } });
    expect(unmappedOption.code).toBe('STATUS_OPTION_UNMAPPED');
    expect(unmappedOption.retryable).toBe(false);

    const noOptionMapReg = createFieldMapperRegistry({
      schemas: {
        activity: {
          aggregateType: 'activity',
          fields: [{ source: 'review_status', target: '测试审核选项列', type: 'select' }],
        },
      },
    });
    const noOmRes = await createOutboxFieldMappingAdapter(noOptionMapReg)(
      {},
      { aggregate_type: 'activity' },
      { aggregateRow: { review_status: 'pending' } }
    );
    expect(noOmRes.code).toBe('MAPPING_NOT_CONFIGURED');
    expect(noOmRes.retryable).toBe(true);
  });

  test('真实字段值类型错误（数字列收到非数字）保持 FIELD_VALUE_INVALID retryable:false，不改成可重试', async () => {
    const registry = createFieldMapperRegistry({
      schemas: {
        activity: {
          aggregateType: 'activity',
          fields: [
            { source: 'participant_count', target: '测试人数', type: 'number' },
            { source: 'town', target: '测试乡镇文本', type: 'text' },
          ],
        },
      },
    });
    const res = await createOutboxFieldMappingAdapter(registry)(
      {},
      { aggregate_type: 'activity' },
      { aggregateRow: { participant_count: 'not-a-number', town: '青山镇' } }
    );
    expect(res.ok).toBe(false);
    expect(res.code).toBe('FIELD_VALUE_INVALID');
    expect(res.retryable).toBe(false);
  });

  test('MAPPING_NOT_CONFIGURED 配置未就绪语义与动态 provider 恢复（无需重建适配器）', async () => {
    let currentRegistry = createFieldMapperRegistry({ schemas: {} });
    const provider = jest.fn(() => currentRegistry);
    const adapter = createOutboxFieldMappingAdapter(provider);
    const args = [{ appToken: 'a', tableId: 't' }, { aggregate_type: 'activity' }, { aggregateRow: { record_no: 'R1' } }];

    const r1 = await adapter(...args);
    expect(r1.code).toBe('MAPPING_NOT_CONFIGURED');
    expect(r1.retryable).toBe(true);

    // 注册表实例暂时不可用（null）同样视为配置未就绪
    currentRegistry = null;
    const rNull = await adapter(...args);
    expect(rNull.code).toBe('MAPPING_NOT_CONFIGURED');
    expect(rNull.retryable).toBe(true);

    currentRegistry = createFieldMapperRegistry({
      schemas: {
        activity: {
          aggregateType: 'activity',
          fields: [{ source: 'record_no', target: '测试单号', type: 'text', required: true }],
        },
      },
    });
    const r2 = await adapter(...args);
    expect(r2).toEqual({ ok: true, fields: { 测试单号: 'R1' } });
    expect(provider).toHaveBeenCalledTimes(3);
  });

  test('非对象返回值、非法 fields 类型及 voidHandled 语义边界', async () => {
    const cases = [
      { ret: null, code: 'INVALID_FIELD_RESOLVER_RESULT' },
      { ret: 'bad', code: 'INVALID_FIELD_RESOLVER_RESULT' },
      { ret: { fields: {} }, code: 'INVALID_FIELD_RESOLVER_RESULT' },
      { ret: { ok: true, fields: [] }, code: 'INVALID_FIELD_RESOLVER_RESULT' },
    ];
    for (const c of cases) {
      const adapter = createOutboxFieldMappingAdapter({ resolveOutboxFields: async () => c.ret });
      const r = await adapter({}, { aggregate_type: 'activity' }, { aggregateRow: { id: 1 } });
      expect(r.ok).toBe(false);
      expect(r.code).toBe(c.code);
      expect(r.retryable).toBe(false);
    }
    const voidAdapter = createOutboxFieldMappingAdapter({
      resolveOutboxFields: async () => ({ ok: true, voidHandled: true, fields: {} }),
    });
    expect(await voidAdapter({}, { aggregate_type: 'activity' }, { aggregateRow: { id: 1 } })).toMatchObject({
      ok: true,
      voidHandled: true,
    });
  });
});

describe('WP-B / WP-C 错误分类统一', () => {
  test('isMissingTargetConfigError 仅命中配置未就绪集合，不吞业务数据/选项/权限错误', () => {
    for (const code of ['MAPPING_NOT_CONFIGURED', 'FEISHU_TARGET_NOT_CONFIGURED', 'MISSING_FEISHU_TARGET']) {
      expect(isMissingTargetConfigError({ code, retryable: false })).toBe(true);
    }
    for (const code of [
      'FIELD_VALUE_INVALID',
      'STATUS_OPTION_UNMAPPED',
      'MAPPING_EMPTY_FIELDS',
      'MAPPING_REQUIRED_FIELD_EMPTY',
      'TARGET_NOT_ALLOWED',
      'PROD_TARGET_FORBIDDEN',
      'TEST_TARGET_FORBIDDEN',
      'MAP_DB_CONSTRAINT_VIOLATION',
      'MAP_RECORD_POINTER_CONFLICT',
      '23505',
      '22001',
    ]) {
      expect(isMissingTargetConfigError({ code, retryable: false })).toBe(false);
    }
    expect(isMissingTargetConfigError(null)).toBe(false);
  });

  test('WP-C SQLSTATE 22xxx（22001/22P02 等）与 23xxx（23505/23503/23514）统一不可重试', () => {
    for (const code of ['22001', '22003', '22P02', '22P04', '22p02', '23505', '23503', '23514']) {
      const pgLikeErr = new Error(`pg error ${code}`);
      pgLikeErr.code = code;
      expect(isRetryableError(pgLikeErr)).toBe(false);
      expect(isMissingTargetConfigError(pgLikeErr)).toBe(false);
    }
  });

  test('WP-C 不扩大其他数据库异常/网络超时/限流/服务端错误的原有策略', () => {
    for (const err of [
      { code: '40P01', message: 'deadlock detected' },
      { code: '40001', message: 'serialization failure' },
      { code: '57014', message: 'canceling statement due to statement timeout' },
      { code: 'ECONNRESET', message: 'socket hang up' },
      { code: 'ETIMEDOUT', message: 'connect ETIMEDOUT' },
      new Error('unexpected transient failure'),
      { status: 429 },
      { httpStatus: 503 },
      { httpStatus: 502 },
      new FeishuSyncError('rate limited', { retryable: true, httpStatus: 429, code: 99991400 }),
    ]) {
      expect(isRetryableError(err)).toBe(true);
    }
    for (const err of [
      { status: 400 },
      { status: 401 },
      { status: 403 },
      { status: 404 },
      { code: 'TARGET_NOT_ALLOWED' },
      { code: 'PROD_TARGET_FORBIDDEN' },
      new FeishuSyncError('forbidden', { retryable: false, httpStatus: 403, code: 'TARGET_NOT_ALLOWED' }),
      new ContractError('contract invalid'),
      { code: '22001', retryable: false },
    ]) {
      expect(isRetryableError(err)).toBe(false);
    }
  });
});

describe('FIX02 WP-A/WP-B SQLSTATE 包装错误防绕过与既有策略回归', () => {
  const SQLSTATE_22_23 = ['22001', '22003', '22P02', '23505', '23503', '23514'];

  test('A. 普通 Error（含原生 PG 样式 Error）携带 22xxx/23xxx → 不可重试（即使 retryable:true 也不绕过）', () => {
    for (const code of SQLSTATE_22_23) {
      const plainErr = new Error(`plain sqlstate error ${code}`);
      plainErr.code = code;
      expect(isRetryableError(plainErr)).toBe(false);

      const withRetryableTrue = new Error(`pg error with stray retryable:true ${code}`);
      withRetryableTrue.code = code;
      withRetryableTrue.retryable = true;
      expect(isRetryableError(withRetryableTrue)).toBe(false);
    }
  });

  test('B. FeishuSyncError 包装 + 22xxx/23xxx + retryable:true → 不可重试（核心防绕过验证）', () => {
    for (const code of SQLSTATE_22_23) {
      const wrapped = new FeishuSyncError(`wrapped pg sqlstate ${code}`, { code, retryable: true });
      // 前置确认：对象自身的 retryable 确为 true，原 FeishuSyncError 分支若先跑会返回 true
      expect(wrapped.retryable).toBe(true);
      expect(wrapped).toBeInstanceOf(FeishuSyncError);
      expect(isRetryableError(wrapped)).toBe(false);
    }
    // 附带 httpStatus=500 的包装对象也不能借 5xx 策略绕过 22/23 SQLSTATE 规则
    const wrappedWith500 = new FeishuSyncError('wrapped with httpStatus 500', { code: '22P02', retryable: true, httpStatus: 500 });
    expect(isRetryableError(wrappedWith500)).toBe(false);
  });

  test('C. FeishuSyncError 包装 + 22xxx/23xxx + retryable:false → 不可重试', () => {
    for (const code of SQLSTATE_22_23) {
      const wrapped = new FeishuSyncError(`wrapped non-retryable ${code}`, { code, retryable: false });
      expect(wrapped.retryable).toBe(false);
      expect(isRetryableError(wrapped)).toBe(false);
    }
  });

  test('D. FeishuSyncError + 40P01/40001/57014 → 保持原有策略（不被 SQLSTATE 新规误判为不可重试）', () => {
    for (const code of ['40P01', '40001', '57014']) {
      const byDefault = new FeishuSyncError(`original policy ${code}`, { code });
      expect(byDefault.retryable).toBe(true);
      expect(isRetryableError(byDefault)).toBe(true);

      const explicitTrue = new FeishuSyncError(`original policy retryable true ${code}`, { code, retryable: true });
      expect(isRetryableError(explicitTrue)).toBe(true);

      const explicitFalse = new FeishuSyncError(`original policy retryable false ${code}`, { code, retryable: false });
      expect(isRetryableError(explicitFalse)).toBe(false);

      // 普通 Error 的原有策略同样保持可重试
      const plain = new Error(code);
      plain.code = code;
      expect(isRetryableError(plain)).toBe(true);
    }
  });

  test('E. FeishuSyncError + HTTP 429 → 保持可重试', () => {
    const rateLimitNumericCode = new FeishuSyncError('feishu rate limit', { httpStatus: 429, code: 99991400, retryable: true });
    expect(isRetryableError(rateLimitNumericCode)).toBe(true);
    const rateLimitStrCode = new FeishuSyncError('http 429', { httpStatus: 429, code: '429', retryable: true });
    expect(isRetryableError(rateLimitStrCode)).toBe(true);
    expect(isRetryableError({ status: 429 })).toBe(true);
  });

  test('F. FeishuSyncError + HTTP 403 → 保持不可重试', () => {
    const forbiddenWhitelist = new FeishuSyncError('target not allowed', { httpStatus: 403, code: 'TARGET_NOT_ALLOWED', retryable: false });
    expect(isRetryableError(forbiddenWhitelist)).toBe(false);
    const forbiddenGeneric = new FeishuSyncError('http forbidden', { httpStatus: 403, code: 99991672, retryable: false });
    expect(isRetryableError(forbiddenGeneric)).toBe(false);
    expect(isRetryableError({ status: 403 })).toBe(false);
  });

  test('附加：不扩大 SQLSTATE 不可重试范围（42xxx/08xxx 非 22/23 码仍走原策略）且 MAPPING_NOT_CONFIGURED 仍归配置通道', () => {
    for (const code of ['42P01', '42703', '08006', '53300']) {
      const e = new Error(code);
      e.code = code;
      expect(isRetryableError(e)).toBe(true);
      const w = new FeishuSyncError(code, { code, retryable: true });
      expect(isRetryableError(w)).toBe(true);
    }
    for (const code of ['MAPPING_NOT_CONFIGURED', 'FEISHU_TARGET_NOT_CONFIGURED']) {
      expect(isMissingTargetConfigError({ code, retryable: false })).toBe(true);
    }
    // 白名单与权限错误仍 fail-closed
    expect(isRetryableError(new FeishuSyncError('not allowed', { code: 'TARGET_NOT_ALLOWED', httpStatus: 403, retryable: false }))).toBe(false);
    expect(isMissingTargetConfigError({ code: 'TARGET_NOT_ALLOWED' })).toBe(false);
  });
});
