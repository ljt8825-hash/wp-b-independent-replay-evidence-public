/**
 * 目标责任书版本管理 —— 薄 controller（OBJECTIVES-TARGET-DATA-ENABLE-01）
 * 与 objectiveController.run() 同构：先 await service 描述符，再交 respond() 统一解释。
 * （respond 不接受 Promise；run 语义 = try{ await fn() }catch → error(-1)，此处保持一致。）
 */
const { respond } = require('./objectiveController');
const { error } = require('../middleware/response');
const service = require('../services/targetVersionService');

async function run(req, res, fn) {
  try {
    const r = await fn();
    respond(req, res, null, r);
  } catch {
    res.json(error(-1, '操作失败，请稍后重试'));
  }
}

async function versionList(req, res) {
  return run(req, res, () => service.versionList(req.query));
}
async function versionDetail(req, res) {
  return run(req, res, () => service.versionDetail(req.params.id));
}
async function versionCreate(req, res) {
  return run(req, res, () => service.versionCreate(req.body, req.user?.id));
}
async function versionUpdate(req, res) {
  return run(req, res, () => service.versionUpdate(req.params.id, req.body, req.user?.id));
}
async function versionSaveIndicators(req, res) {
  return run(req, res, () => service.versionSaveIndicators(req.params.id, req.body, req.user?.id));
}
async function versionActivate(req, res) {
  return run(req, res, () => service.versionActivate(req.params.id, req.user?.id));
}
async function versionArchive(req, res) {
  return run(req, res, () => service.versionArchive(req.params.id, req.user?.id));
}
async function versionVoid(req, res) {
  return run(req, res, () => service.versionVoid(req.params.id, req.user?.id));
}
async function versionDelete(req, res) {
  return run(req, res, () => service.versionDelete(req.params.id, req.user?.id));
}
async function versionStats(req, res) {
  return run(req, res, () => service.versionStats());
}
async function indicatorCatalog(req, res) {
  return run(req, res, () => service.indicatorCatalog());
}
async function orgOptions(req, res) {
  return run(req, res, () => service.orgOptions());
}

module.exports = {
  versionList,
  versionDetail,
  versionCreate,
  versionUpdate,
  versionSaveIndicators,
  versionActivate,
  versionArchive,
  versionVoid,
  versionDelete,
  versionStats,
  indicatorCatalog,
  orgOptions,
};
