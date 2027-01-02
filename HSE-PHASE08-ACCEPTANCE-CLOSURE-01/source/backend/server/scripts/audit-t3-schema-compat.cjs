#!/usr/bin/env node
/**
 * T3 数据结构兼容性 — 静态审计生成脚本（纯 Node 内置 fs/path，零外部依赖，不连接任何数据库）
 *
 * 用法：
 *   node server/scripts/audit-t3-schema-compat.cjs              # stdout 输出 JSON.stringify(result, null, 2)
 *   node server/scripts/audit-t3-schema-compat.cjs --out <path> # 写入指定路径
 *
 * 可重现性：不输出时间戳、不写绝对路径、所有集合与数组按确定性规则排序。
 */
'use strict';

const fs = require('fs');
const path = require('path');

const SELF_SCRIPT_REL = 'server/scripts/audit-t3-schema-compat.cjs';
const CORE_TABLES = Object.freeze(['employee', 'employee_assignment', 'hse_org_unit', 'users']);
const CORE_TABLE_SET = new Set(CORE_TABLES);
const SERVICE_FILES = Object.freeze([
  'server/services/attachmentService.js',
  'server/services/activityService.js',
]);
const HIRE_DATE_CANDIDATES = Object.freeze([
  'entry_date',
  'hire_date',
  'hire_date_snapshot',
  'onboard_date',
  'recruitment_date',
  'work_start_date',
]);
const HIRE_DATE_SET = new Set(HIRE_DATE_CANDIDATES);
const MIGRATION_SQL_DIRS = Object.freeze(['server/db/migrations', 'server/sql', 'sql']);
const R03_MIGRATION_FILES = Object.freeze([
  'server/db/migrations/001_r03_core_tables.sql',
  'server/db/migrations/005_r04_t0b_pkg4_attachment_gc.sql',
]);
const SOURCE_SCAN_DIRS = Object.freeze(['server', 'sql', 'scripts', 'tools']);
const SCANNED_EXTENSIONS = new Set(['.js', '.cjs', '.mjs', '.sql']);
const SKIP_DIRS = new Set(['node_modules', '.git', 'coverage', 'dist', 'build', '.cache', '.next']);

const REGEX_PRECEDING_KEYWORDS = new Set([
  'return', 'typeof', 'case', 'void', 'delete', 'in', 'of', 'new', 'await', 'yield',
  'throw', 'else', 'do', 'instanceof',
]);

// 结构性 SQL 保留字与常见类型名（刻意不含 name/level/type/value/role/action/position 等常见业务列名）
const SQL_KEYWORDS = new Set([
  'ALL', 'ALTER', 'AND', 'ANY', 'ARRAY', 'AS', 'ASC', 'AT', 'BETWEEN', 'BIGINT', 'BOOLEAN',
  'BOTH', 'BY', 'CASE', 'CAST', 'CHAR', 'CHARACTER', 'CHECK', 'COALESCE', 'COLLATE', 'COLUMN',
  'CONSTRAINT', 'CREATE', 'CROSS', 'CURRENT', 'CURRENT_CATALOG', 'CURRENT_DATE', 'CURRENT_ROLE',
  'CURRENT_SCHEMA', 'CURRENT_TIME', 'CURRENT_TIMESTAMP', 'CURRENT_USER', 'DATE', 'DECIMAL', 'DEFAULT',
  'DELETE', 'DESC', 'DISTINCT', 'DOUBLE', 'ELSE', 'END', 'ESCAPE', 'EXCEPT', 'EXCLUDE', 'EXISTS',
  'FALSE', 'FETCH', 'FILTER', 'FIRST', 'FLOAT', 'FOLLOWING', 'FOR', 'FOREIGN', 'FROM', 'FULL',
  'GROUP', 'GROUPING', 'HAVING', 'ILIKE', 'IN', 'INDEX', 'INNER', 'INSERT', 'INT', 'INTEGER',
  'INTERSECT', 'INTERVAL', 'INTO', 'IS', 'JSON', 'JSONB', 'LAST', 'LATERAL', 'LEADING', 'LEFT',
  'LIKE', 'LIMIT', 'LOCALTIME', 'LOCALTIMESTAMP', 'MATCH', 'MAXVALUE', 'MINVALUE', 'NATURAL', 'NCHAR',
  'NEW', 'NO', 'NOT', 'NULL', 'NULLIF', 'NULLS', 'NUMERIC', 'OF', 'OFFSET', 'ON', 'ONLY', 'OR',
  'ORDER', 'OUTER', 'OVER', 'OVERLAPS', 'OVERLAY', 'PARTITION', 'PRECISION', 'PRIMARY', 'RANGE',
  'RECURSIVE', 'REFERENCES', 'RETURNING', 'RIGHT', 'ROLLUP', 'ROW', 'ROWS', 'SELECT', 'SESSION_USER',
  'SET', 'SIMILAR', 'SMALLINT', 'SOME', 'TABLE', 'TEXT', 'THEN', 'TIME', 'TIMESTAMP', 'TIMESTAMPTZ',
  'TIMETZ', 'TO', 'TRAILING', 'TRANSACTION', 'TRUE', 'UNBOUNDED', 'UNION', 'UNIQUE', 'UPDATE', 'USER',
  'USING', 'VALUES', 'VARCHAR', 'VARYING', 'VIEW', 'WHEN', 'WHERE', 'WINDOW', 'WITH', 'WITHIN', 'WITHOUT',
]);

const INSERT_COLUMN_EXCLUDE = new Set(['VALUES', 'SELECT', 'RETURNING', 'DEFAULT']);

function cmpStr(a, b) {
  const sa = a == null ? '' : String(a);
  const sb = b == null ? '' : String(b);
  return sa < sb ? -1 : sa > sb ? 1 : 0;
}

function toPosix(p) {
  return p.split(path.sep).join('/');
}

function buildLineIndex(text) {
  const starts = [0];
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) === 10) starts.push(i + 1);
  }
  return function lineAt(offset) {
    let lo = 0;
    let hi = starts.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >>> 1;
      if (starts[mid] <= offset) lo = mid;
      else hi = mid - 1;
    }
    return lo + 1;
  };
}

function normalizeSnippet(text, maxLen) {
  const limit = maxLen || 360;
  const oneLine = String(text).replace(/\s+/g, ' ').trim();
  if (oneLine.length <= limit) return oneLine;
  return oneLine.slice(0, limit) + '...';
}

/**
 * 纯 JS 词法扫描：提取字符串字面量（含模板字符串及 ${} 插值区间）与注释区间，
 * 跳过正则字面量与注释内容，避免把注释/正则里的引号误当字符串边界。
 */
function extractJsTokens(source) {
  const len = source.length;
  const literals = [];
  const comments = [];

  function isRegexAllowed(prev) {
    if (!prev) return true;
    if (prev.type === 'word') return REGEX_PRECEDING_KEYWORDS.has(prev.value);
    if (prev.type === 'punct') {
      return prev.value !== ')' && prev.value !== ']' && prev.value !== '}' &&
        prev.value !== '++' && prev.value !== '--' && prev.value !== '.';
    }
    return false;
  }

  function readQuoted(startIdx, quoteChar) {
    let i = startIdx + 1;
    while (i < len) {
      const c = source[i];
      if (c === '\\') {
        i += 2;
        continue;
      }
      if (c === quoteChar) return i;
      if (c === '\n' || c === '\r') return -1;
      i++;
    }
    return -1;
  }

  function readRegex(startIdx) {
    let i = startIdx + 1;
    let inClass = false;
    while (i < len) {
      const c = source[i];
      if (c === '\\') {
        i += 2;
        continue;
      }
      if (c === '\n' || c === '\r') return -1;
      if (c === '[') inClass = true;
      else if (c === ']') inClass = false;
      else if (c === '/' && !inClass) {
        i++;
        while (i < len && /[a-z]/i.test(source[i])) i++;
        return i;
      }
      i++;
    }
    return -1;
  }

  function readTemplate(tickIdx) {
    const contentStart = tickIdx + 1;
    const interps = [];
    let j = contentStart;
    while (j < len) {
      const c = source[j];
      if (c === '\\') {
        j += 2;
        continue;
      }
      if (c === '`') {
        literals.push({
          quote: '`',
          literalKind: 'template',
          start: tickIdx,
          contentStart,
          end: j,
          contentEnd: j,
          raw: source.slice(contentStart, j),
          interpolations: interps,
        });
        return j + 1;
      }
      if (c === '$' && source[j + 1] === '{') {
        const closeIdx = scanCode(j + 2, true);
        if (closeIdx < 0) return len;
        interps.push({
          start: j - contentStart,
          end: closeIdx + 1 - contentStart,
          expression: source.slice(j + 2, closeIdx).trim(),
        });
        j = closeIdx + 1;
        continue;
      }
      j++;
    }
    return len;
  }

  function scanCode(startPos, stopAtTemplateBrace) {
    let braceDepth = 0;
    let i = startPos;
    let prev = stopAtTemplateBrace ? { type: 'punct', value: '{' } : null;

    while (i < len) {
      const c = source[i];
      if (c === '}' && stopAtTemplateBrace && braceDepth === 0) {
        return i;
      }
      if (/\s/.test(c)) {
        i++;
        continue;
      }
      if (c === '/') {
        const next = source[i + 1];
        if (next === '/') {
          const nl = source.indexOf('\n', i + 2);
          const end = nl === -1 ? len : nl;
          comments.push({ start: i, end });
          i = end;
          continue;
        }
        if (next === '*') {
          const close = source.indexOf('*/', i + 2);
          const end = close === -1 ? len : close + 2;
          comments.push({ start: i, end });
          i = end;
          continue;
        }
        if (isRegexAllowed(prev)) {
          const rEnd = readRegex(i);
          if (rEnd !== -1) {
            i = rEnd;
            prev = { type: 'regex' };
            continue;
          }
        }
        prev = { type: 'punct', value: source.substr(i, 2) };
        i += (source[i + 1] === '=' ? 2 : 1);
        continue;
      }
      if (c === "'" || c === '"') {
        const close = readQuoted(i, c);
        if (close !== -1) {
          literals.push({
            quote: c,
            literalKind: c === "'" ? 'single' : 'double',
            start: i,
            contentStart: i + 1,
            end: close,
            contentEnd: close,
            raw: source.slice(i + 1, close),
            interpolations: [],
          });
          i = close + 1;
          prev = { type: 'string' };
          continue;
        }
        i++;
        continue;
      }
      if (c === '`') {
        i = readTemplate(i);
        prev = { type: 'string' };
        continue;
      }
      if (/[A-Za-z_$]/.test(c)) {
        let j = i + 1;
        while (j < len && /[A-Za-z0-9_$]/.test(source[j])) j++;
        prev = { type: 'word', value: source.slice(i, j) };
        i = j;
        continue;
      }
      if (/[0-9]/.test(c)) {
        let j = i + 1;
        while (j < len && /[0-9a-fA-FxXoObBn_.]/.test(source[j])) j++;
        prev = { type: 'number' };
        i = j;
        continue;
      }
      if (c === '{') {
        braceDepth++;
        prev = { type: 'punct', value: '{' };
        i++;
        continue;
      }
      if (c === '}') {
        if (braceDepth > 0) braceDepth--;
        prev = { type: 'punct', value: '}' };
        i++;
        continue;
      }
      const two = source.substr(i, 2);
      if (two === '++' || two === '--' || two === '&&' || two === '||' || two === '??') {
        prev = { type: 'punct', value: two };
        i += 2;
        continue;
      }
      prev = { type: 'punct', value: c };
      i++;
    }
    return -1;
  }

  scanCode(0, false);
  return { literals, comments };
}

