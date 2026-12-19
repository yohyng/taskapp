-- docs/sql/task-sync-v1.sql を流したあとの使い捨てDBで実行する。
\set ON_ERROR_STOP on

-- ===========================================================================
-- 入れた直後
-- ===========================================================================
do $$
begin
  perform task_test.assert((select count(*) from public.tasks where sync_id is null) = 0, '前からある行にも番号が振られている');
  perform task_test.assert((select count(distinct sync_id) from public.tasks) = 3, '番号は行ごとに違う');
  perform task_test.assert((select count(*) from public.tray_items where sync_id is not null) = 1, 'TRAY にも番号が振られている');
  perform task_test.assert(
    (select count(*) from task_test.before_install b
       join public.tasks t on t.id = b.row_data->>'id'
      where (to_jsonb(t) - 'sync_id' - 'deleted_at' - 'order_key' - 'canvas_x' - 'canvas_y'
             - 'col_width' - 'code_lang' - 'day_date') = b.row_data) = 3,
    '前からある行の中身は変わっていない');
  perform task_test.assert(
    (select count(*) from information_schema.columns
      where table_schema = 'public' and table_name = 'tasks'
        and column_name in ('canvas_x', 'canvas_y', 'col_width', 'code_lang', 'day_date', 'order_key', 'deleted_at', 'sync_id')) = 8,
    '足りなかった列が足されている');
  perform task_test.assert(
    not has_sequence_privilege('authenticated', 'public.taskspace_sync_seq', 'usage'),
    '端末の権限ではシーケンスに触れない');
end $$;

-- ===========================================================================
-- いまのアプリの書き方（行まるごとの upsert・行の削除）がそのまま通る
-- ===========================================================================
set role authenticated;
set request.jwt.claim.sub = '11111111-1111-4111-8111-111111111111';

do $$
declare
  v_before bigint; v_after bigint; v_new bigint;
begin
  select sync_id into v_before from public.tasks where id = 'old-a';

  -- 何も変わらない upsert は、番号を進めない
  insert into public.tasks (id, title, parent_id, scheduled_date) values ('old-a', '前からある親', null, '2026-12-19')
    on conflict (id) do update set title = excluded.title, parent_id = excluded.parent_id, scheduled_date = excluded.scheduled_date;
  select sync_id into v_after from public.tasks where id = 'old-a';
  perform task_test.assert(v_after = v_before, '何も変わらない upsert は番号を進めない');

  -- 変わる upsert は番号が進む
  insert into public.tasks (id, title) values ('old-a', '親（書き換え）')
    on conflict (id) do update set title = excluded.title;
  select sync_id into v_after from public.tasks where id = 'old-a';
  perform task_test.assert(v_after > v_before, '変わる upsert は番号が進む');
  perform task_test.assert(v_after > (select max(sync_id) from public.tasks where id <> 'old-a'), 'いちばん新しい番号になる');

  -- 新しい行（番号を指定しない）
  insert into public.tasks (id, title) values ('direct-new', 'じかに足した行');
  select sync_id into v_new from public.tasks where id = 'direct-new';
  perform task_test.assert(v_new > v_after, '新しい行は、さらに新しい番号になる');

  -- 端末が番号を指定しても無視される
  update public.tasks set title = '番号を偽る', sync_id = 1 where id = 'direct-new';
  perform task_test.assert((select sync_id from public.tasks where id = 'direct-new') > v_new, '端末が指定した番号は使われない');

  -- 行を消すと、消した記録が残る
  delete from public.tasks where id = 'direct-new';
  perform task_test.assert(
    (select count(*) from public.taskspace_sync_deleted where tbl = 'tasks' and id = 'direct-new') = 1,
    '行を消すと記録が残る');
  perform task_test.assert(
    (select sync_id from public.taskspace_sync_deleted where id = 'direct-new') > v_new,
    '消した記録にも新しい番号が付く');
end $$;

-- ===========================================================================
-- 書き込みの入口
-- ===========================================================================
do $$
declare
  r jsonb; r2 jsonb; v_sync bigint;
