/**
 * 培训模块（/api/training）· 培训统计 —— service
 * 端点点簇：GET /stats、GET /stats/enhanced。
 * 保留 PostgreSQL + 内存降级；controller 仅解释描述符。
 */
const shared = require('./trainingShared');
const {
  pool, isConnected, ensureTables, initMemoryData, memoryPlans, memoryRecords,
  camelKeys,
} = shared;
const { resolveDataScope, scopeClauseFor } = require('./hazardScope');

// ========== GET /stats — 培训统计 ==========
// FIX-ACCEPTANCE-03 / A 线：记录维度统计按身份链组织范围收敛；
// training_plans 无组织归属列（全局配置口径），对受限角色保持全局并列入遗留清单。
async function getStats(user = null) {
  const scope = await resolveDataScope(user);
  if (scope && scope.restricted && !scope.allowed) {
    return { __t: 'json', error: { code: 403, message: scope.reason || '解析组织数据范围失败，已拒绝访问（fail-closed）' }, data: null };
  }
  if (!isConnected()) {
    initMemoryData();
    // B-FIX-01：内存降级必须与数据库模式返回同一组统计字段与语义
    const plans = memoryPlans.filter(r => !r.is_deleted);
    // 受限角色不返回内存演示数据（此分支受限角色仅 identity 解析成功且 DB 在线才可能受限 —— 降级时身份链必失败 → 上面已 403）
    const records = (scope && scope.restricted) ? [] : memoryRecords.filter(r => !r.is_deleted);

    const planStatus = {};
    plans.forEach(p => { planStatus[p.status] = (planStatus[p.status] || 0) + 1; });

    // 已实施计划：至少存在一条有效（未删除）参训记录的计划（去重）
    const implementedPlanIds = new Set();
    records.forEach(r => {
      if (r.training_plan_id !== null && r.training_plan_id !== undefined) {
        implementedPlanIds.add(String(r.training_plan_id));
      }
    });

    // 参训人数：同一员工同一计划计 1 次；无计划记录按 (员工, 日期, 类型) 去重
    const attendanceKeys = new Set();
    records.forEach(r => {
      if (r.employee_id === null || r.employee_id === undefined) return;
      const emp = String(r.employee_id);
      if (r.training_plan_id !== null && r.training_plan_id !== undefined) {
        attendanceKeys.add(`p:${r.training_plan_id}:${emp}`);
      } else {
        attendanceKeys.add(`n:${emp}:${r.training_date || ''}:${r.training_type || ''}`);
      }
    });

    const planStats = computePlanStats({
      planTotal: plans.length,
      planStatus,
      planImplemented: implementedPlanIds.size,
      recordCount: records.length,
      attendanceCount: attendanceKeys.size,
    });

    // 记录维度分布（与数据库模式同口径：类型/单位/月度/时长/合格率）
    const byType = {};
    const byPlanType = {};
    const byDept = {};
    const monthMap = {};
    let totalDurationMinutes = 0;
    let passed = 0;
    let failed = 0;
    plans.forEach(p => {
      if (p.training_type) byPlanType[p.training_type] = (byPlanType[p.training_type] || 0) + 1;
    });
    records.forEach(r => {
      if (r.training_type) byType[r.training_type] = (byType[r.training_type] || 0) + 1;
      if (r.dept) byDept[r.dept] = (byDept[r.dept] || 0) + 1;
      totalDurationMinutes += parseInt(r.duration_minutes) || 0;
      if (r.result === '合格') passed += 1;
      if (r.result === '不合格') failed += 1;
      if (r.training_date) {
        const d = new Date(r.training_date);
        if (!isNaN(d.getTime())) {
          const month = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
          monthMap[month] = (monthMap[month] || 0) + 1;
        }
      }
    });
    const monthlyTrend = Object.entries(monthMap)
      .map(([month, count]) => ({ month, count }))
      .sort((a, b) => (a.month < b.month ? 1 : -1))
      .slice(0, 12);

    const totalScored = passed + failed;
    return {
      __t: 'json',
      payload: {
        totalPlans: planStats.planTotal,
        ongoing: planStats.planInProgress,
        completed: planStats.planCompleted,
        totalAttendees: planStats.recordCount,
        recordCount: planStats.recordCount,
        attendanceCount: planStats.attendanceCount,
        passRate: totalScored > 0 ? Math.round((passed / totalScored) * 1000) / 10 : 0,
        byType,
        byPlanType,
        ...planStats,
        totalDurationMinutes,
        qualifiedCount: passed,
        unqualifiedCount: failed,
        byDept,
        monthlyTrend,
      },
      message: '统计成功(内存模式)',
    };
  }

  const recScoped = scopeClauseFor(scope, 'dept_id', 1);
  const recWhere = recScoped.sql ? ` AND ${recScoped.sql}` : '';
  const recParams = recScoped.params;
  const [
    planTotalR, planStatusR, planByTypeR, planImplementedR,
    recordTotalR, resultR, typeR, deptR, monthR, durationR, attendanceR,
  ] = await Promise.all([
    pool.query('SELECT COUNT(*)::int AS total FROM training_plans WHERE is_deleted = false'),
    pool.query("SELECT status, COUNT(*)::int AS count FROM training_plans WHERE is_deleted = false GROUP BY status"),
    pool.query("SELECT training_type, COUNT(*)::int AS count FROM training_plans WHERE is_deleted = false GROUP BY training_type"),
    pool.query(`SELECT COUNT(DISTINCT training_plan_id)::int AS c FROM training_records WHERE is_deleted = false AND training_plan_id IS NOT NULL${recWhere}`, recParams),
    pool.query(`SELECT COUNT(*)::int AS total FROM training_records WHERE is_deleted = false${recWhere}`, recParams),
    pool.query(`SELECT result, COUNT(*)::int AS count FROM training_records WHERE is_deleted = false${recWhere} GROUP BY result`, recParams),
    pool.query(`SELECT training_type, COUNT(*)::int AS count FROM training_records WHERE is_deleted = false${recWhere} GROUP BY training_type`, recParams),
    // 单位分布（dept 为记录落键时的组织文本，与列表页展示同源）
    pool.query(`SELECT dept, COUNT(*)::int AS count FROM training_records WHERE is_deleted = false AND dept IS NOT NULL AND dept <> ''${recWhere} GROUP BY dept ORDER BY count DESC`, recParams),
    // 月度趋势（DATE 列用 to_char 输出，避免 pg 返回 Date 对象）
    pool.query(`SELECT to_char(training_date, 'YYYY-MM') AS month, COUNT(*)::int AS count FROM training_records WHERE is_deleted = false AND training_date IS NOT NULL${recWhere} GROUP BY 1 ORDER BY 1 DESC LIMIT 12`, recParams),
    pool.query(`SELECT COALESCE(SUM(duration_minutes), 0)::int AS total_minutes FROM training_records WHERE is_deleted = false${recWhere}`, recParams),
    // 参训人数（去重口径）：同一员工同一培训计划只计 1 次；无计划记录按 (员工, 日期, 类型) 去重
    pool.query(`
      SELECT COUNT(*)::int AS c FROM (
        SELECT DISTINCT
          COALESCE(training_plan_id, 0) AS plan_key,
          employee_id,
          CASE WHEN training_plan_id IS NULL THEN COALESCE(training_date::text, '') ELSE '' END AS day_key,
          CASE WHEN training_plan_id IS NULL THEN COALESCE(training_type, '') ELSE '' END AS type_key
        FROM training_records
        WHERE is_deleted = false AND employee_id IS NOT NULL${recWhere}
      ) t
    `, recParams),
  ]);

  const byResult = {};
  resultR.rows.forEach(r => { byResult[r.result] = parseInt(r.count); });
  const byType = {};
  typeR.rows.forEach(r => { byType[r.training_type] = parseInt(r.count); });
  const byPlanType = {};
  planByTypeR.rows.forEach(r => { byPlanType[r.training_type] = parseInt(r.count); });
  const byDept = {};
  deptR.rows.forEach(r => { byDept[r.dept] = parseInt(r.count); });
  const monthlyTrend = monthR.rows.map(r => ({ month: r.month, count: parseInt(r.count) }));

  const planStatus = {};
  planStatusR.rows.forEach(r => { planStatus[r.status] = parseInt(r.count); });

  const planStats = computePlanStats({
    planTotal: parseInt(planTotalR.rows[0].total) || 0,
    planStatus,
    planImplemented: parseInt(planImplementedR.rows[0].c) || 0,
    recordCount: parseInt(recordTotalR.rows[0].total) || 0,
    attendanceCount: parseInt(attendanceR.rows[0].c) || 0,
  });

  const passed = byResult['合格'] || 0;
  const failed = byResult['不合格'] || 0;
  const totalScored = passed + failed;
  const planTotal = planStats.planTotal;
  const planImplemented = planStats.planImplemented;

  return {
    __t: 'json',
    payload: {
      // 向后兼容字段：语义修正为「培训计划」口径，不再把记录条数当计划数
      totalPlans: planTotal,
      ongoing: planStats.planInProgress,
      completed: planStats.planCompleted,
      // 记录/参训口径
      totalAttendees: planStats.recordCount, // 兼容历史字段：记录条数（页面卡片为“培训记录总数”）
      recordCount: planStats.recordCount,
      attendanceCount: planStats.attendanceCount, // 去重参训人数
      passRate: totalScored > 0 ? Math.round((passed / totalScored) * 1000) / 10 : 0,
      byType,
      byPlanType,
      ...planStats,
      totalDurationMinutes: parseInt(durationR.rows[0].total_minutes) || 0,
      qualifiedCount: passed,
      unqualifiedCount: failed,
      byDept,
      monthlyTrend,
    },
    message: '统计成功',
  };
}

