import { describe, it, expect } from "vitest";
import { usageCounts, formatUsage } from "./usage-report.js";

const t = (id, over = {}) => ({ id, title: "ひみつの題名", status: "未着手", blockType: "task", parentId: null, ...over });

describe("使用状況を数える", () => {
  const tasks = [
    t("a", { scheduledDate: "2026-12-19", status: "完了" }),
    t("head", { pageId: "board-7days", blockType: "column" }),
    t("in-box", { parentId: "head", scheduledDate: "2026-12-20", style: { color: "red", pjTag: "" } }),
    t("page", { pageId: "p1", blockType: "heading1", memo: "めも" }),
    t("stock", { stock: true, recurrence: "weekly" }),
    t("old", { archived: true, stock: true }),
  ];

  it("置き場・欄・種別ごとの件数が出る（アーカイブは数えない）", () => {
    const c = usageCounts({ tasks });
    expect(c.total).toBe(6);
    expect(c.live).toBe(5);
    expect(c.archived).toBe(1);
    expect(c.done).toBe(1);
    expect(c.places["7days（日付つき）"]).toBe(2);
    expect(c.places["PJ の箱（ボード）"]).toBe(2);
    expect(c.places["ページ本文"]).toBe(1);
    expect(c.places["STOCK"]).toBe(1);
    expect(c.fields["子タスク（親あり）"]).toBe(1);
    expect(c.fields["メモ"]).toBe(1);
    expect(c.fields["繰り返し"]).toBe(1);
    expect(c.blockTypes).toEqual({ task: 3, column: 1, heading1: 1 });
    expect(c.styleKeys).toEqual({ color: 1 });
    expect(c.pages).toBe(1);
  });

  it("使っていないものは 0 件として出る", () => {
    const lines = formatUsage(usageCounts({ tasks }));
    expect(lines).toContain("  キャンバス配置: 0");
    expect(lines).toContain("  期限（dueDate）: 0");
  });

  it("題名や本文は出さない", () => {
    const text = formatUsage(usageCounts({ tasks, inboxItems: [{ id: "i", title: "ひみつ", source: "notion" }] })).join("\n");
    expect(text).not.toContain("ひみつ");
    expect(text).not.toContain("めも");
    expect(text).toContain("notion: 1");
  });

  it("親が輪になっていても止まらない", () => {
    const loop = [t("x", { parentId: "y" }), t("y", { parentId: "x" })];
    expect(usageCounts({ tasks: loop }).live).toBe(2);
  });
});
