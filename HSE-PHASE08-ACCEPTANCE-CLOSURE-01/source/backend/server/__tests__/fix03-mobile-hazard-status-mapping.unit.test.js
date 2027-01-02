'use strict';

/**
 * FIX03 P0 regression: PostgreSQL canonical hazard statuses must map to the
 * legacy display vocabulary used by existing mini-program pages. Before this
 * fix, a PC-closed hazard was still rendered by the mini-program as “待整改”.
 */
const { mapHazardRowToMobileItem } = require('../services/mobileV1OpsService');

function row(overrides = {}) {
  return {
    id: 10,
    no: 'HZ-10',
    description: '合成隐患',
    status: 'discovered',
    submitter_name: '测试员工',
    submitter_dept: '安环部',
    hazard_date: '2027-01-01',
    created_at: '2027-01-01T00:00:00Z',
    rectified_at: null,
    reviewed_at: null,
    verify_date: null,
    deadline: null,
    reject_count: 0,
    ...overrides,
  };
}

describe('FIX03 mobile hazard canonical status mapping', () => {
  test.each([
    ['discovered', '待整改', 'discovered'],
    ['processing', '待整改', 'processing'],
    ['pending_review', '待验收', 'pending_review'],
    ['closed', '已闭环', 'closed'],
    // legacy values remain readable and are normalized deterministically
    ['待验收', '待验收', 'pending_review'],
    ['已闭环', '已闭环', 'closed'],
    ['待处理', '待整改', 'discovered'],
  ])('DB status %s -> mobile %s (canonical %s)', (dbStatus, mobileStatus, canonical) => {
    const item = mapHazardRowToMobileItem(row({ status: dbStatus }));
    expect(item.status).toBe(mobileStatus);
    expect(item.canonicalStatus).toBe(canonical);
  });

  test('PC-closed hazard returns 已闭环 and closedAt for mini-program detail', () => {
    const item = mapHazardRowToMobileItem(row({
      status: 'closed',
      reviewed_at: '2027-01-01T10:00:00Z',
      verify_date: '2027-01-01',
      review_result: 'pass',
    }));
    expect(item.status).toBe('已闭环');
    expect(item.closedAt).toBe('2027-01-01T10:00:00Z');
    expect(item.overdue).toBe(false);
  });

  test('overdue only applies to open canonical states with a past deadline', () => {
    const past = '2020-01-01';
    expect(mapHazardRowToMobileItem(row({ status: 'processing', deadline: past })).overdue).toBe(true);
    expect(mapHazardRowToMobileItem(row({ status: 'discovered', deadline: past })).overdue).toBe(true);
    expect(mapHazardRowToMobileItem(row({ status: 'pending_review', deadline: past })).overdue).toBe(false);
    expect(mapHazardRowToMobileItem(row({ status: 'closed', deadline: past })).overdue).toBe(false);
  });
});
