import { test, expect } from "@playwright/test";

// タスク側の同期（設計書 docs/task-sync-design.md の段 1）。
// 本物の App を動かし、db.js（通信の境目）だけを差し替える。
// 向こう（Supabase）の中身は sessionStorage に置くので、再読み込みをまたいで残る。
// ＝「閉じて開き直す」を本当に通せる。

const STORAGE_KEY = "notion-like-taskdb-prototype-v4";
const REMOTE_KEY = "test-task-remote";

const today = () => {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
};
const task = (id, title, over = {}) => ({
  id, title, category: "", project: "", status: "未着手", today: false, todayOrder: null,
  thisWeek: false, weeklyOrder: null, parentId: null, memo: "", dueDate: "",
  recurrence: "none", recurrenceDay: null, recurrenceEnd: "", plain: true, sortOrder: null,
  archived: false, scheduledDate: today(), stock: false, stockViewId: null, style: null,
  blockType: "task", canvasX: null, canvasY: null, pageId: null, rowKey: null, col: 0,
  colWidth: null, codeLang: "", dayDate: "", ...over,
});

// 差し替える db.js。App と Outliner が読むものを全部そろえる。
const dbModule = `
const REMOTE_KEY = ${JSON.stringify(REMOTE_KEY)};
const STORAGE_KEY = ${JSON.stringify(STORAGE_KEY)};
const state = () => window.__taskSync;
const readRemote = () => ({ rules: {}, ...JSON.parse(sessionStorage.getItem(REMOTE_KEY) || '{"tasks":[],"tray":[]}') });
const writeRemote = (value) => sessionStorage.setItem(REMOTE_KEY, JSON.stringify(value));

export function loadLocal() { try { return JSON.parse(localStorage.getItem(STORAGE_KEY) || 'null'); } catch { return null; } }
export function saveLocal(data) { localStorage.setItem(STORAGE_KEY, JSON.stringify(data)); }

export async function loadMetaFromSupabase() {
  const s = state();
  s.metaReads = (s.metaReads || 0) + 1;
  // 返すのは「読み始めた時点」の一覧。返事を遅らせると、古い一覧が遅れて届く形になる
  const rules = { ...readRemote().rules };
  if (s.holdMeta) await new Promise((resolve) => { s.heldMeta = [...(s.heldMeta || []), resolve]; });
  return { categories: [], projectRules: rules };
}

// 繰り返しの予定は1件ずつ直に書く。順番を確かめられるよう、呼ばれた順に記録する。
async function ruleWrite(entry, apply) {
  const s = state();
  s.ruleWrites = [...(s.ruleWrites || []), entry];
  if (s.holdRuleWrites) await new Promise((resolve) => { s.heldRules = [...(s.heldRules || []), resolve]; });
  if (sessionStorage.getItem('test-rule-fail') === '1') return { message: 'TypeError: Load failed' };
  const remote = readRemote();
  apply(remote.rules);
  writeRemote(remote);
  return null;
}
export async function upsertProjectRule(key, rule) {
  return ruleWrite({ op: 'upsert', key }, (rules) => { rules[key] = { ...rule }; });
}
export async function deleteProjectRule(key) {
  return ruleWrite({ op: 'delete', key }, (rules) => { delete rules[key]; });
}

export async function loadFromSupabase() {
  state().reads += 1;
  if (sessionStorage.getItem('test-read-fail') === '1') return null;
  // 返事が来ないまま（スマホを裏に回している間に通信が切れた）
  if (sessionStorage.getItem('test-read-hang') === '1') return new Promise(() => {});
  const remote = readRemote();
  return { absentColumns: [], tasks: remote.tasks.map((t) => ({ ...t })), categories: [], projectRules: { ...remote.rules }, inboxItems: remote.tray };
}

export async function saveToSupabase({ tasks, inboxItems, deletedTaskIds = [], deletedTrayIds = [] }) {
  const s = state();
  s.writes.push({ tasks: tasks.map((t) => ({ id: t.id, title: t.title, orderKey: t.orderKey ?? null })), deletedTaskIds: [...deletedTaskIds] });
  if (sessionStorage.getItem('test-write-fail') === '1') return 'tasks: TypeError: Load failed';
  if (s.holdWrites) await new Promise((resolve) => s.held.push(resolve));
  const remote = readRemote();
  const byId = new Map(remote.tasks.map((t) => [t.id, t]));
  for (const t of tasks) byId.set(t.id, { ...t });
  for (const id of deletedTaskIds) byId.delete(id);
  remote.tasks = [...byId.values()];
  const trayById = new Map(remote.tray.map((t) => [t.id, t]));
  for (const i of inboxItems) trayById.set(i.id, { ...i });
  for (const id of deletedTrayIds) trayById.delete(id);
  remote.tray = [...trayById.values()];
  writeRemote(remote);
  return null;
}

export function subscribeRealtime(handlers) {
  state().handlers = handlers;
  state().all.push(handlers);
  queueMicrotask(() => handlers.onStatusChange?.('SUBSCRIBED'));
  return () => { if (state().handlers === handlers) state().handlers = null; };
}

export async function accountInfo() { return { enabled: true, email: 'test@example.invalid', userId: 'u', ref: 'test' }; }
export function rowToTask(row) { return { ...row }; }
export function rowToTray(row) { return { ...row }; }
export function getMissingOptionalColumns() { return []; }
export function columnSupported() { return sessionStorage.getItem('test-no-order-key') !== '1'; }
export function optionalColumnsSql() { return ''; }
export function fieldsForColumns() { return []; }
export async function deleteTask() { return null; }
export async function deleteTrayItem() { return null; }
export async function upsertTaskRow(t) {
  const remote = readRemote();
  remote.tasks = [...remote.tasks.filter((x) => x.id !== t.id), { ...t }];
  writeRemote(remote);
  return null;
}
export async function upsertTrayRow() { return null; }
export async function loadSettings() { return {}; }
export async function saveSetting() { return null; }

// アウトライン側は手元だけで動かす（ここでは確かめない）
export async function loadOutlineRows() { return []; }
export async function loadOutlineRevisions() { return undefined; }
export async function saveOutlineRows() { return null; }
export async function saveOutlineRowsCas() { return { ok: true, results: [] }; }
export function outlineCasChanges() { return []; }
export async function recoverOutlineOperationResults() { return []; }
export async function clearOutlineRows() { return null; }
export function isOutlineTableMissing() { return false; }
export function outlineTableSql() { return ''; }
export function absentOutlineColumns() { return []; }
export function outlineColumnsSql() { return ''; }
export function subscribeOutline() { return () => {}; }
export function supabaseReady() { return false; }
`;

