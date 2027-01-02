/**
 * 表列能力探测（进程内缓存）
 *
 * 背景（HSE-DESKTOP-MULTIWORKSTREAM-IMPLEMENTATION-01 · A 线）：
 * 历史 SQL 中硬编码了一些「并非所有环境都存在」的列，例如
 *   - routes/alerts.js 与 routes/dashboard.js 引用 hazards.title / hazards.resolved_at
 *   - services/biService.js 引用 grid_inspection_records.violator_dept
 * 在缺列环境（当前 safety_dashboard / safety_dashboard_dev 均缺）整条查询直接报
 * 「字段不存在」，而调用方多以 try/catch 兜底成空数组，最终表现是
 * **页面空白或静默空数据（HTTP 200 + 0 条）**，而不是报错。
 *
 * 本模块只做只读探测：SELECT information_schema.columns，不建表、不改表，
 * 不涉及任何 DDL/DML，也不需要生产迁移授权。调用方据此拼装 SQL，
 * 使同一份代码在有列/无列两种 schema 下都能正确工作。
 */
const { pool } = require('../config/db');

/** @type {Map<string, Promise<Set<string>>>} */
const cache = new Map();

/**
 * 取某表的列名集合（缓存；失败不缓存，避免一次抖动永久降级）
 * @param {string} table 表名（不含 schema）
 * @returns {Promise<Set<string>>}
 */
function columnsOf(table) {
  if (!cache.has(table)) {
    const pending = (async () => {
      const r = await pool.query(
        `SELECT column_name
           FROM information_schema.columns
          WHERE table_schema = ANY (current_schemas(false))
            AND table_name = $1`,
        [table],
      );
      return new Set(r.rows.map((x) => x.column_name));
    })();
    // 失败时清缓存，下次重新探测
    pending.catch(() => cache.delete(table));
    cache.set(table, pending);
  }
  return cache.get(table);
}

/**
 * 判断列是否存在
 * @param {string} table
 * @param {string} column
 * @returns {Promise<boolean>}
 */
async function hasColumn(table, column) {
  const set = await columnsOf(table);
  return set.has(column);
}

/** 仅测试使用：清空缓存，使 mock 的列集合生效 */
function __resetForTest() {
  cache.clear();
}

module.exports = { __resetForTest, columnsOf, hasColumn };
