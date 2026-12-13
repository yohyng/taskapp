import { test, expect, storedTask, todayKey, dragTo, centerOf, block } from "./helpers.js";

// プロジェクトのタスクを 7days に持ってきても、プロジェクトに紐づいたまま。
// 日の列では、名前の後ろにプロジェクトの札（角丸・カテゴリの色）が付く。
const dayRow = (page, id) => page.locator(`[data-day-col="${todayKey()}"] [data-daytask][data-task-id="${id}"]`).first();

test("プロジェクトのタスクを日の列に落とすと、プロジェクトのまま札が付く", async ({ page }) => {
  // 既定の種：a-solo は WORK / ALPHA のタスク（PJ ボードに出ている）
  const from = block(page, "a-solo");
  await from.hover();
  const col = page.locator(`[data-day-col="${todayKey()}"]`).first();
  const box = await col.boundingBox();
  await dragTo(page, await centerOf(from), { x: box.x + box.width / 2, y: box.y + box.height - 30 }, 30);

  await expect.poll(async () => (await storedTask(page, "a-solo")).scheduledDate).toBe(todayKey());
  const stored = await storedTask(page, "a-solo");
  expect([stored.category, stored.project]).toEqual(["WORK", "ALPHA"]);
  await expect(dayRow(page, "a-solo").locator('[data-project-chip="ALPHA"]')).toBeVisible();
});

test("札は名前のすぐ後ろ（同じ行）に付く", async ({ page, seed }) => {
  await seed({
    tasks: [{
      id: "p1", title: "見積もりとる", category: "WORK", project: "ALPHA", status: "未着手",
      parentId: null, archived: false, plain: false, scheduledDate: todayKey(), stock: false,
      style: null, pageId: null, rowKey: null, col: 0, colWidth: null,
    }],
    categories: [{ key: "WORK", label: "WORK", tone: "sky" }],
  });
  const chip = dayRow(page, "p1").locator('[data-project-chip="ALPHA"]');
  await expect(chip).toBeVisible();
  const title = await dayRow(page, "p1").getByText("見積もりとる").boundingBox();
  const tag = await chip.boundingBox();
  // 同じ行：縦の中心がほぼ揃い、札は名前の右
  expect(Math.abs((title.y + title.height / 2) - (tag.y + tag.height / 2))).toBeLessThan(8);
  expect(tag.x).toBeGreaterThan(title.x + title.width - 2);
});

test("プロジェクトの無いタスクには、札を付けない", async ({ page, seed }) => {
  await seed({
    tasks: [{
      id: "x", title: "ふつうのやつ", category: "", project: "", status: "未着手",
      parentId: null, archived: false, plain: true, scheduledDate: todayKey(), stock: false,
      style: null, pageId: null, rowKey: null, col: 0, colWidth: null,
    }],
  });
  await expect(dayRow(page, "x")).toBeVisible();
  await expect(dayRow(page, "x").locator("[data-project-chip]")).toHaveCount(0);
});
