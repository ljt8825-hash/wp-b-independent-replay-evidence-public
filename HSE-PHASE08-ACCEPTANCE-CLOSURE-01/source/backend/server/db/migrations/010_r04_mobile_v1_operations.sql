-- R04 Sprint-04: 小程序统一 Express v1 业务表补齐与移动端字段扩展（仅本地/隔离库 schema migration，不执行于生产）
-- 目标：为 A2 隐患、A3 巡查/派发/汇总提供真实 PG 表；不重复创建已存在基础表。
--
-- Sprint-07 WP-A 变更（对象来源记录，防止回滚误删历史结构）：
--   本迁移不再使用 `ADD COLUMN IF NOT EXISTS` / `CREATE INDEX IF NOT EXISTS` 的可选语义，
--   而是先判断对象是否已存在：
--     * 不存在 → 由 010 创建，并在来源账本 public.migration_010_created_objects 中登记
--                (object_type ∈ column/index/table, object_name 规范名)；
--     * 已存在（历史既有列/索引/表）→ 完全跳过，不写来源记录，回滚脚本永不触碰。
--   回滚脚本只撤销「来源账本登记为 010 创建」且「不含业务数据」的对象；
--   来源账本缺失（无法确认来源）或登记对象含业务数据 → 拒绝破坏性回滚。
--   来源账本表 public.migration_010_created_objects 本身在回滚时永久保留（审计用，不删）。
--   约束：010 不新增任何 HISTORICAL 表上的约束（CHECK 约束仅随 mobile_dispatch_tasks 新表创建），回滚脚本无任何 DROP CONSTRAINT。

-- (0) 对象来源账本（010 专用；回滚时保留）
CREATE TABLE IF NOT EXISTS public.migration_010_created_objects (
  object_type varchar(16) NOT NULL CHECK (object_type IN ('column', 'index', 'table')),
  object_name varchar(160) NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now(),
  definition_fingerprint text,
  PRIMARY KEY (object_type, object_name)
);
ALTER TABLE public.migration_010_created_objects ADD COLUMN IF NOT EXISTS definition_fingerprint text;

-- (1) 基础表：仅在不存在时创建；已存在（如生产旧 hazards / grid_inspection_records）则原样保留且不登记
DO $mig$
BEGIN
  IF to_regclass('public.hazards') IS NULL THEN
    CREATE TABLE public.hazards (
      id                    bigserial PRIMARY KEY,
      no                    integer,
      hazard_date           date,
      township              varchar(64),
      category              varchar(64),
      level                 varchar(16) DEFAULT '一般',
      description           text NOT NULL,
      location              varchar(128),
      measure               text,
      deadline              date,
      checker               varchar(128),
      responsible_dept      varchar(64),
      fixer                 varchar(64),
      fix_date              date,
      status                varchar(24) DEFAULT '未完成',
      verify_user           varchar(64),
      verify_date           date,
      remark                varchar(512),
      created_at            timestamptz NOT NULL DEFAULT now(),
      updated_at            timestamptz NOT NULL DEFAULT now(),
      is_deleted            boolean NOT NULL DEFAULT false
    );
    INSERT INTO public.migration_010_created_objects (object_type, object_name)
    VALUES ('table', 'public.hazards');
  END IF;

  IF to_regclass('public.grid_inspection_records') IS NULL THEN
    CREATE TABLE public.grid_inspection_records (
      id                    bigserial PRIMARY KEY,
      area_team             varchar(100),
      upload_time           varchar(64),
      inspection_date       date,
      personnel_name        varchar(100),
      grid_level            varchar(50),
      position              varchar(100),
      violator_name         varchar(100),
      violator_gender       varchar(10),
      violator_age          varchar(20),
      vehicle_type          varchar(100),
      report_status         varchar(50),
      image_content         varchar(255),
      violation_behavior    text,
      violation_type_result varchar(255),
      need_rectification    varchar(50),
      rectifier             varchar(100),
      rectified_photo       varchar(255),
      schematic             varchar(255),
      created_at            timestamptz NOT NULL DEFAULT now(),
      updated_at            timestamptz NOT NULL DEFAULT now(),
      is_deleted            boolean NOT NULL DEFAULT false
    );
    INSERT INTO public.migration_010_created_objects (object_type, object_name)
    VALUES ('table', 'public.grid_inspection_records');
  END IF;

  IF to_regclass('public.mobile_dispatch_tasks') IS NULL THEN
    CREATE TABLE public.mobile_dispatch_tasks (
      id                    bigserial PRIMARY KEY,
      record_type           varchar(16) NOT NULL CHECK (record_type IN ('patrol', 'hazard')),
      record_id             bigint NOT NULL,
      title                 varchar(200),
      description           text,
      assigner_employee_id  bigint NOT NULL,
      assigner_name         varchar(100),
      assignee_employee_id  bigint NOT NULL,
      assignee_name         varchar(100),
      town                  varchar(64),
      status                varchar(16) NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'done')),
      note                  varchar(500),
      complete_note         varchar(500),
      due_date              date,
      client_request_id     varchar(64),
      completed_at          timestamptz,
      created_at            timestamptz NOT NULL DEFAULT now(),
      updated_at            timestamptz NOT NULL DEFAULT now()
    );
    INSERT INTO public.migration_010_created_objects (object_type, object_name)
    VALUES ('table', 'public.mobile_dispatch_tasks');
  END IF;
END $mig$;

-- (2) 既有表新增列：逐列判断“是否已存在”，不存在才 ADD 并登记来源；历史既有列一律跳过不登记
DO $mig$
DECLARE
  v_spec record;