async function open(page, { local, remote, seed = true, rules = {}, categories = [] } = {}) {
  await page.route("**/*", (route) =>
    route.request().url().startsWith("http://127.0.0.1:4174/") ? route.continue() : route.abort());
  await page.route(/\/src\/lib\/db\.js(?:\?.*)?$/, (route) =>
    route.fulfill({ contentType: "application/javascript", body: dbModule }));
  await page.addInitScript(({ STORAGE_KEY, REMOTE_KEY, local, remote, seed, rules, categories }) => {
    // 再読み込みで初期値を入れ直すと、閉じて開き直す試験にならない
    if (seed && !sessionStorage.getItem("test-task-seeded")) {
      localStorage.setItem(STORAGE_KEY, JSON.stringify({ tasks: local, categories, projectRules: rules, inboxItems: [] }));
      sessionStorage.setItem(REMOTE_KEY, JSON.stringify({ tasks: remote, tray: [], rules }));
      sessionStorage.setItem("test-task-seeded", "1");
    }
    window.__taskSync = { reads: 0, writes: [], handlers: null, all: [], holdWrites: false, held: [] };
    // 読み直しの間隔（本番は20秒）。試験では待たずに確かめる。
    window.__taskspacePullGapMs = 0;
  }, { STORAGE_KEY, REMOTE_KEY, local, remote, seed, rules, categories });
  await page.goto("/sync-tests/task-fixture.html");
  await page.waitForSelector("[data-daytask]");
  // 起動の読み込みが済むまで待つ
  await expect.poll(() => page.evaluate(() => window.__taskSync.reads)).toBeGreaterThan(0);
}

const row = (page, id) => page.locator(`[data-daytask][data-task-id="${id}"]`).first();
const dayIds = (page) => page.evaluate(() =>
  [...document.querySelectorAll("[data-daytask][data-task-id]")].map((e) => e.getAttribute("data-task-id")));
const remoteTasks = (page) => page.evaluate((key) => JSON.parse(sessionStorage.getItem(key)).tasks, REMOTE_KEY);
const setRemote = (page, tasks) => page.evaluate(({ key, tasks }) => {
  const remote = JSON.parse(sessionStorage.getItem(key));
  remote.tasks = tasks;
  sessionStorage.setItem(key, JSON.stringify(remote));
}, { key: REMOTE_KEY, tasks });
const wake = (page) => page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
const push = (page, payload) => page.evaluate((payload) => window.__taskSync.handlers.onTaskChange(payload), payload);

async function rename(page, id, text) {
  await row(page, id).locator("div.cursor-pointer, div.cursor-text").first().click();
  await page.waitForSelector("textarea");
  await page.keyboard.press("ControlOrMeta+a");
  await page.keyboard.type(text);
  await page.keyboard.press("Escape");
}

