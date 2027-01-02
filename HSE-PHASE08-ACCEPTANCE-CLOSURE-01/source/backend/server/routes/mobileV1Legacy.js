/**
 * Sprint-04 小程序统一 Express v1 业务路由（挂载于 /api/mobile/v1）。
 * 外层已经过全局 authMiddleware 与 mobileAuthGuard（实时员工身份 + active 微信绑定 + 账号状态）。
 * 业务响应同时提供顶层兼容字段（旧页面 res.body.records/items 等）与规范 data 字段，禁止 mock/假成功。
 */
'use strict';

const express = require('express');
const svc = require('../services/mobileV1OpsService');

function send(res, result) {
  if (!result) return res.status(500).json({ code: 500, success: false, message: '服务无响应' });
  if (!result.ok) {
    return res.status(result.status || 400).json({
      code: result.code || 'REQUEST_FAILED',
      success: false,
      errorCode: result.code || 'REQUEST_FAILED',
      message: result.message || '请求失败',
      data: null,
    });
  }
  const data = result.data || {};
  return res.status(200).json({ code: 0, success: true, message: '操作成功', ...data, data });
}

function wrap(fn) {
  return async (req, res) => {
    try {
      const payload = req.method === 'POST' ? (req.body || {}) : (req.query || {});
      const result = await fn(req, payload);
      return send(res, result);
    } catch (err) {
      console.error('[mobileV1Legacy]', req.method, req.path, err && err.message);
      return res.status(500).json({ code: 500, success: false, errorCode: 'INTERNAL_SERVER_ERROR', message: '服务器内部错误', data: null });
    }
  };
}

function createMobileV1LegacyRouter({ db } = {}) {
  const getDb = () => db || require('../config/db').pool;
  const router = express.Router();
  const actor = (req) => req.actor || { userId: req.user && req.user.id };

  // A1：身份、个人资料、组织人员
  router.post('/account/password', wrap((req, body) => svc.changePassword(getDb(), actor(req), body.oldPassword || body.old_password, body.newPassword || body.new_password, body.confirmPassword !== undefined ? body.confirmPassword : body.confirm_password)));
  router.get('/roster', wrap((req, q) => svc.listRoster(getDb(), actor(req), q)));
  router.get('/org/subordinates', wrap((req, q) => svc.listSubordinates(getDb(), actor(req), q)));

  // A2：隐患全流程
  router.get('/hazard/detail', wrap((req, q) => svc.getHazardDetail(getDb(), actor(req), q.id || q.record_id)));
  router.get('/hazard/list', wrap((req, q) => svc.listHazards(getDb(), actor(req), q)));
  router.post('/hazard/ai-fill', wrap((req, body) => svc.hazardAiFill(getDb(), actor(req), body)));
  router.post('/hazard/assign', wrap((req, body) => svc.assignHazard(getDb(), actor(req), body)));
  router.get('/hazard/assignable', wrap((req, q) => svc.listHazardAssignable(getDb(), actor(req), q)));
  router.post('/hazard/rectify', wrap((req, body) => svc.rectifyHazard(getDb(), actor(req), body)));
  router.post('/hazard/review', wrap((req, body) => svc.reviewHazard(getDb(), actor(req), body)));
  router.post('/hazard/submit', wrap((req, body) => svc.submitHazard(getDb(), actor(req), body)));
  router.get('/hazard/todos', wrap((req, q) => svc.hazardTodos(getDb(), actor(req), q)));

  // A3：巡查、任务派发、汇总、待办
  router.get('/patrol/meta', wrap((req, q) => svc.getPatrolMeta(getDb(), actor(req), q)));
  router.get('/patrol/records', wrap((req, q) => (q.id || q.record_id ? svc.getPatrolRecord(getDb(), actor(req), q.id || q.record_id) : svc.listPatrolRecords(getDb(), actor(req), q))));
  router.post('/patrol/attach', wrap((req, body) => svc.attachPatrol(getDb(), actor(req), body)));
  router.post('/patrol/submit', wrap((req, body) => svc.submitPatrol(getDb(), actor(req), body)));
  router.post('/assign', wrap((req, body) => svc.createTask(getDb(), actor(req), body)));
  router.post('/assign/complete', wrap((req, body) => svc.completeTask(getDb(), actor(req), body)));
  router.get('/dispatched', wrap((req, q) => svc.listDispatched(getDb(), actor(req), q)));
  router.get('/summary', wrap((req, q) => svc.getSummary(getDb(), actor(req), q)));
  router.get('/inbox', wrap((req, q) => svc.listInbox(getDb(), actor(req), q)));

  // A4：培训业务
  router.post('/training/detail', wrap((req, body) => svc.trainingDetail(getDb(), actor(req), body)));
  router.post('/training/list', wrap((req, body) => svc.listTraining(getDb(), actor(req), body)));
  router.post('/training/submit', wrap((req, body) => svc.submitTraining(getDb(), actor(req), body)));
  router.post('/training/summary', wrap((req, body) => svc.trainingSummary(getDb(), actor(req), body)));
  router.post('/training/todos', wrap((req, body) => svc.trainingTodos(getDb(), actor(req), body)));
  router.post('/training/inspect/candidates', wrap((req, body) => svc.inspectCandidates(getDb(), actor(req), body)));
  router.post('/training/onboard/candidates', wrap((req, body) => svc.onboardCandidates(getDb(), actor(req), body)));
  router.post('/training/onboard/submit', wrap((req, body) => svc.submitOnboard(getDb(), actor(req), body)));
  router.post('/training/review', wrap((req, body) => svc.reviewTraining(getDb(), actor(req), body)));

  return router;
}

module.exports = createMobileV1LegacyRouter();
module.exports.createMobileV1LegacyRouter = createMobileV1LegacyRouter;