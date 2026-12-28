SELECT jsonb_pretty(jsonb_build_object(
 'hazards_columns',(SELECT jsonb_agg(column_name ORDER BY ordinal_position) FROM information_schema.columns WHERE table_schema='public' AND table_name='hazards'),
 'gir_columns',(SELECT jsonb_agg(column_name ORDER BY ordinal_position) FROM information_schema.columns WHERE table_schema='public' AND table_name='grid_inspection_records'),
 'hazards_rows',(SELECT count(*) FROM public.hazards),
 'gir_rows',(SELECT count(*) FROM public.grid_inspection_records),
 'indexes',(SELECT jsonb_agg(indexname ORDER BY indexname) FROM pg_indexes WHERE schemaname='public' AND tablename IN ('hazards','grid_inspection_records','mobile_dispatch_tasks'))));
