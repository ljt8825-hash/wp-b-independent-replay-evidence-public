SELECT jsonb_pretty(jsonb_build_object(
 'hazards_has_client_request_id', EXISTS(SELECT 1 FROM information_schema.columns WHERE table_schema='public' AND table_name='hazards' AND column_name='client_request_id'),
 'hazards_has_legacy_col', EXISTS(SELECT 1 FROM information_schema.columns WHERE table_schema='public' AND table_name='hazards' AND column_name='legacy_township_code'),
 'gir_has_payload', EXISTS(SELECT 1 FROM information_schema.columns WHERE table_schema='public' AND table_name='grid_inspection_records' AND column_name='payload'),
 'mdt_exists', to_regclass('public.mobile_dispatch_tasks') IS NOT NULL,
 'hazards_rows', (SELECT count(*) FROM public.hazards),
 'gir_rows', (SELECT count(*) FROM public.grid_inspection_records)));
