/**
 * 事故结案 — 内存模式 fail-closed 单元测试（USABILITY-CLOSURE-02-FIX-01 / WP-04）
 *
 * 数据库未连接（内存降级）时事故结案必须直接拒绝，不得出现
 * 「数据库模式拒绝、内存模式允许结案」的口径分裂。
 * 通过 mock config/db 模拟 isConnected() === false。
 */
jest.mock('../config/db', () => ({
  pool: { query: jest.fn(), connect: jest.fn(), end: jest.fn() },
  isConnected: () => false,
  testConnection: jest.fn(),
}));

const accidentService = require('../services/accidentService');

describe('accidentClose 内存模式', () => {
  test('内存模式（数据库未连接）调查缺失 → 拒绝结案', async () => {
    const r = await accidentService.accidentClose(1, {}, {});
    expect(r.__t).toBe('json');
    expect(r.error).toBeDefined();
    expect(r.error.message).toBe('数据库未连接');
  });

  test('内存模式非法ID → 参数错误（不触达结案流程）', async () => {
    const r = await accidentService.accidentClose('abc', {}, {});
    expect(r.__t).toBe('json');
    expect(r.error.message).toContain('ID必须为数字');
  });
});
