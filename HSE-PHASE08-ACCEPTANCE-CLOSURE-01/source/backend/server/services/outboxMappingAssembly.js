'use strict';

/**
 * Outbox → 飞书正式字段映射标准装配工厂（GAP-1 关闭）。
 *
 * 设计铁律（不猜任何飞书列名、选项或 GBD 规则）：
 * - 本模块不内置任何默认业务字段名、飞书列名、optionMap 或状态映射；
 * - 只把调用方显式注入的 registry / registryProvider / schemaConfig / schemaConfigProvider /
 *   schemaModuleProvider，或显式环境变量（OUTBOX_FIELD_RESOLVER_MODULE、OUTBOX_FIELD_SCHEMA_MODULE、
 *   既有 PKG-3 的 FEISHU_SYNC_SCHEMA_JSON）装配为 PKG-3 正式 outboxFieldMappingAdapter；
 * - 任何“未提供 / 未就绪 / 加载或编译异常”统一收敛为 MAPPING_NOT_CONFIGURED（retryable:false），
 *   由 Worker 的 MISSING_TARGET_CODES 配置退避通道处理（retry_wait、attempts 回退不增长、绝不进 dead）；
 * - 绝不回退 buildDefaultFieldsFromRow 之类的裸字段拼装。
 */

const fs = require('fs');
const path = require('path');
const NodeModule = require('module');

const {
  SyncSchemaConfigError,
  createFieldMapperRegistry,
  loadSyncSchemaConfigFromEnv,
} = require('../config/feishuSyncSchemas');
const { createOutboxFieldMappingAdapter } = require('./outboxFieldMappingAdapter');

const MAPPING_NOT_CONFIGURED = 'MAPPING_NOT_CONFIGURED';

function nonEmptyString(v) {
  return typeof v === 'string' && v.trim().length > 0;
}

function isPlainObject(v) {
  return Boolean(v && typeof v === 'object' && !Array.isArray(v));
}

function missingMappingResult(message) {
  return {
    ok: false,
    code: MAPPING_NOT_CONFIGURED,
    message: message || '字段映射配置未就绪',
    retryable: false,
  };
}

/**
 * 将 provider 返回值归一化为具备 resolveOutboxFields 的注册表（或 null 表示未配置）。
 * 支持：
 * - 已是注册表：{ resolveOutboxFields: fn }
 * - 包装对象：{ registry: {...} } 或 { schemaConfig: {...} }
 * - PKG-3 schema 配置：{ schemas: [...] | {key:spec} }、spec 数组、或直接 { [key]: spec }
 */
function toRegistry(candidate) {
  if (candidate == null) return null;
  if (typeof candidate.resolveOutboxFields === 'function') return candidate;
  if (candidate.registry != null) return toRegistry(candidate.registry);
  if (candidate.schemaConfig !== undefined) return createFieldMapperRegistry(candidate.schemaConfig);
  if (Array.isArray(candidate) || isPlainObject(candidate)) {
    return createFieldMapperRegistry(candidate);
  }
  return null;
}

/**
 * 创建标准字段映射装配（基于 PKG-3 正式适配器 + 显式 schema 来源）。
 *
 * @param {object} [options]
 * @param {object} [options.registry] 已编译的字段映射注册表（含 resolveOutboxFields）
 * @param {Function} [options.registryProvider] 每次事件动态求值 () => registry | schemaConfig | null
 * @param {object|Array} [options.schemaConfig] PKG-3 schema 配置（{ schemas } / { key: spec } / 数组）
 * @param {Function} [options.schemaConfigProvider] 每次事件动态求值 () => schemaConfig | null
 * @param {Function} [options.schemaModuleProvider] 每次事件加载模块 () => moduleExports（支持导出 registry/getRegistry/schemaConfig/schemas/default）
 * @param {string[]} [options.requiredFields] 额外必填目标字段 key（必须由调用方显式传入，无默认）
 * @returns {{ resolveOutboxFields: Function, getRegistry: Function }}
 */
