'use strict';

/**
 * W4：检查隐患 → 统一隐患管理桥接服务测试（mock pool，不连库）
 *
 * 覆盖：
 *  - 迁移列存在 / 不存在两种关联模式；
 *  - 幂等：已关联不重复创建；
 *  - 缺归属单位拒绝；
 *  - hazardService 状态机拒绝时原样透出，不伪造成功；
 *  - 关联过程只写关联列，不写 hazards.status；
 *  - 隐患管理追溯来源检查记录。
 */

const MODE = { columns: false, existing: null, hazardRecord: null };

const calls = [];

// FINAL-FIX-02：可配置的 advisory lock 连接行为
const LOCK = { acquire: 'ok', unlock: 'ok' };
let lockClients = [];

function makeLockClient() {
  const client = {
    query: jest.fn(async (sql) => {
      const s = String(sql);
      if (/pg_try_advisory_lock/.test(s)) {
        if (LOCK.acquire === 'throw') throw new Error('acquire advisory lock failed');
        return { rows: [{ locked: LOCK.acquire !== 'not-locked' }] };
      }
      if (/pg_advisory_unlock/.test(s)) {
        if (LOCK.unlock === 'throw') throw new Error('release advisory lock failed');
        return { rows: [{ unlocked: LOCK.unlock !== 'not-unlocked' }] };
      }
      return { rows: [] };
    }),
    release: jest.fn(),
  };
  lockClients.push(client);
  return client;
}

function makePool() {
  return {
    query: jest.fn(async (sql, params) => {
      calls.push({ sql: String(sql).replace(/\s+/g, ' ').trim(), params });
      const s = String(sql);
      if (/information_schema\.columns/.test(s)) {
        return { rows: MODE.columns ? [{ column_name: 'hazard_record_id' }, { column_name: 'inspection_record_id' }] : [] };
      }
      if (/FROM hazard_record hr/.test(s) && /WHERE hr\.id = \$1/.test(s)) {
        return { rows: MODE.hazardRecord ? [MODE.hazardRecord] : [] };
      }
      if (/FROM hazards\s+WHERE is_deleted = false AND hazard_source = \$1/.test(s.replace(/\s+/g, ' '))) {
        return { rows: MODE.existing ? [MODE.existing] : [] };
      }
      if (/FROM hazards\s+WHERE is_deleted = false\s+AND \(hazard_record_id = \$1 OR inspection_record_id = \$2\)/.test(s.replace(/\s+/g, ' '))) {
        return { rows: MODE.existing ? [MODE.existing] : [] };
      }
      if (/UPDATE hazards\s+SET hazard_record_id/.test(s)) {
        return { rows: [] };
      }
      if (/SELECT id, hazard_source, no, status(?:, responsible_dept_id)? FROM hazards WHERE id = \$1/.test(s.replace(/\s+/g, ' '))) {
        return { rows: [{ id: params[0], hazard_source: 'inspection_record:88', no: 1, status: 'discovered' }] };
      }
      if (/FROM hazard_record hr\s+LEFT JOIN inspection_record ir ON ir\.id = hr\.record_id\s+WHERE hr\.record_id = \$1/.test(s.replace(/\s+/g, ' '))) {
        return { rows: [{ hazard_record_id: 9, hazard_code: 'HR-9', hazard_record_status: 'open', record_id: 88, item_name: '灭火器检查' }] };
      }
      return { rows: [] };
    }),
    // FINAL-FIX-01/02：并发互斥使用 advisory lock（会话级）
    connect: jest.fn(async () => makeLockClient()),
  };
}

const hazardCreate = jest.fn();

function loadService({ columns, existing = null, hazardRecord = null, lock = {} } = {}) {
  MODE.columns = Boolean(columns);
  MODE.existing = existing;
  MODE.hazardRecord = hazardRecord;
  LOCK.acquire = lock.acquire || 'ok';
  LOCK.unlock = lock.unlock || 'ok';
  lockClients = [];
  calls.length = 0;
  jest.resetModules();
  jest.doMock('../config/db', () => ({ pool: makePool(), isConnected: () => true }));
  jest.doMock('../services/hazardService', () => ({ create: hazardCreate }));
  jest.doMock('../routes/audit', () => ({ auditLog: jest.fn().mockResolvedValue() }));
  return require('../services/inspectionHazardBridgeService');
}

const HR = {
  id: 9,
  hazard_code: 'HR-9',
  record_id: 88,
  department_id: 12,
  employee_id: 101,
  responsible_id: 202,
  hazard_level: 'high',
  hazard_category: 'fire',
  hazard_type: 'fire',
  description: '灭火器过期',
  hazard_title: '',
  hazard_description: '',
  location: '一号楼',
  corrective_actions: [{ content: '更换灭火器' }],
  deadline_date: '2026-12-20',
};

const req = { user: { id: 1, username: 'hse_manager' }, ip: '127.0.0.1' };