test.describe("タスクの同期：取りこぼしの回収", () => {
  test("スリープ中に向こうで直されたものが、画面に戻ったときに入る", async ({ page }) => {
    const a = task("a", "前");
    await open(page, { local: [a], remote: [a] });
    await expect(row(page, "a")).toContainText("前");

    // 受け取り口が寝ていた間に、向こうで書き換わった（通知は来ない）
    await setRemote(page, [{ ...a, title: "スリープ中に直した" }]);
    await wake(page);

    await expect(row(page, "a")).toContainText("スリープ中に直した");
  });

  test("向こうで足された行は、いちばん上ではなく後ろに入る", async ({ page }) => {
    const a = task("a", "いち");
    const b = task("b", "に");
    await open(page, { local: [a, b], remote: [a, b] });
    await setRemote(page, [a, b, task("c", "あとから")]);
    await wake(page);

    await expect.poll(() => dayIds(page)).toEqual(["a", "b", "c"]);
  });

  test("向こうで消えた行は、読み直しで消える", async ({ page }) => {
    const a = task("a", "残る");
    const b = task("b", "向こうで消された");
    await open(page, { local: [a, b], remote: [a, b] });
    await setRemote(page, [a]);
    await wake(page);

    await expect(row(page, "b")).toHaveCount(0);
    await expect(row(page, "a")).toBeVisible();
  });
});

test.describe("タスクの同期：読み直しが止まらない・見える", () => {
  const syncLog = async (page) => {
    if (!(await page.locator("[data-sync-log]").isVisible())) await page.locator('button[title="Settings"]').first().click();
    return page.locator("[data-sync-log]");
  };

  test("画面に戻ったときの読み直しは、変わりが無くてもログに残る", async ({ page }) => {
    const a = task("a", "前");
    await open(page, { local: [a], remote: [a] });
    await wake(page);
    await expect(await syncLog(page)).toContainText("読み直し（画面に戻った）：変わりなし");
  });

  test("口が繋ぎ直したら読み直して、切れていた間の変更を拾う", async ({ page }) => {
    const a = task("a", "前");
    await open(page, { local: [a], remote: [a] });
    // 口が切れていた間に向こうで直された（通知は来ない）。画面には戻っていない
    await page.evaluate(() => window.__taskSync.handlers.onStatusChange("CLOSED"));
    await setRemote(page, [{ ...a, title: "切れていた間に直した" }]);
    await page.evaluate(() => window.__taskSync.handlers.onStatusChange("SUBSCRIBED"));
    await expect(row(page, "a")).toContainText("切れていた間に直した");
    await expect(await syncLog(page)).toContainText("読み直し（繋ぎ直した）：更新1");
  });

  test("戻った直後に繋ぎ直しても、間隔が明けてから読み直す（捨てない）", async ({ page }) => {
    const a = task("a", "前");
    await open(page, { local: [a], remote: [a] });
    await page.evaluate(() => { window.__taskspacePullGapMs = 1500; });
    // スマホの画面と同じ順。戻ったときに読み直し、そのあとで口が切れていたと分かり、
    // 数秒して supabase-js が自分で繋ぎ直す。
    await page.waitForTimeout(1600);
    await wake(page);
    await expect(await syncLog(page)).toContainText("読み直し（画面に戻った）：変わりなし");
    await page.evaluate(() => window.__taskSync.handlers.onStatusChange("CLOSED"));
    // 戻ったときの読み直しのあと、口が繋がるまでの間に向こうで直された
    await setRemote(page, [{ ...a, title: "繋がるまでの間に直した" }]);
    await page.evaluate(() => window.__taskSync.handlers.onStatusChange("SUBSCRIBED"));
    await page.waitForTimeout(300);
    await expect(row(page, "a")).toContainText("前");
    await expect(row(page, "a")).toContainText("繋がるまでの間に直した", { timeout: 5000 });
  });

  test("読み込みが返ってこなくても、打ち切って次の読み直しができる", async ({ page }) => {
    const a = task("a", "前");
    await open(page, { local: [a], remote: [a] });
    await page.evaluate(() => { window.__taskspacePullTimeoutMs = 300; sessionStorage.setItem("test-read-hang", "1"); });
    await wake(page);
    await expect(await syncLog(page)).toContainText("読み直しが0秒たっても返ってこないので打ち切りました（画面に戻った）");
    // 通信が戻った。次の読み直しは止まっていない
    await page.evaluate(() => sessionStorage.removeItem("test-read-hang"));
    await setRemote(page, [{ ...a, title: "あとで入った" }]);
    await wake(page);
    await expect(row(page, "a")).toContainText("あとで入った");
  });

  test("起動の読み込みが返ってこなくても、打ち切って読み直し、送り始める", async ({ page }) => {
    const a = task("a", "前");
    await page.addInitScript(() => {
      window.__taskspacePullTimeoutMs = 300;
      sessionStorage.setItem("test-read-hang", "1");
    });
    await page.route("**/*", (route) =>
      route.request().url().startsWith("http://127.0.0.1:4174/") ? route.continue() : route.abort());
    await page.route(/\/src\/lib\/db\.js(?:\?.*)?$/, (route) =>
      route.fulfill({ contentType: "application/javascript", body: dbModule }));
    await page.addInitScript(({ STORAGE_KEY, REMOTE_KEY, a }) => {
      localStorage.setItem(STORAGE_KEY, JSON.stringify({ tasks: [a], categories: [], projectRules: {}, inboxItems: [] }));
      sessionStorage.setItem(REMOTE_KEY, JSON.stringify({ tasks: [{ ...a, title: "向こうの値" }], tray: [] }));
      window.__taskSync = { reads: 0, writes: [], handlers: null, all: [], holdWrites: false, held: [] };
      window.__taskspacePullGapMs = 0;
    }, { STORAGE_KEY, REMOTE_KEY, a });
    await page.goto("/sync-tests/task-fixture.html");
    await page.waitForSelector("[data-daytask]");
    await expect(await syncLog(page)).toContainText("Supabase読込が0秒たっても返ってこないので打ち切りました");
    await page.evaluate(() => sessionStorage.removeItem("test-read-hang"));
    await wake(page);
    await expect(row(page, "a")).toContainText("向こうの値");
  });
});

