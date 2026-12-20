import { beforeEach, describe, expect, it, vi } from "vitest";

const source = vi.hoisted(() => ({ calls: [], answer: null }));
vi.mock("./supabase", () => ({
  isSupabaseEnabled: true,
  supabase: {
    rpc: async (name, args) => {
      source.calls.push([name, args]);
      return source.answer(name, args, source.calls.length);
    },
  },
}));

import { pullChanges, syncDigest, columnSupported } from "./db.js";

const page = (over = {}) => ({ tasks: [], tray: [], deleted: [], next_cursor: 0, has_more: false, head: 0, min_client: 0, ...over });

beforeEach(() => { source.calls = []; source.answer = null; });

describe("差分読み（サーバーの関数を呼ぶところ）", () => {
  it("カーソルの続きを1回で読む", async () => {
    source.answer = () => ({ data: page({ tasks: [{ id: "a", sync_id: 8 }], next_cursor: 8, head: 8 }), error: null });
    const got = await pullChanges(5);
    expect(source.calls).toEqual([["taskspace_sync_pull", { p_cursor: 5, p_limit: 1000 }]]);
    expect(got.pages).toHaveLength(1);
  });

  it("届いた行から、置き場に無い列を見つける（無い列は送らない。あとで足されたら使い始める）", async () => {
    // サーバーは表にある列をすべてキーにして返す。order_key だけが無い表
    const full = { id: "a", sync_id: 8, page_id: null, row_key: null, col_index: 0, col_width: null, code_lang: null, day_date: null, order_key: null };
    const lacking = Object.fromEntries(Object.entries(full).filter(([key]) => key !== "order_key"));
    source.answer = () => ({ data: page({ tasks: [lacking], next_cursor: 8, head: 8 }), error: null });
    const first = await pullChanges(5);
    expect(first.absentColumns).toContain("order_key");
    expect(first.absentColumns).not.toContain("row_key");
    expect(columnSupported("order_key")).toBe(false);
    // タスクの行が届かなければ、分からない（覚えは変えない）
    source.answer = () => ({ data: page({ next_cursor: 8, head: 8 }), error: null });
    expect((await pullChanges(8)).absentColumns).toBeNull();
    expect(columnSupported("order_key")).toBe(false);
    // SQL で列が足された
    source.answer = () => ({ data: page({ tasks: [full], next_cursor: 9, head: 9 }), error: null });
    const later = await pullChanges(8);
    expect(later.absentColumns).not.toContain("order_key");
    expect(columnSupported("order_key")).toBe(true);
  });

  it("続きがあるあいだ、前のページの番号から読み進める", async () => {
    source.answer = (_, args) => (args.p_cursor === 0
      ? { data: page({ next_cursor: 1000, has_more: true, head: 1500 }), error: null }
      : { data: page({ next_cursor: 1500, head: 1500 }), error: null });
    const got = await pullChanges(0);
    expect(source.calls.map(([, args]) => args.p_cursor)).toEqual([0, 1000]);
    expect(got.pages).toHaveLength(2);
  });

  it("関数が無い（SQL がまだ）ことを、通信の失敗と区別する", async () => {
    source.answer = () => ({ data: null, error: { code: "PGRST202", message: "Could not find the function public.taskspace_sync_pull" } });
    expect((await pullChanges(0)).missing).toBe(true);
    source.answer = () => ({ data: null, error: { message: "TypeError: Load failed" } });
    const failed = await pullChanges(0);
    expect(failed.missing).toBeUndefined();
    expect(failed.error).toBeTruthy();
  });

  it("途中のページで失敗したら、読めたぶんも返さない（半分だけ当てない）", async () => {
    source.answer = (_, args) => (args.p_cursor === 0
      ? { data: page({ next_cursor: 1000, has_more: true, head: 1500 }), error: null }
      : { data: null, error: { message: "TypeError: Load failed" } });
    const got = await pullChanges(0);
    expect(got.pages).toBeUndefined();
    expect(got.error).toBeTruthy();
  });

  it("読めない形の返事・番号が進まない返事では、止まる", async () => {
    source.answer = () => ({ data: { tasks: [] }, error: null });
    expect((await pullChanges(0)).error).toBeTruthy();
    source.answer = () => ({ data: page({ next_cursor: 7, has_more: true, head: 9 }), error: null });
    const stuck = await pullChanges(7);
    expect(stuck.error).toBeTruthy();
    expect(source.calls.length).toBe(2); // 読めない形で1回、進まない返事で1回。読み続けない
  });

  it("例外でも落ちずに、失敗として返す", async () => {
    source.answer = () => { throw new Error("通信が切れた"); };
    expect((await pullChanges(3)).error.message).toBe("通信が切れた");
  });
});

describe("照合（サーバーの関数を呼ぶところ）", () => {
  it("返事をそのまま返す", async () => {
    const digest = { head: 9, tasks: { count: 2, hash: "x" }, tray: { count: 0, hash: "y" } };
    source.answer = () => ({ data: digest, error: null });
    expect(await syncDigest()).toEqual({ digest });
    expect(source.calls[0][0]).toBe("taskspace_sync_digest");
  });

  it("関数が無い・読めない形・失敗を見分ける", async () => {
    source.answer = () => ({ data: null, error: { code: "42883", message: "function does not exist" } });
    expect((await syncDigest()).missing).toBe(true);
    source.answer = () => ({ data: { head: 1 }, error: null });
    expect((await syncDigest()).error).toBeTruthy();
    source.answer = () => ({ data: null, error: { message: "だめ" } });
    expect((await syncDigest()).missing).toBeUndefined();
  });
});
