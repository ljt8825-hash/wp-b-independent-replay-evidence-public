'use strict';

/**
 * HSE-R04-T0B-CLOSURE-01 跨包集成契约守护（纯单元测试：不连数据库、不发真实 HTTP、不读 .env）。
 * 只验证已冻结的跨包接口契约，不引入任何 GBD 业务映射默认值。
 */

const {
  createOutboxFieldMappingAdapter,
} = require('../services/outboxFieldMappingAdapter');
const { createFieldMapperRegistry } = require('../config/feishuSyncSchemas');
const {
  isRetryableError,
  isMissingTargetConfigError,
} = require('../workers/feishuOutboxWorker');
const {
  FeishuSyncError,
  assertFeishuTargetAllowed,
} = require('../services/feishuSyncClient');
const { PROD_FEISHU_TARGETS, TEST_FEISHU_TARGETS } = require('../services/feishuSyncClient');

function workerErrorFromMapped(mapped) {
  // 与 feishuOutboxWorker.js processEvent 中 mappedResult.ok===false 的包装逻辑保持一致
  return new FeishuSyncError(mapped.message || mapped.code || '字段映射失败', {
    code: mapped.code || 'OUTBOX_FIELD_MAPPING_FAILED',
    retryable: mapped.retryable !== undefined ? Boolean(mapped.retryable) : false,
  });
}

describe('CLOSURE-01 SQLSTATE 与重试分类跨包契约', () => {
  test('22xxx/23xxx 在普通 Error、PG 原生错误、FeishuSyncError 包装(retryable:true/false)下均不可重试', () => {
    for (const code of ['22001', '22P02', '23505', '23503', '23502']) {
      expect(isRetryableError(Object.assign(new Error('pg'), { code }))).toBe(false);
      expect(isRetryableError(new FeishuSyncError('wrapped', { code, retryable: true }))).toBe(false);
      expect(isRetryableError(new FeishuSyncError('wrapped', { code, retryable: false }))).toBe(false);
    }
  });

  test('40P01/40001/57014、HTTP 429/5xx/网络错误保持原有可重试策略，HTTP 403 与白名单拒绝不可重试', () => {
    for (const code of ['40P01', '40001', '57014']) {
      expect(isRetryableError(Object.assign(new Error('pg'), { code }))).toBe(true);
      expect(isRetryableError(new FeishuSyncError('wrapped', { code, retryable: true }))).toBe(true);
    }
    expect(isRetryableError(new FeishuSyncError('rate', { httpStatus: 429, retryable: true }))).toBe(true);
    expect(isRetryableError(new FeishuSyncError('forbidden', { httpStatus: 403, retryable: false }))).toBe(false);
    expect(isRetryableError(new FeishuSyncError('bad', { httpStatus: 503, retryable: true }))).toBe(true);
    expect(isRetryableError(Object.assign(new Error('reset'), { code: 'ECONNRESET' }))).toBe(true);
    for (const code of ['PROD_TARGET_FORBIDDEN', 'TEST_TARGET_FORBIDDEN', 'TARGET_NOT_ALLOWED', 'INVALID_FEISHU_TARGET']) {
      expect(isRetryableError(new FeishuSyncError('deny', { code, retryable: true }))).toBe(false);
    }
  });

  test('MAPPING_NOT_CONFIGURED 与 FEISHU_TARGET_NOT_CONFIGURED 均属于配置等待集合（与 retryable 标记无关）', () => {
    expect(isMissingTargetConfigError({ code: 'MAPPING_NOT_CONFIGURED', retryable: false })).toBe(true);
    expect(isMissingTargetConfigError(new FeishuSyncError('m', { code: 'MAPPING_NOT_CONFIGURED', retryable: false }))).toBe(true);
    expect(isMissingTargetConfigError({ code: 'FEISHU_TARGET_NOT_CONFIGURED', retryable: false })).toBe(true);
    expect(isMissingTargetConfigError({ code: 'STATUS_OPTION_UNMAPPED' })).toBe(false);
    expect(isMissingTargetConfigError({ code: 'FIELD_VALUE_INVALID' })).toBe(false);
  });
});

