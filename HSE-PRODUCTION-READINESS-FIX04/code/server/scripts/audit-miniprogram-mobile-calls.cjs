#!/usr/bin/env node
'use strict';

/**
 * Sprint-07-FIX04 小程序移动端 API 真实契约审计（只读，不修改小程序）。
 * - 解析 miniprogram 实际调用：HTTP 方法、路径、query/body/path/multipart 参数位置与名称、请求体结构。
 * - 解析 Express app 挂载 + mobileV1 子路由挂载 + 路由 handler / 业务 Service / 认证与权限检查。
 * - 逐调核对 method + path + mount + business handler + 参数位置/名称；任一不匹配不得 cutover_ready=true。
 * - 同时继续拦截旧 `/api/mobile/*`（非 v1）调用。
 */
const fs = require('fs');
const path = require('path');

function walk(dir, out = []) {
  if (!fs.existsSync(dir)) return out;
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) walk(full, out);
    else if (e.isFile() && ['.ts', '.js'].includes(path.extname(e.name))) out.push(full);
  }
  return out;
}

/** 去注释但保留字符串/模板字面量与字符位置（换行保留）。 */
function stripComments(text) {
  let out = '';
  let i = 0;
  let state = 'code';
  while (i < text.length) {
    const c = text[i];
    const n = text[i + 1];
    if (state === 'code') {
      if (c === '/' && n === '/') { state = 'line'; out += '  '; i += 2; continue; }
      if (c === '/' && n === '*') { state = 'block'; out += '  '; i += 2; continue; }
      if (c === "'") { state = 'single'; out += c; i += 1; continue; }
      if (c === '"') { state = 'double'; out += c; i += 1; continue; }
      if (c === '`') { state = 'template'; out += c; i += 1; continue; }
      out += c; i += 1; continue;
    }
    if (state === 'line') {
      if (c === '\n') { state = 'code'; out += '\n'; } else out += ' ';
      i += 1; continue;
    }
    if (state === 'block') {
      if (c === '*' && n === '/') { state = 'code'; out += '  '; i += 2; continue; }
      out += c === '\n' ? '\n' : ' '; i += 1; continue;
    }
    if (state === 'single' || state === 'double') {
      out += c; i += 1;
      if (c === '\\' && i < text.length) { out += text[i]; i += 1; continue; }
      if ((state === 'single' && c === "'") || (state === 'double' && c === '"')) state = 'code';
      continue;
    }
    if (state === 'template') {
      out += c; i += 1;
      if (c === '\\' && i < text.length) { out += text[i]; i += 1; continue; }
      if (c === '`') { state = 'code'; continue; }
      continue;
    }
  }
  return out;
}

function findMatching(text, openIndex, openChar, closeChar) {
  let depth = 0;
  let state = 'code';
  for (let i = openIndex; i < text.length; i += 1) {
    const c = text[i];
    if (state !== 'code') {
      if (c === '\\') { i += 1; continue; }
      if (state === 'single' && c === "'") state = 'code';
      else if (state === 'double' && c === '"') state = 'code';
      else if (state === 'template' && c === '`') state = 'code';
      continue;
    }
    if (c === "'") { state = 'single'; continue; }
    if (c === '"') { state = 'double'; continue; }
    if (c === '`') { state = 'template'; continue; }
    if (c === openChar) depth += 1;
    else if (c === closeChar) { depth -= 1; if (depth === 0) return i; }
  }
  return -1;
}

function splitTopLevelArgs(text, openParenIndex) {
  const close = findMatching(text, openParenIndex, '(', ')');
  if (close < 0) return { args: [], close: -1 };
  const inner = text.slice(openParenIndex + 1, close);
  const args = [];
  let start = 0;
  let depth = 0;
  let state = 'code';
  for (let i = 0; i < inner.length; i += 1) {
    const c = inner[i];
    if (state !== 'code') {
      if (c === '\\') { i += 1; continue; }
      if (state === 'single' && c === "'") state = 'code';
      else if (state === 'double' && c === '"') state = 'code';
      else if (state === 'template' && c === '`') state = 'code';
      continue;
    }
    if (c === "'") { state = 'single'; continue; }
    if (c === '"') { state = 'double'; continue; }
    if (c === '`') { state = 'template'; continue; }
    if ('([{'.includes(c)) depth += 1;
    else if (')]}'.includes(c)) depth -= 1;
    else if (c === ',' && depth === 0) { args.push(inner.slice(start, i).trim()); start = i + 1; }
  }
  const tail = inner.slice(start).trim();
  if (tail || args.length) args.push(tail);
  return { args, close };
}

