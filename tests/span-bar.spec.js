import { test, expect, storedTask, storedTasks, block, dragTo, centerOf } from "./helpers.js";

// 日をまたぐ帯（終日）。日付のところに落として作り、端をつまんで伸ばす。
// 画面に出ている週の i 日目（0=月 … 6=日）。きょうが何曜日でも同じ場所を指せる。
const weekKey = (i) => {
  const d = new Date();
  const back = (d.getDay() + 6) % 7; // 月曜まで戻る
  d.setDate(d.getDate() - back + i);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
};
const bar = (page) => page.locator("[data-span-bar]").first();

test.describe("終日の帯", () => {
  test("日付のところに落とすと、終日の帯になる", async ({ page }) => {
    const card = block(page, "tray-1");
    const head = page.locator("[data-day-head]").first();
    const key = await head.getAttribute("data-day-head");

    // dnd-kit は動いた距離で発火する。混んでいても取りこぼさないよう細かく動かす
    await card.hover();
    await dragTo(page, await centerOf(card), await centerOf(head), 30);
    await expect.poll(async () => (await storedTask(page, "tray-1")).dueDate).toBe(key);
    expect((await storedTask(page, "tray-1")).scheduledDate).toBe(key);
    await expect(bar(page)).toBeVisible();
  });

  test("帯は、前より大きく読める", async ({ page, seed }) => {
    await seed({
      tasks: [{
        id: "s1", title: "ずっとやるやつ", category: "", project: "", status: "未着手",
        parentId: null, archived: false, plain: true, scheduledDate: weekKey(1), dueDate: weekKey(3),
        stock: false, style: null, pageId: null, rowKey: null, col: 0, colWidth: null,
      }],
    });
    const box = await bar(page).boundingBox();
    expect(box.height).toBeGreaterThanOrEqual(22);
    const size = await bar(page).evaluate((e) => parseFloat(getComputedStyle(e).fontSize));
    expect(size).toBeGreaterThanOrEqual(11);
  });

  test("右の端をドラッグすると、先の日までまたぐ", async ({ page, seed }) => {
    await seed({
      tasks: [{
        id: "s1", title: "のばすやつ", category: "", project: "", status: "未着手",
        parentId: null, archived: false, plain: true, scheduledDate: weekKey(0), dueDate: weekKey(0),
        stock: false, style: null, pageId: null, rowKey: null, col: 0, colWidth: null,
      }],
    });
    const before = await bar(page).boundingBox();
    const grab = bar(page).locator('[data-span-grab="end"]');
    await dragTo(page, await centerOf(grab), { x: before.x + before.width + 300, y: before.y + before.height / 2 });

    // 締め切りが後ろへ動き、帯も長くなる
    await expect.poll(async () => (await storedTask(page, "s1")).dueDate).not.toBe(weekKey(0));
    expect((await storedTask(page, "s1")).dueDate > weekKey(0)).toBe(true);
    const after = await bar(page).boundingBox();
    expect(after.width).toBeGreaterThan(before.width);
  });

  test("終わりを始まりより前に引っぱっても、逆さまにならない", async ({ page, seed }) => {
    await seed({
      tasks: [{
        id: "s1", title: "ちぢめるやつ", category: "", project: "", status: "未着手",
        parentId: null, archived: false, plain: true, scheduledDate: weekKey(2), dueDate: weekKey(4),
        stock: false, style: null, pageId: null, rowKey: null, col: 0, colWidth: null,
      }],
    });
    const box = await bar(page).boundingBox();
    const grab = bar(page).locator('[data-span-grab="end"]');
    await dragTo(page, await centerOf(grab), { x: box.x - 400, y: box.y + box.height / 2 });

    const t = await storedTask(page, "s1");
    expect(t.dueDate >= t.scheduledDate).toBe(true);
  });

  test("ほかのタスクは巻き込まない", async ({ page, seed }) => {
    await seed({
      tasks: [
        { id: "s1", title: "のばすやつ", category: "", project: "", status: "未着手", parentId: null, archived: false, plain: true, scheduledDate: weekKey(0), dueDate: weekKey(0), stock: false, style: null, pageId: null, rowKey: null, col: 0, colWidth: null },
        { id: "s2", title: "となり", category: "", project: "", status: "未着手", parentId: null, archived: false, plain: true, scheduledDate: weekKey(0), dueDate: "", stock: false, style: null, pageId: null, rowKey: null, col: 0, colWidth: null },
      ],
    });
    const box = await bar(page).boundingBox();
    await dragTo(page, await centerOf(bar(page).locator('[data-span-grab="end"]')), { x: box.x + box.width + 250, y: box.y + box.height / 2 });
    await expect.poll(async () => (await storedTask(page, "s1")).dueDate).not.toBe(weekKey(0));
    expect((await storedTask(page, "s2")).dueDate).toBe("");
    expect((await storedTasks(page)).length).toBe(2);
  });
});