test.describe("タスクの同期：置き場に重くしない", () => {
  test("分類や繰り返しの通知がまとめて来ても、読み直しは1回、タスクは読まない", async ({ page }) => {
    const a = task("a", "前");
    await open(page, { local: [a], remote: [a] });
    const reads = await page.evaluate(() => window.__taskSync.reads);
    await page.evaluate(() => {
      const h = window.__taskSync.handlers;
      for (let i = 0; i < 30; i += 1) h.onProjectRuleChange({});
      for (let i = 0; i < 10; i += 1) h.onCategoryChange({});
    });
    await expect.poll(() => page.evaluate(() => window.__taskSync.metaReads || 0), { timeout: 5000 }).toBe(1);
    expect(await page.evaluate(() => window.__taskSync.reads)).toBe(reads);
  });

  test("画面を何度も行き来しても、読み直しは間をあける", async ({ page }) => {
    const a = task("a", "前");
    await open(page, { local: [a], remote: [a] });
    await page.evaluate(() => { window.__taskspacePullGapMs = 20000; });
    const reads = await page.evaluate(() => window.__taskSync.reads);
    for (let i = 0; i < 5; i += 1) await wake(page);
    await page.waitForTimeout(300);
    expect(await page.evaluate(() => window.__taskSync.reads)).toBe(reads);
  });
});

test.describe("タスクの同期：受け取り口", () => {
  test("切れた口を作り直しても、古い口から遅れて届く知らせで止まらない", async ({ page }) => {
    const a = task("a", "前");
    await open(page, { local: [a], remote: [a] });
    // 開発時の StrictMode は口を一度作って捨てるので、数は「今いくつか」からの差で見る
    const before = await page.evaluate(() => window.__taskSync.all.length);

    // 口が切れたまま、画面に戻った → 作り直す
    await page.evaluate(() => window.__taskSync.handlers.onStatusChange("CHANNEL_ERROR"));
    await wake(page);
    await expect.poll(() => page.evaluate(() => window.__taskSync.all.length)).toBe(before + 1);

    // 古い口から、遅れて「閉じた」が届く
    await page.evaluate(() => window.__taskSync.all.at(-2).onStatusChange("CLOSED"));
    // 古い口に届いたもの（あってはならないが）は当てない
    await page.evaluate((a) => window.__taskSync.all.at(-2).onTaskChange({ eventType: "UPDATE", new: { ...a, title: "古い口" } }), a);
    await page.waitForTimeout(200);
    await expect(row(page, "a")).toContainText("前");

    // 新しい口に届いた変更は入る
    await push(page, { eventType: "UPDATE", new: { ...a, title: "新しい口で届いた" } });
    await expect(row(page, "a")).toContainText("新しい口で届いた");
    await page.locator('button[title="Settings"]').first().click();
    await expect(page.getByText("リアルタイム同期中")).toBeVisible();
  });

  test("繋ぎかけのうちに画面を行き来しても、口を作り直さない", async ({ page }) => {
    const a = task("a", "前");
    await open(page, { local: [a], remote: [a] });
    const before = await page.evaluate(() => window.__taskSync.all.length);
    await page.evaluate(() => window.__taskSync.handlers.onStatusChange("connecting"));
    await wake(page);
    await wake(page);
    await page.waitForTimeout(300);
    expect(await page.evaluate(() => window.__taskSync.all.length)).toBe(before);
  });
});