begin
  -- 作る・書き換える・存在しない行・悪い値 を1回で送る
  r := public.taskspace_sync_apply(jsonb_build_array(
    jsonb_build_object('op', '00000000-0000-4000-8000-000000000001', 'kind', 'create', 'id', 'n1',
      'fields', jsonb_build_object('title', '新しい行', 'status', '未着手', 'scheduled_date', '2026-12-20', 'sync_id', 1)),
    jsonb_build_object('op', '00000000-0000-4000-8000-000000000002', 'kind', 'patch', 'id', 'n1',
      'fields', jsonb_build_object('memo', 'めも')),
    jsonb_build_object('op', '00000000-0000-4000-8000-000000000003', 'kind', 'patch', 'id', 'no-such',
      'fields', jsonb_build_object('title', '作られてはいけない')),
    jsonb_build_object('op', '00000000-0000-4000-8000-000000000004', 'kind', 'patch', 'id', 'n1',
      'fields', jsonb_build_object('today_order', 'すうじではない')),
    jsonb_build_object('op', '00000000-0000-4000-8000-000000000005', 'kind', 'patch', 'id', 'n1',
      'fields', jsonb_build_object('status', '完了'))
  ));
  perform task_test.assert(r->'results'->0->>'status' = 'applied', '作る: ' || r::text);
  perform task_test.assert(r->'results'->1->>'status' = 'applied', '書き換える');
  perform task_test.assert(r->'results'->2->>'status' = 'ignored_missing', '無い行への patch は行を作らない');
  perform task_test.assert(not exists (select 1 from public.tasks where id = 'no-such'), '無い行は作られていない');
  perform task_test.assert(r->'results'->3->>'status' like 'error:%', '悪い1件は、その件だけ失敗する: ' || (r->'results'->3)::text);
  perform task_test.assert(r->'results'->4->>'status' = 'applied', '悪い1件の後ろも当たる');
  perform task_test.assert(
    (select title = '新しい行' and memo = 'めも' and status = '完了' and scheduled_date = '2026-12-20' and plain = false
       from public.tasks where id = 'n1'),
    '送った欄だけが変わり、送らなかった欄は残る（抜けた欄は既定値）');
  perform task_test.assert((select sync_id from public.tasks where id = 'n1') = (r->'results'->4->>'sync_id')::bigint,
    '返ってきた番号が行の番号と同じ');
  perform task_test.assert((select sync_id from public.tasks where id = 'n1') > 1, '端末が送った sync_id は使われない');

  -- 送り直し：前と同じ結果が返り、何も変わらない
  select sync_id into v_sync from public.tasks where id = 'n1';
  r2 := public.taskspace_sync_apply(jsonb_build_array(
    jsonb_build_object('op', '00000000-0000-4000-8000-000000000002', 'kind', 'patch', 'id', 'n1',
      'fields', jsonb_build_object('memo', '送り直しで上書きしてはいけない'))));
  perform task_test.assert((r2->'results'->0->>'duplicate')::boolean, '送り直しは duplicate');
  perform task_test.assert(r2->'results'->0->>'sync_id' = r->'results'->1->>'sync_id', '送り直しには前と同じ番号が返る');
  perform task_test.assert((select memo = 'めも' and sync_id = v_sync from public.tasks where id = 'n1'), '送り直しでは何も変わらない');

  -- null を送った欄は空になる（送らないのとは違う）
  perform public.taskspace_sync_apply(jsonb_build_array(
    jsonb_build_object('op', '00000000-0000-4000-8000-000000000006', 'kind', 'patch', 'id', 'n1',
      'fields', jsonb_build_object('today_order', 3.5, 'stock_view_id', 'v'))));
  perform public.taskspace_sync_apply(jsonb_build_array(
    jsonb_build_object('op', '00000000-0000-4000-8000-000000000007', 'kind', 'patch', 'id', 'n1',
      'fields', jsonb_build_object('today_order', null))));
  perform task_test.assert((select today_order is null and stock_view_id = 'v' from public.tasks where id = 'n1'),
    'null を送った欄だけ空になる');

  -- 同じ値の patch は何も変えない
  select sync_id into v_sync from public.tasks where id = 'n1';
  r := public.taskspace_sync_apply(jsonb_build_array(
    jsonb_build_object('op', '00000000-0000-4000-8000-000000000008', 'kind', 'patch', 'id', 'n1',
      'fields', jsonb_build_object('status', '完了'))));
  perform task_test.assert(r->'results'->0->>'status' = 'noop', '同じ値の patch は noop');
  perform task_test.assert((select sync_id from public.tasks where id = 'n1') = v_sync, 'noop は番号を進めない');

  -- 同じ id の create は上書きしない（消えた行を連れ戻す道を作らない）
  r := public.taskspace_sync_apply(jsonb_build_array(
    jsonb_build_object('op', '00000000-0000-4000-8000-000000000009', 'kind', 'create', 'id', 'n1',
      'fields', jsonb_build_object('title', '上書きしてはいけない'))));
  perform task_test.assert(r->'results'->0->>'status' = 'exists', 'ある行への create は exists');
  perform task_test.assert((select title from public.tasks where id = 'n1') = '新しい行', 'create は上書きしない');
