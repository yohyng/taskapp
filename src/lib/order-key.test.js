import { describe, it, expect } from "vitest";
import { keyBetween, keysBetween, isValidOrderKey, compareByOrder } from "./order-key.js";

const sorted = (keys) => keys.every((k, i) => i === 0 || keys[i - 1] < k);

describe("並びのキー：ひとつ作る", () => {
  it("何も無いところに最初の1つ", () => {
    expect(keyBetween(null, null)).toBe("a0");
  });

  it("後ろに足していっても、ずっと大きくなる", () => {
    const keys = [keyBetween(null, null)];
    for (let i = 0; i < 500; i += 1) keys.push(keyBetween(keys.at(-1), null));
    expect(sorted(keys)).toBe(true);
    // 後ろに足し続けても長くならない（頭で桁を増やす）
    expect(Math.max(...keys.map((k) => k.length))).toBeLessThanOrEqual(4);
  });

  it("前に足していっても、ずっと小さくなる", () => {
    const keys = [keyBetween(null, null)];
    for (let i = 0; i < 500; i += 1) keys.unshift(keyBetween(null, keys[0]));
    expect(sorted(keys)).toBe(true);
    expect(Math.max(...keys.map((k) => k.length))).toBeLessThanOrEqual(4);
  });

  it("2つの間には、必ずその間に入る", () => {
    const a = keyBetween(null, null);
    const b = keyBetween(a, null);
    const mid = keyBetween(a, b);
    expect(a < mid && mid < b).toBe(true);
  });

  it("同じ場所に何度入れても、間に入り続ける", () => {
    let lo = keyBetween(null, null);
    const hi = keyBetween(lo, null);
    for (let i = 0; i < 200; i += 1) {
      const mid = keyBetween(lo, hi);
      expect(lo < mid && mid < hi).toBe(true);
      lo = mid;
    }
  });

  it("前後が逆なら断る（入れる場所を取り違えている）", () => {
    expect(() => keyBetween("a1", "a0")).toThrow();
    expect(() => keyBetween("a0", "a0")).toThrow();
  });

  it("壊れたキーは断る", () => {
    expect(() => keyBetween("!", null)).toThrow();
    expect(() => keyBetween("a10", null)).toThrow(); // 小数部が 0 で終わる
  });
});

describe("並びのキー：まとめて作る", () => {
  it("千件に振っても、短く、重ならず、順に並ぶ", () => {
    const keys = keysBetween(null, null, 1000);
    expect(keys).toHaveLength(1000);
    expect(new Set(keys).size).toBe(1000);
    expect(sorted(keys)).toBe(true);
    expect(Math.max(...keys.map((k) => k.length))).toBeLessThanOrEqual(5);
  });

  it("2つのキーの間にまとめて入れられる", () => {
    const [a, b] = keysBetween(null, null, 2);
    const inner = keysBetween(a, b, 50);
    expect(sorted([a, ...inner, b])).toBe(true);
  });

  it("0件なら何も作らない", () => {
    expect(keysBetween(null, null, 0)).toEqual([]);
  });
});

describe("並びのキー：作ったものはすべて正しい形", () => {
  it("ばらばらの位置に入れ続けても、順と形が崩れない", () => {
    // 決まった種で作る乱数（毎回同じ流れになる）
    let seed = 42;
    const rand = () => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed / 2147483648; };
    const keys = [];
    for (let i = 0; i < 2000; i += 1) {
      const at = Math.floor(rand() * (keys.length + 1));
      const key = keyBetween(keys[at - 1] ?? null, keys[at] ?? null);
      keys.splice(at, 0, key);
    }
    expect(sorted(keys)).toBe(true);
    expect(keys.every((k) => isValidOrderKey(k))).toBe(true);
  });
});

