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

// --- 差分読みの偽物 ---
// 向こうの中身（sessionStorage）は、試験が直に書き換える。読むたびに、前に見た姿と比べて
// 変わった行に通し番号を振り、消えた行を記録する（本物はサーバーのトリガーがやる）。
const FEED_KEY = REMOTE_KEY + '-feed';
function feed() {
  const remote = readRemote();
  const f = JSON.parse(sessionStorage.getItem(FEED_KEY) || '{"seq":0,"tasks":{},"tray":{},"deleted":[]}');
  for (const [table, rows] of [['tasks', remote.tasks], ['tray', remote.tray]]) {
    const seen = new Set();
    for (const row of rows) {
      seen.add(row.id);
      const text = JSON.stringify(row);
      const known = f[table][row.id];
      if (!known || known.text !== text) f[table][row.id] = { text, sync_id: ++f.seq };
    }
    for (const id of Object.keys(f[table])) {
      if (seen.has(id)) continue;
      delete f[table][id];
      f.deleted.push({ table: table === 'tasks' ? 'tasks' : 'tray_items', id, sync_id: ++f.seq });
    }
  }
  sessionStorage.setItem(FEED_KEY, JSON.stringify(f));
  return { f, remote };
}
function pageFrom(f, remote, cursor, limit) {
  const pick = (table, rows) => rows
    .map((row) => ({ sync_id: f[table][row.id].sync_id, tbl: table, body: { ...row, sync_id: f[table][row.id].sync_id, deleted_at: null } }))
    .filter((x) => x.sync_id > cursor);
  const gone = f.deleted.filter((d) => d.sync_id > cursor).map((d) => ({ sync_id: d.sync_id, tbl: 'deleted', body: { ...d } }));
  const page = [...pick('tasks', remote.tasks), ...pick('tray', remote.tray), ...gone].sort((x, y) => x.sync_id - y.sync_id).slice(0, limit);
  return {
    tasks: page.filter((x) => x.tbl === 'tasks').map((x) => x.body),
    tray: page.filter((x) => x.tbl === 'tray').map((x) => x.body),
    deleted: page.filter((x) => x.tbl === 'deleted').map((x) => x.body),
    next_cursor: page.length ? page[page.length - 1].sync_id : cursor,
    has_more: page.length >= limit,
    head: f.seq,
    min_client: 0,
  };
}
export async function pullChanges(cursor = 0) {
  const s = state();
  s.reads += 1;
  s.cursors = [...(s.cursors || []), cursor];
  if (sessionStorage.getItem('test-no-rpc') === '1') return { missing: true, error: { code: 'PGRST202' } };
  if (sessionStorage.getItem('test-read-fail') === '1') return { error: { message: 'TypeError: Load failed' } };
  // 返事が来ないまま（スマホを裏に回している間に通信が切れた）
  if (sessionStorage.getItem('test-read-hang') === '1') return new Promise(() => {});
  const { f, remote } = feed();
  const limit = Number(sessionStorage.getItem('test-page-size')) || 1000;
  const pages = [];
  let at = cursor;
  for (let i = 0; i < 500; i += 1) {
    const page = pageFrom(f, remote, at, limit);
    pages.push(page);
    if (!page.has_more) break;
    at = page.next_cursor;
  }
  // 返事を遅らせる（返るのは、読み始めた時点の姿）
  if (s.holdReads) await new Promise((resolve) => { s.heldReads = [...(s.heldReads || []), resolve]; });
  // 置き場に無い列（本物は、届いた行のキーから見つける）。タスクの行が届かなければ分からない
  const absent = JSON.parse(sessionStorage.getItem('test-absent') || '[]');
  return { pages, absentColumns: pages.some((p) => p.tasks.length) ? absent : null };
}
export async function syncDigest() {
  const s = state();
  s.digests = (s.digests || 0) + 1;
  if (sessionStorage.getItem('test-no-rpc') === '1') return { missing: true };
  const { f } = feed();
  const side = async (table) => {
    const pairs = Object.entries(f[table]).map(([id, v]) => [id, v.sync_id]).sort((x, y) => (x[0] < y[0] ? -1 : 1));
    const bytes = new TextEncoder().encode(pairs.map(([id, n]) => id + ':' + n).join(','));
    const out = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
    return { count: pairs.length, hash: Array.from(out, (b) => b.toString(16).padStart(2, '0')).join('') };
  };
  return { digest: { head: f.seq, tasks: await side('tasks'), tray: await side('tray') } };
}

