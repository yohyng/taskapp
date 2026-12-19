-- CI・手元の使い捨てDB専用。実Supabaseでは実行しない。
-- いまの本番に近い形（通し番号も削除の印も無い tasks / tray_items）を作る。
-- ロールは DB をまたいで残るので、手元で作り直すときのために「無ければ作る」にしている。
do $$
begin
  if not exists (select 1 from pg_roles where rolname = 'anon') then create role anon nologin; end if;
  if not exists (select 1 from pg_roles where rolname = 'authenticated') then create role authenticated nologin; end if;
end $$;
create schema auth;
create function auth.uid() returns uuid language sql stable as $$
  select nullif(current_setting('request.jwt.claim.sub', true), '')::uuid
$$;
grant usage on schema auth to authenticated, anon;
grant execute on function auth.uid() to authenticated, anon;

-- あとから足した列のうち、いくつかはまだ無い状態にしておく（SQL が自分で足すことを確かめる）。
create table public.tasks (
  id text primary key, title text not null default '', category text not null default '',
  project text not null default '', status text not null default '未着手',
  today boolean not null default false, today_order double precision,
  this_week boolean not null default false, weekly_order double precision, parent_id text,
  memo text not null default '', due_date text not null default '', recurrence text not null default 'none',
  recurrence_day integer, recurrence_end text not null default '', plain boolean not null default false,
  sort_order double precision, archived boolean not null default false, scheduled_date text not null default '',
  stock boolean not null default false, stock_view_id text, style jsonb, block_type text default 'task',
  page_id text, row_key text, col_index integer default 0
);
create table public.tray_items (id text primary key, title text, source text, sort_order double precision, created_at text);

alter table public.tasks enable row level security;
alter table public.tray_items enable row level security;
alter table public.tasks replica identity full;
grant select, insert, update, delete on public.tasks, public.tray_items to authenticated;
-- 持ち主だけが読み書きできる（本番の保護の代わり）
create policy owner_access on public.tasks to authenticated
  using (auth.uid() = '11111111-1111-4111-8111-111111111111'::uuid)
  with check (auth.uid() = '11111111-1111-4111-8111-111111111111'::uuid);
create policy owner_access on public.tray_items to authenticated
  using (auth.uid() = '11111111-1111-4111-8111-111111111111'::uuid)
  with check (auth.uid() = '11111111-1111-4111-8111-111111111111'::uuid);

-- 入れる前からある行
insert into public.tasks (id, title, parent_id, scheduled_date) values
  ('old-a', '前からある親', null, '2026-12-19'),
  ('old-b', '前からある子', 'old-a', ''),
  ('old-c', '前からある別の行', null, '');
insert into public.tray_items (id, title, source, sort_order, created_at) values
  ('tray-old', '前からある TRAY', 'Local Tray', 0, '2026-12-01');

create schema task_test;
create function task_test.assert(ok boolean, message text) returns void language plpgsql as $$
begin
  if ok is distinct from true then raise exception '検証失敗: %', message; end if;
end;
$$;
grant usage on schema task_test to authenticated, anon;
grant execute on function task_test.assert(boolean, text) to authenticated, anon;
-- 入れる前の姿。入れたあとで、中身が変わっていないことを確かめる。
create table task_test.before_install as select to_jsonb(t) as row_data from public.tasks t;
grant select on task_test.before_install to authenticated;