test.describe("タスクの同期：手元の書きかけを守る", () => {
  test("送信待ちの行は、読み直しで巻き戻らない", async ({ page }) => {
    const a = task("a", "前");
    await open(page, { local: [a], remote: [a] });
    // 送信の返事を止めて、書いた内容を「送信待ち」のままにする
    await page.evaluate(() => { window.__taskSync.holdWrites = true; });
    await rename(page, "a", "書きかけ");
    await expect.poll(() => page.evaluate(() => window.__taskSync.writes.length)).toBeGreaterThan(0);

    await wake(page);
    await page.waitForTimeout(300);
    await expect(row(page, "a")).toContainText("書きかけ");
  });

  test("自分の保存の折り返し（古い値）でも、続きは巻き戻らない", async ({ page }) => {
    const a = task("a", "前");
    await open(page, { local: [a], remote: [a] });
    await page.evaluate(() => { window.__taskSync.holdWrites = true; });
    await rename(page, "a", "新しい");
    // 向こうからは、まだ古い値の通知が届く
    await push(page, { eventType: "UPDATE", new: { ...a, title: "前" } });
    await page.waitForTimeout(200);
    await expect(row(page, "a")).toContainText("新しい");
  });

  test("相手の変更の通知は、その場で入る（送信待ちでない行）", async ({ page }) => {
    const a = task("a", "前");
    await open(page, { local: [a], remote: [a] });
    await push(page, { eventType: "UPDATE", new: { ...a, title: "相手が直した" } });
    await expect(row(page, "a")).toContainText("相手が直した");
  });
});

test.describe("タスクの同期：閉じても失われない", () => {
  test("送れないまま閉じた変更は、開き直したときに送られ、向こうの古い値に負けない", async ({ page }) => {
    const a = task("a", "前");
    const b = task("b", "そのまま");
    await open(page, { local: [a, b], remote: [a, b] });
    // 1回目：向こうと揃った覚えができるまで待つ
    await page.waitForTimeout(600);

    // 通信が落ちている間に書いて、そのまま閉じる
    await page.evaluate(() => sessionStorage.setItem("test-write-fail", "1"));
    await rename(page, "a", "オフラインで書いた");
    await expect.poll(() => page.evaluate(() => window.__taskSync.writes.length)).toBeGreaterThan(0);
    expect((await remoteTasks(page)).find((t) => t.id === "a").title).toBe("前");

    // 通信が戻ってから開き直す
    await page.evaluate(() => sessionStorage.removeItem("test-write-fail"));
    await page.reload();
    await page.waitForSelector("[data-daytask]");

    await expect(row(page, "a")).toContainText("オフラインで書いた");
    await expect.poll(async () => (await remoteTasks(page)).find((t) => t.id === "a").title).toBe("オフラインで書いた");
  });

  test("起動の読み込みに失敗しても、古い写しで向こうを上書きしない", async ({ page }) => {
    const a = task("a", "古い写し");
    const b = task("b", "別の行");
    await page.addInitScript(() => {
      if (!sessionStorage.getItem("test-task-seeded")) sessionStorage.setItem("test-read-fail", "1");
    });
    await open(page, { local: [a, b], remote: [{ ...a, title: "向こうの新しい値" }, b] });
    // 読めていないあいだに、別の行を書き換える。
    // 以前はここで手元の全部（古い写しの a も）を送り、向こうの新しい値を潰していた。
    await rename(page, "b", "読めないうちに書いた");
    await page.waitForTimeout(2500);
    expect(await page.evaluate(() => window.__taskSync.writes.length)).toBe(0);
    expect((await remoteTasks(page)).find((t) => t.id === "a").title).toBe("向こうの新しい値");

    // 読めるようになったら、向こうの新しい値が入る
    await page.evaluate(() => sessionStorage.removeItem("test-read-fail"));
    await wake(page);
    await expect(row(page, "a")).toContainText("向こうの新しい値");
  });
});

