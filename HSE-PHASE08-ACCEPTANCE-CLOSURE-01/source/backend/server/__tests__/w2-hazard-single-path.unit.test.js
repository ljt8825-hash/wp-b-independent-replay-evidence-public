'use strict';

/**
 * W2：隐患状态变更唯一入口（单一路径）测试
 *
 * 覆盖：
 * 1) 全仓静态扫描：除 services/hazardService.js 外，routes/services 中不得存在
 *    直接 `UPDATE hazards SET ... status ...` 的业务代码。
 * 2) 旧端点负向测试：PATCH /api/dashboard/alerts/:id/status 必须 410，且不得触达数据库。
 * 3) 正式四态状态机关键守卫仍由 hazardService 承担（引用既有断言，避免重复实现）。
 */

const fs = require('fs');
const path = require('path');
const request = require('supertest');

const SERVER_ROOT = path.join(__dirname, '..');
const SCAN_DIRS = ['routes', 'services'];
const ALLOW_FILES = new Set([path.join(SERVER_ROOT, 'services', 'hazardService.js')]);

function walk(dir, out = []) {
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      walk(full, out);
    } else if (/\.js$/.test(entry.name) && !/\.bak[-.]/.test(entry.name)) {
      out.push(full);
    }
  }
  return out;
}

function stripComments(src) {
  return src
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/(^|[^:])\/\/.*$/gm, '$1');
}

describe('W2 隐患状态唯一入口', () => {
  test('routes/services 中除 hazardService.js 外不存在直接 UPDATE hazards ... status', () => {
    const offenders = [];
    for (const file of new Set(SCAN_DIRS.flatMap((d) => walk(path.join(SERVER_ROOT, d))))) {
      if (ALLOW_FILES.has(file)) continue;
      const code = stripComments(fs.readFileSync(file, 'utf8'));
      const directStatusUpdate = /UPDATE\s+hazards\s+SET[\s\S]{0,200}?\bstatus\s*=/i;
      if (directStatusUpdate.test(code)) {
        offenders.push(path.relative(SERVER_ROOT, file));
      }
    }
    expect(offenders).toEqual([]);
  });

  test('旧告警状态端点返回 410 且不执行任何 SQL', async () => {
    const sqlCalls = [];
    jest.resetModules();
    jest.doMock('../config/db', () => ({
      isConnected: () => true,
      pool: {
        query: async (sql, params) => {
          sqlCalls.push({ sql, params });
          return { rows: [{ id: 1, status: '已关闭' }] };
        },
        connect: async () => ({
          query: async (sql, params) => {
            sqlCalls.push({ sql, params });
            return { rows: [] };
          },
          release: () => {},
        }),
      },
    }));

    const express = require('express');
    const router = require('../routes/dashboard');
    const app = express();
    app.use(express.json());
    app.use('/api/dashboard', router);

    const res = await request(app)
      .patch('/api/dashboard/alerts/1/status')
      .send({ status: '已关闭' });

    expect(res.status).toBe(410);
    expect(res.body.code).toBe('ENDPOINT_DEPRECATED');
    expect(sqlCalls).toHaveLength(0);
  });
});
