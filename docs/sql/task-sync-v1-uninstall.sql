-- task-sync-v1.sql で入れた仕組みを外す。
-- 列（sync_id / deleted_at / order_key）とその中身は残す（残っていても害が無い）。
-- 外したあとは、番号が振られなくなる。もう一度入れるときは task-sync-v1.sql を流す。

begin;

drop trigger if exists a_taskspace_sync_lock on public.tasks;
drop trigger if exists a_taskspace_sync_lock on public.tray_items;
drop trigger if exists zz_taskspace_sync_bump on public.tasks;
drop trigger if exists zz_taskspace_sync_bump on public.tray_items;
drop trigger if exists zz_taskspace_sync_log_delete on public.tasks;
drop trigger if exists zz_taskspace_sync_log_delete on public.tray_items;

drop function if exists public.taskspace_sync_apply(jsonb, integer);
drop function if exists public.taskspace_sync_pull(bigint, integer);
drop function if exists public.taskspace_sync_digest();
drop function if exists public.taskspace_sync_lock();
drop function if exists public.taskspace_sync_bump();
drop function if exists public.taskspace_sync_log_delete();

-- 番号を振る仕組みが無くなるので、空のまま書けるようにしておく。
alter table public.tasks alter column sync_id drop not null;
alter table public.tray_items alter column sync_id drop not null;

drop table if exists public.taskspace_sync_ops;
drop table if exists public.taskspace_sync_deleted;
drop table if exists public.taskspace_sync_state;

commit;

notify pgrst, 'reload schema';