describe('CLOSURE-01 映射适配器 × PKG-3 注册表 × Worker 契约', () => {
  test('target 无 aggregateType 且带 activity_kind 子 schema 时按 aggregateRow 映射，event. 源显式可读事件上下文', async () => {
    const registry = createFieldMapperRegistry({
      schemas: {
        'activity:daily_training': {
          schemaKey: 'activity:daily_training',
          aggregateType: 'activity',
          fields: [
            { source: 'record_no', target: '业务单号', type: 'text', required: true },
            { source: 'event.aggregate_id', target: '事件聚合ID', type: 'text' },
          ],
        },
      },
    });
    const adapter = createOutboxFieldMappingAdapter(registry);
    const aggregateRow = { id: 42, record_no: 'BIZ-REAL-42', activity_kind: 'daily_training' };
    const outboxRow = { id: 9, aggregate_type: 'activity', aggregate_id: '42', payload: { record_no: 'FAKE' } };
    const res = await adapter({ appToken: 'appX', tableId: 'tblX' }, outboxRow, { aggregateRow });
    expect(res.ok).toBe(true);
    expect(res.fields).toEqual({ 业务单号: 'BIZ-REAL-42', 事件聚合ID: '42' });
  });

  test('必填业务字段缺失 fail-closed：映射返回 retryable:false，经 Worker 包装后 isRetryableError=false 且绝不产生 fields', async () => {
    const registry = createFieldMapperRegistry({
      schemas: {
        activity: {
          aggregateType: 'activity',
          fields: [
            { source: 'record_no', target: '业务单号', type: 'text', required: true },
            { source: 'town', target: '乡镇', type: 'text' },
          ],
        },
      },
    });
    const adapter = createOutboxFieldMappingAdapter(registry);
    const res = await adapter(
      { appToken: 'appX', tableId: 'tblX' },
      { aggregate_type: 'activity', aggregate_id: '1' },
      { aggregateRow: { record_no: '  ', town: '甲镇' } }
    );
    expect(res.ok).toBe(false);
    expect(res.code).toBe('FIELD_VALUE_INVALID');
    expect(res.retryable).toBe(false);
    expect(res.fields).toBeUndefined();
    expect(isRetryableError(workerErrorFromMapped(res))).toBe(false);
  });

  test('适配器级 requiredFields 全空映射结果拦截与空对象拦截均不可重试', async () => {
    const adapter = createOutboxFieldMappingAdapter(
      { resolveOutboxFields: async () => ({ ok: true, fields: { 其他列: '非空值', 状态: '' } }) },
      { requiredFields: ['状态'] }
    );
    const res = await adapter({}, { aggregate_type: 'activity' }, { aggregateRow: { record_no: 'x' } });
    expect(res.code).toBe('MAPPING_REQUIRED_FIELD_EMPTY');
    expect(isRetryableError(workerErrorFromMapped(res))).toBe(false);

    const emptyAdapter = createOutboxFieldMappingAdapter({
      resolveOutboxFields: async () => ({ ok: true, fields: { A: '', B: null } }),
    });
    const emptyRes = await emptyAdapter({}, { aggregate_type: 'activity' }, { aggregateRow: { id: 1 } });
    expect(emptyRes.code).toBe('MAPPING_EMPTY_FIELDS');
    expect(emptyRes.retryable).toBe(false);
  });

  test('select 未配 optionMap → MAPPING_NOT_CONFIGURED（配置等待）；已配 optionMap 但值未命中 → STATUS_OPTION_UNMAPPED（不进配置等待）', async () => {
    const noOm = createFieldMapperRegistry({
      schemas: {
        activity: {
          aggregateType: 'activity',
          fields: [{ source: 'review_status', target: '审核状态', type: 'select' }],
        },
      },
    });
    const adapterNoOm = createOutboxFieldMappingAdapter(noOm);
    const resNoOm = await adapterNoOm({}, { aggregate_type: 'activity' }, { aggregateRow: { review_status: 'pending' } });
    expect(resNoOm.code).toBe('MAPPING_NOT_CONFIGURED');
    expect(isMissingTargetConfigError(workerErrorFromMapped(resNoOm))).toBe(true);

    const withOm = createFieldMapperRegistry({
      schemas: {
        activity: {
          aggregateType: 'activity',
          fields: [
            { source: 'review_status', target: '审核状态', type: 'select', optionMap: { pending: '待审核' } },
          ],
        },
      },
    });
    const adapterOm = createOutboxFieldMappingAdapter(withOm);
    const unmapped = await adapterOm({}, { aggregate_type: 'activity' }, { aggregateRow: { review_status: 'weird_value' } });
    expect(unmapped.code).toBe('STATUS_OPTION_UNMAPPED');
    expect(unmapped.retryable).toBe(false);
    expect(isMissingTargetConfigError(workerErrorFromMapped(unmapped))).toBe(false);
    expect(isRetryableError(workerErrorFromMapped(unmapped))).toBe(false);
  });

  test('registry 未就绪（INVALID_SYNC_SCHEMA）映射为 MAPPING_NOT_CONFIGURED；其他异常原样抛出', async () => {
    const { SyncSchemaConfigError } = require('../config/feishuSyncSchemas');
    const adapter = createOutboxFieldMappingAdapter(async () => {
      throw new SyncSchemaConfigError('bad schema');
    });
    const res = await adapter({}, { aggregate_type: 'activity' }, { aggregateRow: { id: 1 } });
    expect(res.code).toBe('MAPPING_NOT_CONFIGURED');
    expect(isMissingTargetConfigError(workerErrorFromMapped(res))).toBe(true);

    const boom = new Error('unexpected boom');
    const adapter2 = createOutboxFieldMappingAdapter(async () => { throw boom; });
    await expect(adapter2({}, { aggregate_type: 'activity' }, { aggregateRow: { id: 1 } })).rejects.toBe(boom);
  });
});

