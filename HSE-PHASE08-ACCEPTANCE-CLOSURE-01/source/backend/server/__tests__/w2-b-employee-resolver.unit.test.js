'use strict';

jest.mock('../config/db', () => ({ pool: { query: jest.fn() } }));
jest.mock('../utils/encryption', () => ({ hashSensitive: jest.fn((v) => `hash:${v}`) }));

const { pool } = require('../config/db');
const resolver = require('../services/employeeResolver');
const { resolveEmployee, verifyExplicitEmployeeId, getVerifiedEmployeeId, requireVerifiedEmployeeId } = resolver;

const row = { employee_id: 10, employee_code: 'E010', name: '张三', org_name: '安全部', org_unit_id: 7, position_name: '驾驶员' };

describe('W2-B01 employeeResolver：client 透传、显式 ID 核验、删除姓名解析', () => {
  beforeEach(() => pool.query.mockReset());

  test('导出契约：移除 resolveEmployeeByName，保留 resolveEmployee/isNameConsistent 并新增核验器与薄封装', () => {
    expect(resolver).not.toHaveProperty('resolveEmployeeByName');
    expect(typeof resolver.resolveEmployee).toBe('function');
    expect(typeof resolver.isNameConsistent).toBe('function');
    expect(typeof verifyExplicitEmployeeId).toBe('function');
    expect(typeof getVerifiedEmployeeId).toBe('function');
    expect(typeof requireVerifiedEmployeeId).toBe('function');
  });

  test('不传 client 时保持 pool.query，employeeId 命中返回原结构', async () => {
    pool.query.mockResolvedValueOnce({ rows: [row] });
    const r = await resolveEmployee({ employeeId: '10' });
    expect(r).toEqual({ employee: row });
    expect(pool.query).toHaveBeenCalledTimes(1);
    expect(pool.query.mock.calls[0][0]).toContain('FROM v_employee_current WHERE employee_id = $1');
    expect(pool.query.mock.calls[0][1]).toEqual([10]);
  });

  test('传入 client 时三键查询全部仅经 client.query，pool.query 0 次；同 ID 合并成功', async () => {
    const client = { query: jest.fn().mockResolvedValue({ rows: [row] }) };
    const r = await resolveEmployee(
      { employeeId: '10', employeeCode: ' E010 ', idCard: 'ID-1' },
      { client }
    );
    expect(r).toEqual({ employee: row });
    expect(client.query).toHaveBeenCalledTimes(3);
    expect(pool.query).not.toHaveBeenCalled();
    expect(client.query.mock.calls[0][1]).toEqual(['E010']);
    expect(client.query.mock.calls[1][1]).toEqual([10]);
    expect(client.query.mock.calls[2][1]).toEqual(['hash:ID-1']);
  });

  test('code+id 跨键冲突返回 id_code_conflict（事务 client）', async () => {
    const client = {
      query: jest.fn()
        .mockResolvedValueOnce({ rows: [{ ...row, employee_id: 11 }] })
        .mockResolvedValueOnce({ rows: [row] }),
    };
    const r = await resolveEmployee({ employeeId: 10, employeeCode: 'E011' }, { client });
    expect(r).toEqual({ reason: 'id_code_conflict' });
    expect(pool.query).not.toHaveBeenCalled();
  });

  test('原 reason 码保持：missing / not_found / multiple / lookup_failed', async () => {
    expect(await resolveEmployee({})).toEqual({ reason: 'missing_employee_id' });
    pool.query.mockResolvedValueOnce({ rows: [] });
    expect(await resolveEmployee({ employeeId: 99 })).toEqual({ reason: 'employee_not_found' });
    pool.query.mockResolvedValueOnce({ rows: [row, { ...row, employee_id: 12 }] });
    expect(await resolveEmployee({ employeeCode: 'DUP' })).toEqual({ reason: 'employee_multiple_candidates' });
    const logger = { error: jest.fn() };
    pool.query.mockRejectedValueOnce(new Error('db down'));
    expect(await resolveEmployee({ employeeId: 10 }, { logger })).toEqual({ reason: 'lookup_failed' });
    expect(logger.error).toHaveBeenCalled();
  });

  test('verifyExplicitEmployeeId 非正整数或缺失返回 invalid_employee_id 且不查库', async () => {
    for (const bad of [undefined, null, '', '  ', 0, -1, 1.5, 'abc', {}, true]) {
      const r = await verifyExplicitEmployeeId({ employeeId: bad });
      expect(r).toEqual({ ok: false, reason: 'invalid_employee_id' });
    }
    expect(pool.query).not.toHaveBeenCalled();
  });

  test('verifyExplicitEmployeeId 使用唯一规范 SQL、client 透传、返回嵌套 employee 字段', async () => {
    const client = { query: jest.fn().mockResolvedValue({ rows: [row] }) };
    const r = await verifyExplicitEmployeeId({ employeeId: '10', client });
    expect(r).toEqual({
      ok: true,
      employee: {
        employee_id: 10,
        employee_code: 'E010',
        name: '张三',
        org_name: '安全部',
        org_unit_id: 7,
        position_name: '驾驶员',
      },
    });
    expect(client.query).toHaveBeenCalledWith(
      'SELECT employee_id, employee_code, name, org_name, org_unit_id, position_name FROM v_employee_current WHERE employee_id = $1 AND employee_deleted = false',
      [10]
    );
    expect(pool.query).not.toHaveBeenCalled();
  });

  test('verifyExplicitEmployeeId 0 行/多行/异常 fail-closed', async () => {
    pool.query.mockResolvedValueOnce({ rows: [] });
    expect(await verifyExplicitEmployeeId({ employeeId: 10 })).toEqual({ ok: false, reason: 'employee_not_found' });
    pool.query.mockResolvedValueOnce({ rows: [row, row] });
    expect(await verifyExplicitEmployeeId({ employeeId: 10 })).toEqual({ ok: false, reason: 'employee_multiple_candidates' });
    const logger = { error: jest.fn() };
    pool.query.mockRejectedValueOnce(new Error('boom'));
    expect(await verifyExplicitEmployeeId({ employeeId: 10, logger })).toEqual({ ok: false, reason: 'lookup_failed' });
    expect(logger.error).toHaveBeenCalled();
  });

  test('薄封装 getVerifiedEmployeeId / requireVerifiedEmployeeId 行为', async () => {
    expect(await getVerifiedEmployeeId(null)).toBeNull();
    expect(await getVerifiedEmployeeId('')).toBeNull();
    pool.query.mockResolvedValueOnce({ rows: [row] });
    expect(await getVerifiedEmployeeId(10)).toBe(10);
    pool.query.mockResolvedValueOnce({ rows: [] });
    expect(await getVerifiedEmployeeId(99)).toBeNull();

    expect(await requireVerifiedEmployeeId(null, null, 'trainerId')).toBeNull();
    pool.query.mockResolvedValueOnce({ rows: [row] });
    expect(await requireVerifiedEmployeeId('10', null, 'trainerId')).toBe(10);
    pool.query.mockResolvedValueOnce({ rows: [] });
    await expect(requireVerifiedEmployeeId(99, null, 'trainerId')).rejects.toMatchObject({
      statusCode: 400,
      code: 'INVALID_EMPLOYEE_ID',
      reason: 'employee_not_found',
      field: 'trainerId',
    });
  });

  test('源码已删除 resolveEmployeeByName 定义', () => {
    const fs = require('fs');
    const path = require('path');
    const src = fs.readFileSync(path.join(__dirname, '..', 'services', 'employeeResolver.js'), 'utf8');
    expect(src).not.toContain('resolveEmployeeByName');
    expect(src).not.toMatch(/BTRIM\(name\)/i);
  });
});