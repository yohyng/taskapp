import { describe, it, expect, beforeEach } from "vitest";
import { IDBFactory, IDBKeyRange } from "fake-indexeddb";
import { openSyncStore, memorySyncStore, digestPairs } from "./sync-store.js";

globalThis.IDBKeyRange = IDBKeyRange;

const row = (id, sync_id, over = {}) => ({ id, title: id.toUpperCase(), sync_id, deleted_at: null, ...over });
const ids = (rows) => rows.map((r) => r.id).sort();

describe("差分読みの置き場（IndexedDB）", () => {
  let idb;
  beforeEach(() => { idb = new IDBFactory(); });

  it("初めて開くと、カーソルは 0", async () => {
    const store = await openSyncStore("ref:user", { idb });
    expect([store.persistent, store.cursor]).toEqual([true, 0]);
    expect(await store.all("tasks")).toEqual([]);
    store.close();
  });

  it("行とカーソルは一緒に残り、開き直しても読める", async () => {
    const a = await openSyncStore("ref:user", { idb });
    await a.commit({
      entries: [
        { table: "tasks", id: "t1", row: row("t1", 3) },
        { table: "tasks", id: "t2", row: row("t2", 4) },
        { table: "tray", id: "t1", row: row("t1", 5) },
      ],
      cursor: 5,
    });
    expect(a.cursor).toBe(5);
    a.close();

    const b = await openSyncStore("ref:user", { idb });
    expect(b.cursor).toBe(5);
    expect(ids(await b.all("tasks"))).toEqual(["t1", "t2"]);
    // タスクと TRAY は、id が同じでも別の行
    expect((await b.all("tray")).map((r) => r.sync_id)).toEqual([5]);
    b.close();
  });

  it("row が null の項目は、その行を消す。reset は全部を捨ててから入れる", async () => {
    const store = await openSyncStore("ref:user", { idb });
    await store.commit({ entries: [{ table: "tasks", id: "t1", row: row("t1", 1) }, { table: "tasks", id: "t2", row: row("t2", 2) }], cursor: 2 });
    await store.commit({ entries: [{ table: "tasks", id: "t1", row: null }], cursor: 3 });
    expect(ids(await store.all("tasks"))).toEqual(["t2"]);
    await store.commit({ reset: true, entries: [{ table: "tasks", id: "t9", row: row("t9", 9) }], cursor: 9 });
    expect(ids(await store.all("tasks"))).toEqual(["t9"]);
    expect(store.cursor).toBe(9);
    store.close();
  });

  it("書き込みが途中で失敗したら、行もカーソルも進まない", async () => {
    const store = await openSyncStore("ref:user", { idb });
    await store.commit({ entries: [{ table: "tasks", id: "t1", row: row("t1", 1) }], cursor: 1 });
    // 関数は複製できないので、この put は失敗する（トランザクションごと取り消される）
    await expect(store.commit({
      entries: [{ table: "tasks", id: "t2", row: row("t2", 2) }, { table: "tasks", id: "bad", row: { id: "bad", fn: () => {} } }],
      cursor: 2,
    })).rejects.toBeTruthy();
    expect(store.cursor).toBe(1);
    expect(ids(await store.all("tasks"))).toEqual(["t1"]);
    store.close();
  });

  it("別の人・別の置き場の写しは、使わずに作り直す", async () => {
    const a = await openSyncStore("ref:user-a", { idb });
    await a.commit({ entries: [{ table: "tasks", id: "t1", row: row("t1", 7) }], cursor: 7 });
    a.close();
    const b = await openSyncStore("ref:user-b", { idb });
    expect(b.cursor).toBe(0);
    expect(await b.all("tasks")).toEqual([]);
    b.close();
  });

  it("reset でカーソルが 0 に戻る（全件を読み直すとき）", async () => {
    const store = await openSyncStore("ref:user", { idb });
    await store.commit({ entries: [{ table: "tasks", id: "t1", row: row("t1", 7) }], cursor: 7 });
    await store.reset();
    expect(store.cursor).toBe(0);
    expect(await store.all("tasks")).toEqual([]);
    store.close();
  });

  it("IndexedDB が無い・開けない端末では、覚えを持たない置き場で動く", async () => {
    const none = await openSyncStore("ref:user", { idb: null });
    expect([none.persistent, none.cursor]).toEqual([false, 0]);
    expect(none.failed).toBeTruthy();

    const broken = await openSyncStore("ref:user", { idb: { open() { throw new Error("だめ"); } } });
    expect(broken.persistent).toBe(false);
    await broken.commit({ entries: [{ table: "tasks", id: "t1", row: row("t1", 2) }], cursor: 2 });
    expect(broken.cursor).toBe(2);
    expect(ids(await broken.all("tasks"))).toEqual(["t1"]);
  });

  it("開く要求が返ってこなくても、待ち続けない", async () => {
    const hang = { open() { return {}; } };
    const store = await openSyncStore("ref:user", { idb: hang, timeoutMs: 20 });
    expect(store.persistent).toBe(false);
    expect(store.failed).toContain("時間切れ");
  });

  it("覚えを持たない置き場も、同じ使い方ができる", async () => {
    const store = memorySyncStore();
    await store.commit({ entries: [{ table: "tasks", id: "t1", row: row("t1", 1) }, { table: "tray", id: "r1", row: row("r1", 2) }], cursor: 2 });
    await store.commit({ entries: [{ table: "tasks", id: "t1", row: null }], cursor: 3 });
    expect([store.cursor, (await store.all("tasks")).length, (await store.all("tray")).length]).toEqual([3, 0, 1]);
    await store.reset();
    expect([store.cursor, (await store.all("tray")).length]).toEqual([0, 0]);
  });

  it("照合の組は、消した印の付いた行を数えない", () => {
    expect(digestPairs([row("a", 3), row("b", 4, { deleted_at: "2026-12-20T00:00:00Z" })])).toEqual([["a", 3]]);
  });
});