test.describe("タスクの同期：並び順（段 2）", () => {
  const keyed = (id, title, orderKey) => task(id, title, { orderKey });

  test("キャッシュを消した端末でも、向こうのキーの順に並ぶ（id の順にならない）", async ({ page }) => {
    // id の順（a, b, c）と、キーの順（c, a, b）をわざと違えておく
    const remote = [keyed("a", "に", "a1"), keyed("b", "さん", "a2"), keyed("c", "いち", "a0")];
    await open(page, { local: [], remote });
    await expect.poll(() => dayIds(page)).toEqual(["c", "a", "b"]);
  });

  test("相手が並べ替えたら、こちらも同じ順に並び直る", async ({ page }) => {
    const rows = [keyed("a", "いち", "a0"), keyed("b", "に", "a1"), keyed("c", "さん", "a2")];
    await open(page, { local: rows, remote: rows });
    await expect.poll(() => dayIds(page)).toEqual(["a", "b", "c"]);
    // 向こうで c を先頭へ（キーだけが変わる）
    await push(page, { eventType: "UPDATE", new: { ...rows[2], orderKey: "Zz" } });
    await expect.poll(() => dayIds(page)).toEqual(["c", "a", "b"]);
  });

  test("1行動かしたら、送るのはその1行だけ", async ({ page }) => {
    const rows = [keyed("a", "いち", "a0"), keyed("b", "に", "a1"), keyed("c", "さん", "a2")];
    await open(page, { local: rows, remote: rows });
    await page.waitForTimeout(600);
    const before = await page.evaluate(() => window.__taskSync.writes.length);

    // c を a の上の端へ落とす（7days の差し込み）
    const from = await row(page, "c").boundingBox();
    const to = await row(page, "a").boundingBox();
    await page.mouse.move(from.x + from.width / 2, from.y + from.height / 2);
    await page.mouse.down();
    await page.mouse.move(from.x + from.width / 2 + 12, from.y + from.height / 2 + 12, { steps: 4 });
    await page.mouse.move(to.x + to.width / 2, to.y + 2, { steps: 18 });
    await page.mouse.up();

    await expect.poll(() => dayIds(page)).toEqual(["c", "a", "b"]);
    await expect.poll(() => page.evaluate((n) => window.__taskSync.writes.slice(n).flatMap((w) => w.tasks.map((t) => t.id)), before))
      .toEqual(["c"]);
    const remote = await remoteTasks(page);
    const key = (id) => remote.find((t) => t.id === id).orderKey;
    expect(key("c") < key("a")).toBe(true);
    expect(key("a")).toBe("a0");
  });

  test("この端末の並びを、全端末の並びにする（最初の1回）", async ({ page }) => {
    // まだ誰もキーを持っていない。この端末では b, a の順に並んでいる
    const b = task("b", "上に見えている");
    const a = task("a", "下に見えている");
    await open(page, { local: [b, a], remote: [a, b] });
    await expect.poll(() => dayIds(page)).toEqual(["b", "a"]);

    page.on("dialog", (dialog) => dialog.accept());
    await page.locator('button[title="Settings"]').first().click();
    await page.locator("[data-order-adopt]").click();

    await expect.poll(async () => (await remoteTasks(page)).every((t) => t.orderKey)).toBe(true);
    const remote = await remoteTasks(page);
    const key = (id) => remote.find((t) => t.id === id).orderKey;
    expect(key("b") < key("a")).toBe(true);
    await expect(page.locator("[data-order-status]")).toContainText("全端末で揃えています");
  });

  test("列がまだ無いあいだは、キーを振らない（いままで通り）", async ({ page }) => {
    await page.addInitScript(() => sessionStorage.setItem("test-no-order-key", "1"));
    const rows = [task("a", "いち"), task("b", "に")];
    await open(page, { local: rows, remote: rows });
    await rename(page, "a", "直した");
    await expect.poll(() => page.evaluate(() => window.__taskSync.writes.length)).toBeGreaterThan(0);
    const sent = await page.evaluate(() => window.__taskSync.writes.flatMap((w) => w.tasks));
    expect(sent.every((t) => !t.orderKey)).toBe(true);
    await page.locator('button[title="Settings"]').first().click();
    await expect(page.locator("[data-order-status]")).toContainText("列がまだありません");
  });
});

test.describe("タスクの同期：取り消し", () => {
  test("Ctrl+Z は自分の1手だけを戻す。あいだに相手が直した行は巻き戻さず、向こうへ上書きもしない", async ({ page }) => {
    const a = task("a", "こちらの行");
    const b = task("b", "相手の行");
    await open(page, { local: [a, b], remote: [a, b] });
    await page.waitForTimeout(600);

    // こちらで a を完了にして、向こうへ届くまで待つ
    await row(page, "a").locator('button[aria-label="完了にする"]').click();
    await expect.poll(async () => (await remoteTasks(page)).find((t) => t.id === "a").status).toBe("完了");

    // そのあいだに、相手が b を直した
    const theirs = { ...b, title: "相手が直した" };
    const remote = await remoteTasks(page);
    await setRemote(page, remote.map((t) => (t.id === "b" ? theirs : t)));
    await push(page, { eventType: "UPDATE", new: theirs });
    await expect(row(page, "b")).toContainText("相手が直した");

    // 取り消すのは、こちらの「完了」だけ
    await page.keyboard.press("Control+z");
    await expect.poll(async () => (await remoteTasks(page)).find((t) => t.id === "a").status).toBe("未着手");
    await expect(row(page, "b")).toContainText("相手が直した");
    await page.waitForTimeout(500);
    expect((await remoteTasks(page)).find((t) => t.id === "b").title).toBe("相手が直した");
  });
});

