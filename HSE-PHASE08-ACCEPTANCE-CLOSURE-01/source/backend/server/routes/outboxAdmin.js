'use strict';

const express = require('express');
const { pool } = require('../config/db');
const { success, error } = require('../middleware/response');
const { requireRole } = require('../middleware/auth');
const { ContractError, OUTBOX_STATUS } = require('../constants/r03Contracts');
const { getOutboxStats } = require('../services/syncOutboxService');
const { replayOutboxEvents } = require('../workers/feishuOutboxWorker');

const REPLAY_MODES = new Set(['retry', 'relink_remote']);

function parsePagination(query = {}) {
  let limit = 50;
  if (query.limit !== undefined) {
    const n = Number(query.limit);
    if (!Number.isInteger(n) || n < 1 || n > 100) {
      throw new ContractError(400, 'OUTBOX_PAGINATION_INVALID', 'limit 必须是 1~100 的整数');
    }
    limit = n;
  }

  let beforeId = null;
  if (query.beforeId !== undefined && query.beforeId !== null && String(query.beforeId) !== '') {
    const raw = String(query.beforeId).trim();
    if (!/^[1-9]\d*$/.test(raw) || !Number.isSafeInteger(Number(raw))) {
      throw new ContractError(400, 'OUTBOX_PAGINATION_INVALID', 'beforeId 必须是正整数');
    }
    beforeId = raw;
  }
  return { limit, beforeId };
}

function mapOutboxRow(r) {
  return {
    ...r,
    id: r.id != null ? String(r.id) : r.id,
    aggregate_id: r.aggregate_id != null ? String(r.aggregate_id) : r.aggregate_id,
    sync_revision: r.sync_revision != null ? Number(r.sync_revision) : r.sync_revision,
  };
}

/**
 * 创建 Outbox 管理路由。
 * 权限底线：全部接口限 admin / system_admin（普通角色一律 403，未登录 401）。
 * hse_manager 是否开放只读看板查看权限属于 GBD-04（BUSINESS_DECISION_REQUIRED），本包不擅自放开。
 */
