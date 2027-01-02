/**
 * /api/mobile/v1/attachments —— R03 私有附件上传与授权下载路由
 * 外层 mobileV1.js 已执行全局 authMiddleware + mobileAuthGuard。
 * 默认 storage 惰性创建单例，避免模块加载时因缺 COS 环境变量导致 app 启动崩溃。
 */
'use strict';

const express = require('express');
const multer = require('multer');
const { pool } = require('../config/db');
const { success, error } = require('../middleware/response');
const { ATTACHMENT_MAX_BYTES, ERRORS, ContractError } = require('../constants/r03Contracts');
const { uploadAttachment, getAttachmentDownloadUrl } = require('../services/attachmentService');
const { createStorageFromEnv } = require('../services/attachmentStorage');

let cachedStorage;
function getDefaultStorage() {
  if (!cachedStorage) cachedStorage = createStorageFromEnv();
  return cachedStorage;
}

function sendRouteError(res, err) {
  if (err instanceof ContractError || (err && err.name === 'ContractError' && err.httpStatus)) {
    const status = err.httpStatus || 400;
    return res.status(status).json({
      ...error(status, err.message),
      errorCode: err.errorCode,
    });
  }
  // 内部异常仅记录服务端诊断元信息（不输出 SQL/密钥原文，不向前端泄露内部细节）
  console.warn('[mobileV1Attachments] 附件接口内部异常:', err && err.name ? err.name : 'Error', err && err.code ? err.code : '');
  return res.status(500).json({
    ...error(500, '服务器内部错误'),
    errorCode: 'INTERNAL_SERVER_ERROR',
  });
}

function createMobileAttachmentsRouter({ db = pool, storage, env, gcDb } = {}) {
  const router = express.Router();
  const getStorage = () => (storage || getDefaultStorage());

  const uploadSingle = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: ATTACHMENT_MAX_BYTES, files: 1 },
  }).single('file');

  router.post('/', (req, res, next) => {
    uploadSingle(req, res, (err) => {
      if (err) {
        if (err.code === 'LIMIT_FILE_SIZE') {
          return res.status(413).json({
            ...error(413, '图片大小不能超过 5MB'),
            errorCode: ERRORS.ATTACHMENT_TOO_LARGE,
          });
        }
        return res.status(400).json({
          ...error(400, '文件上传失败，请检查表单字段与文件数量'),
          errorCode: ERRORS.ATTACHMENT_INVALID_TYPE,
        });
      }
      return next();
    });
  }, async (req, res) => {
    try {
      if (!req.file) {
        throw new ContractError(400, ERRORS.ATTACHMENT_INVALID_TYPE, '请上传图片文件');
      }
      const actor = req.actor || { userId: req.user && req.user.id, employeeId: null };
      const result = await uploadAttachment({
        db,
        gcDb,
        storage: getStorage(),
        actor,
        file: req.file,
        slot: req.body && req.body.slot,
        env,
      });
      return res.status(201).json(success(result, '上传成功'));
    } catch (err) {
      return sendRouteError(res, err);
    }
  });

  router.get('/:id/url', async (req, res) => {
    try {
      const result = await getAttachmentDownloadUrl({
        db,
        storage: getStorage(),
        user: req.user,
        employeeId: req.actor && req.actor.employeeId,
        attachmentId: req.params.id,
      });
      return res.status(200).json(success(result, '获取成功'));
    } catch (err) {
      return sendRouteError(res, err);
    }
  });

  // 历史飞书 file_token → 已迁移 biz_attachments 的统一授权下载。
  // 未迁移或找不到映射时返回 404 + LEGACY_ATTACHMENT_NOT_MIGRATED，禁止直连飞书绕过统一鉴权。
  router.get('/legacy/:token/url', async (req, res) => {
    try {
      const legacyToken = String(req.params.token || '').trim();
      if (!legacyToken || legacyToken.length > 200) {
        throw new ContractError(400, 'INVALID_LEGACY_ATTACHMENT_TOKEN', '历史附件凭证无效');
      }
      const found = await db.query(
        `SELECT id
           FROM public.biz_attachments
          WHERE legacy_feishu_file_token = $1
            AND status NOT IN ('deleted', 'orphan')
          ORDER BY id ASC
          LIMIT 1`,
        [legacyToken]
      );
      const row = found.rows && found.rows[0];
      if (!row) {
        throw new ContractError(404, 'LEGACY_ATTACHMENT_NOT_MIGRATED', '历史附件尚未迁移到统一附件存储');
      }
      const result = await getAttachmentDownloadUrl({
        db,
        storage: getStorage(),
        user: req.user,
        employeeId: req.actor && req.actor.employeeId,
        attachmentId: String(row.id),
      });
      return res.status(200).json(success(result, '获取成功'));
    } catch (err) {
      return sendRouteError(res, err);
    }
  });

  return router;
}

module.exports = createMobileAttachmentsRouter();
module.exports.createMobileAttachmentsRouter = createMobileAttachmentsRouter;