function createOutboxMappingAssembly(options = {}) {
  const opts = isPlainObject(options) ? options : {};
  const hasSource = Boolean(
    opts.registry ||
      typeof opts.registryProvider === 'function' ||
      opts.schemaConfig !== undefined ||
      typeof opts.schemaConfigProvider === 'function' ||
      typeof opts.schemaModuleProvider === 'function'
  );

  async function guardedRegistryProvider() {
    if (!hasSource) return null;
    try {
      let raw = null;
      if (typeof opts.registryProvider === 'function') {
        raw = await opts.registryProvider();
      } else if (opts.registry) {
        raw = opts.registry;
      } else if (typeof opts.schemaConfigProvider === 'function') {
        raw = await opts.schemaConfigProvider();
        raw = raw && raw.schemas !== undefined && raw.ok !== undefined ? (raw.configured ? { schemas: raw.schemas } : null) : raw;
      } else if (opts.schemaConfig !== undefined) {
        raw = opts.schemaConfig;
      } else if (typeof opts.schemaModuleProvider === 'function') {
        const mod = await opts.schemaModuleProvider();
        raw = mod && mod.default !== undefined && mod.registry === undefined && mod.schemaConfig === undefined && mod.schemas === undefined && typeof mod.resolveOutboxFields !== 'function'
          ? mod.default
          : mod;
        if (mod && typeof mod.getRegistry === 'function' && raw === mod) {
          raw = await mod.getRegistry();
        } else if (mod && mod.registry !== undefined && raw === mod) {
          raw = mod.registry;
        } else if (mod && mod.schemaConfig !== undefined && raw === mod) {
          raw = mod.schemaConfig;
        } else if (mod && mod.schemas !== undefined && raw === mod && typeof mod.resolveOutboxFields !== 'function') {
          raw = { schemas: mod.schemas };
        }
      }
      return toRegistry(raw);
    } catch (err) {
      // 统一包装为 INVALID_SYNC_SCHEMA：正式适配器据此归为 MAPPING_NOT_CONFIGURED 配置等待，绝不落普通死信或普通重试
      throw new SyncSchemaConfigError(
        `字段映射 schema 加载/编译失败：${(err && err.message) || String(err)}`
      );
    }
  }

  const resolveOutboxFields = createOutboxFieldMappingAdapter(guardedRegistryProvider, {
    requiredFields: Array.isArray(opts.requiredFields) ? opts.requiredFields : [],
    missingMappingRetryable: false,
  });

  return {
    resolveOutboxFields,
    getRegistry: guardedRegistryProvider,
  };
}

/**
 * 将加载器包装为容错映射解析器：模块缺失/语法错误/未导出函数时返回 MAPPING_NOT_CONFIGURED（配置等待），
 * 不向外抛出未分类异常；配置补齐后下一次调用自动重新加载恢复。
 */
function createModuleResolverFromLoader(loadFn) {
  if (typeof loadFn !== 'function') {
    throw new TypeError('createModuleResolverFromLoader: loadFn 必须为函数');
  }
  return async function resolveOutboxFieldsFromModule(target, outboxEventRow, ctx) {
    let mod;
    try {
      mod = await loadFn();
    } catch (err) {
      return missingMappingResult(
        `字段映射模块加载失败（配置等待）：${(err && err.message) || String(err)}`
      );
    }
    const fn =
      typeof mod === 'function'
        ? mod
        : mod && typeof mod.resolveOutboxFields === 'function'
          ? mod.resolveOutboxFields
          : mod && typeof mod.default === 'function'
            ? mod.default
            : null;
    if (!fn) {
      return missingMappingResult('字段映射模块未导出 resolveOutboxFields 函数（配置等待）');
    }
    const res = await fn(target, outboxEventRow, ctx);
    if (!res || typeof res !== 'object') {
      return {
        ok: false,
        code: 'INVALID_FIELD_RESOLVER_RESULT',
        message: '字段映射模块返回非法结果（期望 { ok, ... } 对象）',
        retryable: false,
      };
    }
    return res;
  };
}

/**
 * 按模块路径创建动态映射解析器：每次事件清除该模块 require 缓存后重新 require，
 * 使“文件原本不存在/内容错误 → 运维补齐或修正文件”无需重启进程即可生效。
 */
/**
 * 绕过 require.cache / 测试运行器模块缓存，直接按磁盘最新源码编译 CommonJS 模块，
 * 保证运维补齐或修改模块文件后同一进程无需重启即可生效。
 */
