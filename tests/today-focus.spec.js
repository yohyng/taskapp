import { test, expect, storedTasks, todayKey } from "./helpers.js";

// today ボタン：今日のぶんだけを大きく出し、開いているあいだは画面を消させない。
const t = (id, title, over = {}) => ({
  id, title, category: "", project: "", blockType: "task", status: "未着手",
  parentId: null, archived: false, scheduledDate: "", plain: true, stock: false,
  stockViewId: null, style: null, canvasX: null, canvasY: null, pageId: null,
  rowKey: null, col: 0, colWidth: null, codeLang: "", dayDate: "", ...over,
});

// Wake Lock の有無は機械によって違うので、作って差し替える
const fakeWakeLock = (ok) => Object.defineProperty(navigator, "wakeLock", {
  configurable: true,
  value: {
    request: async () => {
      if (!ok) throw new Error("denied");
      window.__wakeLockAsked = (window.__wakeLockAsked || 0) + 1;
      return { release: async () => { window.__wakeLockReleased = true; }, addEventListener: () => {} };
    },
  },
});

const screen = (page) => page.locator("[data-today-focus-screen]");
const open = async (page) => {
  await page.locator("[data-today-focus]").click();
  await expect(screen(page)).toBeVisible();
};

test.describe("today の画面", () => {
  test("今日のぶんだけ出る", async ({ page, seed }) => {
    const d = todayKey();
    await seed({
      tasks: [
        t("a", "きょうのやつ", { scheduledDate: d }),
        t("b", "いつかのやつ"),
      ],
    });
    await open(page);
    await expect(screen(page)).toContainText("きょうのやつ");
    await expect(screen(page)).not.toContainText("いつかのやつ");
    await expect(screen(page).locator("[data-today-left]")).toContainText("のこり 1件");
  });

  test("押すと完了になり、のこりが減る", async ({ page, seed }) => {
    const d = todayKey();
    await seed({ tasks: [t("a", "やること", { scheduledDate: d })] });
    await open(page);
    await screen(page).locator('[data-today-row="a"]').click();

    await expect.poll(async () => (await storedTasks(page)).find((x) => x.id === "a").status).toBe("完了");
    await expect(screen(page).locator("[data-today-left]")).toContainText("今日はおしまい");
  });

  test("足した行はそのまま今日に入る", async ({ page, seed }) => {
    await seed({ tasks: [] });
    await open(page);
    await screen(page).locator("[data-today-add]").fill("あたらしいやつ");
    await screen(page).locator("[data-today-add]").press("Enter");

    await expect(screen(page)).toContainText("あたらしいやつ");
    await expect.poll(async () => (await storedTasks(page)).some((x) => x.title === "あたらしいやつ" && x.today)).toBe(true);
  });

  test("Esc と × で閉じる", async ({ page, seed }) => {
    await seed({ tasks: [] });
    await open(page);
    await page.keyboard.press("Escape");
    await expect(screen(page)).toHaveCount(0);

    await open(page);
    await screen(page).locator("[data-today-close]").click();
    await expect(screen(page)).toHaveCount(0);
  });

  test("開いているあいだは画面を消さない（閉じると返す）", async ({ page, seed }) => {
    await page.addInitScript(fakeWakeLock, true);
    await seed({ tasks: [] });
    await open(page);

    await expect(screen(page).locator('[data-today-awake="on"]')).toContainText("画面を消さない");
    expect(await page.evaluate(() => window.__wakeLockAsked)).toBeGreaterThan(0);

    await screen(page).locator("[data-today-close]").click();
    await expect.poll(() => page.evaluate(() => window.__wakeLockReleased === true)).toBe(true);
  });

  test("保てない機械では、そう出す", async ({ page, seed }) => {
    await page.addInitScript(fakeWakeLock, false);
    await seed({ tasks: [] });
    await open(page);
    await expect(screen(page).locator('[data-today-awake="failed"]')).toBeVisible();
  });
});
