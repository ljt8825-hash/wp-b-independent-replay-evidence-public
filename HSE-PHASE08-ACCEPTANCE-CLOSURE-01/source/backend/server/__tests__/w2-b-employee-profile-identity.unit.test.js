'use strict';

jest.mock('../config/db', () => ({
  pool: { query: jest.fn() },
}));

const { pool } = require('../config/db');
const { getProfileList } = require('../services/employeeProfileService');

describe('W2-B17 employeeProfileService 驾驶员身份仅按本行 employment_relation（禁止同名回退）', () => {
  beforeEach(() => {
    pool.query.mockReset();
  });

  test('is_driver=true SQL 不含跨员工子查询/x.name = e.name，直接使用本行 e.employment_relation NOT IN', async () => {
    pool.query
      .mockResolvedValueOnce({ rows: [{ total: 1 }] })
      .mockResolvedValueOnce({ rows: [{}] });
    await getProfileList({ page: 1, pageSize: 20, is_driver: 'true' });
    expect(pool.query).toHaveBeenCalledTimes(2);
    const countSql = pool.query.mock.calls[0][0];
    const listSql = pool.query.mock.calls[1][0];
    for (const sql of [countSql, listSql]) {
      expect(sql).toContain("e.employment_relation NOT IN ('辞职', '死亡')");
      expect(sql).not.toMatch(/x\.name\s*=\s*e\.name/i);
      expect(sql).not.toMatch(/FROM\s+employee\s+x\b/i);
      expect(sql).not.toMatch(/COALESCE\s*\(\s*\(SELECT/i);
    }
  });

  test('is_driver=false 与非驾驶员筛选不注入该条件，其它条件/参数结构不变', async () => {
    pool.query
      .mockResolvedValueOnce({ rows: [{ total: 0 }] })
      .mockResolvedValueOnce({ rows: [] });
    const res = await getProfileList({ page: 2, pageSize: 5, is_driver: 'false', keyword: '张' });
    expect(res).toEqual({ list: [], total: 0, page: 2, pageSize: 5 });
    const countSql = pool.query.mock.calls[0][0];
    expect(countSql).not.toContain('e.employment_relation NOT IN');
    expect(countSql).toContain('ev.position_name NOT ILIKE');
    expect(countSql).toContain('ev.name ILIKE');
    // 参数数组在 list 查询前被追加 limit/offset，mock 保留的是同一引用
    expect(pool.query.mock.calls[0][1]).toEqual(['%张%', 5, 5]);
    expect(pool.query.mock.calls[1][1]).toEqual(['%张%', 5, 5]);
  });

  test('源码不再包含跨员工 employment_relation 回退子查询', () => {
    const fs = require('fs');
    const path = require('path');
    const src = fs.readFileSync(path.join(__dirname, '..', 'services', 'employeeProfileService.js'), 'utf8');
    expect(src).not.toMatch(/x\.name\s*=\s*e\.name/i);
    expect(src).not.toMatch(/x\.id_card_hash\s*=\s*e\.id_card_hash/i);
    expect(src).not.toMatch(/x\.employee_code\s*=\s*e\.employee_code/i);
    expect(src).toContain("e.employment_relation NOT IN ('辞职', '死亡')");
  });
});