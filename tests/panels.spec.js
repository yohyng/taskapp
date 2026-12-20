import { test, expect, storedTasks, STORAGE_KEY } from "./helpers.js";

// 下の段は「しまう」だけで、中身は消さない。
const t = (id, title, over = {}) => ({
  id, title, category: "", project: "", blockType: "task", status: "未着手",
  parentId: null, archived: false, scheduledDate: "", plain: true, stock: false,
  stockViewId: null, style: null, canvasX: null, canvasY: null, pageId: null,
  rowKey: null, col: 0, colWidth: null, codeLang: "", dayDate: "", viewId: "", ...over,
});
const openSettings = (page) => page.locator('button[title="Columns / Category Settings"], button[title*="Settings"]').first().click();

test.describe("下の段をしまう", () => {
  test("既定では、どの段もしまっていない", async ({ page, seed }) => {
    // 既定の挙動を見るので、フィクスチャが入れた指定を外す
    await page.addInitScript(() => localStorage.removeItem("taskspace-hidden-panels"));
    await seed({ tasks: [t("a", "なにか")] });
    await expect(page.getByText("TRAY", { exact: true })).toHaveCount(1);
    await expect(page.getByText("なにか", { exact: true })).toBeVisible();
  });

  test("しまっても、中のタスクは消えない。設定から出し直せる", async ({ page, seed }) => {
    await seed({ tasks: [t("a", "しまわれるやつ")] });
    await openSettings(page);
    await page.getByRole("button", { name: /TRAY.*出ている/ }).click();
    await expect(page.getByText("しまわれるやつ", { exact: true })).toHaveCount(0);
    expect((await storedTasks(page)).find((x) => x.id === "a").title).toBe("しまわれるやつ");

    await page.getByRole("button", { name: /TRAY.*しまってある/ }).click();
    await expect(page.getByText("しまわれるやつ", { exact: true })).toBeVisible();
    await expect(page.getByRole("button", { name: /TRAY.*出ている/ })).toBeVisible();
  });

  test("しまった状態は読み直しても残る", async ({ page, seed }) => {
    await seed({ tasks: [t("a", "なにか")] });
    await openSettings(page);
    await page.getByRole("button", { name: /TRAY.*出ている/ }).click();

    await expect.poll(() => page.evaluate(() =>
      JSON.parse(localStorage.getItem("taskspace-hidden-panels") || "[]"))).toContain("tray");

    const fresh = await page.context().newPage();
    await fresh.goto("/");
    await fresh.waitForSelector("header");
    await expect(fresh.getByText("TRAY", { exact: true })).toHaveCount(0);
    await fresh.close();
  });
});

test.describe("PJボードをやめたあと", () => {
  const byTitle = async (page, s) => (await storedTasks(page)).find((x) => x.title === s);
  const PJ = {
    tasks: [
      t("p", "もと PJ の親", { category: "WORK", project: "ALPHA", plain: false }),
      t("c", "もと PJ の子", { category: "WORK", project: "ALPHA", plain: false, parentId: "p" }),
    ],
    categories: [{ key: "WORK", label: "WORK", tone: "sky" }],
  };

  test("PJ の列はもう画面に出ない", async ({ page, seed }) => {
    await seed(PJ);
    await expect(page.getByText("ALPHA", { exact: true })).toHaveCount(0);
    await expect(page.getByText("WORK", { exact: true })).toHaveCount(0);
  });

  test("しまう／出すから PJボードの行が消えている", async ({ page, seed }) => {
    await seed(PJ);
    await openSettings(page);
    await expect(page.getByRole("button", { name: /PJボード/ })).toHaveCount(0);
  });

  test("PJ に入っていたタスクも TRAY から見える", async ({ page, seed }) => {
    await seed(PJ);
    // 行き先（ボード）がなくなったので、所属が残っていても TRAY に出す
    await expect(page.getByText("もと PJ の親", { exact: true })).toBeVisible();
  });

  test("古い所属を消すボタンは、もう設定に無い（残っていても何も起きないので要らない）", async ({ page, seed }) => {
    await seed(PJ);
    await openSettings(page);
    await expect(page.getByRole("button", { name: /Category \/ Project/ })).toHaveCount(0);
    // 所属の欄そのものは書き換えない
    expect((await byTitle(page, "もと PJ の親")).project).toBe("ALPHA");
    expect((await byTitle(page, "もと PJ の子")).parentId).toBe("p");
  });
});
