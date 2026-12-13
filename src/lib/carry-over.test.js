import { describe, it, expect } from "vitest";
import { carryOverToToday, isCarriedOver } from "./carry-over.js";

const TODAY = "2026-12-14";
const t = (id, over = {}) => ({
  id, title: id, status: "未着手", archived: false, stock: false, recurrence: "none",
  scheduledDate: "", dueDate: "", parentId: null, pageId: null, today: false, ...over,
});
const ids = (rows) => rows.map((r) => r.id);

describe("過去の未完了を今日へ", () => {
  it("過去の日付で終わっていないものだけ、今日に移す", () => {
    const rows = [
      t("past", { scheduledDate: "2026-12-10" }),
      t("done", { scheduledDate: "2026-12-10", status: "完了" }),
      t("today", { scheduledDate: TODAY }),
      t("future", { scheduledDate: "2026-12-20" }),
      t("nodate"),
      t("archived", { scheduledDate: "2026-12-01", archived: true }),
    ];
    const got = carryOverToToday(rows, TODAY);
    expect(got.moved).toEqual(["past"]);
    expect(got.rows.find((r) => r.id === "past").scheduledDate).toBe(TODAY);
    expect(got.rows.find((r) => r.id === "done").scheduledDate).toBe("2026-12-10");
  });

  it("今日にもともとある並びは崩さず、移したものは下に、古い日付から並べる", () => {
    const rows = [
      t("p2", { scheduledDate: "2026-12-12" }),
      t("today1", { scheduledDate: TODAY }),
      t("p1", { scheduledDate: "2026-12-08" }),
      t("today2", { scheduledDate: TODAY }),
    ];
    const got = carryOverToToday(rows, TODAY);
    expect(ids(got.rows)).toEqual(["today1", "today2", "p1", "p2"]);
  });

  it("繰り返し・STOCK は動かさない", () => {
    const rows = [
      t("weekly", { scheduledDate: "2026-12-10", recurrence: "weekly" }),
      t("stock", { scheduledDate: "2026-12-10", stock: true }),
    ];
    expect(carryOverToToday(rows, TODAY).moved).toEqual([]);
  });

  it("日をまたぐ帯：まだ続いているものは動かさず、終わったものは今日1日の帯にする", () => {
    const rows = [
      t("ongoing", { scheduledDate: "2026-12-10", dueDate: "2026-12-16" }),
      t("ended", { scheduledDate: "2026-12-08", dueDate: "2026-12-11" }),
    ];
    const got = carryOverToToday(rows, TODAY);
    expect(got.moved).toEqual(["ended"]);
    const ended = got.rows.find((r) => r.id === "ended");
    expect([ended.scheduledDate, ended.dueDate]).toEqual([TODAY, TODAY]);
  });

  it("子は親の下にいるので、並びは動かさない（日付だけ揃える）", () => {
    const rows = [
      t("parent", { scheduledDate: TODAY }),
      t("child", { scheduledDate: "2026-12-10", parentId: "parent" }),
      t("x", { scheduledDate: TODAY }),
    ];
    const got = carryOverToToday(rows, TODAY);
    expect(ids(got.rows)).toEqual(["parent", "child", "x"]);
    expect(got.rows[1].scheduledDate).toBe(TODAY);
  });

  it("ボードのブロックは、本文の中の位置を変えない", () => {
    const rows = [
      t("block", { scheduledDate: "2026-12-10", pageId: "board" }),
      t("other", { pageId: "board" }),
    ];
    const got = carryOverToToday(rows, TODAY);
    expect(ids(got.rows)).toEqual(["block", "other"]);
    expect(got.rows[0].scheduledDate).toBe(TODAY);
  });

  it("移すものが無ければ、同じ配列を返す", () => {
    const rows = [t("a", { scheduledDate: TODAY })];
    const got = carryOverToToday(rows, TODAY);
    expect(got.rows).toBe(rows);
    expect(got.moved).toEqual([]);
  });

  it("昔からの today 旗は外す（日付のほうで今日に置く）", () => {
    const got = carryOverToToday([t("a", { scheduledDate: "2026-12-10", today: true })], TODAY);
    expect(got.rows[0].today).toBe(false);
    expect(isCarriedOver(got.rows[0], TODAY)).toBe(false);
  });
});
