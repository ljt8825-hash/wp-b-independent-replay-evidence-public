#!/usr/bin/env node
'use strict';

/**
 * Sprint-07-FIX05 小程序移动端 API 真实契约审计（只读，不修改小程序）。
 * 变更点（相对 FIX04 v3）：
 * - 真正解析字符串拼接 / 模板字符串 / encodeURIComponent / 标识符 / 对象属性 / 多段动态路径，生成动态参数映射；
 * - 无法静态确定的动态路径标 DYNAMIC_UNRESOLVED，绝不默认 PASS；
 * - 追踪 req.params / body / query -> handler -> Service 参数转发、丢弃、覆盖、Service 实际消费；
 * - 业务参数未消费、路径参数不一致等全部阻断 cutover_ready。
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

/* ------------------------------------------------------------------ */
/* 动态路径表达式解析                                                   */
/* ------------------------------------------------------------------ */

function splitTopLevelConcat(expr) {
  const parts = [];
  let start = 0;
  let depth = 0;
  let state = 'code';
  for (let i = 0; i < expr.length; i += 1) {
    const c = expr[i];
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
    else if (c === '+' && depth === 0) { parts.push(expr.slice(start, i).trim()); start = i + 1; }
  }
  const tail = expr.slice(start).trim();
  if (tail) parts.push(tail);
  return parts.filter((p) => p.length > 0);
}

function parseTemplateLiteral(tpl) {
  // tpl includes surrounding backticks
  const inner = tpl.slice(1, -1);
  const tokens = [];
  let cur = '';
  for (let i = 0; i < inner.length; i += 1) {
    const c = inner[i];
    if (c === '\\') { cur += inner[i + 1] || ''; i += 1; continue; }
    if (c === '$' && inner[i + 1] === '{') {
      if (cur) { tokens.push({ type: 'literal', value: cur }); cur = ''; }
      let depth = 1;
      let j = i + 2;
      let st = 'code';
      for (; j < inner.length; j += 1) {
        const cc = inner[j];
        if (st !== 'code') {
          if (cc === '\\') { j += 1; continue; }
          if (st === 'single' && cc === "'") st = 'code';
          else if (st === 'double' && cc === '"') st = 'code';
          else if (st === 'template' && cc === '`') st = 'code';
          continue;
        }
        if (cc === "'") { st = 'single'; continue; }
        if (cc === '"') { st = 'double'; continue; }
        if (cc === '`') { st = 'template'; continue; }
        if (cc === '{') depth += 1;
        else if (cc === '}') { depth -= 1; if (depth === 0) break; }
      }
      const dynExpr = inner.slice(i + 2, j).trim();
      tokens.push({ type: 'dynamic', expr: dynExpr });
      i = j;
      continue;
    }
    cur += c;
  }
  if (cur) tokens.push({ type: 'literal', value: cur });
  return tokens;
}

function tokenizePathExpr(expr) {
  const tokens = [];
  for (const chunk of splitTopLevelConcat(expr)) {
    const t = chunk.trim();
    if (!t) continue;
    if ((t.startsWith("'") && t.endsWith("'")) || (t.startsWith('"') && t.endsWith('"'))) {
      tokens.push({ type: 'literal', value: unquoteLiteral(t) });
    } else if (t.startsWith('`') && t.endsWith('`')) {
      for (const tok of parseTemplateLiteral(t)) tokens.push(tok);
    } else {
      tokens.push({ type: 'dynamic', expr: t });
    }
  }
  return tokens;
}

function stripOuterParens(expr) {
  let t = String(expr || '').trim();
  while (t.startsWith('(') && t.endsWith(')')) {
    const close = findMatching(t, 0, '(', ')');
    if (close !== t.length - 1) break;
    t = t.slice(1, -1).trim();
  }
  return t;
}

