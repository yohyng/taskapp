#!/usr/bin/env bash
set -euo pipefail

# 使い捨てDBだけを使う。CI ではコンテナの中の psql、手元では TASK_SYNC_PSQL に
# 接続つきのコマンド（例: "psql -h 127.0.0.1 -p 54329 -U postgres -d tasksync"）を渡す。
psql() {
  if [[ -n "${TASK_SYNC_PSQL:-}" ]]; then
    PGAPPNAME="${PGAPPNAME:-task-sync-tests}" command $TASK_SYNC_PSQL -X -v ON_ERROR_STOP=1 "$@"
  else
    docker exec -i -e "PGAPPNAME=${PGAPPNAME:-task-sync-tests}" "$POSTGRES_CONTAINER" \
      psql -X -U postgres -d postgres -v ON_ERROR_STOP=1 "$@"
  fi
}
tmp_dir=$(mktemp -d)
trap 'rm -rf "$tmp_dir"' EXIT
owner="set role authenticated; set request.jwt.claim.sub = '11111111-1111-4111-8111-111111111111';"

wait_for() {  # $1: 1行を返す SQL（t になるまで待つ） $2: 失敗時に見せるログ
  for _ in {1..60}; do
    [[ "$(psql -Atqc "$1")" == "t" ]] && return 0
    sleep 0.1
  done
  [[ -n "${2:-}" ]] && cat "$2"
  echo "待っていた状態にならなかった: $1" >&2
  return 1
}

# --- 1. 番号の順と確定の順が食い違わない -------------------------------------
# 先に番号を取った書き込みが確定するまで、後の書き込みは番号を取れない。
# これが崩れると、差分読みが「小さい番号の、あとから確定した行」を取りこぼす。
PGAPPNAME=task-sync-first psql -c "
  begin;
  $owner
  insert into public.tasks (id, title) values ('conc-a', '先に書き始めた行');
  select pg_sleep(3);
  commit;
" >"$tmp_dir/first.log" 2>&1 &
first_pid=$!
wait_for "select exists(select 1 from pg_stat_activity where application_name='task-sync-first' and wait_event='PgSleep')" "$tmp_dir/first.log"

PGAPPNAME=task-sync-second psql -c "
  $owner
  insert into public.tasks (id, title) values ('conc-b', 'あとから書き始めた行');
" >"$tmp_dir/second.log" 2>&1 &
second_pid=$!
# あとの書き込みは、鍵を待って止まっている（行は別々なのに）
wait_for "select exists(select 1 from pg_stat_activity where application_name='task-sync-second' and wait_event_type='Lock' and wait_event='advisory')" "$tmp_dir/second.log"

# このあいだの差分読みには、どちらも見えない。カーソルは2行より手前で止まる。
cursor_during=$(psql -Atqc "$owner select public.taskspace_sync_pull(0, 2000)->>'next_cursor'")

wait "$first_pid" || { cat "$tmp_dir/first.log"; exit 1; }
wait "$second_pid" || { cat "$tmp_dir/second.log"; exit 1; }

psql -q -At -v cursor_during="$cursor_during" >/dev/null <<'SQL'
select task_test.assert(
  (select sync_id from public.tasks where id = 'conc-a') < (select sync_id from public.tasks where id = 'conc-b'),
  '先に書き始めた行の番号が小さい');
select task_test.assert(
  :cursor_during < (select sync_id from public.tasks where id = 'conc-a'),
  '書き込みの途中で読んだカーソルは、未確定の行より手前');
set role authenticated;
set request.jwt.claim.sub = '11111111-1111-4111-8111-111111111111';
select task_test.assert(
  (select count(*) from jsonb_array_elements(public.taskspace_sync_pull(:cursor_during, 2000)->'tasks') e
    where e->>'id' in ('conc-a', 'conc-b')) = 2,
  '途中で読んだカーソルから読み直すと、2行とも受け取れる（取りこぼさない）');
SQL

# --- 2. 同じ操作を同時に2回送っても、当たるのは1回 ---------------------------
PGAPPNAME=task-sync-op-first psql -Atq -c "
  begin;
  $owner
  select public.taskspace_sync_apply('[{\"op\":\"00000000-0000-4000-8000-0000000000c1\",\"kind\":\"patch\",\"id\":\"conc-a\",\"fields\":{\"memo\":\"1回だけ\"}}]'::jsonb);
  select pg_sleep(2);
  commit;
" >"$tmp_dir/op-first.log" 2>&1 &
op_first_pid=$!
wait_for "select exists(select 1 from pg_stat_activity where application_name='task-sync-op-first' and wait_event='PgSleep')" "$tmp_dir/op-first.log"

second_result=$(PGAPPNAME=task-sync-op-second psql -Atq -c "
  $owner
  select public.taskspace_sync_apply('[{\"op\":\"00000000-0000-4000-8000-0000000000c1\",\"kind\":\"patch\",\"id\":\"conc-a\",\"fields\":{\"memo\":\"1回だけ\"}}]'::jsonb)->'results'->0;
" | tail -n 1)
wait "$op_first_pid" || { cat "$tmp_dir/op-first.log"; exit 1; }

psql -q -At -v second_result="$second_result" >/dev/null <<'SQL'
select task_test.assert((:'second_result'::jsonb->>'duplicate')::boolean, '2回目は送り直しとして扱われる');
select task_test.assert(
  (:'second_result'::jsonb->>'sync_id')::bigint = (select sync_id from public.tasks where id = 'conc-a'),
  '2回目にも、1回目が付けた番号が返る');
select task_test.assert(
  (select count(*) from public.taskspace_sync_ops where op_id = '00000000-0000-4000-8000-0000000000c1') = 1,
  '台帳には1件だけ');
SQL

# --- 3. 鍵を長く持たれたら、入口は固まらずに失敗する --------------------------
PGAPPNAME=task-sync-holder psql -c "
  begin;
  select pg_advisory_xact_lock(7203001);
  select pg_sleep(6);
  commit;
" >"$tmp_dir/holder.log" 2>&1 &
holder_pid=$!
wait_for "select exists(select 1 from pg_stat_activity where application_name='task-sync-holder' and wait_event='PgSleep')" "$tmp_dir/holder.log"
set +e
blocked=$(psql -Atq -c "
  $owner
  select public.taskspace_sync_apply('[{\"op\":\"00000000-0000-4000-8000-0000000000c2\",\"kind\":\"patch\",\"id\":\"conc-a\",\"fields\":{\"memo\":\"待たされる\"}}]'::jsonb);
" 2>&1)
blocked_status=$?
set -e
wait "$holder_pid" || { cat "$tmp_dir/holder.log"; exit 1; }
[[ $blocked_status -ne 0 && "$blocked" == *"lock timeout"* ]] || { echo "鍵待ちで失敗するはずが: $blocked" >&2; exit 1; }
psql -q -At >/dev/null <<'SQL'
select task_test.assert(
  not exists (select 1 from public.taskspace_sync_ops where op_id = '00000000-0000-4000-8000-0000000000c2'),
  '時間切れになった op は台帳に載っていない（送り直せる）');
select task_test.assert((select memo from public.tasks where id = 'conc-a') = '1回だけ', '時間切れの書き込みは当たっていない');
SQL

echo 'タスク同期の SQL（同時実行）：すべて通過'
