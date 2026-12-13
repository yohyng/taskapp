import { describe, it, expect } from "vitest";
import { rowHash, isPending, mergeRemoteRows, removeRemoteRow, serializeSynced, parseSynced } from "./task-merge.js";

const t = (id, title, over = {}) => ({ id, title, status: "未着手", ...over });
// いま手元にある行を「向こうと同じ」と覚えた状態を作る
const syncedOf = (rows) => new Map(rows.map((r) => [r.id, rowHash(r)]));
const ids = (rows) => rows.map((r) => r.id);

describe("行の指紋", () => {
  it("同じ中身なら同じ、違えば違う", () => {
    expect(rowHash(t("a", "x"))).toBe(rowHash(t("a", "x")));
    expect(rowHash(t("a", "x"))).not.toBe(rowHash(t("a", "y")));
  });

  it("短い文字列にまとまる（覚えておく量を小さく）", () => {
    expect(typeof rowHash(t("a", "x".repeat(5000)))).toBe("string");
    expect(rowHash(t("a", "x".repeat(5000))).length).toBeLessThan(16);
  });
});

describe("送信待ちかどうか", () => {
  it("覚えた姿から変わっていれば、送信待ち", () => {
    const synced = syncedOf([t("a", "前")]);
    expect(isPending(t("a", "後"), synced)).toBe(true);
    expect(isPending(t("a", "前"), synced)).toBe(false);
  });

  it("一度も向こうと揃っていない行（この端末で作った行）は、送信待ち", () => {
    expect(isPending(t("new", "x"), new Map())).toBe(true);
  });
});

describe("向こうの行を当てる", () => {
  it("向こうで直された行は、こちらも直る", () => {
    const local = [t("a", "前")];
    const got = mergeRemoteRows({ local, remote: [t("a", "後")], synced: syncedOf(local) });
    expect(got.rows).toEqual([t("a", "後")]);
    expect(ids(got.updated)).toEqual(["a"]);
  });

  it("こちらで書きかけ（送信待ち）の行は、向こうの値で巻き戻さない", () => {
    const before = t("a", "前");
    const synced = syncedOf([before]);
    const local = [t("a", "打っている途中")];
    const got = mergeRemoteRows({ local, remote: [before], synced });
    expect(got.rows[0].title).toBe("打っている途中");
    expect(ids(got.kept)).toEqual(["a"]);
  });

  it("自分の送信の折り返し（エコー）でも、続きを巻き戻さない", () => {
    // 「あ」を送った直後に「あい」と打った。届いたのは「あ」。
    const synced = syncedOf([t("a", "")]);
    const local = [t("a", "あい")];
    const got = mergeRemoteRows({ local, remote: [t("a", "あ")], synced });
    expect(got.rows[0].title).toBe("あい");
  });

  it("新しい行は、いちばん上ではなく後ろに足す", () => {
    const local = [t("a", "1"), t("b", "2")];
    const got = mergeRemoteRows({ local, remote: [t("c", "新")], synced: syncedOf(local) });
    expect(ids(got.rows)).toEqual(["a", "b", "c"]);
    expect(ids(got.added)).toEqual(["c"]);
  });

  it("手元の並びはそのまま保つ", () => {
    const local = [t("b", "2"), t("a", "1")];
    const got = mergeRemoteRows({ local, remote: [t("a", "1改"), t("b", "2")], synced: syncedOf(local) });
    expect(ids(got.rows)).toEqual(["b", "a"]);
  });

  it("消した印のある行は、向こうに残っていても戻さない", () => {
    const got = mergeRemoteRows({ local: [], remote: [t("gone", "x")], synced: new Map(), tombstones: new Set(["gone"]) });
    expect(got.rows).toEqual([]);
  });

  it("向こうに無い列の値は、手元を残せる（当て方を差し替えられる）", () => {
    const local = [t("a", "前", { style: { color: "red" } })];
    const keepStyle = (incoming, here) => ({ ...incoming, style: here?.style });
    const got = mergeRemoteRows({ local, remote: [t("a", "後")], synced: syncedOf(local), mergeRow: keepStyle });
    expect(got.rows[0]).toEqual(t("a", "後", { style: { color: "red" } }));
  });

  it("当てた行は「向こうと同じ」と覚え直す（次の保存で送り返さない）", () => {
    const local = [t("a", "前")];
    const got = mergeRemoteRows({ local, remote: [t("a", "後")], synced: syncedOf(local) });
    expect(isPending(got.rows[0], got.synced)).toBe(false);
  });

  it("元の覚えは書き換えない（呼んだ側が置き換えを決める）", () => {
    const local = [t("a", "前")];
    const synced = syncedOf(local);
    const before = synced.get("a");
    mergeRemoteRows({ local, remote: [t("a", "後")], synced });
    expect(synced.get("a")).toBe(before);
  });
});

