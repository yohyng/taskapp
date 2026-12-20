import { test, expect, block, storedTasks, storedTask, todayKey, STORAGE_KEY } from "./helpers.js";

// 使っていなかったので外した機能が、画面に残っていないことを確かめる。
// （データの欄そのものは消していない。出入り口だけを外している。）

async function openSlash(page, id) {
  await block(page, id).locator("div.cursor-pointer").first().dblclick();
  await expect(page.locator("textarea")).toHaveCount(1);
  await page.keyboard.press("End");
  await page.keyboard.type(" /");
}
const menuPanel = (page) => page.locator("div.absolute.top-full");

test.describe("外した機能", () => {
  test("スラッシュメニューに「キャンバス」が出ない", async ({ page }) => {
    await openSlash(page, "a-solo");
    await expect(menuPanel(page).locator("button", { hasText: "日付を外す" })).toBeVisible();
    await expect(menuPanel(page).locator("button", { hasText: "キャンバス" })).toHaveCount(0);
  });

  test("STOCK の段も、スラッシュの「STOCK」も出ない", async ({ page }) => {
    await expect(page.getByText("STOCKビューを追加")).toHaveCount(0);
    await openSlash(page, "a-solo");
    await page.keyboard.type("stock");
    await expect(menuPanel(page).locator("button", { hasText: "STOCK" })).toHaveCount(0);
  });

  test("STOCK に入れたままだったタスクは、TRAY に出てくる（見えなくならない）", async ({ page, seed }) => {
    await seed({
      tasks: [{
        id: "old-stock", title: "むかし寝かせたやつ", category: "", project: "", status: "未着手",
        parentId: null, archived: false, plain: true, scheduledDate: "", stock: true, stockViewId: "stock",
      }],
    });
    await expect(page.getByText("むかし寝かせたやつ", { exact: true })).toBeVisible();
  });

  test("タスクの詳細に「固定日」「繰り返し」の欄が出ない", async ({ page }) => {
    await block(page, "a-solo").hover();
    await block(page, "a-solo").locator('button[title="詳細を開く"]').first().click({ force: true });
    const inspector = page.locator("aside").filter({ hasText: "Status" });
    await expect(inspector).toBeVisible();
    await expect(inspector).toContainText("Due");
    await expect(inspector).not.toContainText("Pin日");
    await expect(inspector).not.toContainText("Repeat");
  });
});

