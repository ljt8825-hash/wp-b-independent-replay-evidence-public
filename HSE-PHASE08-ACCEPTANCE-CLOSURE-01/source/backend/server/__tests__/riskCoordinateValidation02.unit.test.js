/**
 * 风险地图坐标维护 — 单元测试（D线 · RISK-MAP-02）
 *
 * 验证保存前校验：
 *  - 合法经纬度（数字/数字字符串）通过
 *  - 越界经纬度（lat 超出 -90..90 / lng 超出 -180..180）拒绝
 *  - 空串、非数字拒绝（不得被当作未定位静默吞掉）
 *  - PUT 局部更新只传坐标同样走校验
 */
const {
  createRiskSourceSchema,
  updateRiskSourceSchema,
} = require('../schemas/riskControl');

const base = {
  name: '测试风险点',
  level: '三级',
  area: '测试区域',
  measures: '设置警示标识',
};

describe('createRiskSourceSchema 坐标校验', () => {
  test('合法坐标（数字）通过', () => {
    const r = createRiskSourceSchema.safeParse({ ...base, lat: 37.65, lng: 116.81 });
    expect(r.success).toBe(true);
    expect(r.data.lat).toBe(37.65);
    expect(r.data.lng).toBe(116.81);
  });

  test('合法坐标（数字字符串）转换为数字', () => {
    const r = createRiskSourceSchema.safeParse({ ...base, lat: '37.65', lng: '116.81' });
    expect(r.success).toBe(true);
    expect(r.data.lat).toBe(37.65);
  });

  test('0 是合法坐标，不得被当作未定位丢弃', () => {
    const r = createRiskSourceSchema.safeParse({ ...base, lat: 0, lng: 0 });
    expect(r.success).toBe(true);
    expect(r.data.lat).toBe(0);
    expect(r.data.lng).toBe(0);
  });

  test('评估日期空串归一为 null（不向数据库写入空串日期）', () => {
    const r = createRiskSourceSchema.safeParse({ ...base, assessmentDate: '' });
    expect(r.success).toBe(true);
    expect(r.data.assessmentDate).toBeNull();
  });

  test('未提供坐标视为未定位', () => {
    const r = createRiskSourceSchema.safeParse({ ...base });
    expect(r.success).toBe(true);
    expect(r.data.lat ?? null).toBeNull();
  });

  test('纬度越界拒绝', () => {
    const r = createRiskSourceSchema.safeParse({ ...base, lat: 91, lng: 116.8 });
    expect(r.success).toBe(false);
    expect(JSON.stringify(r.error.issues)).toContain('-90');
  });

  test('经度越界拒绝', () => {
    const r = createRiskSourceSchema.safeParse({ ...base, lat: 37.6, lng: -181 });
    expect(r.success).toBe(false);
    expect(JSON.stringify(r.error.issues)).toContain('-180');
  });

  test('空串/非数字拒绝', () => {
    expect(createRiskSourceSchema.safeParse({ ...base, lat: '', lng: 116.8 }).success).toBe(false);
    expect(createRiskSourceSchema.safeParse({ ...base, lat: 'abc', lng: 116.8 }).success).toBe(false);
  });
});

describe('updateRiskSourceSchema 局部更新', () => {
  test('仅补录坐标通过', () => {
    const r = updateRiskSourceSchema.safeParse({ lat: 37.7, lng: 116.9 });
    expect(r.success).toBe(true);
  });

  test('仅补录坐标时同样拒绝越界值', () => {
    expect(updateRiskSourceSchema.safeParse({ lat: -90.1, lng: 116.9 }).success).toBe(false);
    expect(updateRiskSourceSchema.safeParse({ lat: 37.7, lng: 180.1 }).success).toBe(false);
  });

  test('不传坐标的其它字段更新不受影响', () => {
    const r = updateRiskSourceSchema.safeParse({ measures: '更新后的管控措施' });
    expect(r.success).toBe(true);
  });
});