/**
 * B05 计划口径汇总（纯函数，便于单测）：
 * - 未实施计划 = 计划总数 - 已实施计划（有参训记录的计划），不得为负
 * - 已完成只来自 training_plans.status = completed，未实施计划不计入
 */
function computePlanStats({ planTotal = 0, planStatus = {}, planImplemented = 0, recordCount = 0, attendanceCount = 0 }) {
  return {
    planTotal,
    planImplemented,
    planNotImplemented: Math.max(planTotal - planImplemented, 0),
    planInProgress: (planStatus['in_progress'] || 0) + (planStatus['ongoing'] || 0),
    planCompleted: planStatus['completed'] || 0,
    planCancelled: planStatus['cancelled'] || 0,
    planDraft: planStatus['draft'] || 0,
    recordCount,
    attendanceCount,
  };
}

// ========== GET /stats/enhanced — 培训统计增强 ==========
// FIX-ACCEPTANCE-03 / A 线：员工维度（v_employee_current.org_unit_id）与记录维度（dept_id）
// 均按身份链组织范围收敛，防止受限角色通过完成率/逾期名单枚举其他单位员工。
async function getStatsEnhanced(user = null) {
  const scope = await resolveDataScope(user);
  if (scope && scope.restricted && !scope.allowed) {
    return { __t: 'json', error: { code: 403, message: scope.reason || '解析组织数据范围失败，已拒绝访问（fail-closed）' }, data: null };
  }
  if (!isConnected()) {
    return {
      __t: 'json',
      payload: {
        byPosition: {},
        byEmployee: {},
        overdueEmployees: [],
        positionCompletionRate: {},
        employeeCompletionRate: {},
      },
      message: '统计成功(内存模式)',
    };
  }

  await ensureTables();

  const recScoped = scopeClauseFor(scope, 'dept_id', 1);
  const empScoped = scopeClauseFor(scope, 'org_unit_id', 1, 'ev.');
  const recWhere = recScoped.sql ? ` AND ${recScoped.sql}` : '';
  const recParams = recScoped.params;
  const empWhere = empScoped.sql ? ` AND ${empScoped.sql}` : '';
  const empParams = empScoped.params;

  const [positionResult, employeeResult] = await Promise.all([
    pool.query(`
      SELECT r.position_name, COUNT(*) as required_count,
             COUNT(t.employee_id) as completed_count
      FROM training_requirements r
      LEFT JOIN training_records t ON t.position = r.position_name AND t.result = '合格'${recScoped.sql ? ` AND ${recScoped.sql}` : ''}
      WHERE r.is_deleted = false AND t.is_deleted = false
      GROUP BY r.position_name
    `, recParams),
    pool.query(`
      SELECT ev.name, ev.position_name, ev.employee_code,
             COUNT(t.employee_id) as training_count
      FROM v_employee_current ev
      LEFT JOIN training_records t ON t.employee_id = ev.employee_id AND t.result = '合格'
      WHERE ev.assignment_status = 'active' AND (t.is_deleted = false OR t.id IS NULL)${empWhere}
      GROUP BY ev.name, ev.position_name, ev.employee_code
    `, empParams),
  ]);

  const byPosition = {};
  const positionCompletionRate = {};
  positionResult.rows.forEach(row => {
    const required = parseInt(row.required_count) || 0;
    const completed = parseInt(row.completed_count) || 0;
    byPosition[row.position_name] = { required, completed };
    positionCompletionRate[row.position_name] = required > 0 ? Math.round((completed / required) * 1000) / 10 : 0;
  });

  const byEmployee = {};
  const employeeCompletionRate = {};
  employeeResult.rows.forEach(row => {
    const key = `${row.name}(${row.employee_code})`;
    byEmployee[key] = parseInt(row.training_count) || 0;
    employeeCompletionRate[key] = {};
  });

  const overdueResult = await pool.query(`
    SELECT ev.name, ev.employee_code, ev.position_name, ev.org_name,
           t.training_date, t.training_type, t.expiry_status
    FROM v_employee_current ev
    JOIN training_records t ON t.employee_id = ev.employee_id
    WHERE ev.assignment_status = 'active' AND t.is_deleted = false AND t.expiry_status = 'expired'${empWhere}
    ORDER BY t.training_date DESC
  `, empParams);

  const overdueEmployees = overdueResult.rows.map(row => camelKeys({
    name: row.name,
    employeeCode: row.employee_code,
    positionName: row.position_name,
    orgName: row.org_name,
    trainingDate: row.training_date ? new Date(row.training_date).toISOString().slice(0, 10) : '',
    trainingType: row.training_type,
    expiryStatus: row.expiry_status,
  }));

  return {
    __t: 'json',
    payload: {
      byPosition,
      byEmployee,
      overdueEmployees,
      positionCompletionRate,
      employeeCompletionRate,
    },
    message: '统计成功',
  };
}

module.exports = {
  getStats,
  getStatsEnhanced,
  computePlanStats,
};