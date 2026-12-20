// 差分読み（docs/task-sync-design.md の段 2）の、通信にも画面にも依らない部分。
//
// サーバーは書き込みのたびに通し番号（sync_id）を振る。端末は「どこまで受け取ったか」
// （カーソル）を覚えておき、その続きだけを読む。行を消したことも同じ番号の列に
// 記録されているので、全件を読まなくても「消えた」が分かる。
//
// ここでの約束：
//   ・カーソルを進められるのは、差分読みで届いたものを当て終えたときだけ
//   ・読み始めたときのカーソルと、当てるときのカーソルが違えば、その結果は捨てる
//   ・同じ行が何度出てきても、番号がいちばん大きいものだけを採る
import { mergeRemoteRows, rowHash, isPending } from "./task-merge.js";

// 1回に読む行数。サーバー側の上限は 2000。
export const PULL_PAGE = 1000;
// 1回の読み直しで読むページ数の上限（輪になって抜けられないのを防ぐ）。
export const PULL_MAX_PAGES = 60;

const isList = (value) => Array.isArray(value);
const asNumber = (value) => (typeof value === "number" && Number.isFinite(value) ? value : Number(value));

// サーバーが返した1ページが、読める形をしているか。
export function isPullPage(page) {
  return !!page && typeof page === "object"
    && isList(page.tasks) && isList(page.tray) && isList(page.deleted)
    && Number.isFinite(asNumber(page.next_cursor)) && Number.isFinite(asNumber(page.head));
}

// 届いたページをまとめる。行ごとに「最後の姿」1つだけにする。
//   row が null … 行そのものが消された
//   row.deleted_at がある … 消した印が付いた（行は残っている）
// 返す entries は番号の小さい順。
export function collapsePages(pages, from = 0) {
  const byKey = new Map();
  let cursor = from;
  let head = 0;
  let minClient = 0;
  const put = (table, id, syncId, row) => {
    if (typeof id !== "string" || !id || !Number.isFinite(syncId)) return;
    const key = `${table}:${id}`;
    const known = byKey.get(key);
    if (!known || known.syncId < syncId) byKey.set(key, { table, id, syncId, row });
  };
  for (const page of pages) {
    if (!isPullPage(page)) throw new Error("差分読みの返事が読めない形でした");
    for (const row of page.tasks) put("tasks", row?.id, asNumber(row?.sync_id), row);
    for (const row of page.tray) put("tray", row?.id, asNumber(row?.sync_id), row);
    for (const gone of page.deleted) put(gone?.table === "tasks" ? "tasks" : "tray", gone?.id, asNumber(gone?.sync_id), null);
    const next = asNumber(page.next_cursor);
    // 番号は戻らない。戻っていたら、途中で何かがおかしい。
    if (next < cursor) throw new Error("差分読みの番号が戻りました");
    cursor = next;
    head = Math.max(head, asNumber(page.head));
    minClient = Math.max(minClient, asNumber(page.min_client) || 0);
  }
  const entries = [...byKey.values()].sort((a, b) => a.syncId - b.syncId);
  return { from, cursor, head, minClient, entries };
}

// 画面から外す行か（消された・消した印が付いた）。
export const isGone = (entry) => !entry.row || entry.row.deleted_at != null;

// 持ち越し（前に当てられなかったぶん）と、今回届いたぶんをあわせる。
// 同じ行は番号の大きいほうだけを採る（新しく届いたほうが、持ち越しに取って代わる）。
export function mergeEntries(carried, entries) {
  if (!carried.length) return entries;
  const byKey = new Map();
  for (const entry of [...carried, ...entries]) {
    const key = `${entry.table}:${entry.id}`;
    const known = byKey.get(key);
    if (!known || known.syncId <= entry.syncId) byKey.set(key, entry);
  }
  return [...byKey.values()].sort((a, b) => a.syncId - b.syncId);
}