function normalizeDynamicExpr(raw) {
  let e = stripOuterParens(raw);
  let status = 'RESOLVED';
  let guard = 0;
  while (guard < 6) {
    guard += 1;
    const wrap = /^(encodeURIComponent|encodeURI|String|Number|Boolean)\s*\(([\s\S]*)\)$/.exec(e);
    if (wrap) {
      const open = e.indexOf('(');
      const close = findMatching(e, open, '(', ')');
      if (close === e.length - 1) { e = stripOuterParens(wrap[2]); continue; }
    }
    const trim = /^([\s\S]+?)\s*\.\s*trim\s*\(\s*\)$/.exec(e);
    if (trim) { e = stripOuterParens(trim[1]); continue; }
    break;
  }
  const original = String(raw || '').trim();
  if (/^[A-Za-z_$][\w$]*$/.test(e)) {
    return { status, name: e, expression: original, normalized: e };
  }
  let m = /^([A-Za-z_$][\w$]*)(?:\?\.|\.)([A-Za-z_$][\w$]*)$/.exec(e);
  if (m) return { status, name: m[2], expression: original, normalized: e };
  m = /^([A-Za-z_$][\w$]*(?:(?:\?\.|\.)[A-Za-z_$][\w$]*)*)\[\s*['"]([A-Za-z_$][\w$]*)['"]\s*\]$/.exec(e);
  if (m) return { status, name: m[2], expression: original, normalized: e };
  // 多级对象属性 a.b.id → 最后一段属性名作为参数名
  m = /^[A-Za-z_$][\w$]*(?:(?:\?\.|\.)[A-Za-z_$][\w$]*)+$/.exec(e);
  if (m) {
    const parts = e.split(/\?\.|\./).filter(Boolean);
    return { status, name: parts[parts.length - 1], expression: original, normalized: e };
  }
  return { status: 'UNRESOLVED', name: null, expression: original, normalized: e };
}

function pathInfoFromExpr(expr, fileText, position) {
  const tokens = tokenizePathExpr(expr);
  const queryKeys = new Set();
  const dynamicParams = [];
  const unresolvedExpressions = [];
  let pathname = '';
  let inQuery = false;
  let queryTail = '';

  // 1) query 键：先从字符串字面量中收集；兼容 `?a=1` / `&b=` 与三元条件内的 query 片段
  for (const lit of collectStringLiterals(expr)) {
    const qIdx = lit.indexOf('?');
    const qSource = qIdx >= 0 ? lit.slice(qIdx) : lit;
    for (const km of qSource.matchAll(/[?&]([A-Za-z_]\w*)=/g)) queryKeys.add(km[1]);
  }

  const appendPathLiteral = (val) => {
    if (!val) return;
    if (!pathname) {
      const idx = val.indexOf('/api/mobile/v1');
      if (idx >= 0) pathname += val.slice(idx);
      else if (val.startsWith('/')) pathname += val;
      return;
    }
    if (!pathname.includes('/api/mobile/v1')) {
      const idx = val.indexOf('/api/mobile/v1');
      if (idx >= 0) pathname += val.slice(idx);
      return;
    }
    pathname += val;
  };

  for (let i = 0; i < tokens.length; i += 1) {
    const tok = tokens[i];
    if (tok.type === 'literal') {
      let val = tok.value;
      if (!inQuery) {
        const qIdx = val.indexOf('?');
        if (qIdx >= 0) {
          appendPathLiteral(val.slice(0, qIdx));
          inQuery = true;
          queryTail += val.slice(qIdx + 1);
        } else {
          appendPathLiteral(val);
        }
      } else {
        queryTail += val;
      }
      continue;
    }
    const raw = tok.expr;
    // 2) 可选 query 三元表达式：如 (q ? '?q=' + encodeURIComponent(q) : '')
    if (!inQuery && /['"`][?&][A-Za-z_]\w*=/.test(raw)) {
      // query 键已由字面量扫描收集；不把条件分支拼进路径
      continue;
    }
    if (inQuery) { queryTail += ':dynamic'; continue; }
    const norm = normalizeDynamicExpr(raw);
    // 路径尚未开始时，简单基准变量（API_BASE / BASE_URL）不是路径参数
    if (!pathname.includes('/api/mobile/v1')) {
      if (norm.status === 'RESOLVED' && /^[A-Za-z_$][\w$]*$/.test(norm.normalized) && !/^(id|ID)$/.test(norm.normalized)) {
        // 可能是 base 前缀变量；保留动态信息但不视为路径参数
        continue;
      }
      // 若后面还有 /api/mobile/v1 字面量，则前面的未知动态仅当作 base 前缀
      const restHasApi = tokens.slice(i + 1).some((t) => t.type === 'literal' && t.value.includes('/api/mobile/v1'));
      if (restHasApi) continue;
    }
    const prevChar = pathname.slice(-1);
    let nextStartsSlashOrEnd = true;
    const nextTok = tokens[i + 1];
    if (nextTok && nextTok.type === 'literal') {
      nextStartsSlashOrEnd = nextTok.value.startsWith('/') || nextTok.value === '';
    }
    const atSegmentStart = pathname === '' || prevChar === '/';
    if (norm.status === 'RESOLVED' && atSegmentStart && nextStartsSlashOrEnd) {
      pathname += ':' + norm.name;
      dynamicParams.push({
        name: norm.name,
        expression: raw.trim(),
        normalized_expression: norm.normalized,
        status: 'RESOLVED',
        kind: /^[A-Za-z_$][\w$]*$/.test(norm.normalized) ? 'identifier' : 'member_expression',
        route_segment_index: pathname.split('/').length - 1,
      });
    } else {
      const idx = dynamicParams.length;
      pathname += `:__UNRESOLVED_${idx}`;
      dynamicParams.push({
        name: norm.name || null,
        expression: raw.trim(),
        normalized_expression: norm.normalized,
        status: 'UNRESOLVED',
        kind: 'unresolved_expression',
        route_segment_index: pathname.split('/').length - 1,
      });
      unresolvedExpressions.push(raw.trim());
    }
  }

  if (!pathname) return null;
  if (!pathname.includes('/api/mobile/v1')) return null;
  pathname = pathname.replace(/\/+$/, '') || '/';
  if (pathname.endsWith('/:id/url')) pathname = pathname; // 保留真实拼出的 /:id/url

  // 3) query 变量（params.push('mine=1') / const params = ['offset=', ...]）邻近源码收集键名
  const queryVariable = /\b([A-Za-z_]\w*)\.join\(/.exec(expr);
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
    if (lastArr) for (const km of lastArr.matchAll(/['"]([A-Za-z_]\\w*)=/g)) queryKeys.add(km[1]);
  }

  return {
    pathname,
    query_keys: [...queryKeys].sort(),
    dynamic_params: dynamicParams,
    unresolved_expressions: unresolvedExpressions,
    dynamic_unresolved: unresolvedExpressions.length > 0,
  };
}

/* ------------------------------------------------------------------ */
/* 基础 AST-lite 解析                                                   */
/* ------------------------------------------------------------------ */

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

/**
 * FIXUP01 WP-A：小程序请求 URL 统一经 buildApiUrl(path) 构建，审计器需解包其首个参数，
 * 继续把真实上传/下载/刷新调用纳入契约核验（避免包装器导致调用计数静默漏报）。
 */
function unwrapUrlBuilder(expr) {
  const e = String(expr || '').trim();
  const m = /^buildApiUrl\s*\(([\s\S]*)\)$/.exec(e);
  return m ? m[1].trim() : e;
}

function collectMiniProgramCalls(rootDir) {
  const miniRoot = path.join(rootDir, 'miniprogram', 'miniprogram');
  const calls = [];
  const legacy = [];
  for (const full of walk(miniRoot)) {
    const rel = path.relative(rootDir, full).replace(/\\/g, '/');
    if (rel.endsWith('/api/client.ts')) continue;
    const raw = fs.readFileSync(full, 'utf8');
    const text = stripComments(raw);
    const lineForPos = (pos) => text.slice(0, pos).split('\n').length;

    for (const lm of text.matchAll(/['"`](\/api\/mobile\/(?!v1)[^'"`]*)['"`]/g)) {
      const rawPath = lm[1];
      legacy.push({ file: rel, line: lineForPos(lm.index), pathname: rawPath.split('?')[0], raw_path: rawPath });
    }

    // wx.uploadFile / wx.request
    for (const wm of text.matchAll(/\bwx\.(uploadFile|request)\s*\(/g)) {
      const open = wm.index + wm[0].length - 1;
      const split = splitTopLevelArgs(text, open);
      if (!split.args.length) continue;
      const obj = objectLiteralAt(split.args[0]);
      if (!obj) continue;
      const props = parseObjectProps(obj);
      const prop = (name) => (props.find((p) => p.name === name) || {}).value || '';
      let urlExpr = unwrapUrlBuilder(prop('url'));
      if (/^[A-Za-z_$][\w$]*$/.test(urlExpr.trim())) {
        const resolvedUrl = resolveIdentifierExpr(text, urlExpr.trim(), wm.index);
        if (resolvedUrl) urlExpr = resolvedUrl;
      }
      const info = pathInfoFromExpr(urlExpr, text, wm.index);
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
      const resolvedPathParams = info.dynamic_params.filter((d) => d.status === 'RESOLVED').map((d) => d.name);
      calls.push({
        file: rel, line: lineForPos(wm.index), method, pathname: info.pathname,
        query_keys: info.query_keys, body_keys: bodyKeys, body_shape: bodyShape,
        path_params: resolvedPathParams,
        dynamic_params: info.dynamic_params,
        dynamic_unresolved: info.dynamic_unresolved,
        unresolved_expressions: info.unresolved_expressions,
        raw_path_expr: urlExpr.trim(),
        multipart: isUpload, call_kind: isUpload ? 'wx.uploadFile' : 'wx.request',
      });
    }

    // apiGet/apiPost/mobileApiGet/mobileApiPost/request/mobileApiRequest
    const callRe = /\b(apiGet|apiPost|mobileApiGet|mobileApiPost|mobileApiRequest|request)\s*(?:<[^<>()]*>)?\s*\(/g;
    let cm;
    while ((cm = callRe.exec(text))) {
      const before = text.slice(Math.max(0, cm.index - 30), cm.index);
      if (/(?:function\s+|\.\s*)$/.test(before)) continue;
      const open = cm.index + cm[0].length - 1;
      const split = splitTopLevelArgs(text, open);
      if (!split.args.length) continue;
      const first = split.args[0];
      let expr = unwrapUrlBuilder(first);
      if (/^[A-Za-z_$][\w$]*$/.test(expr.trim())) {
        const resolved = resolveIdentifierExpr(text, first.trim(), cm.index);
        if (resolved) expr = resolved;
      }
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
      } else if (name === 'mobileApiGet') {
        const opts = objectLiteralAt(split.args[1] || '');
        // mobileApiGet(path, opts)
      }
      const body = bodyFromExpr(bodyExpr, text, cm.index);
      const resolvedPathParams = info.dynamic_params.filter((d) => d.status === 'RESOLVED').map((d) => d.name);
      calls.push({
        file: rel, line: lineForPos(cm.index), method, pathname: info.pathname,
        query_keys: info.query_keys, body_keys: body.keys, body_shape: body.shape,
        path_params: resolvedPathParams,
        dynamic_params: info.dynamic_params,
        dynamic_unresolved: info.dynamic_unresolved,
        unresolved_expressions: info.unresolved_expressions,
        raw_path_expr: expr.trim(),
        multipart: false, call_kind: name,
      });
    }
  }
  const seen = new Set();
  const deduped = calls.filter((c) => {
    const k = `${c.file}:${c.line}:${c.method}:${c.pathname}:${c.call_kind}`;
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
  return { calls: deduped.sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line), legacy };
}

/* ------------------------------------------------------------------ */
/* Service 参数消费 / handler 转发分析                                   */
/* ------------------------------------------------------------------ */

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
  return { params: splitParamsList(m[1]), paramsRaw: m[1], body: source.slice(open, close + 1), start: m.index };
}

function splitParamsList(raw) {
  const s = String(raw || '').trim();
  if (!s) return [];
  const out = [];
  let start = 0;
  let depth = 0;
  let state = 'code';
  for (let i = 0; i < s.length; i += 1) {
    const c = s[i];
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
    else if (c === ',' && depth === 0) { out.push(s.slice(start, i).trim()); start = i + 1; }
  }
  const tail = s.slice(start).trim();
  if (tail) out.push(tail);
  return out;
}

function parseDestructuredParams(paramText) {
  const t = String(paramText || '').trim();
  if (!t.startsWith('{')) return null;
  const close = findMatching(t, 0, '{', '}');
  const inner = t.slice(1, close < 0 ? t.length : close);
  const fields = [];
  for (const part of splitParamsList(inner)) {
    if (!part) continue;
    const cleaned = part.split('=')[0].trim();
    const m = /^([A-Za-z_$][\w$]*)(?:\s*:\s*([A-Za-z_$][\w$]*))?$/.exec(cleaned);
    if (!m) continue;
    fields.push({ field: m[1], varName: m[2] || m[1] });
  }
  return fields;
}

const MEANINGFUL_RE = /\b(?:return|throw|if|switch|while|for|await)\b|\.query\s*\(|JSON\.stringify\s*\(|\.push\s*\(|\.includes\s*\(|\b(?:INSERT|UPDATE|DELETE|SELECT|WHERE|COALESCE)\b/;

function meaningfulAround(text, index, keywordRe) {
  // 以分号作为语句边界，避免把后续 return/query 误归到当前参数（尤其是单行 fixture/service）
  const prevSemi = text.lastIndexOf(';', index);
  let start = prevSemi >= 0 ? prevSemi + 1 : Math.max(0, index - 320);
  const nextSemi = text.indexOf(';', index);
  let end = nextSemi >= 0 ? nextSemi : Math.min(text.length, index + 320);
  // 若当前位于括号/花括号内且跨行（SQL 多行语句），扩展到语句边界仍由分号限定
  const stmt = text.slice(start, end);
  if (keywordRe.test(stmt)) return true;
  const near = text.slice(Math.max(start, index - 80), Math.min(end, index + 80));
  return /(?:\|\||&&|\?(?![.?]))/.test(near);
}

function findWordOccurrences(text, word) {
  const re = new RegExp(`\\b${word.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`, 'g');
  const out = [];
  let m;
  while ((m = re.exec(text))) out.push(m.index);
  return out;
}

function collectAliasesForVar(body, varName, aliasSet) {
  let changed = true;
  while (changed) {
    changed = false;
    const re = /(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*(?::[^=;]+)?=\s*([^;\n]+)/g;
    let m;
    while ((m = re.exec(body))) {
      const lhs = m[1];
      const rhs = m[2];
      if (aliasSet.has(lhs)) continue;
      for (const a of aliasSet) {
        if (new RegExp(`\\b${a.replace(/[.$]/g, '\\$&')}\\b`).test(rhs)) { aliasSet.add(lhs); changed = true; break; }
      }
    }
  }
}

function analyzeNamedVarConsumption(body, varName) {
  if (!body || !varName || !/^[A-Za-z_$][\w$]*$/.test(varName)) return { consumed: false, evidence: [] };
  const aliases = new Set([varName]);
  collectAliasesForVar(body, varName, aliases);
  const evidence = [];
  for (const a of aliases) {
    for (const idx of findWordOccurrences(body, a)) {
      // 跳过形如 const a = ... 的声明左值
      const before = body.slice(Math.max(0, idx - 24), idx);
      if (/(?:const|let|var)\s*$/.test(before)) continue;
      // 跳过声明行本身作为 RHS 的简单别名赋值（alias 传播已处理）
      const lineStart = body.lastIndexOf('\n', idx) + 1;
      const lineEndRaw = body.indexOf('\n', idx);
      const lineEnd = lineEndRaw < 0 ? body.length : lineEndRaw;
      const line = body.slice(lineStart, lineEnd);
      const rhsAliasDecl = new RegExp(`^\\s*(?:const|let|var)\\s+[A-Za-z_$][\\w$]*\\s*(?::[^=]+)?=\\s*[^=]*\\b${a}\\b`).test(line);
      const isDeclarationOfAlias = /^\s*(?:const|let|var)\s+[A-Za-z_$][\w$]*/.test(line) && rhsAliasDecl;
      if (isDeclarationOfAlias) continue;
      if (meaningfulAround(body, idx, MEANINGFUL_RE)) {
        evidence.push(line.trim().slice(0, 160));
      }
    }
  }
  return { consumed: evidence.length > 0, evidence: [...new Set(evidence)] };
}

function analyzePayloadFields(body, p) {
  const fields = new Map();
  const ensure = (name) => {
    if (!fields.has(name)) fields.set(name, { name, read: true, consumed: false, aliases: new Set([name]), evidence: [] });
    return fields.get(name);
  };
  if (!body || !p || !/^[A-Za-z_$][\w$]*$/.test(p)) return [];
  const accessRe = new RegExp(`\\b${p}(?:\\?\\.|\\.)([A-Za-z_]\\w*)`, 'g');
  let m;
  while ((m = accessRe.exec(body))) ensure(m[1]);
  // 解构 const { a, b: c } = payload
  const destructRe = new RegExp(`(?:const|let|var)\\s*\\{([^}]*)\\}\\s*=\\s*${p}\\b`, 'g');
  while ((m = destructRe.exec(body))) {
    for (const part of splitParamsList(m[1])) {
      const cleaned = part.split('=')[0].trim();
      const dm = /^([A-Za-z_$][\w$]*)(?:\s*:\s*([A-Za-z_$][\w$]*))?$/.exec(cleaned);
      if (!dm) continue;
      const f = ensure(dm[1]);
      f.aliases.add(dm[2] || dm[1]);
    }
  }
  // 别名传播：const x = toId(payload.id) / const stored = { a: payload.a }
  for (const f of fields.values()) {
    const accessWord = `${p}.${f.name}`;
    let changed = true;
    while (changed) {
      changed = false;
      const re = /(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*(?::[^=;]+)?=\s*([^;\n]+)/g;
      let dm;
      while ((dm = re.exec(body))) {
        const lhs = dm[1];
        const rhs = dm[2];
        if (f.aliases.has(lhs)) continue;
        const usesField = new RegExp(`\\b${p}(?:\\?\\.|\\.)${f.name}\\b`).test(rhs)
          || [...f.aliases].some((a) => new RegExp(`\\b${a}\\b`).test(rhs));
        if (usesField) { f.aliases.add(lhs); changed = true; }
      }
    }
  }
  // 判定实际消费：直接访问或别名在业务语境（return / db.query / if / JSON.stringify / SQL）中出现
  for (const f of fields.values()) {
    const accessRe2 = new RegExp(`\\b${p}(?:\\?\\.|\\.)${f.name}\\b`, 'g');
    const evidence = [];
    const occurrences = [];
    let am;
    while ((am = accessRe2.exec(body))) occurrences.push({ idx: am.index, word: `${p}.${f.name}` });
    for (const a of f.aliases) {
      const reA = new RegExp(`\\b${a}\\b`, 'g');
      let mm;
      while ((mm = reA.exec(body))) occurrences.push({ idx: mm.index, word: a });
    }
    for (const occ of occurrences) {
      const lineStart = body.lastIndexOf('\n', occ.idx) + 1;
      const lineEndRaw = body.indexOf('\n', occ.idx);
      const lineEnd = lineEndRaw < 0 ? body.length : lineEndRaw;
      const line = body.slice(lineStart, lineEnd);
      // 跳过 `const x = ...payload.field...` 的纯别名声明行（下一行/后续使用才作数）
      const isAliasDecl = /^\s*(?:const|let|var)\s+[A-Za-z_$][\w$]*\s*(?::[^=]+)?=\s*/.test(line)
        && [...f.aliases].some((a) => new RegExp(`\\b${a}\\b`).test(line.split('=').slice(1).join('=')))
        && !/\.query\s*\(|return\b|throw\b/.test(line);
      if (isAliasDecl) continue;
      if (meaningfulAround(body, occ.idx, MEANINGFUL_RE) || /\.query\s*\(|JSON\.stringify\s*\(|\breturn\b/.test(body.slice(Math.max(0, occ.idx - 500), Math.min(body.length, occ.idx + 500)))) {
        if (meaningfulAround(body, occ.idx, MEANINGFUL_RE)) {
          evidence.push(line.trim().slice(0, 160));
          break;
        }
      }
    }
    if (evidence.length) { f.consumed = true; f.evidence = [...new Set(evidence)]; }
    delete f.aliases;
  }
  return [...fields.values()].sort((a, b) => a.name.localeCompare(b.name));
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
    for (const p of splitParamsList(m[1])) {
      const n = p.split(':')[0].trim().split('=')[0].trim();
      if (/^[A-Za-z_]\w*$/.test(n)) target.add(n);
    }
  }
  const multipart = new Set();
  for (const m of handlerText.matchAll(/\.(?:single|array)\(\s*['"]([A-Za-z_]\w*)['"]\s*\)/g)) multipart.add(m[1]);
  if (/req\.file\b/.test(handlerText) && multipart.size === 0) multipart.add('file');
  if (multipart.size) for (const f of multipart) body.add(f);
  return { query: [...query].sort(), body: [...body].sort(), path: [...pathParams].sort(), multipart: [...multipart].sort() };
}

function findServiceFunction(rootDir, fnName) {
  const svcDir = path.join(rootDir, 'server', 'services');
  if (!fs.existsSync(svcDir)) return null;
  for (const f of fs.readdirSync(svcDir)) {
    if (!f.endsWith('.js')) continue;
    const full = path.join(svcDir, f);
    let src = '';
    try { src = fs.readFileSync(full, 'utf8'); } catch (_) { continue; }
    if (!new RegExp(`(?:async\\s+)?function\\s+${fnName}\\s*\\(`).test(src)) continue;
    const fn = extractFunctionBody(src, fnName);
    if (fn) return { file: `server/services/${f}`, source: src, fn };
  }
  return null;
}

function analyzeServiceCallUsage(rootDir, svcPath, fnName, handlerText, callIndex, callOpen) {
  let svcSource = '';
  try { svcSource = fs.readFileSync(svcPath, 'utf8'); } catch (_) { return null; }
  const fn = extractFunctionBody(svcSource, fnName);
  if (!fn) return { function: fnName, found: false, payload_param: null, declared_fields: [], consumed_fields: [], unconsumed_fields: [], forwarding: null, scalar_consumption: {} };
  const split = splitTopLevelArgs(handlerText, callOpen);
  const args = split.args || [];
  const lastParamRaw = fn.params.length ? fn.params[fn.params.length - 1] : '';
  const lastParamNameRaw = lastParamRaw.split('=')[0].trim();
  const isDestructured = lastParamNameRaw.startsWith('{');
  const payloadArg = args.length ? args[args.length - 1] : '';
  const payloadArgStrip = stripOuterParens(payloadArg);
  const result = {
    function: fnName,
    found: true,
    raw_args: args,
    payload_param: lastParamNameRaw,
    payload_arg: payloadArgStrip,
    declared_fields: [],
    consumed_fields: [],
    unconsumed_fields: [],
    forwarding: { mode: 'unknown', passthrough: false, forwarded_keys: [], source_map: {}, overwritten: [], dropped: [] },
    scalar_consumption: {},
    arg_bindings: [],
  };

  // 绑定所有 handler 实参到 service 形参：记录 body/query 字段直接作为实参传入的情况
  for (let i = 0; i < fn.params.length; i += 1) {
    const prm = fn.params[i].split('=')[0].trim();
    const arg = args[i] || '';
    const refs = [];
    for (const rm of arg.matchAll(/\b(?:req\.body|req\.query|body|q|payload)(?:\?\.|\.)([A-Za-z_]\w*)/g)) refs.push(rm[1]);
    const binding = { index: i, param: prm, arg: arg.trim(), referenced_fields: [...new Set(refs)], consumed: false, param_name: null };
    if (/^[A-Za-z_$][\w$]*$/.test(prm)) {
      binding.param_name = prm;
      if (refs.length) {
        const c = analyzeNamedVarConsumption(fn.body, prm);
        binding.consumed = c.consumed;
        binding.evidence = c.evidence;
        result.scalar_consumption[prm] = binding;
      }
    } else if (prm.startsWith('{')) {
      const dfields = parseDestructuredParams(prm) || [];
      binding.param_name = dfields.map((d) => d.field).join(',');
      binding.destructured_fields = dfields;
      // handler 对象属性映射到 service 解构参数
      const obj = objectLiteralAt(arg);
      if (obj) {
        const props = parseObjectProps(obj);
        for (const d of dfields) {
          const prop = props.find((p) => p.name === d.field);
          if (prop) {
            const srcFields = [...prop.value.matchAll(/\b(?:req\.body|req\.query|body|q|payload)(?:\?\.|\.)([A-Za-z_]\w*)/g)].map((x) => x[1]);
            const c = analyzeNamedVarConsumption(fn.body, d.varName);
            result.arg_bindings.push({ param_field: d.field, arg_prop: prop.name, source_fields: srcFields, consumed: c.consumed, evidence: c.evidence });
          }
        }
      }
    }
    result.arg_bindings.push(binding);
  }

  // 解析 payload 形参（最后一个形参）
  if (isDestructured) {
    const dfields = parseDestructuredParams(lastParamRaw) || [];
    for (const d of dfields) {
      const c = analyzeNamedVarConsumption(fn.body, d.varName);
      result.declared_fields.push({ name: d.field, read: true, consumed: c.consumed, evidence: c.evidence });
    }
  } else if (/^[A-Za-z_$][\w$]*$/.test(lastParamNameRaw)) {
    const pName = lastParamNameRaw;
    const payloadFields = analyzePayloadFields(fn.body, pName);
    // 若 handler 实参是标量（非透传对象/对象字面量），按标量变量分析消费
    const argObj = objectLiteralAt(payloadArgStrip);
    const isWholeObjectPass = /^(?:[A-Za-z_$][\w$]*|req\.(?:body|query)|\{\})$/.test(payloadArgStrip) || !!argObj;
    if (!isWholeObjectPass || /^(?:id|record_id|q\.id|q\.record_id)$/.test(payloadArgStrip)) {
      const cVar = analyzeNamedVarConsumption(fn.body, pName);
      result.scalar_consumption[pName] = { param: pName, arg: payloadArgStrip, consumed: cVar.consumed, evidence: cVar.evidence };
    }
    for (const f of payloadFields) result.declared_fields.push(f);
  }

  // Handler 转发分析（仅针对最后一个 payload 实参）
  const bodyAliases = /\b(?:body|q|payload)\b/.test(handlerText);
  const argObj = objectLiteralAt(payloadArgStrip);
  if (argObj) {
    const props = parseObjectProps(argObj);
    result.forwarding.mode = 'object_literal';
    result.forwarding.forwarded_keys = props.map((p) => p.name);
    for (const p of props) {
      const srcRefs = [...p.value.matchAll(/\b(?:req\.body|req\.query|body|q|payload)(?:\?\.|\.)([A-Za-z_]\w*)/g)].map((x) => x[1]);
      result.forwarding.source_map[p.name] = srcRefs;
      if (srcRefs.length === 0) result.forwarding.overwritten.push(p.name);
      if (srcRefs.length > 0 && !srcRefs.includes(p.name)) result.forwarding.mapping_mismatch = result.forwarding.mapping_mismatch || {};
      if (srcRefs.length > 0 && !srcRefs.includes(p.name)) result.forwarding.mapping_mismatch[p.name] = srcRefs;
    }
  } else if (/^(?:body|q|payload|req\.body|req\.query)$/.test(payloadArgStrip) || /^(?:q|body)$/.test(payloadArgStrip)) {
    result.forwarding.mode = 'passthrough';
    result.forwarding.passthrough = true;
  } else {
    result.forwarding.mode = 'expression';
    result.forwarding.expression = payloadArgStrip;
  }
  // 检测 handler 对 body/q 字段覆盖赋值：body.x = ...（排除 ===/=> 与简单重命名）
  const overwriteRe = /\b(?:body|q|payload|req\.body|req\.query)(?:\?\.|\.)([A-Za-z_]\w*)\s*=(?!=)/g;
  let om;
  while ((om = overwriteRe.exec(handlerText))) {
    const field = om[1];
    // 若赋值右侧不是同一字段（例如 body.x = body.x 归一化）则记为覆盖
    const lineStart = handlerText.lastIndexOf('\n', om.index) + 1;
    const lineEndRaw = handlerText.indexOf('\n', om.index);
    const line = handlerText.slice(lineStart, lineEndRaw < 0 ? handlerText.length : lineEndRaw);
    const rhs = line.slice(line.indexOf(om[0]) + om[0].length);
    if (!new RegExp(`\\b(?:body|q|payload|req\\.body|req\\.query)(?:\\?\\.|\\.)${field}\\b`).test(rhs)) {
      if (!result.forwarding.overwritten.includes(field)) result.forwarding.overwritten.push(field);
    }
  }

  result.declared_fields = [...new Map(result.declared_fields.map((f) => [f.name, f])).values()];
  result.consumed_fields = result.declared_fields.filter((f) => f.consumed).map((f) => f.name);
  result.unconsumed_fields = result.declared_fields.filter((f) => !f.consumed).map((f) => f.name);
  result.declared_field_names = result.declared_fields.map((f) => f.name);
  return result;
}

/* ------------------------------------------------------------------ */
/* Express 路由解析                                                     */
/* ------------------------------------------------------------------ */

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
    const localAliases = { ...serviceAliases };
    for (const am of text.matchAll(/(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*require\(\s*['"](\.\.\/services\/[^'"]+)['"]\s*\)/g)) localAliases[am[1]] = am[2];
    for (let i = 0; i < routeDefs.length; i += 1) {
      const def = routeDefs[i];
      const handlerText = text.slice(def.bodyStart, i + 1 < routeDefs.length ? routeDefs[i + 1].start : text.length);
      const fullPath = joinRoute('/api/mobile/v1', mountPrefix, def.routePath);
      const pathParams = [...def.routePath.matchAll(/:([A-Za-z_]\w*)/g)].map((x) => x[1]);
      const serviceCalls = [];
      const serviceAnalyses = [];
      const serviceFields = { query: [], body: [], path: [] };
      const directPathParamLinks = [];

      // 1) svcAlias.fn(...) 形式
      const smRe = /\b([A-Za-z_$][\w$]*)\.([A-Za-z_$][\w$]*)\s*\(/g;
      let sm;
      while ((sm = smRe.exec(handlerText))) {
        const alias = sm[1];
        if (!localAliases[alias]) continue;
        const mod = localAliases[alias];
        const svcPath = path.resolve(routesDir, mod.endsWith('.js') ? mod : mod + '.js');
        const fnName = sm[2];
        const callOpen = sm.index + sm[0].length - 1;
        serviceCalls.push(`${path.basename(svcPath, '.js')}.${fnName}`);
        try {
          const usage = analyzeServiceCallUsage(rootDir, svcPath, fnName, handlerText, sm.index, callOpen);
          if (usage) serviceAnalyses.push(usage);
        } catch (_) { /* service 源不可读时保留调用名，参数核验将 fail-closed */ }
      }

      // 2) 直接业务函数调用（profile/attachments/activities）
      const directFnRe = /\b(createActivityWithOutbox|voidActivityWithOutbox|uploadAttachment|getAttachmentDownloadUrl|resolveMobileCapabilities|changePassword|getPermissionsForRole|hasAnyPermission)\s*\(/g;
      let dm;
      while ((dm = directFnRe.exec(handlerText))) {
        const fnName = dm[1];
        serviceCalls.push(fnName);
        const callOpen = dm.index + dm[0].length - 1;
        const found = findServiceFunction(rootDir, fnName);
        if (!found) continue;
        const args = splitTopLevelArgs(handlerText, callOpen).args || [];
        const firstArg = args[0] || '';
        const obj = objectLiteralAt(firstArg);
        const analysis = {
          function: fnName, found: true, direct_call: true, declared_fields: [], consumed_fields: [], unconsumed_fields: [],
          forwarding: { mode: obj ? 'object_literal' : 'expression', forwarded_keys: [], source_map: {}, overwritten: [], dropped: [] },
          arg_bindings: [],
        };
        const dfields = parseDestructuredParams(found.fn.params[0] || '') || [];
        if (obj && dfields.length) {
          const props = parseObjectProps(obj);
          for (const d of dfields) {
            const prop = props.find((p) => p.name === d.field);
            if (!prop) {
              analysis.declared_fields.push({ name: d.field, read: true, consumed: false, evidence: [] });
              continue;
            }
            analysis.forwarding.forwarded_keys.push(prop.name);
            const srcRefs = [...prop.value.matchAll(/\b(?:req\.body|req\.query|req\.params|body|q|params|payload)(?:\?\.|\.)([A-Za-z_]\w*)/g)].map((x) => x[1]);
            analysis.forwarding.source_map[prop.name] = srcRefs;
            const c = analyzeNamedVarConsumption(found.fn.body, d.varName);
            analysis.declared_fields.push({ name: d.field, read: true, consumed: c.consumed, evidence: c.evidence });
            if (srcRefs.length) directPathParamLinks.push({ service: fnName, service_param: d.field, service_var: d.varName, source_fields: srcRefs, consumed: c.consumed, evidence: c.evidence, arg_value: prop.value });
          }
        } else if (!obj && /^[A-Za-z_$][\w$]*$/.test(firstArg.trim())) {
          // 直接标量传参
          const c = analyzeNamedVarConsumption(found.fn.body, found.fn.params[0]);
          analysis.declared_fields.push({ name: found.fn.params[0], read: true, consumed: c.consumed, evidence: c.evidence });
        }
        analysis.declared_field_names = analysis.declared_fields.map((f) => f.name);
        analysis.consumed_fields = analysis.declared_fields.filter((f) => f.consumed).map((f) => f.name);
        analysis.unconsumed_fields = analysis.declared_fields.filter((f) => !f.consumed).map((f) => f.name);
        serviceAnalyses.push(analysis);
      }

      const uniqueCalls = [...new Set(serviceCalls)];
      const parsed = extractHandlerParams(handlerText, def.method, serviceFields);
      const bodyParams = new Set(parsed.body);
      const queryParams = new Set(parsed.query);

      // 合并 service 声明/消费字段
      const declared = new Map();
      for (const an of serviceAnalyses) {
        for (const f of (an.declared_fields || [])) {
          if (!declared.has(f.name)) declared.set(f.name, { name: f.name, consumed: false, evidence: [] });
          const d = declared.get(f.name);
          d.consumed = d.consumed || !!f.consumed;
          d.evidence = [...new Set([...(d.evidence || []), ...(f.evidence || [])])];
        }
      }
      const serviceDeclaredNames = [...declared.keys()];
      const serviceConsumedNames = [...declared.values()].filter((f) => f.consumed).map((f) => f.name);
      for (const f of serviceDeclaredNames) {
        if (def.method === 'GET') serviceFields.query.push(f);
        else serviceFields.body.push(f);
      }
      if (def.method === 'GET') for (const qm of handlerText.matchAll(/\bq\.([A-Za-z_]\w*)/g)) serviceFields.query.push(qm[1]);

      // Handler 直接作为 service 标量实参传递的字段：已由 arg_bindings 判定 consumed
      const handlerArgEvaluated = new Map(); // field -> consumed
      let forwardedPassthrough = false;
      const forwardedObjectKeys = new Set();
      const overwrittenFields = new Set();
      let droppedFromObjectLiteral = false;
      for (const an of serviceAnalyses) {
        if (an.forwarding) {
          if (an.forwarding.passthrough) forwardedPassthrough = true;
          if (an.forwarding.mode === 'object_literal') droppedFromObjectLiteral = true;
          for (const k of an.forwarding.forwarded_keys || []) forwardedObjectKeys.add(k);
          for (const k of an.forwarding.overwritten || []) overwrittenFields.add(k);
        }
        for (const b of an.arg_bindings || []) {
          if (b.param_field) {
            for (const sf of b.source_fields || []) handlerArgEvaluated.set(sf, (handlerArgEvaluated.get(sf) || false) || !!b.consumed);
          } else if (b.param_name) {
            for (const sf of b.referenced_fields || []) handlerArgEvaluated.set(sf, (handlerArgEvaluated.get(sf) || false) || !!b.consumed);
          }
        }
      }
      // 直接函数调用对象属性中引用的 body/query 字段
      for (const an of serviceAnalyses) {
        if (!an.direct_call) continue;
        for (const link of directPathParamLinks) {
          if (link.service !== an.function) continue;
          for (const sf of link.source_fields) {
            if (link.arg_value && /\breq\.(?:body|query|params)\b/.test(link.arg_value)) {
              handlerArgEvaluated.set(sf, (handlerArgEvaluated.get(sf) || false) || !!link.consumed);
            }
          }
        }
      }

      const bodyAcceptsAny = def.method !== 'GET' && /\b(?:req\.body|body|payload)\b/.test(handlerText);
      if (def.method === 'GET') for (const f of bodyParams) queryParams.add(f);

      const hasServiceCall = uniqueCalls.some((c) => !c.startsWith('getPermissionsForRole') && !c.startsWith('hasAnyPermission'));
      const hasBusinessHandler = hasServiceCall || /\b(?:db|pool)\.query\s*\(/.test(handlerText);
      const authIndicators = [];
      for (const pat of [/req\.user\b/g, /req\.actor\b/g, /hasAnyPermission\s*\(/g, /getPermissionsForRole\s*\(/g, /requireRole\s*\(/g]) {
        if (pat.test(handlerText)) authIndicators.push(pat.source);
      }
      const permissionCodes = [...new Set([...handlerText.matchAll(/['"](hse:[a-z0-9:_-]+)['"]/g)].map((m) => m[1]))];

      // 路径参数 -> handler -> Service 追踪
      const pathParamTrace = pathParams.map((p) => {
        const escaped = p.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        const destructuredParams = new RegExp(`\\{[^}]*\\b${escaped}\\b[^}]*\\}\\s*=\\s*req\\.params\\b`).test(handlerText);
        const directRead = new RegExp(`(?:req\\.params|params)(?:\\?\\.|\\.)${escaped}\\b`).test(handlerText);
        const handlerRead = destructuredParams || directRead;
        const passedInSvcArgs = serviceAnalyses.some((an) => (an.raw_args || []).some((arg) => new RegExp(`(?:req\\.params|params)(?:\\?\\.|\\.)${escaped}\\b`).test(arg)))
          || new RegExp(`(?:svc|service|[A-Za-z_$][\\w$]*)\\.[A-Za-z_$][\\w$]*\\s*\\([^)]*(?:req\\.params|params)(?:\\?\\.|\\.)${escaped}\\b`).test(handlerText)
          || new RegExp(`(?:uploadAttachment|getAttachmentDownloadUrl|createActivityWithOutbox|changePassword)\\s*\\([^)]*(?:req\\.params|params)(?:\\?\\.|\\.)${escaped}\\b`).test(handlerText)
          || new RegExp(`(?:svc|service|[A-Za-z_$][\\w$]*)\\.[A-Za-z_$][\\w$]*\\s*\\([^)]*(?:req\\.params|params)\\b(?!\\s*\\?)`).test(handlerText);
        // 从 directPathParamLinks 查找具体服务消费
        let serviceConsumed = false;
        let serviceFunction = null;
        let serviceParam = null;
        for (const link of directPathParamLinks) {
          if ((link.source_fields || []).includes(p) && link.consumed) {
            serviceConsumed = true; serviceFunction = link.service; serviceParam = link.service_param; break;
          }
        }
        if (!serviceConsumed) {
          // 通用 svc.fn 调用：若实参包含 req.params.p，检查该 service 最后一个形参的消费
          for (let k = 0; k < serviceAnalyses.length; k += 1) {
            const an = serviceAnalyses[k];
            if (an.direct_call || !an.found) continue;
            if (new RegExp(`(?:req\\.params|params)(?:\\?\\.|\\.)${escaped}\\b`).test(an.payload_arg || '') || /^(?:req\.params|params)$/.test(String(an.payload_arg || '').trim())) {
              const consumed = an.scalar_consumption && Object.values(an.scalar_consumption).some((x) => x.consumed)
                || an.consumed_fields.length > 0;
              if (consumed) { serviceConsumed = true; serviceFunction = an.function; serviceParam = an.payload_param; break; }
            }
          }
        }
        return {
          param: p,
          handler_read: handlerRead,
          passed_to_service: passedInSvcArgs || directPathParamLinks.some((l) => (l.source_fields || []).includes(p)),
          service_consumed: serviceConsumed,
          service_function: serviceFunction,
          service_param: serviceParam,
        };
      });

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
        // FIX05: 参数消费证据
        service_fields_declared: serviceDeclaredNames.sort(),
        service_fields_consumed: serviceConsumedNames.sort(),
        service_fields_unconsumed: serviceDeclaredNames.filter((f) => !serviceConsumedNames.includes(f)).sort(),
        handler_forwarding: {
          passthrough: forwardedPassthrough,
          object_literal: droppedFromObjectLiteral,
          forwarded_keys: [...forwardedObjectKeys].sort(),
          overwritten: [...overwrittenFields].sort(),
          handler_arg_evaluated: Object.fromEntries(handlerArgEvaluated),
        },
        path_param_trace: pathParamTrace,
        service_analyses: serviceAnalyses.map((a) => ({
          function: a.function,
          found: a.found,
          payload_param: a.payload_param,
          payload_arg: a.payload_arg,
          declared_fields: a.declared_fields,
          consumed_fields: a.consumed_fields,
          unconsumed_fields: a.unconsumed_fields,
          forwarding: a.forwarding,
          scalar_consumption: a.scalar_consumption,
          arg_bindings: a.arg_bindings,
        })),
      });
    }
  };
  for (const mnt of mounts) parseRouteFile(mnt.mod, mnt.prefix);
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

/* ------------------------------------------------------------------ */
/* 契约审计主逻辑                                                       */
/* ------------------------------------------------------------------ */

/**
 * FIXUP01 WP-B：读取旧接口→v1 迁移矩阵，列出“必需业务路由缺口”。
 * 只有 v1Exists===true、targetRouteIsProposal===false 且 mappingStatus==='V1_AVAILABLE' 才算已解决；
 * 任一未解决条目都会阻断 cutover_ready（不能因小程序当前调用全部匹配就忽略矩阵中的必需路由缺口）。
 */
function collectMigrationMatrixGaps(rootDir) {
  const matrixPath = path.join(rootDir, 'server', 'config', 'legacyToV1MigrationMatrix.json');
  if (!fs.existsSync(matrixPath)) {
    return { matrixFound: false, total: 0, gaps: [] };
  }
  let matrix;
  try {
    matrix = JSON.parse(fs.readFileSync(matrixPath, 'utf8'));
  } catch (err) {
    return {
      matrixFound: true,
      parseError: true,
      total: 0,
      gaps: [{ id: '<matrix-parse-error>', issue: 'migration_matrix_parse_error:' + (err && err.message ? err.message : String(err)) }],
    };
  }
  const routes = Array.isArray(matrix && matrix.routes) ? matrix.routes : [];
  const gaps = [];
  for (const r of routes) {
    const reasons = [];
    if (r.v1Exists !== true) reasons.push(r.mappingStatus || 'v1_not_exists');
    if (r.targetRouteIsProposal !== false) reasons.push('target_route_is_proposal');
    if (r.mappingStatus !== 'V1_AVAILABLE') reasons.push('mapping_status:' + String(r.mappingStatus));
    if (reasons.length > 0) {
      gaps.push({
        id: r.id,
        domain: r.domain,
        action: r.action,
        legacyPath: r.legacyPath,
        v1Method: r.v1Method,
        v1Path: r.v1Path,
        mappingStatus: r.mappingStatus,
        v1Exists: r.v1Exists,
        targetRouteIsProposal: r.targetRouteIsProposal,
        issue: reasons.join('|'),
      });
    }
  }
  // summary 与 routes 计数不一致也视为矩阵不可信（fail-closed）
  const matrixConsistencyIssues = [];
  const summary = (matrix && matrix.summary) || {};
  const actualAvailable = routes.filter((r) => r.v1Exists === true).length;
  const actualMissing = routes.filter((r) => r.v1Exists !== true).length;
  if (summary.total !== routes.length) matrixConsistencyIssues.push(`summary.total=${summary.total}!=routes.length=${routes.length}`);
  if (summary.v1Available !== actualAvailable) matrixConsistencyIssues.push(`summary.v1Available=${summary.v1Available}!=${actualAvailable}`);
  if (summary.v1Missing !== actualMissing) matrixConsistencyIssues.push(`summary.v1Missing=${summary.v1Missing}!=${actualMissing}`);
  return {
    matrixFound: true,
    parseError: false,
    total: routes.length,
    v1Available: actualAvailable,
    v1Missing: actualMissing,
    gaps,
    matrixConsistencyIssues,
  };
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
    const parameterClassifications = [];
    let matchedRoute = methodMatches[0] || null;

    if (c.dynamic_unresolved) mismatches.push(`DYNAMIC_UNRESOLVED:${(c.unresolved_expressions || []).join('|')}`);
    if (pathMatches.length === 0) mismatches.push('path_not_registered');
    else if (methodMatches.length === 0) mismatches.push(`method_mismatch(available=${[...new Set(pathMatches.map((r) => r.method))].join(',')})`);

    if (matchedRoute) {
      if (!matchedRoute.mounted) mismatches.push('route_not_mounted');
      if (!matchedRoute.business_handler) mismatches.push('no_business_handler');
      if (!matchedRoute.auth_ok) mismatches.push('auth_chain_missing');

      // 路径参数映射与消费核验
      const routePathParams = matchedRoute.path_params || [];
      const routeParamSet = new Set(routePathParams);
      const callDyn = c.dynamic_params || [];
      const callPathParamNames = new Set(c.dynamic_params.filter((d) => d.status === 'RESOLVED').map((d) => d.name));
      if (callDyn.length > 0) {
        // 动态参数与 Express 路由按 segment 顺序匹配
        for (const p of routePathParams) {
          if (!callPathParamNames.has(p)) mismatches.push(`path_param_name_mismatch:${p}`);
        }
        for (const d of callDyn) {
          if (d.status !== 'RESOLVED') continue;
          if (!routeParamSet.has(d.name)) mismatches.push(`path_param_name_mismatch:client:${d.name}`);
        }
        const traceMap = new Map((matchedRoute.path_param_trace || []).map((t) => [t.param, t]));
        for (const p of routePathParams) {
          if (!callPathParamNames.has(p)) continue;
          const tr = traceMap.get(p);
          if (!tr || !tr.handler_read) mismatches.push(`path_param_not_consumed:${p}`);
          else if (!tr.passed_to_service) mismatches.push(`path_param_not_passed_to_service:${p}`);
          else if (!tr.service_consumed) mismatches.push(`path_param_service_not_consumed:${p}`);
        }
      } else if (callPathParamNames.size > 0) {
        // 正常不会走到：pathname 动态标记已放入 dynamic_params
        for (const name of callPathParamNames) if (!routeParamSet.has(name)) mismatches.push(`path_param_name_mismatch:${name}`);
      }

      // 参数位置与名称
      if (c.method === 'GET' && c.body_keys.length > 0) mismatches.push('parameter_location_mismatch:body_on_get');
      if (c.method === 'POST' && c.query_keys.length > 0 && matchedRoute.query_params.length === 0) mismatches.push('parameter_location_mismatch:query_on_post');

      const routeQuery = new Set(matchedRoute.query_params || []);
      const routeBody = new Set(matchedRoute.body_params || []);
      const declared = new Set(matchedRoute.service_fields_declared || []);
      const consumed = new Set(matchedRoute.service_fields_consumed || []);
      const forwarding = matchedRoute.handler_forwarding || {};
      const argEval = forwarding.handler_arg_evaluated || {};

      const evaluateParam = (loc, key) => {
        const declaredSet = loc === 'query' ? routeQuery : routeBody;
        if (!declaredSet.has(key)) {
          parameterWarnings.push(`unused_${loc}_parameter:${key}`);
          return { consumed: false, mismatch: `unused_${loc}_parameter:${key}` };
        }
        const isServiceDeclared = declared.has(key);
        const isServiceConsumed = consumed.has(key);
        const isArgConsumed = argEval[key] === true;
        // handler 对象字面量转发检查
        if (forwarding.object_literal) {
          if ((forwarding.overwritten || []).includes(key)) return { consumed: false, mismatch: `handler_parameter_overwritten:${key}` };
          if (!(forwarding.forwarded_keys || []).includes(key) && isServiceDeclared) {
            return { consumed: false, mismatch: `handler_parameter_dropped:${key}` };
          }
          if ((forwarding.forwarded_keys || []).includes(key) && isServiceDeclared && !isServiceConsumed) {
            return { consumed: false, mismatch: `service_parameter_not_consumed:${key}` };
          }
        }
        if ((forwarding.overwritten || []).includes(key)) return { consumed: false, mismatch: `handler_parameter_overwritten:${key}` };
        if (isServiceDeclared) {
          if (isServiceConsumed || isArgConsumed) return { consumed: true, mismatch: null };
          return { consumed: false, mismatch: `service_parameter_not_consumed:${key}` };
        }
        if (isArgConsumed) return { consumed: true, mismatch: null };
        // 只有 handler 读取/声明，既不在 service 声明中，也没有作为实参传递并消费
        parameterWarnings.push(`handler_read_but_not_forwarded:${loc}:${key}`);
        return { consumed: false, mismatch: `handler_parameter_dropped:${key}` };
      };

      // query 参数核验
      for (const k of c.query_keys || []) {
        const r = evaluateParam('query', k);
        if (r.mismatch) {
          if (c.query_keys.every((x) => !routeQuery.has(x))) {
            if (!mismatches.includes(`parameter_name_mismatch:query`)) mismatches.push(`parameter_name_mismatch:query`);
          } else {
            mismatches.push(r.mismatch);
          }
          if (r.mismatch.startsWith('unused_query_parameter:')) parameterWarnings.push(r.mismatch);
          else parameterWarnings.push(r.mismatch);
        }
      }
      // body 参数核验
      for (const k of c.body_keys || []) {
        const r = evaluateParam('body', k);
        if (r.mismatch) {
          if (c.body_keys.every((x) => !routeBody.has(x))) {
            if (!mismatches.includes(`parameter_name_mismatch:body`)) mismatches.push(`parameter_name_mismatch:body`);
            parameterWarnings.push(`unused_body_parameter:${k}`);
          } else {
            mismatches.push(r.mismatch);
            if (r.mismatch.startsWith('unused_')) parameterWarnings.push(r.mismatch);
          }
        }
      }
      if (c.body_keys.length > 0 && routeBody.size === 0 && !c.multipart && !matchedRoute.body_accepts_any) mismatches.push('parameter_location_mismatch:body_not_read_by_handler');
      if (matchedRoute.multipart_fields.length > 0 && matchedRoute.multipart_fields.includes('file') && !c.body_keys.includes('file') && !c.multipart) mismatches.push('parameter_location_mismatch:multipart_file_required');

      // 未解决业务参数：Service 声明但未消费的字段（即使客户端本次未传，也说明契约存在业务参数缺口）
      // 只有当客户端确实传了该字段时才阻断；客户端未传的字段单独保留风险提示。
    }

    const uniqueMismatches = [...new Set(mismatches)];
    const uniqueWarnings = [...new Set(parameterWarnings)];
    // 完整动态参数 -> Express 路由参数 -> service 映射
    const routeTraceMap = new Map(((matchedRoute && matchedRoute.path_param_trace) || []).map((t) => [t.param, t]));
    const dynamicParamMapping = (c.dynamic_params || []).map((d) => {
      const tr = d.name ? routeTraceMap.get(d.name) : null;
      return {
        client_expression: d.expression,
        client_param_name: d.name,
        status: d.status,
        http_path: c.pathname,
        express_param: d.name && matchedRoute && (matchedRoute.path_params || []).includes(d.name) ? `:${d.name}` : null,
        handler_read: tr ? !!tr.handler_read : false,
        service_function: tr ? tr.service_function : null,
        service_param: tr ? tr.service_param : null,
        service_consumed: tr ? !!tr.service_consumed : false,
      };
    });
    callMappings.push({
      file: c.file,
      line: c.line,
      method: c.method,
      pathname: c.pathname,
      raw_path_expr: c.raw_path_expr,
      call_kind: c.call_kind,
      query_keys: c.query_keys,
      body_keys: c.body_keys,
      body_shape: c.body_shape,
      path_params: c.path_params,
      dynamic_params: c.dynamic_params || [],
      dynamic_param_mapping: dynamicParamMapping,
      dynamic_unresolved: !!c.dynamic_unresolved,
      multipart: c.multipart,
      matched_route: matchedRoute ? { method: matchedRoute.method, path: matchedRoute.path, file: matchedRoute.file } : null,
      service_calls: matchedRoute ? matchedRoute.service_calls : [],
      service_fields_declared: matchedRoute ? (matchedRoute.service_fields_declared || []) : [],
      service_fields_consumed: matchedRoute ? (matchedRoute.service_fields_consumed || []) : [],
      auth_chain: matchedRoute ? matchedRoute.auth_chain : [],
      matched: uniqueMismatches.length === 0 && !!matchedRoute,
      mismatches: uniqueMismatches,
      parameter_warnings: uniqueWarnings,
      parameter_classifications: parameterClassifications,
    });
  }

  const v1Paths = [...new Set(v1Calls.map((c) => c.pathname))].sort();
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
      service_fields_declared: r.service_fields_declared,
      service_fields_consumed: r.service_fields_consumed,
      service_fields_unconsumed: r.service_fields_unconsumed,
      handler_forwarding: r.handler_forwarding,
      path_param_trace: r.path_param_trace,
      auth_chain: r.auth_chain,
      auth_indicators: r.auth_indicators,
      permission_codes: r.permission_codes,
      call_count: calls.length,
      call_sites: calls.map((c) => `${c.file}:${c.line}`),
    };
  }).sort((a, b) => a.path.localeCompare(b.path) || a.method.localeCompare(b.method));

  const unresolvedBusinessIssues = [];
  for (const m of callMappings) {
    for (const mm of m.mismatches) unresolvedBusinessIssues.push({ file: m.file, line: m.line, method: m.method, pathname: m.pathname, issue: mm });
  }
  for (const r of expressRoutes) {
    for (const f of (r.service_fields_unconsumed || [])) {
      // 客户端未传、但服务声明未消费字段：作为风险列出，不阻断；若客户端有传，上方 mismatch 已阻断
      const passedByClient = callMappings.some((m) => m.matched_route && m.matched_route.method === r.method && m.matched_route.path === r.path
        && ((m.body_keys || []).includes(f) || (m.query_keys || []).includes(f)));
      if (passedByClient) unresolvedBusinessIssues.push({ route: `${r.method} ${r.path}`, issue: `service_parameter_not_consumed:${f}`, blocking: true });
    }
  }

  const migrationMatrix = collectMigrationMatrixGaps(rootDir);
  const migrationMatrixGaps = migrationMatrix.gaps || [];
  const migrationMatrixConsistencyIssues = migrationMatrix.matrixConsistencyIssues || [];
  const migrationMatrixOk = migrationMatrixGaps.length === 0 && migrationMatrixConsistencyIssues.length === 0;

  return {
    schema: 'hse.miniprogram-mobile-contract-audit.v4',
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
    unresolved_business_issues: unresolvedBusinessIssues,
    migration_matrix_found: migrationMatrix.matrixFound === true,
    migration_matrix_total: migrationMatrix.total || 0,
    migration_matrix_v1_available: migrationMatrix.v1Available || 0,
    migration_matrix_v1_missing: migrationMatrix.v1Missing || 0,
    migration_matrix_gaps: migrationMatrixGaps,
    migration_matrix_consistency_issues: migrationMatrixConsistencyIssues,
    migration_matrix_ok: migrationMatrixOk,
    cutover_ready: legacy.length === 0 && v1Calls.length > 0 && callMappings.every((m) => m.matched) && unresolvedBusinessIssues.length === 0 && migrationMatrixOk,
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