end $$;

-- 削除の印・輪・TRAY・悪い操作
do $$
declare
  r jsonb;
begin
  -- 削除の印を付ける → 印のある行への patch は無視 → 印を外すと戻る
  r := public.taskspace_sync_apply(jsonb_build_array(
    jsonb_build_object('op', '00000000-0000-4000-8000-000000000011', 'kind', 'patch', 'id', 'n1',
      'fields', jsonb_build_object('deleted_at', '2026-12-19T10:00:00Z'))));
  perform task_test.assert(r->'results'->0->>'status' = 'applied', '削除の印が付く');
  r := public.taskspace_sync_apply(jsonb_build_array(
    jsonb_build_object('op', '00000000-0000-4000-8000-000000000012', 'kind', 'patch', 'id', 'n1',
      'fields', jsonb_build_object('title', '消えた行を書き換えてはいけない'))));
  perform task_test.assert(r->'results'->0->>'status' = 'ignored_deleted', '印のある行への patch は無視');
  perform task_test.assert((select title from public.tasks where id = 'n1') = '新しい行', '印のある行は書き換わらない');
  r := public.taskspace_sync_apply(jsonb_build_array(
    jsonb_build_object('op', '00000000-0000-4000-8000-000000000013', 'kind', 'patch', 'id', 'n1',
      'fields', jsonb_build_object('deleted_at', null, 'title', '戻した'))));
  perform task_test.assert(r->'results'->0->>'status' = 'applied', '印を外す patch は通る');
  perform task_test.assert((select deleted_at is null and title = '戻した' from public.tasks where id = 'n1'), '元に戻る');

  -- 輪になる親の付け替えは当てない（old-b は old-a の子）
  r := public.taskspace_sync_apply(jsonb_build_array(
    jsonb_build_object('op', '00000000-0000-4000-8000-000000000021', 'kind', 'patch', 'id', 'old-a',
      'fields', jsonb_build_object('parent_id', 'old-b', 'title', '輪と一緒に送った題名'))));
  perform task_test.assert(r->'results'->0->>'status' = 'ignored_cycle', '輪になる付け替えは当てない');
  perform task_test.assert((select parent_id is null and title = '親（書き換え）' from public.tasks where id = 'old-a'), '輪の op は丸ごと当たらない');
  r := public.taskspace_sync_apply(jsonb_build_array(
    jsonb_build_object('op', '00000000-0000-4000-8000-000000000022', 'kind', 'patch', 'id', 'old-a',
      'fields', jsonb_build_object('parent_id', 'old-a'))));
  perform task_test.assert(r->'results'->0->>'status' = 'ignored_cycle', '自分を親にはできない');
  -- 輪にならない付け替えは通る
  r := public.taskspace_sync_apply(jsonb_build_array(
    jsonb_build_object('op', '00000000-0000-4000-8000-000000000023', 'kind', 'patch', 'id', 'old-c',
      'fields', jsonb_build_object('parent_id', 'old-b'))));
  perform task_test.assert(r->'results'->0->>'status' = 'applied', '輪にならない付け替えは通る');
  -- 親を外す（null）は通る
  r := public.taskspace_sync_apply(jsonb_build_array(
    jsonb_build_object('op', '00000000-0000-4000-8000-000000000024', 'kind', 'patch', 'id', 'old-c',
      'fields', jsonb_build_object('parent_id', null))));
  perform task_test.assert((select parent_id is null from public.tasks where id = 'old-c'), '親を外せる');

  -- TRAY
  r := public.taskspace_sync_apply(jsonb_build_array(
    jsonb_build_object('op', '00000000-0000-4000-8000-000000000031', 'table', 'tray_items', 'kind', 'create', 'id', 'tray-n',
      'fields', jsonb_build_object('title', 'TRAY の新しい行', 'source', 'Local Tray', 'sort_order', 1, 'created_at', '2026-12-19')),
    jsonb_build_object('op', '00000000-0000-4000-8000-000000000032', 'table', 'tray_items', 'kind', 'patch', 'id', 'tray-old',
      'fields', jsonb_build_object('title', 'TRAY を書き換えた'))));
  perform task_test.assert(r->'results'->0->>'status' = 'applied' and r->'results'->1->>'status' = 'applied', 'TRAY も同じ入口で書ける');
  perform task_test.assert((select title = 'TRAY を書き換えた' and source = 'Local Tray' from public.tray_items where id = 'tray-old'), 'TRAY も送った欄だけ変わる');

  -- 形の悪い操作。台帳に載せられないもの（op が uuid でない）も、束は止めない
  r := public.taskspace_sync_apply(jsonb_build_array(
    jsonb_build_object('op', 'uuid ではない', 'kind', 'patch', 'id', 'n1', 'fields', jsonb_build_object('title', 'x')),
    jsonb_build_object('op', '00000000-0000-4000-8000-000000000041', 'table', 'categories', 'kind', 'patch', 'id', 'n1', 'fields', '{}'::jsonb),
    jsonb_build_object('op', '00000000-0000-4000-8000-000000000042', 'kind', 'drop', 'id', 'n1'),
    jsonb_build_object('op', '00000000-0000-4000-8000-000000000043', 'kind', 'patch', 'id', 'n1',
      'fields', jsonb_build_object('title', '後ろは当たる'))));
  perform task_test.assert(r->'results'->0->>'status' = 'error:bad_op', 'op が uuid でない');
  perform task_test.assert(r->'results'->1->>'status' = 'error:bad_op', '知らない表');
  perform task_test.assert(r->'results'->2->>'status' = 'error:bad_op', '知らない種類');
  perform task_test.assert(r->'results'->3->>'status' = 'applied', '悪い操作の後ろも当たる');
