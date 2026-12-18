import { describe, it, expect } from "vitest";
import { outdentBlocks } from "./outdent.js";
import { computeBoxHeads } from "./pj-tag.js";

const b = (id, over = {}) => ({ id, title: id, pageId: "board", rowKey: "r", col: 0, colWidth: null, parentId: null, archived: false, blockType: "task", ...over });
const ids = (rows) => rows.map((r) => r.id);

describe("Shift+Tab（1段だけ戻す）", () => {
  // 左の列に SEPARATION と NOMLAB の箱が縦に並んでいる。
  // SEPARATION の中の子 kid は、配列の上では NOMLAB の見出しより後ろにいる（よくある）。
  const rows = [
    b("sep", { blockType: "column" }),
    b("a"),
    b("b"),
    b("nom", { blockType: "column" }),
    b("c"),
    b("kid", { parentId: "a", rowKey: null, col: 0 }),
  ];

  it("いちばん上に出ても、もとの箱（親のすぐ後ろ）に留まる", () => {
    const got = outdentBlocks(rows, ["kid"]);
    expect(ids(got)).toEqual(["sep", "a", "kid", "b", "nom", "c"]);
    const kid = got.find((r) => r.id === "kid");
    expect([kid.parentId, kid.rowKey, kid.col]).toEqual([null, "r", 0]);
    expect(computeBoxHeads(got).get("kid").id).toBe("sep");
  });

  it("深い行は、1段だけ上がる（いきなりいちばん上には出ない）", () => {
    const deep = [...rows, b("grand", { parentId: "kid", rowKey: null })];
    const got = outdentBlocks(deep, ["grand"]);
    const g = got.find((r) => r.id === "grand");
    expect(g.parentId).toBe("a");
    // 親（kid）のすぐ後ろ
    expect(ids(got).indexOf("grand")).toBe(ids(got).indexOf("kid") + 1);
  });

  it("自分の子は付いてくる。後ろの兄弟は、もとの親の下に残る", () => {
    const withKids = [
      ...rows,
      b("kid2", { parentId: "a", rowKey: null }),
      b("kidkid", { parentId: "kid", rowKey: null }),
    ];
    const got = outdentBlocks(withKids, ["kid"]);
    expect(got.find((r) => r.id === "kidkid").parentId).toBe("kid");
    expect(got.find((r) => r.id === "kid2").parentId).toBe("a");
  });

  it("まとめて戻すと、選んだ順のまま親の後ろに並ぶ。親も選んでいれば一緒に動く", () => {
    const many = [
      b("sep", { blockType: "column" }),
      b("a"),
      b("x", { parentId: "a" }),
      b("y", { parentId: "a" }),
      b("yy", { parentId: "y" }),
      b("nom", { blockType: "column" }),
    ];
    const got = outdentBlocks(many, ["x", "y", "yy"]);
    expect(ids(got)).toEqual(["sep", "a", "x", "y", "yy", "nom"]);
    expect(got.find((r) => r.id === "x").parentId).toBe(null);
    expect(got.find((r) => r.id === "y").parentId).toBe(null);
    expect(got.find((r) => r.id === "yy").parentId).toBe("y");
  });

  it("書きかけの名前も一緒に書く。いちばん上の行は何もしない", () => {
    const got = outdentBlocks(rows, ["kid"], new Map([["kid", { title: "新しい名前" }]]));
    expect(got.find((r) => r.id === "kid").title).toBe("新しい名前");
    // 親も選んでいて動かないときも、名前は書く
    const along = outdentBlocks(rows, ["kid", "a"], new Map([["kid", { title: "新しい名前" }]]));
    expect(along.find((r) => r.id === "kid")).toMatchObject({ title: "新しい名前", parentId: "a" });
    expect(outdentBlocks(rows, ["a"])).toBe(rows);
  });
});
