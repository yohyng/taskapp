import { test, expect } from "./helpers.js";
import { startDeployServer } from "./support/deploy-server.js";

// 配信のあと、スマホで一度リロードしても古い版のまま開く問題。
// 画面を出すのは前の sw の控えなので、新しい sw が主導権を握ってから
// もう一度読み直さないと切り替わらない。

// 自前の配り手で開き、sw が主導権を握った状態で開き直す
async function underWorker(page, server) {
  await page.goto(server.url);
  await page.waitForSelector("[data-task-id]");
  await page.evaluate(async () => {
    await navigator.serviceWorker.ready;
    if (!navigator.serviceWorker.controller) {
      await new Promise((r) => navigator.serviceWorker.addEventListener("controllerchange", r, { once: true }));
    }
  });
  await page.reload();
  await page.waitForSelector("[data-task-id]");
  await expect.poll(() => page.evaluate(() => !!navigator.serviceWorker.controller)).toBe(true);
}

let server;
test.beforeEach(async () => { server = await startDeployServer(); });
test.afterEach(async () => { await server?.close(); });

test.describe("新しい版への切り替え", () => {
  test("↻ を押すと読み直す", async ({ page }) => {
    await page.evaluate(() => { window.__before = true; });
    await page.locator("[data-app-reload]").click();
    await expect.poll(() => page.evaluate(() => window.__before === undefined).catch(() => false)).toBe(true);
    await page.waitForSelector("[data-task-id]");
  });

  test("配信のあと、一度開き直すだけで新しい版になる", async ({ page }) => {
    await underWorker(page, server);
    server.deploy();
    let loads = 0;
    page.on("load", () => { loads += 1; });
    await page.reload();
    // 開き直した画面は、まだ前の sw が出した古い版。新しい sw が取り込み終わって
    // 主導権を握ったら、何も触らなくてもう一度読み直される。
    // （開き直しのときにブラウザも確かめに行くので、こちらの途中で読み直されることがある）
    await page.evaluate(() => navigator.serviceWorker.getRegistration().then((r) => r.update())).catch(() => {});
    await expect.poll(() => loads, { timeout: 15_000 }).toBe(2);
    await page.waitForSelector("[data-task-id]");
    // 読み直したあとは新しい sw の支配下にいて、もう印は出ない
    await expect(page.locator("[data-app-reload][data-update-ready]")).toHaveCount(0);
  });

  test("触ったあとに新しい版が届いたら、目の前では読み直さず ↻ に印を出す", async ({ page }) => {
    await underWorker(page, server);
    // 何か触った（書きかけがあるかもしれない）。そのあとで次の版が出る
    await page.mouse.click(5, 300);
    await page.evaluate(() => { window.__before = true; });
    server.deploy();
    await page.evaluate(() => navigator.serviceWorker.getRegistration().then((r) => r.update()));
    await expect(page.locator("[data-app-reload][data-update-ready]")).toHaveCount(1, { timeout: 15_000 });
    expect(await page.evaluate(() => window.__before)).toBe(true);
    // ↻ で新しい版に切り替わる
    await page.locator("[data-app-reload]").click();
    await expect.poll(() => page.evaluate(() => window.__before === undefined).catch(() => false)).toBe(true);
    await page.waitForSelector("[data-task-id]");
    await expect(page.locator("[data-app-reload][data-update-ready]")).toHaveCount(0);
  });
});
