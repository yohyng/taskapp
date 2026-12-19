-- タスク同期の土台（段1）。Supabase の SQL エディタで 1 回流す。
--
-- 足すだけで、いま動いているアプリの読み書きはそのまま通る。
-- 何度流しても同じ結果になる（途中で失敗したら全部取り消される）。
-- 外したいときは task-sync-v1-uninstall.sql を流す。
--
-- 入るもの
--   1. 通し番号 sync_id … 書き込みのたびにサーバーが振る。確定した順と番号の順が必ず一致する
--   2. 削除の印 deleted_at と、行を物理的に消したときの記録
--   3. 並びのキー order_key（まだ無ければ）
--   4. 書き込みの入口 taskspace_sync_apply … 変わった欄だけを当てる。送り直しても二重に当たらない
--   5. 差分読み taskspace_sync_pull … 「この番号より後に変わったもの」を1回で返す
--   6. 照合 taskspace_sync_digest … 手元の写しがサーバーと同じかを小さく確かめる

begin;

-- ---------------------------------------------------------------------------
-- 0. アプリが「あとから足した列」として扱っている列。無ければ足す。
--    （下の入口は列の名前を並べて書くので、ここで揃えておく）
-- ---------------------------------------------------------------------------
alter table public.tasks add column if not exists stock boolean not null default false;
alter table public.tasks add column if not exists stock_view_id text;
alter table public.tasks add column if not exists style jsonb;
alter table public.tasks add column if not exists block_type text;
alter table public.tasks add column if not exists canvas_x real;
alter table public.tasks add column if not exists canvas_y real;
alter table public.tasks add column if not exists page_id text;
alter table public.tasks add column if not exists row_key text;
alter table public.tasks add column if not exists col_index integer not null default 0;
alter table public.tasks add column if not exists col_width real;
alter table public.tasks add column if not exists code_lang text;
alter table public.tasks add column if not exists day_date text;
-- 並びのキー（分数インデックス）。文字コードの順で比べるので collate "C"。
alter table public.tasks add column if not exists order_key text collate "C";

-- ---------------------------------------------------------------------------
-- 1. 通し番号と削除の印
-- ---------------------------------------------------------------------------
create sequence if not exists public.taskspace_sync_seq as bigint cache 1;
revoke all on sequence public.taskspace_sync_seq from public, anon, authenticated;

alter table public.tasks add column if not exists deleted_at timestamptz;
alter table public.tray_items add column if not exists deleted_at timestamptz;
-- いまある行には、列を足すときにまとめて番号を振る（1行ずつの更新にしないので、
-- 開いている端末へ全行ぶんの通知が飛ばない）。振り終えたら既定値は外し、
-- 以後はトリガーだけが番号を振る（端末側の権限でシーケンスに触らせない）。
alter table public.tasks
  add column if not exists sync_id bigint not null default nextval('public.taskspace_sync_seq');
alter table public.tray_items
  add column if not exists sync_id bigint not null default nextval('public.taskspace_sync_seq');
alter table public.tasks alter column sync_id drop default;
alter table public.tray_items alter column sync_id drop default;
-- いちど外してから入れ直したとき用。外しているあいだに書かれた行には番号が無いので振る。
-- （初めて流すときは対象が無く、何も起きない）
update public.tasks set sync_id = nextval('public.taskspace_sync_seq') where sync_id is null;
update public.tray_items set sync_id = nextval('public.taskspace_sync_seq') where sync_id is null;
alter table public.tasks alter column sync_id set not null;
alter table public.tray_items alter column sync_id set not null;
create unique index if not exists tasks_sync_id_idx on public.tasks (sync_id);
create unique index if not exists tray_items_sync_id_idx on public.tray_items (sync_id);

