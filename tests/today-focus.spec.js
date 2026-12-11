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

  test("親子はそのまま、色とプロジェクトも残る", async ({ page, seed }) => {
    const d = todayKey();
    await seed({
      tasks: [
        t("a", "おや", { scheduledDate: d, category: "WORK", project: "ALPHA", style: { color: "#f87171" } }),
        t("c", "こ", { parentId: "a" }),
      ],
      categories: [{ key: "WORK", label: "WORK", tone: "sky" }],
    });
    await open(page);
    // 子は親の下にぶら下がる（平らに並べない）
    await expect(screen(page).locator('[data-today-kids="a"] [data-today-row="c"]')).toBeVisible();
    // 持ち主の色はそのまま
    await expect(screen(page).locator('[data-today-row="a"] span[style*="color"]')).toHaveText("おや");
    await expect(screen(page).locator('[data-today-row="a"] [data-today-project]')).toHaveText("ALPHA");
  });

  test("のこりは、ぶら下がっている子も数える", async ({ page, seed }) => {
    const d = todayKey();
    await seed({
      tasks: [
        t("a", "おや", { scheduledDate: d }),
        t("c1", "こ1", { parentId: "a" }),
        t("c2", "こ2", { parentId: "a", status: "完了" }),
      ],
    });
    await open(page);
    // 画面に出ている丸は おや と こ1 の2つ
    await expect(screen(page).locator("[data-today-left]")).toContainText("のこり 2件");
  });

  test("同じ行が上と下に二度出ない", async ({ page, seed }) => {
    const d = todayKey();
    await seed({
      tasks: [
        t("a", "おや", { scheduledDate: d }),
        t("c", "こ", { scheduledDate: d, parentId: "a" }),
      ],
    });
    await open(page);
    await expect(screen(page).locator('[data-today-row="c"]')).toHaveCount(1);
  });

  test("押すと完了になり、のこりが減る", async ({ page, seed }) => {
    const d = todayKey();
    await seed({ tasks: [t("a", "やること", { scheduledDate: d })] });
    await open(page);
    await screen(page).locator('[data-today-row="a"]').click();

    await expect.poll(async () => (await storedTasks(page)).find((x) => x.id === "a").status).toBe("完了");
    await expect(screen(page).locator("[data-today-left]")).toContainText("今日はおしまい");
    // 終わっても、その場に残る（親子の形が崩れないように）
    await expect(screen(page).locator('[data-today-row="a"]')).toBeVisible();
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