// 全件を読んだあとの持ち越し。全件読みでも、送信待ちの行には向こうの値を当てていない：
//   向こうにある行 … 届いた姿を持ち越す
//   向こうに無い行 … 揃っていたことのある行なら「消えた」を持ち越す（番号 0。本物の続きが届けば、そちらが勝つ）
// pendingIds は当てる前に送信待ちだった行、synced は当てる前の「揃った姿」の覚え。
export function carryAfterFull({ entries, pendingIds, synced }) {
  if (!pendingIds.size) return [];
  const carried = [];
  const seen = new Set();
  for (const entry of entries) {
    if (entry.table !== "tasks" || isGone(entry)) continue;
    seen.add(entry.id);
    if (pendingIds.has(entry.id)) carried.push(entry);
  }
  for (const id of pendingIds) {
    if (!seen.has(id) && synced.has(id)) carried.push({ table: "tasks", id, syncId: 0, row: null });
  }
  return carried.sort((a, b) => a.syncId - b.syncId);
}

// 置き場に書いてよいカーソル。当てられずに持ち越している行があるうちは、その手前で止める。
// （持ち越しは走っている間だけの覚え。閉じて開き直したときに、そこから読み直せるように）
export function durableCursor(cursor, carried) {
  let at = cursor;
  for (const entry of carried) at = Math.min(at, entry.syncId - 1);
  return Math.max(0, at);
}

// 差分をタスクに当てる。
//   生きている行 … 向こうから届いた行として当てる（送信待ちは巻き戻さない＝ mergeRemoteRows）
//   消えた行     … 向こうと揃っていたことのある行だけ外す。この端末で作り直した行
//                  （消したあと取り消しで戻した、など。まだ送っていない）は残す
//   自分が消した行（tombstones）の「消えた」は、消せたことの確認として返す
// 送信待ちで当てられなかった行は skipped で返す。カーソルは先へ進むので、呼ぶ側が持ち越して
// 次に当て直す（送ればその折り返しが取って代わる。送らずに元へ戻したら、ここで向こうの値が入る）。
export function applyTaskEntries({
  local,
  synced,
  entries,
  tombstones = new Set(),
  toTask = (row) => row,
  mergeRow = (incoming) => incoming,
  hash = rowHash,
}) {
  const live = [];
  const goneIds = [];
  for (const entry of entries) {
    if (entry.table !== "tasks") continue;
    if (isGone(entry)) goneIds.push(entry.id);
    else live.push(toTask(entry.row));
  }
  const merged = mergeRemoteRows({ local, remote: live, synced, hash, tombstones, mergeRow });
  let { rows } = merged;
  const next = merged.synced;
  const removed = [];
  const confirmedDeletes = [];
  if (goneIds.length) {
    const byId = new Map(rows.map((row) => [row.id, row]));
    const drop = new Set();
    for (const id of goneIds) {
      if (tombstones.has(id)) confirmedDeletes.push(id);
      // 向こうに無い行に「揃った姿」は無い。覚えは必ず外す
      // （残すと、あとで取り消しで戻した行が「送らなくてよい行」に見えて、どこにも送られない）。
      next.delete(id);
      const here = byId.get(id);
      // 覚えが無い行は、この端末で作って（または戻して）まだ送っていない行。消さない。
      if (!here || !synced.has(id)) continue;
      drop.add(id);
      removed.push(here);
    }
    if (drop.size) rows = rows.filter((row) => !drop.has(row.id));
  }
  const keptIds = new Set(merged.kept.map((row) => row.id));
  const skipped = keptIds.size
    ? entries.filter((entry) => entry.table === "tasks" && !isGone(entry) && keptIds.has(entry.id))
    : [];
  return {
    rows,
    synced: next,
    added: merged.added,
    updated: merged.updated,
    kept: merged.kept,
    skipped,
    removed,
    confirmedDeletes,
  };
}

const trayRank = (item) => (typeof item.sortOrder === "number" ? item.sortOrder : 999999);

