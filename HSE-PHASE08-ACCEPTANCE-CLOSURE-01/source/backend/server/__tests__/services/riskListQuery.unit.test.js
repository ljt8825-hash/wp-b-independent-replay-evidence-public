/**
 * 风险列表查询参数归一 — 单元测试（D线 · USABILITY-03）
 *
 * 目的：保证「列表 / 地图 / 统计」使用同一套筛选与分页口径：
 *  - levels 多选兼容 axios 的 levels[]=a&levels[]=b 与逗号分隔；
 *  - sortField 只允许白名单字段（防任意列名拼接）；
 *  - pageSize 有上限，page 至少为 1；
 *  - expiryStatus 仅接受约定枚举。
 */
const { parseListQuery, SORT_FIELD_MAP } = require('../../services/riskControlService');

describe('parseListQuery 筛选一致性', () => {
  test('levels 逗号分隔归一为数组', () => {
    const f = parseListQuery({ levels: '一级, 二级' });
    expect(f.levels).toEqual(['一级', '二级']);
  });

  test('levels 兼容 axios 的 levels[] 数组序列化', () => {
    const f = parseListQuery({ 'levels[]': ['三级', '四级'] });
    expect(f.levels).toEqual(['三级', '四级']);
  });

  test('level 单选与 levels 多选同时保留（服务端取交集）', () => {
    const f = parseListQuery({ level: '二级', levels: '一级,二级' });
    expect(f.level).toBe('二级');
    expect(f.levels).toEqual(['一级', '二级']);
  });

  test('keyword/type/area/status 去空白，空串视为不过滤', () => {
    const f = parseListQuery({ keyword: '  ', type: ' 作业场所 ', area: '', status: '正常' });
    expect(f.keyword).toBeNull();
    expect(f.type).toBe('作业场所');
    expect(f.area).toBeNull();
    expect(f.status).toBe('正常');
  });
});

describe('parseListQuery 排序白名单', () => {
  test('合法排序字段与方向', () => {
    const f = parseListQuery({ sortField: 'assessmentDate', sortOrder: 'desc' });
    expect(f.sortField).toBe('assessmentDate');
    expect(f.sortOrder).toBe('desc');
    expect(SORT_FIELD_MAP.assessmentDate).toBe('assessment_date');
  });

  test('非法排序字段被丢弃（防注入/防任意列名）', () => {
    const f = parseListQuery({ sortField: 'id; DROP TABLE risk_sources', sortOrder: 'desc' });
    expect(f.sortField).toBeNull();
    expect(f.sortOrder).toBeNull();
  });

  test('缺省排序方向时不透传方向', () => {
    const f = parseListQuery({ sortField: 'level' });
    expect(f.sortField).toBe('level');
    expect(f.sortOrder).toBeNull();
  });
});

describe('parseListQuery 分页与时效', () => {
  test('page 最小 1，pageSize 上限 1000', () => {
    const f = parseListQuery({ page: '0', pageSize: '99999' });
    expect(f.page).toBe(1);
    expect(f.pageSize).toBe(1000);
  });

  test('非法 pageSize 回退默认 100', () => {
    const f = parseListQuery({ pageSize: 'abc' });
    expect(f.pageSize).toBe(100);
  });

  test('expiryStatus 仅接受枚举值', () => {
    expect(parseListQuery({ expiryStatus: 'expiring' }).expiryStatus).toBe('expiring');
    expect(parseListQuery({ expiryStatus: 'DROP' }).expiryStatus).toBeNull();
  });
});
