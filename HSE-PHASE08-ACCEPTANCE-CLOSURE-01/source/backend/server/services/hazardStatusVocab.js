/**
 * 隐患状态词表唯一口径（读取侧兼容别名）
 *
 * FIX-01 起该词表定义在 hazardService.js 内部；W1 统计口径统一后，
 * statisticsTrustService 也需要同一套「标准四态 + 历史兼容值」，
 * 为避免两处手写字面量漂移，抽到此模块作为唯一实现，hazardService 原样再导出。
 *
 * 约束：本表**只允许用于读取归一**（列表/统计/告警中心把历史存值映射回标准态），
 * 任何写路径都不得写入这些历史值。
 */

const HAZARD_STATUS = Object.freeze({
  DISCOVERED: 'discovered',
  PROCESSING: 'processing',
  PENDING_REVIEW: 'pending_review',
  CLOSED: 'closed',
});

const LEGACY_STATUS_READ_ONLY = Object.freeze({
  待处理: HAZARD_STATUS.DISCOVERED,
  发现: HAZARD_STATUS.DISCOVERED,
  未完成: HAZARD_STATUS.DISCOVERED,
  处理中: HAZARD_STATUS.PROCESSING,
  整改中: HAZARD_STATUS.PROCESSING,
  待整改: HAZARD_STATUS.PROCESSING,
  待复查: HAZARD_STATUS.PENDING_REVIEW,
  待验收: HAZARD_STATUS.PENDING_REVIEW,
  已关闭: HAZARD_STATUS.CLOSED,
  已整改: HAZARD_STATUS.CLOSED,
  已验收: HAZARD_STATUS.CLOSED,
  已完成: HAZARD_STATUS.CLOSED,
  已闭环: HAZARD_STATUS.CLOSED,
  completed: HAZARD_STATUS.CLOSED,
});

const CANONICAL_STATUSES = Object.freeze(Object.values(HAZARD_STATUS));

/** 是否为标准状态（可写入值） */
function isCanonicalStatus(status) {
  return CANONICAL_STATUSES.includes(status);
}

/** 读取归一：标准态原样返回；历史值映射到标准态；未知值原样返回（不臆造、不丢弃） */
function toCanonicalStatus(status) {
  if (!status) return status;
  if (isCanonicalStatus(status)) return status;
  return LEGACY_STATUS_READ_ONLY[status] || status;
}

/**
 * 某标准态在数据库中的**全部可读取值**（标准值在首位，其后为该态的历史兼容值）。
 */
function statusValuesOf(canonical) {
  const legacy = Object.keys(LEGACY_STATUS_READ_ONLY).filter(
    (k) => LEGACY_STATUS_READ_ONLY[k] === canonical,
  );
  return [canonical, ...legacy];
}

/** 「已解决」状态集合：closed + 该态全部历史兼容值（供统计/列表共用） */
const RESOLVED_STATUSES = Object.freeze(statusValuesOf(HAZARD_STATUS.CLOSED));

module.exports = {
  HAZARD_STATUS,
  LEGACY_STATUS_READ_ONLY,
  CANONICAL_STATUSES,
  RESOLVED_STATUSES,
  isCanonicalStatus,
  toCanonicalStatus,
  statusValuesOf,
};
