import { describe, it, expect, vi } from "vitest";

// supabase-js（realtime-js）と同じく、同じ名前の口は「まだ残っている古い口」を返す作り物。
// 消すのは非同期なので、消している最中に同じ名前で作ると、閉じかけの口が返ってくる。
const made = vi.hoisted(() => ({ channels: [], removing: new Set() }));
vi.mock("./supabase", () => {
  const supabase = {
    channel(name) {
      const exists = made.channels.find((c) => c.name === name);
      if (exists) return exists;
      const ch = { name, on() { return ch; }, subscribe(cb) { ch.cb = cb; return ch; } };
      made.channels.push(ch);
      return ch;
    },
    removeChannel(ch) {
      made.removing.add(ch);
      // 実物と同じく、すぐには一覧から消えない
      return Promise.resolve();
    },
  };
  return { isSupabaseEnabled: true, supabase };
});

const { subscribeRealtime } = await import("./db.js");

describe("受け取り口を作り直す", () => {
  it("作り直すたびに、別の口になる（閉じかけの古い口を掴まない）", () => {
    const stop = subscribeRealtime({});
    stop(); // 消している最中（まだ一覧に残っている）
    subscribeRealtime({});
    expect(made.channels).toHaveLength(2);
    expect(made.channels[0].name).not.toBe(made.channels[1].name);
    expect(made.removing.has(made.channels[1])).toBe(false);
  });
});