/**
 * 生成“仅代码”掩码文本：字符串字面量与注释替换为等长空格（保留换行），
 * 模板字符串中的 ${...} 表达式保留可见，供 JS 属性读取与 .query(CONST) 调用点定位。
 */
function buildCodeMask(source, lex) {
  const out = source.split('');
  function blank(a, b) {
    const s = Math.max(0, a);
    const e = Math.min(source.length, b);
    for (let k = s; k < e; k++) {
      if (out[k] !== '\n' && out[k] !== '\r') out[k] = ' ';
    }
  }
  for (const cm of lex.comments) blank(cm.start, cm.end);
  for (const lit of lex.literals) {
    if (lit.literalKind !== 'template' || lit.interpolations.length === 0) {
      blank(lit.start, lit.end + 1);
      continue;
    }
    // 跳过嵌套在外层模板插值内部、已被单独提取的内层字面量区间处理由外层分段保证
    let segStart = lit.contentStart;
    for (const it of lit.interpolations) {
      blank(segStart, lit.contentStart + it.start);
      segStart = lit.contentStart + it.end;
    }
    blank(segStart, lit.end);
  }
  return out.join('');
}

/**
 * 构造 SQL 匹配掩码（与 raw 等长、UTF-16 下标严格对齐）：
 * 遮蔽 SQL 注释、单引号字符串、美元引号体、JS 反斜杠转义与模板 ${...} 插值。
 */
function maskSqlText(raw, interpolations, isJsLiteral) {
  const len = raw.length;
  const flags = new Uint8Array(len);

  function mark(a, b) {
    const s = Math.max(0, a);
    const e = Math.min(len, b);
    for (let k = s; k < e; k++) flags[k] = 1;
  }

  if (isJsLiteral) {
    for (let i = 0; i < len; i++) {
      if (raw[i] === '\\') {
        flags[i] = 1;
        if (i + 1 < len && raw[i + 1] !== '\n' && raw[i + 1] !== '\r') {
          flags[i + 1] = 1;
          i++;
        }
      }
    }
    for (const it of interpolations || []) mark(it.start, it.end);
  }

  let i = 0;
  while (i < len) {
    if (flags[i]) {
      i++;
      continue;
    }
    const c = raw[i];
    if (c === '-' && raw[i + 1] === '-') {
      let j = i + 2;
      while (j < len && raw[j] !== '\n') j++;
      mark(i, j);
      i = j;
      continue;
    }
    if (c === '/' && raw[i + 1] === '*') {
      const end = raw.indexOf('*/', i + 2);
      const stop = end === -1 ? len : end + 2;
      mark(i, stop);
      i = stop;
      continue;
    }
    if (c === "'") {
      let j = i + 1;
      while (j < len) {
        if (flags[j]) {
          j++;
          continue;
        }
        if (raw[j] === "'") {
          if (raw[j + 1] === "'") {
            j += 2;
            continue;
          }
          j++;
          break;
        }
        j++;
      }
      mark(i, j);
      i = j;
      continue;
    }
    if (c === '$') {
      const m = /^\$([A-Za-z_]\w*)?\$/.exec(raw.slice(i, i + 64));
      if (m) {
        const tag = m[0];
        const close = raw.indexOf(tag, i + tag.length);
        const stop = close === -1 ? len : close + tag.length;
        mark(i, stop);
        i = stop;
        continue;
      }
    }
    i++;
  }

  const out = raw.split('');
  for (let k = 0; k < len; k++) {
    if (flags[k] && out[k] !== '\n' && out[k] !== '\r') out[k] = ' ';
  }
  return out.join('');
}

function isTestOnlyFile(relFile) {
  const rel = relFile.replace(/\\/g, '/');
  const segs = rel.split('/');
  const base = segs[segs.length - 1].toLowerCase();
  for (const seg of segs.slice(0, -1)) {
    const s = seg.toLowerCase();
    if (s === '__tests__' || s === '__mocks__' || s === 'test' || s === 'tests') return true;
  }
  if (base.includes('.test.') || base.includes('.spec.') || base.includes('test-') || base.startsWith('test_')) {
    return true;
  }
  if (/[_-]tests?\.(cjs|mjs|js|sql)$/.test(base)) return true;
  if (base.includes('fixture') || base.includes('selftest') || base.includes('test-helper')) return true;
  return false;
}

function getCodeCategory(relFile) {
  return isTestOnlyFile(relFile) ? 'test-only' : 'runtime-static';
}

function getArea(relFile) {
  if (isTestOnlyFile(relFile)) return 'test';
  if (relFile.startsWith('server/services/')) return 'services';
  if (relFile.startsWith('server/routes/')) return 'routes';
  if (relFile.startsWith('server/middleware/')) return 'middleware';
  if (relFile.startsWith('server/scripts/')) return 'scripts';
  if (relFile.startsWith('server/db/') || relFile.startsWith('sql/') || relFile.includes('/migrations/')) return 'sql-migration-or-ddl';
  return 'other';
}

function isDynamicColumnCategory(relFile, entry) {
  if (isTestOnlyFile(relFile)) return 'test-only';
  return entry.codeCategory;
}

function shouldTrackColumnForTable(table, column, isFocusService) {
  if (column === '*') return false;
  if (table === 'employee_assignment' || table === 'hse_org_unit') return true;
  if (HIRE_DATE_SET.has(column)) return true;
  if (table === 'employee' || table === 'users') {
    if (column === 'department') return true;
    if (isFocusService) return true;
  }
  return false;
}

function tokenizeSqlSegment(masked, start, end) {
  const slice = masked.slice(start, end);
  const re = /[A-Za-z_]\w*|[()]/g;
  const tokens = [];
  let depth = 0;
  let m;
  while ((m = re.exec(slice)) !== null) {
    const text = m[0];
    const pos = start + m.index;
    if (text === '(') {
      depth++;
    } else if (text === ')') {
      depth = Math.max(0, depth - 1);
      tokens.push({ upper: ')', word: ')', start: pos, end: pos + 1, depth });
    } else {
      tokens.push({ upper: text.toUpperCase(), word: text, start: pos, end: pos + text.length, depth });
    }
  }
  return tokens;
}

const WHERE_END_WORDS = new Set([
  'GROUP', 'ORDER', 'HAVING', 'LIMIT', 'OFFSET', 'FETCH', 'FOR', 'RETURNING',
  'UNION', 'INTERSECT', 'EXCEPT', 'WINDOW',
]);
const ON_END_WORDS = new Set([
  'JOIN', 'LEFT', 'RIGHT', 'FULL', 'INNER', 'CROSS', 'WHERE', 'GROUP', 'ORDER',
  'HAVING', 'LIMIT', 'OFFSET', 'RETURNING', 'UNION', 'INTERSECT', 'EXCEPT', 'WINDOW', 'FOR',
]);

function findRangeEnd(tokens, fromIdx, startDepth, endWords) {
  for (let i = fromIdx; i < tokens.length; i++) {
    const t = tokens[i];
    if (t.depth < startDepth) return t.start;
    if (t.depth === startDepth) {
      if (t.upper === ')' || endWords.has(t.upper)) return t.start;
    }
  }
  if (tokens.length > 0) return tokens[tokens.length - 1].end;
  return -1;
}

