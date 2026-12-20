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
const row = (page, id) => screen(page).locator(`[data-task-id="${id}"]`).first();
const check = (page, id) => row(page, id).locator('button[aria-label="完了にする"], button[aria-label="未完了に戻す"]').first();
const open = async (page) => {
  await page.locator("[data-today-focus]").click();
  await expect(screen(page)).toBeVisible();
};

test.describe("today の画面", () => {
  test("7days の TODAY の列と同じ中身が出る", async ({ page, seed }) => {
    const d = todayKey();
    await seed({
      tasks: [
        t("a", "きょうのやつ", { scheduledDate: d }),
        t("b", "いつかのやつ"),
        // 終日の帯になっているものは、列の中には出ない（上の帯に出ている）
        t("c", "終日の帯", { scheduledDate: d, dueDate: d }),
      ],
    });
    await open(page);
    await expect(screen(page)).toContainText("きょうのやつ");
    await expect(screen(page)).not.toContainText("いつかのやつ");
    await expect(screen(page)).not.toContainText("終日の帯");
    await expect(screen(page).locator("[data-today-left]")).toContainText("1 left");
  });

  test("親子はそのまま、色も残る", async ({ page, seed }) => {
    const d = todayKey();
    await seed({
      tasks: [
        t("a", "おや", { scheduledDate: d, category: "WORK", project: "ALPHA", style: { color: "#f87171" } }),
        t("c", "こ", { parentId: "a" }),
      ],
      categories: [{ key: "WORK", label: "WORK", tone: "sky" }],
    });
    await open(page);
    // 子は親より右にずれて出る（平らに並べない）
    const parentBox = await row(page, "a").boundingBox();
    const childBox = await row(page, "c").boundingBox();
    expect(childBox.x).toBeGreaterThan(parentBox.x);
    // 持ち主の色はそのまま。古い所属（プロジェクト）は、残っていても出さない
    await expect(row(page, "a").locator('[style*="color"]').first()).toContainText("おや");
    await expect(row(page, "a")).not.toContainText("ALPHA");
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
    await expect(screen(page).locator("[data-today-left]")).toContainText("2 left");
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
    await expect(screen(page).locator('[data-task-id="c"]')).toHaveCount(1);
  });

  test("押すと完了になり、のこりが減る", async ({ page, seed }) => {
    const d = todayKey();
    await seed({ tasks: [t("a", "やること", { scheduledDate: d })] });
    await open(page);
    await check(page, "a").click();

    await expect.poll(async () => (await storedTasks(page)).find((x) => x.id === "a").status).toBe("完了");
    await expect(screen(page).locator("[data-today-left]")).toContainText("all done");
    // 終わっても、その場に残る（親子の形が崩れないように）
    await expect(row(page, "a")).toBeVisible();
  });

  test("足した行はそのまま今日に入る", async ({ page, seed }) => {
    await seed({ tasks: [] });
    await open(page);
    await screen(page).locator("[data-today-add]").fill("あたらしいやつ");
    await screen(page).locator("[data-today-add]").press("Enter");

    await expect(screen(page)).toContainText("あたらしいやつ");
    await expect.poll(async () => {
      const made = (await storedTasks(page)).find((x) => x.title === "あたらしいやつ");
      return made ? made.scheduledDate : null;
    }).toBe(todayKey());
  });

  test("行をクリックすると、その場で名前を書き直せる", async ({ page, seed }) => {
    const d = todayKey();
    await seed({ tasks: [t("a", "もとの名前", { scheduledDate: d })] });
    await open(page);
    await row(page, "a").locator("div.cursor-pointer, div.cursor-text").first().click();
    await page.waitForSelector("[data-today-focus-screen] textarea");
    await page.keyboard.press("End");
    await page.keyboard.type("＋追記");
    await page.keyboard.press("Escape");

    await expect.poll(async () => (await storedTasks(page)).find((x) => x.id === "a").title).toBe("もとの名前＋追記");
    // 書いている途中の Esc は編集から抜けるだけ。画面は閉じない。
    await expect(screen(page)).toBeVisible();
  });

  test("Enter で下に足せて、そのまま今日に入る", async ({ page, seed }) => {
    const d = todayKey();
    await seed({ tasks: [t("a", "いち", { scheduledDate: d })] });
    await open(page);
    await row(page, "a").locator("div.cursor-pointer, div.cursor-text").first().click();
    await page.waitForSelector("[data-today-focus-screen] textarea");
    await page.keyboard.press("End");
    await page.keyboard.press("Enter");
    await page.keyboard.type("に");

    await expect.poll(async () => {
      const made = (await storedTasks(page)).find((x) => x.title === "に");
      return made ? made.scheduledDate : null;
    }).toBe(d);
  });

  test("/ で種別を変えられる（タスクビューと同じ）", async ({ page, seed }) => {
    const d = todayKey();
    await seed({ tasks: [t("a", "見出しにする", { scheduledDate: d })] });
    await open(page);
    await row(page, "a").locator("div.cursor-pointer, div.cursor-text").first().click();
    await page.waitForSelector("[data-today-focus-screen] textarea");
    await page.keyboard.press("End");
    await page.keyboard.type(" /トグル");
    await page.keyboard.press("Enter");

    await expect.poll(async () => (await storedTasks(page)).find((x) => x.id === "a").blockType).toBe("toggle");
  });

  test("ヘッダーに今の時刻が出る（分まで）", async ({ page, seed }) => {
    await seed({ tasks: [] });
    await open(page);
    const clock = screen(page).locator("[data-today-clock]");
    await expect(clock).toHaveText(/^\d{2}:\d{2}$/);
    // 端末の時計と同じ分であること
    const shown = await clock.textContent();
    const here = await page.evaluate(() => {
      const d = new Date();
      return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
    });
    expect(shown).toBe(here);
  });

  test("狭い枠でもヘッダーが崩れない（折りたたみの分割画面）", async ({ page, seed }) => {
    const d = todayKey();
    await seed({ tasks: [t("a", "きょうのやつ", { scheduledDate: d })] });
    await page.setViewportSize({ width: 320, height: 800 });
    await open(page);

    const date = screen(page).locator("[data-today-date]");
    const clock = screen(page).locator("[data-today-clock]");
    const [dateBox, clockBox] = [await date.boundingBox(), await clock.boundingBox()];

    // 日付と時計が同じ行にいて、重なっていない
    expect(dateBox.x + dateBox.width).toBeLessThanOrEqual(clockBox.x + 1);
    expect(Math.abs((dateBox.y + dateBox.height / 2) - (clockBox.y + clockBox.height / 2))).toBeLessThan(30);
    // 日付は折り返さない（1行ぶんの高さ）
    expect(dateBox.height).toBeLessThan(32);
    // 時計と閉じるは残る
    await expect(clock).toBeVisible();
    await expect(screen(page).locator("[data-today-close]")).toBeVisible();
    // 横にはみ出していない
    const over = await page.evaluate(() => {
      const el = document.querySelector("[data-today-focus-screen]");
      return el.scrollWidth - el.clientWidth;
    });
    expect(over).toBeLessThanOrEqual(1);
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

    await expect(screen(page).locator('[data-today-awake="on"]')).toHaveText("awake");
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
