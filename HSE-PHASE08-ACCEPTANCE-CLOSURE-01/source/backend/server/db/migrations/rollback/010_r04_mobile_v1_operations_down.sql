-- HSE-DB-PRODUCTION-CLOSURE-SPRINT-07 · WP-A
-- 回滚 / 补偿脚本 for 010_r04_mobile_v1_operations.sql
-- （由 run-migrations.cjs --down 010 在单事务内执行，也可由 psql 直接执行；全部逻辑位于单个 DO 块，异常即整体回滚）
--
-- 设计原则（Sprint-07 修复「历史既有同名空列/同名索引被误删」的结构性风险）：
--   1) 不再以「对象当前有没有数据 / 是否为空」判断归属，而只认 010 写入的来源账本
--      public.migration_010_created_objects（object_type ∈ column/index/table）。
--      —— 010 执行前就存在的历史列/索引/表不会进入账本 → 本脚本永不 DROP / ALTER 它们；
--      —— 历史既有同名约束：010 不在历史表上新增约束，本脚本不包含任何 DROP CONSTRAINT，故天然不受影响。
--   2) 来源账本缺失（表不存在 / 结构异常 / 无法确认对象来源）→ 拒绝破坏性回滚（RAISE EXCEPTION，零 DDL）。
--   3) 只撤销「账本登记为 010 创建」且「不含任何业务数据」的对象：
--      —— 账本登记的列：仅当该列在全部行上都为 NULL 或等于列默认值时才允许 DROP COLUMN；
--      —— 账本登记的表：仅 mobile_dispatch_tasks 且表为空（0 行）时才 DROP TABLE；
--      —— 账本登记的索引：存在才 DROP INDEX，不存在则跳过（容忍回滚中断后的重复执行）。
--   4) hazards / grid_inspection_records 两张表本体【永不 DROP】（即使由 010 创建也保留，仅撤销其登记列/索引）。
--   5) 任一登记对象已被业务数据使用 → 不删除任何对象、不删除任何数据，抛出 [COMPENSATION_MODE]
--      → 进入「保表保列补偿模式」：保留增量 Schema + 回退应用代码 / 前滚修复；schema_migrations 账本保留。
--   6) 幂等 / 可重入：成功回滚后账本中已撤销对象的记录被清除，再次执行是空操作；
--      若上次执行被中断留下部分对象缺失，本次按「对象不存在则跳过并清理账本记录」继续完成，不产生二次破坏。
--   7) 不可逆说明：DROP COLUMN / DROP TABLE 不可逆；但本脚本只对其上从未写入任何非默认数据的对象执行，
--      因此不存在需要恢复的业务数据；有数据时一律拒绝并走补偿模式或人工评审 + 备份恢复。