-- (1) 行をつかむ前に、書き手を1列に並べる（文単位。確定か取り消しで自動的に外れる）。
--     これが無いと、番号の順と確定の順が食い違い、差分読みが取りこぼす。
--     行単位のトリガーの中で取るとデッドロックするので、必ず文単位で取る。
create or replace function public.taskspace_sync_lock() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  perform pg_catalog.pg_advisory_xact_lock(7203001);
  return null;
end $$;

drop trigger if exists a_taskspace_sync_lock on public.tasks;
create trigger a_taskspace_sync_lock
  before insert or update or delete on public.tasks
  for each statement execute function public.taskspace_sync_lock();
drop trigger if exists a_taskspace_sync_lock on public.tray_items;
create trigger a_taskspace_sync_lock
  before insert or update or delete on public.tray_items
  for each statement execute function public.taskspace_sync_lock();

-- (2) 番号を振る。端末が番号を指定しても無視する。
--     何も変わらない更新は書かない（余計な通知と折り返しを出さない）。
--     名前を zz_ にしているのは、ほかの行トリガーが欄を直したあとで比べるため。
create or replace function public.taskspace_sync_bump() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  if tg_op = 'UPDATE' then
    new.sync_id := old.sync_id;
    if new is not distinct from old then return null; end if;
  end if;
  new.sync_id := pg_catalog.nextval('public.taskspace_sync_seq');
  return new;
end $$;

drop trigger if exists zz_taskspace_sync_bump on public.tasks;
create trigger zz_taskspace_sync_bump
  before insert or update on public.tasks
  for each row execute function public.taskspace_sync_bump();
drop trigger if exists zz_taskspace_sync_bump on public.tray_items;
create trigger zz_taskspace_sync_bump
  before insert or update on public.tray_items
  for each row execute function public.taskspace_sync_bump();

-- (3) 行を物理的に消したときの記録。いまのアプリは行そのものを消すので、
--     これが無いと「消えた」ことを差分読みで伝えられない。
create table if not exists public.taskspace_sync_deleted (
  sync_id bigint primary key,
  tbl text not null check (tbl in ('tasks', 'tray_items')),
  id text not null,
  user_id uuid,
  deleted_at timestamptz not null default now()
);
alter table public.taskspace_sync_deleted enable row level security;
revoke all on public.taskspace_sync_deleted from public, anon, authenticated;
grant select on public.taskspace_sync_deleted to authenticated;
drop policy if exists taskspace_sync_deleted_own on public.taskspace_sync_deleted;
create policy taskspace_sync_deleted_own on public.taskspace_sync_deleted
  for select to authenticated using (user_id = (select auth.uid()));

create or replace function public.taskspace_sync_log_delete() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  insert into public.taskspace_sync_deleted (sync_id, tbl, id, user_id)
  values (pg_catalog.nextval('public.taskspace_sync_seq'), tg_table_name, old.id, auth.uid());
  return old;
end $$;

drop trigger if exists zz_taskspace_sync_log_delete on public.tasks;
create trigger zz_taskspace_sync_log_delete
  after delete on public.tasks
  for each row execute function public.taskspace_sync_log_delete();
drop trigger if exists zz_taskspace_sync_log_delete on public.tray_items;
create trigger zz_taskspace_sync_log_delete
  after delete on public.tray_items
  for each row execute function public.taskspace_sync_log_delete();

revoke all on function public.taskspace_sync_lock() from public, anon, authenticated;
revoke all on function public.taskspace_sync_bump() from public, anon, authenticated;
revoke all on function public.taskspace_sync_log_delete() from public, anon, authenticated;

-- ---------------------------------------------------------------------------
-- 2. 同期の設定（1行だけ）と、適用済みの操作の台帳
-- ---------------------------------------------------------------------------
-- min_client … これより古い版のアプリからの書き込みを断る（「更新が必要」を返す）。
--              上げるときは SQL エディタで update する。
create table if not exists public.taskspace_sync_state (
  only_row boolean primary key default true check (only_row),
  min_client integer not null default 0
);
insert into public.taskspace_sync_state default values on conflict do nothing;
alter table public.taskspace_sync_state enable row level security;
revoke all on public.taskspace_sync_state from public, anon, authenticated;
grant select on public.taskspace_sync_state to authenticated;
drop policy if exists taskspace_sync_state_read on public.taskspace_sync_state;
create policy taskspace_sync_state_read on public.taskspace_sync_state
  for select to authenticated using (true);

