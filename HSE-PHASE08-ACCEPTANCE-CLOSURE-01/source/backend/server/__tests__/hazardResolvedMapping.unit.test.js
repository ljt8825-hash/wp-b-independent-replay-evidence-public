/**
 * 单元测试：隐患「是否已解决」口径（B 线）
 *
 * 基线缺陷：隐患状态机终态为 closed（discovered → processing → pending_review → closed），
 * 但 hazardService 把 isResolved='是' 翻译成历史值 '已完成' 并执行 `status = '已完成'`，
 * 于是：
 *   - 列表筛选「已解决 = 是」恒 0 条（真实有 61 条 closed）；
 *   - 列表筛选「已解决 = 否」同样恒 0 条；
 *   - formatRow 对 closed 记录返回 isResolved='否'，导出/详情与实际状态矛盾。
 */
jest.mock('../config/db', () => ({
  __esModule: true,
  pool: { query: jest.fn(), connect: jest.fn() },
  isConnected: jest.fn(() => true),
  testConnection: jest.fn(),
}));

const { __hazardResolvedVocab: vocab } = require('../services/hazardService');

describe('statusToIsResolved', () => {
  it('closed 视为已解决', () => {
    expect(vocab.statusToIsResolved('closed')).toBe('是');
  });

  it('历史词表仍兼容', () => {
    expect(vocab.statusToIsResolved('已完成')).toBe('是');
    expect(vocab.statusToIsResolved('completed')).toBe('是');
  });

  it('流程中间态与未知值视为未解决', () => {
    expect(vocab.statusToIsResolved('discovered')).toBe('否');
    expect(vocab.statusToIsResolved('processing')).toBe('否');
    expect(vocab.statusToIsResolved('pending_review')).toBe('否');
    expect(vocab.statusToIsResolved(null)).toBe('否');
    expect(vocab.statusToIsResolved(undefined)).toBe('否');
  });
});

describe('buildIsResolvedSql', () => {
  it('「是」展开为状态集合 IN 条件（标准终态在首位）', () => {
    const c = vocab.buildIsResolvedSql('是', 3);
    expect(c.params[0]).toBe('closed');
    expect(c.params).toEqual(vocab.RESOLVED_STATUSES);
    expect(c.sql).toBe(`status IN (${c.params.map((_, i) => `$${3 + i}`).join(', ')})`);
    expect(c.nextIdx).toBe(3 + c.params.length - 1);
  });

  it('「否」包含空状态并取补集', () => {
    const c = vocab.buildIsResolvedSql('否', 1);
    expect(c.params).toEqual(vocab.RESOLVED_STATUSES);
    expect(c.sql).toBe(`(status IS NULL OR status NOT IN (${c.params.map((_, i) => `$${1 + i}`).join(', ')}))`);
    expect(c.nextIdx).toBe(c.params.length);
  });

  it('占位符序号连续，可与后续条件拼接不冲突', () => {
    const first = vocab.buildIsResolvedSql('是', 2);
    const nextParamIdx = first.nextIdx + 1;
    expect(nextParamIdx).toBe(2 + first.params.length);
    expect(first.sql).toContain('$2, $3');
  });

  it('FIX-01：历史「已关闭/已整改/已验收」也算已解决（读取兼容，非写入值）', () => {
    // 早期告警中心直写 '已关闭'，若不兼容读取会导致旧数据在列表筛选与统计中凭空消失
    const c = vocab.buildIsResolvedSql('是', 1);
    expect(c.params).toEqual(expect.arrayContaining(['closed', '已关闭', '已整改', '已验收']));
  });
});