// 差分を TRAY に当てる。TRAY は行が小さく、並びは向こうの sort_order が持っているので、
// 届いた行はそのまま採り、sort_order の順に並べ直す。
// 何も変わらなければ、渡された配列をそのまま返す。
export function applyTrayEntries({ local, entries, tombstones = new Set(), toTray = (row) => row }) {
  let items = local;
  const removedIds = [];
  const upserted = [];
  for (const entry of entries) {
    if (entry.table !== "tray") continue;
    if (isGone(entry)) {
      if (items.some((item) => item.id === entry.id)) {
        items = items.filter((item) => item.id !== entry.id);
        removedIds.push(entry.id);
      }
      continue;
    }
    if (tombstones.has(entry.id)) continue;
    const incoming = toTray(entry.row);
    const at = items.findIndex((item) => item.id === incoming.id);
    if (at !== -1 && JSON.stringify(items[at]) === JSON.stringify(incoming)) continue;
    items = at === -1 ? [...items, incoming] : items.map((item, i) => (i === at ? incoming : item));
    upserted.push(incoming.id);
  }
  if (upserted.length) items = items.slice().sort((a, b) => trayRank(a) - trayRank(b));
  return { items, removedIds, upserted, changed: items !== local };
}

// 全件を読んだときの TRAY。届かなかった行のうち、向こうと揃っていたもの（known）は
// 「向こうで消えた」とみなして外す。この端末で足してまだ送っていない行は残す。
export function replaceTray({ local, remote, tombstones = new Set(), known = new Set() }) {
  const incoming = remote.filter((item) => !tombstones.has(item.id));
  const ids = new Set(incoming.map((item) => item.id));
  const mine = local.filter((item) => !ids.has(item.id) && !known.has(item.id));
  const items = [...incoming, ...mine];
  const same = items.length === local.length && items.every((item, i) => JSON.stringify(item) === JSON.stringify(local[i]));
  return { items: same ? local : items, changed: !same };
}

// --- 照合 ---
// サーバーの taskspace_sync_digest と同じものを、手元の写しから作る。
// 「id:番号」を id の順（文字コードの順）に並べ、カンマでつなぐ。

// Postgres の collate "C"（UTF-8 のバイト順）と同じ順。
// JavaScript のふつうの比較は UTF-16 の順なので、絵文字などで食い違う。
export function compareByCodePoint(a, b) {
  const x = Array.from(a);
  const y = Array.from(b);
  const n = Math.min(x.length, y.length);
  for (let i = 0; i < n; i += 1) {
    const d = x[i].codePointAt(0) - y[i].codePointAt(0);
    if (d) return d;
  }
  return x.length - y.length;
}

export function digestText(pairs) {
  return pairs
    .slice()
    .sort((a, b) => compareByCodePoint(a[0], b[0]))
    .map(([id, syncId]) => `${id}:${syncId}`)
    .join(",");
}

export async function sha256Hex(text, subtle = globalThis.crypto?.subtle) {
  if (!subtle) throw new Error("この端末ではハッシュを作れません");
  const bytes = new TextEncoder().encode(text);
  const out = new Uint8Array(await subtle.digest("SHA-256", bytes));
  return Array.from(out, (b) => b.toString(16).padStart(2, "0")).join("");
}

// 手元の写し（pairs）が、サーバーの照合の返事（side = { count, hash }）と同じか。
export async function matchesDigest(pairs, side, subtle) {
  if (!side || Number(side.count) !== pairs.length) return false;
  return (await sha256Hex(digestText(pairs), subtle)) === side.hash;
}

// 送信待ちの行があるか（照合や全件の当て直しは、送信待ちが無いときにだけ行う）。
export function hasPending(rows, synced, hash = rowHash) {
  return rows.some((row) => isPending(row, synced, hash));
}

// 読み直しの結果を当ててよいか。
//   読み始めたときのカーソルと今のカーソルが違う … 別の読み直しが先に当たった（古い結果）
//   読んでいる間にこの端末の保存が済んだ … 返事は保存の前の姿かもしれない。
//     保存を終えた行は「揃っている」扱いなので、古い値で上書きしてしまう
// どちらも捨てて、読み直す。
export function isStalePull({ from, cursor, saveGenAtStart, saveGen }) {
  return from !== cursor || saveGenAtStart !== saveGen;
}