-- 同じ操作が送り直されても二重に当てないための控え。データと同じ取引で書く。
create table if not exists public.taskspace_sync_ops (
  op_id uuid primary key,
  user_id uuid not null,
  applied_at timestamptz not null default now(),
  status text not null,
  sync_id bigint
);
alter table public.taskspace_sync_ops enable row level security;
revoke all on public.taskspace_sync_ops from public, anon, authenticated;
grant select, insert on public.taskspace_sync_ops to authenticated;
drop policy if exists taskspace_sync_ops_read on public.taskspace_sync_ops;
create policy taskspace_sync_ops_read on public.taskspace_sync_ops
  for select to authenticated using (user_id = (select auth.uid()));
drop policy if exists taskspace_sync_ops_write on public.taskspace_sync_ops;
create policy taskspace_sync_ops_write on public.taskspace_sync_ops
  for insert to authenticated with check (user_id = (select auth.uid()));

-- ---------------------------------------------------------------------------
-- 3. 書き込みの入口
-- ---------------------------------------------------------------------------
-- p_ops は次の形の配列（1回 500 件まで）。
--   { "op": "<uuid>", "table": "tasks" | "tray_items", "kind": "create" | "patch",
--     "id": "<行のid>", "fields": { 欄: 値, … } }
-- ・create は新しい行だけを作る（同じ id がもうあれば何もしない）
-- ・patch は送った欄だけを書き換える（送らなかった欄はそのまま。null を送った欄は空になる）。
--   行を作ることはない。削除の印がある行は、印そのものを変える patch だけを通す
-- ・親の付け替えで輪ができるものは当てない
-- ・1件が失敗しても、ほかの件は当たる。結果は件ごとに返す
--   status: applied（当てた）/ noop（同じ値だった）/ exists（create 先がもうある）/
--           ignored_missing（行が無い）/ ignored_deleted（削除済み）/ ignored_cycle（輪になる）/
--           error:<SQLSTATE>（当てられなかった。台帳には載せない）
--   同じ op を送り直すと、前の結果に "duplicate": true を付けて返す
-- 呼び出した人の権限で動く（表に掛かっている行の保護がそのまま効く）。
create or replace function public.taskspace_sync_apply(p_ops jsonb, p_client integer default 0)
returns jsonb
language plpgsql security invoker set search_path = '' as $$
declare
  v_uid uuid := auth.uid();
  v_min integer;
  v_op jsonb;
  v_opid uuid;
  v_tbl text;
  v_id text;
  v_kind text;
  v_fields jsonb;
  v_prev record;
  v_status text;
  v_sync bigint;
  v_parent text;
  v_hops integer;
  v_cycle boolean;
  v_out jsonb := '[]'::jsonb;
  -- 新しい行で欄が抜けていたときの埋め草（空にできない欄だけ）
  c_task_defaults constant jsonb := pg_catalog.jsonb_build_object(
    'title', '', 'category', '', 'project', '', 'status', '未着手',
    'today', false, 'this_week', false, 'memo', '', 'due_date', '',
    'recurrence', 'none', 'recurrence_end', '', 'plain', false,
    'archived', false, 'scheduled_date', '', 'stock', false, 'col_index', 0);
