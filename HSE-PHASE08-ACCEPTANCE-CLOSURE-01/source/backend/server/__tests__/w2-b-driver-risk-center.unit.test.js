'use strict';

jest.mock('../config/db', () => ({ pool: { query: jest.fn() } }));

const express = require('express');
const request = require('supertest');
const { pool } = require('../config/db');
const route = require('../routes/hse-driver-risk-center');

const app = express();
app.use(express.json());
app.use('/api/hse/driver-risk-center', route);

describe('W2-B12 驾驶员风险中心：事故仅按 personnel_id 精确关联', () => {
  const sqls = [];

  beforeEach(() => {
    sqls.length = 0;
    pool.query.mockReset();
    pool.query.mockImplementation(async (sql) => {
      sqls.push(sql);
      if (/^\s*SELECT COUNT\(DISTINCT e\.id\) as cnt/.test(sql)) return { rows: [{ cnt: '2' }] };
      if (/^\s*SELECT DISTINCT/.test(sql)) {
        return { rows: [{ employee_id: 101, employee_code: 'E101', name: '张三', gender: '男', org_name: '一部', unit_name: '一队', unit_type: '作业', position_name: '驾驶员', total_score: 90, risk_level: 'low', risk_level_name: '低', color_code: '#0f0', total_demerit_points: 0, demerit_count: 0, accident_count: 1 }] };
      }
      if (/as driver_count/.test(sql)) return { rows: [{ driver_count: '2' }] };
      if (/MAX\(snapshot_date\)/.test(sql)) return { rows: [{ latest_date: null }] };
      if (/FROM risk_level_config rlc/.test(sql)) return { rows: [] };
      if (/demerit_driver_count/.test(sql)) return { rows: [{ demerit_driver_count: 0, demerit_total_count: 0, total_points: 0 }] };
      if (/inspection_driver_count/.test(sql)) return { rows: [{ inspection_driver_count: 0, inspection_total_count: 0, failed_count: 0 }] };
      if (/trained_driver_count/.test(sql)) return { rows: [{ trained_driver_count: 0, avg_compliance_rate: 0 }] };
      if (/accident_driver_count/.test(sql)) return { rows: [{ accident_driver_count: 2, accident_total_count: 3, responsible_count: 2, responsibility_ratio: 2 }] };
      if (/SELECT a\.level/.test(sql)) return { rows: [{ level: '一般', count: '3' }] };
      if (/DATE_TRUNC/.test(sql)) return { rows: [{ year: '2026-01-01', count: '3' }] };
      if (/responsible_count/.test(sql)) return { rows: [] };
      return { rows: [] };
    });
  });

  test('overview 200，事故统计 SQL 不含 involved_person 且含 personnel_id', async () => {
    const res = await request(app).get('/api/hse/driver-risk-center/overview');
    expect(res.status).toBe(200);
    expect(res.body.code).toBe(0);
    const accidentSql = sqls.find((s) => s.includes('accident_driver_count'));
    expect(accidentSql).toContain('a.personnel_id IN (');
    expect(accidentSql).not.toContain('involved_person');
  });

  test('drivers 200，LATERAL 事故计数按 a.personnel_id = e.id，不含姓名/::bigint', async () => {
    const res = await request(app).get('/api/hse/driver-risk-center/drivers');
    expect(res.status).toBe(200);
    expect(res.body.data.total).toBe(2);
    const listSql = sqls.find((s) => s.includes('a_c.accident_count'));
    expect(listSql).toContain('AND a.personnel_id = e.id');
    expect(listSql).not.toContain('involved_person');
    expect(listSql).not.toContain('::bigint');
  });

  test('accident/statistics 200，4 条事故 SQL 全部仅 personnel_id', async () => {
    const res = await request(app).get('/api/hse/driver-risk-center/accident/statistics');
    expect(res.status).toBe(200);
    expect(res.body.data.overall.accidentTotalCount).toBe(3);
    const accidentSqls = sqls.filter((s) => /FROM accidents a/.test(s));
    expect(accidentSqls.length).toBe(4);
    for (const s of accidentSqls) {
      expect(s).not.toContain('involved_person');
      expect(s).toContain('personnel_id');
      expect(s).toContain('a.is_deleted = false');
    }
  });

  test('源码静态检查：involved_person 零引用', () => {
    const fs = require('fs');
    const path = require('path');
    const src = fs.readFileSync(path.join(__dirname, '..', 'routes', 'hse-driver-risk-center.js'), 'utf8');
    expect(src).not.toContain('involved_person');
  });
});