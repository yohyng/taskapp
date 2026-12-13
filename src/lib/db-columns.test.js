import { describe, it, expect, vi } from "vitest";

// 置き場（Supabase）の作り物。tasks に何の列があるかだけ差し替える。
const state = vi.hoisted(() => ({ tasks: [] }));
vi.mock("./supabase", () => {
  const query = (table) => {
    const result = () => ({ data: table === "tasks" ? state.tasks : [], error: null });
    const q = {
      select: () => q,
      order: () => q,
      range: async () => result(),
      then: (resolve) => resolve(result()),
    };
    return q;
  };
  return { isSupabaseEnabled: true, supabase: { from: query } };
});

const { loadFromSupabase, columnSupported } = await import("./db.js");

const row = (extra = {}) => ({
  id: "a", title: "x", stock: false, stock_view_id: null, style: null, block_type: "task",
  canvas_x: null, canvas_y: null, page_id: null, row_key: null, col_index: 0, col_width: null,
  code_lang: "", day_date: "", ...extra,
});

describe("置き場の列を、読み直しのたびに見直す", () => {
  it("列が無ければ使わず、あとから足されたら開き直さずに使い始める", async () => {
    state.tasks = [row()];
    await loadFromSupabase();
    expect(columnSupported("order_key")).toBe(false);

    // SQL で order_key を足したあとの読み直し
    state.tasks = [row({ order_key: "a0" })];
    await loadFromSupabase();
    expect(columnSupported("order_key")).toBe(true);
  });

  it("行が1つも無いときは、有る無しを決めない（分からないので変えない）", async () => {
    state.tasks = [row({ order_key: "a0" })];
    await loadFromSupabase();
    state.tasks = [];
    await loadFromSupabase();
    expect(columnSupported("order_key")).toBe(true);
  });
});
