/**
 * LINE D 风险地图真实数据服务单元测试（不连接真实数据库）。
 *
 * 目标：用模拟 PG 连接验证「真实 SQL / 参数化 / 事务留痕 / 待定位不产生坐标」，
 * 不触碰任何真实库；真实 dev 库验证由交付报告的 HTTP + SQL 证据完成。
 */
jest.mock('../config/db', () => ({
  pool: { query: jest.fn(), connect: jest.fn() },
  isConnected: jest.fn(() => true),
  testConnection: jest.fn(),
}));

const db = require('../config/db');
const service = require('../services/riskMapService');

const rowLocated = {
  id: 11,
  name: '转运站卸料口风险',
  source_id: 'SRC-11',
  level: '一级',
  category: '机械伤害',
  area: '大曹镇',
  responsible_dept: '环卫一股',
  responsible_person: '张三',
  lat: '37.5677537',
  lng: '116.59978399',
  is_deleted: false,
};
const rowUnlocated = {
  id: 12,
  name: '历史风险（无坐标）',
  source_id: 'SRC-12',
  level: '二级',
  category: '车辆伤害',
  area: '保店镇',
  responsible_dept: '环卫二股',
  responsible_person: '李四',
  lat: null,
  lng: null,
  is_deleted: false,
};

beforeEach(() => {
  jest.clearAllMocks();
  db.isConnected.mockReturnValue(true);
});

describe('参数归一与纯参数化 SQL', () => {
  test('兼容别名、分页上限、定位状态与多选类别数组', () => {
    const q = service.parseMapQuery({
      page: '-3',
      pageSize: '99999',
      name: '  卸料  ',
      org: ' 环卫一股 ',
      workArea: '大曹镇',
      person: '张三',
      measureKeyword: '防护',
      category: ['机械伤害', '车辆伤害'],
      locationStatus: 'unlocated',
      sortField: 'name',
      sortOrder: 'desc',
    });
    expect(q.page).toBe(1);
    expect(q.pageSize).toBe(1000);
    expect(q.name).toBe('卸料');
    expect(q.org).toBe('环卫一股');
    expect(q.area).toBe('大曹镇');
    expect(q.responsiblePerson).toBe('张三');
    expect(q.controlMeasure).toBe('防护');
    expect(q.categories).toEqual(['机械伤害', '车辆伤害']);
    expect(q.locationStatus).toBe('unlocated');
    expect(q.sortField).toBe('name');
    expect(q.sortOrder).toBe('desc');
  });

  test('非法定位状态回落 all；未知排序字段不进入 SQL', () => {
    const q = service.parseMapQuery({ locationStatus: 'fake', sortField: 'id; DROP TABLE risk_sources' });
    expect(q.locationStatus).toBe('all');
    expect(q.sortField).toBe(null);
  });

  test('buildWhere 全部值参数化，类别多选使用 ANY，定位条件只引用坐标合法性', () => {
    const f = service.parseMapQuery({
      name: "a'%_",
      category: ['机械伤害', '车辆伤害'],
      locationStatus: 'located',
      org: '环卫一股',
    });
    const { whereSql, params } = service.buildWhere(f);
    expect(whereSql).toContain('is_deleted = false');
    expect(whereSql).toContain('category = ANY($');
    expect(whereSql).toContain(service.LOCATED_SQL);
    expect(whereSql).not.toContain("a'%_");
    expect(params).toContain('环卫一股');
    expect(params).toContain("%a'\\%\\_%");
    expect(params).toContainEqual(['机械伤害', '车辆伤害']);
    expect(params.every((p) => typeof p !== 'function')).toBe(true);
  });

  test('待定位条件为 NOT 合法坐标，NULL 坐标必然命中', () => {
    const { whereSql } = service.buildWhere(service.parseMapQuery({ locationStatus: 'unlocated' }));
    expect(whereSql).toContain(`NOT ${service.LOCATED_SQL}`);
    expect(whereSql).not.toContain('hazards');
  });
});