begin
  if v_uid is null then
    raise exception 'ログインが必要です' using errcode = '28000';
  end if;
  select s.min_client into v_min from public.taskspace_sync_state s;
  if coalesce(p_client, 0) < coalesce(v_min, 0) then
    return pg_catalog.jsonb_build_object('upgrade', true, 'min_client', v_min);
  end if;
  if pg_catalog.jsonb_typeof(p_ops) is distinct from 'array' then
    raise exception '操作は配列で送ります' using errcode = '22023';
  end if;
  if pg_catalog.jsonb_array_length(p_ops) > 500 then
    raise exception '一度に送れるのは500件までです' using errcode = '22023';
  end if;

  -- トリガーと同じ鍵。行をつかむ前に取る。待たされすぎたら固まらずに失敗する
  -- （端末は同じ op を送り直せばよい）。
  perform pg_catalog.set_config('lock_timeout', '4000', true);
  perform pg_catalog.pg_advisory_xact_lock(7203001);

  for v_op in select e.value from pg_catalog.jsonb_array_elements(p_ops) e loop
    v_status := null;
    v_sync := null;
    begin
      v_opid := (v_op->>'op')::uuid;
    exception when others then
      v_opid := null;
    end;
    if v_opid is null then
      v_out := v_out || pg_catalog.jsonb_build_object('op', v_op->'op', 'status', 'error:bad_op', 'sync_id', null);
      continue;
    end if;

    -- 送り直し。台帳にある結果をそのまま返し、何も変えない。
    select o.status, o.sync_id into v_prev from public.taskspace_sync_ops o where o.op_id = v_opid;
    if found then
      v_out := v_out || pg_catalog.jsonb_build_object(
        'op', v_opid, 'status', v_prev.status, 'sync_id', v_prev.sync_id, 'duplicate', true);
      continue;
    end if;

    v_tbl := coalesce(v_op->>'table', 'tasks');
    v_id := v_op->>'id';
    v_kind := coalesce(v_op->>'kind', 'patch');
    v_fields := coalesce(v_op->'fields', '{}'::jsonb);

    begin  -- 1件ごとに囲む。悪い1件が束ごと失敗させると、後ろの編集が全部詰まる。
      if v_id is null or v_id = '' or v_tbl not in ('tasks', 'tray_items')
         or v_kind not in ('create', 'patch') or pg_catalog.jsonb_typeof(v_fields) <> 'object' then
        v_status := 'error:bad_op';

      elsif v_tbl = 'tasks' then
        v_fields := v_fields - 'id' - 'sync_id';
        -- 親を辿って自分に戻るなら輪。当てない。
        v_cycle := false;
        if pg_catalog.jsonb_typeof(v_fields->'parent_id') = 'string' then
          v_parent := v_fields->>'parent_id';
          v_hops := 0;
          while v_parent is not null and v_hops < 1000 loop
            if v_parent = v_id then v_cycle := true; exit; end if;
            select t.parent_id into v_parent from public.tasks t where t.id = v_parent;
            if not found then v_parent := null; end if;
            v_hops := v_hops + 1;
          end loop;
        end if;

        if v_cycle then
          v_status := 'ignored_cycle';
        elsif v_kind = 'create' then
          insert into public.tasks
            select (pg_catalog.jsonb_populate_record(
              null::public.tasks,
              c_task_defaults || v_fields || pg_catalog.jsonb_build_object('id', v_id))).*
            on conflict (id) do nothing
            returning sync_id into v_sync;
          v_status := case when v_sync is null then 'exists' else 'applied' end;
        else
          update public.tasks t
             set (title, category, project, status, today, today_order, this_week, weekly_order,
                  parent_id, memo, due_date, recurrence, recurrence_day, recurrence_end, plain,
                  sort_order, archived, scheduled_date, stock, stock_view_id, style, block_type,
                  canvas_x, canvas_y, page_id, row_key, col_index, col_width, code_lang, day_date,
                  order_key, deleted_at)
               = (select r.title, r.category, r.project, r.status, r.today, r.today_order, r.this_week,
                         r.weekly_order, r.parent_id, r.memo, r.due_date, r.recurrence, r.recurrence_day,
                         r.recurrence_end, r.plain, r.sort_order, r.archived, r.scheduled_date, r.stock,
                         r.stock_view_id, r.style, r.block_type, r.canvas_x, r.canvas_y, r.page_id,
                         r.row_key, r.col_index, r.col_width, r.code_lang, r.day_date, r.order_key,
                         r.deleted_at
                    from pg_catalog.jsonb_populate_record(t, v_fields) r)
           where t.id = v_id
             and (t.deleted_at is null or v_fields ? 'deleted_at')
          returning t.sync_id into v_sync;
          if found then
            v_status := 'applied';
          else
            select t.sync_id,
                   case when t.deleted_at is not null and not (v_fields ? 'deleted_at')
                        then 'ignored_deleted' else 'noop' end
              into v_sync, v_status
              from public.tasks t where t.id = v_id;
            if not found then v_status := 'ignored_missing'; v_sync := null; end if;
          end if;
        end if;

      else  -- tray_items
        v_fields := v_fields - 'id' - 'sync_id';
        if v_kind = 'create' then
          insert into public.tray_items
            select (pg_catalog.jsonb_populate_record(
              null::public.tray_items,
              v_fields || pg_catalog.jsonb_build_object('id', v_id))).*
            on conflict (id) do nothing
            returning sync_id into v_sync;
          v_status := case when v_sync is null then 'exists' else 'applied' end;
        else
          update public.tray_items t
             set (title, source, sort_order, created_at, deleted_at)
               = (select r.title, r.source, r.sort_order, r.created_at, r.deleted_at
                    from pg_catalog.jsonb_populate_record(t, v_fields) r)
           where t.id = v_id
             and (t.deleted_at is null or v_fields ? 'deleted_at')
          returning t.sync_id into v_sync;
          if found then
            v_status := 'applied';
          else
            select t.sync_id,
                   case when t.deleted_at is not null and not (v_fields ? 'deleted_at')
                        then 'ignored_deleted' else 'noop' end
              into v_sync, v_status
              from public.tray_items t where t.id = v_id;
            if not found then v_status := 'ignored_missing'; v_sync := null; end if;
          end if;
        end if;
      end if;
      -- 台帳も同じ囲みの中で書く。書けなければ（番号のかぶりなど）、行の変更ごと取り消す。
      insert into public.taskspace_sync_ops (op_id, user_id, status, sync_id)
      values (v_opid, v_uid, v_status, v_sync);
    exception when others then
      -- 失敗した件は台帳に載せない（行も変わっていない）。端末は、一時的な失敗なら
      -- 同じ op を送り直し、そうでなければ「当てられなかった変更」として脇へ退ける。
      v_status := 'error:' || sqlstate;
      v_sync := null;
    end;

    v_out := v_out || pg_catalog.jsonb_build_object('op', v_opid, 'status', v_status, 'sync_id', v_sync);
  end loop;

  return pg_catalog.jsonb_build_object('results', v_out);
