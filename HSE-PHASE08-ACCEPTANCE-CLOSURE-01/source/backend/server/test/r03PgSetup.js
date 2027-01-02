/**
 * R03 真实测试 PG Jest setup —— fail-closed 保护，禁止任何情况下回落到生产库 safety_dashboard。
 */
'use strict';

process.env.NODE_ENV = 'test';
process.env.JWT_SECRET = process.env.JWT_SECRET || 'r03-pg-integration-test-jwt-secret-0123456789abcdef';
process.env.JWT_REFRESH_SECRET = process.env.JWT_REFRESH_SECRET || 'r03-pg-integration-test-refresh-secret-fedcba9876543210';
process.env.PORT = '0';

const { resolveTestDatabaseName, assertLoopbackHost, resolveTestPort } = require('../scripts/integration-gate');

const expectedDb = resolveTestDatabaseName(process.env, 'test_hse_r03_impl_01');
process.env.R03_TEST_PG_DBNAME = expectedDb;
process.env.DB_NAME = expectedDb;
process.env.DB_DATABASE = expectedDb;
const host = assertLoopbackHost(process.env.R03_TEST_PG_HOST || process.env.DB_HOST || '127.0.0.1');
process.env.R03_TEST_PG_HOST = host;
process.env.DB_HOST = host;
process.env.DB_PORT = String(resolveTestPort(process.env));
process.env.DB_USER = process.env.R03_TEST_PG_USER || process.env.DB_USER || 'postgres';
// 本地测试实例 trust 认证时为空串（config/db.js 对空串不传 password）
process.env.DB_PASSWORD = process.env.R03_TEST_PG_PASSWORD || 'local-trust-nonempty-placeholder';
process.env.ATTACHMENT_STORAGE_DRIVER = 'mock';
process.env.WX_MINIPROGRAM_SECRET = '';
process.env.WX_MINIPROGRAM_APPSECRET = '';
process.env.FEISHU_SYNC_ENABLED = 'false';

jest.mock('pdf-parse', () => jest.fn());
jest.mock('uuid', () => ({ v4: () => require('crypto').randomUUID() }));