test.describe("帯と曜日のいったりきたり", () => {
  const spanTask = (over = {}) => ({
    id: "s1", title: "またぐやつ", category: "", project: "", status: "未着手",
    parentId: null, archived: false, plain: true, scheduledDate: weekKey(1), dueDate: weekKey(3),
    stock: false, style: null, pageId: null, rowKey: null, col: 0, colWidth: null, ...over,
  });

  test("帯になったら、曜日の中からは消える", async ({ page, seed }) => {
    await seed({ tasks: [spanTask()] });
    await expect(bar(page)).toBeVisible();
    // 曜日の列の中には出ていない（上の帯にだけある）
    await expect(page.locator("[data-day-col] [data-task-id]")).toHaveCount(0);
  });

  test("7days から日付の上に動かすと、帯に移る", async ({ page }) => {
    const card = block(page, "d-1"); // 今日に置いてあるタスク
    const head = page.locator("[data-day-head]").first();
    const key = await head.getAttribute("data-day-head");
    await dragTo(page, await centerOf(card), await centerOf(head));

    await expect.poll(async () => (await storedTask(page, "d-1")).dueDate).toBe(key);
    // 曜日の中からは消えている
    await expect(page.locator(`[data-day-col] [data-task-id="d-1"]`)).toHaveCount(0);
    await expect(page.locator(`[data-span-bar="d-1"]`)).toBeVisible();
  });

  test("帯を曜日の中に落とすと、その日のタスクに戻る", async ({ page, seed }) => {
    await seed({ tasks: [spanTask()] });
    const target = page.locator(`[data-day-col]`).nth(3);
    const key = await target.getAttribute("data-day-col");
    await dragTo(page, await centerOf(bar(page)), await centerOf(target));

    await expect.poll(async () => (await storedTask(page, "s1")).dueDate).toBe("");
    expect((await storedTask(page, "s1")).scheduledDate).toBe(key);
    await expect(page.locator(`[data-day-col="${key}"] [data-task-id="s1"]`)).toBeVisible();
  });

  test("◯ を押すと完了になるが、帯は消えない", async ({ page, seed }) => {
    await seed({ tasks: [spanTask()] });
    await bar(page).locator("[data-span-done]").click();
    await expect.poll(async () => (await storedTask(page, "s1")).status).toBe("完了");

    // 帯はそのまま。線が引かれて薄くなるだけ。
    await expect(bar(page)).toBeVisible();
    const line = await bar(page).locator("span", { hasText: "またぐやつ" }).first()
      .evaluate((e) => getComputedStyle(e).textDecorationLine);
    expect(line).toContain("line-through");
  });

  test("もう一度押すと、未完了に戻る", async ({ page, seed }) => {
    await seed({ tasks: [spanTask()] });
    await bar(page).locator("[data-span-done]").click();
    await expect.poll(async () => (await storedTask(page, "s1")).status).toBe("完了");
    await bar(page).locator("[data-span-done]").click();
    await expect.poll(async () => (await storedTask(page, "s1")).status).toBe("未着手");
  });

  test("完了しても、端をつまんで日は変えられる", async ({ page, seed }) => {
    // 週のはじめに置く。きょうが週末でも、右に伸ばす余地がある。
    await seed({ tasks: [spanTask({ status: "完了", scheduledDate: weekKey(0), dueDate: weekKey(1) })] });
    const box = await bar(page).boundingBox();
    await dragTo(page, await centerOf(bar(page).locator('[data-span-grab="end"]')), { x: box.x + box.width + 200, y: box.y + box.height / 2 });
    await expect.poll(async () => (await storedTask(page, "s1")).dueDate).not.toBe(weekKey(1));
  });

  test("端をつまんだだけでは、曜日に移らない", async ({ page, seed }) => {
    await seed({ tasks: [spanTask()] });
    const box = await bar(page).boundingBox();
    await dragTo(page, await centerOf(bar(page).locator('[data-span-grab="end"]')), { x: box.x + box.width + 200, y: box.y + box.height / 2 });
    expect((await storedTask(page, "s1")).dueDate).not.toBe("");
  });
});

