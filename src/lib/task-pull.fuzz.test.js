import { describe, it, expect } from "vitest";
import { collapsePages, applyTaskEntries, mergeEntries, carryAfterFull, durableCursor, isGone, isStalePull } from "./task-pull.js";
import { mergeRemoteRows, rowHash, isPending } from "./task-merge.js";

// 乱数テスト（設計の 6）。差分読みの中核を、偽のサーバーに対して何千通りも動かす。
//
// 登場するもの：
//   サーバー … 書き込みのたびに通し番号を振り、消した行を記録する（段 1 の SQL と同じ規則）
//   ほかの端末 … サーバーを直に書き換える（足す・直す・消す）
//   この端末 … 手元で足す・直す・消す・取り消す。行まるごとを送る（いまの保存）。差分を読む
// 途中で起きること：
//   返事が届かない／遅れて届く（古い結果）／読んでいる最中に向こうが書き換わる
//   保存の返事だけ届かない（向こうには入っている）
//   強制終了して開き直す（写しとカーソルは、手元の保存より遅れていることがある）
//   写しとカーソルが消える（保存領域を消された）→ 全件読み
//
// 静かになったあとで確かめること：
//   この端末の中身 ＝ サーバーの中身／写し ＝ サーバーの中身／カーソル ＝ 先頭の番号
// 途中でいつも確かめること：
//   カーソルは（消されたとき以外）戻らない／送信待ちの行は巻き戻らない