function loadFreshCommonJsModule(modulePath) {
  const absCandidate = path.resolve(modulePath);
  const resolved =
    fs.existsSync(absCandidate) && fs.statSync(absCandidate).isFile()
      ? absCandidate
      : NodeModule._resolveFilename(modulePath, module);
  const source = fs.readFileSync(resolved, 'utf8');
  const m = new NodeModule(resolved, module);
  m.filename = resolved;
  m.paths = NodeModule._nodeModulePaths(path.dirname(resolved));
  m._compile(source, resolved);
  return m.exports;
}

function createEnvModuleFieldResolver(modulePath) {
  return createModuleResolverFromLoader(() => loadFreshCommonJsModule(modulePath));
}

/**
 * 统一解析 Worker 字段映射来源（显式 DI > 环境变量模块 > schema/registry 注入或环境变量 schema > undefined）。
 * 返回 undefined 时由 Worker 内部 fail-closed 守卫拦截（同样 MAPPING_NOT_CONFIGURED，零裸映射）。
 */
function buildOutboxMappingResolver({ env = process.env, overrides = {} } = {}) {
  const sourceEnv = env || {};
  const ov = isPlainObject(overrides) ? overrides : {};

  if (typeof ov.resolveOutboxFields === 'function') {
    return ov.resolveOutboxFields;
  }
  if (nonEmptyString(sourceEnv.OUTBOX_FIELD_RESOLVER_MODULE)) {
    return createEnvModuleFieldResolver(sourceEnv.OUTBOX_FIELD_RESOLVER_MODULE.trim());
  }

  const schemaModulePath = nonEmptyString(sourceEnv.OUTBOX_FIELD_SCHEMA_MODULE)
    ? sourceEnv.OUTBOX_FIELD_SCHEMA_MODULE.trim()
    : null;
  const hasEnvSchemaJson = nonEmptyString(sourceEnv.FEISHU_SYNC_SCHEMA_JSON);
  const hasOverrideSource = Boolean(
    ov.schemaRegistry ||
      typeof ov.schemaRegistryProvider === 'function' ||
      ov.schemaConfig !== undefined ||
      typeof ov.schemaConfigProvider === 'function'
  );

  if (!hasOverrideSource && !schemaModulePath && !hasEnvSchemaJson) {
    return undefined;
  }

  const assemblyOpts = {
    registry: ov.schemaRegistry,
    registryProvider: typeof ov.schemaRegistryProvider === 'function' ? ov.schemaRegistryProvider : undefined,
    requiredFields: Array.isArray(ov.mappingRequiredFields) ? ov.mappingRequiredFields : undefined,
  };

  if (assemblyOpts.registry || assemblyOpts.registryProvider) {
    // registry 来源优先
  } else if (ov.schemaConfig !== undefined) {
    assemblyOpts.schemaConfig = ov.schemaConfig;
  } else if (typeof ov.schemaConfigProvider === 'function') {
    assemblyOpts.schemaConfigProvider = ov.schemaConfigProvider;
  } else if (schemaModulePath) {
    assemblyOpts.schemaModuleProvider = () => loadFreshCommonJsModule(schemaModulePath);
  } else if (hasEnvSchemaJson) {
    // 复用 PKG-3 官方环境变量加载器，每次事件重新读取 env，使补齐 FEISHU_SYNC_SCHEMA_JSON 后无需重启恢复
    assemblyOpts.schemaConfigProvider = () => {
      const loaded = loadSyncSchemaConfigFromEnv(sourceEnv);
      if (!loaded.ok) {
        throw new SyncSchemaConfigError(loaded.error || 'FEISHU_SYNC_SCHEMA_JSON 配置不合法');
      }
      return loaded.configured ? { schemas: loaded.schemas } : null;
    };
  }

  return createOutboxMappingAssembly(assemblyOpts).resolveOutboxFields;
}

module.exports = {
  createOutboxMappingAssembly,
  createModuleResolverFromLoader,
  createEnvModuleFieldResolver,
  buildOutboxMappingResolver,
  loadFreshCommonJsModule,
  MAPPING_NOT_CONFIGURED,
};