test.describe("帯のドラッグが、ほかの操作とぶつからない", () => {
  const spanTask = {
    id: "s1", title: "またぐやつ", category: "", project: "", status: "未着手",
    parentId: null, archived: false, plain: true, scheduledDate: weekKey(1), dueDate: weekKey(3),
    stock: false, style: null, pageId: null, rowKey: null, col: 0, colWidth: null,
  };

  test("帯からドラッグしても、範囲選択にならない", async ({ page, seed }) => {
    await seed({ tasks: [spanTask] });
    const box = await bar(page).boundingBox();
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await page.mouse.down();
    await page.mouse.move(box.x + box.width / 2 + 120, box.y + 240, { steps: 12 });
    // 範囲選択の矩形が出ていないこと
    const marquee = await page.evaluate(() =>
      [...document.querySelectorAll("div")].some((e) => {
        const st = getComputedStyle(e);
        return st.position === "fixed" && e.className.includes("border-sky") && e.getBoundingClientRect().height > 50;
      }));
    expect(marquee).toBe(false);
    await page.mouse.up();
  });

  test("端をつかんでも、範囲選択にならない", async ({ page, seed }) => {
    await seed({ tasks: [spanTask] });
    const grab = bar(page).locator('[data-span-grab="end"]');
    const g = await centerOf(grab);
    await page.mouse.move(g.x, g.y);
    await page.mouse.down();
    await page.mouse.move(g.x + 150, g.y + 200, { steps: 12 });
    await page.mouse.up();
    // 選ばれたものが増えていない
    await expect(page.getByText("件選択中", { exact: false })).toHaveCount(0);
  });
});

test.describe("終日の帯：名前を書き換える", () => {
  const seedBar = (seed) => seed({
    tasks: [{
      id: "s1", title: "NDAつくる", category: "", project: "", status: "未着手",
      parentId: null, archived: false, plain: true, scheduledDate: weekKey(1), dueDate: weekKey(1),
      stock: false, style: null, pageId: null, rowKey: null, col: 0, colWidth: null,
    }],
  });

  test("名前を押すとその場で書き換えられ、Enter で決まる", async ({ page, seed }) => {
    await seedBar(seed);
    await bar(page).locator("[data-span-label]").click();
    const input = bar(page).locator("[data-span-rename]");
    await expect(input).toBeFocused();
    await input.fill("NDAをつくって送る");
    await input.press("Enter");

    await expect.poll(async () => (await storedTask(page, "s1")).title).toBe("NDAをつくって送る");
    await expect(bar(page)).toContainText("NDAをつくって送る");
  });

  test("Esc なら書き換えずに戻る", async ({ page, seed }) => {
    await seedBar(seed);
    await bar(page).locator("[data-span-label]").click();
    await bar(page).locator("[data-span-rename]").fill("やめておく");
    await bar(page).locator("[data-span-rename]").press("Escape");

    await expect(bar(page).locator("[data-span-rename]")).toHaveCount(0);
    expect((await storedTask(page, "s1")).title).toBe("NDAつくる");
  });

  test("帯をつかんで動かしたときは、書き換えに入らない", async ({ page, seed }) => {
    await seedBar(seed);
    const box = await bar(page).locator("[data-span-label]").boundingBox();
    await page.mouse.move(box.x + 5, box.y + box.height / 2);
    await page.mouse.down();
    await page.mouse.move(box.x + 40, box.y + box.height / 2 + 30, { steps: 8 });
    await page.mouse.up();
    await page.waitForTimeout(200);
    await expect(page.locator("[data-span-rename]")).toHaveCount(0);
  });
});