function rng(seed) {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function makeServer() {
  const rows = new Map();
  const log = [];
  let seq = 0;
  return {
    rows,
    upsert(id, title) {
      const known = rows.get(id);
      // 何も変わらない更新は書かない（番号を進めない）
      if (known && known.title === title) return;
      rows.set(id, { id, title, sync_id: ++seq, deleted_at: null });
    },
    remove(id) {
      if (!rows.has(id)) return;
      rows.delete(id);
      log.push({ table: "tasks", id, sync_id: ++seq });
    },
    head: () => seq,
    pull(cursor, limit) {
      const t = [...rows.values()].filter((r) => r.sync_id > cursor).sort((a, b) => a.sync_id - b.sync_id).slice(0, limit)
        .map((r) => ({ sync_id: r.sync_id, kind: "row", body: { ...r } }));
      const d = log.filter((r) => r.sync_id > cursor).slice(0, limit).map((r) => ({ sync_id: r.sync_id, kind: "gone", body: { ...r } }));
      const page = [...t, ...d].sort((a, b) => a.sync_id - b.sync_id).slice(0, limit);
      return {
        tasks: page.filter((p) => p.kind === "row").map((p) => p.body),
        tray: [],
        deleted: page.filter((p) => p.kind === "gone").map((p) => p.body),
        next_cursor: page.length ? page[page.length - 1].sync_id : cursor,
        has_more: page.length >= limit,
        head: seq,
        min_client: 0,
      };
    },
  };
}

const toTask = (row) => ({ id: row.id, title: row.title });
const clone = (value) => structuredClone(value);

function makeClient(server, rand) {
  const c = {
    local: [], synced: new Map(), tomb: new Set(), cursor: 0, base: new Map(), saveGen: 0,
    booted: false, trash: [], edits: [], late: [], disk: null, maxCursor: 0,
    // 送信待ちで当てられなかったぶん（走っている間だけの覚え）
    carry: [],
  };
  const persistLocal = () => { c.disk = { ...(c.disk || { cursor: 0, base: new Map() }), local: clone(c.local), synced: new Map(c.synced), tomb: new Set(c.tomb) }; };
  // 写しとカーソルは、手元の保存のあとに書く。書く前に落ちることがある（遅れるだけで、先には進まない）
  // 持ち越しがあるうちは、置き場のカーソルをその手前で止める
  const persistBase = () => { if (rand() < 0.75) c.disk = { ...c.disk, cursor: durableCursor(c.cursor, c.carry), base: new Map(c.base) }; };
  persistLocal();

  const pendingRows = () => c.local.filter((row) => isPending(row, c.synced));

  c.edit = (id, title) => {
    const row = c.local.find((r) => r.id === id);
    if (row) c.edits.push({ id, title: row.title });
    c.local = c.local.map((r) => (r.id === id ? { ...r, title } : r));
    persistLocal();
  };
  // 直したのを取り消す（送る前に元へ戻すと、送信待ちではなくなる）
  c.undoEdit = () => {
    const last = c.edits.pop();
    if (!last) return;
    c.local = c.local.map((r) => (r.id === last.id ? { ...r, title: last.title } : r));
    persistLocal();
  };
  c.create = (id, title) => { if (!c.local.some((r) => r.id === id)) { c.local = [...c.local, { id, title }]; c.tomb.delete(id); } persistLocal(); };
  c.remove = (id) => {
    const row = c.local.find((r) => r.id === id);
    if (!row) return;
    c.local = c.local.filter((r) => r.id !== id);
    c.tomb.add(id);
    c.trash.push(row);
    persistLocal();
  };
  c.undoRemove = () => {
    const row = c.trash.pop();
    if (!row || c.local.some((r) => r.id === row.id)) return;
    c.local = [...c.local, row];
    // 手元に戻った行は、消した扱いをやめる。「揃った姿」の覚えも外す
    // （消したのが向こうへ届いていれば、もう向こうには無い。新しく作った行として送り直す）
    c.tomb.delete(row.id);
    c.synced = new Map(c.synced);
    c.synced.delete(row.id);
    persistLocal();
  };
  c.save = ({ lost = false } = {}) => {
    const sending = pendingRows();
    const deleting = [...c.tomb];
    for (const row of sending) server.upsert(row.id, row.title);
    for (const id of deleting) server.remove(id);
    if (lost) return; // 向こうには入ったが、返事が届かなかった
    const next = new Map(c.synced);
    for (const row of sending) next.set(row.id, rowHash(row));
    for (const id of deleting) next.delete(id);
    c.synced = next;
    c.saveGen += 1;
    persistLocal();
  };
  // 読み始める。between は、ページの合間に起きること（向こうの書き換え）。
  c.startPull = (limit, between = () => {}) => {
    const from = c.cursor;
    const saveGenAtStart = c.saveGen;
    const pages = [];
    let at = from;
    for (let i = 0; i < 200; i += 1) {
      const page = server.pull(at, limit);
      pages.push(page);
      at = page.next_cursor;
      if (!page.has_more) break;
      between();
    }
    return { from, saveGenAtStart, pages };
  };
  c.apply = (flight) => {
    if (isStalePull({ from: flight.from, cursor: c.cursor, saveGenAtStart: flight.saveGenAtStart, saveGen: c.saveGen })) return false;
    const batch = collapsePages(flight.pages, flight.from);
    const before = new Map(c.local.map((row) => [row.id, row]));
    const wasPending = new Set(pendingRows().map((row) => row.id));
    const tasks = batch.entries.filter((e) => e.table === "tasks");
    if (flight.from === 0) {
      // 全件：向こうに無い行は、揃っていたものだけ外す
      const remote = tasks.filter((e) => !isGone(e)).map((e) => toTask(e.row));
      const got = mergeRemoteRows({ local: c.local, remote, synced: c.synced, tombstones: c.tomb, full: true, maxRemovals: () => Infinity });
      c.carry = carryAfterFull({ entries: tasks, pendingIds: wasPending, synced: c.synced });
      c.local = got.rows;
      c.synced = got.synced;
      c.base = new Map(tasks.filter((e) => e.row).map((e) => [e.id, e.row]));
    } else {
      const got = applyTaskEntries({ local: c.local, synced: c.synced, entries: mergeEntries(c.carry, tasks), tombstones: c.tomb, toTask });
      c.local = got.rows;
      c.synced = got.synced;
      c.carry = got.skipped;
      for (const e of tasks) { if (e.row) c.base.set(e.id, e.row); else c.base.delete(e.id); }
    }
    // 送信待ちだった行は、巻き戻っていない（消えることはある：向こうで消された）
    for (const id of wasPending) {
      const now = c.local.find((row) => row.id === id);
      if (now) expect(now).toEqual(before.get(id));
    }
    // 開き直して最初の読み直しで、向こうに無い行の「消した印」を片づける
    if (!c.booted) {
      c.booted = true;
      c.tomb = new Set([...c.tomb].filter((id) => c.base.has(id)));
    }
    expect(batch.cursor).toBeGreaterThanOrEqual(c.cursor);
    c.cursor = batch.cursor;
    c.maxCursor = Math.max(c.maxCursor, c.cursor);
    persistLocal();
    persistBase();
    return true;
  };
  c.crash = () => {
    const d = c.disk;
    c.local = clone(d.local); c.synced = new Map(d.synced); c.tomb = new Set(d.tomb);
    c.cursor = d.cursor; c.base = new Map(d.base);
    c.booted = false; c.late = []; c.trash = []; c.edits = []; c.carry = [];
    // saveGen は走っている間だけの番号。開き直せば、飛んでいる読み直しも無い
  };
  c.loseStore = () => { c.cursor = 0; c.base = new Map(); c.carry = []; c.disk = { ...c.disk, cursor: 0, base: new Map() }; };
  c.settle = () => {
    c.late = [];
    for (let round = 0; round < 6; round += 1) {
      c.save();
      for (let i = 0; i < 50 && (c.cursor !== server.head() || i === 0); i += 1) c.apply(c.startPull(1000));
    }
    c.disk = { ...c.disk, cursor: c.cursor, base: new Map(c.base) };
  };
  return c;
}

const asMap = (rows) => Object.fromEntries([...rows].map((r) => [r.id, r.title]).sort());

function runOnce(seed, steps) {
  const rand = rng(seed);
  const pick = (list) => list[Math.floor(rand() * list.length)];
  const server = makeServer();
  const client = makeClient(server, rand);
  let n = 0;
  const title = () => `t${++n}`;
  const anyId = () => (rand() < 0.5 ? `s${Math.floor(rand() * 6)}` : `c${Math.floor(rand() * 6)}`);
  const otherDevice = () => {
    const r = rand();
    if (r < 0.6) server.upsert(anyId(), title());
    else if (server.rows.size) server.remove(pick([...server.rows.keys()]));
  };

  for (let i = 0; i < steps; i += 1) {
    const r = rand();
    if (r < 0.22) otherDevice();
    else if (r < 0.31) { if (client.local.length) client.edit(pick(client.local).id, title()); }
    else if (r < 0.34) client.undoEdit();
    else if (r < 0.42) client.create(`c${Math.floor(rand() * 6)}`, title());
    else if (r < 0.48) { if (client.local.length) client.remove(pick(client.local).id); }
    else if (r < 0.51) client.undoRemove();
    else if (r < 0.63) client.save({ lost: rand() < 0.2 });
    else if (r < 0.86) {
      const flight = client.startPull(1 + Math.floor(rand() * 4), () => { if (rand() < 0.4) otherDevice(); });
      const how = rand();
      if (how < 0.6) client.apply(flight);
      else if (how < 0.85) client.late.push(flight); // 遅れて届く
      // それ以外：返事が届かなかった
    }
    else if (r < 0.93) { if (client.late.length) client.apply(client.late.splice(Math.floor(rand() * client.late.length), 1)[0]); }
    else if (r < 0.98) client.crash();
    else client.loseStore();
  }

  client.settle();
  return { server, client };
}

describe("差分読みの乱数テスト", () => {
  it("どんな順で起きても、静かになれば手元・写し・サーバーが一致する", () => {
    for (let seed = 1; seed <= 3000; seed += 1) {
      const { server, client } = runOnce(seed, 80);
      const want = asMap(server.rows.values());
      try {
        expect(asMap(client.local)).toEqual(want);
        expect(asMap([...client.base.values()].filter((row) => row.deleted_at == null))).toEqual(want);
        expect(client.cursor).toBe(server.head());
        expect(client.local.filter((row) => isPending(row, client.synced))).toEqual([]);
      } catch (error) {
        error.message = `seed ${seed}: ${error.message}`;
        throw error;
      }
    }
  });

  it("古い結果を捨てる決まりを外すと、同じテストが食い違いを見つける（テストが効いている確認）", () => {
    // カーソルが違う結果をそのまま当てる端末。番号が戻るか、中身が食い違う。
    let caught = 0;
    for (let seed = 1; seed <= 300; seed += 1) {
      const rand = rng(seed);
      const server = makeServer();
      const client = makeClient(server, rand);
      for (let i = 0; i < 12; i += 1) server.upsert(`s${i % 6}`, `v${i}`);
      const old = client.startPull(1000);
      for (let i = 0; i < 6; i += 1) server.upsert(`s${i}`, `w${i}`);
      client.apply(client.startPull(1000));
      // 古い結果を、決まりを通さずに当てる
      const batch = collapsePages(old.pages, old.from);
      const got = applyTaskEntries({ local: client.local, synced: client.synced, entries: batch.entries, toTask });
      if (JSON.stringify(asMap(got.rows)) !== JSON.stringify(asMap(server.rows.values()))) caught += 1;
      expect(isStalePull({ from: old.from, cursor: client.cursor, saveGenAtStart: 0, saveGen: 0 })).toBe(true);
    }
    expect(caught).toBe(300);
  });
});
