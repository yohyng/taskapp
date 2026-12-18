import { test, expect, todayKey } from "./helpers.js";

// 下の PJ の箱の字は、上の 7days の行と同じ大きさ・行間。
const t = (id, title, over = {}) => ({
  id, title, category: "", project: "", blockType: "task", status: "未着手",
  parentId: null, archived: false, scheduledDate: "", plain: true, stock: false,
  stockViewId: null, style: null, canvasX: null, canvasY: null, pageId: null,
  rowKey: null, col: 0, colWidth: null, codeLang: "", dayDate: "", ...over,
});

test("PJ の箱の行は、7days の行と同じ字の大きさと行間", async ({ page, seed }) => {
  await seed({
    tasks: [
      t("d", "7days の行", { scheduledDate: todayKey() }),
      t("h", "SEPARATION", { blockType: "column", pageId: "board-7days", rowKey: "r", style: { color: "#38bdf8" } }),
      t("b", "箱の行", { pageId: "board-7days", rowKey: "r" }),
    ],
  });
  const measure = (loc) => loc.evaluate((el) => {
    const cs = getComputedStyle(el);
    return { size: parseFloat(cs.fontSize), line: parseFloat(cs.lineHeight) };
  });
  const day = await measure(page.locator('[data-daytask][data-task-id="d"] .ts-row-text').first());
  const box = await measure(page.locator('[data-board] [data-task-id="b"] .ts-block-text').first());
  expect(box.size).toBe(day.size);
  expect(Math.abs(box.line - day.line)).toBeLessThan(0.5);
  // 箱の見出しは、種別の大きさ（13px・太字）のまま。行の大きさには引っぱられない
  const head = await measure(page.locator('[data-board] [data-task-id="h"] .ts-block-text').first());
  expect(head.size).toBe(13);
});
