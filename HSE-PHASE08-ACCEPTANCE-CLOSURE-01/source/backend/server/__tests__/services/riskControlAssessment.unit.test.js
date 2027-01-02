/**
 * 风险等级判定规则单元测试（F线 HSE-DESKTOP-RISK-MAP-IMPLEMENTATION-01）
 *
 * 被测对象：services/riskControlService.js 导出的纯函数（不连库）：
 *  - judgeAssessmentLevel(method, score)：LEC / LS 阈值 → 风险等级
 *  - calcAssessmentScore(method, body)：因子校验 + 得分计算
 *  - ASSESSMENT_SCALES：LEC（D=L×E×C）/ LS（R=L×S）量表定义
 *
 * 规则出处：riskControlService.js 顶层 ASSESSMENT_SCALES（LEC ≥160 一级 / ≥70 二级 /
 * ≥20 三级 / 其余四级；LS ≥20 一级 / ≥15 二级 / ≥10 三级 / 其余四级）。
 */
const {
  ASSESSMENT_SCALES,
  judgeAssessmentLevel,
  calcAssessmentScore,
} = require('../../services/riskControlService');

describe('riskControlService 风险等级判定规则（F线单元测试）', () => {
  describe('ASSESSMENT_SCALES 量表定义', () => {
    test('同时定义 LEC 与 LS 两套量表', () => {
      expect(Object.keys(ASSESSMENT_SCALES).sort()).toEqual(['LEC', 'LS']);
    });

    test('LEC 公式为 D = L × E × C，含 3 个因子与 4 个等级阈值', () => {
      const lec = ASSESSMENT_SCALES.LEC;
      expect(lec.formula).toBe('D = L × E × C');
      expect(lec.factors.map((f) => f.code)).toEqual(['l', 'e', 'c']);
      expect(lec.thresholds).toHaveLength(4);
      // min 降序
      const mins = lec.thresholds.map((t) => t.min);
      for (let i = 1; i < mins.length; i++) {
        expect(mins[i - 1]).toBeGreaterThan(mins[i]);
      }
      expect(lec.thresholds.map((t) => t.level)).toEqual(['一级', '二级', '三级', '四级']);
    });

    test('LS 公式为 R = L × S，含 2 个因子与 4 个等级阈值', () => {
      const ls = ASSESSMENT_SCALES.LS;
      expect(ls.formula).toBe('R = L × S');
      expect(ls.factors.map((f) => f.code)).toEqual(['l', 's']);
      expect(ls.thresholds).toHaveLength(4);
      expect(ls.thresholds.map((t) => t.level)).toEqual(['一级', '二级', '三级', '四级']);
    });
  });

  describe('judgeAssessmentLevel（LEC 阈值）', () => {
    test.each([
      [160, '一级'],
      [70, '二级'],
      [20, '三级'],
      [0, '四级'],
    ])('LEC score=%s → %s', (score, expected) => {
      const hit = judgeAssessmentLevel('LEC', score);
      expect(hit).not.toBeNull();
      expect(hit.level).toBe(expected);
    });

    test.each([
      [159.9, '二级'],
      [69.9, '三级'],
      [19.9, '四级'],
    ])('LEC 边界 score=%s → %s（不跨阈值）', (score, expected) => {
      expect(judgeAssessmentLevel('LEC', score).level).toBe(expected);
    });

    test('LEC 风险点实例：D=42 → 三级（dev 库 id=168 assessmentScore=42.00）', () => {
      expect(judgeAssessmentLevel('LEC', 42).level).toBe('三级');
    });
  });

  describe('judgeAssessmentLevel（LS 阈值）', () => {
    test.each([
      [20, '一级'],
      [15, '二级'],
      [10, '三级'],
      [1, '四级'],
    ])('LS score=%s → %s', (score, expected) => {
      expect(judgeAssessmentLevel('LS', score).level).toBe(expected);
    });

    test('LS 边界 14.9 → 三级', () => {
      expect(judgeAssessmentLevel('LS', 14.9).level).toBe('三级');
    });
  });

  describe('judgeAssessmentLevel（非法输入）', () => {
    test('未知方法返回 null', () => {
      expect(judgeAssessmentLevel('XYZ', 100)).toBeNull();
    });

    test('非有限分数返回 null', () => {
      expect(judgeAssessmentLevel('LEC', NaN)).toBeNull();
      expect(judgeAssessmentLevel('LEC', Infinity)).toBeNull();
      expect(judgeAssessmentLevel('LEC', 'abc')).toBeNull();
    });
  });

  describe('calcAssessmentScore（LEC）', () => {
    test('L=3 E=6 C=7 → D=126 → 二级', () => {
      const r = calcAssessmentScore('LEC', { l: 3, e: 6, c: 7 });
      expect(r.ok).toBe(true);
      expect(r.score).toBe(126);
      expect(r.factors).toEqual({ l: 3, e: 6, c: 7 });
      expect(judgeAssessmentLevel('LEC', r.score).level).toBe('二级');
    });

    test('L=0.2 E=0.5 C=1 → 小数得分保留两位', () => {
      const r = calcAssessmentScore('LEC', { l: 0.2, e: 0.5, c: 1 });
      expect(r.ok).toBe(true);
      expect(r.score).toBe(0.1);
    });

    test('缺少因子 → ok=false 并指明缺失因子', () => {
      const r = calcAssessmentScore('LEC', { l: 3, e: 6 });
      expect(r.ok).toBe(false);
      expect(r.msg).toContain('C');
    });

    test('因子取值不在允许列表 → ok=false', () => {
      const r = calcAssessmentScore('LEC', { l: 5, e: 6, c: 7 });
      expect(r.ok).toBe(false);
      expect(r.msg).toContain('非法');
    });
  });

  describe('calcAssessmentScore（LS）', () => {
    test('L=4 S=4 → R=16 → 二级', () => {
      const r = calcAssessmentScore('LS', { l: 4, s: 4 });
      expect(r.ok).toBe(true);
      expect(r.score).toBe(16);
      expect(judgeAssessmentLevel('LS', r.score).level).toBe('二级');
    });

    test('不支持的方法 → ok=false', () => {
      expect(calcAssessmentScore('XYZ', { l: 1 }).ok).toBe(false);
    });
  });
});
