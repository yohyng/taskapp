import { test, expect, todayKey } from "./helpers.js";

// ボードの箱の行と、上の 7days の行が、同じ寸法で並ぶこと
// （字の始まり・字下げ・行の間隔・字の太さ）。
const BOARD = "board-7days";
const t = (id, title, over = {}) => ({
  id, title, category: "", project: "", blockType: "task", status: "未着手",
  parentId: null, archived: false, scheduledDate: "", plain: true, stock: false,
  stockViewId: null, style: null, canvasX: null, canvasY: null, pageId: BOARD,
  rowKey: "r1", col: 0, colWidth: null, codeLang: "", dayDate: "", ...over,
});

async function geometry(page) {
  return page.evaluate(() => {
    const row = (id) => document.querySelector(`[data-task-id="${id}"]`);
    const info = (id) => {
      const r = row(id).getBoundingClientRect();
      const circle = row(id).querySelector("svg.lucide-circle").getBoundingClientRect();
      const title = [...row(id).querySelectorAll("div")].find((e) => e.children.length === 0 && e.textContent.trim().length > 2);
      const cs = getComputedStyle(title);
      return {
        rowH: Math.round(r.height),
        circleFromRow: Math.round(circle.left - r.left),
        titleFromCircle: Math.round(title.getBoundingClientRect().left - circle.right),
        font: cs.fontSize,
        weight: cs.fontWeight,
      };
    };
    const box = (id) => row(id).getBoundingClientRect();
    return {
      day: info("d1"), board: info("b1"),
      dayChild: info("d2"), boardChild: info("b2"),
      indentDay: Math.round(box("d2").left - box("d1").left),
      indentBoard: Math.round(box("b2").left - box("b1").left),
      pitchDay: Math.round(box("d3").top - box("d1").bottom),
      pitchBoard: Math.round(box("b3").top - box("b1").bottom),
    };
  });
}

test("ボードの行は 7days の行と、字の始まり・字下げ・行の間隔・太さがそろう", async ({ page, seed }) => {
  await page.setViewportSize({ width: 1400, height: 1000 });
  await seed({ tasks: [
    t("h1", "NOMURA", { blockType: "column" }),
    t("b1", "親タスクの名前"), t("b2", "子タスクの名前", { parentId: "b1" }), t("b3", "次のタスク"),
    t("d1", "親タスクの名前", { pageId: null, rowKey: null, scheduledDate: todayKey() }),
    t("d2", "子タスクの名前", { pageId: null, rowKey: null, scheduledDate: todayKey(), parentId: "d1" }),
    t("d3", "次のタスク", { pageId: null, rowKey: null, scheduledDate: todayKey() }),
  ] });
  await expect(page.locator('[data-task-id="b3"]')).toBeVisible();
  const g = await geometry(page);
  expect(g.board).toEqual(g.day);
  expect(g.boardChild).toEqual(g.dayChild);
  expect(g.indentBoard).toBe(g.indentDay);
  expect(g.pitchBoard).toBe(g.pitchDay);
});

test("ボードの行の + は右端に出て、押すと下にブロックが増える", async ({ page, seed }) => {
  await seed({ tasks: [t("h1", "NOMURA", { blockType: "column" }), t("b1", "親タスクの名前")] });
  const row = page.locator('[data-task-id="b1"]');
  await row.hover();
  const plus = row.locator('button[title="下にブロックを追加"]');
  await expect(plus).toBeVisible();
  const [rowBox, plusBox] = [await row.boundingBox(), await plus.boundingBox()];
  expect(rowBox.x + rowBox.width - (plusBox.x + plusBox.width)).toBeLessThan(16);
  await plus.click();
  await expect(page.locator("textarea")).toHaveCount(1);
});