end $$;

-- 多すぎる束・配列でないものは断る
do $$
declare
  v_ok boolean := false;
begin
  begin
    perform public.taskspace_sync_apply((select jsonb_agg(jsonb_build_object('op', gen_random_uuid(), 'id', 'n1', 'fields', '{}'::jsonb)) from generate_series(1, 501)));
  exception when sqlstate '22023' then v_ok := true;
  end;
  perform task_test.assert(v_ok, '501件は断る');
  v_ok := false;
  begin
    perform public.taskspace_sync_apply('{"op":"x"}'::jsonb);
  exception when sqlstate '22023' then v_ok := true;
  end;
  perform task_test.assert(v_ok, '配列でないものは断る');
end $$;

-- ===========================================================================
-- 差分読み
-- ===========================================================================
do $$
declare
  r jsonb; r2 jsonb; v_head bigint; v_cursor bigint; v_seen integer := 0; v_guard integer := 0;
begin
  r := public.taskspace_sync_pull(0, 1000);
  v_head := (r->>'head')::bigint;
  perform task_test.assert(jsonb_array_length(r->'tasks') = (select count(*) from public.tasks), '0 からは tasks が全部来る');
  perform task_test.assert(jsonb_array_length(r->'tray') = (select count(*) from public.tray_items), '0 からは TRAY も全部来る');
  perform task_test.assert(jsonb_array_length(r->'deleted') = 1 and r->'deleted'->0->>'id' = 'direct-new', '消した記録も来る');
  perform task_test.assert((r->>'next_cursor')::bigint = v_head and not (r->>'has_more')::boolean, '読み切ったらカーソルは先頭');
  perform task_test.assert(r->'tasks'->0 ? 'deleted_at' and r->'tasks'->0 ? 'sync_id' and r->'tasks'->0 ? 'title', '行はそのままの形で来る');

  -- 先頭まで読んだあとは空。カーソルは動かない
  r2 := public.taskspace_sync_pull(v_head, 1000);
  perform task_test.assert(jsonb_array_length(r2->'tasks') = 0 and jsonb_array_length(r2->'tray') = 0 and jsonb_array_length(r2->'deleted') = 0, '変わっていなければ空');
  perform task_test.assert((r2->>'next_cursor')::bigint = v_head, '空のときカーソルは動かない');

  -- そのあと変わったものだけが来る（tasks と TRAY と削除が1回で）
  perform public.taskspace_sync_apply(jsonb_build_array(
    jsonb_build_object('op', '00000000-0000-4000-8000-000000000051', 'kind', 'patch', 'id', 'old-b', 'fields', jsonb_build_object('title', '子（書き換え）')),
    jsonb_build_object('op', '00000000-0000-4000-8000-000000000052', 'table', 'tray_items', 'kind', 'patch', 'id', 'tray-n', 'fields', jsonb_build_object('title', 'TRAY 再')))) ;
  delete from public.tray_items where id = 'tray-old';
  r2 := public.taskspace_sync_pull(v_head, 1000);
  perform task_test.assert(jsonb_array_length(r2->'tasks') = 1 and r2->'tasks'->0->>'id' = 'old-b', '変わった task だけ来る');
  perform task_test.assert(jsonb_array_length(r2->'tray') = 1 and r2->'tray'->0->>'id' = 'tray-n', '変わった TRAY だけ来る');
  perform task_test.assert(jsonb_array_length(r2->'deleted') = 1 and r2->'deleted'->0->>'table' = 'tray_items' and r2->'deleted'->0->>'id' = 'tray-old', '消した TRAY も来る');
  perform task_test.assert((r2->>'next_cursor')::bigint = (r2->>'head')::bigint, 'カーソルが先頭まで進む');

  -- 小分けに読んでも、全部を1回ずつ、番号の順に受け取れる
  v_cursor := 0;
  loop
    r := public.taskspace_sync_pull(v_cursor, 2);
    v_seen := v_seen + jsonb_array_length(r->'tasks') + jsonb_array_length(r->'tray') + jsonb_array_length(r->'deleted');
    perform task_test.assert((r->>'next_cursor')::bigint >= v_cursor, 'カーソルは戻らない');
    exit when not (r->>'has_more')::boolean;
    perform task_test.assert((r->>'next_cursor')::bigint > v_cursor, '続きがあるならカーソルは進む');
    v_cursor := (r->>'next_cursor')::bigint;
    v_guard := v_guard + 1;
    perform task_test.assert(v_guard < 100, '読み終わる');
  end loop;
  perform task_test.assert(
    v_seen = (select count(*) from public.tasks) + (select count(*) from public.tray_items) + (select count(*) from public.taskspace_sync_deleted),
    '小分けでも全部を1回ずつ受け取る: ' || v_seen);