end $$;

-- ---------------------------------------------------------------------------
-- 4. 差分読み
-- ---------------------------------------------------------------------------
-- 「p_cursor より後に変わったもの」を、tasks・tray_items・消した記録の3つから
-- 番号の小さい順に p_limit 件まで返す。1つの文なので、3つとも同じ瞬間の姿になる
-- （別々に読むと、あいだに確定した変更を取りこぼす）。
-- next_cursor を次の p_cursor に渡す。has_more が true のあいだ続けて呼ぶ。
-- head はサーバーの先頭。手元のカーソルが head より先なら、手元を捨てて 0 から読み直す。
create or replace function public.taskspace_sync_pull(p_cursor bigint default 0, p_limit integer default 1000)
returns jsonb
language sql stable security invoker set search_path = '' as $$
  with lim as (
    select coalesce(p_cursor, 0) as c,
           greatest(1, least(coalesce(p_limit, 1000), 2000)) as n
  ),
  t as (
    select x.sync_id, 'tasks'::text as tbl, pg_catalog.to_jsonb(x) as body
      from public.tasks x
     where x.sync_id > (select c from lim)
     order by x.sync_id limit (select n from lim)
  ),
  r as (
    select x.sync_id, 'tray'::text as tbl, pg_catalog.to_jsonb(x) as body
      from public.tray_items x
     where x.sync_id > (select c from lim)
     order by x.sync_id limit (select n from lim)
  ),
  d as (
    select x.sync_id, 'deleted'::text as tbl,
           pg_catalog.jsonb_build_object('table', x.tbl, 'id', x.id, 'sync_id', x.sync_id) as body
      from public.taskspace_sync_deleted x
     where x.sync_id > (select c from lim)
     order by x.sync_id limit (select n from lim)
  ),
  page as (
    select u.sync_id, u.tbl, u.body
      from (select * from t union all select * from r union all select * from d) u
     order by u.sync_id limit (select n from lim)
  )
  select pg_catalog.jsonb_build_object(
    'tasks', coalesce((select pg_catalog.jsonb_agg(p.body order by p.sync_id) from page p where p.tbl = 'tasks'), '[]'::jsonb),
    'tray', coalesce((select pg_catalog.jsonb_agg(p.body order by p.sync_id) from page p where p.tbl = 'tray'), '[]'::jsonb),
    'deleted', coalesce((select pg_catalog.jsonb_agg(p.body order by p.sync_id) from page p where p.tbl = 'deleted'), '[]'::jsonb),
    'next_cursor', coalesce((select max(p.sync_id) from page p), (select c from lim)),
    'has_more', (select count(*) from page) >= (select n from lim),
    'head', greatest(
      coalesce((select max(x.sync_id) from public.tasks x), 0),
      coalesce((select max(x.sync_id) from public.tray_items x), 0),
      coalesce((select max(x.sync_id) from public.taskspace_sync_deleted x), 0)),
    'min_client', coalesce((select s.min_client from public.taskspace_sync_state s), 0));