// 差分読みの関数が無いとき（SQL を流す前）に使う、全件読み。
export async function loadFromSupabase() {
  state().reads += 1;
  state().legacyReads = (state().legacyReads || 0) + 1;
  if (sessionStorage.getItem('test-read-fail') === '1') return null;
  // 返事が来ないまま（スマホを裏に回している間に通信が切れた）
  if (sessionStorage.getItem('test-read-hang') === '1') return new Promise(() => {});
  const remote = readRemote();
  return { absentColumns: [], tasks: remote.tasks.map((t) => ({ ...t })), categories: [], projectRules: { ...remote.rules }, inboxItems: remote.tray };
}

export async function saveToSupabase({ tasks, deletedTaskIds = [] }) {
  const s = state();
  s.writes.push({ tasks: tasks.map((t) => ({ id: t.id, title: t.title, orderKey: t.orderKey ?? null })), deletedTaskIds: [...deletedTaskIds] });
  if (sessionStorage.getItem('test-write-fail') === '1') return 'tasks: TypeError: Load failed';
  if (s.holdWrites) await new Promise((resolve) => s.held.push(resolve));
  const remote = readRemote();
  const byId = new Map(remote.tasks.map((t) => [t.id, t]));
  for (const t of tasks) byId.set(t.id, { ...t });
  for (const id of deletedTaskIds) byId.delete(id);
  remote.tasks = [...byId.values()];
  writeRemote(remote);
  return null;
}

// TRAY の下書きを向こうから消す。消した時点で、同じ id のタスクが向こうにあったかも記録する。
export async function deleteTrayRows(ids) {
  const s = state();
  const remote = readRemote();
  const have = new Set(remote.tasks.map((t) => t.id));
  s.trayDeletes = [...(s.trayDeletes || []), { ids: [...ids], tasksThere: ids.filter((id) => have.has(id)) }];
  if (sessionStorage.getItem('test-tray-delete-fail') === '1') return 'TypeError: Load failed';
  const drop = new Set(ids);
  remote.tray = remote.tray.filter((item) => !drop.has(item.id));
  writeRemote(remote);
  return null;
}
export const serverSyncOn = true;

export function subscribeRealtime(handlers) {
  state().handlers = handlers;
  state().all.push(handlers);
  queueMicrotask(() => handlers.onStatusChange?.('SUBSCRIBED'));
  return () => { if (state().handlers === handlers) state().handlers = null; };
}

export async function accountInfo() { return { enabled: true, email: 'test@example.invalid', userId: 'u', ref: 'test' }; }
// 本物は列の名前を直す。ここでは、サーバーが付けた番号と印だけを外す。
export function rowToTask(row) { const { sync_id, deleted_at, ...rest } = row; return rest; }
export function getMissingOptionalColumns() { return []; }
export function columnSupported() { return sessionStorage.getItem('test-no-order-key') !== '1'; }
export function optionalColumnsSql() { return ''; }
export function fieldsForColumns(cols) { return [...(cols || [])]; }
export async function deleteTask() { return null; }
export async function upsertTaskRow(t) {
  const remote = readRemote();
  remote.tasks = [...remote.tasks.filter((x) => x.id !== t.id), { ...t }];
  writeRemote(remote);
  return null;
}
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

