import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { timedFetch, limitFor, labelFor, onFetchTimeout } from "./fetch-timeout.js";

// 返事をしない通信。止める合図が来たら、その理由で失敗する。
const hanging = () => vi.fn((input, init) => new Promise((resolve, reject) => {
  if (init.signal.aborted) { reject(init.signal.reason); return; }
  init.signal.addEventListener("abort", () => reject(init.signal.reason));
}));

describe("通信の時間切れ", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("返事が来ない通信は、時間で打ち切る", async () => {
    const f = timedFetch({ fetch: hanging(), limit: () => 1000 });
    const result = f("https://x.supabase.co/rest/v1/tasks").catch((e) => e);
    await vi.advanceTimersByTimeAsync(999);
    let settled = false;
    result.then(() => { settled = true; });
    await Promise.resolve();
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    const error = await result;
    expect(error.name).toBe("TimeoutError");
  });

  it("間に合った通信は、そのまま返す（あとから失敗にならない）", async () => {
    const response = { ok: true };
    const f = timedFetch({ fetch: vi.fn(async () => response), limit: () => 1000 });
    const seen = vi.fn();
    const off = onFetchTimeout(seen);
    expect(await f("https://x.supabase.co/rest/v1/tasks")).toBe(response);
    await vi.advanceTimersByTimeAsync(5000);
    expect(seen).not.toHaveBeenCalled();
    off();
  });

  it("時間切れになったら、どの口かを知らせる（URL は出さない）", async () => {
    const seen = vi.fn();
    const off = onFetchTimeout(seen);
    const f = timedFetch({ fetch: hanging(), limit: () => 1000 });
    const result = f("https://x.supabase.co/auth/v1/token?grant_type=refresh_token").catch((e) => e);
    await vi.advanceTimersByTimeAsync(1000);
    await result;
    expect(seen).toHaveBeenCalledWith({ label: "ログインの更新", ms: 1000 });
    off();
  });

  it("呼び出し側が自分で止めたら、その理由で止まる（時間切れとは言わない）", async () => {
    const seen = vi.fn();
    const off = onFetchTimeout(seen);
    const mine = new AbortController();
    const f = timedFetch({ fetch: hanging(), limit: () => 1000 });
    const result = f("https://x.supabase.co/rest/v1/tasks", { signal: mine.signal }).catch((e) => e);
    mine.abort(new Error("自分で止めた"));
    expect((await result).message).toBe("自分で止めた");
    await vi.advanceTimersByTimeAsync(5000);
    expect(seen).not.toHaveBeenCalled();
    off();
  });

  it("すでに止まっている合図を渡されたら、すぐ止まる", async () => {
    const mine = new AbortController();
    mine.abort(new Error("もう止めてある"));
    const f = timedFetch({ fetch: hanging(), limit: () => 1000 });
    await expect(f("https://x.supabase.co/rest/v1/tasks", { signal: mine.signal })).rejects.toThrow("もう止めてある");
  });

  it("返事の頭だけ来て中身が止まった通信も、打ち切る", async () => {
    let signal = null;
    const f = timedFetch({ fetch: vi.fn(async (input, init) => { signal = init.signal; return { ok: true }; }), limit: () => 1000 });
    await f("https://x.supabase.co/rest/v1/tasks");
    expect(signal.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1000);
    expect(signal.aborted).toBe(true);
  });

  it("もとの指定（メソッドやヘッダー）はそのまま渡す", async () => {
    const base = vi.fn(async () => ({ ok: true }));
    const f = timedFetch({ fetch: base, limit: () => 1000 });
    await f("https://x.supabase.co/rest/v1/tasks", { method: "POST", headers: { a: "b" }, body: "{}" });
    expect(base.mock.calls[0][1]).toMatchObject({ method: "POST", headers: { a: "b" }, body: "{}" });
  });
});

describe("口ごとの長さ", () => {
  it("ログインの更新は短く、ファイルは長い", () => {
    expect(limitFor("https://x.supabase.co/auth/v1/token")).toBe(20000);
    expect(limitFor("https://x.supabase.co/storage/v1/object/a")).toBe(180000);
    expect(limitFor("https://x.supabase.co/rest/v1/tasks")).toBe(40000);
  });

  it("名前で言う", () => {
    expect(labelFor("https://x.supabase.co/rest/v1/rpc/taskspace_loro_exchange")).toBe("呼び出し");
    expect(labelFor("https://x.supabase.co/rest/v1/tasks?select=*")).toBe("読み書き");
  });
});
