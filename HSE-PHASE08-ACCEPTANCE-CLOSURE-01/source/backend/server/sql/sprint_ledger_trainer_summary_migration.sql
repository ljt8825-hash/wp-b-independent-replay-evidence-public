-- =====================================================================
-- 培训记录页面改造（按培训人员汇总）迁移脚本
-- 变更点：
--   1) training_records.trainer_id 作为「培训人员(培训讲师)」员工外键（已有列，补索引）
--   2) 已停用按姓名回填 trainer_id（身份红线：禁止按姓名批量回填历史外键，仅保留索引与视图）
--   3) 新建视图 v_training_personnel：培训人员清单（岗位/部门口径）
-- 幂等：全部为 IF NOT EXISTS / IF EXISTS，可重复执行。
-- =====================================================================

-- 1. trainer_id 索引（用于按培训人员按月度统计实际培训人数）
CREATE INDEX IF NOT EXISTS idx_training_records_trainer
  ON training_records (trainer_id);


-- 3. 培训人员清单视图：岗位口径 + 职能部门口径
CREATE OR REPLACE VIEW v_training_personnel AS
SELECT e.employee_id AS id,
       e.name,
       e.employee_code,
       e.position_name,
       e.org_unit_id,
       e.org_name   AS dept_name,
       e.org_type,
       e.org_path,
       e.supervisor_id,
       e.supervisor_name
FROM v_employee_org_full e
WHERE e.is_deleted = false AND e.is_current = true
  AND (e.position_name IN ('乡镇作业中心经理','管理员','环卫作业中心片区长','网格长')
       OR e.org_type = 'department');
