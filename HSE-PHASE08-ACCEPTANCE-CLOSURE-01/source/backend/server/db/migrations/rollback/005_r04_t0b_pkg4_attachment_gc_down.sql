DROP TRIGGER IF EXISTS trg_attachment_storage_gc_tasks_updated_at ON public.attachment_storage_gc_tasks;
DROP FUNCTION IF EXISTS public.tg_attachment_storage_gc_tasks_updated_at();
DROP TABLE IF EXISTS public.attachment_storage_gc_tasks;