async function open(page, { local, remote, seed = true, rules = {}, categories = [], tray = [] } = {}) {
  await page.route("**/*", (route) =>
    route.request().url().startsWith("http://127.0.0.1:4174/") ? route.continue() : route.abort());
  await page.route(/\/src\/lib\/db\.js(?:\?.*)?$/, (route) =>
    route.fulfill({ contentType: "application/javascript", body: dbModule }));
  await page.addInitScript(({ STORAGE_KEY, REMOTE_KEY, local, remote, seed, rules, categories, tray }) => {
    // 再読み込みで初期値を入れ直すと、閉じて開き直す試験にならない
    if (seed && !sessionStorage.getItem("test-task-seeded")) {
      localStorage.setItem(STORAGE_KEY, JSON.stringify({ tasks: local, categories, projectRules: rules }));
      sessionStorage.setItem(REMOTE_KEY, JSON.stringify({ tasks: remote, tray, rules }));
      sessionStorage.setItem("test-task-seeded", "1");
    }
    window.__taskSync = { reads: 0, writes: [], handlers: null, all: [], holdWrites: false, held: [] };
    // 読み直しの間隔（本番は20秒）。試験では待たずに確かめる。
    window.__taskspacePullGapMs = 0;
  }, { STORAGE_KEY, REMOTE_KEY, local, remote, seed, rules, categories, tray });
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
// ほかの端末が書いた：向こうの中身を書き換えてから、通知（合図）を届ける。
// 通知で届いた行そのものは当てない作りなので、向こうに入っていない行は画面に出ない。
const push = (page, payload) => page.evaluate(({ key, payload }) => {
  const remote = JSON.parse(sessionStorage.getItem(key));
  if (payload.eventType === "DELETE") remote.tasks = remote.tasks.filter((t) => t.id !== payload.old.id);
  else if (remote.tasks.some((t) => t.id === payload.new.id)) remote.tasks = remote.tasks.map((t) => (t.id === payload.new.id ? payload.new : t));
  else remote.tasks.push(payload.new);
  sessionStorage.setItem(key, JSON.stringify(remote));
  window.__taskSync.handlers.onTaskChange(payload);
}, { key: REMOTE_KEY, payload });
// 合図だけ（向こうは書き換えない）
const nudge = (page) => page.evaluate(() => window.__taskSync.handlers.onTaskChange({ eventType: "UPDATE", new: {} }));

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
      localStorage.setItem(STORAGE_KEY, JSON.stringify({ tasks: [a], categories: [], projectRules: {} }));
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
    // 起動のときに1回読んでいる
    await expect.poll(() => page.evaluate(() => window.__taskSync.metaReads || 0)).toBeGreaterThan(0);
    const [reads, metaReads] = await page.evaluate(() => [window.__taskSync.reads, window.__taskSync.metaReads]);
    await page.evaluate(() => {
      const h = window.__taskSync.handlers;
      for (let i = 0; i < 30; i += 1) h.onProjectRuleChange({});
      for (let i = 0; i < 10; i += 1) h.onCategoryChange({});
    });
    await expect.poll(() => page.evaluate(() => window.__taskSync.metaReads || 0), { timeout: 5000 }).toBe(metaReads + 1);
    await page.waitForTimeout(1800);
    expect(await page.evaluate(() => [window.__taskSync.reads, window.__taskSync.metaReads])).toEqual([reads, metaReads + 1]);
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
    await push(page, { eventType: "UPDATE", new: { ...a, title: "前の前" } });
    await page.waitForTimeout(700);
    await expect(row(page, "a")).toContainText("新しい");
  });

  test("相手の変更の通知は、その場で入る（送信待ちでない行）", async ({ page }) => {
    const a = task("a", "前");
    await open(page, { local: [a], remote: [a] });
    await push(page, { eventType: "UPDATE", new: { ...a, title: "相手が直した" } });
    await expect(row(page, "a")).toContainText("相手が直した");
  });
});