$$;

-- ---------------------------------------------------------------------------
-- 5. 照合
-- ---------------------------------------------------------------------------
-- 生きている行（削除の印が無い行）の件数と、「id:番号」を id の順に並べたもののハッシュ。
-- 手元の写しから同じものを作って比べれば、全件を読まずに「同じか」が分かる。
create or replace function public.taskspace_sync_digest()
returns jsonb
language sql stable security invoker set search_path = '' as $$
  select pg_catalog.jsonb_build_object(
    'head', greatest(
      coalesce((select max(x.sync_id) from public.tasks x), 0),
      coalesce((select max(x.sync_id) from public.tray_items x), 0),
      coalesce((select max(x.sync_id) from public.taskspace_sync_deleted x), 0)),
    'tasks', (
      select pg_catalog.jsonb_build_object(
        'count', count(*),
        'hash', pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(
          coalesce(pg_catalog.string_agg(x.id || ':' || x.sync_id, ',' order by x.id collate "C"), ''), 'UTF8')), 'hex'))
        from public.tasks x where x.deleted_at is null),
    'tray', (
      select pg_catalog.jsonb_build_object(
        'count', count(*),
        'hash', pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(
          coalesce(pg_catalog.string_agg(x.id || ':' || x.sync_id, ',' order by x.id collate "C"), ''), 'UTF8')), 'hex'))
        from public.tray_items x where x.deleted_at is null));
$$;

revoke all on function public.taskspace_sync_apply(jsonb, integer) from public, anon;
revoke all on function public.taskspace_sync_pull(bigint, integer) from public, anon;
revoke all on function public.taskspace_sync_digest() from public, anon;
grant execute on function public.taskspace_sync_apply(jsonb, integer) to authenticated;
grant execute on function public.taskspace_sync_pull(bigint, integer) to authenticated;
grant execute on function public.taskspace_sync_digest() to authenticated;

commit;

-- 新しい関数と列を、API の側にすぐ見せる。
notify pgrst, 'reload schema';
