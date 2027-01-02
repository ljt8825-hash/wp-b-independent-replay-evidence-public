-- 011_r04_hazard_versions_audit.sql
-- FIX06-ACCEPTANCE-01：将隐患版本审计表 public.hazard_versions 纳入正式迁移链。
--
-- 背景：
--   - 001/005/006/007/008/009/010 均未创建 hazard_versions；该表此前仅由
--     hazardService.ensureTables() 运行期 CREATE TABLE IF NOT EXISTS 创建（无外键/无唯一约束）。
--   - 010/011 之前的运行期表可能存在多个 (hazard_id, version='1.0') 重复行，因此不能直接
--     加唯一约束；本迁移保留全部历史行，仅对重复版本按 (created_at, id) 稳定重编号，并把
--     旧/新版本映射写入 public.migration_011_hazard_version_remap 供审计追溯。
--   - 本迁移幂等：可重复执行；不创建新版本体系，不删除任何历史审计记录。
--
-- 约束：
--   - hazard_id 关联 public.hazards(id)，迁移前检测孤儿行；存在孤儿行时 fail-closed 中止，
--     不自动删除历史记录。
--   - UNIQUE (hazard_id, version) 配合服务层事务内 hazards 行锁分配版本号，保证并发安全。

CREATE TABLE IF NOT EXISTS public.hazard_versions (
  id             BIGSERIAL PRIMARY KEY,
  hazard_id      BIGINT NOT NULL,
  version        VARCHAR(32) NOT NULL,
  change_type    VARCHAR(32) NOT NULL DEFAULT 'update',
  change_summary TEXT,
  changed_by     VARCHAR(64),
  created_at     TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 与运行期 ensureTables() 对齐的按隐患查询索引（正式迁移显式创建，不依赖运行期 DDL）。
CREATE INDEX IF NOT EXISTS idx_hazard_versions_hazard ON public.hazard_versions(hazard_id);

-- 1) 既有表结构兼容性检查：缺列或类型不兼容直接失败，不做破坏性修改。
DO $$
DECLARE
  missing text;
BEGIN
  SELECT string_agg(e.col || ':' || e.typ, ', ' ORDER BY e.col) INTO missing
  FROM (VALUES
    ('id', 'bigint'),
    ('hazard_id', 'bigint'),
    ('version', 'character varying'),
    ('change_type', 'character varying'),
    ('change_summary', 'text'),
    ('changed_by', 'character varying'),
    ('created_at', 'timestamp with time zone')
  ) AS e(col, typ)
  WHERE NOT EXISTS (
    SELECT 1
    FROM information_schema.columns c
    WHERE c.table_schema = 'public'
      AND c.table_name = 'hazard_versions'
      AND c.column_name = e.col
      AND c.data_type = e.typ
  );
  IF missing IS NOT NULL THEN
    RAISE EXCEPTION '[011][HAZARD_VERSIONS_SCHEMA_INCOMPATIBLE] columns missing or incompatible: %', missing
      USING ERRCODE = 'P0001';
  END IF;

  IF NOT EXISTS (
    SELECT 1
    FROM pg_constraint c
    JOIN pg_class t ON t.oid = c.conrelid
    JOIN pg_namespace n ON n.oid = t.relnamespace
    WHERE n.nspname = 'public'
      AND t.relname = 'hazard_versions'
      AND c.contype = 'p'
      AND c.conkey = ARRAY[(SELECT attnum FROM pg_attribute WHERE attrelid = t.oid AND attname = 'id')]::smallint[]
  ) THEN
    RAISE EXCEPTION '[011][HAZARD_VERSIONS_SCHEMA_INCOMPATIBLE] primary key on hazard_versions(id) is missing'
      USING ERRCODE = 'P0001';
  END IF;
END $$;

-- 2) 孤儿行前置检查：hazard_id 必须能关联 hazards 主表。
DO $$
DECLARE
  orphan_count bigint;
BEGIN
  SELECT count(*) INTO orphan_count
  FROM public.hazard_versions v
  LEFT JOIN public.hazards h ON h.id = v.hazard_id
  WHERE h.id IS NULL;
  IF orphan_count > 0 THEN
    RAISE EXCEPTION '[011][HAZARD_VERSIONS_ORPHAN] % hazard_versions rows reference missing hazards; abort without deleting history', orphan_count
      USING ERRCODE = 'P0001';
  END IF;
END $$;

-- 3) 外键：hazard_id -> hazards(id)。已存在任意有效外键则跳过，保证幂等。
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_constraint c
    JOIN pg_class t ON t.oid = c.conrelid
    JOIN pg_namespace n ON n.oid = t.relnamespace
    WHERE n.nspname = 'public'
      AND t.relname = 'hazard_versions'
      AND c.contype = 'f'
      AND c.confrelid = 'public.hazards'::regclass
      AND array_length(c.conkey, 1) = 1
      AND (SELECT a.attname FROM pg_attribute a WHERE a.attrelid = c.conrelid AND a.attnum = c.conkey[1]) = 'hazard_id'
  ) THEN
    ALTER TABLE public.hazard_versions
      ADD CONSTRAINT fk_hazard_versions_hazard
      FOREIGN KEY (hazard_id) REFERENCES public.hazards(id);
  END IF;
END $$;

