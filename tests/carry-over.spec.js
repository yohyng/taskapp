import { test, expect, storedTasks, todayKey } from "./helpers.js";

// ⚙ の「過去の未完了タスクを、今日に移す」
const t = (id, title, over = {}) => ({
  id, title, category: "", project: "", blockType: "task", status: "未着手",
  parentId: null, archived: false, scheduledDate: "", plain: true, stock: false,
  stockViewId: null, style: null, canvasX: null, canvasY: null, pageId: null,
  rowKey: null, col: 0, colWidth: null, codeLang: "", dayDate: "", ...over,
});
const daysAgo = (n) => { const d = new Date(); d.setDate(d.getDate() - n); return todayKey(d); };
const openSettings = (page) => page.locator('button[title="Settings"]').first().click();
const dayIds = (page, day) => page.evaluate((day) =>
  [...document.querySelectorAll(`[data-day-col="${day}"] [data-daytask][data-task-id]`)].map((e) => e.getAttribute("data-task-id")), day);

test("過去の未完了だけを今日に移し、今日の列のいちばん下に並べる", async ({ page, seed }) => {
  const d = todayKey();
  await seed({
    tasks: [
      t("old2", "おととい", { scheduledDate: daysAgo(2) }),
      t("today1", "きょう", { scheduledDate: d }),
      t("old5", "5日前", { scheduledDate: daysAgo(5) }),
      t("done", "終わったもの", { scheduledDate: daysAgo(3), status: "完了" }),
      t("future", "あした", { scheduledDate: daysAgo(-1) }),
    ],
  });
  await openSettings(page);
  const button = page.locator("[data-carry-over]");
  await expect(button).toContainText("2件");

  page.on("dialog", (dialog) => dialog.accept());
  await button.click();

  await expect.poll(async () => (await storedTasks(page)).filter((x) => x.scheduledDate === d).map((x) => x.id).sort())
    .toEqual(["old2", "old5", "today1"]);
  const stored = await storedTasks(page);
  expect(stored.find((x) => x.id === "done").scheduledDate).toBe(daysAgo(3));
  expect(stored.find((x) => x.id === "future").scheduledDate).toBe(daysAgo(-1));
  // 今日にあったものはそのまま上、移したものは古い日付から下に
  await expect.poll(() => dayIds(page, d)).toEqual(["today1", "old5", "old2"]);
});

test("移すものが無ければ、押せない", async ({ page, seed }) => {
  await seed({ tasks: [t("a", "きょう", { scheduledDate: todayKey() })] });
  await openSettings(page);
  await expect(page.locator("[data-carry-over]")).toBeDisabled();
  await expect(page.locator("[data-carry-over]")).toContainText("0件");
});

test("取り消し（Ctrl+Z）で元の日付に戻る", async ({ page, seed }) => {
  await seed({ tasks: [t("old", "きのう", { scheduledDate: daysAgo(1) })] });
  await openSettings(page);
  page.on("dialog", (dialog) => dialog.accept());
  await page.locator("[data-carry-over]").click();
  await expect.poll(async () => (await storedTasks(page)).find((x) => x.id === "old").scheduledDate).toBe(todayKey());

  await page.keyboard.press("Escape");
  await page.locator("body").click({ position: { x: 5, y: 5 } });
  await page.keyboard.press("ControlOrMeta+z");
  await expect.poll(async () => (await storedTasks(page)).find((x) => x.id === "old").scheduledDate).toBe(daysAgo(1));
});