BEGIN
  FOR v_spec IN
    SELECT * FROM (VALUES
      ('hazards', 'client_request_id',        'varchar(64)'),
      ('hazards', 'source',                   'varchar(24)'),
      ('hazards', 'submitter_user_id',        'integer'),
      ('hazards', 'submitter_employee_id',    'bigint'),
      ('hazards', 'submitter_name',           'varchar(100)'),
      ('hazards', 'submitter_dept',           'varchar(100)'),
      ('hazards', 'assigned_to_employee_id',  'bigint'),
      ('hazards', 'assigned_by_employee_id',  'bigint'),
      ('hazards', 'assign_note',              'varchar(500)'),
      ('hazards', 'assigned_at',              'timestamptz'),
      ('hazards', 'rectify_note',             'text'),
      ('hazards', 'rectify_photos',           'jsonb NOT NULL DEFAULT ''[]''::jsonb'),
      ('hazards', 'rectified_at',             'timestamptz'),
      ('hazards', 'review_note',              'varchar(500)'),
      ('hazards', 'review_result',            'varchar(24)'),
      ('hazards', 'reviewer_employee_id',     'bigint'),
      ('hazards', 'reviewed_at',              'timestamptz'),
      ('hazards', 'patrol_record_id',         'bigint'),
      ('hazards', 'ai_fill',                  'jsonb NOT NULL DEFAULT ''{}''::jsonb'),
      ('hazards', 'deleted_at',               'timestamptz'),
      ('grid_inspection_records', 'client_request_id',     'varchar(64)'),
      ('grid_inspection_records', 'submitter_user_id',     'integer'),
      ('grid_inspection_records', 'submitter_employee_id', 'bigint'),
      ('grid_inspection_records', 'submitter_name',        'varchar(100)'),
      ('grid_inspection_records', 'town',                  'varchar(64)'),
      ('grid_inspection_records', 'department',            'varchar(100)'),
      ('grid_inspection_records', 'status',                'varchar(24) NOT NULL DEFAULT ''submitted'''),
      ('grid_inspection_records', 'hazard_id',             'bigint'),
      ('grid_inspection_records', 'photos',                'jsonb NOT NULL DEFAULT ''[]''::jsonb'),
      ('grid_inspection_records', 'payload',               'jsonb NOT NULL DEFAULT ''{}''::jsonb'),
      ('grid_inspection_records', 'deleted_at',            'timestamptz')
    ) AS t(tbl, col, col_def)
  LOOP
    IF NOT EXISTS (
      SELECT 1 FROM information_schema.columns
       WHERE table_schema = 'public' AND table_name = v_spec.tbl AND column_name = v_spec.col
    ) THEN
      EXECUTE format('ALTER TABLE public.%I ADD COLUMN %I %s', v_spec.tbl, v_spec.col, v_spec.col_def);
      INSERT INTO public.migration_010_created_objects (object_type, object_name)
      VALUES ('column', format('public.%s.%s', v_spec.tbl, v_spec.col))
      ON CONFLICT DO NOTHING;
    END IF;
  END LOOP;
END $mig$;

-- (3) 索引：逐个核对 11 个预期索引的完整定义（归属表 + 同名 + 唯一性 + 有效/就绪/存活状态 + btree +
--     键字段名称/数量/顺序 + INCLUDE 列 + 表达式索引 + 默认操作符类及其命名空间 + 排序规则 + 排序选项 + 部分索引谓词）
--   Sprint-07-FIX01：不再只看 public schema 中是否存在同名索引。
--   Sprint-07-FIX02：补齐操作符类/命名空间、排序规则、indoption（ASC/DESC、NULLS FIRST/LAST）、
--                    indisvalid/indisready/indislive、表达式索引与 INCLUDE 列核验；全部依据 PostgreSQL 系统目录结构化比较。
--   Sprint-07-FIX04：按 PostgreSQL GetDefaultOpClass 语义解析默认 btree 操作符类：
--                    * domain 递归取基础类型；精确 opcintype 匹配优先；
--                    * 仅接受 IsBinaryCoercible 语义（二进制转换 + castcontext='i'，或 anyarray/anycompatible 等伪类型），
--                      明确拒绝 assignment-only（castcontext='a'/'e'）转换；
--                    * 无精确匹配时 preferred type 优先；同一优先级多候选或 0 候选 → 明确报错，绝不按 OID 任意选择；
--                    * 保留 opclass 所属命名空间；创建后重新读取系统目录复核完整定义，通过后才登记来源账本；
--                    * 来源账本保存创建时规范化定义指纹，供回滚识别列类型/排序规则变化或人工替换。
--     * 同名索引不存在 → 创建、创建后目录复核、通过后由来源账本登记为 010 创建；
--     * 同名索引已存在于目标表且完整定义完全一致 → 保留，不登记来源（不是本次 010 创建）；
--     * 同名索引属于其他表 / 同名对象不是索引 / 目标表同名索引任一关键属性不一致 → 明确报错，整笔迁移事务回滚；
--     * 目标表已有定义一致但不同名的索引不视为满足，仍创建预期名称索引并登记（严格按预期名称核对）。
DO $mig$
DECLARE
  v_spec record;
  v_oid oid;
  v_relkind "char";
  v_target_oid oid;
  v_indrelid oid;
  v_unique boolean;
  v_primary boolean;
  v_exclusion boolean;
  v_clustered boolean;
  v_replident boolean;
  v_nullsnotdistinct boolean;
  v_immediate boolean;
  v_indisvalid boolean;
  v_indisready boolean;
  v_indislive boolean;
  v_has_expr boolean;
  v_natts integer;
  v_nkeyattrs integer;
  v_key_attnums int2[];
  v_include_attnums int2[];
  v_exp_key_attnums int2[];
  v_exp_key_count integer;
  v_missing_cols text;
  v_exp_class oid[];
  v_exp_class_ns text[];
  v_exp_coll oid[];
  v_exp_key_atttypid oid[];
  v_exp_key_atttypmod int4[];
  v_exp_key_attcollation oid[];
  v_exp_option int2[];
  v_indclass oid[];
  v_indclass_ns text[];
  v_indclass_names text[];
  v_indcollation oid[];
  v_indcollation_names text[];
  v_indoption int2[];
  v_pred text;
  v_exp_pred text;
  v_am text;
  v_opclass_options_present boolean;
  v_created boolean := false;
  v_fingerprint text;
  v_idx_schema text;
  v_idx_name text;
  v_tbl_schema text;
  v_tbl_name text;
  v_index_owner text;
  v_indkey int2[];
  v_key_atttypid oid[];
  v_key_atttypmod int4[];
  v_key_attcollation oid[];
  v_include_attnames text[];
  v_expr_text text;
  v_reloptions text[];
  v_key_ord integer;
  v_key_attnum int2;
  v_col_type oid;
  v_col_coll oid;
  v_base_type oid;
  v_base_cat text;
  v_exact_count bigint;
  v_pref_count bigint;
  v_compat_count bigint;
  v_exact_oid oid;
  v_pref_oid oid;
  v_compat_oid oid;
  v_cand_list text;
  v_resolved_oid oid;
  v_resolved_ns text;
  v_resolved_name text;
