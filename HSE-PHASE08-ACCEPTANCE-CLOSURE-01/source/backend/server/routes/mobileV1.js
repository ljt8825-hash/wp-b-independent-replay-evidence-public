/**
 * R03 小程序统一移动端聚合路由（挂载于 /api/mobile/v1，全局已先经过 /api authMiddleware）。
 * 所有端点均经过 mobileAuthGuard（实时 users.is_active + employee 未软删 + 绑定 active 一致性）。
 */
'use strict';

const express = require('express');
const { mobileAuthGuard } = require('../middleware/mobileAuth');

const router = express.Router();

router.use(mobileAuthGuard);
router.use('/', require('./mobileV1Profile'));
router.use('/', require('./mobileV1Legacy'));
router.use('/attachments', require('./mobileV1Attachments'));
router.use('/activities', require('./mobileV1Activities'));

module.exports = router;
