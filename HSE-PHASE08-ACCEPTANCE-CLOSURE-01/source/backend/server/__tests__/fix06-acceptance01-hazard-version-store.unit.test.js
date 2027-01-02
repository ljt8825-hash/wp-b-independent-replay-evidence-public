'use strict';

const { pickNextHazardVersion } = require('../services/hazardVersionStore');

describe('FIX06-ACCEPTANCE-01 hazardVersionStore 版本号规则', () => {
  test('无历史版本时从 1.0 开始', () => {
    expect(pickNextHazardVersion([])).toBe('1.0');
    expect(pickNextHazardVersion(null)).toBe('1.0');
  });

  test('连续变更按最大版本递增 minor', () => {
    expect(pickNextHazardVersion([{ version: '1.0' }])).toBe('1.1');
    expect(pickNextHazardVersion([{ version: '1.0' }, { version: '1.1' }, { version: '1.2' }])).toBe('1.3');
    expect(pickNextHazardVersion([{ version: '2.0' }])).toBe('2.1');
  });

  test('历史非法/非数字版本不影响数字版本递增，且跳过已占用候选', () => {
    expect(pickNextHazardVersion([{ version: 'legacy-v1' }])).toBe('1.0');
    expect(pickNextHazardVersion([{ version: '1.0' }, { version: '1.2' }])).toBe('1.3');
  });

  test('版本字符串超过 32 字符时明确失败', () => {
    const huge = `1.${'9'.repeat(31)}`;
    expect(() => pickNextHazardVersion([{ version: huge }])).toThrow(/HAZARD_VERSION_OVERFLOW/);
  });
});