// ⚙ の編集画面から足す・直す・消す。タスクのようにまとめて送らず、1件ずつ直に書く。
// 一覧は向こうが正なので、書いたあとは読み直して揃える。
test.describe("繰り返しの予定：足す・直す・消すを向こうと揃える", () => {
  const COLORS = [{ key: "WORK", label: "しごと", tone: "sky" }];
  const daily = { recurrence: "daily", recurrenceStart: "", recurrenceEnd: "" };
  const a = task("a", "ふつうのタスク");
  const remoteRules = (page) => page.evaluate((key) => JSON.parse(sessionStorage.getItem(key)).rules || {}, REMOTE_KEY);
  const setRemoteRules = (page, rules) => page.evaluate(({ key, rules }) => {
    const remote = JSON.parse(sessionStorage.getItem(key));
    remote.rules = rules;
    sessionStorage.setItem(key, JSON.stringify(remote));
  }, { key: REMOTE_KEY, rules });
  const ruleWrites = (page) => page.evaluate(() => window.__taskSync.ruleWrites || []);
  const metaReads = (page) => page.evaluate(() => window.__taskSync.metaReads || 0);
  const entry = (page, name) => page.locator(`[data-repeat-entry="${name}"]`);
  async function editor(page) {
    await page.locator('button[title="Settings"]').first().click();
    const ed = page.locator("[data-repeat-editor]");
    await expect(ed).toBeVisible();
    return ed;
  }
  async function add(ed, name) {
    await ed.locator("[data-repeat-add]").click();
    await ed.locator("[data-repeat-name]").fill(name);
    await ed.locator("[data-repeat-kind]").selectOption("daily");
    await ed.locator("[data-repeat-save]").click();
  }

  test("足すと、その1件だけが向こうへ行く（タスクの保存には混ざらない）", async ({ page }) => {
    await open(page, { local: [a], remote: [a], categories: COLORS });
    const ed = await editor(page);
    await add(ed, "朝会");

    await expect(entry(page, "朝会").first()).toBeVisible();
    await expect.poll(() => ruleWrites(page)).toEqual([{ op: "upsert", key: "WORK::朝会" }]);
    expect(await remoteRules(page)).toMatchObject({ "WORK::朝会": { recurrence: "daily" } });
    // 書いたあとに読み直しても、そのまま出ている
    await expect.poll(() => metaReads(page), { timeout: 5000 }).toBeGreaterThan(0);
    await expect(entry(page, "朝会").first()).toBeVisible();
    await expect(ed.locator('[data-repeat-rule="朝会"]')).toBeVisible();
  });

  test("送れなかったら、足す前に戻して知らせる", async ({ page }) => {
    await open(page, { local: [a], remote: [a], categories: COLORS, rules: { "WORK::もとからある": daily } });
    await page.evaluate(() => sessionStorage.setItem("test-rule-fail", "1"));
    const ed = await editor(page);
    await add(ed, "届かない予定");

    await expect(page.getByText("繰り返しの予定を保存できませんでした", { exact: false }).first()).toBeVisible();
    await expect(entry(page, "届かない予定")).toHaveCount(0);
    await expect(ed.locator('[data-repeat-rule="届かない予定"]')).toHaveCount(0);
    // もとからある分は巻き添えにしない
    await expect(ed.locator('[data-repeat-rule="もとからある"]')).toBeVisible();
    expect(Object.keys(await remoteRules(page))).toEqual(["WORK::もとからある"]);
  });

  test("消せなかったら、消す前に戻す", async ({ page }) => {
    await open(page, { local: [a], remote: [a], categories: COLORS, rules: { "WORK::もとからある": daily } });
    await page.evaluate(() => sessionStorage.setItem("test-rule-fail", "1"));
    const ed = await editor(page);
    await ed.locator('[data-repeat-rule="もとからある"]').getByTitle("消す").click();
    await ed.locator("[data-repeat-delete-confirm]").click();

    await expect(page.getByText("繰り返しの予定を保存できませんでした", { exact: false }).first()).toBeVisible();
    await expect(ed.locator('[data-repeat-rule="もとからある"]')).toBeVisible();
    await expect(entry(page, "もとからある").first()).toBeVisible();
  });

  test("名前を変えると、新しいほうを置いてから古いほうを消す", async ({ page }) => {
    await open(page, { local: [a], remote: [a], categories: COLORS, rules: { "WORK::むかしの名前": daily } });
    const ed = await editor(page);
    await ed.locator('[data-repeat-rule="むかしの名前"]').getByTitle("直す").click();
    await ed.locator("[data-repeat-name]").fill("いまの名前");
    await ed.locator("[data-repeat-save]").click();

    await expect.poll(() => ruleWrites(page)).toEqual([
      { op: "upsert", key: "WORK::いまの名前" },
      { op: "delete", key: "WORK::むかしの名前" },
    ]);
    expect(Object.keys(await remoteRules(page))).toEqual(["WORK::いまの名前"]);
    await expect(entry(page, "むかしの名前")).toHaveCount(0);
    await expect(entry(page, "いまの名前").first()).toBeVisible();
  });

  test("中身だけ直したときは、消す操作を送らない", async ({ page }) => {
    await open(page, { local: [a], remote: [a], categories: COLORS, rules: { "WORK::定例": daily } });
    const ed = await editor(page);
    await ed.locator('[data-repeat-rule="定例"]').getByTitle("直す").click();
    await ed.locator("[data-repeat-kind]").selectOption("weekdays");
    await ed.locator("[data-repeat-save]").click();

    await expect.poll(() => ruleWrites(page)).toEqual([{ op: "upsert", key: "WORK::定例" }]);
    expect(await remoteRules(page)).toMatchObject({ "WORK::定例": { recurrence: "weekdays" } });
  });

  test("最後の1件を消しても、読み直しで戻ってこない", async ({ page }) => {
    await open(page, { local: [a], remote: [a], categories: COLORS, rules: { "WORK::最後の1件": daily } });
    const ed = await editor(page);
    await ed.locator('[data-repeat-rule="最後の1件"]').getByTitle("消す").click();
    await ed.locator("[data-repeat-delete-confirm]").click();

    await expect.poll(() => ruleWrites(page)).toEqual([{ op: "delete", key: "WORK::最後の1件" }]);
    expect(await remoteRules(page)).toEqual({});
    await expect.poll(() => metaReads(page), { timeout: 5000 }).toBeGreaterThan(0);
    await expect(entry(page, "最後の1件")).toHaveCount(0);
    await expect(ed).toContainText("まだありません");
    // 開き直しても出てこない
    await page.reload();
    await page.waitForSelector("[data-daytask]");
    await expect.poll(() => page.evaluate(() => window.__taskSync.reads)).toBeGreaterThan(0);
    await expect(entry(page, "最後の1件")).toHaveCount(0);
  });

  test("別の端末で足した・全部消した、がこの端末にも出る", async ({ page }) => {
    await open(page, { local: [a], remote: [a], categories: COLORS });
    await setRemoteRules(page, { "WORK::向こうで足した": daily });
    await page.evaluate(() => window.__taskSync.handlers.onProjectRuleChange({}));
    await expect(entry(page, "向こうで足した").first()).toBeVisible({ timeout: 5000 });

    await setRemoteRules(page, {});
    await page.evaluate(() => window.__taskSync.handlers.onProjectRuleChange({}));
    await expect(entry(page, "向こうで足した")).toHaveCount(0, { timeout: 5000 });
  });

  test("送っている途中に届いた古い一覧で、足したばかりの予定が消えない", async ({ page }) => {
    await open(page, { local: [a], remote: [a], categories: COLORS });
    await page.evaluate(() => { window.__taskSync.holdRuleWrites = true; });
    const ed = await editor(page);
    await add(ed, "送信中の予定");
    await expect(entry(page, "送信中の予定").first()).toBeVisible();
    await expect.poll(() => ruleWrites(page)).toHaveLength(1);

    // まだ向こうに届いていない。そこへ通知が来て読み直すと、返ってくるのは足す前の一覧
    const before = await metaReads(page);
    await page.evaluate(() => window.__taskSync.handlers.onProjectRuleChange({}));
    await expect.poll(() => metaReads(page), { timeout: 5000 }).toBeGreaterThan(before);
    await expect(entry(page, "送信中の予定").first()).toBeVisible();

    // 届いたあとの読み直しでも、そのまま
    const afterStale = await metaReads(page);
    await page.evaluate(() => {
      window.__taskSync.holdRuleWrites = false;
      (window.__taskSync.heldRules || []).forEach((resolve) => resolve());
    });
    await expect.poll(() => metaReads(page), { timeout: 5000 }).toBeGreaterThan(afterStale);
    await expect(entry(page, "送信中の予定").first()).toBeVisible();
    expect(Object.keys(await remoteRules(page))).toEqual(["WORK::送信中の予定"]);
  });

  test("読み始めたあとに足した予定は、遅れて返ってきた古い一覧で消えない", async ({ page }) => {
    await open(page, { local: [a], remote: [a], categories: COLORS });
    const ed = await editor(page);
    // 読み直しが始まり（この時点の一覧は空）、返事が遅れている
    await page.evaluate(() => {
      window.__taskSync.holdMeta = true;
      window.__taskSync.handlers.onProjectRuleChange({});
    });
    await expect.poll(() => metaReads(page), { timeout: 5000 }).toBe(1);

    // そのあいだに足す。こちらはすぐ向こうへ届く
    await add(ed, "あとから足した");
    await expect.poll(async () => Object.keys(await remoteRules(page))).toEqual(["WORK::あとから足した"]);
    await expect(entry(page, "あとから足した").first()).toBeVisible();

    // 遅れていた返事（足す前の空の一覧）が届く。これで消えてはいけない
    await page.evaluate(() => {
      const held = window.__taskSync.heldMeta || [];
      window.__taskSync.heldMeta = [];
      held.forEach((resolve) => resolve());
    });
    await page.waitForTimeout(300);
    await expect(entry(page, "あとから足した").first()).toBeVisible();
    await expect(ed.locator('[data-repeat-rule="あとから足した"]')).toBeVisible();

    // 足したあとに読み始めた分は、ふつうに当たる
    await page.evaluate(() => {
      window.__taskSync.holdMeta = false;
      (window.__taskSync.heldMeta || []).forEach((resolve) => resolve());
    });
    await expect.poll(() => metaReads(page), { timeout: 5000 }).toBeGreaterThan(1);
    await expect(entry(page, "あとから足した").first()).toBeVisible();
  });
});