// 段 2：全件を読むかわりに、前回の続き（サーバーの通し番号の先）だけを読む。
test.describe("タスクの同期：差分読み（段 2）", () => {
  // 写し（IndexedDB）とカーソルは、当てたあと1秒ほどで書かれる
  const STORE_SETTLE = 1500;
  const openLog = async (page) => {
    if (!(await page.locator("[data-sync-log]").isVisible())) await page.locator('button[title="Settings"]').first().click();
    return page.locator("[data-sync-log]");
  };
  const reopen = async (page) => {
    await page.reload();
    await page.waitForSelector("[data-daytask]");
    await expect.poll(() => page.evaluate(() => window.__taskSync.reads)).toBeGreaterThan(0);
  };
  const cursors = (page) => page.evaluate(() => window.__taskSync.cursors || []);

  test("開き直したときは、前回の続きだけを読む（全件を読み直さない）", async ({ page }) => {
    const rows = [task("a", "A"), task("b", "B"), task("c", "C")];
    await open(page, { local: rows, remote: rows });
    expect((await cursors(page))[0]).toBe(0); // 初めては全件
    await page.waitForTimeout(STORE_SETTLE);

    // 閉じている間に、向こうで1行だけ直された
    await setRemote(page, [rows[0], { ...rows[1], title: "閉じている間に直した" }, rows[2]]);
    await reopen(page);
    await expect(row(page, "b")).toContainText("閉じている間に直した");
    expect((await cursors(page))[0]).toBeGreaterThan(0);
    await expect(await openLog(page)).toContainText("前回の続き 1件");
    // そのあとの読み直しも、続きから
    await wake(page);
    await expect.poll(async () => (await cursors(page)).length).toBeGreaterThan(1);
    expect((await cursors(page)).every((c) => c > 0)).toBe(true);
  });

  test("閉じている間に向こうで消えた行は、続きだけの読み直しでも消える", async ({ page }) => {
    const rows = [task("a", "A"), task("b", "B"), task("c", "C")];
    await open(page, { local: rows, remote: rows });
    await page.waitForTimeout(STORE_SETTLE);
    await setRemote(page, [rows[0], rows[2]]);
    await reopen(page);
    await expect(row(page, "b")).toHaveCount(0);
    await expect(row(page, "a")).toHaveCount(1);
    expect((await cursors(page))[0]).toBeGreaterThan(0);
  });

  test("通知は合図だけ。届いた行そのものは当てず、向こうを読みにいく", async ({ page }) => {
    const a = task("a", "前");
    await open(page, { local: [a], remote: [a] });
    await setRemote(page, [{ ...a, title: "向こうの中身" }]);
    await page.evaluate((a) => window.__taskSync.handlers.onTaskChange({ eventType: "UPDATE", new: { ...a, title: "通知の中身" } }), a);
    await expect(row(page, "a")).toContainText("向こうの中身");
  });

  test("通知が続けて来ても、読みにいくのは1回にまとめる", async ({ page }) => {
    const a = task("a", "前");
    await open(page, { local: [a], remote: [a] });
    await page.waitForTimeout(600);
    const reads = await page.evaluate(() => window.__taskSync.reads);
    await page.evaluate(() => {
      for (let i = 0; i < 30; i += 1) window.__taskSync.handlers.onTaskChange({ eventType: "UPDATE", new: {} });
    });
    await page.waitForTimeout(1200);
    expect(await page.evaluate(() => window.__taskSync.reads)).toBe(reads + 1);
  });

  test("読んでいる間に保存が済んだら、その返事は当てない（保存の前の姿で巻き戻さない）", async ({ page }) => {
    const a = task("a", "前");
    await open(page, { local: [a], remote: [a] });
    await page.waitForTimeout(600);
    // 別の端末が直した。その読み直しの返事が、遅れている
    await setRemote(page, [{ ...a, title: "相手の古い値" }]);
    await page.evaluate(() => { window.__taskSync.holdReads = true; });
    await wake(page);
    await expect.poll(() => page.evaluate(() => (window.__taskSync.heldReads || []).length)).toBe(1);
    // そのあいだに、こちらで直して送り終えた
    await rename(page, "a", "自分の新しい値");
    await expect.poll(async () => (await remoteTasks(page))[0].title, { timeout: 8000 }).toBe("自分の新しい値");
    await page.waitForTimeout(400);
    // 遅れていた返事が届く（中身は、保存の前の姿）。次の読み直しは、まだ返さない
    await page.evaluate(() => window.__taskSync.heldReads.shift()());
    await page.waitForTimeout(500);
    await expect(row(page, "a")).toContainText("自分の新しい値");
    // 読み直しが返るようになっても、そのまま
    await page.evaluate(() => { window.__taskSync.holdReads = false; (window.__taskSync.heldReads || []).splice(0).forEach((go) => go()); });
    await wake(page);
    await page.waitForTimeout(500);
    await expect(row(page, "a")).toContainText("自分の新しい値");
    expect((await remoteTasks(page))[0].title).toBe("自分の新しい値");
  });

  test("何ページかに分かれて届いても、全部当たる", async ({ page }) => {
    const rows = Array.from({ length: 7 }, (_, i) => task(`r${i}`, `行${i}`));
    await page.addInitScript(() => sessionStorage.setItem("test-page-size", "2"));
    await open(page, { local: [rows[0]], remote: rows });
    await expect.poll(async () => (await dayIds(page)).length).toBe(7);
    await page.waitForTimeout(400);
    await setRemote(page, rows.map((r, i) => (i < 5 ? { ...r, title: `直した${i}` } : r)));
    await wake(page);
    for (let i = 0; i < 5; i += 1) await expect(row(page, `r${i}`)).toContainText(`直した${i}`);
    await expect(row(page, "r6")).toContainText("行6");
  });

  test("向こうに差分読みの関数が無いときは、全件読みで動く", async ({ page }) => {
    const a = task("a", "前");
    await page.addInitScript(() => sessionStorage.setItem("test-no-rpc", "1"));
    await open(page, { local: [a], remote: [{ ...a, title: "向こうの値" }] });
    await expect(row(page, "a")).toContainText("向こうの値");
    await expect(await openLog(page)).toContainText("差分読みの関数がありません");
    await setRemote(page, [{ ...a, title: "あとで直した" }]);
    await wake(page);
    await expect(row(page, "a")).toContainText("あとで直した");
    // 関数が無いと分かったあとは、差分読みを呼ばない
    expect((await cursors(page)).length).toBe(1);
    expect(await page.evaluate(() => window.__taskSync.legacyReads)).toBeGreaterThan(1);
  });

  test("向こうの列の有無が変わったら、全件を読み直して当て方を合わせる（繰り返さない）", async ({ page }) => {
    const a = task("a", "前");
    const b = task("b", "B");
    await open(page, { local: [a, b], remote: [a, b] });
    await page.waitForTimeout(600);
    const fulls = async () => (await cursors(page)).filter((c) => c === 0).length;
    expect(await fulls()).toBe(1);
    // 置き場から列が1つ外れた（または、この版が新しく使い始めた列がまだ無い）
    await page.evaluate(() => sessionStorage.setItem("test-absent", '["row_key"]'));
    await setRemote(page, [{ ...a, title: "直した1" }, b]);
    await wake(page);
    await expect(row(page, "a")).toContainText("直した1");
    await expect(await openLog(page)).toContainText("向こうの列がこの端末の覚えと違うので、全件を読み直します");
    expect(await fulls()).toBe(2);
    // そのあとは、また続きだけ
    await setRemote(page, [{ ...a, title: "直した2" }, b]);
    await wake(page);
    await expect(row(page, "a")).toContainText("直した2");
    expect(await fulls()).toBe(2);
  });

  test("送信待ちの行に届いた変更は、送らずに元へ戻したときに入る（取りこぼさない）", async ({ page }) => {
    const a = task("a", "前");
    // 照合（開いて数秒後）でも直るが、ここでは読み直しだけで入ることを確かめる
    await page.addInitScript(() => { window.__taskspaceVerifyMs = 600000; });
    await open(page, { local: [a], remote: [a] });
    await page.waitForTimeout(600);
    await page.evaluate(() => sessionStorage.setItem("test-write-fail", "1"));
    await rename(page, "a", "書きかけ");
    // 書きかけのあいだに、別の端末が同じ行を直した
    await push(page, { eventType: "UPDATE", new: { ...a, title: "相手が直した" } });
    await page.waitForTimeout(700);
    await expect(row(page, "a")).toContainText("書きかけ");
    // 送らずに、元の文字へ戻した（送信待ちではなくなる）
    await rename(page, "a", "前");
    await wake(page);
    await expect(row(page, "a")).toContainText("相手が直した");
    expect((await remoteTasks(page))[0].title).toBe("相手が直した");
  });

  test("消したあと取り消しで戻した行は、向こうにも戻り、そのまま残る", async ({ page }) => {
    const a = task("a", "消して戻す行");
    const b = task("b", "ほかの行");
    await open(page, { local: [a, b], remote: [a, b] });
    await page.waitForTimeout(600);
    await row(page, "a").hover();
    await row(page, "a").locator("span[data-block-grip]").click();
    await page.locator("[data-block-menu]").getByText("削除", { exact: true }).click();
    await expect.poll(async () => (await remoteTasks(page)).map((t) => t.id), { timeout: 8000 }).toEqual(["b"]);

    await page.keyboard.press("Control+z");
    await expect(row(page, "a")).toHaveCount(1);
    await expect.poll(async () => (await remoteTasks(page)).map((t) => t.id).sort(), { timeout: 8000 }).toEqual(["a", "b"]);
    // 何度保存・読み直しをしても、消し直さない
    await rename(page, "b", "ほかの行を直した");
    await expect.poll(async () => (await remoteTasks(page)).find((t) => t.id === "b").title, { timeout: 8000 }).toBe("ほかの行を直した");
    await wake(page);
    await page.waitForTimeout(600);
    await expect(row(page, "a")).toHaveCount(1);
    expect((await remoteTasks(page)).map((t) => t.id).sort()).toEqual(["a", "b"]);
  });

  test("照合：行が黙って消えていた（消した記録が無い）ときは、気づいて全件を読み直す", async ({ page }) => {
    const rows = Array.from({ length: 6 }, (_, i) => task(`r${i}`, `行${i}`));
    await page.addInitScript(() => { window.__taskspaceVerifyMs = 300; });
    await open(page, { local: rows, remote: rows });
    await expect(await openLog(page)).toContainText("照合：向こうと一致（task 6件）");
    await page.waitForTimeout(STORE_SETTLE);
    // SQL エディタで直に消した、など。通し番号の列には何も残らない
    await page.evaluate((key) => {
      const remote = JSON.parse(sessionStorage.getItem(key));
      remote.tasks = remote.tasks.filter((t) => t.id !== "r3");
      sessionStorage.setItem(key, JSON.stringify(remote));
      const feed = JSON.parse(sessionStorage.getItem(`${key}-feed`));
      delete feed.tasks.r3;
      sessionStorage.setItem(`${key}-feed`, JSON.stringify(feed));
    }, REMOTE_KEY);
    await wake(page);
    await page.waitForTimeout(500);
    await expect(row(page, "r3")).toHaveCount(1); // 続きには出てこない

    await reopen(page);
    await expect(await openLog(page)).toContainText("写しが向こうと違っていました");
    await expect(row(page, "r3")).toHaveCount(0);
    await expect(row(page, "r2")).toHaveCount(1);
  });

  test("照合：手元だけがずれていたら、写しから直す（通信は増やさない）", async ({ page }) => {
    const rows = [task("a", "A"), task("b", "B"), task("c", "C")];
    await page.addInitScript(() => { window.__taskspaceVerifyMs = 300; });
    await open(page, { local: rows, remote: rows });
    await page.waitForTimeout(STORE_SETTLE);
    // 手元の保存から、1行だけ抜け落ちた
    await page.evaluate((key) => {
      const state = JSON.parse(localStorage.getItem(key));
      state.tasks = state.tasks.filter((t) => t.id !== "c");
      localStorage.setItem(key, JSON.stringify(state));
    }, STORAGE_KEY);
    await reopen(page);
    await expect(row(page, "c")).toHaveCount(1);
    await expect(await openLog(page)).toContainText("照合：手元のずれを直しました");
    // 全件は読んでいない
    expect((await cursors(page)).every((c) => c > 0)).toBe(true);
    // 抜けていた行を「この端末で足した行」として送り直さない
    await page.waitForTimeout(2000);
    expect(await page.evaluate(() => window.__taskSync.writes.flatMap((w) => w.tasks.map((t) => t.id)))).toEqual([]);
  });

  test("写しを残せない端末（IndexedDB が使えない）でも、開くたびに全件を読んで動く", async ({ page }) => {
    const a = task("a", "前");
    await page.addInitScript(() => {
      const real = indexedDB.open.bind(indexedDB);
      indexedDB.open = (name, ...rest) => {
        if (name !== "taskspace-sync") return real(name, ...rest);
        throw new DOMException("使えません", "SecurityError");
      };
    });
    await open(page, { local: [a], remote: [a] });
    await page.waitForTimeout(STORE_SETTLE);
    await setRemote(page, [{ ...a, title: "閉じている間に直した" }]);
    await reopen(page);
    await expect(row(page, "a")).toContainText("閉じている間に直した");
    expect((await cursors(page))[0]).toBe(0);
    await expect(await openLog(page)).toContainText("この端末に写しを残せません");
  });
});

