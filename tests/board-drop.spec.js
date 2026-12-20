import { test, expect, storedTasks, dragTo, centerOf, todayKey } from "./helpers.js";

// ボードの PJ の箱へ落とすとき。行のあいだに差し込めること、セクション（トグル）が中身ごと動くこと。
const BOARD = "board-7days";
const t = (id, title, over = {}) => ({
  id, title, category: "", project: "", blockType: "task", status: "未着手",
  parentId: null, archived: false, scheduledDate: "", plain: true, stock: false,
  stockViewId: null, style: null, canvasX: null, canvasY: null, pageId: BOARD,
  rowKey: "r1", col: 0, colWidth: null, codeLang: "", dayDate: "", ...over,
});
const SEED = { tasks: [
  t("h1", "NOMURA", { blockType: "column" }),
  t("a1", "画用紙"),
  t("sec", "経費精算", { blockType: "toggle" }),
  t("s1", "旅費", { parentId: "sec" }), t("s2", "AI経費", { parentId: "sec" }),
  t("a2", "ラボ運営費"),
  t("h2", "Private", { blockType: "column", col: 1 }),
  t("b1", "自立支援", { col: 1 }), t("b2", "光のついたて", { col: 1 }), t("b3", "結婚式", { col: 1 }),
  t("day", "歯医者電話", { pageId: null, rowKey: null, scheduledDate: todayKey() }),
] };
const row = (page, id) => page.locator(`[data-board] [data-task-id="${id}"]`).first();
// 箱に出ている順（見出しを含む）
const boxIds = (page, col) => page.evaluate((c) =>
  [...document.querySelectorAll(`[data-board] [data-col-index="${c}"] [data-task-id]`)].map((e) => e.getAttribute("data-task-id")), col);
const stored = async (page, id) => (await storedTasks(page)).find((x) => x.id === id);

test.describe("ボードの箱へ落とす", () => {
  for (const [where, dx] of [["左寄り", (r) => r.x + 30], ["真ん中", (r) => r.x + r.width / 2], ["右寄り", (r) => r.x + r.width - 30]]) {
    test(`7days の行を、箱の行のあいだ（${where}）に落とすと、そこに差し込まれる（列は増えない）`, async ({ page, seed }) => {
      await seed(SEED);
      const from = page.locator('[data-daytask][data-task-id="day"]').first();
      await from.hover();
      const r = await row(page, "b1").boundingBox();
      await dragTo(page, await centerOf(from), { x: dx(r), y: r.y + r.height - 2 }, 30);
      await expect.poll(() => boxIds(page, 1)).toEqual(["h2", "b1", "day", "b2", "b3"]);
      const day = await stored(page, "day");
      expect([day.pageId, day.rowKey, day.col]).toEqual([BOARD, "r1", 1]);
      // ほかの箱は動かない
      expect(await boxIds(page, 0)).toEqual(["h1", "a1", "sec", "s1", "s2", "a2"]);
      await expect(page.locator("[data-board] [data-col-index]")).toHaveCount(2);
    });
  }

  test("セクション（トグル）を隣の箱へ動かすと、中のタスクも一緒に移る", async ({ page, seed }) => {
    await seed(SEED);
    const sec = row(page, "sec");
    await sec.hover();
    const r = await row(page, "b2").boundingBox();
    await dragTo(page, await centerOf(sec), { x: r.x + r.width / 2, y: r.y + r.height - 2 }, 30);
    await expect.poll(() => boxIds(page, 1)).toEqual(["h2", "b1", "b2", "sec", "s1", "s2", "b3"]);
    expect(await boxIds(page, 0)).toEqual(["h1", "a1", "a2"]);
    // 子も同じ箱（列）として覚える
    for (const id of ["sec", "s1", "s2"]) expect((await stored(page, id)).col).toBe(1);
    expect((await stored(page, "s1")).parentId).toBe("sec");
  });

  test("セクションを箱の左端あたりに落としても、列を作らずに差し込む", async ({ page, seed }) => {
    await seed(SEED);
    const sec = row(page, "sec");
    await sec.hover();
    const r = await row(page, "b1").boundingBox();
    await dragTo(page, await centerOf(sec), { x: r.x + 30, y: r.y + r.height - 2 }, 30);
    await expect.poll(() => boxIds(page, 1)).toEqual(["h2", "b1", "sec", "s1", "s2", "b2", "b3"]);
    await expect(page.locator("[data-board] [data-col-index]")).toHaveCount(2);
  });

  test("箱のすぐ下の隙間に落とすと、その箱の最後に入る（遠くの日付へ飛ばない）", async ({ page, seed }) => {
    await seed(SEED);
    const sec = row(page, "sec");
    await sec.hover();
    const r = await row(page, "b3").boundingBox();
    await dragTo(page, await centerOf(sec), { x: r.x + r.width / 2, y: r.y + r.height + 14 }, 30);
    await expect.poll(() => boxIds(page, 1)).toEqual(["h2", "b1", "b2", "b3", "sec", "s1", "s2"]);
    const moved = await stored(page, "sec");
    expect([moved.pageId, moved.scheduledDate, moved.dueDate || ""]).toEqual([BOARD, "", ""]);
  });
});
