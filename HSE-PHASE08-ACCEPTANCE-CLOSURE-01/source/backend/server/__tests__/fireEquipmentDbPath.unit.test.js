/**
 * 单元测试：消防设施 DB 化（C 线）
 *
 * 基线缺陷：siteMgmtService 的 fireEquipment* 五个函数是纯内存桩：
 *   - 不论数据库是否可用都只读写 memoryStores，/site/fire-facility 永远空表；
 *   - 新增/修改/删除只改进程内存，刷新或重启即丢失；
 *   - 响应固定「查询成功(内存模式)」，把「表为空」伪装成「无数据」。
 *
 * 修复后：有连接时读写 public.fire_equipment；字段按现有 11 列映射，
 * 缺失列（model/installDate/expiryDate/nextCheckDate/phone）显式登记为 schemaGaps。
 * 本测试不连数据库：pool / isConnected 全部 mock。
 */
jest.mock('../config/db', () => ({
  __esModule: true,
  pool: { query: jest.fn(), connect: jest.fn() },
  isConnected: jest.fn(() => true),
  testConnection: jest.fn(),
}));
jest.mock('../routes/audit', () => ({ auditLog: jest.fn().mockResolvedValue(undefined) }));

const { pool, isConnected } = require('../config/db');
const service = require('../services/siteMgmtService');

const { FIRE_EQUIPMENT_SCHEMA_GAPS, mapFireEquipmentRow } = service.__fireEquipment;

beforeEach(() => {
  jest.clearAllMocks();
  isConnected.mockReturnValue(true);
});

describe('字段映射', () => {
  it('按现有列映射到前端契约', () => {
    const row = {
      id: 7,
      no: '办公楼-301',
      equipment_type: '灭火器',
      location: '办公楼三层',
      quantity: 2,
      check_date: '2026-11-01',
      checker: '张伟',
      status: '正常',
      remark: '压力正常',
      created_at: '2026-11-01T00:00:00.000Z',
      updated_at: '2026-11-02T00:00:00.000Z',
    };
    const m = mapFireEquipmentRow(row);
    expect(m).toMatchObject({
      id: 7,
      name: '办公楼-301',
      type: '灭火器',
      location: '办公楼三层',
      quantity: 2,
      lastCheckDate: '2026-11-01',
      manager: '张伟',
      status: '正常',
    });
  });

  it('缺列字段一律返回空值，不伪造业务值', () => {
    const m = mapFireEquipmentRow({ id: 1 });
    expect(m.model).toBe('');
    expect(m.installDate).toBeNull();
    expect(m.expiryDate).toBeNull();
    expect(m.nextCheckDate).toBeNull();
    expect(m.phone).toBe('');
  });

  it('schemaGaps 与缺列字段一一对应', () => {
    expect(FIRE_EQUIPMENT_SCHEMA_GAPS).toEqual([
      'model',
      'installDate',
      'expiryDate',
      'nextCheckDate',
      'phone',
    ]);
    const m = mapFireEquipmentRow({ id: 1 });
    for (const k of FIRE_EQUIPMENT_SCHEMA_GAPS) {
      expect([null, '']).toContain(m[k]);
    }
  });

  it('Date 型 check_date 归一为 YYYY-MM-DD', () => {
    const m = mapFireEquipmentRow({ id: 1, check_date: new Date('2026-03-05T08:00:00Z') });
    expect(m.lastCheckDate).toMatch(/^\d{4}-\d{2}-\d{2}$/);
  });
});

describe('创建（DB 路径）', () => {
  it('名称为空时拒绝，不写库', async () => {
    const r = await service.fireEquipmentCreate({ name: '   ' }, {});
    expect(r.error.code).toBe(-1);
    expect(pool.query).not.toHaveBeenCalled();
  });

  it('合法入参写入 fire_equipment 并回读映射结果', async () => {
    pool.query.mockResolvedValue({
      rows: [{ id: 11, no: '测试设施', equipment_type: '灭火器', location: '门卫', quantity: 1, check_date: '2026-12-03', checker: '李强', status: '正常', remark: '' }],
    });
    const r = await service.fireEquipmentCreate(
      { name: '测试设施', type: '灭火器', location: '门卫', quantity: 1, lastCheckDate: '2026-12-03', manager: '李强' },
      {},
    );
    expect(r.payload).toMatchObject({ id: 11, name: '测试设施', type: '灭火器', manager: '李强' });
    const sql = pool.query.mock.calls[0][0];
    expect(sql).toMatch(/INSERT INTO fire_equipment/i);
  });
});

describe('列表（DB 路径）', () => {
  it('按数据库分页查询，返回真实 total', async () => {
    pool.query
      .mockResolvedValueOnce({ rows: [{ total: 3 }] })
      .mockResolvedValueOnce({ rows: [{ id: 1, no: 'A' }, { id: 2, no: 'B' }] });
    const r = await service.fireEquipmentList({ page: 1, pageSize: 2 });
    expect(r.__t).toBe('list');
    expect(r.total).toBe(3);
    expect(r.list).toHaveLength(2);
    expect(r.message).toBe('查询成功');
    expect(pool.query.mock.calls[0][0]).toMatch(/FROM fire_equipment/);
  });

  it('keyword 过滤参数化，不拼接原始字符串', async () => {
    pool.query
      .mockResolvedValueOnce({ rows: [{ total: 0 }] })
      .mockResolvedValueOnce({ rows: [] });
    await service.fireEquipmentList({ keyword: "x'; DROP TABLE fire_equipment; --" });
    const [sql, params] = pool.query.mock.calls[0];
    expect(sql).toContain('ILIKE');
    expect(params[0]).toBe("%x'; DROP TABLE fire_equipment; --%");
  });
});

describe('删除（DB 路径）', () => {
  it('表无 is_deleted 列 → 物理删除并返回成功', async () => {
    pool.query.mockResolvedValue({ rows: [{ id: 5 }] });
    const r = await service.fireEquipmentDelete(5, {});
    expect(r.message).toBe('删除成功');
    expect(pool.query.mock.calls[0][0]).toMatch(/DELETE FROM fire_equipment/i);
  });

  it('记录不存在时返回 -2', async () => {
    pool.query.mockResolvedValue({ rows: [] });
    const r = await service.fireEquipmentDelete(999, {});
    expect(r.error.code).toBe(-2);
  });
});

describe('降级模式（DB 不可用）', () => {
  it('isConnected=false 时仍走内存，且消息明确标注内存模式', async () => {
    isConnected.mockReturnValue(false);
    const r = await service.fireEquipmentList({ page: 1, pageSize: 10 });
    expect(r.__t).toBe('list');
    expect(r.message).toContain('内存模式');
    expect(pool.query).not.toHaveBeenCalled();
  });
});