describe('真实风险点映射：待定位绝不产生坐标', () => {
  test('真实坐标记录标记已定位并返回数值坐标', () => {
    const point = service.formatPoint(rowLocated);
    expect(point.locationStatus).toBe('已定位');
    expect(point.lng).toBe(116.59978399);
    expect(point.lat).toBe(37.5677537);
    expect(point.responsibleDept).toBe('环卫一股');
  });

  test('无坐标/越界坐标记录标记待定位且坐标恒为 null（无替代点）', () => {
    const nullPoint = service.formatPoint(rowUnlocated);
    expect(nullPoint.locationStatus).toBe('待定位');
    expect(nullPoint.lng).toBeNull();
    expect(nullPoint.lat).toBeNull();

    const badPoint = service.formatPoint({ ...rowLocated, lat: 999, lng: 999 });
    expect(badPoint.locationStatus).toBe('待定位');
    expect(badPoint.lng).toBeNull();
    expect(badPoint.lat).toBeNull();
  });
});

describe('getPoints：SQL / 统计 / 分页同源', () => {
  test('只查 risk_sources，返回 summary 与真实记录，不读取 hazards', async () => {
    db.pool.query
      .mockResolvedValueOnce({ rows: [{ total: 2, located: 1, unlocated: 1 }] })
      .mockResolvedValueOnce({ rows: [{ level: '一级', cnt: 1 }, { level: '二级', cnt: 1 }] })
      .mockResolvedValueOnce({ rows: [rowLocated, rowUnlocated] });

    const result = await service.getPoints({ name: '风险', page: 2, pageSize: 1 });
    expect(result.error).toBeUndefined();
    const [aggSql, levelSql, listSql] = db.pool.query.mock.calls.map((c) => c[0]);
    expect(aggSql).toContain('FROM risk_sources');
    expect(aggSql).toContain('COUNT(*) FILTER');
    expect(levelSql).toContain('GROUP BY level');
    expect(listSql).toContain('FROM risk_sources');
    expect(listSql).toContain('LIMIT $');
    expect(listSql).toContain('OFFSET $');
    expect(JSON.stringify([aggSql, levelSql, listSql])).not.toContain('hazards');
    expect(result.payload.summary).toEqual({ total: 2, located: 1, unlocated: 1, byLevel: { 一级: 1, 二级: 1 } });
    expect(result.payload.list.map((p) => p.locationStatus)).toEqual(['已定位', '待定位']);
    expect(result.payload.list[1].lng).toBeNull();
    expect(db.pool.query.mock.calls[2][1]).toEqual(expect.arrayContaining([1, 1]));
  });

  test('数据库不可用时显式失败而不是返回空数据冒充无风险', async () => {
    db.isConnected.mockReturnValue(false);
    const result = await service.getPoints({});
    expect(result.error).toBeDefined();
    expect(result.error.message).toContain('数据库未连接');
    expect(result.payload).toBeUndefined();
    expect(db.pool.query).not.toHaveBeenCalled();
  });
});

describe('getPointDetail：真实详情 + 坐标变更留痕', () => {
  test('详情与审计查询都落到真实表，按 change_type=coordinate 过滤', async () => {
    db.pool.query
      .mockResolvedValueOnce({ rows: [rowUnlocated] })
      .mockResolvedValueOnce({ rows: [{ id: 5, risk_id: 12, version: '1.0', change_type: 'coordinate', change_summary: '现场核查', changed_by: 'operator1', snapshot: {}, created_at: '2026-12-04' }] });

    const result = await service.getPointDetail(12);
    expect(result.error).toBeUndefined();
    const [detailSql, auditSql] = db.pool.query.mock.calls.map((c) => c[0]);
    expect(detailSql).toContain('FROM risk_sources WHERE id = $1');
    expect(auditSql).toContain('FROM risk_versions');
    expect(auditSql).toContain("change_type = 'coordinate'");
    expect(db.pool.query.mock.calls.map((c) => c[1])).toEqual([[12], [12]]);
    expect(result.payload.coordinateHistory[0].changedBy).toBe('operator1');
    expect(result.payload.lng).toBeNull();
  });

  test('记录不存在时返回 notFound', async () => {
    db.pool.query.mockResolvedValueOnce({ rows: [] });
    const result = await service.getPointDetail(999);
    expect(result.error.code).toBe(-2);
    expect(db.pool.query).toHaveBeenCalledTimes(1);
  });
});