describe('CLOSURE-01 飞书目标双层白名单一致性契约', () => {
  test('Worker 层与 Client 层共用的 assertFeishuTargetAllowed 对黑白名单、envMode 互斥、显式白名单一致 fail-closed', () => {
    const prodEntry = [...PROD_FEISHU_TARGETS][0];
    const [prodApp, prodTbl] = prodEntry.split(':');
    expect(() => assertFeishuTargetAllowed({ appToken: prodApp, tableId: prodTbl, envMode: 'test', allowedTargets: [prodEntry] })).toThrow(
      expect.objectContaining({ code: 'PROD_TARGET_FORBIDDEN' })
    );

    const testKey = [...TEST_FEISHU_TARGETS][0];
    const [testApp, testTbl] = testKey.split(':');
    expect(() => assertFeishuTargetAllowed({ appToken: testApp, tableId: testTbl, envMode: 'prod', allowedTargets: [testKey] })).toThrow(
      expect.objectContaining({ code: 'TEST_TARGET_FORBIDDEN' })
    );

    const custom = { appToken: 'appIsolated', tableId: 'tblIsolated' };
    expect(() => assertFeishuTargetAllowed({ ...custom, envMode: 'test', allowedTargets: [] })).toThrow(
      expect.objectContaining({ code: 'TARGET_NOT_ALLOWED' })
    );
    expect(() => assertFeishuTargetAllowed({ ...custom, envMode: 'staging', allowedTargets: ['appIsolated:tblIsolated'] })).toThrow(
      expect.objectContaining({ code: 'INVALID_SYNC_ENV' })
    );
    expect(assertFeishuTargetAllowed({ ...custom, envMode: 'test', allowedTargets: ['appIsolated:tblIsolated'] })).toBe(true);
  });
});