beforeEach(() => {
  hazardCreate.mockReset();
});

describe('W4 检查隐患统一管理桥接', () => {
  test('无迁移列时使用 hazard_source 持久标记关联，且不写 status', async () => {
    const svc = loadService({ columns: false, hazardRecord: HR });
    hazardCreate.mockResolvedValue({ __t: 'json', payload: { id: 555, no: 900, status: 'discovered' } });

    const res = await svc.linkFormalHazard(9, req);

    expect(res.ok).toBe(true);
    expect(res.alreadyLinked).toBe(false);
    expect(hazardCreate).toHaveBeenCalledTimes(1);
    const payload = hazardCreate.mock.calls[0][0];
    expect(payload.responsibleDeptId).toBe(12);
    expect(payload.hazardSource).toBe('inspection_record:88');
    // 只建立关联，不得出现 UPDATE hazards SET ... status
    const updates = calls.filter((c) => /UPDATE hazards/i.test(c.sql));
    expect(updates).toHaveLength(0);
  });

  test('已关联时幂等返回，不重复调用 hazardService.create', async () => {
    const svc = loadService({
      columns: false,
      hazardRecord: HR,
      existing: { id: 700, no: 901, status: 'processing', review_result: null },
    });

    const res = await svc.linkFormalHazard(9, req);

    expect(res.ok).toBe(true);
    expect(res.alreadyLinked).toBe(true);
    expect(res.data.formalHazard.id).toBe(700);
    expect(hazardCreate).not.toHaveBeenCalled();
  });

  test('迁移列存在时通过 create options 在同一事务写关联列，且绝不写 hazards.status', async () => {
    const svc = loadService({ columns: true, hazardRecord: HR });
    hazardCreate.mockResolvedValue({ __t: 'json', payload: { id: 556, no: 902, status: 'discovered' } });

    const res = await svc.linkFormalHazard(9, req);

    expect(res.ok).toBe(true);
    expect(hazardCreate).toHaveBeenCalledTimes(1);
    expect(hazardCreate.mock.calls[0][2]).toEqual({ hazardRecordId: HR.id, inspectionRecordId: HR.record_id });
    // FIX06-ACCEPTANCE-02：关联列由 hazardService.create 事务内写入，不再做 create 后事务外 UPDATE hazards
    const updates = calls.filter((c) => /UPDATE hazards/i.test(c.sql));
    expect(updates).toHaveLength(0);
  });

  test('缺归属单位的检查隐患拒绝同步（fail-closed）', async () => {
    const svc = loadService({ columns: false, hazardRecord: { ...HR, department_id: null } });

    const res = await svc.linkFormalHazard(9, req);

    expect(res.ok).toBe(false);
    expect(res.httpStatus).toBe(409);
    expect(hazardCreate).not.toHaveBeenCalled();
  });

  test('正式状态机拒绝时原样透出，不伪造成功', async () => {
    const svc = loadService({ columns: false, hazardRecord: HR });
    hazardCreate.mockResolvedValue({ __t: 'json', error: { code: -3, message: '创建接口不得指定状态或复查字段' } });

    const res = await svc.linkFormalHazard(9, req);

    expect(res.ok).toBe(false);
    expect(res.code).toBe(-3);
    expect(res.httpStatus).toBe(409);
  });

  test('隐患管理可追溯来源检查记录（marker 模式）', async () => {
    const svc = loadService({ columns: false });
    const res = await svc.getInspectionSource(555);
    expect(res.ok).toBe(true);
    expect(res.data.linked).toBe(true);
    expect(res.data.recordId).toBe(88);
    expect(res.data.hazardRecord.hazardCode).toBe('HR-9');
  });

  test('查询同步状态返回 linkMode 与正式隐患摘要', async () => {
    const svc = loadService({
      columns: false,
      hazardRecord: HR,
      existing: { id: 700, no: 901, status: 'pending_review', review_result: null },
    });
    const res = await svc.getFormalHazard(9);
    expect(res.ok).toBe(true);
    expect(res.data.linked).toBe(true);
    expect(res.data.linkMode).toBe('hazard_source_marker');
    expect(res.data.formalHazard.status).toBe('pending_review');
  });
});