describe("向こうで消えた行（全部を読んだときだけ）", () => {
  it("向こうと揃っていた行が向こうに無ければ、手元からも消す", () => {
    const local = [t("a", "1"), t("b", "2")];
    const got = mergeRemoteRows({ local, remote: [t("a", "1")], synced: syncedOf(local), full: true });
    expect(ids(got.rows)).toEqual(["a"]);
    expect(ids(got.removed)).toEqual(["b"]);
    expect(got.synced.has("b")).toBe(false);
  });

  it("この端末で作ってまだ送っていない行は、消さない", () => {
    const old = [t("a", "1")];
    const local = [...old, t("new", "まだ送っていない")];
    const got = mergeRemoteRows({ local, remote: [t("a", "1")], synced: syncedOf(old), full: true });
    expect(ids(got.rows)).toEqual(["a", "new"]);
  });

  it("一部だけ読んだとき（Realtime の1行など）は、何も消さない", () => {
    const local = [t("a", "1"), t("b", "2")];
    const got = mergeRemoteRows({ local, remote: [t("a", "1改")], synced: syncedOf(local) });
    expect(ids(got.rows)).toEqual(["a", "b"]);
  });

  it("一度に消える数が多すぎるときは、消さずに保留する（読み損ないの疑い）", () => {
    const local = Array.from({ length: 100 }, (_, i) => t(`t${i}`, `${i}`));
    const got = mergeRemoteRows({ local, remote: local.slice(0, 50), synced: syncedOf(local), full: true });
    expect(got.rows).toHaveLength(100);
    expect(got.removed).toHaveLength(0);
    expect(got.heldRemovals).toHaveLength(50);
  });

  it("少ない数なら、ふつうに消す", () => {
    const local = Array.from({ length: 100 }, (_, i) => t(`t${i}`, `${i}`));
    const got = mergeRemoteRows({ local, remote: local.slice(0, 97), synced: syncedOf(local), full: true });
    expect(got.removed).toHaveLength(3);
    expect(got.heldRemovals).toHaveLength(0);
  });
});

describe("Realtime の削除", () => {
  it("消えた行を手元からも外し、覚えも消す", () => {
    const local = [t("a", "1"), t("b", "2")];
    const got = removeRemoteRow({ local, id: "a", synced: syncedOf(local) });
    expect(ids(got.rows)).toEqual(["b"]);
    expect(got.synced.has("a")).toBe(false);
  });

  it("知らない行なら何もしない", () => {
    const local = [t("a", "1")];
    const got = removeRemoteRow({ local, id: "zzz", synced: syncedOf(local) });
    expect(got.rows).toBe(local);
  });
});

describe("覚えを端末に残す", () => {
  it("書いて読めば同じものに戻る", () => {
    const synced = syncedOf([t("a", "1"), t("b", "2")]);
    expect(parseSynced(serializeSynced(synced))).toEqual(synced);
  });

  it("壊れていたら「覚え無し」として扱う（推測で決めない）", () => {
    expect(parseSynced("{壊れ")).toBe(null);
    expect(parseSynced(null)).toBe(null);
    expect(parseSynced(JSON.stringify({ v: 999, rows: {} }))).toBe(null);
  });
});
