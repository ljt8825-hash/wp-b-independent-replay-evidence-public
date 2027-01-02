/**
 * 安全总览聚合 —— 薄 controller（HSE-SAFETY-OVERVIEW-REAL-IMPLEMENTATION-01）
 * 与 targetVersionController 同构：先 await service 描述符，再交 respond() 统一解释。
 * （respond 不接受 Promise；Promise 直传会落 default 分支返回 success(null)。）
 */
const { respond } = require('./objectiveController');
const { error } = require('../middleware/response');
const service = require('../services/safetyOverviewService');

/**
 * FIX-01 WP-02：整体数据库不可用描述符需要把稳定可识别语义
 * （reason=DATABASE_UNAVAILABLE / probe / affectedDomains）透传到客户端——
 * 共享 respond() 的 error 分支只透传 code+message，为不影响其他业务模块，
 * 在本 controller 内对这一种描述符做加字段透传（错误封套结构不变，仅加字段）。
 */
function sendOverallUnavailable(res, descriptor) {
  const e = descriptor.error;
  const envelope = error(e.code, e.message);
  envelope.reason = e.reason; // 'DATABASE_UNAVAILABLE'
  if (e.probe) envelope.probe = e.probe;
  if (e.affectedDomains) envelope.affectedDomains = e.affectedDomains;
  return res.json(envelope);
}

async function run(req, res, fn) {
  try {
    const r = await fn();
    if (r && r.__t === 'json' && r.error && r.error.reason === 'DATABASE_UNAVAILABLE') {
      return sendOverallUnavailable(res, r);
    }
    respond(req, res, null, r);
  } catch {
    res.json(error(-1, '操作失败，请稍后重试'));
  }
}

async function summary(req, res) {
  return run(req, res, () => service.summary(req.query));
}

module.exports = { summary };
