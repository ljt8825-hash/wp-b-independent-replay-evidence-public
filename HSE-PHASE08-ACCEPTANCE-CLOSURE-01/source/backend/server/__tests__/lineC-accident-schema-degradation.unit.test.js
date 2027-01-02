/**
 * LINE C — 事故表缺列时的列能力降级单元测试
 *
 * 背景：dev 库 accidents 表存在，但 investigator / investigation_process 以及
 * accident_rectifications 的 implement_note / submitted_at / verified_by /
 * verify_note / verified_at 尚未迁移（E 线基线实测 503 SCHEMA_NOT_READY）。
 * 修复原则：表缺失仍显式 503；列缺失时按可用列真实持久化，不伪造历史结论。
 *
 * 本测试只覆盖纯函数层（编解码与格式化回退），真实读写链路由 E 线 HTTP E2E 覆盖。
 */
const {
  encodeImplementRemark,
  decodeImplementRemark,
  encodeVerificationResult,
  decodeVerificationResult,
  formatRectification,
  formatRow,
  computeInvestigationStatus,
} = require('../services/accidentService');

describe('LINE C · 整改实施情况缺列编码', () => {
  test('无原 remark 时写入标记并可解码', () => {
    const encoded = encodeImplementRemark(null, '已更换刹车片');
    expect(encoded).toContain('[LINE-C-IMPLEMENT]');
    const decoded = decodeImplementRemark(encoded);
    expect(decoded.note).toBe('已更换刹车片');
    expect(typeof decoded.at).toBe('string');
    expect(Number.isNaN(Date.parse(decoded.at))).toBe(false);
  });

  test('保留原 remark 并追加标记，解码取最后一条', () => {
    const encoded = encodeImplementRemark('原有备注', '第二次实施');
    expect(encoded.startsWith('原有备注\n')).toBe(true);
    expect(decodeImplementRemark(encoded).note).toBe('第二次实施');
  });

  test('普通备注不会被误判为标记', () => {
    expect(decodeImplementRemark('普通备注')).toBeNull();
    expect(decodeImplementRemark('')).toBeNull();
    expect(decodeImplementRemark(null)).toBeNull();
  });

  test('损坏的标记行被忽略而不是抛错', () => {
    expect(decodeImplementRemark('[LINE-C-IMPLEMENT]{bad-json')).toBeNull();
  });
});

describe('LINE C · 整改验证结果缺列编码', () => {
  test('验证结果可往返解码', () => {
    const encoded = encodeVerificationResult({ verifiedBy: 'admin', note: '现场复核通过', result: 'pass' });
    const decoded = decodeVerificationResult(encoded);
    expect(decoded.verifiedBy).toBe('admin');
    expect(decoded.note).toBe('现场复核通过');
    expect(decoded.result).toBe('pass');
    expect(typeof decoded.at).toBe('string');
  });

  test('非本模块写入的 verify_result 原样保留语义', () => {
    expect(decodeVerificationResult('历史人工结论')).toBeNull();
    expect(decodeVerificationResult(null)).toBeNull();
  });
});

describe('LINE C · formatRectification 缺列回退', () => {
  test('缺 implement_note/submitted_at 时从 remark 标记解码', () => {
    const remark = encodeImplementRemark(null, '已完成整改');
    const row = {
      id: 1, accident_id: 9, measure: '更换部件', responsible_team: '责任单位',
      responsible_person: '张三', deadline: '2026-12-30', status: '待验证', remark,
    };
    const out = formatRectification(row);
    expect(out.implementNote).toBe('已完成整改');
    expect(out.submittedAt).toBe(decodeImplementRemark(remark).at);
  });

  test('缺 verified_by/verify_note/verified_at 时从 verify_result 标记解码', () => {
    const verifyResult = encodeVerificationResult({ verifiedBy: 'hse_manager', note: '通过', result: 'pass' });
    const row = {
      id: 2, accident_id: 9, measure: '更换部件', status: '已通过', verify_result: verifyResult,
    };
    const out = formatRectification(row);
    expect(out.verifiedBy).toBe('hse_manager');
    expect(out.verifyNote).toBe('通过');
    expect(out.verifiedAt).toBe(decodeVerificationResult(verifyResult).at);
  });

  test('真实列存在时优先使用真实列，不被标记覆盖', () => {
    const row = {
      id: 3, accident_id: 9, measure: '更换部件', status: '已通过',
      implement_note: '真实实施列', submitted_at: '2026-12-01T00:00:00.000Z',
      verified_by: '真实验证人', verify_note: '真实结论', verified_at: '2026-12-02T00:00:00.000Z',
      remark: encodeImplementRemark(null, '旧标记'), verify_result: encodeVerificationResult({ verifiedBy: '旧人' }),
    };
    const out = formatRectification(row);
    expect(out.implementNote).toBe('真实实施列');
    expect(out.verifiedBy).toBe('真实验证人');
    expect(out.verifyNote).toBe('真实结论');
    expect(out.submittedAt).toBe('2026-12-01T00:00:00.000Z');
  });
});

describe('LINE C · 缺列时详情仍可安全格式化', () => {
  test('accidents 行没有 investigator/investigation_process 时不抛错且调查状态为 missing', () => {
    const out = formatRow({ id: 1, status: 'processing', accident_date: '2026-12-04' });
    expect(out.investigator).toBe('');
    expect(out.investigationProcess).toBe('');
    expect(out.investigationStatus).toBe('missing');
    expect(computeInvestigationStatus({}).status).toBe('missing');
  });
});
