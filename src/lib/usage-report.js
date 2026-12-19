// いまのデータから「どの機能がどれだけ使われているか」を数える。
//
// 使っていない機能を外す前に、推測ではなく件数で確かめるためのもの。
// 題名や本文は出さない（件数だけ）。そのまま人に見せても中身は漏れない。
//
// データに跡が残る機能だけが分かる（音声入力や検索のように、使っても
// 何も残らないものは数えられない）。

const BOARD_PAGE_ID = "board-7days";

const filled = (value) => value !== null && value !== undefined && value !== "" && value !== false;

export function usageCounts({
  tasks = [],
  inboxItems = [],
  categories = [],
  projectRules = {},
  stockViews = [],
  customBlockTypes = [],
  panes = [],
  hiddenPanels = [],
  notion = false,
  drive = false,
} = {}) {
  const live = tasks.filter((t) => !t.archived);
  const count = (pred, rows = live) => rows.reduce((n, t) => (pred(t) ? n + 1 : n), 0);
  const byId = new Map(tasks.map((t) => [t.id, t]));
  const rootOf = (task) => {
    let cur = task;
    const seen = new Set();
    while (cur?.parentId && byId.has(cur.parentId) && !seen.has(cur.id)) {
      seen.add(cur.id);
      cur = byId.get(cur.parentId);
    }
    return cur;
  };

  const blockTypes = {};
  for (const t of live) {
    const type = t.blockType || "task";
    blockTypes[type] = (blockTypes[type] || 0) + 1;
  }
  const pages = new Set(live.map((t) => t.pageId).filter((p) => p && p !== BOARD_PAGE_ID));
  const projects = new Set(live.map((t) => t.project).filter(Boolean));
  const styleKeys = {};
  for (const t of live) {
    if (!t.style || typeof t.style !== "object") continue;
    for (const [key, value] of Object.entries(t.style)) {
      if (filled(value)) styleKeys[key] = (styleKeys[key] || 0) + 1;
    }
  }
  const traySources = {};
  for (const item of inboxItems) {
    const source = item.source || "（なし）";
    traySources[source] = (traySources[source] || 0) + 1;
  }

  return {
    total: tasks.length,
    live: live.length,
    archived: tasks.length - live.length,
    done: count((t) => t.status === "完了"),
    places: {
      "7days（日付つき）": count((t) => filled(t.scheduledDate)),
      "PJ の箱（ボード）": count((t) => rootOf(t)?.pageId === BOARD_PAGE_ID),
      "ページ本文": count((t) => { const p = rootOf(t)?.pageId; return !!p && p !== BOARD_PAGE_ID; }),
      "プロジェクト所属": count((t) => filled(t.project)),
      "STOCK": count((t) => t.stock),
      "TODAY の印": count((t) => t.today),
      "WEEKLY の印": count((t) => t.thisWeek),
      "キャンバス配置": count((t) => t.canvasX !== null && t.canvasX !== undefined),
    },
    fields: {
      "子タスク（親あり）": count((t) => filled(t.parentId)),
      "期限（dueDate）": count((t) => filled(t.dueDate)),
      "固定日（pinnedDate）": count((t) => filled(t.pinnedDate)),
      "メモ": count((t) => filled(t.memo)),
      "繰り返し": count((t) => filled(t.recurrence) && t.recurrence !== "none"),
      "段組み（rowKey）": count((t) => filled(t.rowKey)),
      "分類（category）": count((t) => filled(t.category)),
      "並びのキー": count((t) => filled(t.orderKey)),
    },
    blockTypes,
    styleKeys,
    pages: pages.size,
    projects: projects.size,
    tray: { total: inboxItems.length, sources: traySources },
    settings: {
      "分類": categories.length,
      "繰り返しの決まり": Object.keys(projectRules || {}).length,
      "STOCK のビュー": stockViews.length,
      "自作のブロック種別": customBlockTypes.length,
      "ペイン": panes.map((p) => p.mode).join("+") || "なし",
      "しまっている段": [...hiddenPanels].join(",") || "なし",
      "Notion 連携": notion ? "設定あり" : "なし",
      "画像の置き場（Drive）": drive ? "設定あり" : "なし",
    },
  };
}

// ⚙ に出す行。0 件のものも出す（「使っていない」が分かるのが目的）。
export function formatUsage(counts) {
  const lines = [];
  const pairs = (title, obj, { sort = false } = {}) => {
    let entries = Object.entries(obj);
    if (sort) entries = entries.sort((a, b) => b[1] - a[1]);
    lines.push(`■ ${title}`);
    if (!entries.length) lines.push("  （なし）");
    for (const [key, value] of entries) lines.push(`  ${key}: ${value}`);
  };
  lines.push(`タスク ${counts.total}件（表示中 ${counts.live}・完了 ${counts.done}・アーカイブ ${counts.archived}）`);
  lines.push(`プロジェクト ${counts.projects}個・ページ ${counts.pages}枚・TRAY ${counts.tray.total}件`);
  pairs("置き場", counts.places);
  pairs("欄", counts.fields);
  pairs("ブロック種別", counts.blockTypes, { sort: true });
  pairs("装飾（style）", counts.styleKeys, { sort: true });
  pairs("TRAY の出どころ", counts.tray.sources, { sort: true });
  pairs("設定", counts.settings);
  return lines;
}
