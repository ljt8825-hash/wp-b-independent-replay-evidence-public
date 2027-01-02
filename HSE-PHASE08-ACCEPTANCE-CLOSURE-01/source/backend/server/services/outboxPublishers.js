'use strict';

/**
 * 四域统一 Outbox 入队薄封装（纯函数、无副作用猜测）。
 *
 * 约定：
 *   - 第一个参数必须是当前业务事务的 client（由 enqueueOutbox 内部 assertTransactionClient 强制校验）；
 *   - 每个域函数固定对应的 AGGREGATE_TYPES 枚举值，调用方只需显式提供 aggregateId 与 syncRevision；
 *   - 不做字段映射猜测：不自动从业务行挑列、不猜测 syncRevision；
 *   - 支持通过 options.enqueueFn（或 params.enqueueFn）注入自定义入队实现，默认使用 syncOutboxService.enqueueOutbox。
 */

const { AGGREGATE_TYPES, OUTBOX_EVENT_TYPE } = require('../constants/r03Contracts');
const syncOutboxService = require('./syncOutboxService');

function makePublisher(aggregateType, idAliases) {
  return async function enqueueDomainOutbox(client, params = {}, options = {}) {
    const opts = options && typeof options === 'object' ? options : {};
    let aggregateId = params.aggregateId;
    if (aggregateId === undefined || aggregateId === null) {
      for (const key of idAliases) {
        if (params[key] !== undefined && params[key] !== null) {
          aggregateId = params[key];
          break;
        }
      }
    }
    const enqueueFn =
      opts.enqueueFn || params.enqueueFn || syncOutboxService.enqueueOutbox;
    return enqueueFn(client, {
      aggregateType,
      aggregateId,
      syncRevision: params.syncRevision,
      eventType: params.eventType || OUTBOX_EVENT_TYPE.UPSERT,
      payload: params.payload !== undefined ? params.payload : {},
    });
  };
}

const enqueueActivityOutbox = makePublisher(AGGREGATE_TYPES.ACTIVITY, ['activityId', 'id']);
const enqueueInductionLedgerOutbox = makePublisher(AGGREGATE_TYPES.INDUCTION_LEDGER, [
  'employeeId',
]);
const enqueuePatrolOutbox = makePublisher(AGGREGATE_TYPES.PATROL, ['patrolId', 'recordId']);
const enqueueHazardOutbox = makePublisher(AGGREGATE_TYPES.HAZARD, ['hazardId']);

module.exports = {
  enqueueActivityOutbox,
  enqueueInductionLedgerOutbox,
  enqueuePatrolOutbox,
  enqueueHazardOutbox,
  // 语义别名（供习惯 publish 命名的调用方使用，行为完全一致）
  publishActivityOutbox: enqueueActivityOutbox,
  publishInductionLedgerOutbox: enqueueInductionLedgerOutbox,
  publishPatrolOutbox: enqueuePatrolOutbox,
  publishHazardOutbox: enqueueHazardOutbox,
};
