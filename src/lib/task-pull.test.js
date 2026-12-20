import { describe, it, expect } from "vitest";
import {
  collapsePages, isPullPage, isGone, applyTaskEntries, applyTrayEntries, replaceTray,
  compareByCodePoint, digestText, sha256Hex, matchesDigest, hasPending,
  mergeEntries, carryAfterFull, durableCursor,
} from "./task-pull.js";
import { rowHash } from "./task-merge.js";

const page = (over = {}) => ({ tasks: [], tray: [], deleted: [], next_cursor: 0, has_more: false, head: 0, min_client: 0, ...over });
const t = (id, title, sync_id, over = {}) => ({ id, title, sync_id, deleted_at: null, ...over });
const syncedOf = (rows) => new Map(rows.map((r) => [r.id, rowHash(r)]));
const toTask = (row) => ({ id: row.id, title: row.title });

describe("届いたページをまとめる", () => {
  it("読める形かどうかを見分ける", () => {
    expect(isPullPage(page())).toBe(true);
    expect(isPullPage(null)).toBe(false);
    expect(isPullPage({ tasks: [] })).toBe(false);
    expect(isPullPage(page({ next_cursor: "x" }))).toBe(false);
  });

  it("番号の順に並べ、カーソルは最後のページのものになる", () => {
    const got = collapsePages([
      page({ tasks: [t("b", "B", 7)], tray: [{ id: "r1", title: "R", sync_id: 5 }], next_cursor: 7, has_more: true, head: 9 }),
      page({ tasks: [t("a", "A", 9)], next_cursor: 9, head: 9 }),
    ], 3);
    expect(got.entries.map((e) => `${e.table}:${e.id}:${e.syncId}`)).toEqual(["tray:r1:5", "tasks:b:7", "tasks:a:9"]);
    expect([got.from, got.cursor, got.head]).toEqual([3, 9, 9]);
  });

  it("同じ行が2回出てきたら、番号の大きいほうだけを採る（ページをまたいで直された）", () => {
    const got = collapsePages([
      page({ tasks: [t("a", "古い", 4)], next_cursor: 4, has_more: true, head: 8 }),
      page({ tasks: [t("a", "新しい", 8)], next_cursor: 8, head: 8 }),
    ]);
    expect(got.entries).toHaveLength(1);
    expect(got.entries[0].row.title).toBe("新しい");
  });

  it("消したあとで同じ id が作り直されたら、行が勝つ。逆なら消えたほうが勝つ", () => {
    const recreated = collapsePages([page({
      tasks: [t("a", "作り直し", 12)], deleted: [{ table: "tasks", id: "a", sync_id: 10 }], next_cursor: 12, head: 12,
    })]);
    expect(recreated.entries).toHaveLength(1);
    expect(isGone(recreated.entries[0])).toBe(false);

    const deleted = collapsePages([
      page({ tasks: [t("a", "まだある", 5)], next_cursor: 5, has_more: true, head: 10 }),
      page({ deleted: [{ table: "tasks", id: "a", sync_id: 10 }], next_cursor: 10, head: 10 }),
    ]);
    expect(deleted.entries).toHaveLength(1);
    expect(isGone(deleted.entries[0])).toBe(true);
  });

  it("タスクと TRAY で id が同じでも、別の行として扱う", () => {
    const got = collapsePages([page({
      tasks: [t("x", "T", 2)], deleted: [{ table: "tray_items", id: "x", sync_id: 3 }], next_cursor: 3, head: 3,
    })]);
    expect(got.entries.map((e) => `${e.table}:${isGone(e)}`)).toEqual(["tasks:false", "tray:true"]);
  });

  it("消した印が付いた行は、消えた行として扱う", () => {
    const got = collapsePages([page({ tasks: [t("a", "A", 2, { deleted_at: "2026-12-20T00:00:00Z" })], next_cursor: 2, head: 2 })]);
    expect(isGone(got.entries[0])).toBe(true);
  });

  it("読めないページや、番号が戻るページは、エラーにする（中途半端に当てない）", () => {
    expect(() => collapsePages([{ tasks: [] }])).toThrow();
    expect(() => collapsePages([page({ next_cursor: 5, head: 5 }), page({ next_cursor: 3, head: 5 })])).toThrow();
    expect(() => collapsePages([page({ next_cursor: 2, head: 9 })], 5)).toThrow();
  });

  it("何も届かなければ、カーソルは動かない", () => {
    const got = collapsePages([page({ next_cursor: 7, head: 7 })], 7);
    expect([got.cursor, got.entries.length]).toEqual([7, 0]);
  });
});

