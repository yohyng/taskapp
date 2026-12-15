import { describe, it, expect } from "vitest";
import { shiftRows, shiftState, sameValue } from "./undo-rebase.js";

const r = (id, title, over = {}) => ({ id, title, ...over });
const ids = (rows) => rows.map((row) => row.id);
const undo = (step, now) => shiftRows(step.after, step.before, now);
const redo = (step, now) => shiftRows(step.before, step.after, now);

describe("その1手で動いた行だけを戻す", () => {
  it("書き換えた行が戻る", () => {
    const before = [r("a", "あ"), r("b", "い")];
    const after = [before[0], r("b", "いい")];
    expect(undo({ before, after }, after)).toEqual(before);
  });

  it("あいだに他の端末で変わった行は、そのまま残る", () => {
    const before = [r("a", "あ"), r("b", "い")];
    const after = [before[0], r("b", "いい")];
    const now = [r("a", "あ（iPad）"), after[1]];
    const got = undo({ before, after }, now);
    expect(got.map((x) => x.title)).toEqual(["あ（iPad）", "い"]);
  });

  it("同じ行を他の端末が直していたら、向こうを残す（上書きしない）", () => {
    const before = [r("a", "あ")];
    const after = [r("a", "ああ")];
    const now = [r("a", "あああ（iPad）")];
    expect(undo({ before, after }, now)[0].title).toBe("あああ（iPad）");
  });

  it("足した行は消え、消した行は元の位置に戻る", () => {
    const before = [r("a", "あ"), r("b", "い"), r("c", "う")];
    const afterDelete = [before[0], before[2]];
    expect(ids(undo({ before, after: afterDelete }, afterDelete))).toEqual(["a", "b", "c"]);

    const afterAdd = [...before, r("d", "え")];
    expect(ids(undo({ before, after: afterAdd }, afterAdd))).toEqual(["a", "b", "c"]);
  });

  it("あとから他の端末で足された行は、取り消しても消えない", () => {
    const before = [r("a", "あ")];
    const after = [r("a", "ああ")];
    const now = [after[0], r("x", "iPad で足した")];
    const got = undo({ before, after }, now);
    expect(got.map((x) => x.title)).toEqual(["あ", "iPad で足した"]);
  });

  it("並べ替えを取り消すと、もとの並びに戻る（あとから来た行は近くに残る）", () => {
    const before = [r("a", "あ"), r("b", "い"), r("c", "う")];
    const after = [before[2], before[0], before[1]];
    const now = [after[0], after[1], r("x", "新"), after[2]];
    expect(ids(undo({ before, after }, now))).toEqual(["a", "x", "b", "c"]);
  });

  it("取り消したあとにやり直すと、その1手が戻る", () => {
    const before = [r("a", "あ"), r("b", "い")];
    const after = [before[0], r("b", "いい"), r("c", "う")];
    const undone = undo({ before, after }, after);
    expect(undone).toEqual(before);
    expect(redo({ before, after }, undone)).toEqual(after);
  });

  it("キーの順が違うだけの行は、同じ中身として扱う", () => {
    expect(sameValue({ id: "a", title: "x", n: undefined }, { title: "x", id: "a" })).toBe(true);
    const before = [r("a", "あ")];
    const after = [r("a", "ああ", { done: false })];
    const now = [{ done: false, title: "ああ", id: "a" }]; // 届き直した同じ中身
    expect(undo({ before, after }, now)[0].title).toBe("あ");
  });

  it("その1手で変わっていない行は、今のもの（同じ参照）を使う", () => {
    const a = r("a", "あ");
    const before = [a, r("b", "い")];
    const after = [a, r("b", "いい")];
    const now = [a, after[1]];
    expect(undo({ before, after }, now)[0]).toBe(a);
  });
});

describe("状態まるごと", () => {
  it("その1手で触っていない部分（TRAY・カテゴリ）は、今の姿を保つ", () => {
    const before = { tasks: [r("a", "あ")], inboxItems: [], categories: [{ key: "W" }], projectRules: {}, projectOrder: {} };
    const after = { ...before, tasks: [r("a", "ああ")] };
    const now = { ...after, inboxItems: [r("t", "iPad の TRAY")], categories: [{ key: "W" }, { key: "N" }] };
    const got = shiftState(after, before, now);
    expect(got.tasks[0].title).toBe("あ");
    expect(ids(got.inboxItems)).toEqual(["t"]);
    expect(got.categories).toHaveLength(2);
  });

  it("その1手で変えた設定は戻る", () => {
    const before = { tasks: [], inboxItems: [], categories: [], projectRules: {}, projectOrder: {} };
    const after = { ...before, projectRules: { "W::P": { recurrence: "weekly" } } };
    expect(shiftState(after, before, after).projectRules).toEqual({});
  });
});