end $$;

-- ===========================================================================
-- 照合
-- ===========================================================================
do $$
declare
  a jsonb; b jsonb; v_expected text;
begin
  a := public.taskspace_sync_digest();
  perform task_test.assert((a->'tasks'->>'count')::int = (select count(*) from public.tasks where deleted_at is null), '生きている行の件数');
  select encode(sha256(convert_to(string_agg(id || ':' || sync_id, ',' order by id collate "C"), 'UTF8')), 'hex')
    into v_expected from public.tasks where deleted_at is null;
  perform task_test.assert(a->'tasks'->>'hash' = v_expected, 'ハッシュは id:番号 を id 順に並べたもの');
  perform task_test.assert(public.taskspace_sync_digest() = a, '変わっていなければ同じ');

  perform public.taskspace_sync_apply(jsonb_build_array(
    jsonb_build_object('op', '00000000-0000-4000-8000-000000000061', 'kind', 'patch', 'id', 'old-c', 'fields', jsonb_build_object('memo', '照合を変える'))));
  b := public.taskspace_sync_digest();
  perform task_test.assert(b->'tasks'->>'hash' <> a->'tasks'->>'hash', '1行変わればハッシュが変わる');
  perform task_test.assert(b->'tray' = a->'tray', '関係ない表は変わらない');
  perform task_test.assert((b->>'head')::bigint > (a->>'head')::bigint, '先頭も進む');

  -- 削除の印が付いた行は数えない
  perform public.taskspace_sync_apply(jsonb_build_array(
    jsonb_build_object('op', '00000000-0000-4000-8000-000000000062', 'kind', 'patch', 'id', 'old-c', 'fields', jsonb_build_object('deleted_at', '2026-12-19T11:00:00Z'))));
  perform task_test.assert(
    (public.taskspace_sync_digest()->'tasks'->>'count')::int = (b->'tasks'->>'count')::int - 1, '印の付いた行は数えない');
end $$;

-- ===========================================================================
-- 古い版の門番
-- ===========================================================================
reset role;
update public.taskspace_sync_state set min_client = 5;
set role authenticated;
do $$
declare
  r jsonb;