// プロジェクトと分類はやめた。繰り返しの予定（↺）だけは残している。
test.describe("プロジェクトと分類を外したあと", () => {
  const legacy = (id, title, over = {}) => ({
    id, title, category: "WORK", project: "ALPHA", status: "未着手", parentId: null,
    archived: false, plain: false, scheduledDate: "", stock: false, style: null,
    pageId: null, rowKey: null, col: 0, colWidth: null, ...over,
  });
  const RULES = {
    categories: [{ key: "WORK", label: "WORK", tone: "sky" }],
    projectRules: { "WORK::週次の定例": { recurrence: "daily", recurrenceStart: "", recurrenceEnd: "" } },
  };
  const storedRules = (page) => page.evaluate((key) =>
    JSON.parse(localStorage.getItem(key) || "{}").projectRules || {}, STORAGE_KEY);

  test("タスクの詳細に Category / Project の欄が出ない", async ({ page }) => {
    await block(page, "a-solo").hover();
    await block(page, "a-solo").locator('button[title="詳細を開く"]').first().click({ force: true });
    const inspector = page.locator("aside").filter({ hasText: "Status" });
    await expect(inspector).toBeVisible();
    await expect(inspector).not.toContainText("Category");
    await expect(inspector).not.toContainText("Project");
  });

  test("古い所属が残っているタスクにも、プロジェクトの札や名前を出さない", async ({ page, seed }) => {
    await seed({ tasks: [legacy("old", "むかしの案件のやつ", { scheduledDate: todayKey() })], ...RULES, projectRules: {} });
    const row = page.locator(`[data-day-col="${todayKey()}"] [data-daytask][data-task-id="old"]`).first();
    await expect(row).toBeVisible();
    await expect(page.locator("[data-project-chip]")).toHaveCount(0);
    await expect(page.getByText("ALPHA", { exact: true })).toHaveCount(0);
    await expect(page.getByText("WORK", { exact: true })).toHaveCount(0);
  });

  test("詳細から足した子タスクに、所属が付かない（親のを継がない）", async ({ page }) => {
    await block(page, "a-solo").hover();
    await block(page, "a-solo").locator('button[title="詳細を開く"]').first().click({ force: true });
    const input = page.getByPlaceholder("子タスク名");
    await input.fill("あたらしい子");
    await input.press("Enter");
    await expect.poll(async () => (await storedTasks(page)).some((t) => t.title === "あたらしい子")).toBe(true);
    const child = (await storedTasks(page)).find((t) => t.title === "あたらしい子");
    expect([child.parentId, child.category, child.project]).toEqual(["a-solo", "", ""]);
    // もとからある所属の欄は書き換えない（欄は残してある）
    expect((await storedTask(page, "a-solo")).project).toBe("ALPHA");
  });

  test("繰り返しの予定は、そのプロジェクトのタスクが無くても 7days とカレンダーに出る", async ({ page, seed }) => {
    await seed({ tasks: [legacy("x", "関係ないやつ", { category: "", project: "", plain: true, scheduledDate: todayKey() })], ...RULES });
    const inDay = page.locator(`[data-day-col="${todayKey()}"] [data-repeat-entry="週次の定例"]`).first();
    await expect(inDay).toBeVisible();
    await expect(inDay).toContainText("↺");
    const calendar = page.locator("section").filter({ hasText: "Calendar" });
    await expect(calendar.locator('[data-repeat-entry="週次の定例"]').first()).toBeVisible();
    await expect(calendar.locator('[data-repeat-entry="週次の定例"]').first()).toContainText("↺ 週次の定例");
  });

  test("繰り返しの予定は、開き直しても手元から消えない", async ({ page, seed }) => {
    // 以前は起動のたびに「タスクの無いプロジェクトの決まり」を手元から消していて、
    // 向こうから読み直すまで出てこなかった
    await seed({ tasks: [legacy("x", "関係ないやつ", { category: "", project: "", plain: true })], ...RULES });
    await expect(page.locator('[data-repeat-entry="週次の定例"]').first()).toBeVisible();
    await page.waitForTimeout(400);
    expect(Object.keys(await storedRules(page))).toEqual(["WORK::週次の定例"]);
    await page.reload();
    await page.waitForSelector("header");
    await expect(page.locator('[data-repeat-entry="週次の定例"]').first()).toBeVisible();
    expect(Object.keys(await storedRules(page))).toEqual(["WORK::週次の定例"]);
  });

  test("繰り返しの予定は置き場ではない（タスクを落としても所属は変わらない）", async ({ page, seed }) => {
    await seed({ tasks: [legacy("x", "うごかすやつ", { category: "", project: "", plain: true, scheduledDate: todayKey() })], ...RULES });
    const entry = page.locator(`[data-day-col="${todayKey()}"] [data-repeat-entry="週次の定例"]`).first();
    const row = page.locator(`[data-day-col="${todayKey()}"] [data-daytask][data-task-id="x"]`).first();
    await expect(entry).toBeVisible();
    const from = await row.boundingBox();
    const to = await entry.boundingBox();
    await page.mouse.move(from.x + 40, from.y + from.height / 2);
    await page.mouse.down();
    await page.mouse.move(to.x + to.width / 2, to.y + to.height / 2, { steps: 20 });
    await page.mouse.up();
    await page.waitForTimeout(300);
    const after = await storedTask(page, "x");
    expect([after.category, after.project, after.scheduledDate]).toEqual(["", "", todayKey()]);
  });
});
