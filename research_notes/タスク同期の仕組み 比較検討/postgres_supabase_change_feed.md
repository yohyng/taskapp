# Server-side mechanics of a correct incremental ("delta") sync feed on hosted Supabase (Postgres + PostgREST + Realtime) — notes as of 2026-12-19

> **How to read the evidence tags.** This session's network policy blocked every direct page fetch (`supabase.com`, `event-driven.io`, `doc.replicache.dev`, `postgresql.org` … all failed DNS at the proxy), so **no web page was read in full**. Web facts below come from search-engine result summaries/excerpts of the linked pages and are tagged **[search excerpt]**; treat exact wording and numbers as needing a click-through before they are quoted in a final report. To verify, those hosts have to be allowed in the session's network settings. Two kinds of evidence are first-hand and stronger:
> - **[local test]** — I ran the SQL on a throwaway local PostgreSQL 16.15 instance on 2026-12-19 (hosted Supabase is 15/17; the behaviours tested are unchanged core semantics since PG 13). The essential SQL is reproduced in these notes.
> - **[installed source]** — read directly from this repo's `node_modules/@supabase/*` at version **2.106.2** (the version `package.json` pins with `^2.106.2`).
>
> Context checked in the repo: `docs/task-sync-design.md` (v2 design) currently specifies a plain `nextval()` BEFORE INSERT/UPDATE row trigger with no lock, one shared sequence for `tasks` and `tray_items`, "advance `lastSyncId` from Realtime rows and treat a gap in numbers as a suspected miss". Several findings below bear directly on those three points.

---

## 1. The commit-order race, and every fix usable from plain SQL/PostgREST

### Takeaway
A sequence value is taken when the row is written, not when the transaction commits, so a reader that advances its cursor to the highest `sync_id` it saw can permanently skip a lower `sync_id` that commits a moment later; I reproduced this locally with the exact trigger in `docs/task-sync-design.md`. For a low-write single-user app the simplest provably correct fix is to **serialize writers with one transaction-level advisory lock taken (at statement level / at the top of the RPC) before the sequence is read** — sequence order then equals commit order, the cursor stays a single `bigint`, and it survives dump/restore; the xid8/`pg_snapshot_xmin` watermark is also correct and lock-free but has more sharp edges (compound cursor, stalls behind any long transaction, cluster-specific xids).

### Cited Findings

