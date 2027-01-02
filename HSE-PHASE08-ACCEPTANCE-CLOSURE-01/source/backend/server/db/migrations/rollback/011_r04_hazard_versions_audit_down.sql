-- 011_r04_hazard_versions_audit_down.sql
-- 保守回滚：仅撤销 011 新增的唯一索引与外键约束。
-- 不删除 public.hazard_versions 与 public.migration_011_hazard_version_remap：
--   - hazard_versions 保存历史审计记录，回滚不得破坏历史数据；
--   - remap 表保留重复版本重编号的追溯映射。
-- 若需要完整移除新建的空表/映射表，必须由 DBA 在确认无审计数据后另行审批执行。

DROP INDEX IF EXISTS public.ux_hazard_versions_hazard_version;
ALTER TABLE public.hazard_versions DROP CONSTRAINT IF EXISTS fk_hazard_versions_hazard;