describe('FINAL-FIX-02 advisory lock 异常释放与连接池安全', () => {
  test('解锁成功：连接正常回池（release 不带错误参数）', async () => {
    const svc = loadService({ hazardRecord: HR });
    hazardCreate.mockResolvedValue({ __t: 'json', payload: { id: 601, no: 1001, status: 'discovered' } });

    const res = await svc.linkFormalHazard(9, req);

    expect(res.ok).toBe(true);
    expect(lockClients).toHaveLength(1);
    const client = lockClients[0];
    expect(client.query.mock.calls.filter(([sql]) => /pg_advisory_unlock/.test(String(sql)))).toHaveLength(1);
    expect(client.release).toHaveBeenCalledTimes(1);
    expect(client.release.mock.calls[0]).toHaveLength(0);
  });

  test('业务回调抛错：仍尝试解锁并正常回池，再把异常向上抛出', async () => {
    const svc = loadService({ hazardRecord: HR });
    hazardCreate.mockRejectedValue(new Error('create exploded'));

    await expect(svc.linkFormalHazard(9, req)).rejects.toThrow('create exploded');

    const client = lockClients[0];
    expect(client.query.mock.calls.filter(([sql]) => /pg_advisory_unlock/.test(String(sql)))).toHaveLength(1);
    expect(client.release).toHaveBeenCalledTimes(1);
    expect(client.release.mock.calls[0]).toHaveLength(0);
  });

  test('解锁 SQL 抛错：连接以 release(Error) 销毁，不回收到连接池', async () => {
    const svc = loadService({ hazardRecord: HR, lock: { unlock: 'throw' } });
    hazardCreate.mockResolvedValue({ __t: 'json', payload: { id: 602, no: 1002, status: 'discovered' } });

    const res = await svc.linkFormalHazard(9, req);

    expect(res.ok).toBe(true);
    const client = lockClients[0];
    expect(client.release).toHaveBeenCalledTimes(1);
    const arg = client.release.mock.calls[0][0];
    expect(arg).toBeInstanceOf(Error);
    expect(arg.message).toMatch(/advisory lock/i);
  });

  test('解锁返回非 true：视为未释放，连接被销毁', async () => {
    const svc = loadService({ hazardRecord: HR, lock: { unlock: 'not-unlocked' } });
    hazardCreate.mockResolvedValue({ __t: 'json', payload: { id: 603, no: 1003, status: 'discovered' } });

    const res = await svc.linkFormalHazard(9, req);

    expect(res.ok).toBe(true);
    const client = lockClients[0];
    expect(client.release).toHaveBeenCalledTimes(1);
    expect(client.release.mock.calls[0][0]).toBeInstanceOf(Error);
  });

  test('获取锁 SQL 抛错：异常连接被销毁，请求返回 503 且不创建隐患', async () => {
    const svc = loadService({ hazardRecord: HR, lock: { acquire: 'throw' } });

    const res = await svc.linkFormalHazard(9, req);

    expect(res.ok).toBe(false);
    expect(res.httpStatus).toBe(503);
    expect(hazardCreate).not.toHaveBeenCalled();
    const client = lockClients[0];
    expect(client.release).toHaveBeenCalledTimes(1);
    expect(client.release.mock.calls[0][0]).toBeInstanceOf(Error);
  });

  test('连接释放后，对同一检查隐患再次请求仍能获取新的锁连接', async () => {
    const svc = loadService({ hazardRecord: HR });
    hazardCreate
      .mockResolvedValueOnce({ __t: 'json', payload: { id: 604, no: 1004, status: 'discovered' } })
      .mockResolvedValueOnce({ __t: 'json', payload: { id: 605, no: 1005, status: 'discovered' } });

    const first = await svc.linkFormalHazard(9, req);
    const second = await svc.linkFormalHazard(9, req);

    expect(first.ok).toBe(true);
    expect(second.ok).toBe(true);
    expect(lockClients).toHaveLength(2);
    for (const client of lockClients) {
      expect(client.query.mock.calls.filter(([sql]) => /pg_try_advisory_lock/.test(String(sql)))).toHaveLength(1);
      expect(client.query.mock.calls.filter(([sql]) => /pg_advisory_unlock/.test(String(sql)))).toHaveLength(1);
      expect(client.release).toHaveBeenCalledTimes(1);
      expect(client.release.mock.calls[0]).toHaveLength(0);
    }
    expect(hazardCreate).toHaveBeenCalledTimes(2);
  });

  test('解锁失败销毁连接后，后续请求使用新连接即时获锁，不永久等待', async () => {
    const svc = loadService({ hazardRecord: HR, lock: { unlock: 'throw' } });
    hazardCreate
      .mockResolvedValueOnce({ __t: 'json', payload: { id: 606, no: 1006, status: 'discovered' } })
      .mockResolvedValueOnce({ __t: 'json', payload: { id: 607, no: 1007, status: 'discovered' } });

    const first = await svc.linkFormalHazard(9, req);
    expect(first.ok).toBe(true);
    expect(lockClients[0].release.mock.calls[0][0]).toBeInstanceOf(Error);

    // 新会话连接：立即拿到同一把锁并完成同步（不依赖已销毁连接释放锁）
    const second = await svc.linkFormalHazard(9, req);
    expect(second.ok).toBe(true);
    expect(lockClients).toHaveLength(2);
    expect(lockClients[1].query.mock.calls.filter(([sql]) => /pg_try_advisory_lock/.test(String(sql)))).toHaveLength(1);
  });
});
