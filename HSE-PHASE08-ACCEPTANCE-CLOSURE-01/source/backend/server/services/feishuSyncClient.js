'use strict';

/**
 * 脱敏错误消息：去除 token / secret / Authorization 等敏感片段并截断至 2000 字符。
 * Worker 落库 last_error 前也必须调用，避免凭证写入数据库或管理端页面。
 */
function sanitizeErrorMessage(msg) {
  let text = '';
  if (msg == null) return '';
  if (msg instanceof Error) {
    text = msg.message || String(msg);
  } else {
    text = String(msg);
  }

  text = text
    .replace(/(authorization\s*:\s*)(?:bearer\s+)?[^\s,;"']+/gi, '$1[REDACTED]')
    .replace(/\bbearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer [REDACTED]')
    .replace(
      /(["']?(?:access_token|tenant_access_token|refresh_token|token|app_secret|secret)["']?\s*[=:]\s*["']?)([^"'\s&,;}\]]+)(["']?)/gi,
      '$1[REDACTED]$3'
    )
    .replace(/("(?:[^"]*(?:token|secret)[^"]*)"\s*:\s*")[^"]*(")/gi, '$1[REDACTED]$2');

  return text.slice(0, 2000);
}

class FeishuSyncError extends Error {
  constructor(message, { retryable = true, httpStatus, code } = {}) {
    const safe = sanitizeErrorMessage(message);
    super(safe);
    this.name = 'FeishuSyncError';
    this.retryable = Boolean(retryable);
    this.httpStatus = httpStatus;
    this.code = code;
    this.safeMessage = safe;
  }
}

const MAIN_PROD_BASE = 'WX9TbTqJKa7sywsgrU4cVoKdnXb';
const WEEKLY_PROD_BASE = 'BDEZbeKIyamlzvso4Yhcv601nLg';

const PROD_FEISHU_TARGETS = new Set([
  `${MAIN_PROD_BASE}:tbl5QiCv5Qbal044`,
  `${MAIN_PROD_BASE}:tbl8HRLDUoc2cGLH`,
  `${WEEKLY_PROD_BASE}:tbl3MFCHnsi1Oe8M`,
  `${MAIN_PROD_BASE}:tblvH1VPQNeeU8t8`,
  `${MAIN_PROD_BASE}:tblxb7cl6P8z4SlR`,
  `${MAIN_PROD_BASE}:tblnyMjxtxjpP08q`,
  // 旧废弃正式周例会表同样禁止在 test 模式写入
  `${MAIN_PROD_BASE}:tblKZx8zsgaDRcf0`,
]);

const TEST_FEISHU_TABLE_IDS = new Set([
  'tblZxkMgTYPeqBCT',
  'tblxHeIFr2KJBhZT',
  'tbl41xfzuqGpEelz',
  'tblXoxls7KtW6Sjf',
  'tblWpqMYLDE3CcSS',
  'tblIdlh4fi5121do',
]);

const TEST_FEISHU_TARGETS = new Set(
  [...TEST_FEISHU_TABLE_IDS].map((tableId) => `${MAIN_PROD_BASE}:${tableId}`)
);

function assertFeishuTargetAllowed({ appToken, tableId, envMode = 'test', allowedTargets = [] } = {}) {
  if (typeof appToken !== 'string' || !appToken.trim() || typeof tableId !== 'string' || !tableId.trim()) {
    throw new FeishuSyncError('飞书目标 appToken/tableId 不能为空', {
      retryable: false,
      code: 'INVALID_FEISHU_TARGET',
    });
  }

  const normalizedApp = appToken.trim();
  const normalizedTable = tableId.trim();
  const key = `${normalizedApp}:${normalizedTable}`;

  if (envMode === 'test' && PROD_FEISHU_TARGETS.has(key)) {
    throw new FeishuSyncError('拒绝在 test 模式写生产飞书表', {
      retryable: false,
      code: 'PROD_TARGET_FORBIDDEN',
    });
  }

  if (envMode === 'prod' && (TEST_FEISHU_TABLE_IDS.has(normalizedTable) || TEST_FEISHU_TARGETS.has(key))) {
    throw new FeishuSyncError('拒绝在 prod 模式写测试飞书表', {
      retryable: false,
      code: 'TEST_TARGET_FORBIDDEN',
    });
  }

  if (envMode !== 'test' && envMode !== 'prod') {
    throw new FeishuSyncError(`非法的飞书同步环境模式: ${String(envMode)}`, {
      retryable: false,
      code: 'INVALID_SYNC_ENV',
    });
  }

  const whitelist = Array.isArray(allowedTargets) ? allowedTargets : [];
  if (whitelist.length === 0 || !whitelist.includes(key)) {
    throw new FeishuSyncError(`目标飞书表 ${key} 不在显式白名单 allowedTargets 内（fail-closed）`, {
      retryable: false,
      code: 'TARGET_NOT_ALLOWED',
    });
  }

  return true;
}

/**
 * 纯内存 Mock 飞书客户端（不发起任何网络请求）。
 * 用于验证 Search-Before-Create、远端成功后本地崩溃、404 人工删行等场景。
 */
class MockFeishuClient {
  constructor(options = {}) {
    this.records = new Map();
    this.calls = [];
    this.failures = [];
    this.hooks = options.hooks || {};
    this.failAfterCreate = options.failAfterCreate || null;
    this._seq = 0;
  }

  failNext(method, error) {
    this.failures.push({ method, error, afterWrite: false });
  }

  failNextAfterWrite(method, error) {
    this.failures.push({ method, error, afterWrite: true });
  }

  // 兼容别名：模拟写入成功后响应丢失
  failNextAfterCommit(method, error) {
    this.failNextAfterWrite(method, error);
  }

  _peekFailure(method) {
    return this.failures.find((f) => f.method === method) || null;
  }

  _takeFailure(method, afterWrite) {
    const idx = this.failures.findIndex(
      (f) => f.method === method && Boolean(f.afterWrite) === Boolean(afterWrite)
    );
    if (idx === -1) return null;
    const [entry] = this.failures.splice(idx, 1);
    return entry;
  }

  async searchRecords({ appToken, tableId, fieldName, value }) {
    this.calls.push({ method: 'searchRecords', appToken, tableId, fieldName, value });
    if (this.hooks.beforeSearch) {
      await this.hooks.beforeSearch({ appToken, tableId, fieldName, value });
    }
    const failure = this._takeFailure('searchRecords', false);
    if (failure) throw failure.error;

    const items = [];
    for (const rec of this.records.values()) {
      if (
        rec.appToken === appToken &&
        rec.tableId === tableId &&
        rec.fields &&
        String(rec.fields[fieldName]) === String(value)
      ) {
        items.push({ record_id: rec.record_id, fields: { ...rec.fields } });
      }
    }
    return { items };
  }

  async createRecord({ appToken, tableId, fields }) {
    this.calls.push({ method: 'createRecord', appToken, tableId, fields: { ...(fields || {}) } });
    if (this.hooks.beforeCreate) {
      await this.hooks.beforeCreate({ appToken, tableId, fields, client: this });
    }
    const beforeFailure = this._takeFailure('createRecord', false);
    if (beforeFailure) throw beforeFailure.error;

    this._seq += 1;
    const recordId = `rec_${this._seq}`;
    this.records.set(recordId, {
      record_id: recordId,
      appToken,
      tableId,
      fields: { ...(fields || {}) },
    });

    const afterFailure = this._takeFailure('createRecord', true);
    if (afterFailure) throw afterFailure.error;
    if (this.failAfterCreate) {
      const configured = this.failAfterCreate;
      this.failAfterCreate = null;
      throw configured instanceof Error ? configured : new Error('failAfterCreate');
    }

    return { recordId };
  }

  async updateRecord({ appToken, tableId, recordId, fields }) {
    this.calls.push({
      method: 'updateRecord',
      appToken,
      tableId,
      recordId,
      fields: { ...(fields || {}) },
    });
    if (this.hooks.beforeUpdate) {
      await this.hooks.beforeUpdate({ appToken, tableId, recordId, fields });
    }
    const failure = this._takeFailure('updateRecord', false);
    if (failure) throw failure.error;

    const existing = this.records.get(recordId);
    if (!existing || existing.appToken !== appToken || existing.tableId !== tableId) {
      throw new FeishuSyncError('record not found', {
        retryable: false,
        httpStatus: 404,
        code: 1254043,
      });
    }

    existing.fields = { ...existing.fields, ...(fields || {}) };
    return { recordId };
  }

  countCreates() {
    return this.calls.filter((c) => c.method === 'createRecord').length;
  }

  countUpdates() {
    return this.calls.filter((c) => c.method === 'updateRecord').length;
  }

  countSearches() {
    return this.calls.filter((c) => c.method === 'searchRecords').length;
  }
}

/**
 * PKG-3：与 Worker 现有客户端接口兼容的真实 HTTP 飞书同步客户端适配器工厂。
 * - 保留 MockFeishuClient 与全部既有导出不变；
 * - 内部委托 feishuBitableClient（继承 FeishuSyncError，带 category/retryable/httpStatus/feishuCode）；
 * - 严格使用显式传入的 fields / 映射编译结果，不做任何默认字段猜测或中英文双写。
 *
 * @param {object} options
 * @param {object} [options.bitableClient] 可注入已构建的 Bitable 客户端（测试/高级 DI 用）
 * @param {string} [options.appId]
 * @param {string} [options.appSecret]
 * @param {string} [options.envMode='test']
 * @param {Array<string|{appToken:string,tableId:string}>} [options.allowedTargets=[]]
 * @param {Function} [options.fetchImpl] 注入的 fetch 实现（单测全部注入 mock）
 * @param {Function} [options.sleepFn] 注入的退避 sleep（单测零真实等待）
 */
function createHttpFeishuSyncClient(options = {}) {
  // 延迟 require 避免与 feishuBitableClient 顶层引用 FeishuSyncError 形成加载期环依赖
  const { createFeishuBitableClient } = require('./feishuBitableClient');
  const bitable =
    options.bitableClient && typeof options.bitableClient === 'object'
      ? options.bitableClient
      : createFeishuBitableClient(options);

  for (const method of ['searchRecords', 'createRecord', 'updateRecord']) {
    if (typeof bitable[method] !== 'function') {
      throw new FeishuSyncError(`feishuBitableClient 缺少必要方法 ${method}`, {
        retryable: false,
        code: 'INVALID_FEISHU_CLIENT_ADAPTER',
      });
    }
  }

  const adapter = {
    bitableClient: bitable,
    searchRecords: (args) => bitable.searchRecords(args),
    createRecord: (args) => bitable.createRecord(args),
    updateRecord: (args) => bitable.updateRecord(args),
    getTenantAccessToken: (opts) =>
      typeof bitable.getTenantAccessToken === 'function'
        ? bitable.getTenantAccessToken(opts)
        : Promise.reject(new FeishuSyncError('底层客户端不支持 getTenantAccessToken', { retryable: false })),
    clearTokenCache: () => {
      if (typeof bitable.clearTokenCache === 'function') bitable.clearTokenCache();
    },
  };

  // 可选方法仅在底层支持时暴露（与 WP-B 关于 listFields 探测约定一致）
  for (const optionalMethod of ['batchCreateRecords', 'listFields', 'uploadMedia', 'downloadMedia']) {
    if (typeof bitable[optionalMethod] === 'function') {
      adapter[optionalMethod] = (args) => bitable[optionalMethod](args);
    }
  }

  /**
   * 可选目标表字段 schema 自检：验证显式声明的字段在飞书真实存在且 ui_type 兼容。
   * 仅在 feishuClient.listFields 为函数时调用（MockFeishuClient 无此方法，不破坏既有测试）。
   */
  adapter.verifyTargetSchema = async function verifyTargetSchema({
    appToken,
    tableId,
    expectedFields = [],
    expectedTypes = {},
  } = {}) {
    assertFeishuTargetAllowed({
      appToken,
      tableId,
      envMode: options.envMode || 'test',
      allowedTargets: bitable.allowedTargets || options.allowedTargets || [],
    });
    if (typeof bitable.listFields !== 'function') {
      return { ok: false, code: 'SCHEMA_PROBE_UNSUPPORTED', retryable: false, message: '客户端不支持 listFields' };
    }
    const res = await bitable.listFields({ appToken, tableId });
    const items = Array.isArray(res && res.items) ? res.items : Array.isArray(res) ? res : [];
    const byName = new Map(items.map((f) => [String(f.field_name || f.fieldName || ''), f]));
    const missing = [];
    const typeMismatch = [];
    for (const name of expectedFields) {
      if (!byName.has(name)) missing.push(name);
    }
    const uiTypeMap = {
      text: ['Text', 'text'],
      number: ['Number', 'number'],
      datetime: ['DateTime', 'datetime'],
      select: ['SingleSelect', 'select', 'Text'],
      multi_select: ['MultiSelect', 'multi_select'],
      bool: ['Checkbox', 'bool'],
      boolean: ['Checkbox', 'bool'],
    };
    for (const [name, type] of Object.entries(expectedTypes || {})) {
      const f = byName.get(name);
      if (!f) continue;
      const allowedUi = uiTypeMap[type];
      if (allowedUi && f.ui_type && !allowedUi.includes(f.ui_type)) {
        typeMismatch.push({ field: name, expected: type, actualUiType: f.ui_type });
      }
    }
    return {
      ok: missing.length === 0 && typeMismatch.length === 0,
      code: missing.length === 0 && typeMismatch.length === 0 ? null : 'TARGET_SCHEMA_MISMATCH',
      retryable: false,
      missing,
      typeMismatch,
    };
  };

  return adapter;
}

module.exports = {
  FeishuSyncError,
  sanitizeErrorMessage,
  PROD_FEISHU_TARGETS,
  TEST_FEISHU_TABLE_IDS,
  TEST_FEISHU_TARGETS,
  TEST_FEISHU_BLACKLIST: TEST_FEISHU_TABLE_IDS,
  assertFeishuTargetAllowed,
  MockFeishuClient,
  createHttpFeishuSyncClient,
};