function createOutboxAdminRouter({ dbPool = pool } = {}) {
  const router = express.Router();

  // 全局 /api 已挂 authMiddleware，本路由再强制管理员角色（router.use 挂载路径与参数写法兼容两种）
  router.use(requireRole('admin', 'system_admin'));

  router.get('/stats', async (req, res) => {
    try {
      const stats = await getOutboxStats({ dbPool });
      return res.json(success(stats));
    } catch (err) {
      const status = err.httpStatus || 500;
      return res.status(status).json({
        ...error(status, status === 500 ? '服务器内部错误' : err.message),
        errorCode: err.errorCode || 'OUTBOX_STATS_FAILED',
      });
    }
  });

  router.get('/dead', async (req, res) => {
    try {
      // 未传分页参数时保持既有 LIMIT 100 查询契约；传 limit / beforeId 时走游标分页，避免老数据被截断
      let rows;
      if (req.query && (req.query.limit !== undefined || req.query.beforeId !== undefined)) {
        const { limit, beforeId } = parsePagination(req.query);
        const result = await dbPool.query(
          `SELECT id, aggregate_type, aggregate_id, sync_revision, event_type, status,
                  attempts, reclaim_count, next_retry_at, last_error, payload, created_at, processed_at
             FROM public.pg_sync_outbox
            WHERE status = $1
              AND ($2::bigint IS NULL OR id < $2::bigint)
            ORDER BY id DESC
            LIMIT $3::int`,
          [OUTBOX_STATUS.DEAD, beforeId, limit]
        );
        rows = result.rows || [];
      } else {
        const result = await dbPool.query(
          `SELECT id, aggregate_type, aggregate_id, sync_revision, event_type, status,
                  attempts, reclaim_count, next_retry_at, last_error, payload, created_at, processed_at
             FROM public.pg_sync_outbox
            WHERE status = $1
            ORDER BY processed_at DESC NULLS LAST, id DESC
            LIMIT 100`,
          [OUTBOX_STATUS.DEAD]
        );
        rows = result.rows || [];
      }
      return res.json(success(rows.map(mapOutboxRow)));
    } catch (err) {
      const status = err instanceof ContractError ? err.httpStatus || 400 : 500;
      return res.status(status).json({
        ...error(status, status === 500 ? '服务器内部错误' : err.message),
        errorCode: err.errorCode || 'OUTBOX_DEAD_LIST_FAILED',
      });
    }
  });

  // 人工复核清单：external_record_map 中 sync_status 为 manual_review / error 的映射（含远端 404、重复键等）
  router.get('/manual-review', async (req, res) => {
    try {
      const { limit, beforeId } = parsePagination(req.query || {});
      const result = await dbPool.query(
        `SELECT m.id, m.biz_type, m.pg_table, m.pg_id, m.feishu_app_token, m.feishu_table_id,
                m.feishu_record_id, m.last_synced_sync_revision, m.sync_status, m.last_error,
                m.created_at, m.updated_at,
                o.id AS last_outbox_id, o.status AS last_outbox_status
           FROM public.external_record_map m
           LEFT JOIN LATERAL (
             SELECT ob.id, ob.status
               FROM public.pg_sync_outbox ob
              WHERE ob.aggregate_type = m.biz_type
                AND ob.aggregate_id = m.pg_id
              ORDER BY ob.id DESC
              LIMIT 1
           ) o ON true
          WHERE m.sync_status IN ('manual_review', 'error')
            AND ($1::bigint IS NULL OR m.id < $1::bigint)
          ORDER BY m.id DESC
          LIMIT $2::int`,
        [beforeId, limit]
      );
      const rows = (result.rows || []).map((r) => ({
        ...r,
        id: r.id != null ? String(r.id) : r.id,
        pg_id: r.pg_id != null ? String(r.pg_id) : r.pg_id,
        last_synced_sync_revision:
          r.last_synced_sync_revision != null ? Number(r.last_synced_sync_revision) : r.last_synced_sync_revision,
        last_outbox_id: r.last_outbox_id != null ? String(r.last_outbox_id) : r.last_outbox_id,
      }));
      return res.json(success(rows));
    } catch (err) {
      const status = err instanceof ContractError ? err.httpStatus || 400 : 500;
      return res.status(status).json({
        ...error(status, status === 500 ? '服务器内部错误' : err.message),
        errorCode: err.errorCode || 'OUTBOX_MANUAL_REVIEW_FAILED',
      });
    }
  });

  // 重放：仅 admin / system_admin 可达；显式 dryRun:true 只读预检；
  // mode='relink_remote' 在同一事务内精确清除对应业务 map 旧远端指针后重排 pending（防 404 死循环）。
  router.post('/replay', async (req, res) => {
    try {
      const body = req.body || {};
      if (body.dryRun !== undefined && typeof body.dryRun !== 'boolean') {
        throw new ContractError(400, 'OUTBOX_REPLAY_INVALID_PARAMS', 'dryRun 必须是布尔值');
      }
      if (body.mode !== undefined && !REPLAY_MODES.has(body.mode)) {
        throw new ContractError(400, 'OUTBOX_REPLAY_INVALID_MODE', "mode 仅支持 'retry' 或 'relink_remote'");
      }
      if (body.clearRemotePointer !== undefined && typeof body.clearRemotePointer !== 'boolean') {
        throw new ContractError(400, 'OUTBOX_REPLAY_INVALID_PARAMS', 'clearRemotePointer 必须是布尔值');
      }

      const result = await replayOutboxEvents({
        dbPool,
        ids: body.ids,
        actorUserId: req.user && req.user.id,
        mode: body.mode || 'retry',
        dryRun: body.dryRun === true,
        clearRemotePointer: body.clearRemotePointer === true,
      });
      return res.json(success(result, result.dryRun ? '重放预检通过（未写入）' : '重放成功'));
    } catch (err) {
      const isContract = err instanceof ContractError;
      const status = isContract ? err.httpStatus : err.httpStatus || 500;
      const message = status === 500 ? '服务器内部错误' : err.message;
      return res.status(status).json({
        ...error(status, message),
        errorCode: err.errorCode || 'OUTBOX_REPLAY_FAILED',
      });
    }
  });

  return router;
}

const defaultRouter = createOutboxAdminRouter({ dbPool: pool });
module.exports = defaultRouter;
module.exports.createOutboxAdminRouter = createOutboxAdminRouter;
module.exports.replayOutboxEvents = replayOutboxEvents;