DO $rb$
DECLARE
  v_prov regclass := to_regclass('public.migration_010_created_objects');
  v_rec record;
  v_prov_count bigint := 0;
  v_issues text := '';
  v_dropped_idx text := '';
  v_dropped_col text := '';
  v_dropped_tbl text := '';
  v_schema text;
  v_tbl text;
  v_col text;
  v_cnt bigint;
  v_rows bigint;
  v_def text;
  v_has_col boolean;
  v_rel regclass;
  v_has_ledger boolean := false;
  v_idx_spec record;
  v_idx_oid oid;
  v_idx_relkind "char";
  v_idx_target_oid oid;
  v_idx_indrelid oid;
  v_idx_unique boolean;
  v_idx_valid boolean;
  v_idx_ready boolean;
  v_idx_live boolean;
  v_idx_expr boolean;
  v_idx_keys text[];
  v_idx_natts integer;
  v_idx_nkey integer;
  v_idx_key_attnums int2[];
  v_idx_inc_attnums int2[];
  v_idx_exp_keys int2[];
  v_idx_exp_key_count integer;
  v_idx_exp_class oid[];
  v_idx_exp_class_ns text[];
  v_idx_class oid[];
  v_idx_class_ns text[];
  v_idx_class_names text[];
  v_idx_exp_coll oid[];
  v_idx_coll oid[];
  v_idx_exp_opt int2[];
  v_idx_opt int2[];
  v_idx_pred text;
  v_idx_exp_pred text;
  v_idx_am text;
  v_idx_primary boolean;
  v_idx_exclusion boolean;
  v_idx_clustered boolean;
  v_idx_replident boolean;
  v_idx_nullsnotdistinct boolean;
  v_idx_immediate boolean;
  v_idx_opclass_options_present boolean;
  v_idx_coll_names text[];
  v_idx_fingerprint text;
  v_idx_schema text;
  v_idx_name text;
  v_idx_tbl_schema text;
  v_idx_tbl_name text;
  v_idx_owner text;
  v_idx_indkey int2[];
  v_idx_key_atttypid oid[];
  v_idx_key_atttypmod int4[];
  v_idx_key_attcollation oid[];
  v_idx_inc_names text[];
  v_idx_expr_text text;
  v_idx_reloptions text[];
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
  -- (0) 来源账本存在性：缺失即无法确认对象来源 → 拒绝破坏性回滚
  IF v_prov IS NULL THEN
    RAISE EXCEPTION '[010 rollback][UNKNOWN_ORIGIN] 未找到 010 对象来源账本 public.migration_010_created_objects，无法确认哪些对象由 010 创建。拒绝任何破坏性回滚；本次未执行任何 DDL/DML。请先完成只读元数据核验（WP-C 检查 SQL）并人工评审补偿/恢复方案。';
  END IF;

  -- 账本结构完整性校验
  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
     WHERE table_schema = 'public' AND table_name = 'migration_010_created_objects'
       AND column_name = 'object_type'
  ) OR NOT EXISTS (
    SELECT 1 FROM information_schema.columns
     WHERE table_schema = 'public' AND table_name = 'migration_010_created_objects'
       AND column_name = 'object_name'
  ) OR NOT EXISTS (
    SELECT 1 FROM information_schema.columns
     WHERE table_schema = 'public' AND table_name = 'migration_010_created_objects'
       AND column_name = 'definition_fingerprint'
  ) THEN
    RAISE EXCEPTION '[010 rollback][UNKNOWN_ORIGIN] 010 对象来源账本结构不完整（或为缺少 definition_fingerprint 完整定义指纹的旧候选账本），无法确认 010 索引完整定义，拒绝破坏性回滚（零 DDL）。';
  END IF;

  IF to_regclass('public.schema_migrations') IS NOT NULL THEN
    SELECT EXISTS (SELECT 1 FROM public.schema_migrations WHERE version = '010') INTO v_has_ledger;
  END IF;

  SELECT count(*) INTO v_prov_count FROM public.migration_010_created_objects;

  -- 账本为空：可能是 010 从未应用、或 010 的全部目标对象在应用前已存在、或上次已成功回滚 → 幂等空操作
  IF v_prov_count = 0 THEN
    RAISE NOTICE '[010 rollback][NOOP] 来源账本无 010 创建对象记录（ledger010=%），无需破坏性回滚；hazards/grid_inspection_records 表本体保持不动。', v_has_ledger;
    RETURN;
  END IF;

  -- (1) 逐条校验账本登记对象（先全量校验，后统一撤销；校验不通过则任何对象都不动）
  FOR v_rec IN
    SELECT object_type, object_name, definition_fingerprint FROM public.migration_010_created_objects
     ORDER BY object_type, object_name
  LOOP
    IF v_rec.object_type = 'column' THEN
      -- 规范名 public.<table>.<column>
      v_schema := split_part(v_rec.object_name, '.', 1);
      v_tbl    := split_part(v_rec.object_name, '.', 2);
      v_col    := split_part(v_rec.object_name, '.', 3);
      IF v_schema <> 'public' OR v_tbl = '' OR v_col = '' OR split_part(v_rec.object_name, '.', 4) <> '' THEN
        RAISE EXCEPTION '[010 rollback][UNKNOWN_ORIGIN] 来源账本列名不规范：%，拒绝破坏性回滚（零 DDL）。', v_rec.object_name;
      END IF;
      v_rel := to_regclass(format('%I.%I', v_schema, v_tbl));
      CONTINUE WHEN v_rel IS NULL; -- 表不存在（异常/中断状态）：无对象可删，稍后清理账本记录
      SELECT EXISTS (
        SELECT 1 FROM pg_attribute
         WHERE attrelid = v_rel AND attname = v_col AND attnum > 0 AND NOT attisdropped
      ), (
        SELECT pg_get_expr(ad.adbin, ad.adrelid)
          FROM pg_attribute a
          LEFT JOIN pg_attrdef ad ON ad.adrelid = a.attrelid AND ad.adnum = a.attnum
         WHERE a.attrelid = v_rel AND a.attname = v_col AND a.attnum > 0 AND NOT a.attisdropped
         LIMIT 1
      ) INTO v_has_col, v_def;
      CONTINUE WHEN NOT v_has_col; -- 列已不存在（中断恢复）：稍后清理账本记录
      IF v_def IS NULL THEN
        EXECUTE format('SELECT count(*) FROM %I.%I WHERE %I IS NOT NULL', v_schema, v_tbl, v_col) INTO v_cnt;
      ELSE
        -- 默认值（如 '[]'::jsonb / 'submitted'）不算业务数据；任何偏离默认值的写入才算
        EXECUTE format('SELECT count(*) FROM %I.%I WHERE %I IS DISTINCT FROM (%s)', v_schema, v_tbl, v_col, v_def) INTO v_cnt;
      END IF;
      IF v_cnt > 0 THEN
        v_issues := v_issues || format('column %s(%s rows); ', v_rec.object_name, v_cnt);
      END IF;

    ELSIF v_rec.object_type = 'table' THEN
      v_schema := split_part(v_rec.object_name, '.', 1);
      v_tbl    := split_part(v_rec.object_name, '.', 2);
      IF v_schema <> 'public' OR v_tbl = '' OR split_part(v_rec.object_name, '.', 3) <> '' THEN
        RAISE EXCEPTION '[010 rollback][UNKNOWN_ORIGIN] 来源账本表名不规范：%，拒绝破坏性回滚（零 DDL）。', v_rec.object_name;
      END IF;
      -- hazards / grid_inspection_records 表本体永不 DROP（即使由 010 创建）：不参与数据阻断，回滚时保留
      IF v_tbl IN ('hazards', 'grid_inspection_records') THEN
        CONTINUE;
      END IF;
      CONTINUE WHEN to_regclass(format('%I.%I', v_schema, v_tbl)) IS NULL;
      EXECUTE format('SELECT count(*) FROM %I.%I', v_schema, v_tbl) INTO v_rows;
      IF v_rows > 0 THEN
        v_issues := v_issues || format('table %s(%s rows); ', v_rec.object_name, v_rows);
      END IF;

    ELSIF v_rec.object_type = 'index' THEN
      v_schema := split_part(v_rec.object_name, '.', 1);
      v_tbl    := split_part(v_rec.object_name, '.', 2);
      IF v_schema <> 'public' OR v_tbl = '' OR split_part(v_rec.object_name, '.', 3) <> '' THEN
        RAISE EXCEPTION '[010 rollback][UNKNOWN_ORIGIN] 来源账本索引名不规范：%，拒绝破坏性回滚（零 DDL）。', v_rec.object_name;
      END IF;

