import { describe, it, expect } from "vitest";
import { boxHeadOf, pjTagFor, styleWithPjTag, resolvePjTag } from "./pj-tag.js";

const block = (id, title, over = {}) => ({
  id, title, pageId: "board", rowKey: "r1", col: 0, parentId: null, archived: false,
  blockType: "task", style: null, ...over,
});
const head = (id, title, color, over = {}) => block(id, title, { blockType: "column", style: color ? { color } : null, ...over });

describe("もといた PJ の箱", () => {
  const rows = [
    head("h1", "GEA", "#facc15"),
    block("a", "自立支援変更"),
    block("b", "12日集まるかも"),
    head("h2", "SCBF2027", "#f472b6"),
    block("c", "qrのやつのアプリ作る？"),
    head("h3", "SEPARATION", "#60a5fa", { col: 1 }),
    block("d", "立面図", { col: 1 }),
    block("loose", "見出しの前", { rowKey: "r2" }),
  ];

  it("同じ列で、すぐ上にある見出しの箱に属する", () => {
    expect(boxHeadOf(rows[2], rows).id).toBe("h1");
    expect(boxHeadOf(rows[4], rows).id).toBe("h2");
    expect(boxHeadOf(rows[6], rows).id).toBe("h3");
  });

  it("見出しより前・箱の外のものは、どこにも属さない", () => {
    expect(boxHeadOf(rows[7], rows)).toBe(null);
  });

  it("見出しそのものは、札を付けない", () => {
    expect(boxHeadOf(rows[0], rows)).toBe(null);
  });

  it("子は、いちばん上の親の箱に属する", () => {
    const child = block("kid", "子", { parentId: "c", rowKey: null, col: 0 });
    expect(boxHeadOf(child, [...rows, child]).id).toBe("h2");
  });

  it("札は見出しの名前と色を覚える", () => {
    expect(pjTagFor(rows[4], rows)).toEqual({ headId: "h2", label: "SCBF2027", color: "#f472b6" });
  });

  it("本文の外のタスクには付かない", () => {
    expect(pjTagFor({ id: "x", title: "x", pageId: null }, rows)).toBe(null);
  });
});

describe("札の付け外し", () => {
  it("ほかの見た目（色など）は残したまま付ける", () => {
    expect(styleWithPjTag({ color: "#fff" }, { headId: "h", label: "A" })).toEqual({ color: "#fff", pjTag: { headId: "h", label: "A" } });
  });

  it("外して空になったら null", () => {
    expect(styleWithPjTag({ pjTag: { label: "A" } }, null)).toBe(null);
  });
});

describe("札の出し方", () => {
  it("見出しが残っていれば、今の名前と色で出す（名前を変えても追従する）", () => {
    const byId = new Map([["h2", head("h2", "SCBF2028", "#22c55e")]]);
    expect(resolvePjTag({ headId: "h2", label: "SCBF2027", color: "#f472b6" }, byId)).toEqual({ label: "SCBF2028", color: "#22c55e" });
  });

  it("見出しが消えていたら、覚えた姿で出す", () => {
    expect(resolvePjTag({ headId: "gone", label: "SCBF2027", color: "#f472b6" }, new Map())).toEqual({ label: "SCBF2027", color: "#f472b6" });
  });

  it("札が無ければ何も出さない", () => {
    expect(resolvePjTag(null, new Map())).toBe(null);
  });
});

import { computeBoxHeads } from "./pj-tag.js";

describe("箱の見出しをまとめて求める", () => {
  it("1回なめて、どのタスクがどの箱にいるかを返す（子は親の箱）", () => {
    const rows = [
      head("h1", "GEA", "#facc15"),
      block("a", "a"),
      head("h2", "SCBF2027", "#f472b6"),
      block("c", "c"),
      block("kid", "子", { parentId: "c", rowKey: null }),
      block("other", "別の列", { col: 1 }),
    ];
    const heads = computeBoxHeads(rows);
    expect(heads.get("a").id).toBe("h1");
    expect(heads.get("c").id).toBe("h2");
    expect(heads.get("kid").id).toBe("h2");
    expect(heads.has("other")).toBe(false);
    expect(heads.has("h1")).toBe(false);
  });
});

import { isInBox } from "./pj-tag.js";

describe("箱の中の行か", () => {
  const rows = [
    head("h", "SEPARATION", "#38bdf8"),
    block("a", "知財周り検討"),
    block("kid", "須藤さん連絡", { parentId: "a", rowKey: null, pageId: null }),
    block("under", "見出しの下に字下げ", { parentId: "h", rowKey: null }),
    block("day", "7days のタスク", { pageId: null, rowKey: null }),
    block("daykid", "7days の子", { pageId: null, rowKey: null, parentId: "day" }),
  ];
  const byId = new Map(rows.map((t) => [t.id, t]));

  it("いちばん上の親が本文にいれば、子も箱の中（子に pageId が無くても）", () => {
    expect(isInBox(byId.get("a"), byId)).toBe(true);
    expect(isInBox(byId.get("kid"), byId)).toBe(true);
    expect(isInBox(byId.get("under"), byId)).toBe(true);
  });

  it("見出しそのものと、7days のタスクは箱の中ではない", () => {
    expect(isInBox(byId.get("h"), byId)).toBe(false);
    expect(isInBox(byId.get("day"), byId)).toBe(false);
    expect(isInBox(byId.get("daykid"), byId)).toBe(false);
  });

  it("見出しの下に字下げした行にも、その見出しの札が付く", () => {
    expect(computeBoxHeads(rows).get("under").id).toBe("h");
    expect(computeBoxHeads(rows).get("kid").id).toBe("h");
    expect(boxHeadOf(byId.get("under"), rows).id).toBe("h");
  });
});