function analyzeStatement(params) {
  const {
    masked, raw, stmtStart, stmtEnd, relFile, lineAt, fileBaseOffset,
    codeCategory, snippetLimit,
  } = params;
  const out = [];
  // 全部内部位置统一使用语句局部下标（0..stmtLen）
  const s = masked.slice(stmtStart, stmtEnd);
  const sRaw = raw.slice(stmtStart, stmtEnd);
  if (!/[A-Za-z_]/.test(s)) return { occurrences: out, focusServiceQuery: null };

  const tokens = tokenizeSqlSegment(s, 0, s.length);
  const aliasMap = new Map();
  const baseTables = new Set();
  const tableRefSeen = new Set();
  const occurrenceSeen = new Set();
  const selectAliasNames = new Set();

  const isFocusService = SERVICE_FILES.includes(relFile);
  const snippet = normalizeSnippet(sRaw, snippetLimit || 360);
  const toFileOffset = (localPos) => fileBaseOffset + stmtStart + localPos;

  function addOccurrence(entry, absSourceOffset) {
    const key = JSON.stringify([
      entry.table,
      entry.column == null ? '' : entry.column,
      entry.refType,
      entry.codeCategory,
      absSourceOffset,
      entry.dynamicExpression || '',
    ]);
    if (occurrenceSeen.has(key)) return;
    occurrenceSeen.add(key);
    const line = lineAt(absSourceOffset);
    const rec = {
      table: entry.table,
      column: entry.column,
      file: relFile,
      line,
      refType: entry.refType,
      codeCategory: entry.codeCategory,
      attribution: entry.attribution,
      sqlSnippet: snippet,
      sourceKind: params.sourceKind,
      area: getArea(relFile),
      clause: entry.clause || '',
    };
    if (entry.dynamicExpression !== undefined) rec.dynamicExpression = entry.dynamicExpression;
    out.push(rec);
  }

  function registerTable(tableName, aliasName, kindUpper, tableLocalPos) {
    if (!tableName || tableName.toUpperCase() === 'SET' || tableName.toUpperCase() === 'CONFLICT') return;
    aliasMap.set(tableName, tableName);
    if (aliasName && !SQL_KEYWORDS.has(aliasName.toUpperCase())) {
      aliasMap.set(aliasName, tableName);
    }
    baseTables.add(tableName);

    if (CORE_TABLE_SET.has(tableName)) {
      const refType = kindUpper === 'JOIN' ? 'join' : 'table';
      const k = tableName + '|' + refType + '|' + codeCategory + '|' + tableLocalPos;
      if (!tableRefSeen.has(k)) {
        tableRefSeen.add(k);
        addOccurrence({
          table: tableName,
          column: null,
          refType,
          codeCategory,
          attribution: 'explicit-qualified',
          clause: kindUpper,
        }, toFileOffset(tableLocalPos));
      }
    }
  }

  // 1) FROM / JOIN / INSERT INTO / UPDATE 表与别名映射（命名分组，避免数字反向引用歧义）
  const fromJoinRe = /\b(?<kind>FROM|JOIN)\s+(?:ONLY\s+)?(?:LATERAL\s+)?(?:public\s*\.\s*)?(?<tq>"?)(?<table>[A-Za-z_]\w*)\k<tq>(?:\s+(?:AS\s+)?(?<aq>"?)(?<alias>[A-Za-z_]\w*)\k<aq>)?/gi;
  let m;
  while ((m = fromJoinRe.exec(s)) !== null) {
    const tableName = m.groups.table;
    const aliasName = m.groups.alias || null;
    const kwUpper = m.groups.kind.toUpperCase();
    const relTableIdx = m[0].indexOf(tableName, m[0].indexOf(m.groups.kind) + m.groups.kind.length);
    registerTable(tableName, aliasName, kwUpper, m.index + Math.max(0, relTableIdx));
  }

  const insertTableRe = /\bINSERT\s+INTO\s+(?:ONLY\s+)?(?:public\s*\.\s*)?(?<tq>"?)(?<table>[A-Za-z_]\w*)\k<tq>/gi;
  const insertMatches = [];
  while ((m = insertTableRe.exec(s)) !== null) {
    const tableName = m.groups.table;
    const tableLocal = m.index + m[0].lastIndexOf(tableName);
    registerTable(tableName, null, 'INSERT', tableLocal);
    insertMatches.push({ endLocal: m.index + m[0].length, tableName });
  }

  const updateRe = /\bUPDATE\s+(?:ONLY\s+)?(?:public\s*\.\s*)?(?<tq>"?)(?<table>[A-Za-z_]\w*)\k<tq>(?:\s+(?:AS\s+)?(?<aq>"?)(?<alias>[A-Za-z_]\w*)\k<aq>)?/gi;
  while ((m = updateRe.exec(s)) !== null) {
    const tableName = m.groups.table;
    if (tableName.toUpperCase() === 'SET') continue;
    const relTableIdx = m[0].indexOf(tableName, m[0].indexOf('UPDATE') + 6);
    const aliasName = m.groups.alias || null;
    registerTable(tableName, aliasName, 'UPDATE', m.index + Math.max(0, relTableIdx));
  }

  // 2) 插值动态表达式区间（转为语句局部下标；排除 $ 参数占位下标）
  const dynamicSpans = [];
  if (params.sourceKind === 'js-string-literal') {
    for (const it of params.interpolations || []) {
      const localS = it.start - stmtStart;
      const localE = it.end - stmtStart;
      if (localE <= 0 || localS >= s.length) continue;
      const prevChar = localS > 0 ? sRaw[localS - 1] : '';
      if (prevChar === '$') continue;
      if (!it.expression) continue;
      dynamicSpans.push({
        start: Math.max(0, localS),
        end: Math.min(s.length, localE),
        expression: it.expression,
      });
    }
  }

  const dynamicTargetTables = [...new Set([...baseTables].filter((t) => CORE_TABLE_SET.has(t) || t === 'training_activity_records'))].sort(cmpStr);

  // 3) 子查询区间：外层子句扫描时遮蔽 (SELECT ...)，内层 SELECT/WHERE 由各自区间独立扫描
  const subquerySpans = [];
  for (const tok of tokens) {
    if (tok.upper !== 'SELECT') continue;
    let p = tok.start - 1;
    while (p >= 0 && /\s/.test(s[p])) p--;
    if (p >= 0 && s[p] === '(') {
      const close = findMatchingParen(s, p);
      if (close !== -1 && close < s.length) subquerySpans.push({ start: p, end: close + 1 });
    }
  }
  const subqueryMaskedChars = s.split('');
  for (const sp of subquerySpans) {
    for (let k = sp.start; k < sp.end; k++) {
      if (subqueryMaskedChars[k] !== '\n' && subqueryMaskedChars[k] !== '\r') subqueryMaskedChars[k] = ' ';
    }
  }
  const subqueryMasked = subqueryMaskedChars.join('');

  function emitColumnByName(table, col, localPos, attribution, clauseLabel) {
    if (!shouldTrackColumnForTable(table, col, isFocusService)) return;
    addOccurrence({
      table,
      column: col,
      refType: 'column',
      codeCategory,
      attribution,
      clause: clauseLabel,
    }, toFileOffset(localPos));
  }

  function scanColumnRange(a, b, clauseLabel) {
    a = Math.max(0, a);
    b = Math.min(s.length, b);
    if (b <= a) return;
    const sub = subqueryMasked.slice(a, b);

    // a) 显式限定 alias.column
    const qualRe = /(?<![\w.$"])"?([A-Za-z_]\w*)"?\s*\.\s*"?([A-Za-z_]\w*)"?/g;
    let qm;
    while ((qm = qualRe.exec(sub)) !== null) {
      const table = aliasMap.get(qm[1]);
      if (!table) continue;
      const relCol = qm[0].lastIndexOf(qm[2]);
      emitColumnByName(table, qm[2], a + qm.index + relCol, 'explicit-qualified', clauseLabel);
    }

    // b) 单表语句中的裸列名（多表语句不归属裸列名，避免误报）
    if (baseTables.size === 1) {
      const onlyTable = [...baseTables][0];
      const bareRe = /(?<![\w.:$])"?([A-Za-z_]\w*)"?/g;
      let bm;
      while ((bm = bareRe.exec(sub)) !== null) {
        const word = bm[1];
        const upper = word.toUpperCase();
        if (SQL_KEYWORDS.has(upper)) continue;
        const absStartInSub = bm.index + bm[0].indexOf(word);
        const before = sub.slice(0, absStartInSub);
        if (/\bAS\s*$/i.test(before)) continue;
        const rest = sub.slice(absStartInSub + word.length);
        if (/^\s*\(/.test(rest) || /^\s*\./.test(rest)) continue;
        if ((clauseLabel === 'ORDER BY' || clauseLabel === 'GROUP BY' || clauseLabel === 'HAVING') && selectAliasNames.has(word)) {
          continue;
        }
        emitColumnByName(onlyTable, word, a + absStartInSub, 'single-table-unqualified', clauseLabel);
      }
    }

    // c) 动态模板插值列位（仅归属到语句内唯一核心目标表；嵌套子查询由其自身区间处理）
    for (const ds of dynamicSpans) {
      if (ds.end <= a || ds.start >= b) continue;
      if (subquerySpans.some((sp) => sp.start >= a && sp.end <= b && ds.start >= sp.start && ds.start < sp.end)) continue;
      if (dynamicTargetTables.length === 1) {
        const cat = isDynamicColumnCategory(relFile, { codeCategory: 'runtime-dynamic' });
        addOccurrence({
          table: dynamicTargetTables[0],
          column: null,
          refType: 'column',
          codeCategory: cat,
          attribution: 'single-table-unqualified',
          clause: clauseLabel,
          dynamicExpression: ds.expression,
        }, toFileOffset(ds.start));
      }
    }
  }

  // INSERT INTO t (col, ...) 列清单
  for (const im of insertMatches) {
    const tail = s.slice(im.endLocal);
    const pm = /^(?:\s+(?:AS\s+)?[A-Za-z_]\w*)?\s*\(/.exec(tail);
    if (!pm) continue;
    const openParen = im.endLocal + pm[0].lastIndexOf('(');
    const close = findMatchingParen(s, openParen);
    if (close === -1) continue;
    let depth = 0;
    let segStart = openParen + 1;
    for (let k = openParen + 1; k <= close; k++) {
      const ch = k < close ? s[k] : ',';
      if (ch === '(') depth++;
      else if (ch === ')') depth--;
      if (ch === ',' && depth === 0) {
        const segText = s.slice(segStart, k);
        const idm = /^\s*"?([A-Za-z_]\w*)"?/.exec(segText);
        if (idm) {
          const col = idm[1];
          if (!INSERT_COLUMN_EXCLUDE.has(col.toUpperCase())) {
            emitColumnByName(im.tableName, col, segStart + idm[0].indexOf(col), 'single-table-unqualified', 'INSERT');
          }
        }
        segStart = k + 1;
      }
    }
  }

  function findSelectListEnd(fromIdx, selectDepth) {
    for (let j = fromIdx; j < tokens.length; j++) {
      const u = tokens[j];
      if (u.depth < selectDepth) return u.start;
      if (u.depth === selectDepth && (u.upper === 'FROM' || u.upper === 'INTO' || WHERE_END_WORDS.has(u.upper) || u.upper === 'WHERE')) {
        return u.start;
      }
    }
    return s.length;
  }

  function processSelectItem(ia, ib) {
    let a = ia;
    let b = ib;
    while (a < b && /\s/.test(subqueryMasked[a])) a++;
    while (b > a && /\s/.test(subqueryMasked[b - 1])) b--;
    if (b <= a) return;
    const dm = /^(?:DISTINCT|ALL)\b/.exec(subqueryMasked.slice(a, b));
    if (dm) {
      a += dm[0].length;
      while (a < b && /\s/.test(subqueryMasked[a])) a++;
    }
    if (b <= a) return;
    const itemText = subqueryMasked.slice(a, b);
    const asM = /\bAS\s+"?([A-Za-z_]\w*)"?\s*$/i.exec(itemText);
    if (asM) {
      selectAliasNames.add(asM[1]);
      scanColumnRange(a, a + asM.index, 'SELECT');
      return;
    }
    const im = /^([\s\S]*?)\s+"?([A-Za-z_]\w*)"?\s*$/.exec(itemText);
    if (im && im[1].trim().length > 0) {
      const prefix = im[1].trimEnd();
      const lastCh = prefix[prefix.length - 1];
      const lastWordMatch = /([A-Za-z_]\w*)$/.exec(prefix);
      const lastWord = lastWordMatch ? lastWordMatch[1].toUpperCase() : '';
      const badPrevWords = new Set(['DISTINCT', 'ALL', 'AND', 'OR', 'NOT', 'WHEN', 'THEN', 'ELSE', 'CASE', 'ON', 'IN', 'IS']);
      if (!['+', '-', '*', '/', '=', '|', '<', '>', '(', ',', '.', ':'].includes(lastCh) && !badPrevWords.has(lastWord)) {
        selectAliasNames.add(im[2]);
        const wordIdx = itemText.lastIndexOf(im[2]);
        scanColumnRange(a, a + wordIdx, 'SELECT');
        return;
      }
    }
    scanColumnRange(a, b, 'SELECT');
  }

  function scanSelectList(selStart, selEnd) {
    let depth = 0;
    let itemStart = selStart;
    for (let k = selStart; k <= selEnd; k++) {
      const ch = k < selEnd ? subqueryMasked[k] : ',';
      if (ch === '(') depth++;
      else if (ch === ')') depth = Math.max(0, depth - 1);
      if (ch === ',' && depth === 0) {
        processSelectItem(itemStart, k);
        itemStart = k + 1;
      }
    }
  }

  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i];
    if (t.upper === 'SELECT') {
      scanSelectList(t.end, findSelectListEnd(i + 1, t.depth));
    } else if (t.upper === 'WHERE') {
      const endPos = findRangeEnd(tokens, i + 1, t.depth, WHERE_END_WORDS);
      scanColumnRange(t.end, endPos === -1 ? s.length : endPos, 'WHERE');
    } else if (t.upper === 'ON') {
      const nextTok = tokens[i + 1];
      if (nextTok && (nextTok.upper === 'CONFLICT' || nextTok.upper === 'DELETE' || nextTok.upper === 'UPDATE')) continue;
      const endPos = findRangeEnd(tokens, i + 1, t.depth, ON_END_WORDS);
      scanColumnRange(t.end, endPos === -1 ? s.length : endPos, 'JOIN ON');
    } else if ((t.upper === 'GROUP' || t.upper === 'ORDER') && tokens[i + 1] && tokens[i + 1].upper === 'BY') {
      const endPos = findRangeEnd(tokens, i + 2, t.depth, WHERE_END_WORDS);
      scanColumnRange(tokens[i + 1].end, endPos === -1 ? s.length : endPos, t.upper + ' BY');
    } else if (t.upper === 'HAVING' || t.upper === 'RETURNING') {
      const endPos = findRangeEnd(tokens, i + 1, t.depth, WHERE_END_WORDS);
      scanColumnRange(t.end, endPos === -1 ? s.length : endPos, t.upper);
    } else if (t.upper === 'SET') {
      const hasUpdateBefore = tokens.slice(0, i).some((x) => x.upper === 'UPDATE');
      if (!hasUpdateBefore) continue;
      const endPos = findRangeEnd(tokens, i + 1, t.depth, new Set(['WHERE', 'RETURNING', 'FROM']));
      scanColumnRange(t.end, endPos === -1 ? s.length : endPos, 'UPDATE SET');
    }
  }

  // 兜底处理未落入上述子句区间的动态片段（如 INSERT 列位 ${cols.join(', ')}）
  if (dynamicTargetTables.length === 1) {
    for (const ds of dynamicSpans) {
      const cat = isDynamicColumnCategory(relFile, { codeCategory: 'runtime-dynamic' });
      addOccurrence({
        table: dynamicTargetTables[0],
        column: null,
        refType: 'column',
        codeCategory: cat,
        attribution: 'single-table-unqualified',
        clause: 'DYNAMIC',
        dynamicExpression: ds.expression,
      }, toFileOffset(ds.start));
    }
  }

  let focusServiceQuery = null;
  if (isFocusService && (baseTables.has('employee') || baseTables.has('users'))) {
    const colMap = new Map();
    for (const rec of out) {
      if (rec.refType !== 'column' || rec.column == null) continue;
      if (rec.table !== 'employee' && rec.table !== 'users') continue;
      const k = rec.table + '|' + rec.column + '|' + rec.line + '|' + rec.attribution;
      if (!colMap.has(k)) {
        colMap.set(k, { table: rec.table, column: rec.column, line: rec.line, attribution: rec.attribution });
      }
    }
    const cols = [...colMap.values()].sort((a, b) =>
      cmpStr(a.table, b.table) || cmpStr(a.column, b.column) || a.line - b.line || cmpStr(a.attribution, b.attribution)
    );
    focusServiceQuery = {
      tables: [...baseTables].filter((x) => x === 'employee' || x === 'users').sort(cmpStr),
      columns: cols,
      hasStarSelect: /\bSELECT\s+\*/i.test(s) || /\bSELECT\s+\w+\.\*/i.test(s),
    };
  }

  return { occurrences: out, focusServiceQuery };
}

function analyzeLiteralOrSqlText(params) {
  const { raw, interpolations, relFile, sourceKind, lineAt, fileBaseOffset, codeCategory } = params;
  const masked = maskSqlText(raw, interpolations, sourceKind === 'js-string-literal');
  const allOccurrences = [];
  const focusQueries = [];

  let segStart = 0;
  for (let i = 0; i <= masked.length; i++) {
    if (i < masked.length && masked[i] !== ';') continue;
    const segEnd = i;
    // 找到段内首个非空白位置
    let s0 = segStart;
    while (s0 < segEnd && /\s/.test(masked[s0])) s0++;
    segStart = segEnd + 1;
    if (s0 >= segEnd) continue;
    const res = analyzeStatement({
      masked,
      raw,
      stmtStart: s0,
      stmtEnd: segEnd,
      relFile,
      sourceKind,
      lineAt,
      fileBaseOffset,
      codeCategory,
      baseDynamicCategory: null,
      interpolations,
      snippetLimit: 360,
    });
    if (Array.isArray(res)) {
      allOccurrences.push(...res);
    } else {
      allOccurrences.push(...res.occurrences);
      if (res.focusServiceQuery) {
        focusQueries.push({
          startLocal: s0,
          endLocal: segEnd,
          line: lineAt(fileBaseOffset + s0),
          endLine: lineAt(fileBaseOffset + segEnd),
          rawStatement: raw.slice(s0, segEnd).trim(),
          ...res.focusServiceQuery,
        });
      }
    }
  }
  return { occurrences: allOccurrences, focusQueries };
}

function listFilesRecursive(rootDir, absDir, filterFn) {
  const out = [];
  if (!fs.existsSync(absDir)) return out;
  const entries = fs.readdirSync(absDir, { withFileTypes: true })
    .slice()
    .sort((a, b) => cmpStr(a.name, b.name));
  for (const ent of entries) {
    if (ent.isDirectory()) {
      if (SKIP_DIRS.has(ent.name) || ent.name === '.git') continue;
      out.push(...listFilesRecursive(rootDir, path.join(absDir, ent.name), filterFn));
    } else if (ent.isFile()) {
      const full = path.join(absDir, ent.name);
      const rel = toPosix(path.relative(rootDir, full));
      if (!filterFn || filterFn(rel, full)) out.push(rel);
    }
  }
  return out.sort(cmpStr);
}

function blankSqlCommentsOnly(sql) {
  const len = sql.length;
  const flags = new Uint8Array(len);
  function mark(a, b) {
    for (let k = Math.max(0, a); k < Math.min(len, b); k++) flags[k] = 1;
  }
  let i = 0;
  while (i < len) {
    if (flags[i]) {
      i++;
      continue;
    }
    if (sql[i] === '-' && sql[i + 1] === '-') {
      let j = i + 2;
      while (j < len && sql[j] !== '\n') j++;
      mark(i, j);
      i = j;
      continue;
    }
    if (sql[i] === '/' && sql[i + 1] === '*') {
      const end = sql.indexOf('*/', i + 2);
      const stop = end === -1 ? len : end + 2;
      mark(i, stop);
      i = stop;
      continue;
    }
    i++;
  }
  const out = sql.split('');
  for (let k = 0; k < len; k++) {
    if (flags[k] && out[k] !== '\n' && out[k] !== '\r') out[k] = ' ';
  }
  return out.join('');
}

const DDL_CONSTRAINT_START_WORDS = new Set([
  'CONSTRAINT', 'PRIMARY', 'UNIQUE', 'FOREIGN', 'CHECK', 'EXCLUDE', 'LIKE',
]);

function findMatchingParen(text, openIdx) {
  let depth = 0;
  for (let i = openIdx; i < text.length; i++) {
    const c = text[i];
    if (c === "'") {
      // 跳过单引号字符串（处理 '' 转义）
      i++;
      while (i < text.length) {
        if (text[i] === "'" && text[i + 1] === "'") {
          i += 2;
          continue;
        }
        if (text[i] === "'") break;
        i++;
      }
      continue;
    }
    if (c === '(') depth++;
    else if (c === ')') {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
}

/**
 * 解析所有 CREATE TABLE / ALTER TABLE ... ADD COLUMN（注释已遮蔽，保留行号偏移）。
 * 返回统一 DDL 记录数组，供 4 张目标表与入职日期候选列共同复用。
 */
function parseAllVersionedDdl(rootDir) {
  const files = [];
  for (const dir of MIGRATION_SQL_DIRS) {
    const abs = path.join(rootDir, dir);
    files.push(...listFilesRecursive(rootDir, abs, (rel) => rel.toLowerCase().endsWith('.sql')));
  }
  const uniqueFiles = [...new Set(files)].sort(cmpStr);

  const createTableEvents = [];
  const alterTableEvents = [];
  const columnDdlRecords = [];

  for (const relFile of uniqueFiles) {
    const rawSql = fs.readFileSync(path.join(rootDir, relFile), 'utf8');
    const clean = blankSqlCommentsOnly(rawSql);
    const lineAt = buildLineIndex(rawSql);

    const createRe = /\bCREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?(?:public\s*\.\s*)?("?)([A-Za-z_]\w*)\1\b/gi;
    let m;
    while ((m = createRe.exec(clean)) !== null) {
      const table = m[2];
      const afterMatch = m.index + m[0].length;
      const tableOffsetInMatch = m[0].toLowerCase().lastIndexOf(table.toLowerCase());
      const tableAbs = m.index + (tableOffsetInMatch >= 0 ? tableOffsetInMatch : afterMatch - m.index);
      const tableLine = lineAt(tableAbs);
      let p = afterMatch;
      while (p < clean.length && /\s/.test(clean[p])) p++;
      createTableEvents.push({
        table,
        file: relFile,
        line: tableLine,
        hasParenthesizedBody: clean[p] === '(',
        isIfNotExists: /IF\s+NOT\s+EXISTS/i.test(m[0]),
        snippet: normalizeSnippet(rawSql.slice(m.index, Math.min(rawSql.length, m.index + 160)), 160),
      });
      if (clean[p] !== '(') continue;
      const close = findMatchingParen(clean, p);
      if (close === -1) continue;
      const body = clean.slice(p + 1, close);
      // 按顶层逗号切分字段/约束定义
      let depth = 0;
      let segStart = p + 1;
      const segments = [];
      for (let k = p + 1; k <= close; k++) {
        const ch = k < close ? clean[k] : ',';
        if (ch === '(') depth++;
        else if (ch === ')') depth--;
        if (ch === ',' && depth === 0) {
          segments.push([segStart, k]);
          segStart = k + 1;
        }
      }
      for (const [sa, sb] of segments) {
        const segRaw = clean.slice(sa, sb);
        const idm = /^\s*("?)([A-Za-z_]\w*)\1\b/.exec(segRaw);
        if (!idm) continue;
        const col = idm[2];
        if (DDL_CONSTRAINT_START_WORDS.has(col.toUpperCase())) continue;
        const colAbs = sa + idm[0].indexOf(col);
        columnDdlRecords.push({
          table,
          column: col,
          action: 'CREATE_TABLE',
          file: relFile,
          line: lineAt(colAbs),
          statementLine: tableLine,
          snippet: normalizeSnippet(rawSql.slice(sa, sb), 200),
        });
      }
    }

    const alterRe = /\bALTER\s+TABLE\s+(?:ONLY\s+)?(?:IF\s+EXISTS\s+)?(?:public\s*\.\s*)?("?)([A-Za-z_]\w*)\1\b/gi;
    while ((m = alterRe.exec(clean)) !== null) {
      const table = m[2];
      const semi = clean.indexOf(';', m.index + m[0].length);
      const stmtEnd = semi === -1 ? clean.length : semi;
      const stmtText = clean.slice(m.index, stmtEnd);
      const tableOffsetInMatch = m[0].toLowerCase().lastIndexOf(table.toLowerCase());
      const alterLine = lineAt(m.index + (tableOffsetInMatch >= 0 ? tableOffsetInMatch : 0));
      alterTableEvents.push({
        table,
        file: relFile,
        line: alterLine,
        statement: normalizeSnippet(rawSql.slice(m.index, stmtEnd), 220),
      });
      const addRe = /\bADD\s+(?:COLUMN\s+)?(?:IF\s+NOT\s+EXISTS\s+)?("?)([A-Za-z_]\w*)\1\b/gi;
      let am;
      while ((am = addRe.exec(stmtText)) !== null) {
        const col = am[2];
        if (DDL_CONSTRAINT_START_WORDS.has(col.toUpperCase()) || col.toUpperCase() === 'INDEX' || col.toUpperCase() === 'COLUMN') {
          continue;
        }
        const colRel = am[0].lastIndexOf(col);
        const colAbs = m.index + am.index + (colRel >= 0 ? colRel : 0);
        columnDdlRecords.push({
          table,
          column: col,
          action: 'ADD_COLUMN',
          file: relFile,
          line: lineAt(colAbs),
          statementLine: alterLine,
          snippet: normalizeSnippet(rawSql.slice(m.index + am.index, stmtEnd), 200),
        });
      }
    }
  }

  const byKey = (a, b) =>
    cmpStr(a.table, b.table) || cmpStr(a.column || '', b.column || '') || cmpStr(a.file, b.file) ||
    a.line - b.line || cmpStr(a.action || '', b.action || '');

  createTableEvents.sort(byKey);
  alterTableEvents.sort((a, b) => cmpStr(a.table, b.table) || cmpStr(a.file, b.file) || a.line - b.line);
  columnDdlRecords.sort(byKey);

  return { uniqueFiles, createTableEvents, alterTableEvents, columnDdlRecords };
}

function buildMigrationGuarantees(ddl, occurrences, hireDateColumns) {
  const coreSet = CORE_TABLE_SET;
  const createEventsByTable = new Map();
  const alterEventsByTable = new Map();
  for (const ev of ddl.createTableEvents) {
    if (!coreSet.has(ev.table)) continue;
    if (!createEventsByTable.has(ev.table)) createEventsByTable.set(ev.table, []);
    createEventsByTable.get(ev.table).push(ev);
  }
  for (const ev of ddl.alterTableEvents) {
    if (!coreSet.has(ev.table)) continue;
    if (!alterEventsByTable.has(ev.table)) alterEventsByTable.set(ev.table, []);
    alterEventsByTable.get(ev.table).push(ev);
  }

  const ddlByTableCol = new Map();
  for (const rec of ddl.columnDdlRecords) {
    const k = rec.table + '|' + rec.column;
    if (!ddlByTableCol.has(k)) ddlByTableCol.set(k, []);
    ddlByTableCol.get(k).push(rec);
  }

  const refColsByTable = new Map();
  const runtimeRefColsByTable = new Map();
  for (const t of CORE_TABLES) {
    refColsByTable.set(t, new Set());
    runtimeRefColsByTable.set(t, new Set());
  }
  for (const occ of occurrences) {
    if (!coreSet.has(occ.table) || !occ.column) continue;
    refColsByTable.get(occ.table).add(occ.column);
    if (occ.codeCategory !== 'test-only' && occ.sourceKind === 'js-string-literal') {
      runtimeRefColsByTable.get(occ.table).add(occ.column);
    }
  }

  const r03MigrationsFiles = {};
  for (const rel of R03_MIGRATION_FILES) {
    const perTable = {};
    const details = [];
    for (const t of CORE_TABLES) {
      const created = (createEventsByTable.get(t) || []).filter((e) => e.file === rel);
      const altered = (alterEventsByTable.get(t) || []).filter((e) => e.file === rel);
      const touched = created.length > 0 || altered.length > 0;
      perTable[t] = touched;
      for (const c of created) details.push({ table: t, kind: 'CREATE_TABLE', line: c.line });
      for (const a of altered) details.push({ table: t, kind: 'ALTER_TABLE', line: a.line, statement: a.statement });
    }
    details.sort((a, b) => cmpStr(a.table, b.table) || a.line - b.line || cmpStr(a.kind, b.kind));
    r03MigrationsFiles[rel] = {
      ...perTable,
      anyTargetTableCreatedOrAltered: Object.values(perTable).some(Boolean),
      details,
    };
  }

  const r03Touches = {};
  for (const t of CORE_TABLES) {
    r03Touches[t] = R03_MIGRATION_FILES.some((rel) => r03MigrationsFiles[rel][t]);
  }

  const tables = {};
  for (const t of CORE_TABLES) {
    const colSet = new Set(refColsByTable.get(t));
    for (const rec of ddl.columnDdlRecords) {
      if (rec.table === t) colSet.add(rec.column);
    }
    if (t === 'employee' || t === 'users') colSet.add('department');
    if (t === 'employee') {
      for (const hc of hireDateColumns) colSet.add(hc);
    }
    const colsSorted = [...colSet].sort(cmpStr);
    const columns = {};
    for (const col of colsSorted) {
      const records = ddlByTableCol.get(t + '|' + col) || [];
      const files = [...new Set(records.map((r) => r.file))].sort(cmpStr);
      const createRecs = records.filter((r) => r.action === 'CREATE_TABLE');
      const addRecs = records.filter((r) => r.action === 'ADD_COLUMN');
      columns[col] = {
        guaranteedByVersionedSql: records.length > 0,
        creatingOrAlteringFiles: files,
        creatingOrAlteringOccurrences: records.map((r) => ({
          action: r.action,
          file: r.file,
          line: r.line,
          statementLine: r.statementLine,
          snippet: r.snippet,
        })),
        createTableColumnFound: createRecs.length > 0,
        addColumnFound: addRecs.length > 0,
        tableCreateStatementFound: (createEventsByTable.get(t) || []).length > 0,
        referencedInCode: refColsByTable.get(t).has(col),
        runtimeReferencedInJsSql: runtimeRefColsByTable.get(t).has(col),
        productionVerified: false,
        inferredFromLocalTestDb: false,
      };
    }
    tables[t] = {
      tableCreateStatements: (createEventsByTable.get(t) || []).map((e) => ({
        file: e.file, line: e.line, isIfNotExists: e.isIfNotExists,
      })),
      alterTableStatementsCount: (alterEventsByTable.get(t) || []).length,
      columns,
    };
  }

  return {
    scannedDirectories: MIGRATION_SQL_DIRS.slice().sort(cmpStr),
    scannedSqlFileCount: ddl.uniqueFiles.length,
    scannedSqlFiles: ddl.uniqueFiles.slice(),
    productionVerified: false,
    inferredFromLocalTestDb: false,
    note: 'guaranteedByVersionedSql 仅表示仓库上述目录的版本化/历史 SQL 文件文本中存在 CREATE TABLE 列定义或 ALTER TABLE ADD COLUMN；不代表已在生产执行，也不代表生产库当前一定有该列（基线建表脚本、手工变更或未入库迁移均可能造成差异）。productionVerified 恒为 false，inferredFromLocalTestDb 恒为 false。',
    r03MigrationsFiles,
    r03MigrationsTouchTargetTables: r03Touches,
    tables,
  };
}

function buildHireDateAudit(ddl, occurrences) {
  const byTableColumn = {};
  const comboSet = new Set();
  for (const occ of occurrences) {
    if (occ.column && HIRE_DATE_SET.has(occ.column)) {
      comboSet.add(occ.table + '|' + occ.column);
    }
  }
  for (const rec of ddl.columnDdlRecords) {
    if (HIRE_DATE_SET.has(rec.column)) comboSet.add(rec.table + '|' + rec.column);
  }
  // 显式列出 employee 与 training_activity_records 的全部候选列（含 0 次引用项，便于直接看结论）
  for (const t of ['employee', 'training_activity_records']) {
    for (const c of HIRE_DATE_CANDIDATES) comboSet.add(t + '|' + c);
  }

  const combos = [...comboSet].sort((a, b) => cmpStr(a, b));
  for (const key of combos) {
    const sep = key.indexOf('|');
    const table = key.slice(0, sep);
    const column = key.slice(sep + 1);
    const occs = occurrences.filter((o) => o.table === table && o.column === column);
    const jsSqlOccs = occs.filter((o) => o.sourceKind === 'js-string-literal' && o.codeCategory !== 'test-only');
    const testOccs = occs.filter((o) => o.codeCategory === 'test-only');
    const sqlFileOccs = occs.filter((o) => o.sourceKind === 'sql-file' && o.codeCategory !== 'test-only');
    const ddlRecs = ddl.columnDdlRecords.filter((r) => r.table === table && r.column === column);
    byTableColumn[table + '.' + column] = {
      table,
      column,
      totalOccurrences: occs.length,
      runtimeJsSqlOccurrences: jsSqlOccs.length,
      testOnlyOccurrences: testOccs.length,
      sqlFileOccurrences: sqlFileOccs.length,
      definedInScannedDdl: ddlRecs.length > 0,
      ddlDefinitions: ddlRecs.map((r) => ({
        action: r.action, file: r.file, line: r.line, snippet: r.snippet,
      })),
      sampleRuntimeJsSqlLocations: jsSqlOccs.slice(0, 20).map((o) => ({
        file: o.file, line: o.line, clause: o.clause, attribution: o.attribution, sqlSnippet: o.sqlSnippet,
      })),
      productionVerified: false,
      inferredFromLocalTestDb: false,
    };
  }

  return {
    candidateColumns: HIRE_DATE_CANDIDATES.slice(),
    note: '候选列在任意表上的 SQL 直接引用见 byTableColumn（按真实 table 归属区分 employee 物理列、导入暂存表列与快照列）；definedInScannedDdl 来自迁移/SQL 目录的 CREATE/ADD 文本扫描；productionVerified 恒 false。',
    employeeDirectCandidateColumns: HIRE_DATE_CANDIDATES.map((c) => byTableColumn['employee.' + c]),
    trainingActivitySnapshotColumns: HIRE_DATE_CANDIDATES.map((c) => byTableColumn['training_activity_records.' + c]),
    byTableColumn,
  };
}

function buildRelatedJsPropertyUsages(filesWithContent, lineIndexCache) {
  const items = [];
  const propRe = /\b(emp|empRow|empRes|user|userRow|deptRow|row|employee|r|e|u)\.(department|hire_date|hireDate|entry_date|entryDate|onboard_date|work_start_date|recruitment_date|hireDateSnapshot|recruitmentDate)\b/g;
  for (const f of filesWithContent) {
    if (!/\.(js|cjs|mjs)$/i.test(f.rel)) continue;
    if (isTestOnlyFile(f.rel) || f.rel === SELF_SCRIPT_REL) continue;
    const codeMask = f.codeMask;
    const lineAt = lineIndexCache.get(f.rel);
    const lines = f.source.split('\n');
    let m;
    while ((m = propRe.exec(codeMask)) !== null) {
      const line = lineAt(m.index);
      items.push({
        objectName: m[1],
        property: m[2],
        file: f.rel,
        line,
        kind: 'js-property-access',
        codeCategory: 'runtime-static',
        note: 'JS 属性读取（非直接 SQL 列名）；可能来自 SQL 输出别名、SELECT 子查询别名或内存对象，需结合对应 SQL 判定物理列。',
        lineText: normalizeSnippet(lines[line - 1] || '', 220),
      });
    }
  }
  items.sort((a, b) => cmpStr(a.file, b.file) || a.line - b.line || cmpStr(a.property, b.property) || cmpStr(a.objectName, b.objectName));
  // 按 file+line+object+property 去重（嵌套模板插值等不会重复，这里兜底）
  const seen = new Set();
  return items.filter((it) => {
    const k = it.file + '|' + it.line + '|' + it.objectName + '|' + it.property;
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
}

function buildHireDateSourceContextLines(filesWithContent) {
  const items = [];
  for (const f of filesWithContent) {
    if (f.rel === SELF_SCRIPT_REL || isTestOnlyFile(f.rel)) continue;
    if (!/\.(js|cjs|mjs|sql)$/i.test(f.rel)) continue;
    const lines = f.source.split('\n');
    for (let idx = 0; idx < lines.length; idx++) {
      const lineText = lines[idx];
      const found = HIRE_DATE_CANDIDATES.filter((tok) => new RegExp('\\b' + tok + '\\b').test(lineText));
      if (found.length === 0) continue;
      items.push({
        file: f.rel,
        line: idx + 1,
        tokens: found,
        lineText: normalizeSnippet(lineText, 240),
        note: '辅助源码行（含注释、JS 数组列名、SQL 输出别名或 SQL 列名），不等同于物理列直接引用；精确 SQL 归属见 occurrences。',
      });
    }
  }
  items.sort((a, b) => cmpStr(a.file, b.file) || a.line - b.line);
  return items;
}

function buildServiceSqlSection(serviceEntries) {
  // serviceEntries: [{ rel, line, endLine, literalKind, constantName, callLine, query, usedAtLines, codeCategory }]
  return serviceEntries
    .map((e) => ({
      file: e.rel,
      line: e.line,
      endLine: e.endLine,
      literalKind: e.literalKind,
      constantName: e.constantName,
      declarationOrInlineLine: e.line,
      queryCallLine: e.callLine,
      usedAtLines: e.usedAtLines,
      codeCategory: e.codeCategory,
      tables: e.query.tables,
      columns: e.query.columns,
      hasStarSelect: e.query.hasStarSelect,
      sql: normalizeSnippet(e.query.rawStatement, 1000),
    }))
    .sort((a, b) => cmpStr(a.file, b.file) || a.line - b.line || cmpStr(a.sql, b.sql));
}

function findConstantNameBefore(source, literalStart) {
  const before = source.slice(Math.max(0, literalStart - 120), literalStart);
  const m = /(?:^|[^A-Za-z0-9_$])(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*$/.exec(before);
  return m ? m[1] : null;
}

function findQueryCallLine(source, codeMask, lineAt, literalStart) {
  const before = codeMask.slice(Math.max(0, literalStart - 140), literalStart);
  const m = /\.query\s*\([^()]*$/i.exec(before);
  if (!m) return null;
  const qIdx = Math.max(0, literalStart - 140) + m.index;
  return lineAt(qIdx);
}

function findUsedAtLines(codeMask, lineAt, constantName) {
  if (!constantName) return [];
  const re = new RegExp('\\.(?:query)\\s*\\(\\s*' + constantName + '\\b', 'g');
  const out = new Set();
  let m;
  while ((m = re.exec(codeMask)) !== null) out.add(lineAt(m.index));
  return [...out].sort((a, b) => a - b);
}

function sortOccurrences(list) {
  return list.slice().sort((a, b) =>
    cmpStr(a.table, b.table) ||
    cmpStr(a.column == null ? '' : a.column, b.column == null ? '' : b.column) ||
    cmpStr(a.file, b.file) ||
    a.line - b.line ||
    cmpStr(a.refType, b.refType) ||
    cmpStr(a.codeCategory, b.codeCategory) ||
    cmpStr(a.attribution || '', b.attribution || '') ||
    cmpStr(a.clause || '', b.clause || '') ||
    cmpStr(a.dynamicExpression || '', b.dynamicExpression || '') ||
    cmpStr(a.sqlSnippet || '', b.sqlSnippet || '')
  );
}

function buildAudit(options = {}) {
  const rootDir = path.resolve(options.rootDir || path.resolve(__dirname, '..', '..'));
  const excludedSelfFiles = [SELF_SCRIPT_REL];

  // 1) 源码与 SQL 文件扫描
  const sourceFiles = [];
  for (const dir of SOURCE_SCAN_DIRS) {
    sourceFiles.push(...listFilesRecursive(rootDir, path.join(rootDir, dir), (rel) =>
      SCANNED_EXTENSIONS.has(path.extname(rel).toLowerCase())
    ));
  }
  const uniqueSourceFiles = [...new Set(sourceFiles)]
    .filter((rel) => rel !== SELF_SCRIPT_REL)
    .sort(cmpStr);

  const occurrences = [];
  const filesWithContent = [];
  const jsSourceCache = new Map();
  const lineIndexCache = new Map();
  const serviceQueriesRaw = [];
  let scannedJsFiles = 0;
  let scannedSqlFiles = 0;

  for (const rel of uniqueSourceFiles) {
    const fullPath = path.join(rootDir, rel);
    const source = fs.readFileSync(fullPath, 'utf8');
    const lineAt = buildLineIndex(source);
    lineIndexCache.set(rel, lineAt);
    const ext = path.extname(rel).toLowerCase();
    const codeCategory = getCodeCategory(rel);
    const sourceKind = ext === '.sql' ? 'sql-file' : 'js-string-literal';
    const isFocus = SERVICE_FILES.includes(rel);

    if (ext === '.sql') {
      scannedSqlFiles++;
      const res = analyzeLiteralOrSqlText({
        raw: source,
        interpolations: [],
        relFile: rel,
        sourceKind: 'sql-file',
        lineAt,
        fileBaseOffset: 0,
        codeCategory,
      });
      occurrences.push(...res.occurrences);
      filesWithContent.push({ rel, source, codeMask: source });
      continue;
    }

    scannedJsFiles++;
    jsSourceCache.set(rel, { source, lineAt });
    const lex = extractJsTokens(source);
    const codeMask = buildCodeMask(source, lex);
    filesWithContent.push({ rel, source, codeMask });

    for (const lit of lex.literals) {
      if (lit.raw.length < 12) continue;
      if (!/\b(SELECT|INSERT\s+INTO|UPDATE|DELETE\s+FROM)\b/i.test(lit.raw)) continue;
      const res = analyzeLiteralOrSqlText({
        raw: lit.raw,
        interpolations: lit.interpolations,
        relFile: rel,
        sourceKind: 'js-string-literal',
        lineAt,
        fileBaseOffset: lit.contentStart,
        codeCategory,
      });
      occurrences.push(...res.occurrences);

      if (isFocus && res.focusQueries.length > 0) {
        const constantName = findConstantNameBefore(source, lit.start);
        const usedAtLines = findUsedAtLines(codeMask, lineAt, constantName);
        for (const fq of res.focusQueries) {
          const localStartInSource = lit.contentStart + fq.startLocal;
          const localEndInSource = lit.contentStart + fq.endLocal;
          serviceQueriesRaw.push({
            rel,
            line: lineAt(localStartInSource),
            endLine: lineAt(localEndInSource),
            literalKind: lit.literalKind,
            constantName,
            callLine: findQueryCallLine(source, codeMask, lineAt, lit.start),
            usedAtLines: usedAtLines.length > 0 ? usedAtLines : (findQueryCallLine(source, codeMask, lineAt, lit.start) ? [findQueryCallLine(source, codeMask, lineAt, lit.start)] : []),
            codeCategory,
            query: fq,
          });
        }
      }
    }
  }

  // 解析 `${CONST_ARR.join(', ')}` 形式的动态列清单常量数组，将其中字面量列名按 runtime-dynamic 归属
  const dynamicResolved = [];
  for (const occ of occurrences) {
    if (occ.codeCategory !== 'runtime-dynamic' || occ.column !== null || !occ.dynamicExpression) continue;
    const arrM = /^([A-Za-z_$][\w$]*)\s*\.\s*join\s*\(/.exec(occ.dynamicExpression);
    if (!arrM) continue;
    const cached = jsSourceCache.get(occ.file);
    if (!cached) continue;
    const arrRe = new RegExp('(?:const|let|var)\\s+' + arrM[1] + '\\s*=\\s*(?:Object\\.freeze\\s*\\(\\s*)?\\[([\\s\\S]*?)\\]');
    const am = arrRe.exec(cached.source);
    if (!am) continue;
    const body = am[1];
    const bodyStartOffset = am.index + am[0].indexOf(body);
    const itemRe = /(['"])([A-Za-z_]\w*)\1/g;
    let im;
    while ((im = itemRe.exec(body)) !== null) {
      const col = im[2];
      if (!shouldTrackColumnForTable(occ.table, col, SERVICE_FILES.includes(occ.file))) continue;
      dynamicResolved.push({
        table: occ.table,
        column: col,
        file: occ.file,
        line: occ.line,
        refType: 'column',
        codeCategory: 'runtime-dynamic',
        attribution: occ.attribution,
        sqlSnippet: occ.sqlSnippet,
        sourceKind: occ.sourceKind,
        area: occ.area,
        clause: occ.clause,
        dynamicExpression: occ.dynamicExpression,
        resolvedFromConstant: arrM[1],
        constantElementLine: cached.lineAt(bodyStartOffset + im.index + 1),
      });
    }
  }
  occurrences.push(...dynamicResolved);

  // 同一处引用去重（同一 file + 绝对行 + 列 + refType + codeCategory + clause + dynamicExpression + sqlSnippet）
  const dedupMap = new Map();
  for (const occ of occurrences) {
    const k = JSON.stringify([
      occ.table, occ.column == null ? '' : occ.column, occ.file, occ.line,
      occ.refType, occ.codeCategory, occ.attribution || '', occ.clause || '',
      occ.dynamicExpression || '', occ.sqlSnippet,
    ]);
    if (!dedupMap.has(k)) dedupMap.set(k, occ);
  }
  const finalOccurrences = sortOccurrences([...dedupMap.values()]);

  // 2) 迁移与 DDL 保证扫描
  const ddl = parseAllVersionedDdl(rootDir);
  const migrationGuarantees = buildMigrationGuarantees(ddl, finalOccurrences, HIRE_DATE_CANDIDATES);

  // 3) 汇总引用列（供本地只读 --status 工具交叉比对）
  const runtimeReferencedColumnsByTable = {};
  const testOnlyReferencedColumnsByTable = {};
  for (const t of CORE_TABLES) {
    runtimeReferencedColumnsByTable[t] = [];
    testOnlyReferencedColumnsByTable[t] = [];
  }
  const rtSets = new Map(CORE_TABLES.map((t) => [t, new Set()]));
  const testSets = new Map(CORE_TABLES.map((t) => [t, new Set()]));
  for (const occ of finalOccurrences) {
    if (!CORE_TABLE_SET.has(occ.table) || occ.refType !== 'column' || !occ.column) continue;
    if (occ.codeCategory === 'test-only') testSets.get(occ.table).add(occ.column);
    else if (occ.sourceKind === 'js-string-literal' && (occ.codeCategory === 'runtime-static' || occ.codeCategory === 'runtime-dynamic')) {
      rtSets.get(occ.table).add(occ.column);
    }
  }
  for (const t of CORE_TABLES) {
    runtimeReferencedColumnsByTable[t] = [...rtSets.get(t)].sort(cmpStr);
    testOnlyReferencedColumnsByTable[t] = [...testSets.get(t)].sort(cmpStr);
  }

  // 4) 统计与去重表
  const tablesSummary = {};
  for (const t of CORE_TABLES) {
    const tOcc = finalOccurrences.filter((o) => o.table === t);
    const colSet = new Set(tOcc.filter((o) => o.column).map((o) => o.column));
    tablesSummary[t] = {
      totalOccurrences: tOcc.length,
      columnReferences: tOcc.filter((o) => o.refType === 'column').length,
      tableReferences: tOcc.filter((o) => o.refType === 'table').length,
      joinReferences: tOcc.filter((o) => o.refType === 'join').length,
      runtimeStaticOccurrences: tOcc.filter((o) => o.codeCategory === 'runtime-static').length,
      runtimeDynamicOccurrences: tOcc.filter((o) => o.codeCategory === 'runtime-dynamic').length,
      testOnlyOccurrences: tOcc.filter((o) => o.codeCategory === 'test-only').length,
      distinctColumnsReferenced: [...colSet].sort(cmpStr),
      runtimeJsSqlReferencedColumns: runtimeReferencedColumnsByTable[t],
      testOnlyReferencedColumns: testOnlyReferencedColumnsByTable[t],
    };
  }

  const relatedJsPropertyUsages = buildRelatedJsPropertyUsages(filesWithContent, lineIndexCache);
  const hireDateColumnAudit = buildHireDateAudit(ddl, finalOccurrences);
  hireDateColumnAudit.sourceContextLines = buildHireDateSourceContextLines(filesWithContent);

  const serviceSqlQueries = buildServiceSqlSection(serviceQueriesRaw);
  const attachmentDeptOccs = finalOccurrences.filter((o) =>
    o.table === 'employee' && o.column === 'department' && o.file === 'server/services/attachmentService.js' && o.refType === 'column'
  );
  const activityDeptOccs = finalOccurrences.filter((o) =>
    o.table === 'employee' && o.column === 'department' && o.file === 'server/services/activityService.js' && o.refType === 'column'
  );
  const employeeDeptDdl = migrationGuarantees.tables.employee.columns.department;
  const usersDeptDdl = migrationGuarantees.tables.users.columns.department;
  const empHireDirect = HIRE_DATE_CANDIDATES.filter((c) =>
    hireDateColumnAudit.byTableColumn['employee.' + c].runtimeJsSqlOccurrences > 0
  );

  const empDeptAll = finalOccurrences.filter((o) => o.table === 'employee' && o.column === 'department');
  const usersDeptAll = finalOccurrences.filter((o) => o.table === 'users' && o.column === 'department');
  const keyFindings = {
    employeeDepartment: {
      totalOccurrences: empDeptAll.length,
      runtimeJsSqlOccurrences: empDeptAll.filter((o) => o.sourceKind === 'js-string-literal' && o.codeCategory !== 'test-only').length,
      testOnlyOccurrences: empDeptAll.filter((o) => o.codeCategory === 'test-only').length,
      attachmentServiceOccurrences: attachmentDeptOccs.map((o) => ({ line: o.line, codeCategory: o.codeCategory, sqlSnippet: o.sqlSnippet })),
      activityServiceOccurrences: activityDeptOccs.map((o) => ({ line: o.line, codeCategory: o.codeCategory, sqlSnippet: o.sqlSnippet })),
      guaranteedByVersionedSql: employeeDeptDdl.guaranteedByVersionedSql,
      creatingOrAlteringFiles: employeeDeptDdl.creatingOrAlteringFiles.slice(),
      versionedSqlOccurrenceCount: employeeDeptDdl.creatingOrAlteringOccurrences.length,
      r03MigrationsGuaranteeIt: false,
      productionVerified: false,
      inferredFromLocalTestDb: false,
    },
    usersDepartment: {
      totalOccurrences: usersDeptAll.length,
      runtimeJsSqlOccurrences: usersDeptAll.filter((o) => o.sourceKind === 'js-string-literal' && o.codeCategory !== 'test-only').length,
      testOnlyOccurrences: usersDeptAll.filter((o) => o.codeCategory === 'test-only').length,
      guaranteedByVersionedSql: usersDeptDdl.guaranteedByVersionedSql,
      creatingOrAlteringFiles: usersDeptDdl.creatingOrAlteringFiles.slice(),
      versionedSqlOccurrenceCount: usersDeptDdl.creatingOrAlteringOccurrences.length,
      productionVerified: false,
      inferredFromLocalTestDb: false,
    },
    hireDateCandidates: {
      candidateColumns: HIRE_DATE_CANDIDATES.slice(),
      employeeColumnsWithRuntimeDirectSqlReference: empHireDirect,
      employeeHireDateGuaranteedByVersionedSql: migrationGuarantees.tables.employee.columns.hire_date
        ? migrationGuarantees.tables.employee.columns.hire_date.guaranteedByVersionedSql : false,
      recruitmentDateTotalOccurrences: Object.values(hireDateColumnAudit.byTableColumn)
        .filter((x) => x.column === 'recruitment_date')
        .reduce((sum, x) => sum + x.totalOccurrences, 0),
      trainingActivityHireDateSnapshotDefinedInDdl: hireDateColumnAudit.byTableColumn['training_activity_records.hire_date_snapshot'].definedInScannedDdl,
      trainingActivityRecruitmentDateDefinedInDdl: hireDateColumnAudit.byTableColumn['training_activity_records.recruitment_date'].definedInScannedDdl,
      productionVerified: false,
    },
    nonTargetTableConfusionNote: 'hire_date 也存在于 employee_import_pending / hse_import_pending / over_age_personnel / personnel 等表或 SELECT 输出别名中；请按 byTableColumn 的真实 table 键区分，不能把这些列当作 employee 表的列。',
  };
  keyFindings.employeeDepartment.r03MigrationsGuaranteeIt = Boolean(
    r03TouchesEmployeeDepartment(migrationGuarantees)
  );

  return {
    schemaVersion: '1.0.0',
    auditName: 't3-schema-compat-static-audit',
    determinism: {
      containsTimestamps: false,
      sortedBy: ['table', 'column', 'file', 'line'],
      pathBase: 'worktree-root-relative-posix',
    },
    auditScope: {
      coreTargetTables: CORE_TABLES.slice(),
      serviceFiles: SERVICE_FILES.slice(),
      hireDateCandidateColumns: HIRE_DATE_CANDIDATES.slice(),
      sourceScanDirectories: SOURCE_SCAN_DIRS.slice(),
      migrationSqlDirectories: MIGRATION_SQL_DIRS.slice(),
      scannedExtensions: [...SCANNED_EXTENSIONS].sort(cmpStr),
      excludedSelfFiles,
      codeCategoryRules: {
        'test-only': '路径段为 __tests__/__mocks__/test/tests，或文件名含 .test. / .spec. / test- / _test(s) / fixture / selftest 的测试与测试 seed/helper 脚本',
        'runtime-static': '非测试文件中字符串字面量或 .sql 文件文本里的直接 SQL 列/表引用（sourceKind 区分 js-string-literal 与 sql-file）',
        'runtime-dynamic': '非测试模板字符串 SQL 的动态列位/列片段 ${...} 引用（标注 dynamicExpression；排除 $ 参数占位下标；仅在语句内可唯一确定核心目标表或快照表时归属，另解析 .join() 常量列数组）',
      },
      attributionRules: {
        'explicit-qualified': 'alias.column 或 table.column，其中 alias/table 在本语句 FROM/JOIN/INSERT INTO/UPDATE 中明确绑定到目标表（或 hr 候选列对应表）',
        'single-table-unqualified': '仅当语句只有一个基表时，SELECT/WHERE/JOIN ON/GROUP BY/ORDER BY/HAVING/RETURNING/SET/INSERT 列表中的裸列名归属到该表；多表语句不归属未限定裸列名以避免误报',
      },
      limitations: [
        '纯静态文本扫描，不连接数据库；productionVerified 恒为 false。',
        '跨语句/跨文件拼接变量（如先拼好 whereSql 再传入 db.query 的多段独立字符串）只有在本语句内可直接解析时才归属；JS 属性读取单列在 relatedJsPropertyUsages。',
        '局部子查询别名（FROM (SELECT ...) sub）未做完整关系代数推导，保守不归属外层 sub.col。',
      ],
    },
    summary: {
      scannedJsFiles,
      scannedSqlSourceFiles: scannedSqlFiles,
      totalOccurrences: finalOccurrences.length,
      distinctTargetTablesWithReferences: [...new Set(finalOccurrences.map((o) => o.table))].sort(cmpStr),
      tables: tablesSummary,
    },
    targetTables: CORE_TABLES.slice(),
    occurrences: finalOccurrences,
    serviceSqlQueries,
    relatedJsPropertyUsages,
    migrationGuarantees,
    hireDateColumnAudit,
    keyFindings,
  };
}

function r03TouchesEmployeeDepartment(mg) {
  const recs = mg.tables.employee.columns.department.creatingOrAlteringOccurrences || [];
  return recs.some((r) => R03_MIGRATION_FILES.includes(r.file));
}

function generateAudit(options = {}) {
  return buildAudit(options);
}

function main(argv) {
  let outPath = null;
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--out') {
      outPath = argv[i + 1];
      i++;
    } else if (argv[i].startsWith('--out=')) {
      outPath = argv[i].slice('--out='.length);
    } else if (argv[i] === '--help' || argv[i] === '-h') {
      process.stdout.write('Usage: node server/scripts/audit-t3-schema-compat.cjs [--out <path>]\n');
      return 0;
    } else {
      process.stderr.write('Unknown argument: ' + argv[i] + '\n');
      return 2;
    }
  }
  const result = buildAudit();
  const text = JSON.stringify(result, null, 2);
  if (outPath) {
    const resolved = path.resolve(process.cwd(), outPath);
    fs.mkdirSync(path.dirname(resolved), { recursive: true });
    fs.writeFileSync(resolved, text, 'utf8');
    process.stderr.write('[t3-audit] wrote ' + outPath + ' occurrences=' + result.summary.totalOccurrences + '\n');
  } else {
    process.stdout.write(text);
  }
  return 0;
}

if (require.main === module) {
  process.exitCode = main(process.argv.slice(2));
}

module.exports = {
  buildAudit,
  generateAudit,
  extractJsTokens,
  maskSqlText,
  analyzeLiteralOrSqlText,
  buildLineIndex,
  isTestOnlyFile,
  CORE_TABLES,
  HIRE_DATE_CANDIDATES,
  SERVICE_FILES,
};