-- Sprint-07-FIX01：回滚只能删除「账本登记为 010 创建」且「当前定义仍与 010 预期完全一致」的索引。
      -- Sprint-07-FIX02：完整定义核验补齐操作符类/命名空间、排序规则、indoption（ASC/DESC、NULLS FIRST/LAST）、
      --                  indisvalid/indisready/indislive、表达式索引、INCLUDE 列、键字段数量/顺序；
      --                  任一属性被人工改变、索引被替换、迁移到其他表、或账本索引名不在预期清单内 → 来源无法确认，
      --                  拒绝删除（全量校验阶段即报错，零 DDL，保留账本和全部现有对象）。
      SELECT * INTO v_idx_spec
        FROM (VALUES
          ('ux_hazards_client_request_id',        'hazards',                 true,  ARRAY['client_request_id']::text[],                          '(client_request_id IS NOT NULL)'::text),
          ('idx_hazards_township',                'hazards',                 false, ARRAY['township']::text[],                                  NULL::text),
          ('idx_hazards_submitter',               'hazards',                 false, ARRAY['submitter_employee_id']::text[],                    NULL::text),
          ('idx_hazards_assignee',                'hazards',                 false, ARRAY['assigned_to_employee_id']::text[],                  NULL::text),
          ('ux_gir_client_request_id',            'grid_inspection_records', true,  ARRAY['client_request_id']::text[],                          '(client_request_id IS NOT NULL)'::text),
          ('idx_gir_submitter',                   'grid_inspection_records', false, ARRAY['submitter_employee_id']::text[],                    NULL::text),
          ('idx_gir_town',                        'grid_inspection_records', false, ARRAY['town']::text[],                                     NULL::text),
          ('ux_mobile_dispatch_client_request_id','mobile_dispatch_tasks',   true,  ARRAY['client_request_id']::text[],                          '(client_request_id IS NOT NULL)'::text),
          ('idx_mobile_dispatch_assignee',        'mobile_dispatch_tasks',   false, ARRAY['assignee_employee_id', 'status']::text[],           NULL::text),
          ('idx_mobile_dispatch_assigner',        'mobile_dispatch_tasks',   false, ARRAY['assigner_employee_id', 'status']::text[],           NULL::text),
          ('idx_mobile_dispatch_record',          'mobile_dispatch_tasks',   false, ARRAY['record_type', 'record_id']::text[],                 NULL::text)
        ) AS t(idx_name, tbl, is_unique, cols, pred)
       WHERE t.idx_name = v_tbl;
      IF NOT FOUND THEN
        RAISE EXCEPTION '[010 rollback][UNKNOWN_ORIGIN] 来源账本登记的索引 % 不在 010 预期索引清单内，无法确认其来源与定义，拒绝删除（零 DDL）。', v_rec.object_name;
      END IF;

      SELECT c.oid, c.relkind INTO v_idx_oid, v_idx_relkind
        FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
       WHERE n.nspname = 'public' AND c.relname = v_tbl
       LIMIT 1;
      CONTINUE WHEN v_idx_oid IS NULL; -- 索引已不存在（上次回滚中断）：无对象可删，稍后清理账本记录

      IF v_idx_relkind <> 'i' THEN
        RAISE EXCEPTION '[010 rollback][UNKNOWN_ORIGIN] 来源账本登记的索引 % 当前不是索引对象（relkind=%），来源无法确认，拒绝删除（零 DDL）。', v_rec.object_name, v_idx_relkind;
      END IF;
      v_idx_target_oid := to_regclass(format('public.%I', v_idx_spec.tbl))::oid;
      IF v_idx_target_oid IS NULL THEN
        RAISE EXCEPTION '[010 rollback][UNKNOWN_ORIGIN] 来源账本登记的索引 % 的预期目标表 public.% 不存在，无法确认仍为 010 创建，拒绝删除（零 DDL）。', v_rec.object_name, v_idx_spec.tbl;
      END IF;

      -- 依据预期目标表实际列（字段名+顺序）推导预期键 attnum 数组
      SELECT array_agg(a.attnum::int2 ORDER BY u.ord), count(*)
        INTO v_idx_exp_keys, v_idx_exp_key_count
        FROM unnest(v_idx_spec.cols) WITH ORDINALITY AS u(colname, ord)
        JOIN pg_attribute a
          ON a.attrelid = v_idx_target_oid AND a.attname = u.colname AND a.attnum > 0 AND NOT a.attisdropped;
      IF v_idx_exp_key_count IS DISTINCT FROM cardinality(v_idx_spec.cols) THEN
        RAISE EXCEPTION '[010 rollback][UNKNOWN_ORIGIN] 来源账本登记的索引 % 的预期目标列在 public.% 中不完整或不存在，无法确认其定义仍与 010 一致，拒绝删除（零 DDL）。', v_rec.object_name, v_idx_spec.tbl;
      END IF;

      -- Sprint-07-FIX04：按 PostgreSQL GetDefaultOpClass 语义解析默认 btree opclass 与预期 collation：
      -- domain 取基础类型；精确匹配优先；仅接受隐式二进制兼容（castmethod='b' AND castcontext='i' / 伪类型）；
      -- assignment-only 不计入；preferred type 优先；无法唯一确定即拒绝删除（零 DDL）。
      v_idx_exp_class := ARRAY[]::oid[];
      v_idx_exp_class_ns := ARRAY[]::text[];
      v_idx_exp_coll := ARRAY[]::oid[];
      FOR v_key_attnum, v_key_ord IN
        SELECT k.attnum, k.ord::integer
          FROM unnest(v_idx_exp_keys) WITH ORDINALITY AS k(attnum, ord)
         ORDER BY k.ord
      LOOP
        SELECT a.atttypid, a.attcollation
          INTO v_col_type, v_col_coll
          FROM pg_attribute a
         WHERE a.attrelid = v_idx_target_oid AND a.attnum = v_key_attnum;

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
          RAISE EXCEPTION '[010 rollback][UNKNOWN_ORIGIN] 来源账本登记的索引 % 的目标列 %（类型 oid=%）无法解析基础类型，无法确认其定义，拒绝删除（零 DDL）。', v_rec.object_name, v_key_attnum, v_col_type;
        END IF;
        IF v_exact_count > 1 THEN
          RAISE EXCEPTION '[010 rollback][UNKNOWN_ORIGIN] 来源账本登记的索引 % 的目标列 % 类型 %（基础类型 %，类别 %）存在 % 个精确默认 btree opclass 候选（%），无法唯一确定；拒绝删除（零 DDL）。',
            v_rec.object_name, v_key_attnum, v_col_type::regtype, v_base_type::regtype, v_base_cat, v_exact_count, v_cand_list;
        ELSIF v_exact_count = 1 THEN
          v_resolved_oid := v_exact_oid;
        ELSIF v_pref_count > 1 THEN
          RAISE EXCEPTION '[010 rollback][UNKNOWN_ORIGIN] 来源账本登记的索引 % 的目标列 % 类型 %（基础类型 %，类别 %）存在 % 个 preferred 隐式二进制兼容默认 btree opclass 候选（%），无法唯一确定；拒绝删除（零 DDL）。',
            v_rec.object_name, v_key_attnum, v_col_type::regtype, v_base_type::regtype, v_base_cat, v_pref_count, v_cand_list;
        ELSIF v_pref_count = 1 THEN
          v_resolved_oid := v_pref_oid;
        ELSIF v_compat_count > 1 THEN
          RAISE EXCEPTION '[010 rollback][UNKNOWN_ORIGIN] 来源账本登记的索引 % 的目标列 % 类型 %（基础类型 %，类别 %）存在 % 个非 preferred 隐式二进制兼容默认 btree opclass 候选（%），无法唯一确定；拒绝删除（零 DDL）。',
            v_rec.object_name, v_key_attnum, v_col_type::regtype, v_base_type::regtype, v_base_cat, v_compat_count, v_cand_list;
        ELSIF v_compat_count = 1 THEN
          v_resolved_oid := v_compat_oid;
        ELSE
          RAISE EXCEPTION '[010 rollback][UNKNOWN_ORIGIN] 无法为来源账本登记的索引 % 的目标列 % 类型 %（基础类型 %，类别 %）解析默认 btree 操作符类：无精确匹配且无隐式二进制兼容候选（assignment-only 不计入；候选=%），无法确认其定义，拒绝删除（零 DDL）。',
            v_rec.object_name, v_key_attnum, v_col_type::regtype, v_base_type::regtype, v_base_cat, COALESCE(v_cand_list, '(none)');
        END IF;

        SELECT ns.nspname::text, o.opcname::text
          INTO v_resolved_ns, v_resolved_name
          FROM pg_opclass o
          JOIN pg_namespace ns ON ns.oid = o.opcnamespace
         WHERE o.oid = v_resolved_oid;
        v_idx_exp_class := array_append(v_idx_exp_class, v_resolved_oid);
        v_idx_exp_class_ns := array_append(v_idx_exp_class_ns, v_resolved_ns);
        v_idx_exp_coll := array_append(v_idx_exp_coll, v_col_coll::oid);
      END LOOP;
      v_idx_exp_opt := array_fill(0::int2, ARRAY[cardinality(v_idx_spec.cols)]);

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
          INTO v_idx_indrelid, v_idx_unique, v_idx_primary, v_idx_exclusion, v_idx_clustered, v_idx_replident,
               v_idx_nullsnotdistinct, v_idx_immediate, v_idx_valid, v_idx_ready, v_idx_live, v_idx_expr,
               v_idx_natts, v_idx_nkey, v_idx_indkey, v_idx_key_attnums, v_idx_inc_attnums,
               v_idx_class, v_idx_class_ns, v_idx_class_names,
               v_idx_coll, v_idx_coll_names, v_idx_opt, v_idx_pred, v_idx_am,
               v_idx_schema, v_idx_name, v_idx_tbl_schema, v_idx_tbl_name, v_idx_owner,
               v_idx_key_atttypid, v_idx_key_atttypmod, v_idx_key_attcollation, v_idx_inc_names,
               v_idx_expr_text, v_idx_reloptions, v_idx_opclass_options_present
          FROM pg_index i
          JOIN pg_class ic ON ic.oid = i.indexrelid
          JOIN pg_class tc ON tc.oid = i.indrelid
          JOIN pg_am am ON am.oid = ic.relam
         WHERE i.indexrelid = v_idx_oid;
      v_idx_exp_pred := COALESCE(btrim(regexp_replace(v_idx_spec.pred, '\s+', ' ', 'g')), '');
      IF v_idx_indrelid IS DISTINCT FROM v_idx_target_oid
         OR v_idx_schema IS DISTINCT FROM 'public'
         OR v_idx_name IS DISTINCT FROM v_idx_spec.idx_name
         OR v_idx_tbl_schema IS DISTINCT FROM 'public'
         OR v_idx_tbl_name IS DISTINCT FROM v_idx_spec.tbl
         OR v_idx_unique IS DISTINCT FROM v_idx_spec.is_unique
         OR v_idx_primary IS DISTINCT FROM false
         OR v_idx_exclusion IS DISTINCT FROM false
         OR v_idx_clustered IS DISTINCT FROM false
         OR v_idx_replident IS DISTINCT FROM false
         OR v_idx_nullsnotdistinct IS DISTINCT FROM false
         OR v_idx_immediate IS DISTINCT FROM true
         OR v_idx_valid IS DISTINCT FROM true
         OR v_idx_ready IS DISTINCT FROM true
         OR v_idx_live IS DISTINCT FROM true
         OR v_idx_am IS DISTINCT FROM 'btree'
         OR v_idx_expr IS DISTINCT FROM false
         OR v_idx_nkey IS DISTINCT FROM cardinality(v_idx_spec.cols)
         OR v_idx_natts IS DISTINCT FROM cardinality(v_idx_spec.cols)
         OR v_idx_inc_attnums IS DISTINCT FROM ARRAY[]::int2[]
         OR v_idx_key_attnums IS DISTINCT FROM v_idx_exp_keys
         OR v_idx_class IS DISTINCT FROM v_idx_exp_class
         OR v_idx_class_ns IS DISTINCT FROM v_idx_exp_class_ns
         OR v_idx_coll IS DISTINCT FROM v_idx_exp_coll
         OR v_idx_opt IS DISTINCT FROM v_idx_exp_opt
         OR v_idx_pred IS DISTINCT FROM v_idx_exp_pred
         OR v_idx_reloptions IS DISTINCT FROM ARRAY[]::text[]
         OR v_idx_opclass_options_present IS DISTINCT FROM false THEN
        RAISE EXCEPTION '[010 rollback][UNKNOWN_ORIGIN] 来源账本登记的索引 % 当前完整定义或归属已与 010 预期不一致（实际 index_schema=% index_name=% table_schema=% table_name=% unique=% primary=% exclusion=% clustered=% replident=% nnd=% immediate=% valid=% ready=% live=% expr=% am=% key_attnums=% nkeys=% natts=% include_attnums=% opclass=% opclass_ns=% collation=% indoption=% options=% reloptions=% pred=[%]；预期 index_schema=public index_name=% table_schema=public table_name=% unique=% key_attnums=% include=[] opclass=% opclass_ns=% collation=% indoption=% pred=[%]），无法确认仍为 010 创建，拒绝删除（零 DDL）。',
          v_rec.object_name, v_idx_schema, v_idx_name, v_idx_tbl_schema, v_idx_tbl_name,
          v_idx_unique, v_idx_primary, v_idx_exclusion, v_idx_clustered, v_idx_replident, v_idx_nullsnotdistinct, v_idx_immediate,
          v_idx_valid, v_idx_ready, v_idx_live, v_idx_expr, v_idx_am,
          v_idx_key_attnums, v_idx_nkey, v_idx_natts, v_idx_inc_attnums,
          v_idx_class_names, v_idx_class_ns, v_idx_coll, v_idx_opt, v_idx_opclass_options_present, v_idx_reloptions, v_idx_pred,
          v_idx_spec.idx_name, v_idx_spec.tbl, v_idx_spec.is_unique, v_idx_exp_keys, v_idx_exp_class, v_idx_exp_class_ns, v_idx_exp_coll, v_idx_exp_opt, v_idx_exp_pred;
      END IF;

      -- 将当前系统目录完整定义与 010 创建时登记的定义指纹比较：列类型/排序规则/opclass/排序选项等任一变化 → 拒绝删除
      v_idx_fingerprint := jsonb_build_object(
        'fingerprint_version', 2,
        'index_schema', v_idx_schema,
        'index_name', v_idx_name,
        'table_schema', v_idx_tbl_schema,
        'table_name', v_idx_tbl_name,
        'index_owner', v_idx_owner,
        'unique', v_idx_unique,
        'primary', v_idx_primary,
        'exclusion', v_idx_exclusion,
        'clustered', v_idx_clustered,
        'replident', v_idx_replident,
        'nulls_not_distinct', v_idx_nullsnotdistinct,
        'immediate', v_idx_immediate,
        'valid', v_idx_valid,
        'ready', v_idx_ready,
        'live', v_idx_live,
        'am', v_idx_am,
        'nkeyattrs', v_idx_nkey,
        'natts', v_idx_natts,
        'indkey', to_jsonb(v_idx_indkey),
        'key_attnums', to_jsonb(v_idx_key_attnums),
        'include_attnums', to_jsonb(v_idx_inc_attnums),
        'include_attnames', to_jsonb(v_idx_inc_names),
        'key_atttypid', to_jsonb(v_idx_key_atttypid),
        'key_atttypmod', to_jsonb(v_idx_key_atttypmod),
        'key_attcollation', to_jsonb(v_idx_key_attcollation),
        'opclass_oid', to_jsonb(v_idx_class),
        'opclass_names', to_jsonb(v_idx_class_names),
        'opclass_ns', to_jsonb(v_idx_class_ns),
        'indcollation_oid', to_jsonb(v_idx_coll),
        'collation_names', to_jsonb(v_idx_coll_names),
        'indoption', to_jsonb(v_idx_opt),
        'has_expr', v_idx_expr,
        'expr_text', v_idx_expr_text,
        'pred', v_idx_pred,
        'reloptions', to_jsonb(v_idx_reloptions),
        'opclass_options_present', v_idx_opclass_options_present
      )::text;
      IF v_rec.definition_fingerprint IS NULL THEN
        RAISE EXCEPTION '[010 rollback][UNKNOWN_ORIGIN] 来源账本登记的索引 % 缺少 010 创建时完整定义指纹，无法确认当前定义仍与 010 预期一致（可能为旧候选账本或来源不明），拒绝删除（零 DDL）。', v_rec.object_name;
      END IF;
      IF v_rec.definition_fingerprint IS DISTINCT FROM v_idx_fingerprint THEN
        RAISE EXCEPTION '[010 rollback][UNKNOWN_ORIGIN] 来源账本登记的索引 % 当前完整定义与 010 创建时定义指纹不一致（目标列类型/排序规则、opclass、排序选项、谓词或索引状态可能已变化/被人工替换），拒绝删除（零 DDL）。实际指纹=%；登记指纹=%',
          v_rec.object_name, v_idx_fingerprint, v_rec.definition_fingerprint;
      END IF;
      -- 仅到此处才在后续阶段 (3.1) 允许 DROP INDEX；索引不阻断数据校验

    ELSE
      RAISE EXCEPTION '[010 rollback][UNKNOWN_ORIGIN] 来源账本存在未知 object_type：%，拒绝破坏性回滚（零 DDL）。', v_rec.object_type;
    END IF;
  END LOOP;

  -- (2) 任一登记对象含业务数据 → 进入保表保列补偿模式：不删除任何对象/数据，账本与 schema_migrations 保留
  IF v_issues <> '' THEN
    RAISE EXCEPTION '[010 rollback][COMPENSATION_MODE] 010 创建的对象已被业务数据使用，拒绝破坏性回滚，进入「保表保列补偿模式」（保留增量 Schema + 回退应用代码 / 前滚修复）。检测到：%。本次未删除任何列/索引/表/数据，来源账本与 schema_migrations 账本保留。', v_issues;
  END IF;

  -- (3) 非破坏性撤销：只撤销来源账本登记为 010 创建的对象（逐对象执行，缺失对象容忍）
  -- 3.1 索引（先撤索引再撤列）
  FOR v_rec IN
    SELECT object_name FROM public.migration_010_created_objects
     WHERE object_type = 'index' ORDER BY object_name
  LOOP
    v_schema := split_part(v_rec.object_name, '.', 1);
    v_tbl    := split_part(v_rec.object_name, '.', 2);
    IF to_regclass(format('%I.%I', v_schema, v_tbl)) IS NOT NULL THEN
      EXECUTE format('DROP INDEX IF EXISTS %I.%I', v_schema, v_tbl);
      v_dropped_idx := v_dropped_idx || v_tbl || ' ';
    END IF;
    DELETE FROM public.migration_010_created_objects
     WHERE object_type = 'index' AND object_name = v_rec.object_name;
  END LOOP;

  -- 3.2 列（只撤账本登记的 010 新增列；表/列不存在则跳过）
  FOR v_rec IN
    SELECT object_name FROM public.migration_010_created_objects
     WHERE object_type = 'column' ORDER BY object_name
  LOOP
    v_schema := split_part(v_rec.object_name, '.', 1);
    v_tbl    := split_part(v_rec.object_name, '.', 2);
    v_col    := split_part(v_rec.object_name, '.', 3);
    v_rel := to_regclass(format('%I.%I', v_schema, v_tbl));
    IF v_rel IS NOT NULL AND EXISTS (
      SELECT 1 FROM pg_attribute
       WHERE attrelid = v_rel AND attname = v_col AND attnum > 0 AND NOT attisdropped
    ) THEN
      EXECUTE format('ALTER TABLE %I.%I DROP COLUMN %I', v_schema, v_tbl, v_col);
      v_dropped_col := v_dropped_col || v_tbl || '.' || v_col || ' ';
    END IF;
    DELETE FROM public.migration_010_created_objects
     WHERE object_type = 'column' AND object_name = v_rec.object_name;
  END LOOP;

  -- 3.3 表（仅 mobile_dispatch_tasks 可删；hazards / grid_inspection_records 永远保留，账本记录保留）
  FOR v_rec IN
    SELECT object_name FROM public.migration_010_created_objects
     WHERE object_type = 'table' ORDER BY object_name
  LOOP
    v_schema := split_part(v_rec.object_name, '.', 1);
    v_tbl    := split_part(v_rec.object_name, '.', 2);
    IF v_tbl IN ('hazards', 'grid_inspection_records') THEN
      RAISE NOTICE '[010 rollback][KEEP] 保留表本体 %（永不在 010 回滚中 DROP）', v_rec.object_name;
      CONTINUE;
    END IF;
    IF to_regclass(format('%I.%I', v_schema, v_tbl)) IS NOT NULL THEN
      EXECUTE format('DROP TABLE %I.%I', v_schema, v_tbl);
      v_dropped_tbl := v_dropped_tbl || v_tbl || ' ';
    END IF;
    DELETE FROM public.migration_010_created_objects
     WHERE object_type = 'table' AND object_name = v_rec.object_name;
  END LOOP;

  RAISE NOTICE '[010 rollback][DONE] 已按来源账本撤销：index=[%] column=[%] table=[%]；hazards/grid_inspection_records 表本体保留；来源账本保留。', v_dropped_idx, v_dropped_col, v_dropped_tbl;
END $rb$;