describe("差分をタスクに当てる", () => {
  const a = { id: "a", title: "A" };
  const b = { id: "b", title: "B" };
  const entries = (list) => collapsePages([page({ ...list, next_cursor: 99, head: 99 })]).entries;

  it("直された行は入れ替え、新しい行は後ろに足す", () => {
    const got = applyTaskEntries({
      local: [a, b], synced: syncedOf([a, b]), toTask,
      entries: entries({ tasks: [t("a", "A2", 5), t("c", "C", 6)] }),
    });
    expect(got.rows).toEqual([{ id: "a", title: "A2" }, b, { id: "c", title: "C" }]);
    expect([got.updated.length, got.added.length, got.removed.length]).toEqual([1, 1, 0]);
    expect(got.synced.get("a")).toBe(rowHash({ id: "a", title: "A2" }));
  });

  it("送信待ちの行は、届いた値で巻き戻さない", () => {
    const mine = { id: "a", title: "書きかけ" };
    const got = applyTaskEntries({
      local: [mine, b], synced: syncedOf([a, b]), toTask,
      entries: entries({ tasks: [t("a", "向こうの値", 5)] }),
    });
    expect(got.rows[0]).toBe(mine);
    expect(got.kept).toEqual([mine]);
    // 覚えは動かさない（まだ送信待ちのまま）
    expect(got.synced.get("a")).toBe(rowHash(a));
  });

  it("向こうで消えた行は外す", () => {
    const got = applyTaskEntries({
      local: [a, b], synced: syncedOf([a, b]), toTask,
      entries: entries({ deleted: [{ table: "tasks", id: "a", sync_id: 5 }] }),
    });
    expect(got.rows).toEqual([b]);
    expect(got.removed).toEqual([a]);
    expect(got.synced.has("a")).toBe(false);
  });

  it("消したあと取り消しで戻した行（まだ送っていない）は、遅れて届いた「消えた」で消さない", () => {
    // 消したのが向こうに届いた時点で、覚えからは外れている
    const got = applyTaskEntries({
      local: [a, b], synced: syncedOf([b]), toTask,
      entries: entries({ deleted: [{ table: "tasks", id: "a", sync_id: 5 }] }),
    });
    expect(got.rows).toEqual([a, b]);
    expect(got.removed).toEqual([]);
  });

  it("自分が消した行は、向こうから届いても戻さない。「消えた」が届いたら確認として返す", () => {
    const back = applyTaskEntries({
      local: [b], synced: syncedOf([b]), toTask, tombstones: new Set(["a"]),
      entries: entries({ tasks: [t("a", "まだ向こうにある", 5)] }),
    });
    expect(back.rows).toEqual([b]);
    const done = applyTaskEntries({
      local: [b], synced: syncedOf([b]), toTask, tombstones: new Set(["a"]),
      entries: entries({ deleted: [{ table: "tasks", id: "a", sync_id: 6 }] }),
    });
    expect(done.confirmedDeletes).toEqual(["a"]);
  });

  it("何も変わらなければ、渡した配列をそのまま返す（余計な描き直しをしない）", () => {
    const local = [a, b];
    const got = applyTaskEntries({ local, synced: syncedOf([a, b]), toTask, entries: entries({ tasks: [t("a", "A", 5)] }) });
    expect(got.rows).toEqual(local);
    expect([got.added.length, got.updated.length, got.removed.length]).toEqual([0, 0, 0]);
  });

  it("TRAY の行は見ない", () => {
    const got = applyTaskEntries({
      local: [a], synced: syncedOf([a]), toTask,
      entries: entries({ tray: [{ id: "a", title: "TRAY の a", sync_id: 5 }], deleted: [{ table: "tray_items", id: "a", sync_id: 6 }] }),
    });
    expect(got.rows).toEqual([a]);
  });
});