**The problem**
- Sequin's post "Postgres sequences can commit out-of-order": "there are no locks on Postgres sequences", `nextval()` "isn't locked by a query or transaction after it's used", and values "are set throughout the duration of a query or transaction… They don't resolve right at the end on commit"; its worked example: a page returns seq 1, 2, 4, the client moves the cursor to `max(seq)`, and seq 3 (still committing) is skipped forever. [search excerpt] — [Sequin blog](https://blog.sequinstream.com/postgres-sequences-can-commit-out-of-order/)
- Oskar Dudycz, "How Postgres sequences issues can impact your messaging guarantees" (event-driven.io, Oct 2022) describes the same hole for outbox polling and is the usual reference for the xid-based fix. [search excerpt] — [event-driven.io](https://event-driven.io/en/ordering_in_postgres_outbox/)
- A 2016 pgsql-general thread ("Sequences, txids, and serial order of transactions"): Kevin Grittner notes that even serializable transactions have a serial order that "in PostgreSQL … is not necessarily commit order"; the thread's suggested way to get numbers in commit order is to take an exclusive transaction-level advisory lock and assign the number under it. [search excerpt; I could not read the full reply] — [pgsql-general original post](https://www.postgresql.org/message-id/CAOsiKE+1meYaQkowU0Czo4qxruLJrC0yE8aXN7aQ+vnxneV-AA@mail.gmail.com), [Grittner reply](https://postgrespro.com/list/id/CACjxUsMKA6k-mDOdkos3k0i-KE4HFRwkd=PXPArYy4UabTd-LA@mail.gmail.com)
- "All a sequence promises is to give values that have an order. Not a continuous order, nor a time order." [search excerpt] — [espadrine, Two PostgreSQL Sequence Misconceptions](https://espadrine.github.io/blog/posts/two-postgresql-sequence-misconceptions.html)
- **[local test] Reproduced with the design doc's trigger.** Rows `a`(1), `b`(2). Session A: `begin; update tasks set title='a1' where id='a';` → gets `sync_id=3`, stays open 2 s. Session B: `update … id='b'` → `sync_id=4`, commits. Reader pulls `sync_id > 2` → sees only `b:4`, sets cursor 4. A commits. Next pull `sync_id > 4` → **empty**; row `a` (sync_id 3, title `a1`) is never delivered. — local PostgreSQL 16.15, 2026-12-19

**(a) Assign the number under a lock (serialize writers)**
- PostgreSQL docs on sequences (quoted via a Supabase discussion and Cybertec): `nextval`/`setval` are never rolled back, precisely so that concurrent transactions taking numbers don't block each other; "gapless" assignment can be built "by using exclusive locking of a table containing a counter; but this solution is much more expensive". [search excerpt] — [supabase discussion #22299](https://github.com/orgs/supabase/discussions/22299), [Cybertec: Gaps in sequences](https://www.cybertec-postgresql.com/en/gaps-in-sequences-postgresql/)
- Replicache's official **Global Version Strategy** is the counter-row form of this fix: "A single global version is stored in the database and incremented on each push. Entities have a `lastModifiedVersion` field which is the global version the entity was last modified at"; the version is returned as the pull cookie; "all pushes server-wide are serialized; GlobalVersion functions as a global lock" (their example: 20 ms pushes ⇒ ~50 pushes/s); the strategy "requires soft deletes"; the client's `lastMutationID` is updated in the same transaction as the data. The **Per-Space Version** variant locks one version row per "space" so different spaces don't block each other. [search excerpt] — [Replicache: global version](https://doc.replicache.dev/strategies/global-version), [per-space version](https://doc.replicache.dev/strategies/per-space-version), [overview](https://doc.replicache.dev/strategies/overview); third-party walk-through: [QueryPlane](https://queryplane.com/blog/write-strategies-for-replicache/)
- PostgreSQL explicit-locking docs: advisory locks can be taken at session level (held until released or session end) or at transaction level. [search excerpt — the sentence that transaction-level locks are released automatically at transaction end was not in the excerpt, but see local test] — [PostgreSQL: Explicit Locking](https://www.postgresql.org/docs/current/explicit-locking.html)
- **[local test] The lock fix works.** With a BEFORE … FOR EACH STATEMENT trigger doing `perform pg_advisory_xact_lock(7203001)` plus the row trigger doing `nextval`, the same interleaving as above makes session B **wait ~1.5 s** until A commits; A gets 3, B gets 4; a reader polling while A is open sees *nothing* newer than its cursor, and after both commit sees `a:5, b:6` in order. — local PostgreSQL 16.15, 2026-12-19
- **[local test] Where the lock is taken matters.** If the advisory lock is taken *only inside the row-level trigger*, two transactions can deadlock (Postgres locks the target row before firing a BEFORE UPDATE row trigger): B updates row `y` (holds advisory lock) → A updates row `x` (holds row lock on `x`, waits for advisory lock) → B updates `x` (waits for A's row lock) ⇒ `ERROR: deadlock detected … waits for ExclusiveLock on advisory lock`. Taking the lock in a **statement-level** BEFORE trigger (fires before any row is locked) with the identical interleaving produced no deadlock, just queuing. — local PostgreSQL 16.15, 2026-12-19
- **[local test]** `set lock_timeout='500ms'` makes a writer blocked on the feed lock fail fast with `ERROR: canceling statement due to lock timeout` instead of hanging. — local PostgreSQL 16.15, 2026-12-19
- Sequence `CACHE` must stay at 1: the CREATE SEQUENCE docs warn that with a cache above one, sessions pre-allocate blocks (session A reserves 1..10, B reserves 11..20 and can return 11 before A returns 2), so values are distinct but not sequential across sessions. [search excerpt] — [PostgreSQL: CREATE SEQUENCE](https://www.postgresql.org/docs/current/sql-createsequence.html)

**(b) xid8 watermark (`pg_current_snapshot()` / `pg_snapshot_xmin`)**
- Dudycz's fix: store the writing transaction's id in an `xid8` column and read only rows whose transaction id is `< pg_snapshot_xmin(pg_current_snapshot())` (the lowest transaction id still active); the follow-up "Checkpointing the message processing" uses a compound cursor: `transaction_id < pg_snapshot_xmin(pg_current_snapshot()) ORDER BY transaction_id ASC, position ASC`. [search excerpt] — [event-driven.io: ordering in Postgres outbox](https://event-driven.io/en/ordering_in_postgres_outbox/), [event-driven.io: checkpointing](https://event-driven.io/en/checkpointing_message_processing/)
- Sequin's post proposes the same filter ("each transaction has an ID. These IDs increase in strict order"; add `… < pg_snapshot_xmin(pg_current_snapshot())`). [search excerpt] — [Sequin blog](https://blog.sequinstream.com/postgres-sequences-can-commit-out-of-order/)
- Snapshot semantics: `xmin` is the lowest transaction id that was still active; all earlier transaction ids are either committed and visible, or rolled back and dead. `xid8` is 64-bit and "does not wrap around during the life of an installation"; `pg_current_xact_id()` assigns an id if the transaction has none; these functions exist since PostgreSQL 13 (the older `txid_*` names are deprecated). [search excerpts of doc mirrors; the canonical page was not readable] — [PostgreSQL: System Information Functions](https://www.postgresql.org/docs/current/functions-info.html), [pgEdge mirror of PG17 docs](https://docs.pgedge.com/postgresql/v17/the-sql-language/functions-and-operators/system-information-functions-and-operators/), [interdb.jp ch.5.5](https://interdb.jp/pg/pgsql05/05.html), [pgPedia](https://pgpedia.info/p/pg_current_xact_id.html)
- Known drawback: "a long-running transaction in the same database will effectively 'pause' all event handlers" — the watermark cannot pass the oldest open transaction. [search excerpt] — [eugene-khyst/postgresql-event-sourcing README](https://github.com/eugene-khyst/postgresql-event-sourcing/blob/main/README.md)
- A field report that a half-applied version is still broken: credsync issue #74 "the commit-order guard can still skip a change (xid order does not bound seq order)" — a lower xid can hold a higher sequence value, so filtering by xmin while keeping a *sequence-only* cursor still skips; they replaced it with a watermark (PR #76). [search excerpt; one project's finding] — [credsync #74](https://github.com/TheAfricanDreamLab/credsync/issues/74), [credsync PR #76](https://github.com/TheAfricanDreamLab/credsync/pull/76)
- **[local test] Confirmed both halves.** (i) A pure xid window is correct: a single-statement function returning rows with `sync_xid >= :cursor and sync_xid < pg_snapshot_xmin(pg_current_snapshot())` plus `next_cursor = that xmin` returned `rows: [], next_cursor: 793` while transaction 793 was still open (even though transaction 794 had already committed), then `[a(793), b(794)], next_cursor: 795` after it committed. (ii) The mixed form is wrong: T1 gets xid 803 early but takes seq 4 late; T2 (xid 804) takes seq 3 and commits late; a reader filtering `sync_xid < xmin` sees `a seq=4`, sets seq cursor 4, and row `b seq=3` is **missed** after T2 commits. — local PostgreSQL 16.15, 2026-12-19

**(c) Logical replication / WAL (LSN order)**
- Sequin's own product does not rely on sequences: its consistency model uses the WAL with "a monotonically increasing Log Sequence Number (LSN)", combined with keyset-cursor backfills of the table. [search excerpt] — [Sequin consistency model](https://sequinstream.com/docs/concepts/consistency-model)
- Supabase Realtime's Postgres Changes is itself a WAL consumer, but an ephemeral one: it "reads the WAL through a replication slot, broadcasts to connected clients, and moves on"; it keeps no per-subscriber queue and does not track how far each client has read. [search excerpt] — [Supabase blog: Realtime or Pipelines?](https://supabase.com/blog/realtime-or-pipelines-how-to-choose-the-right-tool), [discussion #21093](https://github.com/orgs/supabase/discussions/21093)
- Supabase **Pipelines** (formerly Supabase ETL; public alpha in 2026) is the durable WAL consumer Supabase offers: at-least-once, resumes from the WAL while its replication slot stays valid, connects directly to the replication stream; its destinations are analytics systems (BigQuery, DuckLake, Snowflake…), not app clients. [search excerpt] — [Supabase Pipelines public alpha](https://supabase.com/blog/supabase-pipelines-public-alpha), [Pipelines FAQ](https://supabase.com/docs/guides/database/replication/pipelines-faq), [Realtime or Pipelines?](https://supabase.com/blog/realtime-or-pipelines-how-to-choose-the-right-tool)

**(d) Overlap / trailing window**
- One project facing this race chose "resume with an overlap and deduplicate" as a simpler mitigation and explicitly deferred the exact `pg_snapshot_xmin` filter. [search excerpt] — [plainfeedback #59](https://github.com/seandavi/plainfeedback/issues/59)

**(e) Clock-based `updated_at` cursors**
- Same race with timestamps: "when setting `updated_at` to `now()`, you can have a row with an older timestamp commit after a row with a newer timestamp". [search excerpt] — [Sequin: keyset cursors](https://blog.sequinstream.com/keyset-cursors-not-offsets-for-postgres-pagination/)
- Equal timestamps additionally cause skipped/duplicated rows unless a unique tiebreaker is part of the cursor. [search excerpt] — [dev.to: the cursor pagination that worked until five rows shared a timestamp](https://dev.to/kingsleyonoh/the-cursor-pagination-that-worked-until-five-rows-shared-a-timestamp-47p3)

### Inferences
- **Why (a) is provably correct (proof sketch).** Let every transaction that assigns a `sync_id` hold exclusive lock L from before its first `nextval` until transaction end, with `CACHE 1`. If T′ assigned k and T assigned m > k (T ≠ T′), then T′ called `nextval` earlier in real time while holding L, and T held L when it called `nextval` later; L is exclusive and held to end-of-transaction, so T′ had already ended before T acquired L. Therefore any snapshot that can see T's row (m) was taken after T′ finished, so it also sees T′'s effect (or T′ rolled back and k never exists). Hence "cursor := max sync_id in the page I just read" can never jump over an uncommitted lower id. The one PostgreSQL-internal assumption is that a committing transaction becomes visible to new snapshots *before* its locks are released (in `CommitTransaction`, `ProcArrayEndTransaction` precedes lock release) — I know this from the PostgreSQL source but could not fetch it to cite; the local tests are consistent with it.
- **Why the row may still appear "twice" and that is fine.** The table is mutable: a row read at sync_id 5 may be updated again to 9 and be returned again by a later page. Delta application must therefore be idempotent "replace by id" — which it naturally is.
- **Comparison for this app (single user, a few writes per minute, ~1000 rows).**

  | Fix | Correct? | Cursor | Cost / sharp edges |
  |---|---|---|---|
  | (a) advisory lock + sequence | Yes (proof above) | one `bigint` | Writers are serialized (irrelevant at this write rate). Lock must be taken at statement level/RPC top, not only in the row trigger (deadlock). A forgotten open transaction that wrote to `tasks` (SQL editor) blocks all writers until it ends — mitigate with `lock_timeout`. Sequence values survive `pg_dump`/restore. |
  | (a′) counter row `update sync_head set v=v+1 returning v` (Replicache global version) | Yes | one `bigint` | Same serialization and same "take it first" rule. Gapless, rolls back with the transaction; one hot row (trivial here). |
  | (b) xid8 watermark | Yes, *if* the cursor is the xid window (or the compound `(xid, seq)`), never a bare sequence | `xid8` (send as string; JS numbers lose precision past 2^53) | No writer blocking. Delivery of *everything* stalls behind the oldest open write transaction anywhere in the cluster. Must compute `xmin` and read rows in the **same statement/snapshot**. xid values are cluster-specific (see next bullet). |
  | (c) WAL / LSN | Yes | LSN | Needs an always-on consumer holding a replication slot — not possible with "only Supabase + static hosting + short-lived functions"; a stalled slot retains WAL. |
  | (d) overlap window | Not provable | bigint/time | No bound on how long a transaction holding a low number stays open (PostgREST requests are bounded by `statement_timeout`, but SQL editor / cron / direct connections are not). Reduces, never eliminates. |
  | (e) `updated_at` | No | timestamp | `now()` is transaction *start* time (worse than a sequence), ties, clock steps; client clocks worse still. |

- **xid8 and restores (unverified but important).** Transaction ids belong to the cluster, not to the data. A logical dump/restore (new project, `supabase db dump` → restore, older-style logical backups) starts a new xid counter while the stored `sync_xid` values keep their old, larger numbers, so new writes would sort *before* existing rows and every client cursor would be wrong; `pg_upgrade` and physical backups preserve xids. A third-party source says Supabase uses physical backups for projects on Postgres 15.8.1.079+ and logical dumps for older ones ([SimpleBackups](https://simplebackups.com/blog/how-supabase-native-backup-works)) — I could not confirm from Supabase docs what a free-plan pause/restore does. A sequence is dumped with its current value, so approach (a) does not have this failure mode. This tilts the choice toward (a).
- **One cursor across two tables is only safe if both tables are read in one snapshot.** The design doc shares one sequence between `tasks` and `tray_items` and stores one `lastSyncId`. If the client pulls the two tables with two HTTP requests, a commit between them can be skipped (pull tasks ≤ 10, then tray sees 12, cursor := 12, a task with 11 committed in between is lost). Either keep one cursor per table, or pull both in a single `STABLE` SQL function / single statement.
- **Do not advance the cursor from Realtime events, and do not use "a gap in the numbers" as a miss detector.** Realtime gives no delivery guarantee (§5), and gaps are normal: in my local test an upsert of an existing row burned two sequence values and an `ON CONFLICT DO NOTHING` burned one with no row at all (§2). Only the pull query may move the cursor.
- **Simplest correct design on Supabase (recommended):** global sequence (`CACHE 1`) + transaction-level advisory lock taken in a BEFORE … FOR EACH STATEMENT trigger on every synced table (and again as the first statement of the write RPC) + BEFORE ROW trigger that stamps `sync_id` + soft deletes + pull by `sync_id > :cursor ORDER BY sync_id` through an RPC + Realtime only as a nudge. Reference SQL that I loaded and exercised locally:

```sql
create sequence public.taskspace_sync_seq as bigint cache 1;
revoke all on sequence public.taskspace_sync_seq from public, anon, authenticated;

-- (1) serialize writers BEFORE any row lock is taken (statement level => no deadlock)
create or replace function public.taskspace_sync_lock() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  perform pg_catalog.pg_advisory_xact_lock(7203001);   -- released automatically at commit/rollback
  return null;
end $$;
create trigger a_taskspace_sync_lock
  before insert or update or delete on public.tasks
  for each statement execute function public.taskspace_sync_lock();
-- repeat the same statement trigger on tray_items (same lock key, same sequence)

-- (2) stamp the version; the client can never choose it; no-op updates are dropped
create or replace function public.taskspace_bump_sync() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  if tg_op = 'UPDATE' then
    new.sync_id := old.sync_id;
    if new is not distinct from old then
      return null;            -- nothing changed: skip the write (no number burned, no WAL, no Realtime event)
    end if;
  end if;
  new.sync_id := pg_catalog.nextval('public.taskspace_sync_seq');
  return new;
end $$;
create trigger taskspace_bump_sync
  before insert or update on public.tasks
  for each row execute function public.taskspace_bump_sync();
create unique index tasks_sync_id_idx on public.tasks (sync_id);
```

  The xid8 alternative, for completeness (one statement = one snapshot; cursor is the watermark itself):

```sql
-- column: sync_xid xid8, set in the row trigger with  new.sync_xid := pg_current_xact_id();
create or replace function public.pull_xid(p_cursor xid8) returns jsonb
language sql stable as $$
  with s as (select pg_snapshot_xmin(pg_current_snapshot()) as hi)
  select jsonb_build_object(
    'next_cursor', (select hi::text from s),
    'rows', coalesce((select jsonb_agg(to_jsonb(t) order by t.sync_xid, t.id)
                        from public.tasks t, s
                       where t.sync_xid >= p_cursor and t.sync_xid < s.hi), '[]'::jsonb));
$$;
```

### Gaps
- I could not open the Sequin post to see which remedy it finally recommends beyond the `pg_snapshot_xmin` filter (excerpts also mention shared transaction-level advisory locks and inspecting `pg_locks`); nor the full text of Kevin Grittner's 2016 reply.
- No source was found (and none fetched) for Convex/Zero write-ups on this specific race; nothing is claimed about them here.
- The claim that locks are released only after the commit is visible to new snapshots is from my knowledge of PostgreSQL's `xact.c`, not from a fetched source. The local tests cannot prove it, only fail to contradict it.
- Whether a Supabase free-plan pause/restore or a "restore to new project" preserves xids is unverified (matters only for option (b)).
- PostgreSQL-doc wording in this section came from search excerpts and doc mirrors; the search engine labelled "current" docs as PostgreSQL 19, hosted Supabase runs 15/17 — none of the cited behaviours differ between those versions to my knowledge, but the canonical pages were not readable.

---

## 2. Trigger details (upserts, bulk statements, no-op updates, SECURITY DEFINER/search_path, RLS, gaps/cache, performance)

### Takeaway
A BEFORE INSERT OR UPDATE row trigger does fire on every path that matters (plain update, upsert, bulk upsert, direct table writes), but it fires *more* than once per logical change — an upsert of an existing row burns two numbers and an `ON CONFLICT DO NOTHING` burns one — and it also fires for updates that change nothing, so sequence gaps are normal and no-op suppression has to be explicit. At ~1000 rows the cost of all this is negligible (a full 1000-row pull took ~10 ms locally).

### Cited Findings
- PostgreSQL docs, trigger behaviour: for `INSERT … ON CONFLICT DO UPDATE`, row-level BEFORE INSERT triggers run first and then, for rows that take the update path, row-level BEFORE UPDATE triggers run as well ("it is possible for both to be executed"); the CREATE TRIGGER page says such a statement "will fire both kinds of triggers as needed". Statement-level triggers for both INSERT and UPDATE fire, in the order BEFORE INSERT, BEFORE UPDATE, AFTER UPDATE, AFTER INSERT, and the UPDATE statement-level triggers fire regardless of whether any row took the update path. [search excerpt] — [PostgreSQL: Overview of Trigger Behavior](https://www.postgresql.org/docs/current/trigger-definition.html), [PG15 version](https://www.postgresql.org/docs/15/trigger-definition.html), [CREATE TRIGGER](https://www.postgresql.org/docs/current/sql-createtrigger.html)
- **[local test] Sequence consumption per path** (plain `nextval` row trigger): upsert of an existing row → the row got `sync_id` 8 while 7 was burned by the BEFORE INSERT firing; a 3-row bulk upsert (2 new, 1 existing) returned 10, 11, 13 (12 burned) — all in one transaction, so a reader sees all three or none; `insert … on conflict (id) do nothing` on an existing row returned no row but advanced the sequence by one; `update tasks set title = title` (no real change) bumped `sync_id`. — local PostgreSQL 16.15, 2026-12-19
- No-op updates: PostgreSQL ships `suppress_redundant_updates_trigger()`, which "will prevent any update that does not actually change the data in the row from taking place, in contrast to the normal behavior which always performs the update"; the docs say to use it with care (it has a per-row comparison cost). [search excerpt] — [PostgreSQL: Trigger Functions](https://www.postgresql.org/docs/12/functions-trigger.html)
- **[local test] No-op suppression inside the stamping trigger works**: with `new.sync_id := old.sync_id; if new is not distinct from old then return null; end if;` a patch that sets a field to its current value returned status `noop` and left `sync_id` unchanged; a client-supplied `sync_id` in an UPDATE (`set title='direct', sync_id=1`) was ignored and the row received the next sequence value. — local PostgreSQL 16.15, 2026-12-19
- Sequences: values are never returned on rollback and a crash can skip values, so gaps are expected; `CACHE` > 1 gives per-session blocks and out-of-order values across sessions. [search excerpt] — [Cybertec](https://www.cybertec-postgresql.com/en/gaps-in-sequences-postgresql/), [PostgreSQL: CREATE SEQUENCE](https://www.postgresql.org/docs/current/sql-createsequence.html)
- `SECURITY DEFINER` and `search_path`: Supabase's database linter rule 0011 (`function_search_path_mutable`) flags functions without a pinned `search_path`; the recommended fix is `set search_path = ''` and fully schema-qualifying every reference; Supabase's own function-writing guidance is to default to `SECURITY INVOKER` and use `SECURITY DEFINER` only when needed. [search excerpt] — [Splinter lint 0011](https://supabase.github.io/splinter/0011_function_search_path_mutable/), [Supabase Database Advisors](https://supabase.com/docs/guides/database/database-advisors), [Supabase AI prompt: database functions](https://supabase.com/docs/guides/getting-started/ai-prompts/database-functions)
- PostgREST runs every API request inside one transaction (after role impersonation), so a bulk upsert or an RPC call is atomic. Upserts are `POST` with `Prefer: resolution=merge-duplicates` (primary key by default, `on_conflict` for other unique columns). [search excerpt] — [PostgREST: Transactions](https://docs.postgrest.org/en/stable/references/transactions.html), [PostgREST: Tables and Views](https://docs.postgrest.org/en/latest/references/api/tables_views.html)
- Statement timeouts on Supabase: `anon` 3 s, `authenticated` 8 s by default (per-role, changeable with `alter role … set statement_timeout`). [search excerpt of third-party summaries; official page not read] — [activepieces 2026 guide](https://www.activepieces.com/blog/supabase-api-keys-limits-and-errors-2026-guide), [DeepWiki: supabase/postgres roles](https://deepwiki.com/supabase/postgres/11-role-and-permission-system), [Supabase blog: PostgREST 11.1](https://supabase.com/blog/postgrest-11-1-release)
- **[local test] RLS interaction**: with RLS `user_id = auth.uid()` on `tasks`, a `SECURITY INVOKER` write RPC called as another user could neither see nor patch the row (`ignored_missing`, empty pull); the `SECURITY DEFINER` *trigger* functions still ran (they only take the lock and read the sequence, on which the client role has no privilege). — local PostgreSQL 16.15 with a stubbed `auth.uid()`, 2026-12-19
- **[local test] Performance at this scale**: with 1,000 rows, `task_pull(0, 1000)` (190 KB of JSON) took ~10 ms, the SHA-256 digest RPC ~1.5 ms, an empty delta pull ~0.7 ms (server-side, no network). — local PostgreSQL 16.15, 2026-12-19

### Inferences
- Because Postgres locks the target row before firing BEFORE UPDATE row triggers, anything that can block (advisory lock, `SELECT … FOR UPDATE` on a counter row) belongs in a statement-level trigger or at the top of the RPC, not only in the row trigger (deadlock reproduced in §1).
- Trigger name order matters only among triggers of the same kind: statement-level BEFORE triggers always fire before row-level ones, so the lock trigger is safe regardless of its name; among several BEFORE ROW triggers Postgres fires them alphabetically, so the stamping trigger should sort after any trigger that edits other columns (otherwise the no-op comparison happens too early).
- Make the *trigger* functions `SECURITY DEFINER` (so the client role needs no privilege on the sequence and cannot call `setval`), and keep the *RPCs* `SECURITY INVOKER` so RLS keeps doing the authorization. Pin `search_path = ''` on all of them.
- A lock wait counts toward `statement_timeout`: a writer queued behind the feed lock for more than 8 s is cancelled (SQLSTATE 57014) and must be retried by the client — which is safe only because ops carry idempotency keys (§4).
- Triggers do not fire for `TRUNCATE`, nor when `session_replication_role = replica` (some restore tools) — after any such bulk operation the feed needs a deliberate "everyone full-resyncs" bump (raise `min_cursor`, §3).
- Bulk statements: one transaction takes many sequence values; all become visible atomically, so no reader can see half of them. A pull with `LIMIT` may cut such a group in the middle — harmless, because the cursor is the last `sync_id` actually returned and the rest follow on the next page.

### Gaps
- Supabase's current default privileges on new sequences/functions for `anon`/`authenticated` (and whether they changed for new projects in 2026) were not verified; the `revoke` lines in the sample SQL are defensive.
- The official Supabase timeouts page was not readable; the 3 s / 8 s numbers come from third-party summaries.

---

## 3. Deletions: soft delete vs tombstone table, resurrection, tombstone GC, and what a too-old cursor must do

### Takeaway
A soft-delete column (`deleted_at`) on the same row is the simplest correct choice because the deletion then travels through the same `sync_id` feed as every other change (and it is what Replicache's global-version strategy requires); resurrection is blocked server-side by making the write RPC ignore patches to a tombstoned row unless the patch itself changes `deleted_at`, and by making "create" an `insert … on conflict do nothing`. Tombstones can be garbage-collected only together with an explicitly stored "minimum valid cursor"; a client whose cursor is below it must discard its copy and do a full resync.

### Cited Findings
- Replicache: the global-version strategy "requires soft deletes"; the row-version strategy does not ("Entities can be fully deleted") but pays for it with per-client Client View Records and more expensive pulls. [search excerpt] — [Replicache: global version](https://doc.replicache.dev/strategies/global-version), [Replicache: row version](https://doc.replicache.dev/strategies/row-version)
- Hard deletes are awkward on Supabase Realtime: "RLS policies are not applied to DELETE statements, because there is no way for Postgres to verify that a user has access to a deleted record"; with RLS enabled the `old` record contains only the primary key even with `replica identity full`; DELETE events can only be filtered if the table has `replica identity full`. A user in the Supabase discussion suggests soft deletes so that deletes become ordinary updates. [search excerpt] — [Supabase docs: Postgres Changes](https://supabase.com/docs/guides/realtime/postgres-changes), [discussion #16631](https://github.com/orgs/supabase/discussions/16631)
- Retention and the too-old cursor, as done in practice: an API that keeps tombstones 30 days serves a **full snapshot** to any cursor older than that, and the client "must replace its local state instead of merging into it"; others answer an explicit reset signal (`{"reset": true}`, HTTP 410, or `409 resync_required`); one project forces resync at "retention minus one day" to leave a margin. [search excerpts; practitioner sources] — [MyLinks sync API](http://docs.mylinks.app/api/sync), [progressivewebapps.com: offline-first](https://progressivewebapps.com/architecture/offline-first/), [beanpool PR #1315](https://github.com/beanpool-org/beanpool/pull/1315)
- A documented pitfall: deciding "is this cursor still resumable?" from the *oldest surviving tombstone* is unsafe — once the sweep removes the last tombstone the value goes NULL and a year-old cursor is judged resumable; the retention floor has to be stored explicitly. [search excerpt] — [beanpool PR #1315](https://github.com/beanpool-org/beanpool/pull/1315)
- ElectricSQL has the same escape hatch in its protocol: a `must-refetch` control message / HTTP 409 tells the client to "throw away their local shape data and re-sync from scratch". [search excerpt] — [Electric HTTP API](https://electric.ax/docs/sync/api/http), [Electric shapes guide](https://electric.ax/docs/sync/guides/shapes)
- **[local test] Server-side resurrection block and GC floor** (SQL in §4): after a delete patch (`deleted_at` set, sync_id 6), a stale `{"title":"zombie"}` patch returned `ignored_deleted` and a stale `create` for the same id returned `exists` — row unchanged; an explicit `{"deleted_at": null}` patch undeleted it. The GC function raised `sync_state.min_cursor` to the highest purged `sync_id` *before* deleting; afterwards `task_pull(3)` returned `{"reset": true, "min_cursor": 11}`, `task_pull(0)` returned a normal full snapshot, and a stale patch to the purged row returned `ignored_missing` (no resurrection). — local PostgreSQL 16.15, 2026-12-19

### Inferences
- **Options compared.**

  | | Soft delete column | Separate tombstone table (delete trigger) | Generic `changes` log table |
  |---|---|---|---|
  | Feed | one query, one cursor | two queries that must share a snapshot and a number space | one query, but every write is doubled |
  | Undo | clear the column | re-insert + delete tombstone | n/a |
  | Resurrection guard | `where deleted_at is null` in the RPC | lookup in tombstone table in the RPC | lookup |
  | Realtime | delete = UPDATE event (RLS applies) | DELETE event (RLS not applied, PK only) plus tombstone INSERT | INSERT event on log |
  | Cost | every reader must filter `deleted_at is null` (a partial index / view helps) | live table stays clean | needs its own GC |

  For ~1000 rows the soft-delete column wins on simplicity; the tombstone table is worth it only if other consumers of `tasks` (Notion import, backups, ad-hoc SQL) cannot be taught to filter.
- **Why patch-only + create-only closes the resurrection hole even after GC.** If the protocol has just two op kinds — `create` (insert, do nothing on conflict) and `patch` (update, no insert) — a stale device can only ever *create* rows it created itself and never managed to upload, which by construction nobody else has deleted; all its other ops are patches, which cannot bring back a row that has been purged. Whole-row upserts (what the app does today) are what make resurrection possible.
- **GC rule.** Purge rows with `deleted_at < now() - retention`; in the same transaction (under the feed lock) set `min_cursor := greatest(min_cursor, max(sync_id) of purged rows)`. A cursor `c ≥ min_cursor` has, by definition, already seen every purged tombstone. Cursor `0` (fresh device) is always valid because a full snapshot never needs tombstones. On Supabase this can run from `pg_cron` or be skipped entirely — 1000 rows × years of deletions is still tiny, so "never GC" is a legitimate first version.
- **GC SQL that was exercised locally** (the `sync_state` row is what `task_pull` in §4 reads):

```sql
create table public.sync_state (
  only_row boolean primary key default true check (only_row),
  min_cursor bigint not null default 0          -- cursors below this must full-resync
);
insert into public.sync_state default values;
alter table public.sync_state enable row level security;
create policy sync_state_read on public.sync_state for select to authenticated using (true);

create or replace function public.task_gc_tombstones(p_keep interval default '90 days') returns bigint
language plpgsql security definer set search_path = '' as $$
declare v_floor bigint; v_n bigint;
begin
  perform pg_catalog.pg_advisory_xact_lock(7203001);
  select max(t.sync_id) into v_floor from public.tasks t where t.deleted_at < pg_catalog.now() - p_keep;
  if v_floor is null then return 0; end if;
  update public.sync_state set min_cursor = greatest(min_cursor, v_floor);   -- raise the floor first, explicitly
  delete from public.tasks t where t.deleted_at < pg_catalog.now() - p_keep;
  get diagnostics v_n = row_count;
  return v_n;
end $$;
revoke all on function public.task_gc_tombstones(interval) from public, anon, authenticated;  -- pg_cron / owner only
```

- **Also reset when `cursor > head`.** In my test `task_pull(9999)` against a head of 9 returned "nothing new" — but a cursor ahead of the server means the server went back in time (backup/PITR restore, project recreated). The pull should answer `reset` for that case too.
- **Client behaviour on reset:** fetch the full live set; drop every local row that is not in it *except* rows with a pending `create` in the outbox; keep the outbox and re-apply it on top; then store the new cursor. Retention should be comfortably longer than the longest plausible offline period of a device (the sources use 30 days; 90 days costs nothing here).

### Gaps
- No authoritative (vendor) statement on recommended tombstone retention was found; the 30-day figures are from individual projects.
- Microsoft Graph delta (410 Gone / `resyncRequired`) and CouchDB behaviours were searched for but not surfaced; they are not cited.

---

## 4. Per-field patches server-side: jsonb patch RPC, idempotency keys, batching, returned sync_id, and whether server arrival order is enough

### Takeaway
A single `SECURITY INVOKER` RPC that takes an array of `{op, kind, id, fields}` and applies each with `jsonb_populate_record(existing_row, fields)` gives true "only the fields I sent" semantics (including setting a field to NULL, which `coalesce()` cannot), and an `op_id` ledger written in the same transaction makes retries safe; I ran this locally. Server arrival order per field is exactly what Figma and Linear rely on and is sufficient here; per-field version stamps are only needed if a long-offline device's old edit must *lose* to a newer edit of the same field.

### Cited Findings
- Figma (Evan Wallace, 2019): servers "keep track of the latest value that any client has sent for a given property on a given object"; this is like a last-writer-wins register "except we don't need a timestamp because the server can define the order of events"; the structure "isn't a single CRDT"; object existence is itself a last-writer-wins boolean. [search excerpt of the author's archived copy] — [How Figma's multiplayer technology works](https://madebyevan.com/figma/how-figmas-multiplayer-technology-works/)
- Linear (community reverse-engineering, not an official source): a centralized server establishes a total order — "the sync id, which is an incremental integer"; conflicts are resolved by "a simple Last-Writer-Wins strategy … addressing conflicts in UpdateTransaction only"; clients drop delta packets whose `lastSyncId <= localLastSyncId`; a client whose `lastSyncId` is behind the server's knows it missed packets; offline transactions are queued locally and resent after catch-up, relying on idempotent server execution; first login is a full bootstrap, later sessions catch up by delta. [search excerpt] — [wzhudev/reverse-linear-sync-engine](https://github.com/wzhudev/reverse-linear-sync-engine), [SUMMARY.md](https://github.com/wzhudev/reverse-linear-sync-engine/blob/main/SUMMARY.md)
- Idempotency keys (Brandur Leach): a client-generated unique key sent with the request; the server stores it in an `idempotency_keys` table and commits the key's state in the same transaction as the work it guards, so a retry finds the record instead of repeating the side effect; keys are reaped after a retention period (72 h in his reference implementation; Stripe uses UUID keys). [search excerpt] — [brandur.org: idempotency keys](https://brandur.org/idempotency-keys), [fragment on key lifetime](https://www.brandur.org/fragments/idempotency-keys-crunchy)
- Replicache's equivalent is a per-client monotonically increasing `lastMutationID` updated atomically with the data in the push transaction. [search excerpt] — [Replicache: remote mutations](https://doc.replicache.dev/byob/remote-mutations), [global version](https://doc.replicache.dev/strategies/global-version)
- supabase-js never auto-retries POST/PATCH/PUT/DELETE (so an RPC `POST` is retried only by the app): built-in retries cover GET/HEAD/OPTIONS on 503/520 and network failures. [search excerpt + installed source] — [Supabase docs: automatic retries](https://supabase.com/docs/guides/api/automatic-retries-in-supabase-js), [changelog](https://supabase.com/changelog/45071-automatic-postgrest-retries-for-transient-errors); `node_modules/@supabase/postgrest-js/src/PostgrestBuilder.ts` v2.106.2 ("Only retry idempotent methods (GET, HEAD, OPTIONS)")
- **[local test] The RPC below behaves as intended**: batch of 4 ops → `create` applied (sync_id 1), patch applied (2; injected `sync_id` and `user_id` keys were stripped), a patch with an invalid date was isolated as `error:22007` without failing the batch, a patch to a missing id → `ignored_missing`. Re-sending an applied op returned the stored result with `"duplicate": true` and no new `sync_id`. Two patches from "two devices" to different fields (`status`, then `due`) both survived; `{"due": null}` cleared the field. Sending the same op twice *concurrently* (first transaction held open 1.5 s): the second waited on the feed lock, then returned the first one's result as a duplicate; exactly one ledger row. — local PostgreSQL 16.15, 2026-12-19

```sql
create table public.sync_ops (                 -- idempotency ledger
  op_id uuid primary key,
  user_id uuid not null default auth.uid(),
  applied_at timestamptz not null default now(),
  status text not null,
  sync_id bigint
);
alter table public.sync_ops enable row level security;
create policy sync_ops_own on public.sync_ops for all to authenticated
  using (user_id = auth.uid()) with check (user_id = auth.uid());

create or replace function public.task_apply_ops(p_ops jsonb) returns jsonb
language plpgsql security invoker set search_path = '' as $$
declare
  v_uid uuid := auth.uid();
  v_op jsonb; v_opid uuid; v_id text; v_kind text; v_fields jsonb;
  v_prev record; v_status text; v_sync bigint; v_out jsonb := '[]'::jsonb;
  c_readonly constant text[] := array['id','user_id','sync_id'];
begin
  if v_uid is null then raise exception 'not authenticated' using errcode = '28000'; end if;
  if pg_catalog.jsonb_typeof(p_ops) is distinct from 'array'
     or pg_catalog.jsonb_array_length(p_ops) > 500 then
    raise exception 'ops must be an array of at most 500' using errcode = '22023';
  end if;
  perform pg_catalog.pg_advisory_xact_lock(7203001);      -- same key as the trigger; taken before any row lock

  for v_op in select e from pg_catalog.jsonb_array_elements(p_ops) e loop
    v_opid := (v_op->>'op')::uuid;  v_id := v_op->>'id';  v_kind := coalesce(v_op->>'kind','patch');
    v_fields := coalesce(v_op->'fields','{}'::jsonb) - c_readonly;

    select o.status, o.sync_id into v_prev from public.sync_ops o where o.op_id = v_opid;
    if found then                                          -- a retry: answer from the ledger, change nothing
      v_out := v_out || pg_catalog.jsonb_build_object('op',v_opid,'status',v_prev.status,
                                                      'sync_id',v_prev.sync_id,'duplicate',true);
      continue;
    end if;

    v_sync := null;
    begin                                                  -- subtransaction: one bad op must not poison the batch
      if v_kind = 'create' then
        insert into public.tasks
          select (pg_catalog.jsonb_populate_record(null::public.tasks,
                   v_fields || pg_catalog.jsonb_build_object('id',v_id,'user_id',v_uid))).*
          on conflict (id) do nothing
          returning sync_id into v_sync;
        v_status := case when v_sync is null then 'exists' else 'applied' end;
      else
        update public.tasks t
           set (title, status, parent_id, order_key, due, deleted_at)      -- the writable columns, listed once
             = (select r.title, r.status, r.parent_id, r.order_key, r.due, r.deleted_at
                  from pg_catalog.jsonb_populate_record(t, v_fields) r)    -- absent key = keep, JSON null = set NULL
         where t.id = v_id
           and (t.deleted_at is null or v_fields ? 'deleted_at')           -- tombstone wins unless explicit (un)delete
         returning t.sync_id into v_sync;
        if found then v_status := 'applied';
        elsif exists (select 1 from public.tasks t where t.id = v_id) then
          select t.sync_id, case when t.deleted_at is not null then 'ignored_deleted' else 'noop' end
            into v_sync, v_status from public.tasks t where t.id = v_id;
        else v_status := 'ignored_missing';
        end if;
      end if;
    exception when others then
      v_status := 'error:' || sqlstate;  v_sync := null;
    end;

    insert into public.sync_ops(op_id, user_id, status, sync_id) values (v_opid, v_uid, v_status, v_sync);
    v_out := v_out || pg_catalog.jsonb_build_object('op',v_opid,'status',v_status,'sync_id',v_sync);
  end loop;
  return pg_catalog.jsonb_build_object('results', v_out);
end $$;

create or replace function public.task_pull(p_cursor bigint, p_limit int default 500) returns jsonb
language sql stable security invoker set search_path = '' as $$       -- one statement = one snapshot
  with st as (select min_cursor from public.sync_state),
  page as (select t.* from public.tasks t where t.sync_id > p_cursor
            order by t.sync_id limit least(p_limit, 1000))
  select case when p_cursor <> 0 and p_cursor < (select min_cursor from st)
    then pg_catalog.jsonb_build_object('reset', true, 'min_cursor', (select min_cursor from st))
    else pg_catalog.jsonb_build_object(
      'rows', coalesce((select pg_catalog.jsonb_agg(pg_catalog.to_jsonb(p) order by p.sync_id) from page p), '[]'::jsonb),
      'next_cursor', coalesce((select max(p.sync_id) from page p), p_cursor),
      'has_more', (select count(*) from page) = least(p_limit, 1000),
      'head', (select coalesce(max(t.sync_id), 0) from public.tasks t))
  end
$$;
```

### Inferences
- **Three ways to express "only the sent fields", ranked.** (1) `jsonb_populate_record(existing_row, patch)` with a static writable-column list — keeps absent keys, sets explicit nulls, casts by column type; adding a column means regenerating one list. (2) `case when p ? 'col' then (p->>'col')::type else col end` per column — same semantics, more text. (3) `coalesce((p->>'col')::type, col)` — **cannot set a field to NULL** (undelete, clearing a due date), so it is wrong for this app. Dynamic SQL with `format('%I')` over an allow-list also works but is harder to review.
- **`create` and column defaults.** `jsonb_populate_record(null::tasks, fields)` yields explicit NULLs for missing keys, which override column defaults; either the client sends every column on create (the design doc already says "new rows send all fields") or the insert must list columns and `coalesce` to defaults.
- **Per-op error isolation is necessary for an outbox.** Without the inner `begin … exception` block one malformed op fails the whole batch on every retry and blocks every later edit behind it. With it, the op is recorded as `error:<sqlstate>` and the client can drop or quarantine it. (Each such block is a subtransaction; at ≤500 ops per call that cost is irrelevant.)
- **Batch limits.** Cap ops per call (500 in the sample) so a call stays far below the 8 s `authenticated` statement timeout and the feed lock is held for milliseconds; the client splits larger outboxes into several calls. Each call is one transaction, so a batch is all-or-nothing at the transport level and per-op at the semantic level.
- **What the returned `sync_id` is good for.** It tells the client the version its own write produced (useful to recognise its echo, and for "this op is confirmed once my cursor ≥ that sync_id", Linear-style). The client must **not** jump its pull cursor to it: other devices' lower-numbered changes may not have been pulled yet. Push, then pull.
- **Ledger GC.** Ops can be deleted once no client can still retry them — e.g. older than the tombstone retention; at one row per edit this table grows slowly (tens of thousands of rows per year for a personal app), so a monthly `delete … where applied_at < now() - interval '90 days'` is plenty.
- **Is server arrival order sufficient?** Yes for the stated goal ("two devices edit different fields offline → both survive"): per-field patches already give that with plain arrival-order LWW, and it is the Figma/Linear model. The one behaviour it does not give: device A edits `title` offline on Monday, device B edits `title` on Tuesday and syncs, A reconnects on Wednesday → A's older text wins because it arrived last. If that matters, two server-side options exist without client clocks: (i) the patch carries `base_sync_id` (the row version the client had when the user edited) and the server keeps `field_versions jsonb` (`{field: sync_id of last change}`), skipping a field when `field_versions[field] > base_sync_id` — i.e. "an edit made without having seen the newer value loses"; or (ii) store client-side hybrid-logical-clock stamps per field and compare those — more machinery and it trusts device clocks. For a single user who rarely edits the same field on two devices while offline, plain arrival order is a defensible v1; (i) can be added later without changing the feed.

### Gaps
- No primary Linear source was found; everything about Linear is from a community reverse-engineering repo.
- I found no authoritative write-up of the `field_versions`/`base_sync_id` scheme as such; it is my design inference (a per-field compare-and-set), not a cited pattern.
- Whether PostgREST's `max-rows` cap applies to set-returning functions is reported by one blogger (an RPC "silently capped at 1000 rows", [millarian.com](https://millarian.com/posts/supabase-rpc-silently-capped-at-1000-rows/)) but not confirmed from PostgREST docs; returning a single `jsonb` value, as above, sidesteps the question.

---

## 5. Supabase Realtime in 2026: postgres_changes vs Broadcast vs Presence, delivery guarantees, replay, limits, reconnect behaviour

### Takeaway
Realtime is still best-effort: no delivery guarantee, no per-client queue, nothing recovered for the time a client was disconnected — Supabase's own guidance is to refetch from the database after (re)connecting — so it must be used only as a "something changed, go pull" nudge, never as the feed. New in December 2026: **Realtime Replay went GA (2026-12-11)** and can replay up to 100 persisted Broadcast messages from the last 72 hours on private channels, which softens but does not remove the need for the cursor pull. Known reliability traps: `SUBSCRIBED` fires before the Postgres-Changes listener is actually ready, backgrounded tabs/phones lose the socket silently, and there is a fresh open bug (supabase-js #3053, Dec 2026) where the heartbeat callback never reports the disconnect.

### Cited Findings

**Delivery guarantees and Supabase's catch-up advice**
- The supabase/realtime README states the server "does not guarantee that every message will be delivered to your clients". [search excerpt] — [supabase/realtime](https://github.com/supabase/realtime)
- Supabase blog "Realtime or Pipelines?": Postgres Changes is best effort with no resume on reconnect; Realtime "does not queue" changes and "does not track how far each client has read"; changes made while a client is disconnected "are gone"; for guaranteed delivery it points to Pipelines (at-least-once, resumes from WAL). [search excerpt] — [Supabase blog](https://supabase.com/blog/realtime-or-pipelines-how-to-choose-the-right-tool)
- GitHub discussion "Why doesn't the realtime server guarantee delivery?": Realtime reads the WAL via a replication slot, broadcasts to connected clients and moves on; no per-subscriber queue of undelivered messages; "on reconnect always fetch current state from the database". (The reply quoted is from a community member; the excerpt did not show a maintainer statement.) [search excerpt] — [discussion #21093](https://github.com/orgs/supabase/discussions/21093)

**Postgres Changes: cost, RLS, replica identity, payloads**
- "Database changes are processed on a single thread to maintain the change order", so compute upgrades barely help; "every change event must be checked to see if the subscribed user has access… if you have 100 users subscribed to a table where you make a single insert, it will then trigger 100 'reads'". At scale Supabase suggests a separate table without RLS/filters, or consuming changes server-side and re-streaming them with Broadcast. [search excerpt] — [Supabase docs: Realtime benchmarks](https://supabase.com/docs/guides/realtime/benchmarks), [Realtime reports](https://supabase.com/docs/guides/realtime/reports)
- By default the `old` record of UPDATE/DELETE carries only the primary key; `replica identity full` adds previous values, but with RLS enabled `old` still contains only the primary key; RLS is not applied to DELETE events; DELETE events can be filtered only with `replica identity full`. [search excerpt] — [Supabase docs: Postgres Changes](https://supabase.com/docs/guides/realtime/postgres-changes), [discussion #16631](https://github.com/orgs/supabase/discussions/16631)
- The table must be in the `supabase_realtime` publication and the subscribing role needs a SELECT policy, otherwise no events arrive. [search excerpt] — [Supabase: Postgres Changes troubleshooting](https://supabase.com/docs/guides/troubleshooting/realtime-postgres-changes-troubleshooting)
- Limits page: Postgres Changes payload cap 1,024 KB on all plans — above it, `new`/`old` include only fields whose value is ≤ 64 bytes (truncation, not rejection); Broadcast payload 256 KB (Free) / 3,000 KB (Pro and up); messages per second 100 on Free. Exceeding the rate yields a `tenant_events` error and supabase-js reconnects when throughput drops. [search excerpt; the Pro messages/second figure was inconsistent between excerpts (500 vs 2,500)] — [Supabase docs: Realtime limits](https://supabase.com/docs/guides/realtime/limits), [Realtime reports](https://supabase.com/docs/guides/realtime/reports)

**The SUBSCRIBED-before-ready gap**
- Supabase's troubleshooting guide documents a timing gap between the client reporting `SUBSCRIBED` and the backend replication listener being ready; a write in that window can be missed; the reliable approach is to wait for the backend's `system` message confirming the postgres_changes extension is listening (a fixed ~1 s delay is the weaker fallback). `SUBSCRIBED` only means the channel join succeeded. [search excerpt, including a third-party summary of the guide] — [Supabase: Postgres Changes troubleshooting](https://supabase.com/docs/guides/troubleshooting/realtime-postgres-changes-troubleshooting), [dev.to summary](https://dev.to/ahmed_hassanyaseen_1b7ab/supabase-realtime-not-firing-7-checks-when-postgreschanges-sends-nothing-1oa6)
- **[installed source]** In realtime-js 2.106.2 the subscribe callback gets `SUBSCRIBED` as soon as the join reply (`ok`, with the server's `postgres_changes` binding ids) arrives; `system` is a separate event type (`REALTIME_LISTEN_TYPES.SYSTEM = 'system'`) that the app has to listen for itself. — `node_modules/@supabase/realtime-js/src/RealtimeChannel.ts` (lines ~140–385), v2.106.2
- Related server bugs reported in 2026: filtered postgres_changes subscriptions dropped without a row in `realtime.subscription` while the client still reported `SUBSCRIBED` (realtime #2086); a subscriber recorded although a later subscription in the same transaction rolled back (realtime #2392, fix PR #2393). [search excerpt; status of fixes not verified] — [realtime #2086](https://github.com/supabase/realtime/issues/2086), [realtime #2392](https://github.com/supabase/realtime/issues/2392), [PR #2393](https://github.com/supabase/realtime/pull/2393)

**Broadcast, Broadcast from Database, Replay**
- `realtime.send()` inserts an arbitrary message into `realtime.messages`; `realtime.broadcast_changes()` is the higher-level helper meant to be called from a trigger and emits a Postgres-Changes-compatible payload; trigger-based broadcasts require private channels with Realtime Authorization (RLS policies on `realtime.messages`, client subscribes with `private: true` and a valid token). `realtime.messages` is partitioned per day and messages are deleted after 3 days. [search excerpt] — [Supabase docs: Broadcast](https://supabase.com/docs/guides/realtime/broadcast), [Realtime concepts](https://supabase.com/docs/guides/realtime/concepts), [blog: Broadcast from Database](https://supabase.com/blog/realtime-broadcast-from-database)
- **Broadcast Replay**: public alpha on 2025-12-05 (private channels only, only messages published from the database, client ≥ supabase-js 2.74.0, configured via `config.broadcast.replay = { since, limit }` together with `private: true`). [search excerpt] — [blog: Realtime Broadcast Replay](https://supabase.com/blog/realtime-broadcast-replay)
- **Realtime Replay GA, changelog dated 2026-12-11** (eight days before these notes): replay now covers messages from Broadcast from Database, WebSocket sends and the REST API, including binary payloads; clients sending with the new `persist` option need supabase-js ≥ 2.119.0; `limit` is at most 100 (raised from 25); Realtime keeps messages for 72 hours; private channels only, governed by RLS on `realtime.messages` (checked before a message is stored or replayed); available on all projects at no extra cost; self-hosted needs Realtime ≥ v2.180.0. [search excerpt; a docker changelog entry from 2026-11-30 mentioned a 200-message limit, which the GA post appears to supersede] — [changelog: Realtime Replay is generally available](https://supabase.com/changelog/realtime-replay-ga), [blog: Realtime Replay is now generally available](https://supabase.com/blog/realtime-replay-generally-available)
- Third-party measurement (one test, indicative only): Postgres Changes write-to-screen median ~368–418 ms vs ~58–125 ms for Broadcast. [search excerpt] — [dev.to: Neon Realtime vs Supabase Realtime](https://dev.to/kubeden/neon-realtime-vs-supabase-realtime-410g)

**Background tabs, heartbeat, reconnect**
- Supabase KB "Handling Silent Disconnections in Backgrounded Applications": browsers throttle timers in background tabs so heartbeats stop and the socket dies silently; "it is strongly recommended to combine both the `heartbeatCallback` and the `worker: true` options" — the worker keeps heartbeats running off the main thread, the callback lets the app call `client.connect()` when the status becomes `'disconnected'`. [search excerpt] — [Supabase KB](https://supabase.com/docs/guides/troubleshooting/realtime-handling-silent-disconnections-in-backgrounded-applications-592794)
- **[installed source]** realtime-js 2.106.2: `HEARTBEAT_INTERVAL: 25000` ms, `DEFAULT_TIMEOUT = 10000` ms; options `heartbeatIntervalMs`, `heartbeatCallback(status, latency)`, `reconnectAfterMs(tries)`, `worker` (default `false`), `workerUrl`, `accessToken`; `HeartbeatStatus = 'sent' | 'ok' | 'error' | 'timeout' | 'disconnected'`; every heartbeat `'sent'` also triggers a token refresh towards the socket (`_setAuthSafely`). — `node_modules/@supabase/realtime-js/src/RealtimeClient.ts`, `src/lib/constants.ts`, v2.106.2
- Open bug, filed ~2026-12-09 against 2.118.0 (React Native Android): calling `disconnect()` on a still-connecting socket can leave an open but detached connection — channels stay `joined`, heartbeats stop, and "realtime-js drops the `disconnected` heartbeat status before it reaches `heartbeatCallback`", so the app is never told. [search excerpt; no fix found] — [supabase-js #3053](https://github.com/supabase/supabase-js/issues/3053)
- The background-tab websocket loss itself is a years-old known issue. [search excerpt] — [realtime-js #121](https://github.com/supabase/realtime-js/issues/121)

### Inferences
- **Role of each feature for this app.** Postgres Changes = zero-setup nudge (RLS-checked, full row in payload, one subscriber so the per-change RLS read is irrelevant). Broadcast from Database = a leaner nudge: a statement-level AFTER trigger can `realtime.send` a tiny `{head: <max sync_id>}` to a private per-user topic — no row payloads, no `replica identity` questions, replayable. Presence = not needed (it tracks who is online, not data).
- **`replica identity full` is not required** for a nudge design: the client ignores `old` and pulls by cursor. With soft deletes there are no user-visible DELETE events either, which removes the "DELETE events are not RLS-filtered" leak (only GC emits DELETEs; exclude DELETE from the subscription or from the publication).
- **Replay does not replace the cursor.** 100 messages / 72 hours / private Broadcast only: a phone offline for a week, or a burst of more than 100 edits, exceeds it; the pull by `sync_id` has neither limit. Replay is useful at most to shave one round-trip when nothing was missed.
- **Pull triggers that together make missed nudges harmless:** (1) every time a channel reports `SUBSCRIBED` (first join and every rejoin) and again when the postgres_changes `system` "ok" message arrives; (2) on every nudge; (3) on `visibilitychange → visible`, `pageshow`, `online`; (4) on `heartbeatCallback` statuses `timeout`/`disconnected`/`error` after reconnecting; (5) a slow periodic pull (e.g. every 60 s while visible) as the backstop for #3053-style silent death. An empty pull is a ~1 ms query, so over-pulling costs nothing.
- **Use `worker: true` + `heartbeatCallback`** as the KB says, but because of #3053 do not treat the callback as the only liveness signal — also compare "time since last heartbeat `ok`" against ~2× the 25 s interval and rebuild the channel if it is stale.
- **Mobile resume.** On iOS/Android a suspended PWA's socket is dead on return; realtime-js rejoins automatically in most cases, but everything written while suspended is simply absent, so resume must always run trigger (3) regardless of what the channel state says.
- **Ordering of pull vs. applying Realtime payloads.** If the client applies row payloads from Realtime directly (as the design doc does today) it has to reconcile them with concurrent pulls (compare `sync_id` per row, never move the cursor from them). Treating events purely as nudges removes that whole class of bugs at the price of one small request per remote change — a good trade for a single-user app.

### Gaps
- I could not read the GA changelog/blog in full: the exact client API for `persist`, how replayed messages are marked (`meta.replayed`), and whether replay ordering is guaranteed are unverified.
- Whether supabase-js #3053 is fixed in a release after 2.118.0 is unknown.
- The exact text of the postgres_changes `system` message (commonly reported as status `ok`, "Subscribed to PostgreSQL") was not confirmed from the docs.
- Current Free-plan connection/monthly-message quotas were only seen on third-party pages and are not quoted.
- No official statement was found on iOS/Android PWA background behaviour specific to Supabase beyond the KB article.

---

## 6. supabase-js request behaviour relevant to robustness (timeouts, retries, auth lock hangs, row caps, counts, ETag)

### Takeaway
Out of the box a supabase-js request can hang forever (no default timeout), mutations are never retried, and — on the 2.106.2 this repo has installed — every auth-touching call still goes through a `navigator.locks` mutex that has a long history of deadlock/hang reports and that auth-js removed in 2.107.0 (June 2026). The fixes are small: set `db.timeout` (or pass an `AbortSignal`), retry writes yourself with idempotency keys, never `await` Supabase calls inside `onAuthStateChange`, and plan an upgrade past 2.107. PostgREST silently truncates at 1,000 rows by default and has no ETag/conditional-GET support that I could find.

### Cited Findings
- Timeouts: Supabase's retry guide recommends `.abortSignal(AbortSignal.timeout(ms))` because "a request that hangs never fails, so it never reaches the retry logic". [search excerpt] — [Supabase docs: automatic retries in supabase-js](https://supabase.com/docs/guides/api/automatic-retries-in-supabase-js)
- **[installed source]** supabase-js 2.106.2 has a client option `db: { timeout: <ms> }` ("Optional timeout in milliseconds for PostgREST requests"); postgrest-js implements it by wrapping fetch with an `AbortController` + `setTimeout` ("requests will automatically abort after this duration to prevent indefinite hangs"); it is unset by default. It applies to PostgREST only (not auth/storage/realtime), as a third-party PR also notes. — `node_modules/@supabase/supabase-js/src/lib/types.ts` (~l.103–113), `node_modules/@supabase/postgrest-js/src/PostgrestClient.ts` (~l.55–145), v2.106.2; [Tankwart PR #155](https://github.com/RoyaleLanze/Tankwart/pull/155)
- Automatic retries: introduced in supabase-js v2.102.0; only idempotent methods (GET, HEAD, OPTIONS — the changelog lists GET and HEAD) on 503/520 and network errors, exponential backoff without jitter; POST/PATCH/PUT/DELETE are never retried; can be disabled per client (`db.retry: false`) or per query (`.retry(false)`). [search excerpt + installed source] — [changelog](https://supabase.com/changelog/45071-automatic-postgrest-retries-for-transient-errors), [docs](https://supabase.com/docs/guides/api/automatic-retries-in-supabase-js), [docs correction PR #50749](https://github.com/supabase/supabase/pull/50749); `node_modules/@supabase/postgrest-js/src/PostgrestBuilder.ts` v2.106.2
- **[installed source]** Retry constants in postgrest-js 2.106.2: `DEFAULT_MAX_RETRIES = 3`, delay `min(1000 * 2^attempt, 30000)` ms, `RETRYABLE_STATUS_CODES = [520, 503]`, `RETRYABLE_METHODS = ['GET','HEAD','OPTIONS']`; a rejected fetch whose error is named `AbortError` (or code `ABORT_ERR`) is "never" retried, other network errors are retried for idempotent methods only. `rpc(fn, args, { get: true })` exists, i.e. a read-only function can be called with GET (and thus be auto-retried). — `node_modules/@supabase/postgrest-js/src/types/common/common.ts`, `src/PostgrestBuilder.ts` (~l.325–345), `src/PostgrestClient.ts` (~l.217, 387), v2.106.2
- Interaction trap: a hand-rolled `global.fetch` wrapper using `AbortSignal.timeout` produced a `TimeoutError` that the retry loop retried 3× with backoff (slow failure instead of fast); supabase-js PR #2732 changed the retry guard to treat `TimeoutError` like `AbortError`. [search excerpt; which release contains #2732 not verified] — [supabase-js PR #2732](https://github.com/supabase/supabase-js/pull/2732)
- auth-js methods take no `AbortSignal` (open issue), so auth calls can only be bounded by a `global.fetch` wrapper or the lock timeout. [search excerpt] — [supabase-js #2942](https://github.com/supabase/supabase-js/issues/2942)
- Auth lock hangs (2024–2026): repeated reports that auth-js holds the `navigator.locks` lock while awaiting `onAuthStateChange` subscribers, so a subscriber that calls `getSession()` or runs a query deadlocks on the lock it is blocking; the same path runs on session recovery, token refresh and every hidden→visible transition (`_recoverAndRefresh`); `signInWithPassword()`/`setSession()` hanging after a 200 response; browser clients hanging indefinitely on orphaned Web Locks. [search excerpt] — [supabase-js #2013 "Auth-JS Deadlock Issue"](https://github.com/supabase/supabase-js/issues/2013), [supabase-js #2111](https://github.com/supabase/supabase-js/issues/2111), [supabase-js #1594](https://github.com/supabase/supabase-js/issues/1594)
- Workarounds seen across affected projects: keep the `onAuthStateChange` callback synchronous and defer Supabase calls with `setTimeout(0)`; register a single listener; coalesce concurrent `getSession()` calls into one promise; add request timeouts; as a last resort pass a no-op/per-tab `lock` (a maintainer is quoted as not knowing what might go wrong without the lock). [search excerpt; third-party PRs] — e.g. [threatbase PR #13](https://github.com/kalidada18/threatbase/pull/13), [club-platform PR #29](https://github.com/hainoir/club-platform/pull/29), [maple-gains-tracker PR #41](https://github.com/ramerax/maple-gains-tracker/pull/41)
- **[installed source]** auth-js 2.106.2: default `lockAcquireTimeout: 5000` ms; `this.lock = navigatorLock` whenever `persistSession` is on in a browser with `navigator.locks`; `_onVisibilityChanged` on `visible` awaits `initializePromise` and then `_acquireLock(lockAcquireTimeout, …)` to run `_recoverAndRefresh()`; `locks.ts` contains steal/timeout handling. — `node_modules/@supabase/auth-js/src/GoTrueClient.ts` (~l.198, 374–386, 5073–5100), `src/lib/locks.ts`, v2.106.2
- **Recent change — auth-js 2.107.0 (changelog excerpt dated 2026-06-02):** "auth: remove navigator.locks-based mutex; introduce commit guard + dispose() (#2392)". Since then refreshes are coordinated without a lock by default (single-flight dedupe within a tab, a storage commit guard across tabs); supabase-js 2.118 logs that the `lock` option is deprecated and will be removed in v3; callers may need to handle `AuthRefreshDiscardedError`; one project notes the new behaviour was "still being patched at 2.117.1". Earlier mitigations: ≥ 2.98 recovers the navigator lock with `steal` after a timeout, ≥ 2.103 stops leaking the raw `AbortError`. [search excerpt — all from third-party issues/PRs quoting the changelog; the official release notes were not readable] — [IsaiahCalvo/Survey #2386](https://github.com/IsaiahCalvo/Survey/issues/2386), [afiacao PR #3198](https://github.com/LucasSardenbergL/afiacao/pull/3198), [reswell PR #906](https://github.com/ReswellApp/reswell/pull/906)
- Row cap: Supabase projects return at most 1,000 rows per request by default (PostgREST `db-max-rows`, changeable in API settings); the rest is dropped **without an error**; one author saw an RPC return exactly 1,000 rows with `error: null`. Page with `.range()` over a total order and loop until a short page. [search excerpt; secondary sources] — [pedroquadro.com](https://pedroquadro.com/en/blog/supabase-mil-linhas-max-rows), [millarian.com](https://millarian.com/posts/supabase-rpc-silently-capped-at-1000-rows/), [hesham.us field manual](https://www.hesham.us/supabase-field-manual/supabase-postgrest-max-rows-and-range-pagination), [dev.to](https://dev.to/frame_studio_412fedf5273d/supabase-silently-caps-queries-at-1000-rows-here-is-the-15-line-fix-i-shipped-1khb)
- Counts: `count: 'exact'` with `head: true` returns the total without rows (via `Prefer: count=exact` and `Content-Range`); `'planned'`/`'estimated'` are cheaper approximations for large tables. [search excerpt; secondary sources] — [hesham.us](https://www.hesham.us/supabase-field-manual/supabase-postgrest-max-rows-and-range-pagination), [bettersupabase.com](https://bettersupabase.com/docs/repository/pagination)

### Inferences
- **Concrete client settings for this app (2.106.2 today):** `createClient(url, key, { db: { timeout: 15000 }, realtime: { worker: true, heartbeatCallback } })`; wrap RPC writes in the app's own retry (5 s / 15 s / 60 s, as the design doc already plans) — safe because each op has an `op_id`; for reads the built-in GET retry is fine, but note an RPC call is a POST by default and therefore **not** auto-retried; calling the pull as `rpc('task_pull', args, { get: true })` (present in 2.106.2) makes it a retryable GET — the function must then be `STABLE`, as in the sample.
- **The `visibilitychange` hazard on 2.106.2.** Returning to the tab makes auth-js take the lock and refresh; any data request issued at that moment waits for `getSession()` behind the same lock (up to the 5 s acquire timeout, longer if a callback deadlocks). Since "tab becomes visible" is exactly when the sync engine wants to pull, the pull must have its own timeout and retry, and no Supabase call may be awaited inside `onAuthStateChange`.
- **Upgrade consideration.** `^2.106.2` will already float to ≥ 2.107 on the next `npm install`/lockfile refresh, silently switching the auth concurrency model; that deserves an explicit, tested upgrade (and gives access to `persist`/Replay at ≥ 2.119.0) rather than an accidental one. Counter-weight: #3053 was reported on 2.118.0.
- **Cheap reconciliation reads.** `select=id,sync_id` for 1,000 rows is ~40 KB uncompressed — cheap enough to diff directly; a head-only `count=exact` plus `max(sync_id)` is cheaper still but an RPC returning both in one snapshot (§7) is cleaner than two requests.
- **Pagination.** Either return one `jsonb` value from an RPC (one row — not subject to row truncation) or page by `sync_id` with `limit` ≤ 1000 and loop until `has_more` is false; never rely on "got fewer than I asked for" when the server cap may be lower than the page size.

### Gaps
- **ETag / `If-None-Match`:** two searches found no PostgREST documentation or issue describing conditional-GET support; I believe PostgREST does not implement ETags natively, but that is unverified. It is also unnecessary here — an empty delta pull is already the "304".
- Official auth-js release notes for 2.107.0–2.118 were not readable; everything about the lockless change is relayed by third-party repos quoting the changelog.
- In 2.106.2 only errors named `AbortError` are exempt from retry, so `db.timeout` (which calls `controller.abort()`) fails fast, whereas `AbortSignal.timeout()` rejects with `TimeoutError` and would be retried up to 3× on GETs — consistent with PR #2732 being a later fix, but I did not confirm which release first contains that PR.
- The official Supabase page stating the 1,000-row default was not fetched (only secondary sources).

---

## 7. Cheap integrity check to detect divergence without full reads

### Takeaway
One small RPC returning `{head = max(sync_id), row count, sha256 over the sorted "id:sync_id" list}` lets a client verify its whole copy in a single ~1–2 ms query; the client compares only when its cursor equals `head` and its outbox is empty, and on mismatch falls back to an id/sync_id diff or a full resync. This is the same idea PowerSync uses per bucket (checksum mismatch ⇒ re-download that bucket).

### Cited Findings
- PowerSync protocol: "For any checkpoint, the client and server compute a per-bucket checksum. This is essentially the sum of checksums of individual operations within the bucket"; if validation fails "the client will delete the bucket and start a new sync session"; a checkpoint is announced with a checksum per bucket, operations are streamed from the client's last operation id, and the client "only updates its local state when it has all the data matching a checkpoint". [search excerpt] — [PowerSync protocol](https://docs.powersync.com/architecture/powersync-protocol), [PowerSync consistency](https://docs.powersync.com/architecture/consistency)
- Linear (community reverse-engineering): a client detects it is behind by comparing its `lastSyncId` with the server's; first load is a full bootstrap, later loads are deltas. [search excerpt] — [reverse-linear-sync-engine](https://github.com/wzhudev/reverse-linear-sync-engine)
- ElectricSQL: the server can order a client to discard and refetch (`must-refetch` / 409) when its position is no longer valid. [search excerpt] — [Electric HTTP API](https://electric.ax/docs/sync/api/http)
- **[local test] Digest RPC**: the function below returned `{"head": 9, "live": 1, "total": 1, "sha256": "731c2ec3…"}`; computing SHA-256 over the same newline-joined `id:sync_id` string outside the database (`sha256sum`) gave the identical hash; with 1,000 rows the call took ~1.5 ms. — local PostgreSQL 16.15, 2026-12-19

```sql
create or replace function public.task_digest() returns jsonb
language sql stable security invoker set search_path = '' as $$
  select pg_catalog.jsonb_build_object(
    'head',  coalesce(max(t.sync_id), 0),
    'total', count(*),
    'live',  count(*) filter (where t.deleted_at is null),
    'sha256', pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(
                coalesce(pg_catalog.string_agg(t.id || ':' || t.sync_id, E'\n' order by t.id collate "C"), ''),
                'UTF8')), 'hex'))
  from public.tasks t          -- RLS limits this to the caller's rows
$$;
```

### Inferences
- **How the client uses it.** Call `task_digest()`; if `digest.head ≠ local cursor`, just pull (not comparable yet). If equal and the outbox is empty, compute SHA-256 (WebCrypto `crypto.subtle.digest`) over local rows sorted by id as `id:sync_id` joined with `\n`; equal ⇒ provably the same set of row versions. On mismatch: fetch `select id, sync_id` (≈40 KB for 1,000 rows), diff, re-fetch the differing ids, delete local extras, and log the incident — a mismatch means a bug, so it should be loud.
- **What it does and does not cover.** Because `sync_id` changes on every server-side change of a row, equal `(id, sync_id)` sets imply equal server row versions; it does not detect a client that stored the right version but corrupted a field locally (that needs a content hash, e.g. `md5(row::text)`, which is harder to reproduce byte-for-byte in JS).
- **Sort order must match.** `collate "C"` sorts by UTF-8 bytes; JavaScript's default string comparison sorts by UTF-16 code units. They agree for ASCII ids (UUIDs, nanoid, the app's text ids); for arbitrary Unicode ids compare encoded bytes on the client instead.
- **Row count + `max(sync_id)` alone is a weaker but free check** (it is already in the pull response as `head`); it catches "missing or extra row" but not "stale row with the right count". With tombstones kept in the table, `total` should include deleted rows, since the client stores (or at least counts) them too — otherwise compare `live` only.
- **How often.** Not continuously: once per app start and then at most hourly/daily is ample; the sources' systems verify at natural checkpoints (PowerSync: every checkpoint; Linear/Electric: on detecting an invalid position). Combined with "full resync on reset", this gives three layers: delta pull (normal), digest (detects silent divergence), full resync (repairs).
- **Both tables.** If `tray_items` shares the sequence, either give each table its own digest/cursor or compute one digest over both inside the same statement so the two halves are from one snapshot.

### Gaps
- No source was found stating how often production sync engines run a *full* reconciliation; the cadence above is a judgment, not a cited practice.
- PowerSync's exact checksum function and Replicache/Zero equivalents were not retrieved.
- A content-level (per-row hash) check was not prototyped.