-- 4) 历史重复版本重编号映射表（保留旧值 -> 新值，不删除历史）。
CREATE TABLE IF NOT EXISTS public.migration_011_hazard_version_remap (
  row_id      BIGINT PRIMARY KEY,
  hazard_id   BIGINT NOT NULL,
  old_version VARCHAR(32) NOT NULL,
  new_version VARCHAR(32) NOT NULL,
  remapped_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 5) 对每个隐患按 (created_at, id) 稳定保留首次出现的版本，重复版本分配下一个可用数字版本。
DO $$
DECLARE
  h record;
  r record;
  v text;
  m text[];
  used text[];
  seen text[];
  max_major int;
  max_minor int;
  next_minor int;
  candidate text;
BEGIN
  FOR h IN SELECT DISTINCT hazard_id FROM public.hazard_versions ORDER BY hazard_id LOOP
    SELECT COALESCE(array_agg(version::text), ARRAY[]::text[]) INTO used
    FROM public.hazard_versions WHERE hazard_id = h.hazard_id;

    max_major := 1;
    max_minor := -1;
    FOREACH v IN ARRAY used LOOP
      m := regexp_match(v, '^([0-9]+)\.([0-9]+)$');
      IF m IS NOT NULL THEN
        IF m[1]::int > max_major THEN
          max_major := m[1]::int;
          max_minor := m[2]::int;
        ELSIF m[1]::int = max_major AND m[2]::int > max_minor THEN
          max_minor := m[2]::int;
        END IF;
      END IF;
    END LOOP;

    seen := ARRAY[]::text[];
    FOR r IN
      SELECT id, version, created_at
      FROM public.hazard_versions
      WHERE hazard_id = h.hazard_id
      ORDER BY created_at, id
    LOOP
      IF r.version = ANY(seen) THEN
        next_minor := max_minor + 1;
        candidate := max_major || '.' || next_minor;
        WHILE candidate = ANY(used) OR candidate = ANY(seen) LOOP
          next_minor := next_minor + 1;
          candidate := max_major || '.' || next_minor;
        END LOOP;
        UPDATE public.hazard_versions SET version = candidate WHERE id = r.id;
        INSERT INTO public.migration_011_hazard_version_remap (row_id, hazard_id, old_version, new_version)
        VALUES (r.id, h.hazard_id, r.version, candidate)
        ON CONFLICT (row_id) DO NOTHING;
        used := array_append(used, candidate);
        seen := array_append(seen, candidate);
        max_minor := next_minor;
      ELSE
        seen := array_append(seen, r.version);
      END IF;
    END LOOP;
  END LOOP;
END $$;

-- 6) 唯一约束（以唯一索引实现，幂等）。
CREATE UNIQUE INDEX IF NOT EXISTS ux_hazard_versions_hazard_version
  ON public.hazard_versions (hazard_id, version);

-- 7) 迁移后验证：结构/唯一索引/外键/重复数全部校验；失败则整个迁移事务回滚。
DO $$
DECLARE
  dup_count bigint;
  fk_ok boolean;
  uniq_ok boolean;
  row_count bigint;
  remap_count bigint;
BEGIN
  SELECT count(*) INTO dup_count FROM (
    SELECT hazard_id, version
    FROM public.hazard_versions
    GROUP BY hazard_id, version
    HAVING count(*) > 1
  ) d;
  IF dup_count > 0 THEN
    RAISE EXCEPTION '[011][HAZARD_VERSIONS_DUPLICATE] % duplicate (hazard_id, version) groups remain', dup_count
      USING ERRCODE = 'P0001';
  END IF;

  SELECT EXISTS (
    SELECT 1
    FROM pg_index i
    JOIN pg_class c ON c.oid = i.indexrelid
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public'
      AND c.relname = 'ux_hazard_versions_hazard_version'
      AND i.indrelid = 'public.hazard_versions'::regclass
      AND i.indisunique
      AND i.indisvalid
      AND pg_get_indexdef(i.indexrelid) LIKE '%(hazard_id, version)%'
  ) INTO uniq_ok;
  IF NOT uniq_ok THEN
    RAISE EXCEPTION '[011][HAZARD_VERSIONS_SCHEMA_INCOMPATIBLE] unique index ux_hazard_versions_hazard_version missing or invalid'
      USING ERRCODE = 'P0001';
  END IF;

  SELECT EXISTS (
    SELECT 1
    FROM pg_constraint c
    JOIN pg_class t ON t.oid = c.conrelid
    JOIN pg_namespace n ON n.oid = t.relnamespace
    WHERE n.nspname = 'public'
      AND t.relname = 'hazard_versions'
      AND c.contype = 'f'
      AND c.confrelid = 'public.hazards'::regclass
      AND array_length(c.conkey, 1) = 1
      AND (SELECT a.attname FROM pg_attribute a WHERE a.attrelid = c.conrelid AND a.attnum = c.conkey[1]) = 'hazard_id'
  ) INTO fk_ok;
  IF NOT fk_ok THEN
    RAISE EXCEPTION '[011][HAZARD_VERSIONS_SCHEMA_INCOMPATIBLE] foreign key hazard_id -> hazards(id) missing'
      USING ERRCODE = 'P0001';
  END IF;

  SELECT count(*) INTO row_count FROM public.hazard_versions;
  SELECT count(*) INTO remap_count FROM public.migration_011_hazard_version_remap;
  RAISE NOTICE '[011] hazard_versions ready: rows=%, remapped_duplicates=%', row_count, remap_count;
END $$;