// TRAY の下書き（tray_items）の仕組みは外した。向こうに残っている行は、同じ id のふつうのタスクに変え、
// そのタスクが向こうに着いてから、もとの行を消す。
test.describe("タスクの同期：TRAY の下書きを片づける", () => {
  const STORE_SETTLE = 1500;
  const draft = (id, title, sortOrder = 0) => ({ id, title, source: "Local Tray", createdAt: today(), sortOrder });
  const openLog = async (page) => {
    if (!(await page.locator("[data-sync-log]").isVisible())) await page.locator('button[title="Settings"]').first().click();
    return page.locator("[data-sync-log]");
  };
  const reopen = async (page) => {
    await page.reload();
    await page.waitForSelector("[data-daytask]");
    await expect.poll(() => page.evaluate(() => window.__taskSync.reads)).toBeGreaterThan(0);
  };
  const cursors = (page) => page.evaluate(() => window.__taskSync.cursors || []);
  const localTasks = async (page) => (await page.evaluate((key) => JSON.parse(localStorage.getItem(key)), STORAGE_KEY)).tasks || [];
  const remoteTray = (page) => page.evaluate((key) => JSON.parse(sessionStorage.getItem(key)).tray, REMOTE_KEY);
  const setRemoteTray = (page, tray) => page.evaluate(({ key, tray }) => {
    const remote = JSON.parse(sessionStorage.getItem(key));
    remote.tray = tray;
    sessionStorage.setItem(key, JSON.stringify(remote));
  }, { key: REMOTE_KEY, tray });
  const trayDeletes = (page) => page.evaluate(() => window.__taskSync.trayDeletes || []);
  const pick = (list, id) => list.find((t) => t.id === id);

  test("向こうに残っている下書きは、同じ id のタスクになり、タスクが向こうに着いてから下書きが消える", async ({ page }) => {
    const a = task("a", "A");
    await open(page, { local: [a], remote: [a], tray: [draft("d1", "下書き1"), draft("d2", "下書き2", 1)] });
    await expect.poll(async () => (await remoteTasks(page)).map((t) => t.id).sort(), { timeout: 8000 }).toEqual(["a", "d1", "d2"]);
    await expect.poll(() => remoteTray(page), { timeout: 8000 }).toEqual([]);
    const made = pick(await remoteTasks(page), "d1");
    expect(made.title).toBe("下書き1");
    // どこにも置いていないタスク（TRAY に出る）
    expect([made.scheduledDate, made.thisWeek, made.today, made.parentId, made.pageId]).toEqual(["", false, false, null, null]);
    await expect(page.locator('[data-task-id="d1"]').first()).toContainText("下書き1");
    // 下書きを消したのは、タスクが向こうに入ったあと
    const deletes = await trayDeletes(page);
    expect(deletes.length).toBeGreaterThan(0);
    for (const d of deletes) expect(d.tasksThere).toEqual(d.ids);
    const log = await openLog(page);
    await expect(log).toContainText("TRAY の下書き 2件を、ふつうのタスクに変えました");
    await expect(log).toContainText("TRAY の下書き 2件を片づけました");

    // 開き直しても、増えない・送り直さない
    await page.waitForTimeout(STORE_SETTLE);
    await reopen(page);
    await page.waitForTimeout(2500);
    expect((await localTasks(page)).map((t) => t.id).sort()).toEqual(["a", "d1", "d2"]);
    expect(await page.evaluate(() => window.__taskSync.writes.flatMap((w) => [...w.tasks.map((t) => t.id), ...w.deletedTaskIds]))).toEqual([]);
    expect(await trayDeletes(page)).toEqual([]);
  });

  test("変えたタスクを送れないあいだは、下書きを消さない", async ({ page }) => {
    const a = task("a", "A");
    await page.addInitScript(() => { if (!sessionStorage.getItem("test-task-seeded")) sessionStorage.setItem("test-write-fail", "1"); });
    await open(page, { local: [a], remote: [a], tray: [draft("d1", "下書き1")] });
    await expect.poll(async () => (await localTasks(page)).map((t) => t.id).sort()).toEqual(["a", "d1"]);
    await page.waitForTimeout(2500);
    expect((await remoteTray(page)).map((i) => i.id)).toEqual(["d1"]);
    expect(await trayDeletes(page)).toEqual([]);

    await page.evaluate(() => sessionStorage.removeItem("test-write-fail"));
    await expect.poll(async () => (await remoteTasks(page)).map((t) => t.id).sort(), { timeout: 25000 }).toEqual(["a", "d1"]);
    await expect.poll(() => remoteTray(page), { timeout: 8000 }).toEqual([]);
  });

  test("ほかの端末がもう変えて直していたら、そちらを採る（作り直さない・上書きしない）", async ({ page }) => {
    const a = task("a", "A");
    const done = { ...task("d1", "ほかの端末で直した題"), scheduledDate: today() };
    await open(page, { local: [a], remote: [a, done], tray: [draft("d1", "もとの題")] });
    await expect.poll(() => remoteTray(page), { timeout: 8000 }).toEqual([]);
    await expect(row(page, "d1")).toContainText("ほかの端末で直した題");
    await page.waitForTimeout(2500);
    expect(pick(await remoteTasks(page), "d1").title).toBe("ほかの端末で直した題");
    expect(await page.evaluate(() => window.__taskSync.writes.flatMap((w) => w.tasks.map((t) => t.id)))).toEqual([]);
  });

  test("続きから開いた端末（全件を読まない）でも、写しに残っている下書きを変える", async ({ page }) => {
    const a = task("a", "A");
    // 1回目：送れないまま閉じる。写しには下書きが残り、手元のタスクは無かったことにする（＝まだ変えていない端末）
    await page.addInitScript(() => {
      // 照合でも拾い直すので、ここでは止めておく（開いた直後の読み直しだけで変わることを見る）
      window.__taskspaceVerifyMs = 600000;
      if (!sessionStorage.getItem("test-task-seeded")) sessionStorage.setItem("test-write-fail", "1");
    });
    await open(page, { local: [a], remote: [a], tray: [draft("d1", "下書き1")] });
    await expect.poll(async () => (await localTasks(page)).map((t) => t.id).sort()).toEqual(["a", "d1"]);
    await page.waitForTimeout(STORE_SETTLE);
    await page.evaluate((key) => {
      const state = JSON.parse(localStorage.getItem(key));
      state.tasks = state.tasks.filter((t) => t.id !== "d1");
      localStorage.setItem(key, JSON.stringify(state));
      sessionStorage.removeItem("test-write-fail");
    }, STORAGE_KEY);
    await reopen(page);
    expect((await cursors(page))[0]).toBeGreaterThan(0);
    await expect.poll(async () => (await remoteTasks(page)).map((t) => t.id).sort(), { timeout: 8000 }).toEqual(["a", "d1"]);
    await expect.poll(() => remoteTray(page), { timeout: 8000 }).toEqual([]);
    expect(pick(await remoteTasks(page), "d1").title).toBe("下書き1");
  });

  test("変えたタスクを送る前に消したら、作り直さずに下書きも片づける", async ({ page }) => {
    const a = task("a", "A");
    await page.addInitScript(() => { if (!sessionStorage.getItem("test-task-seeded")) sessionStorage.setItem("test-write-fail", "1"); });
    await open(page, { local: [a], remote: [a], tray: [draft("d1", "すぐ消す下書き")] });
    const made = page.locator('[data-task-id="d1"]').first();
    await expect(made).toContainText("すぐ消す下書き");
    await made.hover();
    await made.locator("span[data-block-grip]").click();
    await page.locator("[data-block-menu]").getByText("削除", { exact: true }).click();
    await expect(page.locator('[data-task-id="d1"]')).toHaveCount(0);

    await page.evaluate(() => sessionStorage.removeItem("test-write-fail"));
    await expect.poll(() => remoteTray(page), { timeout: 25000 }).toEqual([]);
    // 読み直しても、開き直しても、戻ってこない
    await wake(page);
    await page.waitForTimeout(STORE_SETTLE);
    await reopen(page);
    await page.waitForTimeout(2500);
    expect((await localTasks(page)).map((t) => t.id)).toEqual(["a"]);
    expect((await remoteTasks(page)).map((t) => t.id)).toEqual(["a"]);
  });

  test("向こうを読める前に消したタスクも、全件を読んだあとで作り直さない", async ({ page }) => {
    const a = task("a", "A");
    // 写しを残せない端末（開くたびに全件を読む）。全件読みは、向こうに無い行の「消した印」をその場で片づける
    await page.addInitScript(() => {
      const real = indexedDB.open.bind(indexedDB);
      indexedDB.open = (name, ...rest) => {
        if (name !== "taskspace-sync") return real(name, ...rest);
        throw new DOMException("使えません", "SecurityError");
      };
      if (!sessionStorage.getItem("test-task-seeded")) sessionStorage.setItem("test-write-fail", "1");
    });
    await open(page, { local: [a], remote: [a], tray: [draft("d1", "読める前に消す")] });
    await expect.poll(async () => (await localTasks(page)).map((t) => t.id).sort()).toEqual(["a", "d1"]);
    // 閉じて、通信が無いまま開く。変えたタスクは手元にだけある
    await page.evaluate(() => sessionStorage.setItem("test-read-fail", "1"));
    await reopen(page);
    const made = page.locator('[data-task-id="d1"]').first();
    await expect(made).toContainText("読める前に消す");
    await made.hover();
    await made.locator("span[data-block-grip]").click();
    await page.locator("[data-block-menu]").getByText("削除", { exact: true }).click();
    await expect(page.locator('[data-task-id="d1"]')).toHaveCount(0);

    await page.evaluate(() => { sessionStorage.removeItem("test-read-fail"); sessionStorage.removeItem("test-write-fail"); });
    await wake(page);
    await expect.poll(() => remoteTray(page), { timeout: 25000 }).toEqual([]);
    await page.waitForTimeout(2500);
    expect((await localTasks(page)).map((t) => t.id)).toEqual(["a"]);
    expect((await remoteTasks(page)).map((t) => t.id)).toEqual(["a"]);
  });

  test("下書きを消せなかったら、あとでやり直す（タスクは増えない）", async ({ page }) => {
    const a = task("a", "A");
    await page.addInitScript(() => { if (!sessionStorage.getItem("test-task-seeded")) sessionStorage.setItem("test-tray-delete-fail", "1"); });
    await open(page, { local: [a], remote: [a], tray: [draft("d1", "下書き1")] });
    await expect.poll(async () => (await remoteTasks(page)).map((t) => t.id).sort(), { timeout: 8000 }).toEqual(["a", "d1"]);
    await expect.poll(async () => (await trayDeletes(page)).length, { timeout: 8000 }).toBeGreaterThan(0);
    expect((await remoteTray(page)).map((i) => i.id)).toEqual(["d1"]);
    await expect(await openLog(page)).toContainText("TRAY の下書きを向こうから消せませんでした");

    await page.evaluate(() => sessionStorage.removeItem("test-tray-delete-fail"));
    await wake(page);
    await expect.poll(() => remoteTray(page), { timeout: 8000 }).toEqual([]);
    expect((await remoteTasks(page)).map((t) => t.id).sort()).toEqual(["a", "d1"]);
  });

  test("古い版の端末があとから足した下書きも、届いたらタスクに変える", async ({ page }) => {
    const a = task("a", "A");
    await open(page, { local: [a], remote: [a] });
    await page.waitForTimeout(600);
    await setRemoteTray(page, [draft("late", "あとから来た下書き")]);
    await nudge(page);
    await expect.poll(async () => (await remoteTasks(page)).map((t) => t.id).sort(), { timeout: 8000 }).toEqual(["a", "late"]);
    await expect.poll(() => remoteTray(page), { timeout: 8000 }).toEqual([]);
  });

  test("差分読みの関数が無い（全件読みで続ける）ときも、下書きを変える", async ({ page }) => {
    const a = task("a", "A");
    await page.addInitScript(() => sessionStorage.setItem("test-no-rpc", "1"));
    await open(page, { local: [a], remote: [a], tray: [draft("d1", "下書き1")] });
    await expect.poll(async () => (await remoteTasks(page)).map((t) => t.id).sort(), { timeout: 8000 }).toEqual(["a", "d1"]);
    await expect.poll(() => remoteTray(page), { timeout: 8000 }).toEqual([]);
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