describe('saveCoordinates：显式业务入口 + 同事务留痕', () => {
  const valid = {
    lat: 37.5677537,
    lng: 116.59978399,
    changeSummary: '现场核查补录',
    operator: 'dev_operator',
  };

  function mockClient(overrides = {}) {
    const client = {
      query: jest.fn(async (sql) => {
        if (sql === 'BEGIN' || sql === 'COMMIT' || sql === 'ROLLBACK') return { rows: [] };
        if (sql.includes('FOR UPDATE')) return { rows: [{ id: 11, name: '风险', lat: null, lng: null }] };
        if (sql.includes('UPDATE risk_sources')) return { rows: [rowLocated] };
        if (sql.includes('INSERT INTO risk_versions')) return { rows: [{ id: 99 }] };
        return { rows: [] };
      }),
      release: jest.fn(),
    };
    Object.assign(client, overrides);
    db.pool.connect.mockResolvedValue(client);
    return client;
  }

  test.each([
    [{ ...valid, lat: null }, '必须同时为有效数字'],
    [{ ...valid, lat: 91 }, '纬度必须在'],
    [{ ...valid, lng: -181 }, '经度必须在'],
    [{ ...valid, changeSummary: '   ' }, '必须填写坐标来源'],
    [{ ...valid, operator: '' }, '缺少操作人'],
  ])('非法输入在开事务前被拒绝：%p', async (body, message) => {
    const result = await service.saveCoordinates(11, body);
    expect(result.error.message).toContain(message);
    expect(db.pool.connect).not.toHaveBeenCalled();
  });

  test('成功时 UPDATE 与 INSERT 同事务，操作人/原因写入风险版本留痕', async () => {
    const client = mockClient();
    const result = await service.saveCoordinates(11, { ...valid, changedBy: '客户端伪造者' });
    expect(result.error).toBeUndefined();
    const sqls = client.query.mock.calls.map((c) => c[0]);
    expect(sqls[0]).toBe('BEGIN');
    expect(sqls.some((s) => s.includes('FOR UPDATE'))).toBe(true);
    expect(sqls.some((s) => s.includes('UPDATE risk_sources SET lat = $1, lng = $2'))).toBe(true);
    expect(sqls.some((s) => s.includes('INSERT INTO risk_versions'))).toBe(true);
    expect(sqls[sqls.length - 1]).toBe('COMMIT');
    expect(client.query).toHaveBeenCalledWith(
      expect.stringContaining('INSERT INTO risk_versions'),
      [11, '现场核查补录', 'dev_operator', expect.any(String)],
    );
    const insertParams = client.query.mock.calls.find((c) => c[0].includes('INSERT INTO risk_versions'))[1];
    const snapshot = JSON.parse(insertParams[3]);
    expect(snapshot.before).toEqual({ lat: null, lng: null });
    expect(snapshot.after).toEqual({ lat: valid.lat, lng: valid.lng });
    expect(snapshot.operator).toBe('dev_operator');
    expect(snapshot.changeSummary).toBe('现场核查补录');
    expect(JSON.stringify(snapshot)).not.toContain('伪造者');
    expect(client.release).toHaveBeenCalledTimes(1);
  });

  test('INSERT 失败整体回滚，不提交任何坐标变更', async () => {
    const client = mockClient();
    client.query.mockImplementation(async (sql) => {
      if (sql === 'BEGIN') return { rows: [] };
      if (sql.includes('FOR UPDATE')) return { rows: [{ id: 11, name: '风险', lat: null, lng: null }] };
      if (sql.includes('UPDATE risk_sources')) return { rows: [rowLocated] };
      if (sql.includes('INSERT INTO risk_versions')) throw new Error('audit insert failed');
      return { rows: [] };
    });
    const result = await service.saveCoordinates(11, valid);
    expect(result.error).toBeDefined();
    expect(result.error.message).toContain('audit insert failed');
    const sqls = client.query.mock.calls.map((c) => c[0]);
    expect(sqls).toContain('ROLLBACK');
    expect(sqls).not.toContain('COMMIT');
    expect(client.release).toHaveBeenCalledTimes(1);
  });

  test('目标记录不存在时回滚且不写审计', async () => {
    const client = mockClient();
    client.query.mockImplementation(async (sql) => {
      if (sql === 'BEGIN') return { rows: [] };
      if (sql.includes('FOR UPDATE')) return { rows: [] };
      return { rows: [] };
    });
    const result = await service.saveCoordinates(999, valid);
    expect(result.error.code).toBe(-2);
    expect(client.query.mock.calls.some((c) => c[0].includes('INSERT INTO risk_versions'))).toBe(false);
    expect(client.query.mock.calls.map((c) => c[0])).toContain('ROLLBACK');
  });
});
