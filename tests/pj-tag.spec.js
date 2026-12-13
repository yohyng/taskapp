import { test, expect, storedTask, todayKey, dragTo, centerOf } from "./helpers.js";

// 7days の下の PJ の箱から持ってきたタスクには、もといた箱の札（見出しの色）が付く。
const base = (id, title, over = {}) => ({
  id, title, category: "", project: "", blockType: "task", status: "未着手",
  parentId: null, archived: false, scheduledDate: "", plain: true, stock: false,
  stockViewId: null, style: null, canvasX: null, canvasY: null, pageId: null,
  rowKey: null, col: 0, colWidth: null, codeLang: "", dayDate: "", ...over,
});
const boardHead = (id, title, color) => base(id, title, { blockType: "column", pageId: "board-7days", rowKey: "pj", col: 0, style: { color } });
const boardItem = (id, title) => base(id, title, { pageId: "board-7days", rowKey: "pj", col: 0 });
const dayRow = (page, id) => page.locator(`[data-day-col="${todayKey()}"] [data-daytask][data-task-id="${id}"]`).first();

test("PJ の箱から日の列へ持ってくると、もといた箱の札が見出しの色で付く", async ({ page, seed }) => {
  await seed({ tasks: [boardHead("h", "SCBF2027", "#f472b6"), boardItem("c", "qrのやつのアプリ作る？")] });
  const from = page.locator('[data-board] [data-task-id="c"]').first();
  await from.hover();
  const col = page.locator(`[data-day-col="${todayKey()}"]`).first();
  const box = await col.boundingBox();
  await dragTo(page, await centerOf(from), { x: box.x + box.width / 2, y: box.y + box.height - 30 }, 30);

  await expect.poll(async () => (await storedTask(page, "c")).scheduledDate).toBe(todayKey());
  const stored = await storedTask(page, "c");
  expect(stored.pageId).toBeFalsy();
  expect(stored.style.pjTag).toMatchObject({ headId: "h", label: "SCBF2027", color: "#f472b6" });

  const chip = dayRow(page, "c").locator('[data-pj-tag="SCBF2027"]');
  await expect(chip).toBeVisible();
  // 見出しの色で出る
  const color = await chip.evaluate((e) => getComputedStyle(e).color);
  expect(color).toBe("rgb(244, 114, 182)");
});

test("見出しの名前を変えたら、札も新しい名前で出る", async ({ page, seed }) => {
  await seed({
    tasks: [
      boardHead("h", "SCBF2028", "#22c55e"),
      base("c", "qrのやつのアプリ作る？", { scheduledDate: todayKey(), style: { pjTag: { headId: "h", label: "SCBF2027", color: "#f472b6" } } }),
    ],
  });
  await expect(dayRow(page, "c").locator('[data-pj-tag="SCBF2028"]')).toBeVisible();
});

test("見出しが消えていても、覚えた名前で札を出す", async ({ page, seed }) => {
  await seed({
    tasks: [base("c", "qrのやつのアプリ作る？", { scheduledDate: todayKey(), style: { pjTag: { headId: "gone", label: "SCBF2027", color: "#f472b6" } } })],
  });
  await expect(dayRow(page, "c").locator('[data-pj-tag="SCBF2027"]')).toBeVisible();
});

test("箱に戻したら、札は外れる", async ({ page, seed }) => {
  await seed({
    tasks: [
      boardHead("h", "SCBF2027", "#f472b6"),
      boardItem("x", "箱の中のもう一つ"),
      base("c", "qrのやつのアプリ作る？", { scheduledDate: todayKey(), style: { pjTag: { headId: "h", label: "SCBF2027", color: "#f472b6" } } }),
    ],
  });
  const from = dayRow(page, "c");
  await from.hover();
  await dragTo(page, await centerOf(from), await centerOf(page.locator('[data-board] [data-task-id="x"]').first()), 30);
  await expect.poll(async () => (await storedTask(page, "c")).pageId).toBe("board-7days");
  expect((await storedTask(page, "c")).style?.pjTag).toBeUndefined();
});