describe("並べ方", () => {
  it("キーの順。同じキーなら id の順（全端末で同じになる）", () => {
    const rows = [
      { id: "b", orderKey: "a1" },
      { id: "a", orderKey: "a1" },
      { id: "c", orderKey: "a0" },
    ];
    expect([...rows].sort(compareByOrder).map((r) => r.id)).toEqual(["c", "a", "b"]);
  });

  it("キーの無い行は後ろへ（まだ振っていない行）", () => {
    const rows = [{ id: "x", orderKey: null }, { id: "y", orderKey: "a0" }];
    expect([...rows].sort(compareByOrder).map((r) => r.id)).toEqual(["y", "x"]);
  });

  it("大文字と小文字は文字コードの順（DB でも collate \"C\" にそろえる）", () => {
    const rows = [{ id: "1", orderKey: "a0" }, { id: "2", orderKey: "Zz" }];
    expect([...rows].sort(compareByOrder).map((r) => r.id)).toEqual(["2", "1"]);
  });
});

import { repairOrderKeys, sortByOrderKey, isKeyedOrder } from "./order-key.js";

const rowsOf = (pairs) => pairs.map(([id, orderKey]) => ({ id, orderKey }));
const idsOf = (rows) => rows.map((r) => r.id);
const increasing = (rows) => rows.every((r, i) => i === 0 || rows[i - 1].orderKey < r.orderKey);

describe("手元の並びをキーで残す", () => {
  it("キーの無い並びには、全部に順に振る（最初の割り当て）", () => {
    const got = repairOrderKeys(rowsOf([["a", null], ["b", null], ["c", null]]));
    expect(increasing(got.rows)).toBe(true);
    expect(got.changed).toEqual(["a", "b", "c"]);
  });

  it("1行動かしただけなら、書き換えるのはその1行だけ", () => {
    const base = repairOrderKeys(rowsOf([["a", null], ["b", null], ["c", null], ["d", null]])).rows;
    // d を b の前へ
    const moved = [base[0], base[3], base[1], base[2]];
    const got = repairOrderKeys(moved);
    expect(got.changed).toEqual(["d"]);
    expect(increasing(got.rows)).toBe(true);
    expect(idsOf(got.rows)).toEqual(["a", "d", "b", "c"]);
  });

  it("新しく足した行（キー無し）は、その行だけ振る", () => {
    const base = repairOrderKeys(rowsOf([["a", null], ["c", null]])).rows;
    const got = repairOrderKeys([base[0], { id: "b", orderKey: null }, base[1]]);
    expect(got.changed).toEqual(["b"]);
    expect(increasing(got.rows)).toBe(true);
  });

  it("並びが合っていれば、何も書き換えない（同じ配列を返す）", () => {
    const base = repairOrderKeys(rowsOf([["a", null], ["b", null]])).rows;
    const got = repairOrderKeys(base);
    expect(got.changed).toEqual([]);
    expect(got.rows).toBe(base);
  });
});

describe("届いた行をキーの順に並べる", () => {
  it("キーの順に並べ直す", () => {
    const rows = rowsOf([["c", "a2"], ["a", "a0"], ["b", "a1"]]);
    expect(idsOf(sortByOrderKey(rows))).toEqual(["a", "b", "c"]);
  });

  it("キーの無い行は、すぐ前のキー付きの行に付いていく", () => {
    const rows = rowsOf([["b", "a1"], ["x", null], ["a", "a0"]]);
    expect(idsOf(sortByOrderKey(rows))).toEqual(["a", "b", "x"]);
  });

  it("すでに並んでいれば、同じ配列を返す（描き直さない）", () => {
    const rows = rowsOf([["a", "a0"], ["b", "a1"]]);
    expect(sortByOrderKey(rows)).toBe(rows);
  });

  it("2台が同じ場所に入れてキーが重なっても、id で同じ順に決まる", () => {
    const one = sortByOrderKey(rowsOf([["y", "a1"], ["x", "a1"]]));
    const two = sortByOrderKey(rowsOf([["x", "a1"], ["y", "a1"]]));
    expect(idsOf(one)).toEqual(idsOf(two));
  });
});

describe("キーで並べる段に入っているか", () => {
  it("半分以上にキーがあれば入っている", () => {
    expect(isKeyedOrder(rowsOf([["a", "a0"], ["b", null]]))).toBe(true);
    expect(isKeyedOrder(rowsOf([["a", "a0"], ["b", null], ["c", null]]))).toBe(false);
    expect(isKeyedOrder([])).toBe(false);
  });
});