describe("送信待ちで当てられなかったぶんを持ち越す", () => {
  const entry = (id, title, syncId) => ({ table: "tasks", id, syncId, row: t(id, title, syncId) });
  const gone = (id, syncId) => ({ table: "tasks", id, syncId, row: null });

  it("当てなかった行は skipped で返る。元へ戻して送信待ちでなくなったら、次で向こうの値が入る", () => {
    const base = [{ id: "a", title: "前" }];
    const synced = syncedOf(base);
    // 書きかけ。向こうでは別の端末が直した
    const first = applyTaskEntries({ local: [{ id: "a", title: "書きかけ" }], synced, entries: [entry("a", "相手", 5)], toTask });
    expect(first.rows).toEqual([{ id: "a", title: "書きかけ" }]);
    expect(first.skipped.map((e) => e.syncId)).toEqual([5]);
    // 送らずに元へ戻した（送信待ちではなくなった）。持ち越しを当て直すと、向こうの値になる
    const second = applyTaskEntries({ local: base, synced: first.synced, entries: mergeEntries(first.skipped, []), toTask });
    expect(second.rows).toEqual([{ id: "a", title: "相手" }]);
    expect(second.skipped).toEqual([]);
  });

  it("同じ行に新しいぶんが届いたら、持ち越しに取って代わる（自分の保存の折り返しなど）", () => {
    const merged = mergeEntries([entry("a", "相手", 5), entry("b", "B", 6)], [entry("a", "自分", 9), gone("b", 8)]);
    expect(merged.map((e) => `${e.id}:${e.syncId}:${e.row ? e.row.title : "消"}`)).toEqual(["b:8:消", "a:9:自分"]);
    // 持ち越しが無ければ、渡した配列をそのまま返す
    const fresh = [entry("a", "A", 1)];
    expect(mergeEntries([], fresh)).toBe(fresh);
  });

  it("全件を読んだあと：送信待ちの行は届いた姿を、向こうに無い行は「消えた」を持ち越す", () => {
    const synced = syncedOf([{ id: "a", title: "前" }, { id: "b", title: "前" }]);
    const carried = carryAfterFull({
      entries: [entry("a", "相手", 7), entry("z", "ほか", 8), { table: "tray", id: "b", syncId: 9, row: { id: "b" } }],
      // a と b は揃っていた行。n はこの端末で作ったばかり
      pendingIds: new Set(["a", "b", "n"]),
      synced,
    });
    expect(carried.map((e) => `${e.id}:${e.syncId}:${e.row ? "行" : "消"}`)).toEqual(["b:0:消", "a:7:行"]);
    // 「消えた」の持ち越しは番号 0。あとから本物が届けば、そちらが勝つ
    expect(mergeEntries(carried, [entry("b", "作り直した", 12)]).find((e) => e.id === "b").row.title).toBe("作り直した");
    expect(carryAfterFull({ entries: [entry("a", "相手", 7)], pendingIds: new Set(), synced })).toEqual([]);
  });

  it("置き場に書くカーソルは、持ち越しの手前で止める", () => {
    expect(durableCursor(20, [])).toBe(20);
    expect(durableCursor(20, [entry("a", "A", 12), entry("b", "B", 15)])).toBe(11);
    // 「消えた」の持ち越し（番号 0）があるうちは、次に開いたとき全件を読ませる
    expect(durableCursor(20, [gone("a", 0)])).toBe(0);
  });
});

