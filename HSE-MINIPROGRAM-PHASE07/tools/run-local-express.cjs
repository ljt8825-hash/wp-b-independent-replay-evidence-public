#!/usr/bin/env node
/**
 * PHASE07 本地隔离 Express 启动器。
 * 仅连接 127.0.0.1:55439 的唯一测试库 test_hse_phase07_mp_20270102，
 * 监听 127.0.0.1:5667，关闭 scheduler/health-check/outbox/飞书/WPS 同步与前端静态托管。
 */
'use strict';
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const SERVER = 'F:/hse-preproduction-fix06/worktrees/code-fix06/server';
const EV = 'G:/hse-dashboard/HSE-MINIPROGRAM-PHASE07/01-environment';
const RUNTIME = path.join(EV, 'local-runtime');
fs.mkdirSync(RUNTIME, { recursive: true });
const logPath = path.join(EV, 'express-local.out.log');

const env = {};
const allow = ['PATH', 'Path', 'SystemRoot', 'SYSTEMROOT', 'WINDIR', 'COMSPEC', 'TEMP', 'TMP', 'OS', 'NUMBER_OF_PROCESSORS', 'PROCESSOR_ARCHITECTURE'];
for (const k of allow) if (process.env[k] !== undefined) env[k] = process.env[k];
for (const k of Object.keys(process.env)) if (/^path$/i.test(k) && env.PATH === undefined) env.PATH = process.env[k];

Object.assign(env, {
  NODE_ENV: 'development',
  HOST: '127.0.0.1',
  PORT: '5667',
  DB_HOST: '127.0.0.1',
  DB_PORT: '55439',
  DB_USER: 'postgres',
  DB_NAME: 'test_hse_phase07_mp_20270102',
  DB_PASSWORD: 'LocalOnlyPhase07Test_2d6f8b1c9e4a7035',
  JWT_SECRET: crypto.randomBytes(32).toString('hex'),
  JWT_REFRESH_SECRET: crypto.randomBytes(32).toString('hex'),
  SCHEDULER_ENABLED: 'false',
  HEALTH_CHECK_ENABLED: 'false',
  OUTBOX_IN_PROCESS_WORKER_ENABLED: 'false',
  FEISHU_SYNC_ENABLED: 'false',
  WPS_GRID_SYNC: 'false',
  SERVE_DIST: '0',
  FRONTEND_URL: 'https://example.invalid',
  CORS_ORIGINS: 'https://example.invalid',
  UPLOAD_DIR: path.join(RUNTIME, 'uploads'),
  ATTACHMENT_STORAGE_DRIVER: 'mock',
  ATTACHMENT_LOCAL_DIR: path.join(RUNTIME, 'attachments'),
  WX_MINIPROGRAM_APPID: 'wx95fb0d2562b4e5a3',
});

const out = fs.createWriteStream(logPath, { flags: 'a' });
const err = fs.createWriteStream(path.join(EV, 'express-local.err.log'), { flags: 'a' });
out.write(`[launcher] start ${new Date().toISOString()} server=${SERVER} db=${env.DB_NAME}\n`);
const child = spawn(process.execPath, ['app.js'], { cwd: SERVER, env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
child.stdout.pipe(out, { end: false });
child.stderr.pipe(err, { end: false });
fs.writeFileSync(path.join(EV, 'express-local.pid'), String(child.pid));
child.on('exit', (code, sig) => {
  out.write(`[launcher] exit code=${code} sig=${sig} ${new Date().toISOString()}\n`);
});