function unquoteLiteral(lit) {
  const body = lit.slice(1, -1);
  return body.replace(/\\(['"\\`])/g, '$1');
}

function collectStringLiterals(expr) {
  const out = [];
  let state = null;
  let cur = '';
  for (let i = 0; i < expr.length; i += 1) {
    const c = expr[i];
    if (!state) {
      if (c === "'" || c === '"' || c === '`') { state = c; cur = ''; }
      continue;
    }
    if (c === '\\') { cur += expr[i + 1] || ''; i += 1; continue; }
    if (c === state) { out.push(cur); state = null; cur = ''; continue; }
    cur += c;
  }
  return out;
}

function resolveIdentifierExpr(fileText, ident, position) {
  const re = new RegExp(`(?:const|let|var)\\s+${ident}(?:\\s*:[^=;]+)?\\s*=\\s*([^;\\n]+)`, 'g');
  let m;
  let last = null;
  while ((m = re.exec(fileText))) {
    if (m.index >= position) break;
    last = m[1];
  }
  return last;
}

function pathInfoFromExpr(expr, fileText, position) {
  const literals = collectStringLiterals(expr);
  let pathname = '';
  const queryKeys = new Set();
  const queryVariable = /\b([A-Za-z_]\w*)\.join\(/.exec(expr);
  if (/\/api\/mobile\/v1\/attachments\//.test(expr) && /\/url/.test(expr)) pathname = '/api/mobile/v1/attachments/:id/url';
  for (const lit of literals) {
    const qIdx = lit.indexOf('?');
    const beforeQ = qIdx >= 0 ? lit.slice(0, qIdx) : lit;
    if (!pathname && beforeQ.includes('/api/mobile/v1')) pathname = beforeQ;
    else if (pathname && qIdx < 0 && beforeQ.startsWith('/') && !pathname.includes(':id/url')) {
      if (pathname.endsWith('/') && beforeQ === '/url') pathname += ':id/url';
      else pathname += beforeQ;
    }
    const qSource = qIdx >= 0 ? lit.slice(qIdx) : lit;
    for (const km of qSource.matchAll(/[?&]([A-Za-z_]\w*)=/g)) queryKeys.add(km[1]);
  }
  if (pathname.endsWith('/:id/url')) pathname = pathname.replace(/\/+$/, '');
  if (!pathname) return null;
  pathname = pathname.replace(/\/+$/, '') || '/';
  // query 变量（params.push('mine=1') / const params = ['offset=', ...]）在调用前邻近源码中收集键名
  if (queryVariable) {
    const v = queryVariable[1];
    const start = Math.max(0, position - 2500);
    const nearby = fileText.slice(start, position);
    const pushRe = new RegExp(`\\b${v}\\.push\\(\\s*['"]([A-Za-z_]\\w*)=`, 'g');
    for (const pm of nearby.matchAll(pushRe)) queryKeys.add(pm[1]);
    const arrRe = new RegExp(`(?:const|let|var)\\s+${v}[^=]*=\\s*\\[([^\\]]*)\\]`, 'g');
    let am;
    let lastArr = null;
    while ((am = arrRe.exec(nearby))) lastArr = am[1];
    if (lastArr) for (const km of lastArr.matchAll(/['"]([A-Za-z_]\w*)=/g)) queryKeys.add(km[1]);
  }
  return { pathname, query_keys: [...queryKeys].sort() };
}

function shapeOfValue(expr) {
  const t = String(expr || '').trim();
  if (!t) return 'empty';
  if (t.startsWith('{')) return 'object';
  if (t.startsWith('[')) return 'array';
  if (/^['"`]/.test(t)) return 'string';
  if (/^-?\d+(\.\d+)?$/.test(t)) return 'number';
  if (/^(true|false)$/.test(t)) return 'boolean';
  if (/^[A-Za-z_$][\w$]*$/.test(t)) return 'identifier:' + t;
  if (/^[A-Za-z_$][\w$]*\s*\(/.test(t)) return 'call';
  return 'expression';
}

function parseObjectProps(objText) {
  const t = String(objText || '').trim();
  if (!t.startsWith('{')) return [];
  const close = findMatching(t, 0, '{', '}');
  const inner = t.slice(1, close < 0 ? t.length : close);
  const parts = [];
  let start = 0;
  let depth = 0;
  let state = 'code';
  for (let i = 0; i < inner.length; i += 1) {
    const c = inner[i];
    if (state !== 'code') {
      if (c === '\\') { i += 1; continue; }
      if (state === 'single' && c === "'") state = 'code';
      else if (state === 'double' && c === '"') state = 'code';
      else if (state === 'template' && c === '`') state = 'code';
      continue;
    }
    if (c === "'") { state = 'single'; continue; }
    if (c === '"') { state = 'double'; continue; }
    if (c === '`') { state = 'template'; continue; }
    if ('([{'.includes(c)) depth += 1;
    else if (')]}'.includes(c)) depth -= 1;
    else if (c === ',' && depth === 0) { parts.push(inner.slice(start, i).trim()); start = i + 1; }
  }
  const tail = inner.slice(start).trim();
  if (tail) parts.push(tail);
  const props = [];
  for (const part of parts) {
    if (!part) continue;
    let colon = -1;
    let d = 0;
    let st = 'code';
    for (let i = 0; i < part.length; i += 1) {
      const c = part[i];
      if (st !== 'code') {
        if (c === '\\') { i += 1; continue; }
        if (st === 'single' && c === "'") st = 'code';
        else if (st === 'double' && c === '"') st = 'code';
        else if (st === 'template' && c === '`') st = 'code';
        continue;
      }
      if (c === "'") { st = 'single'; continue; }
      if (c === '"') { st = 'double'; continue; }
      if (c === '`') { st = 'template'; continue; }
      if ('([{'.includes(c)) d += 1;
      else if (')]}'.includes(c)) d -= 1;
      else if (c === ':' && d === 0) { colon = i; break; }
    }
    if (colon < 0) {
      const name = part.trim();
      if (/^[A-Za-z_$][\w$]*$/.test(name)) props.push({ name, value: name, kind: 'identifier:' + name });
    } else {
      let rawKey = part.slice(0, colon).trim();
      if (/^['"]/.test(rawKey)) rawKey = rawKey.slice(1, -1);
      const value = part.slice(colon + 1).trim();
      props.push({ name: rawKey, value, kind: shapeOfValue(value) });
    }
  }
  return props;
}

function objectLiteralAt(expr) {
  const t = String(expr || '').trim();
  if (!t.startsWith('{')) return null;
  const close = findMatching(t, 0, '{', '}');
  return t.slice(0, close < 0 ? t.length : close + 1);
}

function resolveIdentifierBody(fileText, ident, position) {
  const re = new RegExp(`(?:const|let|var)\\s+${ident}(?:\\s*:[^=;]+)?\\s*=\\s*\\{`, 'g');
  let m;
  let last = null;
  while ((m = re.exec(fileText))) {
    if (m.index >= position) break;
    last = m;
  }
  if (!last) return { keys: [], shape: {} };
  const open = fileText.indexOf('{', last.index);
  const close = findMatching(fileText, open, '{', '}');
  if (close < 0) return { keys: [], shape: {} };
  const props = parseObjectProps(fileText.slice(open, close + 1));
  const shape = {};
  for (const p of props) shape[p.name] = p.kind;
  const slice = fileText.slice(last.index, position);
  const assignRe = new RegExp(`\\b${ident}\\.([A-Za-z_]\\w*)\\s*=(?!=)`, 'g');
  for (const am of slice.matchAll(assignRe)) {
    if (!Object.prototype.hasOwnProperty.call(shape, am[1])) shape[am[1]] = 'assigned';
  }
  return { keys: Object.keys(shape), shape };
}

function bodyFromExpr(expr, fileText, position) {
  const e = String(expr || '').trim();
  if (!e) return { keys: [], shape: {} };
  const obj = objectLiteralAt(e);
  if (obj) {
    const props = parseObjectProps(obj);
    const shape = {};
    for (const p of props) shape[p.name] = p.kind;
    return { keys: Object.keys(shape), shape };
  }
  if (/^[A-Za-z_$][\w$]*$/.test(e)) return resolveIdentifierBody(fileText, e, position);
  return { keys: [], shape: {}, dynamic: e };
}

function collectMiniProgramCalls(rootDir) {
  const miniRoot = path.join(rootDir, 'miniprogram', 'miniprogram');
  const calls = [];
  const legacy = [];
  for (const full of walk(miniRoot)) {
    const rel = path.relative(rootDir, full).replace(/\\/g, '/');
    if (rel.endsWith('/api/client.ts')) continue; // 安全守卫常量，不是网络调用
    const raw = fs.readFileSync(full, 'utf8');
    const text = stripComments(raw);
    const lineForPos = (pos) => text.slice(0, pos).split('\n').length;

    // legacy 非 v1 路径守卫（排除注释与 api/client.ts 常量）
    for (const lm of text.matchAll(/['"`](\/api\/mobile\/(?!v1)[^'"`]*)['"`]/g)) {
      const rawPath = lm[1];
      legacy.push({ file: rel, line: lineForPos(lm.index), pathname: rawPath.split('?')[0], raw_path: rawPath });
    }

    // wx.uploadFile / wx.request 实际调用（附件上传与授权下载）
    for (const wm of text.matchAll(/\bwx\.(uploadFile|request)\s*\(/g)) {
      const open = wm.index + wm[0].length - 1;
      const split = splitTopLevelArgs(text, open);
      if (!split.args.length) continue;
      const obj = objectLiteralAt(split.args[0]);
      if (!obj) continue;
      const props = parseObjectProps(obj);
      const prop = (name) => (props.find((p) => p.name === name) || {}).value || '';
      const urlExpr = prop('url');
      if (!urlExpr.includes('/api/mobile/v1')) continue;
      let info = pathInfoFromExpr(urlExpr, text, wm.index);
      if (!info) continue;
      const isUpload = wm[1] === 'uploadFile';
      const method = isUpload ? 'POST' : String(prop('method') || 'GET').replace(/['"]/g, '').toUpperCase();
      const bodyKeys = [];
      const bodyShape = {};
      if (isUpload) {
        const nameVal = prop('name');
        const field = nameVal ? unquoteLiteral(nameVal.trim()) : 'file';
        bodyKeys.push(field);
        bodyShape[field] = 'file(multipart)';
        const fdProp = props.find((p) => p.name === 'formData');
        if (fdProp) {
          const fdObj = objectLiteralAt(fdProp.value);
          if (fdObj) for (const p of parseObjectProps(fdObj)) { bodyKeys.push(p.name); bodyShape[p.name] = p.kind; }
        }
      }
      calls.push({
        file: rel, line: lineForPos(wm.index), method, pathname: info.pathname,
        query_keys: info.query_keys, body_keys: bodyKeys, body_shape: bodyShape,
        path_params: info.pathname.includes(':id') ? ['id'] : [],
        multipart: isUpload, call_kind: isUpload ? 'wx.uploadFile' : 'wx.request',
      });
    }

    // apiGet/apiPost/mobileApiGet/mobileApiPost/request 调用
    const callRe = /\b(apiGet|apiPost|mobileApiGet|mobileApiPost|request)\s*(?:<[^<>()]*>)?\s*\(/g;
    let cm;
    while ((cm = callRe.exec(text))) {
      const before = text.slice(Math.max(0, cm.index - 30), cm.index);
      if (/(?:function\s+|\.\s*)$/.test(before)) continue; // 跳过函数定义
      const open = cm.index + cm[0].length - 1;
      const split = splitTopLevelArgs(text, open);
      if (!split.args.length) continue;
      const first = split.args[0];
      let expr = first;
      if (/^[A-Za-z_$][\w$]*$/.test(first.trim())) {
        const resolved = resolveIdentifierExpr(text, first.trim(), cm.index);
        if (resolved) expr = resolved;
      }
      if (!expr.includes('/api/mobile/v1') && !(first.trim() && resolveIdentifierExpr(text, first.trim(), cm.index) || '').includes('/api/mobile/v1')) continue;
      const info = pathInfoFromExpr(expr, text, cm.index);
      if (!info) continue;
      const name = cm[1];
      let method = name === 'apiPost' || name === 'mobileApiPost' ? 'POST' : 'GET';
      let bodyExpr = '';
      if (name === 'apiPost' || name === 'mobileApiPost') {
        bodyExpr = split.args[1] || '';
      } else if (name === 'request' || name === 'mobileApiRequest') {
        const opts = objectLiteralAt(split.args[1] || '');
        if (opts) {
          const props = parseObjectProps(opts);
          const mp = props.find((p) => p.name === 'method');
          if (mp) method = unquoteLiteral(mp.value.trim()).toUpperCase();
          const dp = props.find((p) => p.name === 'data');
          if (dp) bodyExpr = dp.value;
        }
      }
      const body = bodyFromExpr(bodyExpr, text, cm.index);
      calls.push({
        file: rel, line: lineForPos(cm.index), method, pathname: info.pathname,
        query_keys: info.query_keys, body_keys: body.keys, body_shape: body.shape,
        path_params: info.pathname.includes(':id') ? ['id'] : [],
        multipart: false, call_kind: name,
      });
    }
  }
  // 去重同文件同位置重复识别（同一调用可能同时被 wx.* 与通用扫描匹配时避免）
  const seen = new Set();
  const deduped = calls.filter((c) => {
    const k = `${c.file}:${c.line}:${c.method}:${c.pathname}:${c.call_kind}`;
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
  return { calls: deduped.sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line), legacy };
}

function joinRoute(...parts) {
  let out = '';
  for (const p of parts) {
    const s = String(p || '').trim();
    if (!s || s === '/') continue;
    out += '/' + s.replace(/^\/+|\/+$/g, '');
  }
  return (out || '/').replace(/\/+/g, '/');
}

function extractFunctionBody(source, fnName) {
  const re = new RegExp(`(?:async\\s+)?function\\s+${fnName}\\s*\\(([^)]*)\\)\\s*\\{`, 'g');
  const m = re.exec(source);
  if (!m) return null;
  const open = m.index + m[0].length - 1;
  const close = findMatching(source, open, '{', '}');
  if (close < 0) return null;
  return { params: m[1].split(',').map((s) => s.trim()).filter(Boolean), body: source.slice(open, close + 1) };
}

function extractFieldsFromService(body, paramName) {
  const fields = new Set();
  if (!body || !paramName) return [];
  const p = paramName.replace(/[^A-Za-z0-9_$]/g, '');
  if (!p) return [];
  const directRe = new RegExp(`\\b${p}(?:\\?\\.|\\.)([A-Za-z_]\\w*)`, 'g');
  for (const m of body.matchAll(directRe)) fields.add(m[1]);
  const destructRe = new RegExp(`(?:const|let|var)\\s*\\{([^}]*)\\}\\s*=\\s*${p}\\b`, 'g');
  for (const m of body.matchAll(destructRe)) {
    for (const part of m[1].split(',')) {
      const name = part.split(':')[0].trim().split('=')[0].trim();
      if (/^[A-Za-z_]\w*$/.test(name)) fields.add(name);
    }
  }
  return [...fields].sort();
}

function extractHandlerParams(handlerText, method, serviceFields) {
  const query = new Set(serviceFields.query || []);
  const body = new Set(serviceFields.body || []);
  const pathParams = new Set(serviceFields.path || []);
  const add = (set, lm, re) => { for (const m of lm.matchAll(re)) set.add(m[1]); };
  add(query, handlerText, /\b(?:req\.query|q|query)(?:\?\.|\.)([A-Za-z_]\w*)/g);
  add(body, handlerText, /\b(?:req\.body|body|payload)(?:\?\.|\.)([A-Za-z_]\w*)/g);
  add(pathParams, handlerText, /\b(?:req\.params|params)(?:\?\.|\.)([A-Za-z_]\w*)/g);
  for (const m of handlerText.matchAll(/const\s*\{([^}]*)\}\s*=\s*(req\.query|req\.body|req\.params|query|body|payload)\b/g)) {
    const target = /query/.test(m[2]) ? query : /params/.test(m[2]) ? pathParams : body;
    for (const p of m[1].split(',')) {
      const n = p.split(':')[0].trim().split('=')[0].trim();
      if (/^[A-Za-z_]\w*$/.test(n)) target.add(n);
    }
  }
  // multipart 中间件 .single('file') / .array('files') / .fields([...])
  const multipart = new Set();
  for (const m of handlerText.matchAll(/\.(?:single|array)\(\s*['"]([A-Za-z_]\w*)['"]\s*\)/g)) multipart.add(m[1]);
  if (/req\.file\b/.test(handlerText) && multipart.size === 0) multipart.add('file');
  if (multipart.size) for (const f of multipart) body.add(f);
  return { query: [...query].sort(), body: [...body].sort(), path: [...pathParams].sort(), multipart: [...multipart].sort() };
}

function collectExpressV1Routes(rootDir) {
  const routesDir = path.join(rootDir, 'server', 'routes');
  const entryPath = path.join(routesDir, 'mobileV1.js');
  const appPath = path.join(rootDir, 'server', 'app.js');
  let entry = '';
  let app = '';
  try { entry = fs.readFileSync(entryPath, 'utf8'); } catch (_) { return []; }
  try { app = fs.readFileSync(appPath, 'utf8'); } catch (_) { app = ''; }
  const mountMatch = app.match(/app\.use\(\s*['"]\/api\/mobile\/v1['"]\s*,\s*(?:authMiddleware\s*,\s*)?require\(\s*['"]\.\/routes\/mobileV1['"]\s*\)\s*\)/);
  const rootMounted = !!mountMatch;
  const mountPos = mountMatch ? mountMatch.index : -1;
  const globalAuthMatch = app.match(/app\.use\(\s*['"]\/api['"]\s*,\s*authMiddleware\s*\)/);
  const globalAuthBeforeMount = !!globalAuthMatch && mountPos >= 0 && globalAuthMatch.index < mountPos;
  const routerGuard = /router\.use\(\s*mobileAuthGuard\s*\)/.test(entry);
  const authChain = {
    root_mounted: rootMounted,
    global_auth_before_mount: globalAuthBeforeMount,
    router_guard: routerGuard,
    chain: [
      globalAuthBeforeMount ? 'app:/api:authMiddleware' : 'MISSING app:/api:authMiddleware',
      rootMounted ? 'app:/api/mobile/v1 -> routes/mobileV1' : 'MISSING app:/api/mobile/v1 mount',
      routerGuard ? 'mobileV1:mobileAuthGuard' : 'MISSING mobileV1:mobileAuthGuard',
    ],
  };

  // 解析 service alias -> 文件
  const serviceAliases = {};
  for (const m of entry.matchAll(/(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*require\(\s*['"](\.\.\/services\/[^'"]+)['"]\s*\)/g)) serviceAliases[m[1]] = m[2];

  const mounts = [];
  for (const m of entry.matchAll(/router\.use\(\s*['"]([^'"]*)['"]\s*,\s*require\(\s*['"]\.\/([^'"]+)['"]\s*\)\s*\)/g)) {
    mounts.push({ prefix: m[1] === '/' ? '' : m[1], mod: m[2].endsWith('.js') ? m[2] : `${m[2]}.js` });
  }

  const routes = [];
  const parseRouteFile = (fileName, mountPrefix) => {
    const full = path.join(routesDir, fileName);
    if (!fs.existsSync(full)) return;
    const text = fs.readFileSync(full, 'utf8');
    const routeDefs = [];
    const routeRe = /router\.(get|post|put|patch|delete)\s*\(\s*['"]([^'"]+)['"]\s*,/g;
    let rm;
    while ((rm = routeRe.exec(text))) routeDefs.push({ method: rm[1].toUpperCase(), routePath: rm[2], start: rm.index, bodyStart: rm.index + rm[0].length });
    // 本文件 service alias（如 const svc = require('../services/mobileV1OpsService')）
    const localAliases = { ...serviceAliases };
    for (const am of text.matchAll(/(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*require\(\s*['"](\.\.\/services\/[^'"]+)['"]\s*\)/g)) localAliases[am[1]] = am[2];
    for (let i = 0; i < routeDefs.length; i += 1) {
      const def = routeDefs[i];
      const handlerText = text.slice(def.bodyStart, i + 1 < routeDefs.length ? routeDefs[i + 1].start : text.length);
      const fullPath = joinRoute('/api/mobile/v1', mountPrefix, def.routePath);
      const pathParams = [...def.routePath.matchAll(/:([A-Za-z_]\w*)/g)].map((x) => x[1]);
      const serviceCalls = [];
      const serviceFields = { query: [], body: [], path: [] };
      for (const sm of handlerText.matchAll(/\b([A-Za-z_$][\w$]*)\.([A-Za-z_$][\w$]*)\s*\(/g)) {
        const alias = sm[1];
        if (!localAliases[alias]) continue;
        const mod = localAliases[alias];
        const svcPath = path.resolve(routesDir, mod.endsWith('.js') ? mod : mod + '.js');
        const fnName = sm[2];
        serviceCalls.push(`${path.basename(svcPath, '.js')}.${fnName}`);
        try {
          const svcSource = fs.readFileSync(svcPath, 'utf8');
          const fn = extractFunctionBody(svcSource, fnName);
          if (fn && fn.params.length) {
            const p = fn.params[fn.params.length - 1];
            const fields = extractFieldsFromService(fn.body, p);
            const allowedQuery = new Set([...pathParams, ...handlerText.matchAll(/\bq\.([A-Za-z_]\w*)/g)].map((x) => x[1]));
            for (const f of fields) {
              if (def.method === 'GET') serviceFields.query.push(f);
              else serviceFields.body.push(f);
            }
            // 若 handler 显式把 q.id/record_id 作为参数传入（getHazardDetail），也归入 query
            if (def.method === 'GET') for (const qm of handlerText.matchAll(/\bq\.([A-Za-z_]\w*)/g)) serviceFields.query.push(qm[1]);
          }
        } catch (_) { /* service 源不可读时保留调用名，参数核验将 fail-closed */ }
      }
      // 直接业务函数调用（profile/attachments/activities）
      for (const dm of handlerText.matchAll(/\b(createActivityWithOutbox|uploadAttachment|getAttachmentDownloadUrl|resolveMobileCapabilities|changePassword|getPermissionsForRole|hasAnyPermission)\s*\(/g)) {
        serviceCalls.push(dm[1]);
      }
      const uniqueCalls = [...new Set(serviceCalls)];
      const parsed = extractHandlerParams(handlerText, def.method, serviceFields);
      const bodyParams = new Set(parsed.body);
      const queryParams = new Set(parsed.query);
      const bodyAcceptsAny = def.method !== 'GET' && /\b(?:req\.body|body|payload)\b/.test(handlerText);
      if (def.method === 'GET') for (const f of bodyParams) { queryParams.add(f); } // 理论上 GET 不应读 body；若读则视作异常保留
      // 业务处理证据：业务 Service 调用或 DB 查询；空 handler / 仅 res.json 不算业务处理
      const hasServiceCall = uniqueCalls.some((c) => !c.startsWith('getPermissionsForRole') && !c.startsWith('hasAnyPermission'));
      const hasBusinessHandler = hasServiceCall || /\b(?:db|pool)\.query\s*\(/.test(handlerText);
      const authIndicators = [];
      for (const pat of [/req\.user\b/g, /req\.actor\b/g, /hasAnyPermission\s*\(/g, /getPermissionsForRole\s*\(/g, /requireRole\s*\(/g]) {
        if (pat.test(handlerText)) authIndicators.push(pat.source);
      }
      const permissionCodes = [...new Set([...handlerText.matchAll(/['"](hse:[a-z0-9:_-]+)['"]/g)].map((m) => m[1]))];
      routes.push({
        method: def.method,
        path: fullPath,
        route_definition: `/api/mobile/v1${mountPrefix}${def.routePath.startsWith('/') ? '' : '/'}${def.routePath}`,
        file: `server/routes/${fileName}`,
        mount_prefix: joinRoute('/api/mobile/v1', mountPrefix),
        mounted: rootMounted,
        path_params: pathParams,
        query_params: def.method === 'GET' ? [...new Set([...queryParams, ...serviceFields.query])].sort() : [...new Set(serviceFields.query)].sort(),
        body_params: [...new Set([...bodyParams, ...serviceFields.body])].sort(),
        body_accepts_any: bodyAcceptsAny,
        multipart_fields: parsed.multipart,
        service_calls: uniqueCalls,
        business_handler: hasBusinessHandler,
        auth_chain: authChain.chain,
        auth_ok: rootMounted && globalAuthBeforeMount && routerGuard,
        auth_indicators: [...new Set(authIndicators)],
        permission_codes: permissionCodes,
      });
    }
  };
  for (const mnt of mounts) parseRouteFile(mnt.mod, mnt.prefix);
  // 若 mobileV1.js 直接定义路由（无子路由挂载）也纳入
  if (mounts.length === 0) parseRouteFile('mobileV1.js', '');
  return routes;
}

function routePatternToRegex(routePath) {
  const escaped = routePath
    .split('/')
    .map((seg) => (seg.startsWith(':') ? '[^/]+' : seg.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')))
    .join('/');
  return new RegExp(`^${escaped}$`);
}

function audit(rootDir) {
  const expressRoutes = collectExpressV1Routes(rootDir);
  const routeMatchers = expressRoutes.map((r) => ({ ...r, re: routePatternToRegex(r.path) }));
  const { calls: miniCalls, legacy } = collectMiniProgramCalls(rootDir);
  const v1Calls = miniCalls.filter((c) => c.pathname.startsWith('/api/mobile/v1'));

  const callMappings = [];
  for (const c of v1Calls) {
    const pathMatches = routeMatchers.filter((r) => r.re.test(c.pathname));
    const methodMatches = pathMatches.filter((r) => r.method === c.method);
    const mismatches = [];
    const parameterWarnings = [];
    let matchedRoute = methodMatches[0] || null;
    if (pathMatches.length === 0) mismatches.push('path_not_registered');
    else if (methodMatches.length === 0) mismatches.push(`method_mismatch(available=${[...new Set(pathMatches.map((r) => r.method))].join(',')})`);
    if (matchedRoute) {
      if (!matchedRoute.mounted) mismatches.push('route_not_mounted');
      if (!matchedRoute.business_handler) mismatches.push('no_business_handler');
      if (!matchedRoute.auth_ok) mismatches.push('auth_chain_missing');
      const routePathParams = new Set(matchedRoute.path_params);
      const callPathParams = new Set(c.pathname.match(/\/:([A-Za-z_]\w*)/g)?.map((s) => s.slice(2)) || []);
      for (const p of routePathParams) if (callPathParams.size && !callPathParams.has(p)) mismatches.push(`path_param_name_mismatch:${p}`);
      // 参数位置与名称
      if (c.method === 'GET' && c.body_keys.length > 0) mismatches.push('parameter_location_mismatch:body_on_get');
      if (c.method === 'POST' && c.query_keys.length > 0 && matchedRoute.query_params.length === 0) mismatches.push('parameter_location_mismatch:query_on_post');
      const rq = new Set(matchedRoute.query_params);
      const rb = new Set(matchedRoute.body_params);
      if (c.query_keys.length > 0 && rq.size > 0) {
        for (const k of c.query_keys) if (!rq.has(k)) parameterWarnings.push(`unused_query_parameter:${k}`);
        if (c.query_keys.every((k) => !rq.has(k))) mismatches.push('parameter_name_mismatch:query');
      }
      if (c.body_keys.length > 0 && rb.size > 0) {
        for (const k of c.body_keys) if (!rb.has(k)) parameterWarnings.push(`unused_body_parameter:${k}`);
        if (c.body_keys.every((k) => !rb.has(k))) mismatches.push('parameter_name_mismatch:body');
      }
      if (c.body_keys.length > 0 && rb.size === 0 && !c.multipart && !matchedRoute.body_accepts_any) mismatches.push('parameter_location_mismatch:body_not_read_by_handler');
      if (matchedRoute.multipart_fields.length > 0 && matchedRoute.multipart_fields.includes('file') && !c.body_keys.includes('file') && !c.multipart) mismatches.push('parameter_location_mismatch:multipart_file_required');
    }
    const uniqueMismatches = [...new Set(mismatches)];
    const uniqueWarnings = [...new Set(parameterWarnings)];
    callMappings.push({
      file: c.file,
      line: c.line,
      method: c.method,
      pathname: c.pathname,
      call_kind: c.call_kind,
      query_keys: c.query_keys,
      body_keys: c.body_keys,
      body_shape: c.body_shape,
      path_params: c.path_params,
      multipart: c.multipart,
      matched_route: matchedRoute ? { method: matchedRoute.method, path: matchedRoute.path, file: matchedRoute.file } : null,
      service_calls: matchedRoute ? matchedRoute.service_calls : [],
      auth_chain: matchedRoute ? matchedRoute.auth_chain : [],
      matched: uniqueMismatches.length === 0 && !!matchedRoute,
      mismatches: uniqueMismatches,
      parameter_warnings: uniqueWarnings,
    });
  }

  const v1Paths = [...new Set(v1Customers(v1Calls))].sort();
  function v1Customers(list) { return list.map((c) => c.pathname); }
  const unmatchedPaths = [...new Set(callMappings.filter((m) => !m.matched).map((m) => m.pathname))].sort();
  const interfaceMapping = expressRoutes.map((r) => {
    const calls = callMappings.filter((m) => m.matched_route && m.matched_route.method === r.method && m.matched_route.path === r.path);
    return {
      method: r.method,
      path: r.path,
      mounted: r.mounted,
      business_handler: r.business_handler,
      auth_ok: r.auth_ok,
      path_params: r.path_params,
      query_params: r.query_params,
      body_params: r.body_params,
      body_accepts_any: r.body_accepts_any,
      multipart_fields: r.multipart_fields,
      service_calls: r.service_calls,
      auth_chain: r.auth_chain,
      auth_indicators: r.auth_indicators,
      permission_codes: r.permission_codes,
      call_count: calls.length,
      call_sites: calls.map((c) => `${c.file}:${c.line}`),
    };
  }).sort((a, b) => a.path.localeCompare(b.path) || a.method.localeCompare(b.method));

  return {
    schema: 'hse.miniprogram-mobile-contract-audit.v3',
    existing_express_v1_routes: expressRoutes.map((r) => `${r.method} ${r.path}`),
    express_v1_route_count: expressRoutes.length,
    express_v1_routes: expressRoutes,
    interface_mapping: interfaceMapping,
    non_v1_call_lines: legacy.length,
    distinct_non_v1_paths: [...new Set(legacy.map((x) => x.pathname))].length,
    legacy_calls: legacy,
    migrated_lines: v1Calls.length,
    blocked_lines: legacy.length,
    v1_call_lines: v1Calls.length,
    distinct_v1_paths: v1Paths.length,
    v1_paths_unmatched: unmatchedPaths,
    call_mappings: callMappings,
    unmatched_calls: callMappings.filter((m) => !m.matched),
    contract_violations: callMappings.filter((m) => !m.matched).map((m) => ({ file: m.file, line: m.line, method: m.method, pathname: m.pathname, mismatches: m.mismatches })),
    parameter_warnings: callMappings.filter((m) => m.parameter_warnings.length > 0).map((m) => ({ file: m.file, line: m.line, method: m.method, pathname: m.pathname, warnings: m.parameter_warnings })),
    cutover_ready: legacy.length === 0 && v1Calls.length > 0 && callMappings.every((m) => m.matched),
  };
}

if (require.main === module) {
  const args = process.argv.slice(2);
  const rootI = args.indexOf('--root');
  const outI = args.indexOf('--out');
  const root = rootI >= 0 ? path.resolve(args[rootI + 1]) : path.resolve(__dirname, '..', '..');
  const report = audit(root);
  const text = JSON.stringify(report, null, 2) + '\n';
  if (outI >= 0) {
    fs.mkdirSync(path.dirname(path.resolve(args[outI + 1])), { recursive: true });
    fs.writeFileSync(path.resolve(args[outI + 1]), text, 'utf8');
  }
  process.stdout.write(text);
  process.exit(report.cutover_ready ? 0 : 1);
}
module.exports = { audit, collectExpressV1Routes, collectMiniProgramCalls };