describe("差分を TRAY に当てる", () => {
  const toTray = (row) => ({ id: row.id, title: row.title, sortOrder: row.sort_order ?? null });
  const entries = (list) => collapsePages([page({ ...list, next_cursor: 99, head: 99 })]).entries;
  const local = [{ id: "r1", title: "一", sortOrder: 0 }, { id: "r2", title: "二", sortOrder: 1 }];

  it("直された行は入れ替え、足された行は sort_order の位置に入る", () => {
    const got = applyTrayEntries({
      local, toTray,
      entries: entries({ tray: [{ id: "r2", title: "二改", sort_order: 1, sync_id: 5 }, { id: "r0", title: "先頭", sort_order: -1, sync_id: 6 }] }),
    });
    expect(got.items.map((i) => i.title)).toEqual(["先頭", "一", "二改"]);
    expect(got.changed).toBe(true);
  });

  it("消えた行は外す。自分が消した行は戻さない", () => {
    const got = applyTrayEntries({
      local, toTray, tombstones: new Set(["r9"]),
      entries: entries({ tray: [{ id: "r9", title: "消したはず", sort_order: 5, sync_id: 5 }], deleted: [{ table: "tray_items", id: "r1", sync_id: 6 }] }),
    });
    expect(got.items.map((i) => i.id)).toEqual(["r2"]);
    expect(got.removedIds).toEqual(["r1"]);
  });

  it("同じ中身が届いただけなら、配列をそのまま返す", () => {
    const got = applyTrayEntries({ local, toTray, entries: entries({ tray: [{ id: "r1", title: "一", sort_order: 0, sync_id: 5 }] }) });
    expect(got.items).toBe(local);
    expect(got.changed).toBe(false);
  });

  it("全件を読んだとき：向こうに無い行は、揃っていたものだけ外す（足したばかりの行は残す）", () => {
    const mine = { id: "new", title: "いま足した", sortOrder: 2 };
    const got = replaceTray({
      local: [...local, mine],
      remote: [{ id: "r2", title: "二", sortOrder: 0 }],
      known: new Set(["r1", "r2"]),
    });
    expect(got.items.map((i) => i.id)).toEqual(["r2", "new"]);
    expect(replaceTray({ local, remote: local, known: new Set(["r1", "r2"]) }).items).toBe(local);
  });
});

describe("照合", () => {
  it("id の順は、文字コードの順（Postgres の collate \"C\" と同じ）", () => {
    // UTF-16 の順だと 😀（サロゲート）が ｱ（U+FF71）より前に来てしまう
    const ids = ["b", "a", "😀", "ｱ", "B", "a1"];
    expect(ids.slice().sort(compareByCodePoint)).toEqual(["B", "a", "a1", "b", "ｱ", "😀"]);
  });

  it("「id:番号」を id の順に並べてつなぐ", () => {
    expect(digestText([["b", 2], ["a", 10]])).toBe("a:10,b:2");
    expect(digestText([])).toBe("");
  });

  it("SHA-256 は Postgres の encode(sha256(...), 'hex') と同じ値になる", async () => {
    // select encode(sha256(convert_to('a:10,b:2', 'UTF8')), 'hex');
    expect(await sha256Hex("")).toBe("e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855");
    expect(await sha256Hex("abc")).toBe("ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
  });

  it("件数とハッシュの両方が合ったときだけ「同じ」", async () => {
    const pairs = [["b", 2], ["a", 10]];
    const hash = await sha256Hex("a:10,b:2");
    expect(await matchesDigest(pairs, { count: 2, hash })).toBe(true);
    expect(await matchesDigest(pairs, { count: 3, hash })).toBe(false);
    expect(await matchesDigest([["a", 11], ["b", 2]], { count: 2, hash })).toBe(false);
    expect(await matchesDigest(pairs, null)).toBe(false);
  });

  it("送信待ちがあるかどうか", () => {
    const a = { id: "a", title: "A" };
    expect(hasPending([a], syncedOf([a]))).toBe(false);
    expect(hasPending([{ id: "a", title: "直した" }], syncedOf([a]))).toBe(true);
    expect(hasPending([a, { id: "new", title: "足した" }], syncedOf([a]))).toBe(true);
  });
});