BEGIN
  FOR v_spec IN
    SELECT * FROM (VALUES
      ('ux_hazards_client_request_id',        'hazards',                 true,  ARRAY['client_request_id']::text[],                                               '(client_request_id IS NOT NULL)'::text,
       'CREATE UNIQUE INDEX ux_hazards_client_request_id ON public.hazards (client_request_id) WHERE client_request_id IS NOT NULL'),
      ('idx_hazards_township',                'hazards',                 false, ARRAY['township']::text[],                                                       NULL::text,
       'CREATE INDEX idx_hazards_township ON public.hazards (township)'),
      ('idx_hazards_submitter',               'hazards',                 false, ARRAY['submitter_employee_id']::text[],                                         NULL::text,
       'CREATE INDEX idx_hazards_submitter ON public.hazards (submitter_employee_id)'),
      ('idx_hazards_assignee',                'hazards',                 false, ARRAY['assigned_to_employee_id']::text[],                                       NULL::text,
       'CREATE INDEX idx_hazards_assignee ON public.hazards (assigned_to_employee_id)'),
      ('ux_gir_client_request_id',            'grid_inspection_records', true,  ARRAY['client_request_id']::text[],                                               '(client_request_id IS NOT NULL)'::text,
       'CREATE UNIQUE INDEX ux_gir_client_request_id ON public.grid_inspection_records (client_request_id) WHERE client_request_id IS NOT NULL'),
      ('idx_gir_submitter',                   'grid_inspection_records', false, ARRAY['submitter_employee_id']::text[],                                         NULL::text,
       'CREATE INDEX idx_gir_submitter ON public.grid_inspection_records (submitter_employee_id)'),
      ('idx_gir_town',                        'grid_inspection_records', false, ARRAY['town']::text[],                                                          NULL::text,
       'CREATE INDEX idx_gir_town ON public.grid_inspection_records (town)'),
      ('ux_mobile_dispatch_client_request_id','mobile_dispatch_tasks',   true,  ARRAY['client_request_id']::text[],                                               '(client_request_id IS NOT NULL)'::text,
       'CREATE UNIQUE INDEX ux_mobile_dispatch_client_request_id ON public.mobile_dispatch_tasks (client_request_id) WHERE client_request_id IS NOT NULL'),
      ('idx_mobile_dispatch_assignee',        'mobile_dispatch_tasks',   false, ARRAY['assignee_employee_id', 'status']::text[],                                NULL::text,
       'CREATE INDEX idx_mobile_dispatch_assignee ON public.mobile_dispatch_tasks (assignee_employee_id, status)'),
      ('idx_mobile_dispatch_assigner',        'mobile_dispatch_tasks',   false, ARRAY['assigner_employee_id', 'status']::text[],                                NULL::text,
       'CREATE INDEX idx_mobile_dispatch_assigner ON public.mobile_dispatch_tasks (assigner_employee_id, status)'),
      ('idx_mobile_dispatch_record',          'mobile_dispatch_tasks',   false, ARRAY['record_type', 'record_id']::text[],                                      NULL::text,
       'CREATE INDEX idx_mobile_dispatch_record ON public.mobile_dispatch_tasks (record_type, record_id)')
    ) AS t(idx_name, tbl, is_unique, cols, pred, ddl)
  LOOP
    v_created := false;
    v_oid := NULL;
    v_relkind := NULL;
    v_target_oid := to_regclass(format('public.%I', v_spec.tbl))::oid;
    IF v_target_oid IS NULL THEN
      RAISE EXCEPTION '[010][INDEX_TARGET_TABLE_MISSING] 预期索引 % 的目标表 public.% 不存在，拒绝继续迁移（整笔事务回滚）。', v_spec.idx_name, v_spec.tbl;
    END IF;

    -- 依据目标表实际列（字段名 + 顺序）计算预期键 attnum 数组；任何预期列缺失即明确报错
    SELECT array_agg(a.attnum::int2 ORDER BY u.ord), count(*)
      INTO v_exp_key_attnums, v_exp_key_count
      FROM unnest(v_spec.cols) WITH ORDINALITY AS u(colname, ord)
      JOIN pg_attribute a
        ON a.attrelid = v_target_oid AND a.attname = u.colname AND a.attnum > 0 AND NOT a.attisdropped;
    IF v_exp_key_count IS DISTINCT FROM cardinality(v_spec.cols) THEN
      SELECT string_agg(u.colname, ', ' ORDER BY u.ord) INTO v_missing_cols
        FROM unnest(v_spec.cols) WITH ORDINALITY AS u(colname, ord)
       WHERE NOT EXISTS (
         SELECT 1 FROM pg_attribute a
          WHERE a.attrelid = v_target_oid AND a.attname = u.colname AND a.attnum > 0 AND NOT a.attisdropped
       );
      RAISE EXCEPTION '[010][INDEX_TARGET_COLUMN_MISSING] 预期索引 % 的目标表 public.% 缺少列（%），拒绝继续迁移（整笔事务回滚）。',
        v_spec.idx_name, v_spec.tbl, v_missing_cols;
    END IF;

    -- 创建/核对前从目标表捕获预期键列的实际类型 OID、typmod 与列级 collation（用于创建后复核和既有索引核验）
    SELECT ARRAY(SELECT a.atttypid::oid FROM unnest(v_exp_key_attnums) WITH ORDINALITY AS k(attnum, ord)
                   JOIN pg_attribute a ON a.attrelid = v_target_oid AND a.attnum = k.attnum ORDER BY k.ord),
           ARRAY(SELECT a.atttypmod::int4 FROM unnest(v_exp_key_attnums) WITH ORDINALITY AS k(attnum, ord)
                   JOIN pg_attribute a ON a.attrelid = v_target_oid AND a.attnum = k.attnum ORDER BY k.ord),
           ARRAY(SELECT a.attcollation::oid FROM unnest(v_exp_key_attnums) WITH ORDINALITY AS k(attnum, ord)
                   JOIN pg_attribute a ON a.attrelid = v_target_oid AND a.attnum = k.attnum ORDER BY k.ord)
      INTO v_exp_key_atttypid, v_exp_key_atttypmod, v_exp_key_attcollation;

    -- 按每个键列实际数据类型解析默认 btree opclass 与预期 collation：
    --   domain 递归取基础类型；精确 opcintype 优先；否则仅接受 PostgreSQL IsBinaryCoercible 语义的隐式二进制兼容候选
    --   （pg_cast method='b' AND context='i'，以及 anyarray/anyenum/anyrange/record 等伪类型）；
    --   assignment-only（context='a'）绝不视为隐式兼容；preferred type 优先；无法唯一确定即报错。
    v_exp_class := ARRAY[]::oid[];
    v_exp_class_ns := ARRAY[]::text[];
    v_exp_coll := ARRAY[]::oid[];
    FOR v_key_attnum, v_key_ord IN
      SELECT k.attnum, k.ord::integer
        FROM unnest(v_exp_key_attnums) WITH ORDINALITY AS k(attnum, ord)
       ORDER BY k.ord
    LOOP
      SELECT a.atttypid, a.attcollation
        INTO v_col_type, v_col_coll
        FROM pg_attribute a
       WHERE a.attrelid = v_target_oid AND a.attnum = v_key_attnum;

      WITH RECURSIVE domain_chain AS (
        SELECT t.oid, t.typtype, t.typbasetype
          FROM pg_type t
         WHERE t.oid = v_col_type
        UNION ALL
        SELECT t.oid, t.typtype, t.typbasetype
          FROM domain_chain dc
          JOIN pg_type t ON t.oid = dc.typbasetype
         WHERE dc.typtype = 'd' AND dc.typbasetype <> 0
      ),
      base AS (
        SELECT t.oid, t.typcategory, t.typtype AS base_typtype, t.typelem, t.typlen
          FROM domain_chain dc
          JOIN pg_type t ON t.oid = dc.oid
         WHERE dc.typtype <> 'd'
         LIMIT 1
      ),
      candidates AS (
        SELECT o.oid, o.opcintype, o.opcname, ns.nspname,
               (o.opcintype = b.oid) AS is_exact,
               CASE WHEN o.opcintype = b.oid THEN false ELSE (
                 o.opcintype IN (SELECT pt.oid FROM pg_type pt WHERE pt.typnamespace = 'pg_catalog'::regnamespace AND pt.typname IN ('any', 'anyelement', 'anycompatible'))
                 OR (o.opcintype IN (SELECT pt.oid FROM pg_type pt WHERE pt.typnamespace = 'pg_catalog'::regnamespace AND pt.typname IN ('anyarray', 'anycompatiblearray'))
                     AND b.typelem <> 0 AND b.typlen = -1)
                 OR (o.opcintype IN (SELECT pt.oid FROM pg_type pt WHERE pt.typnamespace = 'pg_catalog'::regnamespace AND pt.typname IN ('anynonarray', 'anycompatiblenonarray'))
                     AND NOT (b.typelem <> 0 AND b.typlen = -1))
                 OR (o.opcintype IN (SELECT pt.oid FROM pg_type pt WHERE pt.typnamespace = 'pg_catalog'::regnamespace AND pt.typname = 'anyenum')
                     AND b.base_typtype = 'e')
                 OR (o.opcintype IN (SELECT pt.oid FROM pg_type pt WHERE pt.typnamespace = 'pg_catalog'::regnamespace AND pt.typname IN ('anyrange', 'anycompatiblerange'))
                     AND b.base_typtype = 'r')
                 OR (o.opcintype IN (SELECT pt.oid FROM pg_type pt WHERE pt.typnamespace = 'pg_catalog'::regnamespace AND pt.typname IN ('anymultirange', 'anycompatiblemultirange'))
                     AND b.base_typtype = 'm')
                 OR (o.opcintype IN (SELECT pt.oid FROM pg_type pt WHERE pt.typnamespace = 'pg_catalog'::regnamespace AND pt.typname = 'record')
                     AND b.base_typtype = 'c')
                 OR (o.opcintype IN (SELECT pt.oid FROM pg_type pt WHERE pt.typnamespace = 'pg_catalog'::regnamespace AND pt.typname = '_record')
                     AND b.typelem <> 0 AND b.typlen = -1
                     AND EXISTS (SELECT 1 FROM pg_type et WHERE et.oid = b.typelem AND et.typnamespace = 'pg_catalog'::regnamespace AND et.typtype = 'c'))
                 OR EXISTS (
                   SELECT 1 FROM pg_cast ca
                    WHERE ca.castsource = b.oid
                      AND ca.casttarget = o.opcintype
                      AND ca.castmethod = 'b'
                      AND ca.castcontext = 'i'
                 )
               ) END AS is_binary_compatible,
               (ct.typcategory = b.typcategory AND ct.typispreferred) AS is_preferred
          FROM base b
          CROSS JOIN pg_opclass o
          JOIN pg_am am ON am.oid = o.opcmethod
          JOIN pg_namespace ns ON ns.oid = o.opcnamespace
          JOIN pg_type ct ON ct.oid = o.opcintype
         WHERE o.opcdefault AND am.amname = 'btree'
      )
      SELECT (SELECT oid FROM base),
             (SELECT typcategory::text FROM base),
             (SELECT count(*) FROM candidates WHERE is_exact),
             (SELECT count(*) FROM candidates WHERE is_binary_compatible AND is_preferred),
             (SELECT count(*) FROM candidates WHERE is_binary_compatible AND NOT is_preferred),
             (SELECT oid FROM candidates WHERE is_exact ORDER BY oid LIMIT 1),
             (SELECT oid FROM candidates WHERE is_binary_compatible AND is_preferred ORDER BY oid LIMIT 1),
             (SELECT oid FROM candidates WHERE is_binary_compatible AND NOT is_preferred ORDER BY oid LIMIT 1),
             (SELECT string_agg(nspname || '.' || opcname, ', ' ORDER BY nspname, opcname)
                FROM candidates WHERE is_exact OR is_binary_compatible)
        INTO v_base_type, v_base_cat, v_exact_count, v_pref_count, v_compat_count,
             v_exact_oid, v_pref_oid, v_compat_oid, v_cand_list;

      IF v_base_type IS NULL THEN
        RAISE EXCEPTION '[010][INDEX_DEFAULT_OPCLASS_UNRESOLVED] 预期索引 % 的目标列 % 类型（%）（oid=%）无法解析基础类型，拒绝继续迁移（整笔事务回滚）。',
          v_spec.idx_name, v_key_attnum, v_col_type::regtype, v_col_type;
      END IF;

      IF v_exact_count > 1 THEN
        RAISE EXCEPTION '[010][INDEX_DEFAULT_OPCLASS_AMBIGUOUS] 预期索引 % 的目标列 % 类型 %（基础类型 %，类别 %）存在 % 个精确默认 btree opclass 候选（%），无法唯一确定；拒绝按 OID 任选，整笔事务回滚。',
          v_spec.idx_name, v_key_attnum, v_col_type::regtype, v_base_type::regtype, v_base_cat, v_exact_count, v_cand_list;
      ELSIF v_exact_count = 1 THEN
        v_resolved_oid := v_exact_oid;
      ELSIF v_pref_count > 1 THEN
        RAISE EXCEPTION '[010][INDEX_DEFAULT_OPCLASS_AMBIGUOUS] 预期索引 % 的目标列 % 类型 %（基础类型 %，类别 %）存在 % 个 preferred 隐式二进制兼容默认 btree opclass 候选（%），无法唯一确定；拒绝按 OID 任选，整笔事务回滚。',
          v_spec.idx_name, v_key_attnum, v_col_type::regtype, v_base_type::regtype, v_base_cat, v_pref_count, v_cand_list;
      ELSIF v_pref_count = 1 THEN
        v_resolved_oid := v_pref_oid;
      ELSIF v_compat_count > 1 THEN
        RAISE EXCEPTION '[010][INDEX_DEFAULT_OPCLASS_AMBIGUOUS] 预期索引 % 的目标列 % 类型 %（基础类型 %，类别 %）存在 % 个非 preferred 隐式二进制兼容默认 btree opclass 候选（%），无法唯一确定；拒绝按 OID 任选，整笔事务回滚。',
          v_spec.idx_name, v_key_attnum, v_col_type::regtype, v_base_type::regtype, v_base_cat, v_compat_count, v_cand_list;
      ELSIF v_compat_count = 1 THEN
        v_resolved_oid := v_compat_oid;
      ELSE
        RAISE EXCEPTION '[010][INDEX_DEFAULT_OPCLASS_UNRESOLVED] 无法为预期索引 % 的目标列 % 类型 %（基础类型 %，类别 %）解析默认 btree 操作符类：无精确匹配，且无隐式二进制兼容候选（assignment-only 转换不计入；候选=%），拒绝继续迁移（整笔事务回滚）。',
          v_spec.idx_name, v_key_attnum, v_col_type::regtype, v_base_type::regtype, v_base_cat, COALESCE(v_cand_list, '(none)');
      END IF;

      SELECT ns.nspname::text, o.opcname::text
        INTO v_resolved_ns, v_resolved_name
        FROM pg_opclass o
        JOIN pg_namespace ns ON ns.oid = o.opcnamespace
       WHERE o.oid = v_resolved_oid;
      v_exp_class := array_append(v_exp_class, v_resolved_oid);
      v_exp_class_ns := array_append(v_exp_class_ns, v_resolved_ns);
      v_exp_coll := array_append(v_exp_coll, v_col_coll::oid);
    END LOOP;

    -- 预期排序选项：010 的 DDL 均为默认 ASC NULLS LAST（btree indoption = 0）
    v_exp_option := array_fill(0::int2, ARRAY[cardinality(v_spec.cols)]);
    v_exp_pred := COALESCE(btrim(regexp_replace(v_spec.pred, '\s+', ' ', 'g')), '');

    SELECT c.oid, c.relkind INTO v_oid, v_relkind
      FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE n.nspname = 'public' AND c.relname = v_spec.idx_name
     LIMIT 1;

    IF v_oid IS NULL THEN
      -- 目标索引不存在：由 010 创建；随后必须重新读取系统目录复核，通过后才允许登记来源账本
      EXECUTE v_spec.ddl;
      v_created := true;
      SELECT c.oid, c.relkind INTO v_oid, v_relkind
        FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
       WHERE n.nspname = 'public' AND c.relname = v_spec.idx_name
       LIMIT 1;
      IF v_oid IS NULL THEN
        RAISE EXCEPTION '[010][INDEX_POST_CREATE_MISMATCH] 预期索引 % 创建后在系统目录中不可见，拒绝登记来源账本并整笔事务回滚。', v_spec.idx_name;
      END IF;
      IF v_relkind <> 'i' THEN
        RAISE EXCEPTION '[010][INDEX_POST_CREATE_MISMATCH] 预期索引 % 创建后对象类型不是索引（relkind=%），拒绝登记来源账本并整笔事务回滚。', v_spec.idx_name, v_relkind;
      END IF;
    ELSIF v_relkind <> 'i' THEN
      -- public 中存在同名非索引对象：明确报错，整笔事务回滚
      RAISE EXCEPTION '[010][INDEX_NAME_CONFLICT_NOT_INDEX] public.% 已存在但不是索引（relkind=%），拒绝继续迁移（整笔事务回滚）。', v_spec.idx_name, v_relkind;
    END IF;

    -- 从系统目录读取索引完整定义（新建与既有对象统一走同一结构化核验）
    SELECT i.indrelid, i.indisunique, i.indisprimary, i.indisexclusion, i.indisclustered, i.indisreplident,
           COALESCE((to_jsonb(i)->>'indnullsnotdistinct')::boolean, false), i.indimmediate,
           i.indisvalid, i.indisready, i.indislive,
           (i.indexprs IS NOT NULL),
           i.indnatts, i.indnkeyatts,
           ARRAY(SELECT k.attnum::int2 FROM unnest(i.indkey::int2[]) WITH ORDINALITY AS k(attnum, ord) ORDER BY k.ord),
           ARRAY(
             SELECT k.attnum::int2 FROM unnest(i.indkey::int2[]) WITH ORDINALITY AS k(attnum, ord)
              WHERE k.ord <= i.indnkeyatts ORDER BY k.ord
           ),
           ARRAY(
             SELECT k.attnum::int2 FROM unnest(i.indkey::int2[]) WITH ORDINALITY AS k(attnum, ord)
              WHERE k.ord > i.indnkeyatts ORDER BY k.ord
           ),
           ARRAY(SELECT cls.oc_oid::oid FROM unnest(i.indclass::oid[]) WITH ORDINALITY AS cls(oc_oid, ord) ORDER BY cls.ord),
           (SELECT array_agg(ocp_ns.nspname::text ORDER BY cls.ord)
              FROM unnest(i.indclass::oid[]) WITH ORDINALITY AS cls(oc_oid, ord)
              JOIN pg_opclass ocp ON ocp.oid = cls.oc_oid
              JOIN pg_namespace ocp_ns ON ocp_ns.oid = ocp.opcnamespace),
           (SELECT array_agg(ocp_ns.nspname::text || '.' || ocp.opcname ORDER BY cls.ord)
              FROM unnest(i.indclass::oid[]) WITH ORDINALITY AS cls(oc_oid, ord)
              JOIN pg_opclass ocp ON ocp.oid = cls.oc_oid
              JOIN pg_namespace ocp_ns ON ocp_ns.oid = ocp.opcnamespace),
           ARRAY(SELECT c.oid::oid FROM unnest(i.indcollation::oid[]) WITH ORDINALITY AS c(oid, ord) ORDER BY c.ord),
           (SELECT array_agg(CASE WHEN col.oid::oid = 0 THEN '0' ELSE cn.nspname::text || '.' || co.collname::text END ORDER BY col.ord)
              FROM unnest(i.indcollation::oid[]) WITH ORDINALITY AS col(oid, ord)
              LEFT JOIN pg_collation co ON co.oid = col.oid
              LEFT JOIN pg_namespace cn ON cn.oid = co.collnamespace),
           ARRAY(SELECT o.opt::int2 FROM unnest(i.indoption::int2[]) WITH ORDINALITY AS o(opt, ord) ORDER BY o.ord),
           COALESCE(btrim(regexp_replace(pg_get_expr(i.indpred, i.indrelid), '\s+', ' ', 'g')), ''),
           am.amname,
           ic.relnamespace::regnamespace::text,
           ic.relname::text,
           tc.relnamespace::regnamespace::text,
           tc.relname::text,
           pg_get_userbyid(ic.relowner)::text,
           ARRAY(
             SELECT CASE WHEN k.attnum = 0 THEN 0::oid ELSE a.atttypid END
               FROM unnest(i.indkey::int2[]) WITH ORDINALITY AS k(attnum, ord)
               LEFT JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = k.attnum AND k.attnum > 0
              WHERE k.ord <= i.indnkeyatts ORDER BY k.ord
           )::oid[],
           ARRAY(
             SELECT CASE WHEN k.attnum = 0 THEN NULL::int4 ELSE a.atttypmod END
               FROM unnest(i.indkey::int2[]) WITH ORDINALITY AS k(attnum, ord)
               LEFT JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = k.attnum AND k.attnum > 0
              WHERE k.ord <= i.indnkeyatts ORDER BY k.ord
           )::int4[],
           ARRAY(
             SELECT CASE WHEN k.attnum = 0 THEN 0::oid ELSE a.attcollation END
               FROM unnest(i.indkey::int2[]) WITH ORDINALITY AS k(attnum, ord)
               LEFT JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = k.attnum AND k.attnum > 0
              WHERE k.ord <= i.indnkeyatts ORDER BY k.ord
           )::oid[],
           ARRAY(
             SELECT COALESCE(a.attname::text, '')
               FROM unnest(i.indkey::int2[]) WITH ORDINALITY AS k(attnum, ord)
               LEFT JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = k.attnum
              WHERE k.ord > i.indnkeyatts ORDER BY k.ord
           ),
           COALESCE(btrim(regexp_replace(pg_get_expr(i.indexprs, i.indrelid), '\s+', ' ', 'g')), ''),
           COALESCE((SELECT array_agg(x ORDER BY x) FROM unnest(ic.reloptions) AS x), ARRAY[]::text[]),
           EXISTS (
             SELECT 1 FROM pg_attribute ia
              WHERE ia.attrelid = i.indexrelid AND ia.attnum > 0 AND ia.attnum <= i.indnkeyatts
                AND ia.attoptions IS NOT NULL
           )
      INTO v_indrelid, v_unique, v_primary, v_exclusion, v_clustered, v_replident,
           v_nullsnotdistinct, v_immediate, v_indisvalid, v_indisready, v_indislive, v_has_expr,
           v_natts, v_nkeyattrs, v_indkey, v_key_attnums, v_include_attnums,
           v_indclass, v_indclass_ns, v_indclass_names,
           v_indcollation, v_indcollation_names, v_indoption, v_pred, v_am,
           v_idx_schema, v_idx_name, v_tbl_schema, v_tbl_name, v_index_owner,
           v_key_atttypid, v_key_atttypmod, v_key_attcollation, v_include_attnames,
           v_expr_text, v_reloptions, v_opclass_options_present
        FROM pg_index i
        JOIN pg_class ic ON ic.oid = i.indexrelid
        JOIN pg_class tc ON tc.oid = i.indrelid
        JOIN pg_am am ON am.oid = ic.relam
       WHERE i.indexrelid = v_oid;

    IF v_indrelid <> v_target_oid THEN
      IF v_created THEN
        RAISE EXCEPTION '[010][INDEX_POST_CREATE_MISMATCH] 预期索引 % 创建后归属表为 %，与预期 public.% 不一致，拒绝登记来源账本并整笔事务回滚。',
          v_spec.idx_name, v_indrelid::regclass, v_spec.tbl;
      END IF;
      RAISE EXCEPTION '[010][INDEX_NAME_CONFLICT_OTHER_TABLE] 同名索引 public.% 属于 %，但 010 预期归属 public.%：拒绝跳过并整笔迁移回滚。',
        v_spec.idx_name, v_indrelid::regclass, v_spec.tbl;
    END IF;

    IF v_idx_schema IS DISTINCT FROM 'public'
       OR v_idx_name IS DISTINCT FROM v_spec.idx_name
       OR v_tbl_schema IS DISTINCT FROM 'public'
       OR v_tbl_name IS DISTINCT FROM v_spec.tbl THEN
      IF v_created THEN
        RAISE EXCEPTION '[010][INDEX_POST_CREATE_MISMATCH] 预期索引 % 创建后归属（index_schema=% index_name=% table_schema=% table_name=%）与预期 public.% / public.% 不一致，拒绝登记来源账本并整笔事务回滚。',
          v_spec.idx_name, v_idx_schema, v_idx_name, v_tbl_schema, v_tbl_name, v_spec.idx_name, v_spec.tbl;
      END IF;
      RAISE EXCEPTION '[010][INDEX_DEFINITION_MISMATCH] 目标索引 % 实际归属（index_schema=% index_name=% table_schema=% table_name=%）与预期 public.% / public.% 不一致，拒绝继续迁移并整笔事务回滚。',
        v_spec.idx_name, v_idx_schema, v_idx_name, v_tbl_schema, v_tbl_name, v_spec.idx_name, v_spec.tbl;
    END IF;

    IF v_unique IS DISTINCT FROM v_spec.is_unique
       OR v_primary IS DISTINCT FROM false
       OR v_exclusion IS DISTINCT FROM false
       OR v_clustered IS DISTINCT FROM false
       OR v_replident IS DISTINCT FROM false
       OR v_nullsnotdistinct IS DISTINCT FROM false
       OR v_immediate IS DISTINCT FROM true
       OR v_indisvalid IS DISTINCT FROM true
       OR v_indisready IS DISTINCT FROM true
       OR v_indislive IS DISTINCT FROM true
       OR v_am IS DISTINCT FROM 'btree'
       OR v_has_expr IS DISTINCT FROM false
       OR v_nkeyattrs IS DISTINCT FROM cardinality(v_spec.cols)
       OR v_natts IS DISTINCT FROM cardinality(v_spec.cols)
       OR v_include_attnums IS DISTINCT FROM ARRAY[]::int2[]
       OR v_key_attnums IS DISTINCT FROM v_exp_key_attnums
       OR v_key_atttypid IS DISTINCT FROM v_exp_key_atttypid
       OR v_key_atttypmod IS DISTINCT FROM v_exp_key_atttypmod
       OR v_key_attcollation IS DISTINCT FROM v_exp_key_attcollation
       OR v_indclass IS DISTINCT FROM v_exp_class
       OR v_indclass_ns IS DISTINCT FROM v_exp_class_ns
       OR v_indcollation IS DISTINCT FROM v_exp_coll
       OR v_indoption IS DISTINCT FROM v_exp_option
       OR v_pred IS DISTINCT FROM v_exp_pred
       OR v_reloptions IS DISTINCT FROM ARRAY[]::text[]
       OR v_opclass_options_present IS DISTINCT FROM false THEN
      IF v_created THEN
        RAISE EXCEPTION '[010][INDEX_POST_CREATE_MISMATCH] 索引 % 创建后系统目录完整定义复核失败（实际 table=% unique=% primary=% exclusion=% clustered=% replident=% nnd=% immediate=% valid=% ready=% live=% expr=% am=% key_attnums=% nkeys=% natts=% include_attnums=% opclass=% opclass_ns=% collation=% indoption=% options=% pred=[%]；预期 table=public.% unique=% key_attnums=% include=[] opclass=% opclass_ns=% collation=% indoption=% pred=[%]）：拒绝写入来源账本并整笔事务回滚。',
          v_spec.idx_name, v_indrelid::regclass, v_unique, v_primary, v_exclusion, v_clustered, v_replident, v_nullsnotdistinct, v_immediate,
          v_indisvalid, v_indisready, v_indislive, v_has_expr, v_am, v_key_attnums, v_nkeyattrs, v_natts, v_include_attnums,
          v_indclass_names, v_indclass_ns, v_indcollation, v_indoption, v_opclass_options_present, v_pred,
          v_spec.tbl, v_spec.is_unique, v_exp_key_attnums, v_exp_class, v_exp_class_ns, v_exp_coll, v_exp_option, v_exp_pred;
      END IF;
      RAISE EXCEPTION '[010][INDEX_DEFINITION_MISMATCH] 目标表 public.% 已存在同名索引 %，但完整定义与 010 预期不一致（实际 unique=% primary=% exclusion=% clustered=% replident=% nnd=% immediate=% valid=% ready=% live=% expr=% am=% key_attnums=% nkeys=% natts=% include_attnums=% opclass=% opclass_ns=% collation=% indoption=% options=% pred=[%]；预期 unique=% key_attnums=% include=[] opclass=% opclass_ns=% collation=% indoption=% pred=[%]）：拒绝继续迁移并整笔事务回滚。',
        v_spec.tbl, v_spec.idx_name,
        v_unique, v_primary, v_exclusion, v_clustered, v_replident, v_nullsnotdistinct, v_immediate,
        v_indisvalid, v_indisready, v_indislive, v_has_expr, v_am, v_key_attnums, v_nkeyattrs, v_natts, v_include_attnums,
        v_indclass_names, v_indclass_ns, v_indcollation, v_indoption, v_opclass_options_present, v_pred,
        v_spec.is_unique, v_exp_key_attnums, v_exp_class, v_exp_class_ns, v_exp_coll, v_exp_option, v_exp_pred;
    END IF;

    IF v_created THEN
      -- 创建并复核通过后，登记来源账本（附规范化定义指纹；任何列类型/排序规则变化都会使后续回滚指纹不一致）
      v_fingerprint := jsonb_build_object(
        'fingerprint_version', 2,
        'index_schema', v_idx_schema,
        'index_name', v_idx_name,
        'table_schema', v_tbl_schema,
        'table_name', v_tbl_name,
        'index_owner', v_index_owner,
        'unique', v_unique,
        'primary', v_primary,
        'exclusion', v_exclusion,
        'clustered', v_clustered,
        'replident', v_replident,
        'nulls_not_distinct', v_nullsnotdistinct,
        'immediate', v_immediate,
        'valid', v_indisvalid,
        'ready', v_indisready,
        'live', v_indislive,
        'am', v_am,
        'nkeyattrs', v_nkeyattrs,
        'natts', v_natts,
        'indkey', to_jsonb(v_indkey),
        'key_attnums', to_jsonb(v_key_attnums),
        'include_attnums', to_jsonb(v_include_attnums),
        'include_attnames', to_jsonb(v_include_attnames),
        'key_atttypid', to_jsonb(v_key_atttypid),
        'key_atttypmod', to_jsonb(v_key_atttypmod),
        'key_attcollation', to_jsonb(v_key_attcollation),
        'opclass_oid', to_jsonb(v_indclass),
        'opclass_names', to_jsonb(v_indclass_names),
        'opclass_ns', to_jsonb(v_indclass_ns),
        'indcollation_oid', to_jsonb(v_indcollation),
        'collation_names', to_jsonb(v_indcollation_names),
        'indoption', to_jsonb(v_indoption),
        'has_expr', v_has_expr,
        'expr_text', v_expr_text,
        'pred', v_pred,
        'reloptions', to_jsonb(v_reloptions),
        'opclass_options_present', v_opclass_options_present
      )::text;
      INSERT INTO public.migration_010_created_objects (object_type, object_name, definition_fingerprint)
      VALUES ('index', format('public.%s', v_spec.idx_name), v_fingerprint)
      ON CONFLICT (object_type, object_name)
      DO UPDATE SET definition_fingerprint = EXCLUDED.definition_fingerprint;
      RAISE NOTICE '[010][INDEX_CREATED_AND_VERIFIED] public.% 创建后系统目录复核通过并登记 010 来源账本。', v_spec.idx_name;
    ELSE
      -- 目标表同名索引完整定义完全一致：历史既有对象，保留且不登记来源（010 未创建它）
      RAISE NOTICE '[010][INDEX_PRESENT_EXACT] public.% 已存在完整定义完全一致的索引，保留且不写入来源账本。', v_spec.idx_name;
    END IF;
  END LOOP;
END $mig$;