test.describe("終日の帯：締め切りの日付を選ぶ", () => {
  test("〆の日付を押して選ぶと、締め切りが変わる", async ({ page, seed }) => {
    await seed({
      tasks: [{
        id: "s1", title: "ふるさと納税", category: "", project: "", status: "未着手",
        parentId: null, archived: false, plain: true, scheduledDate: weekKey(1), dueDate: weekKey(1),
        stock: false, style: null, pageId: null, rowKey: null, col: 0, colWidth: null,
      }],
    });
    const input = bar(page).locator("[data-span-date]");
    await expect(input).toHaveValue(weekKey(1));
    await input.fill(weekKey(3));

    await expect.poll(async () => (await storedTask(page, "s1")).dueDate).toBe(weekKey(3));
    expect((await storedTask(page, "s1")).scheduledDate).toBe(weekKey(1));
  });

  test("始まりより前の日を選んだら、始まりもそこへ揃う", async ({ page, seed }) => {
    await seed({
      tasks: [{
        id: "s1", title: "まえへ", category: "", project: "", status: "未着手",
        parentId: null, archived: false, plain: true, scheduledDate: weekKey(3), dueDate: weekKey(4),
        stock: false, style: null, pageId: null, rowKey: null, col: 0, colWidth: null,
      }],
    });
    await bar(page).locator("[data-span-date]").fill(weekKey(1));
    await expect.poll(async () => (await storedTask(page, "s1")).dueDate).toBe(weekKey(1));
    expect((await storedTask(page, "s1")).scheduledDate).toBe(weekKey(1));
  });

  test("日付を押しても、帯をつかんだことにはならない", async ({ page, seed }) => {
    await seed({
      tasks: [{
        id: "s1", title: "うごかない", category: "", project: "", status: "未着手",
        parentId: null, archived: false, plain: true, scheduledDate: weekKey(1), dueDate: weekKey(1),
        stock: false, style: null, pageId: null, rowKey: null, col: 0, colWidth: null,
      }],
    });
    await bar(page).locator("[data-span-date]").click();
    await page.keyboard.press("Escape");
    await page.waitForTimeout(200);
    expect((await storedTask(page, "s1")).dueDate).toBe(weekKey(1));
    await expect(bar(page)).not.toHaveClass(/opacity-50/);
  });
});

test.describe("帯の名前の後ろの札", () => {
  const due = (id, title, over = {}) => ({
    id, title, category: "", project: "", status: "未着手", blockType: "task",
    parentId: null, archived: false, plain: true, scheduledDate: weekKey(1), dueDate: weekKey(3),
    stock: false, stockViewId: null, style: null, pageId: null, rowKey: null, col: 0, colWidth: null, ...over,
  });

  test("プロジェクトのタスクの帯には、名前の後ろにプロジェクトの札が付く", async ({ page, seed }) => {
    await seed({ tasks: [due("s1", "リリカラさんNDAつくる", { category: "WORK", project: "BETA", plain: false })] });
    const chip = bar(page).locator('[data-project-chip="BETA"]');
    await expect(chip).toBeVisible();
    // 名前のすぐ後ろ（同じ行で右側）
    const name = await bar(page).locator("[data-span-label]").boundingBox();
    const c = await chip.boundingBox();
    expect(c.x).toBeGreaterThan(name.x);
    expect(Math.abs((c.y + c.height / 2) - (name.y + name.height / 2))).toBeLessThan(6);
  });

  test("PJ の箱から持ってきたタスクの帯には、箱の見出しの色の札が付く", async ({ page, seed }) => {
    await seed({
      tasks: [
        due("h", "SEPARATION", { blockType: "column", scheduledDate: "", dueDate: "", pageId: "board-7days", rowKey: "pj", style: { color: "#38bdf8" } }),
        due("s1", "波島くん結婚式批評文", { style: { pjTag: { headId: "h", label: "SEPARATION", color: "#38bdf8" } } }),
      ],
    });
    const chip = bar(page).locator('[data-pj-tag="SEPARATION"]');
    await expect(chip).toBeVisible();
    expect(await chip.evaluate((e) => getComputedStyle(e).color)).toBe("rgb(56, 189, 248)");
  });

  test("札の無いタスクの帯には、何も付けない", async ({ page, seed }) => {
    await seed({ tasks: [due("s1", "ふるさと納税")] });
    await expect(bar(page)).toBeVisible();
    await expect(bar(page).locator("[data-span-chips]")).toHaveCount(0);
  });
});