begin
  r := public.taskspace_sync_apply(jsonb_build_array(
    jsonb_build_object('op', '00000000-0000-4000-8000-000000000071', 'kind', 'patch', 'id', 'n1', 'fields', jsonb_build_object('title', '古い版から'))), 4);
  perform task_test.assert((r->>'upgrade')::boolean and (r->>'min_client')::int = 5, '古い版には「更新が必要」を返す');
  perform task_test.assert((select title from public.tasks where id = 'n1') = '後ろは当たる', '古い版の書き込みは当たらない');
  perform task_test.assert(not exists (select 1 from public.taskspace_sync_ops where op_id = '00000000-0000-4000-8000-000000000071'), '断った op は台帳に載せない（更新後に送り直せる）');
  r := public.taskspace_sync_apply(jsonb_build_array(
    jsonb_build_object('op', '00000000-0000-4000-8000-000000000071', 'kind', 'patch', 'id', 'n1', 'fields', jsonb_build_object('title', '新しい版から'))), 5);
  perform task_test.assert(r->'results'->0->>'status' = 'applied', '足りている版は通る');
  perform task_test.assert((public.taskspace_sync_pull(0, 1)->>'min_client')::int = 5, '差分読みでも必要な版が分かる');
end $$;
reset role;
update public.taskspace_sync_state set min_client = 0;

-- ===========================================================================
-- 権限
-- ===========================================================================
-- ログインしていない人は呼べない
set role anon;
do $$
declare
  v_denied integer := 0;
begin
  begin perform public.taskspace_sync_pull(0, 10); exception when insufficient_privilege then v_denied := v_denied + 1; end;
  begin perform public.taskspace_sync_digest(); exception when insufficient_privilege then v_denied := v_denied + 1; end;
  begin perform public.taskspace_sync_apply('[]'::jsonb); exception when insufficient_privilege then v_denied := v_denied + 1; end;
  perform task_test.assert(v_denied = 3, 'ログインしていない人は3つとも呼べない');
end $$;
reset role;

-- 別の人は、行も、消した記録も、台帳も見えない・書けない
set role authenticated;
set request.jwt.claim.sub = '22222222-2222-4222-8222-222222222222';
do $$
declare
  r jsonb;
begin
  r := public.taskspace_sync_pull(0, 1000);
  perform task_test.assert(jsonb_array_length(r->'tasks') = 0 and jsonb_array_length(r->'tray') = 0 and jsonb_array_length(r->'deleted') = 0, '別の人には何も見えない');
  r := public.taskspace_sync_apply(jsonb_build_array(
    jsonb_build_object('op', '00000000-0000-4000-8000-000000000081', 'kind', 'patch', 'id', 'n1', 'fields', jsonb_build_object('title', '別の人から'))));
  perform task_test.assert(r->'results'->0->>'status' = 'ignored_missing', '別の人は書き換えられない: ' || r::text);
  perform task_test.assert((select count(*) from public.taskspace_sync_ops) = 1, '台帳は自分の分しか見えない');
  -- 持ち主が使った op 番号を別の人が使っても、持ち主の結果は漏れず、束も止まらない
  r := public.taskspace_sync_apply(jsonb_build_array(
    jsonb_build_object('op', '00000000-0000-4000-8000-000000000001', 'kind', 'patch', 'id', 'n1', 'fields', jsonb_build_object('title', '番号かぶり')),
    jsonb_build_object('op', '00000000-0000-4000-8000-000000000082', 'kind', 'patch', 'id', 'n1', 'fields', jsonb_build_object('title', 'その後ろ'))));
  perform task_test.assert(r->'results'->0->>'status' like 'error:%' and r->'results'->0->>'sync_id' is null, '番号かぶりは失敗として返る: ' || r::text);
  perform task_test.assert(r->'results'->1->>'status' = 'ignored_missing', '番号かぶりの後ろも処理される');
end $$;
reset role;
reset request.jwt.claim.sub;

do $$
begin
  perform task_test.assert((select title from public.tasks where id = 'n1') = '新しい版から', '別の人の書き込みは当たっていない');
end $$;

-- ログインなし（SQL エディタからの直接の書き込み）でも番号は振られる
insert into public.tasks (id, title) values ('admin-row', '管理側から');
do $$
begin
  perform task_test.assert((select sync_id from public.tasks where id = 'admin-row') = (select max(sync_id) from public.tasks), '管理側の書き込みにも番号が振られる');
end $$;

\echo 'タスク同期の SQL：すべて通過'
