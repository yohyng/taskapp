import { test, expect, storedTasks, todayKey } from "./helpers.js";

// 列の下の「追加…」欄から足したものは、いちばん下に入る。
// 上に入ると、足したものが目の前から消えたように見える。
const t = (id, title, over = {}) => ({
  id, title, category: "", project: "", blockType: "task", status: "未着手",
  parentId: null, archived: false, scheduledDate: "", plain: true, stock: false,
  stockViewId: null, style: null, canvasX: null, canvasY: null, pageId: null,
  rowKey: null, col: 0, colWidth: null, codeLang: "", dayDate: "", ...over,
});
const dayIds = (page, day) => page.evaluate((day) =>
  [...document.querySelectorAll(`[data-day-col="${day}"] [data-daytask][data-task-id]`)].map((e) => e.getAttribute("data-task-id")), day);

test("7days：下の「追加…」から足すと、その日のいちばん下に入る", async ({ page, seed }) => {
  const d = todayKey();
  await seed({ tasks: [t("a", "いち", { scheduledDate: d }), t("b", "に", { scheduledDate: d })] });
  const input = page.locator(`[data-day-col="${d}"] [placeholder="追加…"]`).first();
  await input.click();
  await page.keyboard.type("さん");
  await page.keyboard.press("Enter");

  await expect.poll(async () => (await storedTasks(page)).some((x) => x.title === "さん")).toBe(true);
  const made = (await storedTasks(page)).find((x) => x.title === "さん");
  await expect.poll(() => dayIds(page, d)).toEqual(["a", "b", made.id]);
});

test("today の画面：下の欄から足すと、いちばん下に入る", async ({ page, seed }) => {
  const d = todayKey();
  await seed({ tasks: [t("a", "いち", { scheduledDate: d }), t("b", "に", { scheduledDate: d })] });
  await page.locator("[data-today-focus]").click();
  const screen = page.locator("[data-today-focus-screen]");
  await screen.locator("[data-today-add]").fill("さん");
  await screen.locator("[data-today-add]").press("Enter");

  await expect.poll(async () => (await storedTasks(page)).some((x) => x.title === "さん")).toBe(true);
  const made = (await storedTasks(page)).find((x) => x.title === "さん");
  await expect.poll(() => screen.evaluate((el) =>
    [...el.querySelectorAll("[data-task-id]")].map((e) => e.getAttribute("data-task-id")))).toEqual(["a", "b", made.id]);
});
