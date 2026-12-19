/* global __APP_VERSION__ */
import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  DndContext,
  DragOverlay,
  MouseSensor,
  TouchSensor,
  useSensor,
  useSensors,
  useDroppable,
  useDraggable,
  closestCenter,
  rectIntersection,
  pointerWithin,
} from "@dnd-kit/core";
import { CSS } from "@dnd-kit/utilities";
import Outliner, { useOutlineApi } from "./Outliner";
import { useVoiceInput } from "./useVoiceInput";
import SketchBoard from "./SketchBoard";
import { Toaster, toast } from "sonner";
import StallProbe from "./StallProbe";
import { drainMemos, queuedMemos } from "./lib/memo-queue";
// 止まりの計測は検証ビルド（ink-diag）の ?probe=1 だけ。通常の配信では false のまま消える。
const STALL_PROBE = import.meta.env.MODE === "ink-diag"
  && typeof location !== "undefined" && new URLSearchParams(location.search).has("probe");
import { readSketchDraft, sketchFile, SKETCH_DRAFT_KEY } from "./lib/sketch";
import { hasDrive, uploadToDrive } from "./lib/drive";
import { bootMarks, formatBootMarks, markBoot, longTaskSummary, heartbeatSummary } from "./lib/boot-timing";
import { retryDelay } from "./lib/save-retry";
import { rowHash, isPending, mergeRemoteRows, removeRemoteRow, serializeSynced, parseSynced } from "./lib/task-merge";
import { repairOrderKeys, sortByOrderKey, isKeyedOrder } from "./lib/order-key";
import { carryOverToToday, isCarriedOver } from "./lib/carry-over";
import { pjTagFor, styleWithPjTag, resolvePjTag, computeBoxHeads, isInBox } from "./lib/pj-tag";
import { shiftState, sameValue } from "./lib/undo-rebase";
import { outdentBlocks } from "./lib/outdent";
import { followUpdates, reloadToLatest } from "./lib/app-update";
import { usageCounts, formatUsage } from "./lib/usage-report";
import { accountInfo, columnSupported, loadMetaFromSupabase } from "./lib/db";
import { loadLocal, saveLocal, loadFromSupabase, saveToSupabase, getMissingOptionalColumns, optionalColumnsSql, fieldsForColumns, deleteTask as dbDeleteTask, deleteTrayItem as dbDeleteTrayItem, upsertTaskRow as dbUpsertTaskRow, upsertTrayRow as dbUpsertTrayRow, deleteProjectRule as dbDeleteProjectRule, loadSettings as dbLoadSettings, saveSetting as dbSaveSetting, rowToTask, rowToTray, subscribeRealtime } from "./lib/db";
import { supabase, isSupabaseEnabled } from "./lib/supabase";
import { toDateKey, getWeekDays, weekDateKeys, isToday as schedIsToday, isThisWeek as schedIsThisWeek, isThisWeekUnscheduled, rootTasksForDay, ruleMatchesWeekday } from "./lib/scheduling";
import { motion, AnimatePresence } from "framer-motion";
import {
  ChevronDown,
  CheckSquare,
  NotebookPen,
  ChevronUp,
  ChevronRight,
  ChevronLeft,
  Circle,
  CheckCircle2,
  CalendarDays,
  Plus,
  Search,
  Columns3,
  ListTree,
  GripVertical,
  X,
  RotateCcw,
  RefreshCw,
  Undo2,
  Redo2,
  Settings2,
  Trash2,
  FileText,
  Info,
  Pin,
  Pencil,
  Mic,
  Square,
  Copy,
  Airplay,
  LayoutGrid,
  Maximize2,
  Minimize2,
  Link as LinkIcon,
} from "lucide-react";

// 削除済みIDをlocalStorageに保存し、Supabaseからのリロードで復活するのを防ぐ
const TOMBSTONE_TASKS_KEY = 'ts-tombstone-tasks'
const TOMBSTONE_TRAY_KEY = 'ts-tombstone-tray'

function addTombstone(key, id) {
  try {
    const s = new Set(JSON.parse(localStorage.getItem(key) || '[]'))
    s.add(id)
    localStorage.setItem(key, JSON.stringify([...s]))
  } catch {}
}

function getTombstoneSet(key) {
  try { return new Set(JSON.parse(localStorage.getItem(key) || '[]')) } catch { return new Set() }
}

// Supabaseから削除が完了したIDはtombstoneから除去
function pruneTombstones(key, remoteIdSet) {
  try {
    const remaining = [...getTombstoneSet(key)].filter(id => remoteIdSet.has(id))
    localStorage.setItem(key, JSON.stringify(remaining))
  } catch {}
}

// ポインタ位置ベースでドロップ先を判定し、カードレベルを枠より優先する衝突検知
function collisionType(hit) {
  return hit?.data?.droppableContainer?.data?.current?.type;
}
function taskFirstCollision(args) {
  // ポインタが重なっている全コンテナを取得（カラム跨ぎでも正確）
  let hits = pointerWithin(args);
  if (hits.length === 0) hits = rectIntersection(args);
  if (hits.length === 0) hits = closestCenter(args);

  const activeType = args.active?.data?.current?.type;
  const pick = (types) => hits.filter((h) => types.includes(collisionType(h)));

  // ドラッグ中の種類に応じてドロップ先の優先順位を変える
  if (activeType === "column") {
    return pick(["column"]).length ? pick(["column"]) : hits;
  }
  if (activeType === "project") {
    const p = pick(["project"]);
    return p.length ? p : (pick(["column"]).length ? pick(["column"]) : hits);
  }

  // タスク/TRAYアイテム: カード → 枠 の順で優先（カラム跨ぎ対応）
  const cardHits = pick(["task-in-day", "task-in-today", "task-in-weekly", "task", "tray"]);
  if (cardHits.length > 0) return cardHits;
  const headHits = pick(["day-header"]);
  if (headHits.length > 0) return headHits;
  const zoneHits = pick(["project", "today", "weekly", "day-column", "tray-zone"]);
  if (zoneHits.length > 0) return zoneHits;
  return hits;
}

const DEFAULT_CATEGORIES = [
  { key: "NOMLAB", label: "NOMLAB PJ", tone: "rose" },
  { key: "NOMURA", label: "NOMURA PJ", tone: "purple" },
  { key: "PRIVATE", label: "PRIVATE PJ", tone: "blue" },
];

const DEFAULT_PROJECT_RULES = {
  "NOMLAB::空間デザイン試論": {
    recurrence: "weekly",
    recurrenceDay: 3,
    recurrenceStart: "",
    recurrenceEnd: "",
  },
};

const DEFAULT_PROJECT_ORDER = {};

// STOCK ビュー: 日付を決めずに寝かせるタスクの置き場。任意に増やせて色を変えられる。
// タスク個別の見た目
const TASK_TEXT_COLORS = [
  { key: "", label: "既定" },
  { key: "#f87171", label: "赤" },
  { key: "#fb923c", label: "橙" },
  { key: "#fbbf24", label: "黄" },
  { key: "#34d399", label: "緑" },
  { key: "#60a5fa", label: "青" },
  { key: "#a78bfa", label: "紫" },
  { key: "#f472b6", label: "桃" },
];

// ブロック種別。task 以外は「やること」ではなく、リストを構造化するための行。
// ブロック種別。Notion の基本ブロックのうち、タスク管理で意味のあるものを揃える。
//   checkbox … 完了トグルを持つ（ToDo だけ）
//   marker   … 行頭に出す記号
//   size/weight … 見出しの強さ
// 既定は task（＝ToDo）。既存データは全部これなので、見え方は変わらない。
const BASE_BLOCK_TYPES = {
  task:      { label: "ToDo", checkbox: true,  md: ["[] "], reading: "todo やること chk" },
  text:      { label: "テキスト", reading: "text てきすと ふつう" },
  heading1:  { label: "見出し1", size: 17, weight: 700, md: ["# "], reading: "みだし1 みだし h1 heading1 おおみだし" },
  heading2:  { label: "見出し2", size: 15, weight: 700, md: ["## "], reading: "みだし2 みだし h2 heading2 なかみだし" },
  heading3:  { label: "見出し3", size: 13.5, weight: 600, md: ["### "], reading: "みだし3 みだし h3 heading3 こみだし" },
  bulleted:  { label: "箇条書きリスト", marker: "•", md: ["- ", "* "], reading: "かじょうがき りすと bullet list てん" },
  numbered:  { label: "番号付きリスト", numbered: true, md: ["1. "], reading: "ばんごう りすと number list すうじ" },
  toggle:    { label: "トグルリスト", toggle: true, md: ["> "], reading: "とぐる りすと toggle おりたたみ" },
  quote:     { label: "引用", quote: true, md: ['" '], reading: "いんよう quote ひきよう" },
  callout:   { label: "コールアウト", marker: "💡", callout: true, reading: "こーるあうと callout めだつ" },
  code:      { label: "コード", code: true, md: ["```"], reading: "こーど code そーす" },
  divider:   { label: "区切り線", text: false, md: ["--- "], reading: "くぎりせん divider せん しきり" },
  toc:       { label: "目次", text: false, reading: "もくじ toc contents みだし いちらん" },
  // 列の頭。これ自体が「列」なので、中身が空になっても消えない。
  column:    { label: "PJ", size: 13, weight: 700, reading: "ぴーじぇい pj れつ column たて かてごり ぷろじぇくと" },
  image:     { label: "画像", reading: "がぞう image picture しゃしん ずかい" },
  day:       { label: "その日の予定", text: false, reading: "よてい day かれんだー 曜日 ようび 7days いちにち" },
};

// 自分で作ったブロック種別。見た目の設定だけを持つ素朴な形にしてある。
const CUSTOM_TYPES_SETTING_KEY = "custom_block_types";
// 7days の下に置く自由ブロックの持ち主。ページ一覧には出さない。
const BOARD_PAGE_ID = "board-7days";
const KEEP_AWAKE_KEY = "taskspace-keep-awake";
// 「最後に向こうと揃ったときの姿」の指紋（行ごと）。閉じても残す。
const SYNCED_TASKS_KEY = "taskspace-synced-tasks-v1";

// 並びのキーを使う段に入っているか。向こうに列があり、半分以上の行にキーがあるとき。
// 入る前に各端末が勝手に振ると、端末ごとの崩れた並びを送り合ってしまう。
function orderKeysOn(rows) {
  return columnSupported("order_key") && isKeyedOrder(rows);
}
// 向こうから届いた行を当てたあと、キーの順に並べ直す（段に入っているときだけ）。
function arrangeByKeys(rows) {
  return orderKeysOn(rows) ? sortByOrderKey(rows) : rows;
}
const PANES_KEY = "taskspace-panes-v1";
const MAX_PANES = 4;
const QUICK_ADD_HEIGHT_KEY = "taskspace-quick-add-height";
const QUICK_ADD_KIND_KEY = "taskspace-quick-add-kind";
const QUICK_ADD_HEIGHT = 96;
const PIP_UNAVAILABLE_KEY = "taskspace-pip-unavailable-v2";
// PJ の箱のおおよその幅。これを下回ると下の段へ折り返す。
const PJ_BASIS = 260;
const PJ_MIN = 220;

// 手元のボードを組み直すときのひな形。画面にあった構成をそのまま持っている。
// 中身は [題名, {色・種別など}, [子…]] の3つ組。
const BOARD_TEMPLATE = {
  done: "芝浦工大レクチャー資料修正",
  columns: [
    ["NOMLAB", "#f472b6", [
      ["オープンラボ関連", {}, [
        ["１０月中に企画内容固める"],
      ]],
      ["現象風", { type: "toggle", color: "#f87171" }, [
        ["ケーシング新しいもの出力→ケーブルをなかで一周させて引張対策しておく"],
      ]],
      ["現象植物", { type: "toggle", color: "#f87171" }, [
        ["植物の筐体データ作成 ＋軽い見積もり"],
      ]],
      ["空間デザイン概論", { type: "toggle", color: "#f87171" }, [
        ["本棚UIについて言語化しておく→レコメンド七日身体性七日元々の課題かん、情報の受け取り方の時代性として、リアルの情報の受け取り方が違う。なんでノムラがやるのか、リアル空間でのものとの出会い方。"],
        ["万博学研究会資料作成"],
        ["ラボディスプレイの画面作成"],
      ]],
      ["Shiki", { color: "#f87171" }, [
        ["1月末オープンラボに間に合うよう制作依頼"],
        ["11月に制作発注"],
      ]],
    ]],
    ["NOMURA", "#f472b6", [
      ["画用紙棚脚つける"],
      ["NTTアーバンに書籍送付"],
      ["画用紙棚→調査資料費ラボ運営"],
      ["経費精算", { type: "toggle", color: "#a78bfa" }, [
        ["AI経費", {}, [
          ["Gemini/OpenAI/Claude"],
        ]],
        ["旅費経費（販管）"],
        ["ラボ運営費"],
        ["デザイナート経費"],
        ["NOMLABプロト経費"],
      ]],
      ["歓びと感動学", { type: "toggle", color: "#a78bfa" }, [
        ["芝浦工大関連", { type: "toggle" }, [
          ["その後確約やしたら先方連絡"],
          ["中村さんのやつやらなきゃ→青野さん相談"],
          ["トークイベント資料青野さんインプット"],
          ["芝浦工大資料修正→青野さんMTG"],
        ]],
      ]],
    ]],
    ["DESIGNART", "#4ade80", [
      ["11月1日までにdesignart のデータトライノーム登録"],
      ["SNS広告入稿 事務局確認16日 ノムラ入稿19日"],
      ["実行計画修正しておく"],
    ]],
    ["PRIVATE", "#60a5fa", [
      ["自立支援変更→病院引っ越しのため"],
      ["結婚式関連", {}, [
        ["会社の結婚のやつ登録する"],
        ["お祝い検討しておく→改めて誰からもらったか確認する→1万円分お返しする", {}, [
          ["https://tanp.jp/products/view/42967"],
        ]],
      ]],
      ["市役所8月13日のやつ確認", {}, [
        ["マイナンバー世帯合併→なつみのマイナンバーもって市役所"],
      ]],
    ]],
  ],
};
const BOARD_NAME_KEY = "taskspace-board-name";

const CUSTOM_TYPE_PREFIX = "custom:";
const DEFAULT_CUSTOM_TYPES = [];
// 面の出し方（枠や帯）の選択肢
const BLOCK_PANELS = {
  none:   { label: "なし" },
  tint:   { label: "うすい帯", cls: "rounded bg-current/[0.06] px-1.5" },
  left:   { label: "左に線", cls: "border-l-2 border-l-current/40 pl-2" },
  boxed:  { label: "枠で囲む", cls: "rounded border border-current/20 px-1.5 py-0.5" },
};

// 保存した定義を、描画が使う形に起こす
function customTypeToConfig(def) {
  return {
    label: def.label || "カスタム",
    custom: true,
    marker: def.marker || undefined,
    size: def.size || undefined,
    weight: def.weight || undefined,
    color: def.color || undefined,
    panelCls: BLOCK_PANELS[def.panel]?.cls,
    checkbox: !!def.checkbox,
    md: def.md ? [def.md] : undefined,
  };
}

function buildBlockTypes(customTypes) {
  const out = { ...BASE_BLOCK_TYPES };
  for (const def of customTypes || []) {
    out[CUSTOM_TYPE_PREFIX + def.id] = customTypeToConfig(def);
  }
  return out;
}

// 既定は組み込みだけ。Provider の下では自分で作った分も含む。
const BlockTypesContext = React.createContext({ types: BASE_BLOCK_TYPES, customTypes: [] });
function useBlockTypes() {
  return React.useContext(BlockTypesContext);
}

function blockTypeOf(task, types = BASE_BLOCK_TYPES) {
  return types[task?.blockType] ? task.blockType : "task";
}
function isTaskBlockType(task) {
  return blockTypeOf(task) === "task";
}

// 行頭のマークダウン記法を種別に変換する（"# " で見出し1 など）。
// 自分で作った種別も記法を持てるので、種別一覧から毎回組む。
function markdownPrefixes(types) {
  return Object.entries(types)
    .filter(([, cfg]) => cfg.md)
    .flatMap(([key, cfg]) => cfg.md.map((prefix) => [prefix, key]))
    .sort((a, b) => b[0].length - a[0].length); // "## " を "# " より先に見る
}

// 同じ並びの中で、直前まで連続している numbered ブロックの数から番号を出す。
// 別種が挟まると 1 に戻る（Notion と同じ）。CSS カウンタだと行のラッパーで
// スコープが切れて全部 1 になるため、ここで数える。
function numberedIndex(list, idx) {
  if (list[idx]?.blockType !== "numbered") return undefined;
  let n = 1;
  for (let i = idx - 1; i >= 0 && list[i]?.blockType === "numbered"; i--) n++;
  return n;
}

function matchMarkdownPrefix(value, types = BASE_BLOCK_TYPES) {
  for (const [prefix, key] of markdownPrefixes(types)) {
    if (value === prefix) return { key, rest: "" };
  }
  return null;
}

// スラッシュコマンド。編集中に "/" で開き、キーワードで絞って Enter で実行する。
// run は { task, ctx } を受け取り、ctx からアプリ側の操作を呼ぶ。
const SLASH_COMMANDS = [
  {
    key: "today", group: "予定", label: "今日", hint: "今日に置く", keywords: "today kyou きょう 今日",
    run: ({ task, ctx }) => ctx.upsertTask({ id: task.id, scheduledDate: toDateKey(new Date()), today: false, thisWeek: false }),
  },
  {
    key: "tomorrow", group: "予定", label: "明日", hint: "明日に置く", keywords: "tomorrow ashita あした 明日",
    run: ({ task, ctx }) => {
      const d = new Date();
      d.setDate(d.getDate() + 1);
      ctx.upsertTask({ id: task.id, scheduledDate: toDateKey(d), today: false, thisWeek: false });
    },
  },
  {
    key: "stock", group: "予定", label: "STOCK", hint: "日付を外して寝かせる", keywords: "stock すとっく あとで later",
    run: ({ task, ctx }) => ctx.upsertTask({ id: task.id, stock: true, stockViewId: ctx.defaultStockViewId, scheduledDate: "", today: false, thisWeek: false }),
  },
  {
    key: "unschedule", group: "予定", label: "日付を外す", hint: "予定なしに戻す", keywords: "clear unschedule hizuke 日付",
    run: ({ task, ctx }) => ctx.upsertTask({ id: task.id, scheduledDate: "", today: false, thisWeek: false }),
  },
  {
    key: "col-right", group: "段組み", label: "PJを追加する", hint: "PJ の箱をひとつ足す", keywords: "column 段組み 列 横 right れつ ついか たて pj ぴーじぇい ぷろじぇくと",
    run: ({ task, ctx }) => ctx.addColumn(task, 1),
  },
  {
    key: "col-left", group: "段組み", label: "左にPJを追加する", hint: "ひとつ左に足す", keywords: "column 段組み 列 横 left れつ ついか ひだり pj ぴーじぇい",
    run: ({ task, ctx }) => ctx.addColumn(task, -1),
  },
  {
    key: "week-row", group: "段組み", label: "一週間を並べる", hint: "月〜日の予定を横一列に置く", keywords: "week 一週間 しゅう 曜日 ようび カレンダー",
    standalone: true,
    run: ({ ctx }) => ctx.addWeekRow(),
  },
  {
    key: "col-frame", group: "段組み", label: "列に枠をつける", hint: "STOCK のような囲みにする", keywords: "frame 枠 かこみ わく box カード",
    run: ({ task, ctx }) => ctx.setStyle(task, { framed: !task.style?.framed }),
  },
  {
    key: "col-clear", group: "段組み", label: "段組みをやめる", hint: "縦に戻す", keywords: "column 段組み 解除 縦",
    run: ({ task, ctx }) => ctx.clearColumns(task),
  },
  {
    key: "to-canvas", group: "予定", label: "キャンバスへ", hint: "自由配置に置く", keywords: "canvas キャンバス 配置",
    run: ({ task, ctx }) => ctx.placeOnCanvas(task),
  },
  {
    key: "off-canvas", group: "予定", label: "キャンバスから外す", hint: "自由配置をやめる", keywords: "canvas キャンバス 外す",
    run: ({ task, ctx }) => ctx.upsertTask({ id: task.id, canvasX: null, canvasY: null }),
  },
  {
    key: "done", group: "操作", label: "完了", hint: "完了にする", keywords: "done complete kanryou 完了",
    run: ({ task, ctx }) => ctx.toggleDone(task),
  },
  {
    key: "bold", group: "書式", label: "太字", hint: "太字にする", keywords: "bold futoji 太字",
    run: ({ task, ctx }) => ctx.setStyle(task, { bold: !task.style?.bold }),
  },
  ...TASK_TEXT_COLORS.filter((c) => c.key).map((c) => ({
    key: `color-${c.key}`, group: "書式", label: `色: ${c.label}`, hint: "文字色を変える", keywords: `color iro 色 ${c.label}`,
    swatch: c.key,
    run: ({ task, ctx }) => ctx.setStyle(task, { color: c.key }),
  })),
  {
    key: "color-reset", group: "書式", label: "色: 既定", hint: "文字色を戻す", keywords: "color reset iro 色 既定",
    run: ({ task, ctx }) => ctx.setStyle(task, { color: "" }),
  },
  {
    key: "delete", group: "操作", label: "削除", hint: "このブロックを消す", keywords: "delete remove sakujo 削除",
    danger: true,
    run: ({ task, ctx }) => ctx.removeTask(task.id),
  },
];

// "/" 以降の文字でコマンドを絞る
// 種類の変更コマンドは、そのとき使える種別から組む（自分で作った分も入る）
function typeCommands(types) {
  return Object.entries(types).map(([key, cfg]) => ({
    key: `type-${key}`,
    label: cfg.label,
    hint: cfg.md ? cfg.md[0].trim() : "種類を変える",
    keywords: `${cfg.label} ${key} ${cfg.reading || ""} block type`,
    group: "種類",
    run: ({ task, ctx }) => ctx.setBlockType(task, key),
  }));
}

function allSlashCommands(types) {
  return [...typeCommands(types), ...SLASH_COMMANDS];
}

// カタカナはひらがなに寄せて比べる。日本語入力のまま打てるように。
function kana(s) {
  return String(s || "").toLowerCase()
    .replace(/[\u30a1-\u30f6]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0x60));
}

function matchSlashCommands(query, commands) {
  const list = commands || SLASH_COMMANDS;
  const q = kana(query).trim();
  if (!q) return list;
  // 名前がぴたり合うものを先に出す。「STOCK」と「STOCK一覧」のように
  // 名前が被ると、打った通りのものが埋もれてしまうため。
  const rank = (c) => {
    const label = kana(c.label);
    if (label === q) return 0;
    if (label.startsWith(q)) return 1;
    if (label.includes(q)) return 2;
    return 3;
  };
  return list
    .map((c, i) => ({ c, i, r: kana(`${c.label} ${c.keywords || ""}`).includes(q) ? rank(c) : -1 }))
    .filter((x) => x.r >= 0)
    .sort((a, b) => (a.r !== b.r ? a.r - b.r : a.i - b.i))
    .map((x) => x.c);
}

const STOCK_VIEW_COLORS = [
  "#a78bfa", // violet
  "#60a5fa", // blue
  "#34d399", // emerald
  "#fbbf24", // amber
  "#f472b6", // pink
  "#f87171", // red
  "#22d3ee", // cyan
  "#a3a3a3", // neutral
];
const DEFAULT_STOCK_VIEWS = [{ id: "stock", name: "STOCK", color: STOCK_VIEW_COLORS[0] }];
const STOCK_VIEWS_SETTING_KEY = "stock_views";

// ドキュメント型の「ページ」。タスク管理とは別に、Notion のように
// ブロックを縦に並べて書く場所。中身は同じタスク（blockType 付き）で、
// pageId でどのページに属するかを持たせる。
const DEFAULT_PAGES = [{ id: "page-1", title: "はじめてのページ", icon: "📄" }];

// アプリ全体の配色。--ts-bg / --ts-text に流し込むと、面や枠は
// alpha 指定なので自動で追従する。
const APP_THEME_SETTING_KEY = "app_theme";
const APP_ACCENT_SETTING_KEY = "app_accent";
const DEFAULT_APP_ACCENT = "#34d399";
const APP_ACCENT_PRESETS = [
  { name: "グリーン", color: "#34d399" },
  { name: "ブルー", color: "#60a5fa" },
  { name: "パープル", color: "#a78bfa" },
  { name: "ローズ", color: "#fb7185" },
  { name: "アンバー", color: "#fbbf24" },
  { name: "グレー", color: "#a3a3a3" },
];
const isAccentColor = (value) => typeof value === "string" && /^#[0-9a-f]{6}$/i.test(value);
const DEFAULT_APP_THEME = { bg: "#0a0a0a", text: "#f5f5f5" };
const APP_THEME_PRESETS = [
  { name: "既定", bg: "#0a0a0a", text: "#f5f5f5" },
  { name: "炭", bg: "#18181b", text: "#e4e4e7" },
  { name: "紺", bg: "#0b1220", text: "#dbeafe" },
  { name: "深緑", bg: "#0a1410", text: "#d1fae5" },
  { name: "葡萄", bg: "#140f1c", text: "#ede9fe" },
  { name: "セピア", bg: "#1c1710", text: "#f5e9d7" },
  { name: "紙", bg: "#faf9f7", text: "#1c1917" },
  { name: "薄灰", bg: "#e8e8ea", text: "#18181b" },
];

const NO_CATEGORY_LABEL = "---";

const TONES = ["rose", "purple", "blue", "amber", "green", "cyan", "orange", "neutral"];

const TONE_MAP = {
  rose: {
    tag: "bg-rose-500/20 text-rose-200 border-rose-400/25",
    panel: "bg-rose-500/7 border-rose-400/15",
    accent: "text-rose-300",
    add: "border-rose-300/25 text-rose-200 hover:bg-rose-400/10",
  },
  purple: {
    tag: "bg-purple-500/20 text-purple-200 border-purple-400/25",
    panel: "bg-purple-500/7 border-purple-400/15",
    accent: "text-purple-300",
    add: "border-purple-300/25 text-purple-200 hover:bg-purple-400/10",
  },
  blue: {
    tag: "bg-sky-500/20 text-sky-200 border-sky-400/25",
    panel: "bg-sky-500/7 border-sky-400/15",
    accent: "text-sky-300",
    add: "border-sky-300/25 text-sky-200 hover:bg-sky-400/10",
  },
  amber: {
    tag: "bg-amber-500/20 text-amber-200 border-amber-400/25",
    panel: "bg-amber-500/7 border-amber-400/15",
    accent: "text-amber-300",
    add: "border-amber-300/25 text-amber-200 hover:bg-amber-400/10",
  },
  green: {
    tag: "bg-emerald-500/20 text-emerald-200 border-emerald-400/25",
    panel: "bg-emerald-500/7 border-emerald-400/15",
    accent: "text-emerald-300",
    add: "border-emerald-300/25 text-emerald-200 hover:bg-emerald-400/10",
  },
  cyan: {
    tag: "bg-cyan-500/20 text-cyan-200 border-cyan-400/25",
    panel: "bg-cyan-500/7 border-cyan-400/15",
    accent: "text-cyan-300",
    add: "border-cyan-300/25 text-cyan-200 hover:bg-cyan-400/10",
  },
  orange: {
    tag: "bg-orange-500/20 text-orange-200 border-orange-400/25",
    panel: "bg-orange-500/7 border-orange-400/15",
    accent: "text-orange-300",
    add: "border-orange-300/25 text-orange-200 hover:bg-orange-400/10",
  },
  neutral: {
    tag: "bg-neutral-500/20 text-neutral-200 border-neutral-400/25",
    panel: "bg-neutral-500/7 border-neutral-400/15",
    accent: "text-neutral-300",
    add: "border-neutral-300/25 text-neutral-200 hover:bg-neutral-400/10",
  },
};

const SAMPLE_TASKS = [
  // NOMLAB PJ
  { id: "n1", title: "全体スケジュール", category: "NOMLAB", project: "空間デザイン試論", status: "未着手", thisWeek: false, parentId: null, memo: "スクショのトグル名をProjectとして登録。プロジェクト単位で毎週水曜に作業日", dueDate: "2026-05-29" },
  { id: "n2", title: "植物アプローチ資料作成", category: "NOMLAB", project: "現象", status: "未着手", thisWeek: false, parentId: null, memo: "", dueDate: "" },
  { id: "n3", title: "新しいプリンターでテスト", category: "NOMLAB", project: "Shiki", status: "未着手", thisWeek: false, parentId: null, memo: "", dueDate: "" },
  { id: "n4", title: "複雑な形状テストで作ってみる", category: "NOMLAB", project: "Shiki", status: "未着手", thisWeek: false, parentId: null, memo: "", dueDate: "" },
  { id: "n5", title: "HPを空間系に変更", category: "NOMLAB", project: "torinome", status: "未着手", thisWeek: false, parentId: null, memo: "", dueDate: "" },
  { id: "n6", title: "AND対応→", category: "NOMLAB", project: "torinome", status: "未着手", thisWeek: false, parentId: null, memo: "", dueDate: "" },
  { id: "n7", title: "DSAのSHOPリスト作成", category: "NOMLAB", project: "空間シンクタンク", status: "未着手", thisWeek: false, parentId: null, memo: "", dueDate: "" },
  { id: "n8", title: "DSAの画像全部ダウンロード", category: "NOMLAB", project: "空間ゆらぎ/AI", status: "未着手", thisWeek: false, parentId: null, memo: "", dueDate: "2026-05-31" },
  { id: "n9", title: "空間の動画解析可能かやってみる", category: "NOMLAB", project: "空間ゆらぎ/AI", status: "未着手", thisWeek: false, parentId: null, memo: "", dueDate: "" },
  { id: "n10", title: "ラジオ企画", category: "NOMLAB", project: "選書企画・コラム", status: "未着手", thisWeek: false, parentId: null, memo: "", dueDate: "" },
  { id: "n11", title: "年内テーマ検討", category: "NOMLAB", project: "選書企画・コラム", status: "未着手", thisWeek: false, parentId: null, memo: "", dueDate: "" },
  { id: "n12", title: "鍋コラム清書", category: "NOMLAB", project: "選書企画・コラム", status: "未着手", thisWeek: false, parentId: null, memo: "", dueDate: "" },

  // NOMURA PJ
  { id: "m1", title: "次回定例に向けてプロト作成", category: "NOMURA", project: "DESIGNART2026", status: "未着手", thisWeek: false, parentId: null, memo: "親タスク。下に実制作タスクを配置", dueDate: "2026-05-30" },
  { id: "m2", title: "スタッフとワイヤーと下地", category: "NOMURA", project: "DESIGNART2026", status: "未着手", thisWeek: false, parentId: "m1", memo: "", dueDate: "" },
  { id: "m3", title: "3Dプリントでオスメス作っておく", category: "NOMURA", project: "DESIGNART2026", status: "未着手", thisWeek: false, parentId: "m1", memo: "", dueDate: "" },
  { id: "m4", title: "会場選定", category: "NOMURA", project: "DESIGNART2026", status: "未着手", thisWeek: false, parentId: null, memo: "", dueDate: "" },
  { id: "m5", title: "芝浦工大トーク関連", category: "NOMURA", project: "歓びと感動学", status: "未着手", thisWeek: false, parentId: null, memo: "親タスク", dueDate: "" },
  { id: "m6", title: "かずさん人事連絡待ち", category: "NOMURA", project: "歓びと感動学", status: "未着手", thisWeek: false, parentId: "m5", memo: "", dueDate: "" },
  { id: "m7", title: "人事と連携したノムラのプレゼンにもなるような立て付けにする", category: "NOMURA", project: "歓びと感動学", status: "未着手", thisWeek: false, parentId: "m5", memo: "", dueDate: "" },
  { id: "m8", title: "感動学資料まとめ", category: "NOMURA", project: "歓びと感動学", status: "未着手", thisWeek: false, parentId: null, memo: "", dueDate: "" },
  { id: "m9", title: "訂正シール確認→確認後酒井さん連絡", category: "NOMURA", project: "歓びと感動学", status: "未着手", thisWeek: false, parentId: null, memo: "", dueDate: "" },
  { id: "m10", title: "なんとなくひきこもりと空間フォロー", category: "NOMURA", project: "学校空間リサーチ", status: "未着手", thisWeek: false, parentId: null, memo: "", dueDate: "" },
  { id: "m11", title: "ノムラの空間、竣工実績ベースに読み解いて、それを教育空間にパラフレーズするなら、のシステムというか資料作成しておくといいかも", category: "NOMURA", project: "学校空間リサーチ", status: "未着手", thisWeek: false, parentId: null, memo: "", dueDate: "" },
  { id: "m12", title: "記憶と脳の書籍読んでおく", category: "NOMURA", project: "記憶と空間リサーチ", status: "未着手", thisWeek: false, parentId: null, memo: "", dueDate: "" },
  { id: "m13", title: "Akariyaサンプル待ち", category: "NOMURA", project: "Other", status: "未着手", thisWeek: false, parentId: null, memo: "", dueDate: "" },
  { id: "m14", title: "8月伊藤亜紗さん？連絡", category: "NOMURA", project: "Other", status: "未着手", thisWeek: false, parentId: null, memo: "", dueDate: "" },

  // PRIVATE PJ
  { id: "p1", title: "婚姻届は7月19日提出に向けて調整", category: "PRIVATE", project: "結婚回り", status: "未着手", thisWeek: false, parentId: null, memo: "", dueDate: "2026-07-19" },
  { id: "p2", title: "結婚指輪刻印をティファニーに送る", category: "PRIVATE", project: "結婚回り", status: "未着手", thisWeek: false, parentId: null, memo: "", dueDate: "" },
  { id: "p3", title: "ゲンロン9月に提出", category: "PRIVATE", project: "結婚回り", status: "未着手", thisWeek: false, parentId: null, memo: "親タスク", dueDate: "" },
  { id: "p4", title: "社外活動申請", category: "PRIVATE", project: "結婚回り", status: "未着手", thisWeek: false, parentId: "p3", memo: "", dueDate: "" },
  { id: "p5", title: "6月6日の落款前とあと予定検討する", category: "PRIVATE", project: "京都西陣関連", status: "未着手", thisWeek: false, parentId: null, memo: "", dueDate: "2026-06-06" },
  { id: "p6", title: "6月4日定例に向けて資料作る", category: "PRIVATE", project: "GEA", status: "未着手", thisWeek: false, parentId: null, memo: "", dueDate: "2026-06-04" },
  { id: "p7", title: "SCOOP受け取りしたい", category: "PRIVATE", project: "GEA", status: "未着手", thisWeek: false, parentId: null, memo: "", dueDate: "" },
  { id: "p8", title: "ラグジュアリーとはなにか？", category: "PRIVATE", project: "被蜜空間研究", status: "未着手", thisWeek: false, parentId: null, memo: "", dueDate: "" },
  { id: "p9", title: "ムードボードについて調べておく", category: "PRIVATE", project: "被蜜空間研究", status: "未着手", thisWeek: false, parentId: null, memo: "", dueDate: "" },

  // Weekly Task column
  { id: "w1", title: "クリーニング受け取り", category: "PRIVATE", project: "Other", status: "未着手", thisWeek: true, parentId: null, memo: "Weekly Taskから取り込み", dueDate: "" },
  { id: "w2", title: "経費精算", category: "PRIVATE", project: "経費精算", status: "未着手", thisWeek: true, parentId: null, memo: "親タスク。Weekly Taskに表示", dueDate: "" },
  { id: "w3", title: "会議交際費申請", category: "PRIVATE", project: "経費精算", status: "未着手", thisWeek: true, parentId: "w2", memo: "", dueDate: "" },
  { id: "w4", title: "風HDMI無線登録", category: "PRIVATE", project: "経費精算", status: "未着手", thisWeek: true, parentId: "w2", memo: "", dueDate: "" },
  { id: "w5", title: "タクシー登録", category: "PRIVATE", project: "経費精算", status: "未着手", thisWeek: true, parentId: "w2", memo: "", dueDate: "" },
  { id: "w6", title: "AVPレンズ登録", category: "PRIVATE", project: "経費精算", status: "未着手", thisWeek: true, parentId: "w2", memo: "", dueDate: "" },
  { id: "w7", title: "ニンジャマスク買うといいかも", category: "PRIVATE", project: "Other", status: "未着手", thisWeek: true, parentId: null, memo: "", dueDate: "" },
  { id: "w8", title: "SIC訪問の件→いったん未来創研メンバーとミラノメンバーに聞く。先着10名でスケジューリングする→それ次第候補日作成で、須藤さん連絡", category: "NOMURA", project: "Other", status: "未着手", thisWeek: true, parentId: null, memo: "", dueDate: "" },
  { id: "w9", title: "ゲンロン編集部配本？", category: "PRIVATE", project: "Other", status: "未着手", thisWeek: true, parentId: null, memo: "", dueDate: "" },
  { id: "w10", title: "ToDo", category: "PRIVATE", project: "Other", status: "未着手", thisWeek: true, parentId: null, memo: "", dueDate: "" },
];

const SAMPLE_INBOX = [
  {
    id: "in1",
    title: "Notionから来た未分類メモ：展示会場の候補を確認",
    source: "Notion Inbox DB",
    createdAt: "2026-05-28",
  },
  {
    id: "in2",
    title: "Notionから来た未分類メモ：ラフスケッチを整理",
    source: "Notion Inbox DB",
    createdAt: "2026-05-28",
  },
];

const STORAGE_KEY = "notion-like-taskdb-prototype-v4";

function uid() {
  if (typeof crypto !== "undefined" && crypto.randomUUID) return crypto.randomUUID();
  return `id-${Date.now()}-${Math.random().toString(16).slice(2)}`;
}

// 指で触る機械か（マウスのホバーが無い画面）
function isCoarsePointer() {
  try { return window.matchMedia("(pointer: coarse)").matches; } catch { return false; }
}

function classNames(...items) {
  return items.filter(Boolean).join(" ");
}

function toneClasses(tone) {
  return TONE_MAP[tone] || TONE_MAP.neutral;
}

function normalizeTitle(title) {
  return title.trim().replace(/\s+/g, " ");
}

// ページ本文は Shift+Enter の改行を残す。
// 行内の連続空白だけ詰めて、改行はそのまま。
function normalizeBlockText(text) {
  return String(text ?? "")
    .split("\n")
    .map((line) => line.replace(/[^\S\n]+/g, " ").trim())
    .join("\n")
    .replace(/^\n+|\n+$/g, "");
}

function projectKey(category, project) {
  return `${category}::${project}`;
}

function getNthWeekdayDate(year, month, weekday, nth) {
  if (nth === -1) {
    const last = new Date(year, month + 1, 0);
    const diff = (last.getDay() - weekday + 7) % 7;
    return last.getDate() - diff;
  }
  const first = new Date(year, month, 1);
  const offset = (weekday - first.getDay() + 7) % 7;
  return 1 + offset + (nth - 1) * 7;
}

function dayDiff(aKey, bKey) {
  const a = new Date(`${aKey}T00:00:00`);
  const b = new Date(`${bKey}T00:00:00`);
  return Math.floor((b - a) / 86400000);
}

function matchesProjectRule(rule, date) {
  if (!rule || !rule.recurrence || rule.recurrence === "none") return false;
  const key = toDateKey(date);
  if (rule.recurrenceStart && key < rule.recurrenceStart) return false;
  if (rule.recurrenceEnd && key > rule.recurrenceEnd) return false;

  const day = date.getDay();
  if (rule.recurrence === "daily") return true;
  if (rule.recurrence === "weekdays") return day >= 1 && day <= 5;
  if (rule.recurrence === "weekly") return Number(rule.recurrenceDay ?? 1) === day;
  if (rule.recurrence === "biweekly") {
    const start = rule.recurrenceStart || toDateKey(new Date());
    return Number(rule.recurrenceDay ?? 1) === day && dayDiff(start, key) >= 0 && Math.floor(dayDiff(start, key) / 7) % 2 === 0;
  }
  if (rule.recurrence === "monthlyDate") {
    const d = date.getDate();
    const from = Number(rule.recurrenceDate ?? 1);
    if (rule.recurrenceDateTo != null) {
      const to = Number(rule.recurrenceDateTo);
      return from <= to ? d >= from && d <= to : d >= from || d <= to;
    }
    return d === from;
  }
  if (rule.recurrence === "monthlyDateRange") {
    const d = date.getDate();
    const from = Number(rule.recurrenceDateFrom ?? 1);
    const to = Number(rule.recurrenceDateTo ?? 1);
    return from <= to ? d >= from && d <= to : d >= from || d <= to;
  }
  if (rule.recurrence === "monthlyNthWeekday") {
    const targetDate = getNthWeekdayDate(date.getFullYear(), date.getMonth(), Number(rule.recurrenceDay ?? 1), Number(rule.recurrenceWeek ?? 1));
    return date.getDate() === targetDate;
  }
  return false;
}

function projectLabelFromKey(key) {
  const [category, ...rest] = key.split("::");
  return { category, project: rest.join("::") };
}

const FONT_OPTIONS = [
  { key: "sans", label: "ゴシック（標準）", css: 'system-ui, -apple-system, "Hiragino Kaku Gothic ProN", "Noto Sans JP", Meiryo, sans-serif' },
  { key: "mincho", label: "明朝", css: '"Hiragino Mincho ProN", "Yu Mincho", "Noto Serif JP", serif' },
  { key: "rounded", label: "丸ゴシック", css: '"Hiragino Maru Gothic ProN", "Quicksand", "Noto Sans JP", system-ui, sans-serif' },
  { key: "yugothic", label: "游ゴシック", css: '"Yu Gothic", "YuGothic", "Hiragino Kaku Gothic ProN", sans-serif' },
  { key: "mono", label: "等幅", css: 'ui-monospace, SFMono-Regular, Menlo, "Courier New", monospace' },
];

function normalizeTask(task) {
  return {
    dueDate: "",
    pinnedDate: "",
    today: false,
    todayOrder: null,
    weeklyOrder: null,
    recurrence: "none",
    recurrenceDay: null,
    recurrenceEnd: "",
    memo: "",
    status: "未着手",
    thisWeek: false,
    parentId: null,
    archived: false,
    scheduledDate: "",
    stock: false,
    stockViewId: null,
    style: null,
    blockType: "task",
    canvasX: null,
    canvasY: null,
    pageId: null,
    // 段組み: 同じ rowKey を持つブロックが横に並び、col が左からの位置。
    // colWidth はその列の取り分（既定 1）。列の全ブロックが同じ値を持つ。
    rowKey: null,
    col: 0,
    colWidth: null,
    codeLang: "",
    // 日付ブロックが見ている日（7days と同じ scheduledDate を指す）
    dayDate: "",
    // 並びのキー（全端末で揃える並び）。docs/task-sync-design.md の段 2。
    orderKey: null,
    ...task,
  };
}

// フォーカスモード: propsのバケツリレーを避けてContextで配る

// 選択状態。7days は SevenDayView→DayColumn→DayProjectGroup→DayTask と深いので
// props ではなく Context で配る。
const SelectionContext = React.createContext({ selectedIds: null, toggleTask: null, selectRange: null, noteAnchor: null, selectMany: null });
function useSelection() {
  return React.useContext(SelectionContext);
}

// Notion 風のブロック入力。Enter で下に新規ブロック、その直後に編集状態へ入る。
const BlockEditContext = React.createContext({ addBlockBelow: null, markForEdit: null, pendingEditId: null, claimPendingEdit: null, pendingKeepsText: null, pendingCaret: null });
function useBlockEdit() {
  return React.useContext(BlockEditContext);
}

// タスクを id で引く表と、PJ の箱の見出しの表。7days の行の札（どの箱のものか）を、
// 見出しの今の名前と色で出すのに使う。
const TaskMapContext = React.createContext({ byId: null, boxHeads: null });

// トグルの開閉。見た目だけの設定なので端末内に持ち、画面をまたいで分け合う。
// 本文・TRAY・7days・一覧のどこで閉じても、同じ行は同じ状態で出る。
const ToggleFoldContext = React.createContext({ foldedIds: null, toggleFold: null });
function useToggleFold() {
  return React.useContext(ToggleFoldContext);
}
// この行が「閉じたトグル」か。子を描くかどうかの判断に使う。
function useFolded(task) {
  const { foldedIds } = useToggleFold();
  const { types } = useBlockTypes();
  return !!types[blockTypeOf(task, types)]?.toggle && !!foldedIds?.has(task.id);
}

// コマンドの呼び出し文字。日本語入力のままでも打てるよう全角も受ける。
const SLASH_TRIGGERS = ["/", "／", "；", ";"];
function isSlashTrigger(ch) {
  return SLASH_TRIGGERS.includes(ch);
}

// コマンドの検出とメニュー操作。ブロックのエディタでも、列の「追加…」欄でも使う。
// onPick には選ばれたコマンドと、"/query" を取り除いた残りの文字列を渡す。
function useSlashQuery({ enabled = true, onPick, commands }) {
  const [slash, setSlash] = useState(null); // { from, query, index }
  const matches = slash ? matchSlashCommands(slash.query, commands) : [];

  // 入力のたびに開始位置と絞り込み語を追う
  function detect(value, caret) {
    if (!enabled) return;
    const at = caret ?? value.length;
    if (slash) {
      // トリガー文字が消えた、または空白が入ったら閉じる
      if (!isSlashTrigger(value[slash.from]) || at <= slash.from) { setSlash(null); return; }
      const q = value.slice(slash.from + 1, at);
      if (/\s/.test(q)) { setSlash(null); return; }
      setSlash({ ...slash, query: q, index: 0 });
      return;
    }
    if (!isSlashTrigger(value[at - 1])) return;
    // 行頭か空白の直後だけをコマンド開始とみなす
    const prev = value[at - 2];
    if (prev === undefined || /\s/.test(prev)) setSlash({ from: at - 1, query: "", index: 0 });
  }

  function pick(cmd, value) {
    const rest = (value.slice(0, slash.from) + value.slice(slash.from + 1 + slash.query.length)).trim();
    setSlash(null);
    onPick(cmd, rest);
  }

  // メニューが開いている間のキー操作。処理したら true を返す。
  function handleKeyDown(e, value) {
    if (!slash) return false;
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      if (matches.length) setSlash({ ...slash, index: (slash.index + (e.key === "ArrowDown" ? 1 : matches.length - 1)) % matches.length });
      return true;
    }
    if (e.key === "Enter") {
      e.preventDefault();
      const cmd = matches[slash.index];
      if (cmd) pick(cmd, value); else setSlash(null);
      return true;
    }
    if (e.key === "Escape") { e.preventDefault(); setSlash(null); return true; }
    return false;
  }

  return { slash, setSlash, matches, detect, pick, handleKeyDown };
}

// スラッシュコマンドの実行に必要なアプリ側の操作をブロックへ配る
const SlashContext = React.createContext(null);
function useSlash() {
  return React.useContext(SlashContext);
}

// DOM 順で前後のブロックへフォーカスを移す（全ビュー共通で data-task-id を持つ）
// 画面に並んでいる順で隣のブロックを探す。段組みがあるので、
// 配列の順ではなく DOM の順で見るのが正しい。
function adjacentBlockId(fromEl, dir) {
  if (!fromEl) return null;
  const all = Array.from(document.querySelectorAll("[data-task-id][tabindex]"));
  const i = all.indexOf(fromEl);
  if (i === -1) return null;
  return all[i + dir]?.getAttribute("data-task-id") || null;
}


// Supabase に置き場が無い（または足したばかりの）項目は、向こうから
// 空になって返ってくる。そのまま当てると ＋列の設定などが毎回ほどけるので、
// 手元に値があるほうを残す。
const MISSING_COLUMNS_KEY = "taskspace-known-missing-columns";
const ALL_OPTIONAL_COLUMNS = [
  "stock", "stock_view_id", "style", "block_type", "canvas_x", "canvas_y",
  "page_id", "row_key", "col_index", "col_width", "code_lang", "day_date", "order_key",
];
function isEmptyField(field, value) {
  // blockType は列が空のとき "task" になって返ってくる。これも「無し」と見る。
  if (field === "blockType") return !value || value === "task";
  return value === null || value === undefined || value === "" || value === 0 || value === false
    || (typeof value === "object" && !Array.isArray(value) && Object.keys(value).length === 0);
}
// remote: Supabase から来たタスク, local: いま手元にあるタスク
// hardFields: 列そのものが無い（向こうは何も知らない）→ 無条件に手元を残す
// softFields: 列が今回できた→ 向こうが空のときだけ手元を残す（一度きり）
export function mergeKeepingLocal(remote, local, hardFields, softFields) {
  if (!local) return remote;
  const out = { ...remote };
  for (const f of hardFields) out[f] = local[f];
  for (const f of softFields) {
    if (isEmptyField(f, remote[f]) && !isEmptyField(f, local[f])) out[f] = local[f];
  }
  return out;
}


// ブロックの並びは配列の順そのもの。Supabase は順番を持っていないので、
// 読み直すと並びが変わり、段組みの見出しまで入れ替わってしまう。
// この端末が知っている並びを正として、知らない行だけ後ろに足す。
export function restoreLocalOrder(remote, local) {
  const rank = new Map((local || []).map((t, i) => [t.id, i]));
  const known = [];
  const fresh = [];
  for (const t of remote) (rank.has(t.id) ? known : fresh).push(t);
  known.sort((a, b) => rank.get(a.id) - rank.get(b.id));
  return [...known, ...fresh];
}

// 自分がどれだけの幅をもらえているかを測る。
// 画面の幅で決めると、枠（ペイン）に分けたときに合わなくなる。
function useOwnWidth() {
  const ref = useRef(null);
  const [width, setWidth] = useState(0);
  useEffect(() => {
    const el = ref.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(([entry]) => {
      setWidth(Math.round(entry.contentRect.width));
    });
    ro.observe(el);
    setWidth(Math.round(el.getBoundingClientRect().width));
    return () => ro.disconnect();
  }, []);
  return [ref, width];
}

function focusAdjacentBlock(fromEl, dir) {
  const all = Array.from(document.querySelectorAll("[data-task-id][tabindex]"));
  const i = all.indexOf(fromEl);
  if (i === -1) return null;
  const next = all[i + dir];
  next?.focus();
  return next || null;
}

function App() {
  const [boot] = useState(() => {
    try {
      const raw = loadLocal();
      if (!raw) return { tasks: SAMPLE_TASKS, categories: DEFAULT_CATEGORIES, projectRules: DEFAULT_PROJECT_RULES, projectOrder: DEFAULT_PROJECT_ORDER, inboxItems: SAMPLE_INBOX };
      return {
        tasks: (raw.tasks || SAMPLE_TASKS).map(normalizeTask),
        categories: raw.categories || DEFAULT_CATEGORIES,
        projectRules: raw.projectRules || DEFAULT_PROJECT_RULES,
        projectOrder: raw.projectOrder || DEFAULT_PROJECT_ORDER,
        inboxItems: raw.inboxItems || SAMPLE_INBOX,
      };
    } catch {
      return { tasks: SAMPLE_TASKS, categories: DEFAULT_CATEGORIES, projectRules: DEFAULT_PROJECT_RULES, projectOrder: DEFAULT_PROJECT_ORDER, inboxItems: SAMPLE_INBOX };
    }
  });

  const [tasks, setTasks] = useState(boot.tasks);
  const [categories, setCategories] = useState(boot.categories);
  const [projectRules, setProjectRules] = useState(boot.projectRules || DEFAULT_PROJECT_RULES);
  const [projectOrder, setProjectOrder] = useState(boot.projectOrder || DEFAULT_PROJECT_ORDER);
  const [appTheme, setAppTheme] = useState(() => {
    try {
      const raw = localStorage.getItem("taskspace-app-theme");
      const parsed = raw ? JSON.parse(raw) : null;
      if (parsed?.bg && parsed?.text) return parsed;
    } catch { /* 壊れていたら既定 */ }
    return DEFAULT_APP_THEME;
  });
  const [appAccent, setAppAccent] = useState(() => {
    try {
      const saved = localStorage.getItem("taskspace-app-accent");
      if (isAccentColor(saved)) return saved;
    } catch { /* 保存が使えない場合も既定色で開く */ }
    return DEFAULT_APP_ACCENT;
  });
  useEffect(() => {
    document.documentElement.style.setProperty("--ts-accent", appAccent);
  }, [appAccent]);
  const persistAppAccent = useCallback((color) => {
    if (!isAccentColor(color)) return;
    setAppAccent(color);
    try { localStorage.setItem("taskspace-app-accent", color); } catch { /* quota */ }
    dbSaveSetting(APP_ACCENT_SETTING_KEY, color);
  }, []);

  // DragOverlay などルート div の外に出る要素にも効かせるため html 要素に置く
  useEffect(() => {
    const el = document.documentElement;
    el.style.setProperty("--ts-bg", appTheme.bg);
    el.style.setProperty("--ts-text", appTheme.text);
    // 明るい背景では補助文字が沈むので濃度を上げる
    const lightBg = relativeLuminance(appTheme.bg) > 0.4;
    const ink = lightBg
      ? { 200: "92%", 300: "84%", 400: "72%", 500: "60%", 600: "48%", 700: "36%" }
      : { 200: "88%", 300: "76%", 400: "62%", 500: "48%", 600: "36%", 700: "26%" };
    Object.entries(ink).forEach(([k, v]) => el.style.setProperty(`--ts-ink-${k}`, v));
  }, [appTheme]);

  const persistAppTheme = useCallback((next) => {
    setAppTheme(next);
    try { localStorage.setItem("taskspace-app-theme", JSON.stringify(next)); } catch { /* quota */ }
    dbSaveSetting(APP_THEME_SETTING_KEY, JSON.stringify(next));
  }, []);

  const [customBlockTypes, setCustomBlockTypes] = useState(() => {
    try {
      const raw = localStorage.getItem("taskspace-custom-block-types");
      const parsed = raw ? JSON.parse(raw) : null;
      if (Array.isArray(parsed)) return parsed;
    } catch { /* 壊れていたら既定 */ }
    return DEFAULT_CUSTOM_TYPES;
  });
  const persistCustomTypes = useCallback((next) => {
    setCustomBlockTypes(next);
    try { localStorage.setItem("taskspace-custom-block-types", JSON.stringify(next)); } catch { /* quota */ }
    dbSaveSetting(CUSTOM_TYPES_SETTING_KEY, JSON.stringify(next));
  }, []);
  const blockTypesValue = useMemo(() => ({
    types: buildBlockTypes(customBlockTypes),
    customTypes: customBlockTypes,
    saveCustomTypes: persistCustomTypes,
  }), [customBlockTypes, persistCustomTypes]);

  const [stockViews, setStockViews] = useState(() => {
    try {
      const raw = localStorage.getItem("taskspace-stock-views");
      const parsed = raw ? JSON.parse(raw) : null;
      if (Array.isArray(parsed) && parsed.length) return parsed;
    } catch { /* 壊れていたら既定に戻す */ }
    return DEFAULT_STOCK_VIEWS;
  });

  // ビュー定義は app_settings に載せて全端末で共有する
  const persistStockViews = useCallback((next) => {
    setStockViews(next);
    try { localStorage.setItem("taskspace-stock-views", JSON.stringify(next)); } catch { /* quota */ }
    dbSaveSetting(STOCK_VIEWS_SETTING_KEY, JSON.stringify(next));
  }, []);
  const [inboxItems, setInboxItems] = useState(boot.inboxItems || SAMPLE_INBOX);
  const [search, setSearch] = useState("");
  const [showDone, setShowDone] = useState(true);
  const [weeklyFlat, setWeeklyFlat] = useState(false);
  const [selectedTaskId, setSelectedTaskId] = useState(null);
  const [pendingEditId, setPendingEditId] = useState(null);
  const [selectedProject, setSelectedProject] = useState(null);
  const [quickMemo, setQuickMemo] = useState("");
  const [quickCategory, setQuickCategory] = useState(boot.categories[0]?.key || "NOMLAB");
  const [quickProject, setQuickProject] = useState("空間シンクタンク");
  const [collapsed, setCollapsed] = useState({});
  // トグルの開閉は全ビュー共通。以前は本文（BlockArea）だけが持っていたので、
  // TRAY や 7days でトグルにしても開閉できなかった。
  const [foldedIds, setFoldedIds] = useState(() => {
    try { return new Set(JSON.parse(localStorage.getItem("taskspace-page-collapsed") || "[]")); }
    catch { return new Set(); }
  });
  const toggleFold = useCallback((id) => {
    setFoldedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id); else next.add(id);
      try { localStorage.setItem("taskspace-page-collapsed", JSON.stringify([...next])); } catch { /* quota */ }
      return next;
    });
  }, []);
  const toggleFoldValue = useMemo(() => ({ foldedIds, toggleFold }), [foldedIds, toggleFold]);
  // 知らせは Sonner に任せる。重ねて出せて、押して閉じられて、
  // 待つあいだも出せる。呼び名は setToast のまま（呼び出しが90か所あるので）。
  function setToast(msg, options) {
    if (!msg) return;
    toast(msg, options);
  }
  const [history, setHistory] = useState({ past: [], future: [] });
  // 取り消しの履歴の最新。書き込みの直後に続けて取り消しても（打ちかけの字を
  // 保存してすぐ Ctrl+Z など）、描画を待たずに正しい1手を戻せるよう、こちらを正とする。
  const historyRef = useRef(history);
  function setHistoryNow(next) {
    historyRef.current = next;
    setHistory(next);
  }
  // 取り消し・やり直しをした回数。編集中の行が、戻った中身を取り込む合図にする。
  const [historyEpoch, setHistoryEpoch] = useState(0);
  const [showColumnsPanel, setShowColumnsPanel] = useState(false);
  const [showSettingsPanel, setShowSettingsPanel] = useState(false);
  // 新しい版が届いて、読み直せば切り替わる状態。↻ に印を出す。
  const [updateReady, setUpdateReady] = useState(false);
  // ↻ を押して、新しい版の取り込みを待っているところ
  const [reloading, setReloading] = useState(false);
  // 配信のあと、一度のリロードでは古い版のまま開く。起動直後に新しい版が
  // 主導権を握ったら読み直す（触ったあとなら、画面を離れたときに）。
  useEffect(() => followUpdates({ onReady: () => setUpdateReady(true) }), []);
  const [quickAddOpen, setQuickAddOpen] = useState(false);
  const [quickAddMode, setQuickAddMode] = useState("note");
  const [quickAddTitle, setQuickAddTitle] = useState("");
  const quickAddInputRef = useRef(null);
  const quickAddVoice = useVoiceInput({ enabled: quickAddOpen && quickAddMode === "note", value: quickAddTitle, onText: setQuickAddTitle, inputRef: quickAddInputRef });
  const [quickAddSketch, setQuickAddSketch] = useState(readSketchDraft);
  const [sketchSaving, setSketchSaving] = useState(false);
  const [sketchMessage, setSketchMessage] = useState("");
  const sketchUploadRef = useRef(null), sketchUploadedRef = useRef(null);
  useEffect(() => () => { sketchUploadRef.current?.abort(); sketchUploadRef.current = null; }, []);
  function changeSketch(strokes) {
    setQuickAddSketch(strokes);
    if (strokes.length) rememberKind("memo");
    setSketchMessage("");
    try {
      if (strokes.length) localStorage.setItem(SKETCH_DRAFT_KEY, JSON.stringify(strokes));
      else localStorage.removeItem(SKETCH_DRAFT_KEY);
    } catch { setSketchMessage("下書きを端末に保存できません。画面を閉じずにメモへ追加してください。"); }
  }
  function closeQuickAdd() {
    quickAddVoice.cancel();
    const controller = sketchUploadRef.current;
    sketchUploadRef.current = null;
    controller?.abort();
    setSketchSaving(false);
    setSketchMessage("");
    setQuickAddOpen(false);
    setQuickAddTitle("");
  }
  // 追加したタスクをいつに置くか。既定は今日。
  const [quickAddWhen, setQuickAddWhen] = useState(() => toDateKey(new Date()));
  // 入力欄の高さ。つまんで変えたら覚えておく。
  const [quickAddHeight, setQuickAddHeight] = useState(() => {
    try {
      const saved = Number(localStorage.getItem(QUICK_ADD_HEIGHT_KEY));
      return saved >= 72 ? saved : QUICK_ADD_HEIGHT;
    } catch { return QUICK_ADD_HEIGHT; }
  });
  const [showMovePanel, setShowMovePanel] = useState(false);
  const [zoom, setZoom] = useState(() => parseFloat(localStorage.getItem("taskspace-zoom") || "1"));
  const [fontSize, setFontSize] = useState(() => parseFloat(localStorage.getItem("taskspace-fontsize") || "1.2"));
  const [notionToken, setNotionToken] = useState(() => localStorage.getItem("taskspace-notion-token") || "");
  const [notionDbId, setNotionDbId] = useState(() => localStorage.getItem("taskspace-notion-dbid") || "");
  const [notionSyncing, setNotionSyncing] = useState(false);
  const [notionLastSync, setNotionLastSync] = useState(() => localStorage.getItem("taskspace-notion-last-sync") || "");
  const [notionError, setNotionError] = useState(null);
  const [notionAutoSync, setNotionAutoSync] = useState(() => localStorage.getItem("taskspace-notion-auto") !== "off");
  const [leftPanelHorizontal, setLeftPanelHorizontal] = useState(() => localStorage.getItem("taskspace-left-horizontal") === "true");
  const [panelOrder, setPanelOrder] = useState(() => {
    try { return JSON.parse(localStorage.getItem("taskspace-panel-order") || "null") || ["7days", "tray", "calendar"]; } catch { return ["7days", "tray", "calendar"]; }
  });
  // 下の段のどれを出すか。消すのではなく、しまっておくだけ。
  // 中のタスクはそのまま残るので、いつでも戻せる。
  const [hiddenPanels, setHiddenPanels] = useState(() => {
    // STOCK はボードのブロックから触れるので、下の段では既定でしまっておく
    try {
      const raw = localStorage.getItem("taskspace-hidden-panels");
      return new Set(raw ? JSON.parse(raw) : ["stock"]);
    } catch { return new Set(["stock"]); }
  });
  function togglePanel(key) {
    setHiddenPanels((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key); else next.add(key);
      try { localStorage.setItem("taskspace-hidden-panels", JSON.stringify([...next])); } catch { /* quota */ }
      return next;
    });
  }

  // PJボードをやめたあと、タスクに残っている Category / Project を外す。
  // 消すのではなく所属を外すだけなので、親子も中身もそのまま。
  const [confirmUnproject, setConfirmUnproject] = useState(false);
  function moveProjectTasksToTray() {
    // 保管済みも含めて外す。箱はタスクの Category / Project から
    // 組み立てられるので、1件でも残っていると箱が消えない。
    const targets = tasks.filter((t) => t.category || t.project);
    // 中身が空でも、箱（プロジェクトの定義）が残っていれば片付ける。
    // ここで止めると、空の箱だけが消せなくなる。
    const boxes = Object.keys(projectOrder || {}).reduce((n, k) => n + (projectOrder[k]?.length || 0), 0)
      + Object.keys(projectRules || {}).length;
    if (!targets.length && !boxes) { setToast("片付けるものがありません"); return; }
    const ids = new Set(targets.map((t) => t.id));
    commitState((current) => ({
      ...current,
      tasks: (current.tasks || []).map((t) => (
        ids.has(t.id) ? { ...t, category: "", project: "", plain: true, stock: false, stockViewId: null } : t
      )),
      // プロジェクトの定義も空にする。中身を出したあとの空の箱を残さない。
      projectRules: {},
      projectOrder: {},
    }));
    setToast(targets.length
      ? `${targets.length}件を TRAY に移し、プロジェクトを消しました（取り消せます）`
      : "空のプロジェクトを消しました（取り消せます）");
    setConfirmUnproject(false);
  }

  const DEFAULT_SECTION_LABELS = { tray: "TRAY", today: "Today", weekly: "Weekly List", "7days": "7Days", calendar: "Calendar" };
  const [sectionLabels, setSectionLabels] = useState(() => {
    try { return { ...DEFAULT_SECTION_LABELS, ...JSON.parse(localStorage.getItem("taskspace-section-labels") || "{}") }; } catch { return DEFAULT_SECTION_LABELS; }
  });
  function updateSectionLabel(key, label) {
    setSectionLabels((prev) => {
      const next = { ...prev, [key]: label };
      localStorage.setItem("taskspace-section-labels", JSON.stringify(next));
      return next;
    });
  }
  function movePanelSection(key, dir) {
    setPanelOrder((prev) => {
      const idx = prev.indexOf(key);
      if (idx < 0) return prev;
      const next = [...prev];
      const swap = idx + dir;
      if (swap < 0 || swap >= next.length) return prev;
      [next[idx], next[swap]] = [next[swap], next[idx]];
      localStorage.setItem("taskspace-panel-order", JSON.stringify(next));
      return next;
    });
  }
  const [newColumn, setNewColumn] = useState({ key: "NEW", label: "NEW PJ", tone: "green" });
  const [calendarMonth, setCalendarMonth] = useState(() => { const n = new Date(); return new Date(n.getFullYear(), n.getMonth(), 1); });
  const [mobileView, setMobileView] = useState("board");
  const [show7Days, setShow7Days] = useState(() => localStorage.getItem("taskspace-show7days") !== "false");
  const [show5col, setShow5col] = useState(() => localStorage.getItem("taskspace-show5col") !== "false");
  const [appFont, setAppFont] = useState(() => localStorage.getItem("taskspace-font") || "sans");
  const appFontCss = (FONT_OPTIONS.find((f) => f.key === appFont) || FONT_OPTIONS[0]).css;
  // md(768px)以上か。5列ビューと通常ビューを排他マウントし、ドラッグID重複を防ぐ
  const [isDesktop, setIsDesktop] = useState(() => typeof window !== "undefined" && window.matchMedia("(min-width: 768px)").matches);
  useEffect(() => {
    const mq = window.matchMedia("(min-width: 768px)");
    const handler = (e) => setIsDesktop(e.matches);
    mq.addEventListener("change", handler);
    return () => mq.removeEventListener("change", handler);
  }, []);
  const use5col = true; // 7days上 + Board下 固定レイアウト
  const [viewMode, setViewMode] = useState(() => localStorage.getItem("taskspace-view-mode") || "list");
  useEffect(() => { localStorage.setItem("taskspace-view-mode", viewMode); }, [viewMode]);
  const [activeDrag, setActiveDrag] = useState(null); // { type, id, data }
  const [selectMode, setSelectMode] = useState(false);
  const [selectedIds, setSelectedIds] = useState(new Set());
  const [selectedTrayIds, setSelectedTrayIds] = useState(new Set());

  const mouseSensor = useSensor(MouseSensor, { activationConstraint: { distance: 6 } });
  // 指でも動かせるようにする。長押ししてから運ぶ形にしないと、
  // 画面を縦にスクロールするつもりがブロックを掴んでしまう。
  const touchSensor = useSensor(TouchSensor, { activationConstraint: { delay: 260, tolerance: 10 } });
  const sensors = useSensors(mouseSensor, touchSensor);

  function handleDragStart({ active }) {
    setActiveDrag(active.data.current || null);
    // long-press context menu timer をキャンセル（ドラッグ開始と競合するため）
    if (typeof window.__taskspaceLongPressCancel === "function") {
      window.__taskspaceLongPressCancel();
    }
  }

  // セレクトモード時はbodyにクラスを付与してCSS側でtouch-action: noneを適用
  useEffect(() => {
    document.body.classList.toggle('ts-drag-mode', selectMode);
  }, [selectMode]);

  // 複数選択したまま、その中の1件を掴んだときは選択分をまとめて移動する。
  // 行き先が一意に決まるドロップ先だけを対象にし、決められない場合は false を返して
  // 従来の単体処理（並べ替え・親子化など）にそのまま任せる。
  function applyBulkDrop(ids, dst) {
    const tKey = toDateKey(new Date());
    let patch = null;
    let label = "";

    if (dst.type === "day-header") {
      patch = { scheduledDate: dst.date, dueDate: dst.date, today: false, thisWeek: false, parentId: null };
      label = `${dst.label}の終日`;
    } else if (dst.type === "day-column") {
      patch = { scheduledDate: dst.date, today: false, thisWeek: false, parentId: null, category: "", project: "" };
      label = dst.date === tKey ? "今日" : dst.label;
    } else if (dst.type === "today") {
      patch = { scheduledDate: tKey, today: false, thisWeek: false };
      label = "Today";
    } else if (dst.type === "weekly") {
      patch = { thisWeek: true, today: false, scheduledDate: "" };
      label = "Weekly";
    } else if (dst.type === "stock-zone") {
      patch = { stock: true, stockViewId: dst.viewId, scheduledDate: "", today: false, thisWeek: false };
      label = stockViews.find((v) => v.id === dst.viewId)?.name || "STOCK";
    } else if (dst.type === "project") {
      patch = { category: dst.category, project: dst.project, parentId: null, stock: false };
      label = `${dst.category} / ${dst.project}`;
    } else if (dst.type === "page-zone" || dst.type === "page-block") {
      // ブロック本文へは、親子をそのまま連れて移す
      const target = dst.type === "page-block" ? taskMap.get(dst.id) : null;
      const pageId = dst.type === "page-zone" ? dst.pageId : target?.pageId;
      if (!pageId || (target && ids.includes(target.id))) return false;
      return moveSubtreesIntoPage(ids, pageId, target);
    } else if (dst.type === "task" || dst.type === "task-in-day" || dst.type === "task-in-today" || dst.type === "task-in-weekly") {
      // タスクの上に落とした場合は「そのタスクと同じ場所」へ揃える（親子化はしない）
      const target = taskMap.get(dst.id);
      if (!target || ids.includes(dst.id)) return false;
      if (dst.type === "task-in-day") {
        patch = { scheduledDate: dayOfTask(target), today: false, thisWeek: false, parentId: null, category: "", project: "" };
        label = "同じ日";
      } else if (dst.type === "task-in-today") {
        patch = { scheduledDate: tKey, today: false, thisWeek: false };
        label = "Today";
      } else if (dst.type === "task-in-weekly") {
        patch = { thisWeek: true, today: false, scheduledDate: "" };
        label = "Weekly";
      } else {
        patch = { category: target.category, project: target.project, parentId: null };
        label = `${target.category} / ${target.project}`;
      }
    }

    if (!patch) return false;
    const idSet = new Set(ids);
    const toDay = dst.type === "day-column" || dst.type === "task-in-day";
    commitTasks((prev) => prev.map((t) => {
      if (!idSet.has(t.id)) return t;
      // 箱の中のタスクは、まとめて日へ落としても箱に置いたまま、日付だけ付ける
      if (toDay && isBoxTask(t)) return { ...t, scheduledDate: patch.scheduledDate, today: false, thisWeek: false };
      // 曜日の列へまとめて落としたときも、プロジェクトのタスクはプロジェクトを保つ
      const keep = dst.type === "day-column" && t.category && t.project ? { category: t.category, project: t.project } : {};
      return { ...t, ...patch, ...keep };
    }));
    setToast(`${ids.length}件を${label}に移動しました`);
    return true;
  }

  // 選んだタスクを、ぶら下がっている子ごとブロック本文へ移す。
  // 子を置いてくると、親だけ移って中身が TRAY や STOCK に残ってしまう。
  function moveSubtreesIntoPage(ids, pageId, target) {
    const moved = new Set();
    for (const id of ids) {
      if (!taskMap.has(id)) continue;
      moved.add(id);
      collectDescendantIds(id).forEach((d) => moved.add(d));
    }
    if (!moved.size) return false;

    const shape = {
      rowKey: target?.rowKey ?? null,
      col: target?.col ?? 0,
      colWidth: target?.colWidth ?? null,
    };

    commitTasks((prev) => {
      const order = new Map(prev.map((t, i) => [t.id, i]));
      const picked = prev
        .filter((t) => moved.has(t.id))
        .sort((a, b) => (order.get(a.id) ?? 0) - (order.get(b.id) ?? 0))
        .map((t) => {
          // 選んだ塊の外に親がいるものだけ、根として切り離す。
          // 塊の中の親子はそのまま保つ。
          const isRoot = !t.parentId || !moved.has(t.parentId);
          return {
            ...t,
            ...intoPage(t, pageId),
            ...shape,
            parentId: isRoot ? (target?.parentId ?? null) : t.parentId,
          };
        });

      const rest = prev.filter((t) => !moved.has(t.id));
      const at = target ? rest.findIndex((t) => t.id === target.id) : -1;
      const next = [...rest];
      next.splice(at < 0 ? next.length : at + 1, 0, ...picked);
      return next;
    });
    setToast(`${moved.size}件をブロックに移しました`);
    return true;
  }

  function handleDragEnd({ active, over, delta, activatorEvent }) {
    setActiveDrag(null);
    if (!over) return;
    const src = active.data.current;
    const dst = over.data.current;
    if (!src || !dst) return;

    if (src.type === "task" && selectedIds.size > 1 && selectedIds.has(src.id)) {
      if (applyBulkDrop([...selectedIds], dst)) return;
    }

    // ドラッグアイテムの中心Y とドロップ先要素の中央Y を比較して上/下半分を判定
    function isBottomHalf() {
      if (!over.rect) return false;
      const midY = over.rect.top + over.rect.height / 2;
      const draggedRect = active.rect?.current?.translated;
      const pointerY = draggedRect
        ? draggedRect.top + draggedRect.height / 2
        : midY;
      return pointerY > midY;
    }

    // ページ本文は指の位置で決める。画面に出している線と同じ基準にしないと、
    // 線の場所と実際に入る場所がずれる。
    // 指で触ったときは clientX がイベント直下に無く、touches の中にいる。
    // 0 として扱うと左端に落としたことになり、並べ替えのつもりが列になる。
    const startPoint = (() => {
      const e = activatorEvent;
      if (!e) return null;
      if (typeof e.clientX === "number") return { x: e.clientX, y: e.clientY };
      const t = e.touches?.[0] || e.changedTouches?.[0];
      return t ? { x: t.clientX, y: t.clientY } : null;
    })();
    const pointer = startPoint && delta
      ? { x: startPoint.x + delta.x, y: startPoint.y + delta.y }
      : null;

    // 落とした相手の左端／右端なら、そこに新しい列を起こす（Notion と同じ）。
    // 真ん中なら 0 を返して、ふつうの並べ替えに任せる。
    function dropSide() {
      if (!over.rect || !pointer) return 0;
      const r = over.rect;
      const edge = Math.min(r.width * 0.3, 140);
      if (pointer.x < r.left + edge) return -1;
      if (pointer.x > r.right - edge) return 1;
      return 0;
    }
    const pointerBelowMiddle = () =>
      pointer && over.rect ? pointer.y > over.rect.top + over.rect.height / 2 : isBottomHalf();

    // 7days の行は、上下の端なら「その前後に差し込む」、真ん中なら「子にする」。
    // 端は細すぎると狙えないので、行の高さの35%（上限14px）を帯にする。
    function dayDropEdge() {
      if (!over.rect) return 0;
      const r = over.rect;
      const y = pointer ? pointer.y : r.top + r.height / 2;
      const band = Math.min(r.height * 0.35, 14);
      if (y < r.top + band) return -1;
      if (y > r.bottom - band) return 1;
      return 0;
    }

    // トグルの真ん中に落としたら、その中に入れる。
    // 上下の端に落としたときは、これまで通り前後に並べる。
    function dropsInsideToggle() {
      if (!pointer || !over.rect) return false;
      const target = taskMap.get(dst.id);
      if (target?.blockType !== "toggle") return false;
      const r = over.rect;
      const edge = Math.min(r.height * 0.3, 12);
      return pointer.y > r.top + edge && pointer.y < r.bottom - edge;
    }

    // Tray item reorder within tray
    if (src.type === "tray" && dst.type === "tray" && src.id !== dst.id) {
      moveInboxItem(src.id, dst.id);
      return;
    }

    // Tray → Today (列全体 or Today内のタスクカード上にドロップした場合も同様に処理)
    if (src.type === "tray" && (dst.type === "today" || dst.type === "task-in-today")) {
      acceptInboxItem(src.id, "", "", { today: true, plain: true });
      setToast("TRAYからTodayにカテゴリなしタスクとして追加しました");
      return;
    }

    // Tray → Weekly (列全体 or Weekly内のタスクカード上にドロップした場合も同様に処理)
    if (src.type === "tray" && (dst.type === "weekly" || dst.type === "task-in-weekly")) {
      acceptInboxItem(src.id, "", "", { thisWeek: true, plain: true });
      setToast("TRAYからWeeklyにカテゴリなしタスクとして追加しました");
      return;
    }

    // Tray → Project (プロジェクト枠 or その中のタスク上にドロップした場合も処理)
    if (src.type === "tray" && dst.type === "project") {
      acceptInboxItem(src.id, dst.category, dst.project);
      return;
    }
    if (src.type === "tray" && dst.type === "task") {
      const target = taskMap.get(dst.id);
      if (target) acceptInboxItem(src.id, target.category, target.project);
      return;
    }

    // Task → Today (scheduledDate=今日 に集約)
    if (src.type === "task" && dst.type === "today") {
      const tKey = toDateKey(new Date());
      upsertTask({ id: src.id, scheduledDate: tKey, today: false, thisWeek: false });
      setToast("Todayに追加しました");
      return;
    }

    // Task → Weekly (今週・曜日未指定 = scheduledDateクリア + thisWeek)
    if (src.type === "task" && dst.type === "weekly") {
      const relatedIds = [src.id, ...collectAncestorIds(src.id), ...collectDescendantIds(src.id)];
      commitTasks((prev) => prev.map((t) => relatedIds.includes(t.id) ? { ...t, thisWeek: true, today: false, scheduledDate: "" } : t));
      setToast("Weekly Taskに追加しました");
      return;
    }

    // Task reorder / parent-child within Today
    if (src.type === "task" && dst.type === "task-in-today" && src.id !== dst.id) {
      const dragged = taskMap.get(src.id);
      const tKey = toDateKey(new Date());
      // 今日でないタスクを Today タスクにドロップ → Today(今日)に配置（排他）
      if (!schedIsToday(dragged, tKey)) {
        upsertTask({ id: src.id, scheduledDate: tKey, today: false, thisWeek: false });
        setToast("Todayに移動しました");
        return;
      }
      // 自分の親にドロップ → 並列化（親子解除）
      if (dragged?.parentId === dst.id) {
        const parent = taskMap.get(dst.id);
        upsertTask({ id: src.id, parentId: parent?.parentId ?? null });
        setToast("並列化：親子を解除しました");
        return;
      }
      if (isBottomHalf()) {
        const target = taskMap.get(dst.id);
        if (target && dragged && target.parentId !== src.id) {
          if (taskDepth(dst.id) >= MAX_DEPTH) { setToast("これ以上深い階層は作れません"); return; }
          // Today内では category/project は変えず parentId のみ変更
          upsertTask({ id: src.id, parentId: dst.id });
          setToast(`親子化：「${target.title}」の子タスクにしました`);
          return;
        }
      }
      moveTodayTask(src.id, dst.id);
      return;
    }

    // Task reorder / parent-child within Weekly
    if (src.type === "task" && dst.type === "task-in-weekly" && src.id !== dst.id) {
      const dragged = taskMap.get(src.id);
      const tKey = toDateKey(new Date());
      // 今日タスクを Weekly タスクにドロップ → Weekly(曜日未指定)に移動（排他）
      if (schedIsToday(dragged, tKey)) {
        upsertTask({ id: src.id, thisWeek: true, today: false, scheduledDate: "" });
        setToast("Weeklyに移動しました");
        return;
      }
      // 自分の親にドロップ → 並列化（親子解除）
      if (dragged?.parentId === dst.id) {
        const parent = taskMap.get(dst.id);
        upsertTask({ id: src.id, parentId: parent?.parentId ?? null });
        setToast("並列化：親子を解除しました");
        return;
      }
      if (isBottomHalf()) {
        const target = taskMap.get(dst.id);
        if (target && dragged && target.parentId !== src.id) {
          if (taskDepth(dst.id) >= MAX_DEPTH) { setToast("これ以上深い階層は作れません"); return; }
          // Weekly内では category/project は変えず parentId のみ変更
          upsertTask({ id: src.id, parentId: dst.id });
          setToast(`親子化：「${target.title}」の子タスクにしました`);
          return;
        }
      }
      moveWeeklyTask(src.id, dst.id);
      return;
    }

    // Task → Project (drop on project zone or on another task in a project)
    if (src.type === "task" && dst.type === "project") {
      const task = taskMap.get(src.id);
      if (!task) return;
      upsertTask({ id: src.id, category: dst.category, project: dst.project, parentId: null, stock: false });
      setToast(task.parentId ? `親子解除：${dst.category} / ${dst.project} の並列タスクにしました` : `移動：${dst.category} / ${dst.project} に変更しました`);
      return;
    }

    // Task dropped on another task (parent-child or cross-project move)
    if (src.type === "task" && dst.type === "task" && src.id !== dst.id) {
      const droppedOn = taskMap.get(dst.id);
      const dragged = taskMap.get(src.id);
      if (!droppedOn || !dragged) return;
      if (droppedOn.parentId === src.id) return; // avoid cycle
      // 自分の親にドロップ → 並列化（親子解除）
      if (dragged.parentId === dst.id) {
        upsertTask({ id: src.id, parentId: droppedOn.parentId ?? null });
        setToast("並列化：親子を解除しました");
        return;
      }
      const movedAcrossProject = dragged.category !== droppedOn.category || dragged.project !== droppedOn.project;
      if (movedAcrossProject) {
        upsertTask({ id: src.id, parentId: null, category: droppedOn.category, project: droppedOn.project });
        setToast(`移動：${droppedOn.category} / ${droppedOn.project} の並列タスクにしました`);
      } else {
        if (isBottomHalf()) {
          if (taskDepth(dst.id) >= MAX_DEPTH) { setToast("これ以上深い階層は作れません"); return; }
          upsertTask({ id: src.id, parentId: dst.id, category: droppedOn.category, project: droppedOn.project });
          setToast(`親子化：「${droppedOn.title}」の子タスクにしました`);
        } else {
          moveProjectTask(src.id, dst.id, true);
        }
      }
      return;
    }

    // Task → 別タスク(7Days内) : 真ん中なら親子化、上下の端ならその前後に差し込む
    if (src.type === "task" && dst.type === "task-in-day" && src.id !== dst.id) {
      const target = taskMap.get(dst.id);
      const dragged = taskMap.get(src.id);
      if (!target || !dragged) return;
      // 箱の中のタスク（子も含む）は、落とした日に出すだけ（箱からは出さない）
      if (isBoxTask(dragged)) {
        const day = dayOfTask(target);
        if (day) {
          scheduleInPlace(dragged, day);
          setToast("その日にも出しました（箱にも残っています）");
        }
        return;
      }
      // 循環防止：対象が自分の子孫なら無視
      if (collectDescendantIds(src.id).includes(dst.id)) return;
      const edge = dayDropEdge();
      if (edge) {
        moveDayTask(src.id, dst.id, edge > 0);
        return;
      }
      if (taskDepth(dst.id) >= MAX_DEPTH) { setToast("これ以上深い階層は作れません"); return; }
      // 子として紐付け。scheduledDate はクリア（親配下に表示）。
      // プロジェクトのタスクなら、自分のプロジェクトを保つ（札で分かるように）。無ければ親のを継ぐ。
      const ownProject = !!(dragged.category && dragged.project);
      upsertTask({
        id: src.id, parentId: dst.id,
        category: ownProject ? dragged.category : target.category,
        project: ownProject ? dragged.project : target.project,
        ...pjTagPatch(dragged),
        scheduledDate: "", today: false, thisWeek: false, ...OUT_OF_PAGE,
      });
      setToast(`親子化：「${target.title}」の子タスクにしました`);
      return;
    }

    // Task → 7-day column
    // scheduledDate を唯一の源として配置。legacy フラグ(today/thisWeek)はクリア。
    // プロジェクトのタスクは、プロジェクトに紐づいたまま日に置く（日の列では名前の後ろに
    // プロジェクトの札が付く）。以前はプロジェクトから外していたので、どの案件のものか分からなくなった。
    if (src.type === "task" && dst.type === "day-column") {
      const tKey = toDateKey(new Date());
      const dragged = taskMap.get(src.id);
      if (isBoxTask(dragged)) {
        scheduleInPlace(dragged, dst.date);
        setToast(`${dst.date === tKey ? "今日" : dst.label}にも出しました（箱にも残っています）`);
        return;
      }
      const keepProject = !!(dragged?.category && dragged?.project);
      // 本文から持ってきた場合は、本文の持ち物（ページ・段組み）を外す
      upsertTask({
        id: src.id, scheduledDate: dst.date, today: false, thisWeek: false, parentId: null,
        ...(keepProject ? {} : { category: "", project: "" }),
        ...pjTagPatch(dragged),
        ...OUT_OF_PAGE,
      });
      const where = dst.date === tKey ? "今日" : dst.label;
      setToast(keepProject ? `${where}に配置しました（${dragged.project} のまま）` : `${where}に配置しました`);
      return;
    }

    // Task → 日付のヘッダー：その日の「終日」の帯にする
    if (src.type === "task" && dst.type === "day-header") {
      upsertTask({
        id: src.id, scheduledDate: dst.date, dueDate: dst.date,
        today: false, thisWeek: false, parentId: null, ...OUT_OF_PAGE,
      });
      setToast(`${dst.label}の終日にしました（帯の端をドラッグで日をまたげます）`);
      return;
    }

    // Tray item dropped into tray drop zone
    // ページ内のブロック並べ替え。落とした相手の上半分なら前、下半分なら後ろ。
    if (src.type === "task" && dst.type === "page-block" && src.id !== dst.id) {
      // 自分の子孫の上には落とせない。落とすと自分が自分の親になる。
      if (collectDescendantIds(src.id).includes(dst.id)) return;
      const side = dropSide();
      if (side) {
        movePageBlockToNewColumn(src.id, dst.id, side);
        setToast(side < 0 ? "左に列を作りました" : "右に列を作りました");
      } else if (dropsInsideToggle()) {
        const target = taskMap.get(dst.id);
        if (collectDescendantIds(src.id).includes(dst.id)) return; // 自分の中には入れない
        commitTasks((prev) => prev.map((t) => (
          t.id === src.id
            ? { ...t, ...intoPage(t, target.pageId), parentId: dst.id, rowKey: null, col: 0, colWidth: null }
            : t
        )));
        setToast("トグルの中に入れました");
      } else if (
        collectDescendantIds(src.id).length
        && taskMap.get(src.id)?.pageId !== taskMap.get(dst.id)?.pageId
      ) {
        // 子を持ったまま外から入ってきたときは、木ごと移す
        moveSubtreesIntoPage([src.id], taskMap.get(dst.id)?.pageId, taskMap.get(dst.id));
      } else {
        movePageBlock(src.id, dst.id, pointerBelowMiddle());
      }
      return;
    }

    // 本文の余白に落とす: そのページの末尾へ移す
    if (src.type === "task" && dst.type === "page-zone") {
      const moved = taskMap.get(src.id);
      if (!moved || moved.pageId === dst.pageId) return;
      if (collectDescendantIds(src.id).length) { moveSubtreesIntoPage([src.id], dst.pageId, null); return; }
      commitTasks((prev) => [
        ...prev.filter((t) => t.id !== src.id),
        { ...moved, ...intoPage(moved, dst.pageId), parentId: null, rowKey: null, col: 0, colWidth: null },
      ]);
      setToast("ブロックに移しました");
      return;
    }

    // Task → STOCK (日付を外して寝かせる。category/project は維持)
    if (src.type === "task" && dst.type === "stock-zone") {
      const name = stockViews.find((v) => v.id === dst.viewId)?.name || "STOCK";
      upsertTask({ id: src.id, stock: true, stockViewId: dst.viewId, scheduledDate: "", today: false, thisWeek: false });
      setToast(`${name}に入れました`);
      return;
    }

    // Tray item → STOCK (タスク化してストックへ)
    if (src.type === "tray" && dst.type === "stock-zone") {
      const name = stockViews.find((v) => v.id === dst.viewId)?.name || "STOCK";
      acceptInboxItem(src.id, "", "", { plain: true, stock: true, stockViewId: dst.viewId });
      setToast(`TRAYから${name}に移しました`);
      return;
    }

    if (src.type === "tray" && dst.type === "tray-zone") {
      return; // nothing to do
    }
  }

  // Supabase load が完了するまで保存を抑制するフラグ
  const supabaseReadyRef = useRef(false);
  // サーバーと同期済みの状態（id -> JSON署名）。変更行だけをupsertするために使う
  const syncedTasksRef = useRef(new Map());
  const syncedTrayRef = useRef(new Map());

  function sig(obj) { return JSON.stringify(obj); }
  // 「最後に向こうと揃ったときの姿」の指紋。端末に残しておくので、
  // 閉じたあとでも、送れていない変更と古い写しを見分けられる。
  const persistSyncedTimer = useRef(null);
  function persistSyncedSoon() {
    clearTimeout(persistSyncedTimer.current);
    persistSyncedTimer.current = setTimeout(() => {
      try { localStorage.setItem(SYNCED_TASKS_KEY, serializeSynced(syncedTasksRef.current)); } catch { /* 入らなくても、次の保存でまた試す */ }
    }, 300);
  }
  function rememberSynced(tasksArr, trayArr) {
    if (tasksArr) {
      const m = new Map();
      tasksArr.forEach((t) => m.set(t.id, rowHash(t)));
      syncedTasksRef.current = m;
      persistSyncedSoon();
    }
    if (trayArr) { const m = new Map(); trayArr.forEach((i, idx) => m.set(i.id, sig({ ...i, _idx: idx }))); syncedTrayRef.current = m; }
  }
  // 送れた行だけ覚え直す。丸ごと置き換えると、送っている最中に
  // 向こうから届いて当てた行まで「古い姿」で覚えてしまう。
  function rememberSent(sentTasks, deletedIds = []) {
    const m = new Map(syncedTasksRef.current);
    sentTasks.forEach((t) => m.set(t.id, rowHash(t)));
    deletedIds.forEach((id) => m.delete(id));
    syncedTasksRef.current = m;
    persistSyncedSoon();
  }

  const [syncLog, setSyncLog] = useState([]);
  // どの口へ、誰として繋いでいるか。端末どうしで違っていれば、
  // どれだけ同期を直しても合わない。
  const [account, setAccount] = useState(null);
  // ⚙ を開いたときに読み直す。起動の記録なので、そのつど取れば足りる。
  const bootLines = useMemo(
    () => (showSettingsPanel ? formatBootMarks(bootMarks()).split("\n").filter(Boolean) : []),
    [showSettingsPanel],
  );
  function addSyncLog(msg) {
    const time = new Date().toLocaleTimeString('ja-JP', { hour: '2-digit', minute: '2-digit', second: '2-digit' });
    setSyncLog((prev) => [`${time} ${msg}`, ...prev].slice(0, 20));
  }

  // Save to localStorage immediately, Supabase debounced (load完了後のみ)
  const supabaseSaveTimer = useRef(null);
  // 送れなかった回数。失敗したきり黙ると、書いたものが端末の中だけに残る。
  // 本人は送れたつもりで次の端末を開くので、そこで気づけない。
  const saveFailRef = useRef(0);
  const saveRetryTimer = useRef(null);
  // 分類・繰り返し・並び順は、変わっていないのに毎回送っていた。
  // 投げる本数が増えるほど、弱い回線では落ちる機会も増える。
  const sentMetaRef = useRef({ categories: null, projectRules: null, projectOrder: null });
  const [saveTick, setSaveTick] = useState(0);
  // 画面に戻ったとき・通信が戻ったときは、間を置かずにもう一度試す
  useEffect(() => {
    const again = () => {
      if (!saveFailRef.current) return;
      if (document.visibilityState !== "visible" && navigator.onLine === false) return;
      setSaveTick((n) => n + 1);
    };
    document.addEventListener("visibilitychange", again);
    window.addEventListener("online", again);
    return () => {
      document.removeEventListener("visibilitychange", again);
      window.removeEventListener("online", again);
    };
  }, []);
  useEffect(() => {
    const data = { tasks, categories, projectRules, projectOrder, inboxItems };
    saveLocal(data);
    if (supabaseReadyRef.current) {
      clearTimeout(supabaseSaveTimer.current);
      supabaseSaveTimer.current = setTimeout(() => {
        const deletedTaskIds = [...getTombstoneSet(TOMBSTONE_TASKS_KEY)]
        const deletedTrayIds = [...getTombstoneSet(TOMBSTONE_TRAY_KEY)]
        // 変更/新規の行だけを抽出（他デバイスで削除された未変更行を復活させないため）
        const changedTasks = tasks.filter((t) => isPending(t, syncedTasksRef.current));
        const changedInbox = inboxItems
          .map((i, idx) => ({ item: i, idx }))
          .filter(({ item, idx }) => syncedTrayRef.current.get(item.id) !== sig({ ...item, _idx: idx }))
          .map(({ item, idx }) => ({ ...item, sortOrder: idx }));
        if (deletedTaskIds.length || deletedTrayIds.length) addSyncLog(`💾 保存時削除 task:${deletedTaskIds.length}件 tray:${deletedTrayIds.length}件`)
        const shape = (value) => { try { return JSON.stringify(value); } catch { return null; } };
        const sentMeta = sentMetaRef.current;
        const metaNow = { categories: shape(categories), projectRules: shape(projectRules), projectOrder: shape(projectOrder) };
        saveToSupabase({
          ...data,
          tasks: changedTasks,
          inboxItems: changedInbox,
          categories: metaNow.categories === sentMeta.categories ? [] : categories,
          projectRules: metaNow.projectRules === sentMeta.projectRules ? {} : projectRules,
          projectOrder: metaNow.projectOrder === sentMeta.projectOrder ? {} : projectOrder,
          deletedTaskIds,
          deletedTrayIds,
        }).then((err) => {
          clearTimeout(saveRetryTimer.current);
          if (err) {
            saveFailRef.current += 1;
            const wait = retryDelay(saveFailRef.current);
            addSyncLog(`❌ 保存エラー（${Math.round(wait / 1000)}秒後にやり直します）: ${err}`);
            saveRetryTimer.current = setTimeout(() => setSaveTick((n) => n + 1), wait);
          } else {
            if (saveFailRef.current) addSyncLog(`✅ 送り直しました（${saveFailRef.current}回目で成功）`);
            else if (changedTasks.length >= 20) addSyncLog(`💾 ${changedTasks.length}件を送りました`);
            saveFailRef.current = 0;
            sentMetaRef.current = metaNow;
            rememberSent(changedTasks, deletedTaskIds);
            rememberSynced(null, inboxItems);
          }
          // 置き場が無い項目は黙って落としている。気づけないので一度だけ知らせる。
          const missing = getMissingOptionalColumns();
          if (missing.length && !missingNoticeRef.current) {
            missingNoticeRef.current = true;
            setMissingColumns(missing);
          }
        })
      }, 1500);
    }
  }, [tasks, categories, projectRules, projectOrder, inboxItems, saveTick]);

  // 描画に入った時刻（この useState の初期化は最初の描画の最中に動く）。
  // 「出しにいく」からここまでが開いていれば、組み立てより手前で待っている。
  useState(() => markBoot("Appの描画に入った", 0));

  // 画面が出た時刻。ここより前は読み込みと組み立て、あとは待ち時間。
  useEffect(() => {
    markBoot("最初の描画", 0);
    const busy = longTaskSummary();
    markBoot("主スレッドの詰まり", busy.longest, `${busy.count}回・${document.visibilityState === "visible" ? "見えていた" : "裏にいた"}`);
    const pulse = heartbeatSummary();
    markBoot("脈の最大の空き", pulse.maxGap, `${pulse.ticks}回`);
  }, []);

  // 向こうの内容を手元に当てる。起動のときと、あとからの読み直しで同じ道を通る。
  //   起動（initial）… 列の有無を確かめ、分類・繰り返しも含めて当てる
  //   読み直し       … 取りこぼした変更を拾う。送信待ちは巻き戻さない
  // 端末に「前回揃った姿」の覚えがあれば、どちらも突き合わせで当てる。
  // 覚えが無い（初めて・キャッシュを消した）ときだけ、向こうを丸ごと採る。
  function applyRemote(remote, { initial, reason = "" }) {
    if (remote.tasks === undefined) return;
    const deletedTasks = getTombstoneSet(TOMBSTONE_TASKS_KEY);
    const remoteTaskIds = new Set((remote.tasks || []).map((t) => t.id));
    // 置き場に無い列は、読み直しのたびに見直す（SQL で足した列に、開き直さず気づく）
    let hardFields = initial ? absentFieldsRef.current : fieldsForColumns(remote.absentColumns || []);
    if (!initial) absentFieldsRef.current = hardFields;
    let softFields = [];
    if (initial) {
      if (deletedTasks.size) addSyncLog(`🔍 tombstone ${[...deletedTasks].length}件 remote残存:${[...deletedTasks].filter((id) => remoteTaskIds.has(id)).length}件`);
      pruneTombstones(TOMBSTONE_TASKS_KEY, remoteTaskIds);
      // 向こうに置き場が無い項目は、手元の値のほうが正しい。
      // 列を足した直後は、向こうがまだ空のままなので一度だけ手元を優先し、
      // そのあとの保存で送り直す（保存の useEffect が差分を拾う）。
      const absent = remote.absentColumns || [];
      let known = null;
      try {
        const raw = localStorage.getItem(MISSING_COLUMNS_KEY);
        known = raw === null ? null : JSON.parse(raw);
      } catch { known = null; }
      // 初めてこの版を動かしたときは、前に何が無かったか分からない。
      // 列を足す前に書いた行は向こうが空のままなので、空のところだけ
      // 手元を優先して直す（向こうに値があれば、そちらを採る）。
      const justAdded = (known ?? ALL_OPTIONAL_COLUMNS).filter((c) => !absent.includes(c));
      try { localStorage.setItem(MISSING_COLUMNS_KEY, JSON.stringify(absent)); } catch { /* 保存できなくても動く */ }
      hardFields = fieldsForColumns(absent);
      absentFieldsRef.current = hardFields;
      softFields = fieldsForColumns(justAdded);
      if (absent.length && !missingNoticeRef.current) {
        missingNoticeRef.current = true;
        setMissingColumns(getMissingOptionalColumns());
      }
      if (known !== null && justAdded.length) addSyncLog(`🩹 ${justAdded.join(", ")} が増えたので、この端末の値を送り直します`);
    }
    const mergeRow = (incoming, here) => normalizeTask(
      hardFields.length || softFields.length ? mergeKeepingLocal(incoming, here, hardFields, softFields) : incoming
    );
    const incomingTasks = (remote.tasks || []).map(normalizeTask);
    const remembered = initial ? parseSynced(localStorage.getItem(SYNCED_TASKS_KEY)) : syncedTasksRef.current;

    if (initial && !remembered) {
      // 覚えが無い：向こうを丸ごと採る。並びはこの端末の覚えを被せる。
      const local = snapshot().tasks || [];
      const mine = new Map(local.map((t) => [t.id, t]));
      // 並びのキーが向こうにあれば、そちらの順に並べる（キャッシュを消した端末でも崩れない）
      const incoming = arrangeByKeys(restoreLocalOrder(incomingTasks.filter((t) => !deletedTasks.has(t.id)), local));
      commitRemoteTasks(incoming.map((t) => mergeRow(t, mine.get(t.id))));
      // 「同期済み」には向こうの姿を覚えておく。手元を残したぶんは差分として
      // 残るので、列ができていれば次の保存で送られる。
      rememberSynced(incoming, null);
      return;
    }

    // 覚えがある：突き合わせる。送信待ちは残し、向こうで消えた行は外す。
    const got = mergeRemoteRows({
      local: snapshot().tasks || [],
      remote: incomingTasks,
      synced: remembered,
      tombstones: deletedTasks,
      mergeRow,
      full: true,
    });
    syncedTasksRef.current = got.synced;
    persistSyncedSoon();
    const arranged = arrangeByKeys(got.rows);
    if (got.added.length || got.updated.length || got.removed.length || arranged !== got.rows) commitRemoteTasks(arranged);
    const parts = [];
    if (got.added.length) parts.push(`追加${got.added.length}`);
    if (got.updated.length) parts.push(`更新${got.updated.length}`);
    if (got.removed.length) parts.push(`削除${got.removed.length}`);
    if (got.kept.length) parts.push(`送信待ち${got.kept.length}は手元を優先`);
    const label = initial ? "起動時の突き合わせ" : `読み直し（${reason}）`;
    if (parts.length) addSyncLog(`🔄 ${label}：${parts.join("・")}`);
    // 画面に戻った・繋ぎ直したときは、変わりが無くても残す。残さないと
    // 「読み直して何も無かった」のか「読み直していない」のか、端末の上で見分けられない。
    // （定期のぶんは10分ごとに並ぶだけなので残さない）
    else if (!initial && reason !== "定期") addSyncLog(`🔄 ${label}：変わりなし`);
    if (got.heldRemovals.length) addSyncLog(`⚠ 向こうに無い行が${got.heldRemovals.length}件。読み損ないの恐れがあるので、消さずに残しました`);
  }

  // TRAY の読み直し。並びは向こうの sort_order が持っているので、
  // 手元に送信待ちが無いときだけ、向こうの形に揃える。
  function applyRemoteTray(remote, { initial }) {
    if (remote.inboxItems === undefined) return;
    const deletedTray = getTombstoneSet(TOMBSTONE_TRAY_KEY);
    const remoteTrayIds = new Set((remote.inboxItems || []).map((i) => i.id));
    if (initial) pruneTombstones(TOMBSTONE_TRAY_KEY, remoteTrayIds);
    if (!initial) {
      const mine = snapshot().inboxItems || [];
      const pending = mine.some((item, idx) => syncedTrayRef.current.get(item.id) !== sig({ ...item, _idx: idx }));
      if (pending) return;
    }
    const appliedTray = (remote.inboxItems || []).filter((i) => !deletedTray.has(i.id));
    setInboxItems(appliedTray);
    rememberSynced(null, appliedTray);
  }

  // 読み直し（取りこぼしの回収）。画面に戻ったとき・通信が戻ったとき・
  // ときどき。起動の読み込みが失敗していたときの、やり直しも兼ねる。
  const pullingRef = useRef(false);
  const lastPullRef = useRef(0);
  // 起動の読み込み（まだ読めていない）以外は、前回から20秒はあける。
  // 画面を行き来するたびに全件（930件）を読むと、置き場にも通信量にも重い。
  // （試験では待ち時間を変えられるようにしてある）
  const pullGap = () => (typeof window !== "undefined" && Number.isFinite(window.__taskspacePullGapMs) ? window.__taskspacePullGapMs : 20_000);
  // 読み込みが返ってこないときに打ち切るまで。スマホを裏に回している間に
  // 通信が切れると、返事が来ないまま待ち続けることがある。打ち切らないと
  // 「読み込み中」のまま次の読み直しがすべて素通りになり、開き直すまで何も入らない
  // （起動の読み込みなら、送るほうも始まらない）。
  const pullTimeout = () => (typeof window !== "undefined" && Number.isFinite(window.__taskspacePullTimeoutMs) ? window.__taskspacePullTimeoutMs : 45_000);
  async function pullRemote(reason) {
    if (pullingRef.current) return;
    if (supabaseReadyRef.current && Date.now() - lastPullRef.current < pullGap()) return;
    if (typeof document !== "undefined" && document.visibilityState === "hidden") return;
    pullingRef.current = true;
    try {
      const initial = !supabaseReadyRef.current;
      const limit = pullTimeout();
      let timer = null;
      const late = Symbol("late");
      const remote = await Promise.race([
        loadFromSupabase(),
        new Promise((resolve) => { timer = setTimeout(() => resolve(late), limit); }),
      ]).finally(() => clearTimeout(timer));
      lastPullRef.current = Date.now();
      if (remote === late) {
        const secs = Math.round(limit / 1000);
        addSyncLog(initial
          ? `⚠ Supabase読込が${secs}秒たっても返ってこないので打ち切りました（手元で続けます。あとで読み直します）`
          : `⚠ 読み直しが${secs}秒たっても返ってこないので打ち切りました（${reason}）`);
        return;
      }
      if (!remote) {
        addSyncLog(initial ? "⚠ Supabase読込失敗（手元で続けます。つながったら読み直します）" : `⚠ 読み直しできませんでした（${reason}）`);
        return;
      }
      if (initial) addSyncLog(`✅ Supabase読込完了 task:${(remote.tasks || []).length}件 tray:${(remote.inboxItems || []).length}件`);
      applyRemote(remote, { initial, reason });
      applyRemoteTray(remote, { initial });
      if (initial) {
        applyRemoteMeta(remote);
        // 読めてから送り始める。読めないまま送ると、古い写しで向こうを上書きする。
        supabaseReadyRef.current = true;
      }
    } finally {
      pullingRef.current = false;
    }
  }
  const pullRemoteRef = useRef(pullRemote);
  pullRemoteRef.current = pullRemote;
  // 間隔が明けしだい読み直す。読み込み中・間隔の内なら、明けるまで待ってから。
  // （すぐ読む pullRemote は、間隔の内だと何もせずに戻る）
  const pullSoonTimer = useRef(null);
  function pullSoon(reason) {
    clearTimeout(pullSoonTimer.current);
    const wait = pullingRef.current ? 1000 : Math.max(0, lastPullRef.current + pullGap() - Date.now());
    pullSoonTimer.current = setTimeout(() => {
      if (pullingRef.current || Date.now() - lastPullRef.current < pullGap()) pullSoon(reason);
      else pullRemoteRef.current(reason);
    }, wait);
  }
  const pullSoonRef = useRef(pullSoon);
  pullSoonRef.current = pullSoon;
  useEffect(() => () => clearTimeout(pullSoonTimer.current), []);

  // On mount: load from Supabase and override local state
  useEffect(() => {
    pullRemoteRef.current("起動");
    // Notion DB ID を Supabase から復元（全端末で共有）
    dbLoadSettings().then((settings) => {
      const remoteDbId = settings?.notion_db_id;
      if (remoteDbId && remoteDbId !== notionDbId) {
        setNotionDbId(remoteDbId);
        localStorage.setItem("taskspace-notion-dbid", remoteDbId);
        addSyncLog("🔗 Notion DB ID を同期しました");
      }
      const remoteTheme = settings?.[APP_THEME_SETTING_KEY];
      const remoteAccent = settings?.[APP_ACCENT_SETTING_KEY];
      if (isAccentColor(remoteAccent)) {
        setAppAccent(remoteAccent);
        try { localStorage.setItem("taskspace-app-accent", remoteAccent); } catch { /* quota */ }
      }
      if (remoteTheme) {
        try {
          const parsed = typeof remoteTheme === "string" ? JSON.parse(remoteTheme) : remoteTheme;
          if (parsed?.bg && parsed?.text) {
            setAppTheme(parsed);
            localStorage.setItem("taskspace-app-theme", JSON.stringify(parsed));
          }
        } catch { /* 壊れていたらローカルのまま */ }
      }
      const remoteCustom = settings?.[CUSTOM_TYPES_SETTING_KEY];
      if (remoteCustom) {
        try {
          const parsed = typeof remoteCustom === "string" ? JSON.parse(remoteCustom) : remoteCustom;
          if (Array.isArray(parsed)) {
            setCustomBlockTypes(parsed);
            localStorage.setItem("taskspace-custom-block-types", JSON.stringify(parsed));
          }
        } catch { /* 壊れていたらローカルのまま */ }
      }
      const remoteViews = settings?.[STOCK_VIEWS_SETTING_KEY];
      if (remoteViews) {
        try {
          const parsed = typeof remoteViews === "string" ? JSON.parse(remoteViews) : remoteViews;
          if (Array.isArray(parsed) && parsed.length) {
            setStockViews(parsed);
            localStorage.setItem("taskspace-stock-views", JSON.stringify(parsed));
          }
        } catch { /* 壊れていたらローカルのまま */ }
      }
    });
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const [realtimeStatus, setRealtimeStatus] = useState("connecting");
  const realtimeStatusRef = useRef("connecting");
  // いま生きている口の番号。作り直したあと、古い口から遅れて届く知らせ
  // （閉じた・切れた）で、新しい口の状態を上書きしないために使う。
  const realtimeGenRef = useRef(0);
  // 受け取り口を繋ぎ直すための番号。上げると口を作り直す。
  const [realtimeEpoch, setRealtimeEpoch] = useState(0);

  useEffect(() => {
    accountInfo().then((info) => {
      if (!info?.enabled) return;
      setAccount(info);
      addSyncLog(`👤 ${info.email || "（メール不明）"} / 置き場 ${info.ref || "不明"}`);
    });
  }, []);

  // 分類・繰り返し・並び順の読み直しを、まとめて1回にする。
  const metaReloadTimer = useRef(null);
  function scheduleMetaReload() {
    clearTimeout(metaReloadTimer.current);
    metaReloadTimer.current = setTimeout(() => {
      loadMetaFromSupabase().then((meta) => {
        if (!meta) return;
        applyRemoteMeta(meta);
      });
    }, 1500);
  }
  // 向こうの分類・繰り返し・並び順を当て、「その形は向こうにある」と覚える。
  // 覚えないと、当てた直後の保存で同じものを送り返し、その通知でまた読み直す。
  function applyRemoteMeta(meta) {
    const shape = (value) => { try { return JSON.stringify(value); } catch { return null; } };
    const sent = { ...sentMetaRef.current };
    if (meta.categories?.length) { setCategories(meta.categories); sent.categories = shape(meta.categories); }
    if (Object.keys(meta.projectRules || {}).length) { setProjectRules(meta.projectRules); sent.projectRules = shape(meta.projectRules); }
    if (Object.keys(meta.projectOrder || {}).length) { setProjectOrder(meta.projectOrder); sent.projectOrder = shape(meta.projectOrder); }
    sentMetaRef.current = sent;
  }

  // 取りこぼしの回収（設計の段 1）。
  //   画面に戻ったとき・通信が戻ったとき … すぐ読み直す。口が切れていたら繋ぎ直す
  //   ときどき … 口が生きていれば10分に1回、切れていれば1分に1回
  // 受け取り口（Realtime）は切れている間の変更を運ばないので、
  // これが無いとスリープ明けに開き直すまで入ってこない。
  useEffect(() => {
    const revive = (reason) => {
      if (document.visibilityState !== "visible") return;
      // 切れたと分かっているときだけ作り直す。繋ぎかけ（connecting）のうちに
      // 作り直すと、つながる前に捨ててしまう。ふつうの切断は supabase-js が自分で繋ぎ直す。
      if (["CHANNEL_ERROR", "TIMED_OUT", "CLOSED"].includes(realtimeStatusRef.current)) setRealtimeEpoch((n) => n + 1);
      pullRemoteRef.current(reason);
    };
    const onVisible = () => revive("画面に戻った");
    const onOnline = () => revive("通信が戻った");
    const timer = setInterval(() => {
      const healthy = realtimeStatusRef.current === "SUBSCRIBED" && supabaseReadyRef.current;
      const every = healthy ? 10 * 60_000 : 60_000;
      if (Date.now() - lastPullRef.current >= every) revive("定期");
    }, 30_000);
    document.addEventListener("visibilitychange", onVisible);
    window.addEventListener("online", onOnline);
    return () => {
      clearInterval(timer);
      document.removeEventListener("visibilitychange", onVisible);
      window.removeEventListener("online", onOnline);
    };
  }, []);

  // Realtime: 他デバイスの変更を即時反映
  useEffect(() => {
    const gen = ++realtimeGenRef.current;
    const live = () => gen === realtimeGenRef.current;
    const unsubscribe = subscribeRealtime({
      // 変更のあった「その行だけ」を画面に反映（全件読み直しせずチラつきを防ぐ）
      onTaskChange: (payload) => {
        if (!live() || !supabaseReadyRef.current) return;
        if (payload?.eventType === 'DELETE') {
          const id = payload.old?.id;
          if (!id) return;
          addSyncLog('📡 Realtime: タスク削除受信');
          const got = removeRemoteRow({ local: snapshot().tasks, id, synced: syncedTasksRef.current });
          syncedTasksRef.current = got.synced;
          commitRemoteTasks(got.rows);
          persistSyncedSoon();
          return;
        }
        const row = payload?.new;
        if (!row) return;
        const fromRemote = normalizeTask(rowToTask(row));
        // 届いた行は、読み直しと同じ規則で当てる。
        //   送信待ちの行は巻き戻さない（自分の保存の折り返しも、ここで止まる）
        //   新しい行は、いちばん上ではなく後ろに足す
        //   置き場が無い項目は向こうが空で来るので、手元を残す（段組みをほどかない）
        // 更新の関数の中で覚え（ref）を書き換えると、React がその関数を2回呼んだとき
        // （開発時の StrictMode や、描画のやり直し）に2回目が「送信待ち」と誤って
        // 判断し、届いた変更を捨ててしまう。手元の書き込みと同じく、外で計算して当てる。
        const got = mergeRemoteRows({
          local: snapshot().tasks,
          remote: [fromRemote],
          synced: syncedTasksRef.current,
          tombstones: getTombstoneSet(TOMBSTONE_TASKS_KEY),
          mergeRow: (incoming, here) => normalizeTask(mergeKeepingLocal(incoming, here, absentFieldsRef.current, [])),
        });
        syncedTasksRef.current = got.synced;
        persistSyncedSoon();
        // 並びのキーが変わった行は、その位置へ動かす
        if (got.added.length || got.updated.length) commitRemoteTasks(arrangeByKeys(got.rows));
        addSyncLog(got.kept.length ? '📡 Realtime: タスク更新受信（手元が送信待ちのため、手元を優先）' : '📡 Realtime: タスク更新受信');
      },
      onTrayChange: (payload) => {
        if (!live() || !supabaseReadyRef.current) return;
        if (payload?.eventType === 'DELETE') {
          const id = payload.old?.id;
          if (!id) return;
          addSyncLog('📡 Realtime: TRAY削除受信');
          setInboxItems((prev) => prev.filter((i) => i.id !== id));
          syncedTrayRef.current.delete(id);
          return;
        }
        const row = payload?.new;
        if (!row) return;
        if (getTombstoneSet(TOMBSTONE_TRAY_KEY).has(row.id)) return;
        const incoming = rowToTray(row);
        addSyncLog('📡 Realtime: TRAY更新受信');
        setInboxItems((prev) => {
          const idx = prev.findIndex((i) => i.id === incoming.id);
          let next;
          if (idx === -1) next = [...prev, incoming];
          else { next = [...prev]; next[idx] = incoming; }
          // sortOrderがあれば並べ替え
          return next.slice().sort((a, b) => {
            const ao = typeof a.sortOrder === "number" ? a.sortOrder : 999999;
            const bo = typeof b.sortOrder === "number" ? b.sortOrder : 999999;
            return ao - bo;
          });
        });
      },
      // 分類・繰り返し・並び順は、行ごとに通知が来る。1行ごとに読み直すと、
      // まとめて書き換わったときに読み直しが行の数だけ走る（端末の数だけ掛け算）。
      // 少し待ってまとめ、この3つだけを1回読む。
      onCategoryChange: () => { if (live() && supabaseReadyRef.current) scheduleMetaReload(); },
      onProjectRuleChange: () => { if (live() && supabaseReadyRef.current) scheduleMetaReload(); },
      onProjectOrderChange: () => { if (live() && supabaseReadyRef.current) scheduleMetaReload(); },
      onStatusChange: (status, err) => {
        // 作り直したあとの古い口の知らせは捨てる
        if (!live()) return;
        const before = realtimeStatusRef.current;
        setRealtimeStatus(status);
        realtimeStatusRef.current = status;
        // 切れていた口が繋がり直した。切れていた間の変更は通知では来ないので、
        // 読み直して拾う。画面に戻ったときの読み直しは、繋がる前に済んでいることが
        // 多く（スマホだと繋がるまで数秒）、その間の変更は次の定期（10分後）まで入らない。
        if (status === "SUBSCRIBED" && ["CHANNEL_ERROR", "TIMED_OUT", "CLOSED"].includes(before) && supabaseReadyRef.current) {
          pullSoonRef.current("繋ぎ直した");
        }
        // 繋がった・切れたを残す。緑なのに何も来ない、を見分けるため。
        addSyncLog(`📡 受け取り口: ${status}${err ? ` (${err.message || err})` : ""}`);
      },
    });
    return unsubscribe;
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [realtimeEpoch]);

  const taskMap = useMemo(() => new Map(tasks.map((task) => [task.id, task])), [tasks]);
  const boxHeads = useMemo(() => computeBoxHeads(tasks), [tasks]);
  const taskIndex = useMemo(() => ({ byId: taskMap, boxHeads }), [taskMap, boxHeads]);
  const categoryMap = useMemo(() => new Map(categories.map((cat) => [cat.key, cat])), [categories]);

  function categoryTone(categoryKey) {
    return toneClasses(categoryMap.get(categoryKey)?.tone || "neutral");
  }

  // STOCK: 明示的に置かれた、日付を持たないタスク（プロジェクト所属は維持）。
  // ビューごとに分け、そのビュー内に親がいないものをルートとして出すことで
  // 親子階層をそのまま持ち込む。既定ビューは stockViewId 未設定のものも拾う。
  const stockRootsByView = useMemo(() => {
    const defaultViewId = stockViews[0]?.id;
    const viewOf = (t) => t.stockViewId || defaultViewId;
    const parked = tasks.filter((t) => t.stock && !t.archived);
    const byView = new Map(stockViews.map((v) => [v.id, []]));
    const inView = new Map();
    parked.forEach((t) => {
      const v = viewOf(t);
      if (!byView.has(v)) return; // 削除済みビューに残った参照は無視
      if (!inView.has(v)) inView.set(v, new Set());
      inView.get(v).add(t.id);
    });
    parked.forEach((t) => {
      const v = viewOf(t);
      if (!byView.has(v)) return;
      // 同じビューに親がいるなら、その親の下にぶら下げて描くのでルートにしない
      if (t.parentId && inView.get(v)?.has(t.parentId)) return;
      byView.get(v).push(t);
    });
    return byView;
  }, [tasks, stockViews]);

  const projectsByCategory = useMemo(() => {
    const result = {};
    categories.forEach((cat) => {
      const projects = tasks.filter((task) => task.category === cat.key && task.project).map((task) => task.project);
      const uniqueProjects = Array.from(new Set(projects));
      const order = projectOrder[cat.key] || [];
      result[cat.key] = uniqueProjects.sort((a, b) => {
        const ai = order.indexOf(a);
        const bi = order.indexOf(b);
        if (ai !== -1 || bi !== -1) return (ai === -1 ? 9999 : ai) - (bi === -1 ? 9999 : bi);
        return a.localeCompare(b, "ja");
      });
    });
    return result;
  }, [tasks, categories, projectOrder]);

  const filteredTasks = useMemo(() => {
    const q = search.trim().toLowerCase();
    return tasks.filter((task) => {
      if (task.archived) return false;
      if (!showDone && task.status === "完了") return false;
      if (!q) return true;
      const parent = task.parentId ? taskMap.get(task.parentId)?.title : "";
      return [task.title, task.category, task.project, task.status, task.memo, task.dueDate, parent]
        .join(" ")
        .toLowerCase()
        .includes(q);
    });
  }, [tasks, search, showDone, taskMap]);

  const selectedTask = selectedTaskId ? taskMap.get(selectedTaskId) : null;

  function collectDescendantIds(parentId, sourceTasks = tasks) {
    const directChildren = sourceTasks.filter((task) => task.parentId === parentId);
    return directChildren.flatMap((child) => [child.id, ...collectDescendantIds(child.id, sourceTasks)]);
  }

  function collectAncestorIds(taskId, sourceTasks = tasks) {
    const current = sourceTasks.find((task) => task.id === taskId);
    if (!current?.parentId) return [];
    return [current.parentId, ...collectAncestorIds(current.parentId, sourceTasks)];
  }

  // 書き込みの土台。
  //
  // 以前はレンダー時点の state をそのまま読んでいたため、同じ tick で2回書くと
  // 2回目が1回目より前の状態を元にして、1回目を無かったことにしていた。
  // 「タイトルを確定してから親子を変える」のような、ごく普通の操作で起きる。
  // 最新を ref で持ち、commitState の中で同期的に進めることで、連続した
  // 書き込みが積み上がるようにしてある。
  // 同期や undo など、commitState を通さない更新も拾えるよう、
  // どれか1つでも差し替わっていたら ref を作り直す。
  const stateRef = useRef(null);
  {
    const c = stateRef.current;
    if (!c || c.tasks !== tasks || c.categories !== categories || c.projectRules !== projectRules
        || c.projectOrder !== projectOrder || c.inboxItems !== inboxItems) {
      stateRef.current = { tasks, categories, projectRules, projectOrder, inboxItems };
    }
  }

  function snapshot() {
    return stateRef.current;
  }

  function commitState(updater) {
    const current = stateRef.current;
    let next = typeof updater === "function" ? updater(current) : updater;
    // 並びをキーで残す段に入っていれば、手元で動いた行だけキーを付け直す。
    // 画面はこれまでどおり配列の順。キーはそれを向こうへ残すためのもの。
    if (next.tasks !== current.tasks && orderKeysOn(next.tasks)) {
      const fixed = repairOrderKeys(next.tasks);
      if (fixed.changed.length) next = { ...next, tasks: fixed.rows };
    }
    if (JSON.stringify(current) === JSON.stringify(next)) return false;
    // 後続の書き込みがこの結果を見られるよう、描画を待たずに進めておく
    stateRef.current = next;
    // 1手ぶんの前後を覚える。取り消すときは、この前後で動いた行だけを戻す
    setHistoryNow({ past: [...historyRef.current.past.slice(-49), { before: current, after: next }], future: [] });
    setTasks(next.tasks);
    setCategories(next.categories);
    setProjectRules(next.projectRules || {});
    setProjectOrder(next.projectOrder || {});
    setInboxItems(next.inboxItems || []);
    return true;
  }

  // 向こうから届いた内容を当てる。手元の書き込み（commitState）と同じく、最新の写し
  // （stateRef）を同期的に進めてから画面へ渡す。取り消しの履歴には積まない（自分の操作ではない）。
  function commitRemoteTasks(nextTasks) {
    const current = stateRef.current;
    if (!current || nextTasks === current.tasks) return;
    stateRef.current = { ...current, tasks: nextTasks };
    setTasks(nextTasks);
  }

  function commitTasks(updater) {
    commitState((current) => ({ ...current, tasks: typeof updater === "function" ? updater(current.tasks) : updater }));
  }

  // まとめて書き換える。列の入れ替えや幅の変更は何十個も同時に動くので、
  // 1個ずつ upsert すると取り消し履歴がその数だけ積まれてしまう。
  function mapTasks(fn) {
    commitTasks((prev) => prev.map(fn));
  }

  // 起動時に1回だけ: タスクが存在しない孤立 projectRules を永続削除
  useEffect(() => {
    const existingKeys = new Set(
      tasks.filter((t) => t.category && t.project).map((t) => `${t.category}::${t.project}`)
    );
    const orphaned = Object.keys(projectRules).filter((k) => !existingKeys.has(k));
    if (orphaned.length === 0) return;
    commitState((current) => ({
      ...current,
      projectRules: Object.fromEntries(Object.entries(current.projectRules || {}).filter(([k]) => existingKeys.has(k))),
    }));
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  // 履歴の1手を画面へ当てる。最新の写し（stateRef）も同時に進めて、
  // 直後の書き込みが戻す前の姿を元にしないようにする。
  // 写しを丸ごと当てるのではなく、その1手で動いた行だけを戻す（undo-rebase）。
  // あいだに他の端末から届いた変更は残る。
  const sameTask = (a, b) => a === b || sameValue(normalizeTask(a), normalizeTask(b));
  function applyHistoryState(from, to) {
    let state = shiftState(from, to, snapshot(), { sameTask });
    if (orderKeysOn(state.tasks)) {
      const fixed = repairOrderKeys(state.tasks);
      if (fixed.changed.length) state = { ...state, tasks: fixed.rows };
    }
    stateRef.current = state;
    setTasks(state.tasks);
    setCategories(state.categories);
    setProjectRules(state.projectRules || {});
    setProjectOrder(state.projectOrder || {});
    setInboxItems(state.inboxItems || []);
    setHistoryEpoch((n) => n + 1);
  }

  function undo() {
    const h = historyRef.current;
    if (!h.past.length) return false;
    const step = h.past[h.past.length - 1];
    setHistoryNow({ past: h.past.slice(0, -1), future: [step, ...h.future].slice(0, 50) });
    applyHistoryState(step.after, step.before);
    setToast("Undoしました");
    return true;
  }

  function redo() {
    const h = historyRef.current;
    if (!h.future.length) return false;
    const step = h.future[0];
    setHistoryNow({ past: [...h.past.slice(-49), step], future: h.future.slice(1) });
    applyHistoryState(step.before, step.after);
    setToast("Redoしました");
    return true;
  }
  // 行の編集欄など、描画の古い写しから呼ばれても最新の取り消しになるように
  const undoRef = useRef(undo);
  const redoRef = useRef(redo);
  undoRef.current = undo;
  redoRef.current = redo;

  const [quickFind, setQuickFind] = useState(false);

  // 切り取り・コピーしたブロックの控え。外のクリップボードは文字しか
  // 運べないので、種別や色まで保つためにこちらを使う。
  const clipboardRef = useRef(null);

  function pasteBlocks(list) {
    const anchor = [...selectedIds].pop() || null;
    const made = list.map((t) => normalizeTask({
      ...t,
      id: uid(),
      // 貼り先が決まっているときは、その列に合わせる
      ...(anchor ? pasteTargetShape(taskMap.get(anchor)) : {}),
    }));
    commitTasks((prev) => {
      const at = anchor ? prev.findIndex((t) => t.id === anchor) : -1;
      if (at < 0) return [...prev, ...made];
      const next = [...prev];
      next.splice(at + 1, 0, ...made);
      return next;
    });
    setSelectedIds(new Set(made.map((t) => t.id)));
    setToast(`${made.length}件を貼り付けました`);
  }

  function pasteTargetShape(target) {
    if (!target) return {};
    return {
      pageId: target.pageId ?? null,
      rowKey: target.rowKey ?? null,
      col: target.col ?? 0,
      colWidth: target.colWidth ?? null,
      parentId: target.parentId ?? null,
    };
  }

  useEffect(() => {
    function handleKeyDown(event) {
      const tag = document.activeElement?.tagName?.toLowerCase();
      const inInput = ["input", "textarea", "select"].includes(tag);

      // Delete/Backspace で選択中アイテムを削除（input内では無効）
      if (!inInput && (event.key === "Delete" || event.key === "Backspace")) {
        if (selectedIds.size > 0 || selectedTrayIds.size > 0) {
          event.preventDefault();
          if (selectedIds.size > 0) bulkDelete();
          else bulkTrayDelete();
          return;
        }
      }

      const isMod = event.metaKey || event.ctrlKey;
      if (!isMod) return;
      // 行の編集欄やアウトラインが自分で受けた Ctrl+Z は、二重に戻さない
      if (event.defaultPrevented) return;
      const key = event.key.toLowerCase();
      // 取り消し（Ctrl+Z）・やり直し（Ctrl+Y / Ctrl+Shift+Z）
      const historyKey = !event.altKey && !event.isComposing
        && ((key === "z") || (key === "y" && !event.shiftKey));
      if (inInput) {
        // 空の「追加…」欄では、戻す字が無いので、操作の取り消しにする。
        // 字が入っている欄や、ほかの入力欄は、これまでどおり字の取り消し。
        const el = document.activeElement;
        const emptyAddBox = el?.hasAttribute?.("data-app-undo") && !el.value;
        if (!(historyKey && emptyAddBox)) return;
      }

      // Cmd+P: ページと行の早見
      if (key === "p") {
        event.preventDefault();
        setQuickFind(true);
        return;
      }

      // 選んだブロックの切り貼り（Notion と同じ）。
      // 貼り付けは手元の控えから作る。外のアプリへは Markdown で渡す。
      if ((key === "c" || key === "x") && selectedIds.size > 0) {
        event.preventDefault();
        const picked = tasks.filter((t) => selectedIds.has(t.id));
        clipboardRef.current = picked.map((t) => ({ ...t }));
        try { navigator.clipboard?.writeText?.(picked.map(blockToMarkdown).join("\n")); } catch { /* 不許可なら手元だけ */ }
        if (key === "x") bulkDelete();
        else setToast(`${picked.length}件をコピーしました`);
        return;
      }
      if (key === "v" && clipboardRef.current?.length) {
        event.preventDefault();
        pasteBlocks(clipboardRef.current);
        return;
      }

      if (historyKey) {
        event.preventDefault();
        if (key === "z" && !event.shiftKey) undo();
        else redo();
      }
    }
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [history, tasks, categories, selectedIds, selectedTrayIds]);

  function upsertTask(patch) {
    // categoryとprojectが設定されたらplainを自動でfalseに
    let resolved = (patch.category || patch.project) ? { plain: false, ...patch } : patch;
    // 不変条件: 予定が入ったタスクはストックに残さない
    if (resolved.stock === undefined) {
      const scheduled = !!resolved.scheduledDate || resolved.today === true || resolved.thisWeek === true;
      if (scheduled) resolved = { ...resolved, stock: false };
    }
    commitTasks((prev) => prev.map((task) => (task.id === resolved.id ? normalizeTask({ ...task, ...resolved }) : task)));
  }

  // atEnd: 末尾に足す（列の下の「追加…」欄から足したとき）。
  // 指定が無ければ、これまでどおり先頭に足す（上の入力欄・メモなど）。
  function addTask({ title, category, project, parentId = null, thisWeek = false, today = false, dueDate = "", plain = false, select = false, scheduledDate = "", afterId = null, atEnd = false, silent = false, canvasX = null, canvasY = null, pageId = null, blockType = "task", allowEmpty = false, rowKey = null, col = 0, colWidth = null, blockText = false }) {
    const clean = blockText ? normalizeBlockText(title) : normalizeTitle(title);
    // ページ本文は空のブロックも成立する（Notion と同じ）
    if (!clean && !allowEmpty) return null;
    const parent = parentId ? taskMap.get(parentId) : null;
    const inheritedCategory = plain ? (category || "") : (parent?.category || category || categories[0]?.key || "NOMLAB");
    const inheritedProject = plain ? (project || "") : (parent?.project || project || "未分類");
    const newTask = normalizeTask({
      id: uid(),
      title: clean,
      category: inheritedCategory,
      project: inheritedProject,
      status: "未着手",
      thisWeek,
      today,
      parentId,
      plain,
      memo: parent ? `「${parent.title}」の子タスクとして追加` : "",
      dueDate,
      scheduledDate,
      canvasX,
      canvasY,
      pageId,
      blockType,
      rowKey,
      col,
      colWidth,
    });
    commitTasks((prev) => {
      if (afterId) {
        const idx = prev.findIndex((t) => t.id === afterId);
        if (idx >= 0) {
          const next = [...prev];
          next.splice(idx + 1, 0, newTask);
          return next;
        }
      }
      return atEnd ? [...prev, newTask] : [newTask, ...prev];
    });
    if (select) setSelectedTaskId(newTask.id);
    if (!silent) setToast(parent ? "子タスクを追加：親のCategory / Projectを継承しました" : "タスクを追加しました");
    return newTask;
  }

  // テンプレートをまとめて流し込む。ブロックごとに addTask を呼ぶと更新が何十回も走るので、
  // ここで木を平らにしてから一度だけ書く。
  function addBlocks(pageId, rows) {
    const made = [];
    const walk = (list, parentId, rowKey, col) => {
      for (const s of list) {
        const style = s.color || s.bold ? { color: s.color || "", bold: !!s.bold } : null;
        const block = normalizeTask({
          id: uid(),
          title: s.text || "",
          category: "",
          project: "",
          status: "未着手",
          plain: true,
          parentId,
          pageId,
          blockType: s.type || "task",
          style,
          rowKey,
          col,
        });
        made.push(block);
        if (s.children?.length) walk(s.children, block.id, rowKey, col);
      }
    };
    for (const row of rows) {
      const rowKey = row.length > 1 ? `row-${uid()}` : null;
      row.forEach((col, i) => walk(col, null, rowKey, i));
    }
    if (made.length) commitTasks((prev) => [...prev, ...made]);
  }

  // できあがったブロックをそのまま足す（ページの複製など）
  function addRawBlocks(list) {
    if (list?.length) commitTasks((prev) => [...prev, ...list]);
  }

  function addQuickMemo() {
    const task = addTask({ title: quickMemo, category: quickCategory, project: quickProject });
    if (task) setQuickMemo("");
  }

  function addInboxItem(title) {
    const clean = normalizeTitle(title);
    if (!clean) return;
    commitState((current) => ({
      ...current,
      inboxItems: [
        {
          id: uid(),
          title: clean,
          source: "Local Tray",
          createdAt: toDateKey(new Date()),
        },
        ...(current.inboxItems || []),
      ],
    }));
    setToast("未決定トレイに追加しました");
  }

  function acceptInboxItem(id, category = "", project = "", patch = {}, options = {}) {
    const item = inboxItems.find((entry) => entry.id === id);
    if (!item) return;
    const isPlain = !category && !project;
    const newTask = normalizeTask({
      id: uid(),
      title: item.title,
      category,
      project,
      status: "未着手",
      thisWeek: false,
      parentId: null,
      memo: "",
      dueDate: "",
      plain: isPlain,
      ...patch,
    });
    addTombstone(TOMBSTONE_TRAY_KEY, id);
    commitState((current) => ({
      ...current,
      tasks: [newTask, ...current.tasks],
      inboxItems: (current.inboxItems || []).filter((entry) => entry.id !== id),
    }));
    // Supabaseに即時反映（debounce待ちで消えないよう）
    dbDeleteTrayItem(id);
    dbUpsertTaskRow(newTask).then((err) => {
      if (err) addSyncLog(`❌ タスク保存失敗: ${err.message || JSON.stringify(err)}`);
      else addSyncLog(`💾 タスク即時保存 id=${newTask.id.slice(0,8)}`);
    });
    if (options.selectAfter) setSelectedTaskId(newTask.id);
    setToast(isPlain ? "カテゴリなしタスクとして追加しました" : `${category} / ${project} に受け入れました`);
    return newTask;
  }

  function updateInboxItem(id, patch) {
    commitState((current) => ({
      ...current,
      inboxItems: (current.inboxItems || []).map((entry) => (entry.id === id ? { ...entry, ...patch } : entry)),
    }));
  }

  function removeInboxItem(id) {
    addTombstone(TOMBSTONE_TRAY_KEY, id);
    addSyncLog(`🗑 TRAY削除 id=${id.slice(0,8)}`);
    commitState((current) => ({
      ...current,
      inboxItems: (current.inboxItems || []).filter((entry) => entry.id !== id),
    }));
    dbDeleteTrayItem(id).then(() => addSyncLog(`✓ TRAY Supabase DELETE完了 id=${id.slice(0,8)}`)).catch((e) => addSyncLog(`✗ TRAY DELETE失敗: ${e?.message}`));
    setToast("TRAYから削除しました");
  }

  function moveInboxItem(dragId, targetId) {
    if (!dragId || !targetId || dragId === targetId) return;
    commitState((current) => {
      const list = [...(current.inboxItems || [])];
      const from = list.findIndex((entry) => entry.id === dragId);
      const to = list.findIndex((entry) => entry.id === targetId);
      if (from < 0 || to < 0) return current;
      const [moved] = list.splice(from, 1);
      list.splice(to, 0, moved);
      return { ...current, inboxItems: list };
    });
    setToast("TRAY内で並び替えました");
  }

  function toggleDone(task) {
    upsertTask({ id: task.id, status: task.status === "完了" ? "未着手" : "完了" });
  }

  // plainタスクをTRAYに戻す（Supabase即時反映）
  function returnTaskToTray(task) {
    const newItem = { id: uid(), title: task.title, source: "Local Tray", createdAt: toDateKey(new Date()) };
    addTombstone(TOMBSTONE_TASKS_KEY, task.id);
    commitState((current) => ({
      ...current,
      tasks: (current.tasks || []).filter((t) => t.id !== task.id),
      inboxItems: [newItem, ...(current.inboxItems || [])],
    }));
    dbDeleteTask(task.id);
    dbUpsertTrayRow(newItem);
    setToast("TRAYに戻しました");
  }

  function toggleWeek(task) {
    const wk = weekDateKeys(new Date());
    const nextValue = !schedIsThisWeek(task, wk);
    if (!nextValue && (task.plain || !task.category)) {
      returnTaskToTray(task);
      return;
    }
    const relatedIds = nextValue
      ? [task.id, ...collectAncestorIds(task.id), ...collectDescendantIds(task.id)]
      : [task.id, ...collectDescendantIds(task.id)];
    // 今週入り = thisWeek フラグ(曜日未指定)。今週外し = scheduledDate もクリア
    commitTasks((prev) => prev.map((item) => (relatedIds.includes(item.id)
      ? { ...item, thisWeek: nextValue, today: false, ...(nextValue ? {} : { scheduledDate: "" }) }
      : item)));
    setToast(nextValue ? "Weekly Taskに追加しました" : "Weekly Taskから外しました");
  }

  function toggleToday(task) {
    const tKey = toDateKey(new Date());
    const nextValue = !schedIsToday(task, tKey);
    if (!nextValue && (task.plain || !task.category)) {
      returnTaskToTray(task);
      return;
    }
    const relatedIds = nextValue
      ? [task.id, ...collectAncestorIds(task.id), ...collectDescendantIds(task.id)]
      : [task.id, ...collectDescendantIds(task.id)];
    // 今日入り = scheduledDate を今日に。今日外し = scheduledDate クリア
    commitTasks((prev) => prev.map((item) => (relatedIds.includes(item.id)
      ? { ...item, today: false, thisWeek: false, scheduledDate: nextValue ? tKey : "" }
      : item)));
    setToast(nextValue ? "Todayに追加しました" : "Todayから外しました");
  }

  // 画面から消すだけだと、Supabase に残った行が次の読み込みで戻ってくる。
  // 状態から外すのとは別に、消したことを覚えて向こうからも消す。
  function forgetTask(id) {
    addTombstone(TOMBSTONE_TASKS_KEY, id);
    dbDeleteTask(id).catch((e) => addSyncLog(`✗ タスク DELETE失敗: ${e?.message}`));
  }

  function removeTask(id) {
    addTombstone(TOMBSTONE_TASKS_KEY, id);
    addSyncLog(`🗑 タスク削除 id=${id.slice(0,8)}`);
    commitTasks((prev) => prev.map((task) => (task.parentId === id ? { ...task, parentId: null } : task)).filter((task) => task.id !== id));
    dbDeleteTask(id).then(() => addSyncLog(`✓ タスク Supabase DELETE完了 id=${id.slice(0,8)}`)).catch((e) => addSyncLog(`✗ タスク DELETE失敗: ${e?.message}`));
    if (selectedTaskId === id) setSelectedTaskId(null);
    setToast("タスクを削除しました");
  }

  function archiveAll() {
    const doneIds = new Set(tasks.filter((t) => t.status === "完了" && !t.archived).map((t) => t.id));
    if (!doneIds.size) { setToast("完了タスクがありません"); return; }
    commitState((current) => ({ ...current, tasks: current.tasks.map((t) => doneIds.has(t.id) ? { ...t, archived: true, today: false, thisWeek: false } : t) }));
    setToast(`${doneIds.size}件をアーカイブしました`);
  }

  function resetDemo() {
    commitState({ tasks: SAMPLE_TASKS, categories: DEFAULT_CATEGORIES, projectRules: DEFAULT_PROJECT_RULES, projectOrder: DEFAULT_PROJECT_ORDER, inboxItems: SAMPLE_INBOX });
    setSelectedTaskId(null);
    setSelectedProject(null);
    setToast("サンプルデータに戻しました");
  }









  function moveWeeklyTask(dragId, targetId) {
    if (!dragId || !targetId || dragId === targetId) return;
    // ルートのみ並び替え（子タスクの weeklyOrder は触らない）
    const rootList = weeklyRoots.map((task) => task.id);
    const from = rootList.indexOf(dragId);
    const to = rootList.indexOf(targetId);
    if (from < 0 || to < 0) {
      // どちらかが子タスク → フラットリスト全体で並び替え
      const weeklyList = weeklyTasks.map((task) => task.id);
      const fi = weeklyList.indexOf(dragId);
      const ti = weeklyList.indexOf(targetId);
      if (fi < 0 || ti < 0) return;
      const nextIds = [...weeklyList];
      const [moved] = nextIds.splice(fi, 1);
      nextIds.splice(ti, 0, moved);
      commitTasks((prev) => prev.map((task) => {
        const index = nextIds.indexOf(task.id);
        return index === -1 ? task : { ...task, weeklyOrder: index + 1 };
      }));
    } else {
      const nextIds = [...rootList];
      const [moved] = nextIds.splice(from, 1);
      nextIds.splice(to, 0, moved);
      // ルートだけ weeklyOrder を振り直す（子タスクは変えない）
      commitTasks((prev) => prev.map((task) => {
        const index = nextIds.indexOf(task.id);
        return index === -1 ? task : { ...task, weeklyOrder: index + 1 };
      }));
    }
    setToast("Weekly内で上下に並び替えました");
  }

  function moveTodayTask(dragId, targetId) {
    if (!dragId || !targetId || dragId === targetId) return;
    const todayList = todayTasks.map((task) => task.id);
    const from = todayList.indexOf(dragId);
    const to = todayList.indexOf(targetId);
    if (from < 0 || to < 0) return;

    const nextIds = [...todayList];
    const [moved] = nextIds.splice(from, 1);
    nextIds.splice(to, 0, moved);

    commitTasks((prev) =>
      prev.map((task) => {
        const index = nextIds.indexOf(task.id);
        return index === -1 ? task : { ...task, todayOrder: index + 1 };
      })
    );
    setToast("Today内で上下に並び替えました");
  }

  // 7days の行を、落とした相手の前後に差し込む。
  // その日の並びは tasks の並び順そのものなので、配列の上で動かす。
  // 置き場所（日・親・プロジェクト）は相手に揃える。隣に入れたのに
  // 別の日や別の束に残ると、並べ替えたつもりが消えたように見える。
  // 本文（PJ の箱）の中の行を日へ持ってきたときは、箱に置いたまま日付だけ付ける。
  // 箱の中の子の行も同じ（親子もそのまま）。箱と 7days の両方に同じタスクが出るので、
  // どちらで完了にしても両方が完了になる。
  // 並び（配列の順）は動かさない。動かすと、箱の中の位置まで変わってしまう。
  const isBoxTask = (task) => isInBox(task, taskMap);
  function scheduleInPlace(task, dateKey) {
    upsertTask({ id: task.id, scheduledDate: dateKey, today: false, thisWeek: false });
  }
  // 日の中のタスクから、その日を引く（子なら親をたどる）
  function dayOfTask(task) {
    let node = task;
    const seen = new Set();
    while (node && !node.scheduledDate && node.parentId && !seen.has(node.id)) {
      seen.add(node.id);
      node = taskMap.get(node.parentId);
    }
    return node?.scheduledDate || "";
  }

  // PJ の箱（本文の見出しで区切った箱）から出るときに、もといた箱の札を付ける。
  function pjTagPatch(task, rows = snapshot().tasks) {
    if (!task?.pageId) return {};
    const tag = pjTagFor(task, rows);
    return tag ? { style: styleWithPjTag(task.style, tag) } : {};
  }

  function moveDayTask(dragId, targetId, after) {
    if (!dragId || !targetId || dragId === targetId) return;
    commitTasks((prev) => {
      const moved = prev.find((t) => t.id === dragId);
      if (!moved) return prev;
      const rest = prev.filter((t) => t.id !== dragId);
      const to = rest.findIndex((t) => t.id === targetId);
      if (to < 0) return prev;
      const target = rest[to];
      const next = [...rest];
      next.splice(after ? to + 1 : to, 0, {
        ...moved,
        ...pjTagPatch(moved, prev),
        parentId: target.parentId ?? null,
        scheduledDate: target.parentId ? "" : (target.scheduledDate || ""),
        // プロジェクトのタスクは、自分のプロジェクトを保つ。無ければ相手に揃える。
        ...(moved.category && moved.project
          ? {}
          : { category: target.category || "", project: target.project || "", plain: !!target.plain }),
        today: false,
        thisWeek: false,
        ...OUT_OF_PAGE,
      });
      return next;
    });
    setToast(after ? "下に差し込みました" : "上に差し込みました");
  }

  function moveProjectTask(dragId, targetId, insertBefore) {
    if (!dragId || !targetId || dragId === targetId) return;
    const draggedTask = taskMap.get(dragId);
    const targetTask = taskMap.get(targetId);
    if (!draggedTask || !targetTask) return;
    // Get all root tasks in the same project, sorted by current sortOrder
    const projectRoots = tasks
      .filter((t) => t.category === targetTask.category && t.project === targetTask.project && !t.parentId && !t.archived)
      .sort((a, b) => {
        const ao = typeof a.sortOrder === "number" ? a.sortOrder : 999999;
        const bo = typeof b.sortOrder === "number" ? b.sortOrder : 999999;
        if (ao !== bo) return ao - bo;
        return a.title.localeCompare(b.title, "ja");
      });
    const ids = projectRoots.map((t) => t.id);
    const from = ids.indexOf(dragId);
    const to = ids.indexOf(targetId);
    if (from < 0 || to < 0) return;
    const nextIds = [...ids];
    const [movedId] = nextIds.splice(from, 1);
    const insertAt = insertBefore ? nextIds.indexOf(targetId) : nextIds.indexOf(targetId) + 1;
    nextIds.splice(insertAt, 0, movedId);
    commitTasks((prev) =>
      prev.map((task) => {
        const index = nextIds.indexOf(task.id);
        return index === -1 ? task : { ...task, sortOrder: index + 1 };
      })
    );
    setToast("プロジェクト内で並び替えました");
  }


  function handleDropOnWeekly(event) {
    event.preventDefault();
    const inboxId = event.dataTransfer.getData("inbox/id") || event.dataTransfer.getData("application/x-tray-item");
    if (inboxId) {
      acceptInboxItem(inboxId, "", "", { thisWeek: true, plain: true });
      setToast("TRAYからWeeklyにカテゴリなしタスクとして追加しました");
      return;
    }

    const id = event.dataTransfer.getData("task/id");
    if (!id) return;
    const relatedIds = [id, ...collectAncestorIds(id), ...collectDescendantIds(id)];
    commitTasks((prev) => prev.map((task) => (relatedIds.includes(task.id) ? { ...task, thisWeek: true, today: false, scheduledDate: "" } : task)));
    setToast("親子構造ごとWeekly Taskに追加しました");
  }

  function handleDropOnToday(event) {
    event.preventDefault();
    event.stopPropagation();
    const inboxId = event.dataTransfer.getData("inbox/id") || event.dataTransfer.getData("application/x-tray-item");
    if (inboxId) {
      acceptInboxItem(inboxId, "", "", { today: true, plain: true });
      setToast("TRAYからTodayにカテゴリなしタスクとして追加しました。今日のカレンダーにも表示されます");
      return;
    }

    const id = event.dataTransfer.getData("task/id");
    if (!id) return;
    upsertTask({ id, scheduledDate: toDateKey(new Date()), today: false, thisWeek: false });
    setToast("Todayに追加しました。今日のカレンダーにも表示されます");
  }

  function handleDropOnTask(event, parent) {
    event.preventDefault();
    event.stopPropagation();
    const id = event.dataTransfer.getData("task/id");
    if (!id || id === parent.id) return;
    const target = taskMap.get(id);
    if (!target || parent.parentId === id) return;

    const movedAcrossProject = target.category !== parent.category || target.project !== parent.project;
    if (movedAcrossProject) {
      upsertTask({ id, parentId: null, category: parent.category, project: parent.project });
      setToast(`移動：${parent.category} / ${parent.project} の並列タスクにしました`);
      return;
    }

    if (taskDepth(parent.id) >= MAX_DEPTH) { setToast("これ以上深い階層は作れません"); return; }
    upsertTask({ id, parentId: parent.id, category: parent.category, project: parent.project });
    setToast(`親子化：「${parent.title}」の子タスクにしました`);
  }

  function tasksForCategory(category) {
    return filteredTasks.filter((task) => task.category === category);
  }

  function taskDepth(id) {
    let depth = 0;
    let current = taskMap.get(id);
    while (current?.parentId && depth < 10) {
      depth++;
      current = taskMap.get(current.parentId);
    }
    return depth;
  }

  const MAX_DEPTH = 3;


  function childrenOf(parentId) {
    // sortOrder が無い子は、配列の並び（＝足した順）のまま。
    // 以前は題名順にしていたが、書いた順に並ばないのは本文として使えない。
    const order = new Map(tasks.map((t, i) => [t.id, i]));
    return filteredTasks
      .filter((task) => task.parentId === parentId)
      .sort((a, b) => {
        const ao = typeof a.sortOrder === "number" ? a.sortOrder : 999999;
        const bo = typeof b.sortOrder === "number" ? b.sortOrder : 999999;
        if (ao !== bo) return ao - bo;
        return (order.get(a.id) ?? 0) - (order.get(b.id) ?? 0);
      });
  }

  const todayKey = toDateKey(new Date());

  const weeklyTasks = useMemo(() => {
    return filteredTasks
      .filter((task) => isThisWeekUnscheduled(task))
      .sort((a, b) => {
        const ao = typeof a.weeklyOrder === "number" ? a.weeklyOrder : 999999;
        const bo = typeof b.weeklyOrder === "number" ? b.weeklyOrder : 999999;
        if (ao !== bo) return ao - bo;
        return (a.category || "").localeCompare(b.category || "", "ja") || (a.project || "").localeCompare(b.project || "", "ja") || a.title.localeCompare(b.title, "ja");
      });
  }, [filteredTasks]);

  // today の画面に出すもの。7days で TODAY と出ている列の中身そのまま。
  // 「今日」の数え方はアプリの中に2つある（昔からの today 旗と、日付）。
  // 画面に TODAY と出ているのは日付のほうなので、そちらに合わせる。
  const todayColumnTasks = useMemo(() => {
    const now = new Date();
    const forDay = rootTasksForDay({ tasks: filteredTasks, projectRules, dateKey: todayKey, date: now, todayKey });
    const plain = [];
    const groups = new Set();
    for (const t of forDay) {
      const key = `${t.category}::${t.project}`;
      // 繰り返しルールのあるプロジェクトは、1行ずつではなく束ごと出す（列と同じ）
      if (t.category && t.project && projectRules?.[key]) groups.add(key);
      else if (!t.__ghost) plain.push(t);
    }
    Object.entries(projectRules || {}).forEach(([key, rule]) => {
      if (ruleMatchesWeekday(rule, now, todayKey)) groups.add(key);
    });
    const grouped = [];
    groups.forEach((key) => {
      const [cat, ...rest] = key.split("::");
      const proj = rest.join("::");
      grouped.push(...filteredTasks.filter((t) => !t.archived && !t.plain && !t.parentId && t.category === cat && t.project === proj));
    });
    return [...plain, ...grouped];
  }, [filteredTasks, projectRules, todayKey]);

  const todayTasks = useMemo(() => {
    return filteredTasks
      .filter((task) => schedIsToday(task, todayKey))
      .sort((a, b) => {
        const ao = typeof a.todayOrder === "number" ? a.todayOrder : 999999;
        const bo = typeof b.todayOrder === "number" ? b.todayOrder : 999999;
        if (ao !== bo) return ao - bo;
        return (a.category || "").localeCompare(b.category || "", "ja") || (a.project || "").localeCompare(b.project || "", "ja") || a.title.localeCompare(b.title, "ja");
      });
  }, [filteredTasks, todayKey]);

  const weeklyRoots = weeklyFlat
    ? weeklyTasks
    : weeklyTasks.filter((task) => !task.parentId || !isThisWeekUnscheduled(taskMap.get(task.parentId)));

  async function syncNotion({ silent = false } = {}) {
    if (!notionToken || !notionDbId) {
      if (!silent) setToast("Notion Token と DB ID を設定してください");
      return;
    }
    setNotionSyncing(true);
    setNotionError(null);
    const cleanDbId = notionDbId.replace(/-/g, "").match(/[0-9a-f]{32}/i)?.[0] || notionDbId.replace(/-/g, "");
    addSyncLog(`📤 Notion同期開始${silent ? "（自動）" : ""} db=${cleanDbId.slice(0, 8)}…`);
    try {
      const res = await fetch("/api/notion-sync", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ token: notionToken, dbId: cleanDbId }),
      });
      const data = await res.json();
      if (!res.ok) {
        const detail = {
          stage: data.stage || "unknown",
          status: data.status || res.status,
          code: data.code || "",
          message: data.error || "sync failed",
          hint: data.hint || "",
        };
        setNotionError(detail);
        addSyncLog(`❌ Notion失敗 [${detail.stage}] ${detail.status} ${detail.code}: ${detail.message}`);
        if (detail.hint) addSyncLog(`💡 ${detail.hint}`);
        if (!silent) setToast(`Notion同期エラー (${detail.status})`);
        return;
      }

      // 一度取り込んだNotionページIDを永続記録してスキップ
      const seenKey = "taskspace-notion-seen";
      const seenIds = new Set(JSON.parse(localStorage.getItem(seenKey) || "[]"));

      const existingNotionIds = new Set(
        tasks.filter((t) => t.notionId).map((t) => t.notionId)
      );
      const newPages = data.pages.filter(
        (p) => !existingNotionIds.has(p.id) && !seenIds.has(p.id)
      );

      // 新規分のIDを seen に追加して保存
      data.pages.forEach((p) => seenIds.add(p.id));
      localStorage.setItem(seenKey, JSON.stringify([...seenIds]));

      if (newPages.length === 0) {
        addSyncLog(`✅ Notion取得 ${data.count ?? 0}件（新規なし）`);
        if (!silent) setToast("新しいNotionページはありませんでした");
      } else {
        const newTasks = newPages.map((p) => normalizeTask({
          id: uid(),
          notionId: p.id,
          title: `n_${p.title}`,
          category: "",
          project: "",
          plain: true,
          scheduledDate: "",
          status: "未着手",
          parentId: null,
        }));
        commitTasks((prev) => [...newTasks, ...prev]);
        addSyncLog(`✅ Notion取得 ${data.count ?? 0}件 → 新規${newPages.length}件をTRAYへ`);
        setToast(`${newPages.length}件をTRAYに追加しました`);
      }

      const now = new Date().toLocaleTimeString("ja-JP", { hour: "2-digit", minute: "2-digit" });
      setNotionLastSync(now);
      localStorage.setItem("taskspace-notion-last-sync", now);
    } catch (err) {
      setNotionError({ stage: "network", status: 0, code: "", message: err.message, hint: "アプリからAPIへの通信に失敗しました" });
      addSyncLog(`❌ Notion通信エラー: ${err.message}`);
      if (!silent) setToast(`Notion同期エラー: ${err.message}`);
    } finally {
      setNotionSyncing(false);
    }
  }

  // 最新の syncNotion を ref に保持（interval のクロージャ陳腐化を防ぐ）
  const syncNotionRef = useRef(syncNotion);
  syncNotionRef.current = syncNotion;

  // 自動同期: 起動時に1回 ＋ 5分ごと（トークン/DB設定済み かつ ONのとき）
  useEffect(() => {
    if (!notionAutoSync || !notionToken || !notionDbId) return;
    const run = () => syncNotionRef.current?.({ silent: true });
    run();
    const interval = setInterval(run, 5 * 60 * 1000);
    return () => clearInterval(interval);
  }, [notionAutoSync, notionToken, notionDbId]);

  function exitSelectMode() {
    setSelectMode(false);
    setSelectedIds(new Set());
    setSelectedTrayIds(new Set());
    setShowMovePanel(false);
  }

  // Shift+クリックの起点。最後にひとりで選んだところから数える。
  const selectAnchorRef = useRef(null);

  function onToggleSelect(id) {
    selectAnchorRef.current = id;
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }

  // Shift+クリック: 起点からここまでをまとめて選ぶ。
  // 段組みがあるので、並び順は配列ではなく画面の並びで見る。
  function onSelectRange(id) {
    const anchor = selectAnchorRef.current;
    if (!anchor || anchor === id) { onToggleSelect(id); return; }
    const all = Array.from(document.querySelectorAll("[data-task-id][tabindex]"))
      .map((el) => el.getAttribute("data-task-id"));
    const a = all.indexOf(anchor);
    const z = all.indexOf(id);
    if (a < 0 || z < 0) { onToggleSelect(id); return; }
    const [from, to] = a < z ? [a, z] : [z, a];
    setSelectedIds(new Set(all.slice(from, to + 1)));
  }

  function onToggleTraySelect(id) {
    setSelectedTrayIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }

  function bulkTrayToday() {
    const ids = [...selectedTrayIds];
    ids.forEach((id) => acceptInboxItem(id, "", "", { today: true, plain: true }));
    setToast(`${ids.length}件をTodayに追加しました`);
    exitSelectMode();
  }

  function bulkTrayWeekly() {
    const ids = [...selectedTrayIds];
    ids.forEach((id) => acceptInboxItem(id, "", "", { thisWeek: true, plain: true }));
    setToast(`${ids.length}件をWeeklyに追加しました`);
    exitSelectMode();
  }

  function bulkTrayDelete() {
    const ids = [...selectedTrayIds];
    addSyncLog(`🗑 TRAY一括削除 ${ids.length}件`);
    ids.forEach((id) => {
      addTombstone(TOMBSTONE_TRAY_KEY, id);
      dbDeleteTrayItem(id).then(() => addSyncLog(`✓ TRAY DELETE完了 id=${id.slice(0,8)}`)).catch((e) => addSyncLog(`✗ TRAY DELETE失敗: ${e?.message}`));
    });
    commitState((current) => ({
      ...current,
      inboxItems: (current.inboxItems || []).filter((i) => !selectedTrayIds.has(i.id)),
    }));
    setToast(`${ids.length}件を削除しました`);
    exitSelectMode();
  }

  function bulkToday() {
    const tKey = toDateKey(new Date());
    commitTasks((prev) => prev.map((t) => selectedIds.has(t.id) ? { ...t, scheduledDate: tKey, today: false, thisWeek: false } : t));
    setToast(`${selectedIds.size}件をTodayに追加しました`);
    exitSelectMode();
  }

  function bulkWeekly() {
    commitTasks((prev) => prev.map((t) => selectedIds.has(t.id) ? { ...t, thisWeek: true, today: false, scheduledDate: "" } : t));
    setToast(`${selectedIds.size}件をWeeklyに追加しました`);
    exitSelectMode();
  }

  function bulkArchive() {
    commitTasks((prev) => prev.map((t) => selectedIds.has(t.id) ? { ...t, archived: true, today: false, thisWeek: false } : t));
    setToast(`${selectedIds.size}件をアーカイブしました`);
    exitSelectMode();
  }

  function bulkDelete() {
    // ページ本文のブロックは、中の子も一緒に消す（Notion と同じ）。
    // タスク側の子タスクは親と別に生きるものなので、そのまま残す。
    const ids = [...new Set([...selectedIds].flatMap((id) =>
      taskMap.get(id)?.pageId ? [id, ...collectDescendantIds(id)] : [id]))];
    // プロジェクト所属タスクは Today/Weekly から外すだけ（プロジェクト側は保持）
    // plain タスク（カテゴリなし）のみ完全削除
    const toRemoveFromView = ids.filter((id) => taskMap.get(id)?.category);
    const toDelete = ids.filter((id) => !taskMap.get(id)?.category);

    if (toRemoveFromView.length > 0) {
      commitTasks((prev) => prev.map((t) => toRemoveFromView.includes(t.id) ? { ...t, today: false, thisWeek: false } : t));
    }
    if (toDelete.length > 0) {
      // plain タスク（今日/今週/特定日に配置済み）は TRAY に戻す、それ以外は完全削除
      const toTray = toDelete.filter((id) => { const t = taskMap.get(id); return t && (t.today || t.thisWeek || t.scheduledDate); });
      const toReallyDelete = toDelete.filter((id) => !toTray.includes(id));
      toTray.forEach((id) => {
        const t = taskMap.get(id);
        if (t) addInboxItem(t.title);
      });
      const allToRemove = [...toDelete]; // tray + delete 両方タスクから消す
      addSyncLog(`🗑 タスク一括削除 ${toReallyDelete.length}件`);
      toReallyDelete.forEach((id) => {
        addTombstone(TOMBSTONE_TASKS_KEY, id);
        dbDeleteTask(id).then(() => addSyncLog(`✓ タスク DELETE完了 id=${id.slice(0,8)}`)).catch((e) => addSyncLog(`✗ タスク DELETE失敗: ${e?.message}`));
      });
      commitTasks((prev) => prev.filter((t) => !allToRemove.includes(t.id)));
    }
    const removedCount = toRemoveFromView.length;
    const deletedCount = toDelete.length;
    setToast(removedCount > 0 && deletedCount > 0
      ? `${removedCount}件をビューから除外、${deletedCount}件をTRAYに戻しました`
      : removedCount > 0 ? `${removedCount}件をTodayとWeeklyから外しました`
      : `${deletedCount}件をTRAYに戻しました`);
    exitSelectMode();
  }

  function bulkMoveProject(category, project) {
    commitTasks((prev) => prev.map((t) => selectedIds.has(t.id) ? { ...t, category, project, parentId: null, plain: false } : t));
    setToast(`${selectedIds.size}件を ${category} / ${project} に移動しました`);
    exitSelectMode();
  }

  function addStockView() {
    const used = new Set(stockViews.map((v) => v.color));
    const color = STOCK_VIEW_COLORS.find((c) => !used.has(c)) || STOCK_VIEW_COLORS[stockViews.length % STOCK_VIEW_COLORS.length];
    const view = { id: `sv-${uid()}`, name: `STOCK ${stockViews.length + 1}`, color };
    persistStockViews([...stockViews, view]);
    setToast(`${view.name} を追加しました`);
  }

  function updateStockView(id, patch) {
    persistStockViews(stockViews.map((v) => (v.id === id ? { ...v, ...patch } : v)));
  }

  // ビューを消しても中のタスクは消さない。行き場を失うので STOCK から出す。
  function removeStockView(id) {
    if (stockViews.length <= 1) { setToast("最後のSTOCKビューは削除できません"); return; }
    const view = stockViews.find((v) => v.id === id);
    const isDefault = stockViews[0]?.id === id;
    commitTasks((prev) => prev.map((t) => {
      const belongs = t.stock && (t.stockViewId === id || (isDefault && !t.stockViewId));
      return belongs ? { ...t, stock: false, stockViewId: null } : t;
    }));
    persistStockViews(stockViews.filter((v) => v.id !== id));
    setToast(`${view?.name || "ビュー"} を削除し、中のタスクはSTOCKから出しました`);
  }

  // 選択分をまとめて STOCK へ。プロジェクト所属はそのまま、日付だけ外す。
  // TRAY 行はタスク化してから入れる（カテゴリなしのまま）。
  // ページ内でブロックを並べ替える。配列順がそのまま表示順。
  // 7days や TRAY からブロック本文に引っぱってきたときの持ち替え。
  // 日付のまま本文に置くと 7days にも残って二重に見えるので、予定は外す。
  function intoPage(task, pageId) {
    if (task.pageId === pageId) return {};
    return {
      // 箱に戻ったら、もといた箱の札は要らない
      ...(task.style?.pjTag ? { style: styleWithPjTag(task.style, null) } : {}),
      pageId,
      plain: true,
      scheduledDate: "",
      today: false,
      thisWeek: false,
      stock: false,
      stockViewId: null,
    };
  }

  // 本文から 7days などへ出すときは、本文の持ち物をすべて外す
  const OUT_OF_PAGE = { pageId: null, rowKey: null, col: 0, colWidth: null };

  function movePageBlock(id, targetId, after) {
    commitTasks((prev) => {
      const from = prev.findIndex((t) => t.id === id);
      if (from < 0) return prev;
      const moved = prev[from];
      const rest = prev.filter((t) => t.id !== id);
      const to = rest.findIndex((t) => t.id === targetId);
      if (to < 0) return prev;
      // 落とした相手と同じ階層・同じ列に揃える。
      // 列を引き継がないと、相手の列に入ったつもりで段組みから外れる。
      const target = rest[to];
      // 枠つきの列の頭は見出しなので、その上には入れずに下へ回す。
      const keepHead = !!target.style?.framed && target.rowKey;
      const next = [...rest];
      next.splice(after || keepHead ? to + 1 : to, 0, {
        ...moved,
        ...intoPage(moved, target.pageId),
        parentId: target.parentId ?? null,
        rowKey: target.rowKey ?? null,
        col: target.col ?? 0,
        colWidth: target.colWidth ?? null,
      });
      return next;
    });
  }

  // ブロックを相手の左右に落として、新しい列を起こす。
  // 相手がまだ単独の行なら、そこを起点に段組みを始める。
  function movePageBlockToNewColumn(id, targetId, dir) {
    commitTasks((prev) => {
      const moved = prev.find((t) => t.id === id);
      const target = prev.find((t) => t.id === targetId);
      if (!moved || !target || id === targetId) return prev;

      const rowKey = target.rowKey || `row-${uid()}`;
      const base = target.rowKey ? (target.col ?? 0) : 0;
      const placed = {
        ...moved,
        ...intoPage(moved, target.pageId),
        parentId: null,
        rowKey,
        col: base + dir,
        colWidth: null,
      };

      const rest = prev.filter((t) => t.id !== id).map((t) => {
        if (t.id === targetId) return { ...t, rowKey, col: base };
        if (t.rowKey !== rowKey) return t;
        // 割り込む側に合わせて、既存の列に番号を空ける。
        // 相手と同じ列（c === base）は動かさない。動かすと相手だけ取り残される。
        const c = t.col ?? 0;
        if (dir < 0 && c < base) return { ...t, col: c - 1 };
        if (dir > 0 && c > base) return { ...t, col: c + 1 };
        return t;
      });

      const to = rest.findIndex((t) => t.id === targetId);
      const next = [...rest];
      next.splice(dir < 0 ? to : to + 1, 0, placed);
      return next;
    });
  }

  // 前のブロックに文字を足して自分を消す。1回の更新でやらないと、
  // 後の書き込みが更新前の状態を元にして前の書き込みを消してしまう。
  function mergeBlockInto(prevId, taskId, mergedTitle) {
    forgetTask(taskId);
    commitTasks((prev) => prev
      .map((t) => (t.id === prevId ? { ...t, title: mergedTitle } : t))
      .filter((t) => t.id !== taskId));
  }

  // 配列順がそのまま表示順なので、2件の位置を入れ替える
  function swapTaskOrder(id, targetId, title) {
    commitTasks((prev) => {
      const a = prev.findIndex((t) => t.id === id);
      const b = prev.findIndex((t) => t.id === targetId);
      if (a < 0 || b < 0) return prev;
      // タイトルの確定も同じ更新に含める（別々に書くと巻き戻る）
      const next = prev.map((t) => (t.id === id && title != null ? { ...t, title } : t));
      [next[a], next[b]] = [next[b], next[a]];
      return next;
    });
  }

  function bulkMoveToStock(viewId) {
    const trayIds = [...selectedTrayIds];
    const taskCount = selectedIds.size;
    const trayCount = trayIds.length;
    const target = viewId || stockViews[0]?.id;
    if (taskCount > 0) {
      commitTasks((prev) => prev.map((t) => selectedIds.has(t.id)
        ? { ...t, stock: true, stockViewId: target, scheduledDate: "", today: false, thisWeek: false }
        : t));
    }
    trayIds.forEach((id) => {
      const item = inboxItems.find((i) => i.id === id);
      if (!item) return;
      const newTask = normalizeTask({ id: uid(), title: item.title, status: "未着手", parentId: null, memo: "", dueDate: "", plain: true, stock: true, stockViewId: target });
      commitState((current) => ({
        ...current,
        tasks: [newTask, ...current.tasks],
        inboxItems: (current.inboxItems || []).filter((i) => i.id !== id),
      }));
      addTombstone(TOMBSTONE_TRAY_KEY, id);
      dbDeleteTrayItem(id);
      dbUpsertTaskRow(newTask);
    });
    const name = stockViews.find((v) => v.id === target)?.name || "STOCK";
    setToast(`${taskCount + trayCount}件を${name}に入れました`);
    setShowMovePanel(false);
    exitSelectMode();
  }

  // ツールバーの現在値表示用。選択分で揃っているときだけその値を返す。
  const selectedTasksList = useMemo(
    () => tasks.filter((t) => selectedIds.has(t.id)),
    [tasks, selectedIds]
  );
  const selectionAllBold = selectedTasksList.length > 0 && selectedTasksList.every((t) => t.style?.bold);
  const selectionColor = useMemo(() => {
    if (selectedTasksList.length === 0) return null;
    const first = selectedTasksList[0].style?.color || "";
    return selectedTasksList.every((t) => (t.style?.color || "") === first) ? first : null;
  }, [selectedTasksList]);

  // 選択分の見た目（色・太さ）を変更する
  function bulkSetStyle(patch) {
    if (selectedIds.size === 0) return;
    commitTasks((prev) => prev.map((t) => {
      if (!selectedIds.has(t.id)) return t;
      const next = { ...(t.style || {}), ...patch };
      // 既定値だけになったら style ごと落として行を軽くする
      Object.keys(next).forEach((k) => { if (!next[k]) delete next[k]; });
      return { ...t, style: Object.keys(next).length ? next : null };
    }));
  }

  function bulkMoveTo(category, project) {
    const trayIds = [...selectedTrayIds];
    const taskCount = selectedIds.size;
    const trayCount = trayIds.length;
    if (taskCount > 0) commitTasks((prev) => prev.map((t) => selectedIds.has(t.id) ? { ...t, category, project, parentId: null, plain: false } : t));
    if (trayCount > 0) {
      trayIds.forEach((id) => {
        const item = inboxItems.find((i) => i.id === id);
        if (!item) return;
        const newTask = normalizeTask({ id: uid(), title: item.title, category, project, status: "未着手", parentId: null, memo: `Imported from Inbox`, dueDate: "", plain: false });
        commitState((current) => ({
          ...current,
          tasks: [newTask, ...current.tasks],
          inboxItems: (current.inboxItems || []).filter((i) => i.id !== id),
        }));
        addTombstone(TOMBSTONE_TRAY_KEY, id);
        dbDeleteTrayItem(id);
      });
    }
    setToast(`${taskCount + trayCount}件を ${category} / ${project} に移動しました`);
    setShowMovePanel(false);
    exitSelectMode();
  }

  function changeZoom(val) {
    const v = Math.min(2.0, Math.max(0.5, val));
    setZoom(v);
    localStorage.setItem("taskspace-zoom", String(v));
    applyZoom(v);
  }

  function applyFontSize(v) {
    let el = document.getElementById('ts-fontsize-style');
    if (!el) { el = document.createElement('style'); el.id = 'ts-fontsize-style'; document.head.appendChild(el); }
    // ここで吐く規則は !important なので、CSS 側で字の大きさを決めても勝てない。
    // 触る機械ぶんの底上げも、同じ場所でやらないと効かない。
    const px = (base, floorOnTouch) =>
      Math.max(base * v, isCoarsePointer() ? floorOnTouch : 0);
    el.textContent = [
      `.text-\\[9px\\]  { font-size: ${9  * v}px !important; }`,
      `.text-\\[10px\\] { font-size: ${10 * v}px !important; }`,
      `.text-\\[11px\\] { font-size: ${11 * v}px !important; }`,
      `.text-\\[12\\.5px\\] { font-size: ${12.5 * v}px !important; }`,
      `.text-xs   { font-size: ${Math.round(12 * v)}px !important; }`,
      `.text-sm   { font-size: ${Math.round(14 * v)}px !important; }`,
      `.text-base { font-size: ${Math.round(16 * v)}px !important; }`,
      `.text-xl   { font-size: ${Math.round(20 * v)}px !important; }`,
      `.text-2xl  { font-size: ${Math.round(24 * v)}px !important; }`,
      // 同じ強さの規則は後ろ勝ちなので、行と本文の大きさは最後に置く。
      // 先に書くと .text-[12.5px] に上書きされてしまう。
      // 見出しや自作の種別は大きさを直接持っているので、そこには手を出さない
      // （!important は直接の指定にも勝ってしまい、全部同じ大きさになる）。
      `.ts-row-text:not([style*="font-size"])   { font-size: ${px(12.5, 15)}px !important; }`,
      // 本文（PJ の箱）も 7days の行と同じ大きさ。指で触る機械だけは 16px を下回らせない
      // （iPhone は 16px 未満の欄に入ると、勝手に画面を拡大する）。
      `.ts-block-text:not([style*="font-size"]) { font-size: ${px(12.5, 16)}px !important; }`,
    ].join('\n');
  }

  // 画面の縮小。指で触る機械では1倍より小さくしない。
  // 縮めると字も一緒に縮んで、読むための大きさが帳消しになる。
  function applyZoom(v) {
    document.documentElement.style.zoom = String(isCoarsePointer() ? Math.max(v, 1) : v);
  }

  function changeFontSize(val) {
    const v = Math.min(1.5, Math.max(0.7, val));
    setFontSize(v);
    localStorage.setItem("taskspace-fontsize", String(v));
    applyFontSize(v);
  }

  // 初期zoom・fontsize適用
  useEffect(() => {
    applyZoom(zoom);
    applyFontSize(fontSize);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Enter で「同じ場所の直下」に空ブロックを作り、そのまま編集に入る
  const addBlockBelow = useCallback((task) => {
    // addTask は空タイトルを弾くので、いったん placeholder を入れて
    // すぐ編集状態にし、ドラフトは空で見せる（未入力のまま確定したら削除される）
    const created = addTask({
      title: "新規タスク",
      category: task.category || "",
      project: task.project || "",
      parentId: task.parentId || null,
      plain: !!task.plain,
      scheduledDate: task.scheduledDate || "",
      thisWeek: !!task.thisWeek,
      today: !!task.today,
      afterId: task.id,
      silent: true,
    });
    if (created) setPendingEditId(created.id);
    return created;
  }, [addTask]);

  // 同じタスクが複数のビューに描画されるため（例: 日付つきのプレーンタスクは
  // 7days と TRAY の両方に出る）、新規ブロックの編集は先に名乗った1つだけに渡す。
  // 2つ開くと、片方が blur したときに「空なので削除」が走ってブロックごと消える。
  // Today だけを大きく出す画面。開けているあいだは画面を消させない。
  const [todayFocus, setTodayFocus] = useState(false);
  const pendingClaimRef = useRef(null);
  const pendingKeepTextRef = useRef(false);
  // 開き直したあとにカーソルを置く位置。行ごと作り直されると各ブロックの
  // ref は道連れになるので、受け渡しはここに預ける。
  const pendingCaretRef = useRef(null);
  const blockEditValue = useMemo(() => ({
    addBlockBelow,
    // 自分で作ったブロックを編集状態で開きたいとき（ページの末尾追加など）
    // keepText: すでに中身のあるブロックを開くとき（↑↓ で移ってきたときなど）。
    // 既定は空で開く＝Enter で作ったばかりの空ブロック向け。
    markForEdit: (id, keepText = false, caret = null) => {
      pendingClaimRef.current = null;
      pendingKeepTextRef.current = !!keepText;
      pendingCaretRef.current = caret;
      setPendingEditId(id);
    },
    pendingKeepsText: () => pendingKeepTextRef.current,
    pendingCaret: () => pendingCaretRef.current,
    pendingEditId,
    // 行を書いている最中の Ctrl+Z / Ctrl+Y も、アプリの取り消し・やり直しにする
    undo: () => undoRef.current(),
    redo: () => redoRef.current(),
    historyEpoch,
    // 同じタスクが複数の画面に出ているとき、いま見ている画面の行だけが
    // 編集を受け取る。today を開いているのに、裏の 7days の行が先に
    // 名乗ると、Enter で作った行がどこにも出てこない。
    activeScope: todayFocus ? "today" : "main",
    claimPendingEdit: (id, scope = "main") => {
      if (scope !== (todayFocus ? "today" : "main")) return false;
      if (pendingEditId !== id || pendingClaimRef.current === id) return false;
      pendingClaimRef.current = id;
      setPendingEditId(null);
      return true;
    },
  }), [addBlockBelow, pendingEditId, todayFocus, historyEpoch]);

  const handleMarqueeSelect = useCallback((taskIds, trayIds) => {
    setSelectedIds(new Set(taskIds));
    setSelectedTrayIds(new Set(trayIds));
  }, []);

  // Esc で選択解除
  useEffect(() => {
    if (selectedIds.size === 0 && selectedTrayIds.size === 0) return;
    function onKey(e) {
      const tag = document.activeElement?.tagName?.toLowerCase();
      if (["input", "textarea", "select"].includes(tag)) return;
      if (e.key === "Escape") { setSelectedIds(new Set()); setSelectedTrayIds(new Set()); }
    }
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [selectedIds, selectedTrayIds]);

  // コマンドは非同期に走ることがある（追加欄では作成の次フレーム）。
  // useMemo で固めると古い tasks を掴んだ upsertTask が残り、
  // 直前に作ったタスクが「見つからない」扱いになって patch が捨てられる。
  // 参照は毎レンダー差し替え、外向きの関数だけ同一にしておく。
  const slashHandlers = useRef(null);
  slashHandlers.current = {
    upsertTask,
    removeTask,
    toggleDone,
    defaultStockViewId: stockViews[0]?.id,
    // 段組み: このブロックの横に新しい列を作る。
    // 行は rowKey で束ねるので、まだ単独ならこのブロックを起点に行を起こす。
    addColumn: (task, dir) => {
      const rowKey = task.rowKey || `row-${uid()}`;
      const base = task.rowKey ? (task.col ?? 0) : 0;
      const created = addTask({
        title: "", allowEmpty: true, plain: true, silent: true,
        pageId: task.pageId, blockType: "text",
        afterId: task.id,
      });
      commitTasks((prev) => prev.map((t) => {
        if (t.id === task.id) return { ...t, rowKey, col: base };
        if (created && t.id === created.id) return { ...t, rowKey, col: base + dir };
        // 同じ行の既存の列は、割り込む側に合わせてずらす。
        // 起点と同じ列（c === base）は動かさない。動かすと起点だけ取り残される。
        if (t.rowKey === rowKey && t.id !== task.id) {
          const c = t.col ?? 0;
          if (dir < 0 && c < base) return { ...t, col: c - 1 };
          if (dir > 0 && c > base) return { ...t, col: c + 1 };
        }
        return t;
      }));
      // 足した列にそのまま書けるようにする
      if (created) setPendingEditId(created.id);
    },
    addWeekRow: () => addWeekRow(),
    // 列を消す。中身は消さず、列から出して縦に戻す。
    removeColumn: (task) => {
      const { rowKey, col } = task;
      forgetTask(task.id);
      commitTasks((prev) => prev
        .filter((t) => t.id !== task.id)
        .map((t) => (t.rowKey === rowKey && (t.col ?? 0) === (col ?? 0)
          ? { ...t, rowKey: null, col: 0, colWidth: null }
          : t)));
      setToast("列を消しました（中身は残っています）");
    },
    clearColumns: (task) => {
      if (!task.rowKey) return;
      commitTasks((prev) => prev.map((t) =>
        t.rowKey === task.rowKey ? { ...t, rowKey: null, col: 0 } : t));
    },

    // キャンバスに置く。重ならないよう、既にある分だけ少しずらす。
    placeOnCanvas: (task) => {
      const n = tasks.filter((t) => t.canvasX != null).length;
      upsertTask({ id: task.id, canvasX: 40 + (n % 4) * 280, canvasY: 40 + Math.floor(n / 4) * 90 });
    },
    setBlockType: (task, blockType) => {
      // 区切り線は本文を持たないので、タイトルは種別名で置いておく
      const patch = { id: task.id, blockType };
      if (blockType === "divider") patch.title = "———";
      upsertTask(patch);
    },
    setStyle: (task, patch) => {
      const next = { ...(task.style || {}), ...patch };
      Object.keys(next).forEach((k) => { if (!next[k]) delete next[k]; });
      upsertTask({ id: task.id, style: Object.keys(next).length ? next : null });
    },
  };
  const slashValue = useMemo(() => ({
    upsertTask: (...a) => slashHandlers.current.upsertTask(...a),
    removeTask: (...a) => slashHandlers.current.removeTask(...a),
    toggleDone: (...a) => slashHandlers.current.toggleDone(...a),
    setBlockType: (...a) => slashHandlers.current.setBlockType(...a),
    addColumn: (...a) => slashHandlers.current.addColumn(...a),
    clearColumns: (...a) => slashHandlers.current.clearColumns(...a),
    addWeekRow: (...a) => slashHandlers.current.addWeekRow(...a),
    removeColumn: (...a) => slashHandlers.current.removeColumn(...a),
    placeOnCanvas: (...a) => slashHandlers.current.placeOnCanvas(...a),
    setStyle: (...a) => slashHandlers.current.setStyle(...a),
    get defaultStockViewId() { return slashHandlers.current.defaultStockViewId; },
  }), []);

  const selectionValue = useMemo(() => ({
    selectedIds,
    toggleTask: onToggleSelect,
    selectRange: onSelectRange,
    // 書いているところを Shift+クリックの起点として覚えておく
    noteAnchor: (id) => { selectAnchorRef.current = id; },
    selectMany: (ids) => setSelectedIds(new Set(ids)),
  }), [selectedIds]);

  // メモはアウトライン側に書く。木そのものは受け取らない
  //（受け取ると、アウトラインで1文字打つたびに画面ぜんたいが描き直される）。
  const outline = useOutlineApi();
  // 手書きの画面を開いている間は、アウトラインの重い仕事を持ち越してもらう。
  // 実機の計測で、書いている最中に画面を止めていたのは手書きではなく、
  // 60秒ごとの読み直しと、そのあとの端末への書き戻しだった。
  const sketching = quickAddOpen && quickAddMode === "sketch";
  useEffect(() => {
    outline.quiet?.(sketching);
    return () => outline.quiet?.(false);
  }, [sketching, outline]);

  const [quickAddKind, setQuickAddKind] = useState(() => {
    if (readSketchDraft().length) return "memo";
    try { return localStorage.getItem(QUICK_ADD_KIND_KEY) === "memo" ? "memo" : "task"; } catch { return "task"; }
  });
  function rememberKind(kind) {
    setQuickAddKind(kind);
    try { localStorage.setItem(QUICK_ADD_KIND_KEY, kind); } catch { /* noop */ }
  }
  async function submitQuickAdd(kind) {
    const title = quickAddTitle.trim();
    const strokes = quickAddMode === "sketch" ? quickAddSketch : [];
    if ((!title && !strokes.length) || sketchUploadRef.current) return;
    // 追加後の空欄へ遅れて届いた認識結果を入れない。
    quickAddVoice.cancel();
    if (strokes.length) {
      if (!hasDrive()) { setSketchMessage("画像の置き場を設定すると追加できます。手書きの下書きは残っています。"); return; }
      const controller = new AbortController();
      sketchUploadRef.current = controller;
      setSketchSaving(true);
      setSketchMessage("画像を保存しています…");
      const timer = setTimeout(() => controller.abort(), 30000);
      try {
        let url = sketchUploadedRef.current?.strokes === strokes ? sketchUploadedRef.current.url : null;
        if (!url) {
          const file = await sketchFile(strokes);
          if (controller.signal.aborted) return;
          const got = await uploadToDrive(file, undefined, { hint: title || "手書きのメモ", where: "ノート" }, { signal: controller.signal });
          url = got.url;
        }
        // 閉じたり次の入力へ進んだ後には、遅い転送結果を追加しない。
        if (sketchUploadRef.current !== controller || controller.signal.aborted) return;
        sketchUploadedRef.current = { strokes, url };
        if (!addMemo(title, url)) { setSketchMessage("追加できる状態になるまで下書きを残しています。もう一度追加してください。"); return; }
        rememberKind("memo");
        setQuickAddTitle("");
        changeSketch([]);
        sketchUploadedRef.current = null;
      } catch {
        if (sketchUploadRef.current === controller) setSketchMessage("手書きは下書きに残っています。つながってからもう一度追加してください。");
      } finally {
        clearTimeout(timer);
        if (sketchUploadRef.current === controller) { sketchUploadRef.current = null; setSketchSaving(false); }
      }
      return;
    }
    rememberKind(kind);
    if (kind === "memo") {
      if (!addMemo(title)) return;
    } else {
      addTask({
        title, category: "", project: "", plain: true,
        scheduledDate: quickAddWhen === "none" ? "" : quickAddWhen,
      });
      setToast(`「${title}」を追加しました`);
    }
    setQuickAddTitle("");
  }

  // きょうの日付の行に、メモを足す
  // 手書きのページが置いていったメモを、木へ入れる。
  // 入れられなければ預かったままにして、次の機会に試す（取りこぼさない）。
  useEffect(() => {
    let alive = true, timer = null;
    const drain = () => {
      if (!alive) return;
      const done = drainMemos((item) => outline.addMemo(item.date, item.text || "", item.image) !== null);
      if (done) setToast(`手書きのメモを ${done} 件、書きとめました`);
      if (queuedMemos().length) timer = setTimeout(drain, 3000);
    };
    drain();
    const again = () => { if (document.visibilityState === "visible") drain(); };
    document.addEventListener("visibilitychange", again);
    window.addEventListener("focus", again);
    return () => {
      alive = false;
      clearTimeout(timer);
      document.removeEventListener("visibilitychange", again);
      window.removeEventListener("focus", again);
    };
  }, [outline]);

  function addMemo(text, image) {
    const label = toDateKey(new Date());
    if (!outline.addMemo(label, text, image)) {
      setToast("アウトラインは別のタブで編集中です。入力はそのまま残しています");
      return false;
    }
    setToast(`${label} のメモに書きとめました`);
    return true;
  }

  // 画面を保つ設定。パネルを閉じても効いたままにしたいので、ここで持つ。
  const keepScreen = useKeepScreen(
    todayTasks.filter((t) => t.status !== "完了").length,
  );

  // 既存の分割は同じグループへ移し、タブ追加だけで配置を変えない。
  const [panes, setPanes] = useState(() => {
    try {
      const saved = JSON.parse(localStorage.getItem(PANES_KEY) || "null");
      if (Array.isArray(saved) && saved.length) {
        return saved.slice(0, MAX_PANES).map((p, i) => ({
          id: p?.id || `pane-${i}`,
          mode: p?.mode === "outline" ? "outline" : "tasks",
          weight: Number(p?.weight) > 0 ? Number(p.weight) : 1,
          group: typeof p?.group === "string" ? p.group : "legacy",
        }));
      }
    } catch { /* 壊れていたら作り直す */ }
    return [{ id: "pane-0", mode: "tasks", weight: 1, group: "legacy" }];
  });
  const [activePaneId, setActivePaneId] = useState(() => {
    try { return localStorage.getItem("taskspace-active-pane-v1"); } catch { return null; }
  });
  const activePane = panes.find((p) => p.id === activePaneId) || panes[0];
  // ⚙ を開いたときだけ数える（千行を毎回なめない）
  const usageLines = useMemo(
    () => (showSettingsPanel ? formatUsage(usageCounts({
      tasks, inboxItems, categories, projectRules, stockViews, customBlockTypes, panes, hiddenPanels,
      notion: !!(notionToken && notionDbId), drive: hasDrive(),
    })) : []),
    [showSettingsPanel, tasks, inboxItems, categories, projectRules, stockViews, customBlockTypes, panes, hiddenPanels, notionToken, notionDbId],
  );
  const [paneLayouts, setPaneLayouts] = useState(() => {
    try { const value = JSON.parse(localStorage.getItem("taskspace-pane-layouts-v1") || "{}"); return value && typeof value === "object" && !Array.isArray(value) ? value : {}; } catch { return {}; }
  });
  const [widePanes, setWidePanes] = useState(() => window.matchMedia("(min-width: 1024px)").matches);
  useEffect(() => {
    const media = window.matchMedia("(min-width: 1024px)");
    const changed = () => setWidePanes(media.matches);
    media.addEventListener("change", changed); return () => media.removeEventListener("change", changed);
  }, []);
  const paneLayout = paneLayouts[activePane.group] || {};
  const paneDirection = ["row", "column"].includes(paneLayout.direction) ? paneLayout.direction : "auto";
  const panesInRow = paneDirection === "auto" ? widePanes : paneDirection === "row";
  const groupPanes = panes.filter((p) => p.group === activePane.group);
  const visiblePanes = paneLayout.reversed ? [...groupPanes].reverse() : groupPanes;
  function rememberPaneLayout(next) {
    setPaneLayouts((previous) => {
      const value = { ...previous, [activePane.group]: next };
      try { localStorage.setItem("taskspace-pane-layouts-v1", JSON.stringify(value)); } catch { /* この画面では切り替えられる */ }
      return value;
    });
  }
  const [paneMenu, setPaneMenu] = useState(null);
  const paneMenuRef = useRef(null), paneMenuPointerRef = useRef(false), paneMenuTimerRef = useRef(null);
  function openPaneMenu(target) {
    paneMenuPointerRef.current = false;
    const rect = target.getBoundingClientRect();
    setPaneMenu({ x: Math.max(8, Math.min(window.innerWidth - 128, rect.x + rect.width / 2 - 60)), y: Math.max(8, Math.min(window.innerHeight - 64, rect.y + rect.height / 2 - 28)) });
  }
  useEffect(() => {
    if (!paneMenu) return;
    const dismiss = (event) => {
      if (event.type === "keydown" ? event.key === "Escape" : !paneMenuRef.current?.contains(event.target)) setPaneMenu(null);
    };
    const close = () => setPaneMenu(null);
    document.addEventListener("pointerdown", dismiss); document.addEventListener("keydown", dismiss);
    window.addEventListener("resize", close);
    return () => { document.removeEventListener("pointerdown", dismiss); document.removeEventListener("keydown", dismiss); window.removeEventListener("resize", close); };
  }, [paneMenu]);
  const [showPaneAdd, setShowPaneAdd] = useState(false);
  const paneAddRef = useRef(null);
  useEffect(() => {
    if (!showPaneAdd) return;
    const dismiss = (event) => {
      if (event.type === "keydown" ? event.key === "Escape" : !paneAddRef.current?.contains(event.target)) setShowPaneAdd(false);
    };
    document.addEventListener("pointerdown", dismiss);
    document.addEventListener("keydown", dismiss);
    return () => {
      document.removeEventListener("pointerdown", dismiss);
      document.removeEventListener("keydown", dismiss);
    };
  }, [showPaneAdd]);
  function activatePane(id) {
    setPaneMenu(null);
    setActivePaneId(id);
    try { localStorage.setItem("taskspace-active-pane-v1", id); } catch { /* noop */ }
  }
  const rememberPanes = (next) => {
    try { localStorage.setItem(PANES_KEY, JSON.stringify(next)); } catch { /* noop */ }
    return next;
  };
  function addPane(split, direction) {
    if (panes.length >= MAX_PANES) return;
    const id = `pane-${uid()}`;
    setPanes((prev) => {
      if (prev.length >= MAX_PANES) return prev;
      // 作業中の種類を引き継ぐ。taskからはすぐメモを書けるoutlinerを開く。
      const last = activePane.mode;
      const mode = last === "tasks" && prev.some((p) => p.mode === "tasks") ? "outline" : last;
      // 分割するグループだけ均等にし、別タブの取り分は変えない。
      return rememberPanes([...prev, { id, mode, group: split ? activePane.group : id, weight: 1 }].map((p) => split && p.group === activePane.group ? { ...p, weight: 1 } : p));
    });
    if (split && direction) rememberPaneLayout({ direction, reversed: !!paneLayout.reversed });
    activatePane(id);
    setShowPaneAdd(false);
  }
  function closePane(id) {
    setPaneMenu(null);
    if (panes.length <= 1) return;
    const closing = panes.find((p) => p.id === id);
    if (id === activePane.id) {
      const remaining = panes.filter((p) => p.id !== id);
      const next = remaining.find((p) => p.group === activePane.group) || remaining[Math.max(0, panes.findIndex((p) => p.id === id) - 1)];
      activatePane(next.id);
    }
    setPanes((prev) => (prev.length <= 1
      ? prev
      : rememberPanes(prev.filter((p) => p.id !== id).map((p) => p.group === closing?.group ? { ...p, weight: 1 } : p))));
  }
  // 枠と枠のあいだをつまんで、取り分を付け替える。
  // 横に並んでいるときは左右、縦に積んでいるときは上下。
  const panesRef = useRef(null);
  const paneDraggedRef = useRef(false), paneResizeCleanupRef = useRef(null), paneLastPointerRef = useRef(-1000);
  useEffect(() => () => { paneResizeCleanupRef.current?.(); clearTimeout(paneMenuTimerRef.current); }, []);
  function startPaneResize(e, index) {
    if (!e.isPrimary || e.button !== 0) return;
    paneResizeCleanupRef.current?.();
    clearTimeout(paneMenuTimerRef.current);
    paneDraggedRef.current = false;
    setPaneMenu(null);
    e.preventDefault();
    const row = panesRef.current;
    if (!row) return;
    const box = row.getBoundingClientRect();
    // 並びは画面の広さで変わるので、そのときの向きを見て決める
    const upright = getComputedStyle(row).flexDirection.startsWith("column");
    const total = upright ? box.height : box.width;
    const from = upright ? e.clientY : e.clientX;
    const base = visiblePanes.map((p) => p.weight ?? 1);
    const sum = base[index - 1] + base[index];
    const captureTarget = e.target.closest("button") || e.currentTarget;
    captureTarget.setPointerCapture(e.pointerId);
    const move = (ev) => {
      if (ev.pointerId !== e.pointerId) return;
      if (Math.hypot(ev.clientX - e.clientX, ev.clientY - e.clientY) < 6 && !paneDraggedRef.current) return;
      paneDraggedRef.current = true;
      // 動かした距離を、2つの枠が分け合っている取り分に換算する
      const share = (((upright ? ev.clientY : ev.clientX) - from) / total) * visiblePanes.length;
      const left = Math.max(0.25, Math.min(sum - 0.25, base[index - 1] + share));
      setPanes((prev) => prev.map((p) => {
        if (p.id === visiblePanes[index - 1].id) return { ...p, weight: left };
        if (p.id === visiblePanes[index].id) return { ...p, weight: sum - left };
        return p;
      }));
    };
    const cleanup = () => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
      window.removeEventListener("pointercancel", up);
      paneResizeCleanupRef.current = null;
    };
    const up = (ev) => {
      if (ev.pointerId !== e.pointerId) return;
      cleanup(); setPanes((prev) => rememberPanes(prev));
      if (captureTarget.matches("[data-pane-rotate]") && ev.type === "pointerup") {
        // Safariではpointerdownの抑止後にclickが来ないため、実ポインターはupで確定する。
        paneLastPointerRef.current = performance.now();
        if (!paneDraggedRef.current) {
          // マウスの二度押しは従来の均等化を優先し、タッチは待たずに開く。
          if (e.pointerType === "mouse") paneMenuTimerRef.current = setTimeout(() => openPaneMenu(captureTarget), 300);
          else openPaneMenu(captureTarget);
        }
      }
    };
    paneResizeCleanupRef.current = cleanup;
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
    window.addEventListener("pointercancel", up);
  }
  function evenPanes() {
    setPanes((prev) => rememberPanes(prev.map((p) => p.group === activePane.group ? { ...p, weight: 1 } : p)));
  }

  function setPaneMode(id, mode) {
    setPanes((prev) => rememberPanes(prev.map((p) => (p.id === id ? { ...p, mode } : p))));
    activatePane(id);
  }

  const [typeEditor, setTypeEditor] = useState(false);
  // Supabase に列が無くて、この端末にしか残らない項目
  const missingNoticeRef = useRef(false);
  // Supabase にまだ無い列。Realtime で来た行にも同じ手当てをする。
  const absentFieldsRef = useRef([]);
  const [missingColumns, setMissingColumns] = useState([]);

  const [boardName, setBoardName] = useState(() => {
    try { return localStorage.getItem(BOARD_NAME_KEY) ?? "ボード"; } catch { return "ボード"; }
  });

  // 月〜日の日付ブロックを、横一列の段組みとして一気に置く
  // 列を1本足す。列は独立した持ち物なので、中身を消しても残る。
  // PJ の箱を、別の段へ置き直す。
  //   into … その段の、ある列の左右へ差し込む
  //   row  … 新しい段として、ある段の上／下へ置く
  // 段は rowKey で束ね、画面の並びは配列の順で決まるので、両方を直す。
  function placePjColumn(fromRowKey, fromCol, target, headId) {
    commitTasks((prev) => {
      const onBoard = (t) => t.pageId === BOARD_PAGE_ID && !t.archived && !t.parentId;
      // その列の中身を、箱の見出しごとに区切る。動かすのは掴んだ箱だけ。
      const inColumn = prev.filter((t) => onBoard(t) && t.rowKey === fromRowKey && (t.col ?? 0) === fromCol);
      const isHead = (t) => t.blockType === "column" || t.style?.framed;
      const picked = [];
      let taking = !headId;
      for (const t of inColumn) {
        if (isHead(t)) taking = headId ? t.id === headId : true;
        if (taking) picked.push(t);
      }
      const movedIds = new Set((picked.length ? picked : inColumn).map((t) => t.id));
      if (!movedIds.size) return prev;

      // 抜けたあとの段は、列番号を詰めておく（穴が空くと並べ替えが狂う）
      const compact = (list) => {
        const cols = [...new Set(list
          .filter((t) => onBoard(t) && t.rowKey === fromRowKey && !movedIds.has(t.id))
          .map((t) => t.col ?? 0))].sort((a, b) => a - b);
        const number = new Map(cols.map((c, i) => [c, i]));
        return list.map((t) => (onBoard(t) && t.rowKey === fromRowKey && !movedIds.has(t.id) && number.has(t.col ?? 0)
          ? { ...t, col: number.get(t.col ?? 0) } : t));
      };
      // 配列の中でも、置いた先の段のそばへ移す（段の上下の並びは配列順で決まる）
      const relocate = (list, anchorRowKey, before) => {
        const moving = list.filter((t) => movedIds.has(t.id));
        const rest = list.filter((t) => !movedIds.has(t.id));
        const marks = rest
          .map((t, i) => (onBoard(t) && t.rowKey === anchorRowKey ? i : -1))
          .filter((i) => i >= 0);
        if (!marks.length) return [...rest, ...moving];
        const at = before ? marks[0] : marks[marks.length - 1] + 1;
        return [...rest.slice(0, at), ...moving, ...rest.slice(at)];
      };

      if (target.kind === "stack") {
        // 行き先の列の末尾へ積む。列番号はその列のもの、並びもその列のすぐ後ろ。
        let next = prev.map((t) => (movedIds.has(t.id)
          ? { ...t, rowKey: target.rowKey, col: target.col, colWidth: null } : t));
        next = compact(next);
        const moving = next.filter((t) => movedIds.has(t.id));
        const rest = next.filter((t) => !movedIds.has(t.id));
        const marks = rest
          .map((t, i) => (onBoard(t) && t.rowKey === target.rowKey && (t.col ?? 0) === target.col ? i : -1))
          .filter((i) => i >= 0);
        const at = marks.length ? marks[marks.length - 1] + 1 : rest.length;
        return [...rest.slice(0, at), ...moving, ...rest.slice(at)];
      }

      if (target.kind === "into") {
        const cols = [...new Set(prev
          .filter((t) => onBoard(t) && t.rowKey === target.rowKey && !movedIds.has(t.id))
          .map((t) => t.col ?? 0))].sort((a, b) => a - b);
        let at = cols.indexOf(target.col);
        if (at < 0) at = cols.length;
        else if (target.after) at += 1;
        const order = [...cols];
        order.splice(at, 0, null);          // null が動かしてきた箱の居場所
        const number = new Map();
        order.forEach((c, i) => { if (c !== null) number.set(c, i); });
        const movedCol = order.indexOf(null);
        let next = prev.map((t) => {
          if (movedIds.has(t.id)) return { ...t, rowKey: target.rowKey, col: movedCol };
          if (onBoard(t) && t.rowKey === target.rowKey && number.has(t.col ?? 0)) return { ...t, col: number.get(t.col ?? 0) };
          return t;
        });
        if (target.rowKey !== fromRowKey) next = compact(next);
        return relocate(next, target.rowKey, false);
      }

      const key = `row-${uid()}`;
      let next = prev.map((t) => (movedIds.has(t.id) ? { ...t, rowKey: key, col: 0, colWidth: null } : t));
      next = compact(next);
      return relocate(next, target.rowKey, target.before);
    });
  }

  function addBoardColumn() {
    const here = tasks.filter((t) => t.pageId === BOARD_PAGE_ID && !t.archived && !t.parentId);
    const inRow = here.filter((t) => t.rowKey);
    const rowKey = inRow[0]?.rowKey || `row-${uid()}`;
    const nextCol = inRow.length ? Math.max(...inRow.map((t) => t.col ?? 0)) + 1 : 0;
    const made = normalizeTask({
      id: uid(), title: "", category: "", project: "", status: "未着手", plain: true,
      pageId: BOARD_PAGE_ID, blockType: "column", rowKey, col: nextCol,
    });
    addRawBlocks([made]);
    setPendingEditId(made.id);
  }



  // 過去の日付に置いたまま終わっていないものを、今日へまとめて持ってくる。
  // 今日の列のいちばん下に、古い日付のものから並べる。取り消し（Ctrl+Z）で戻せる。
  const carryOverCount = useMemo(
    () => (showSettingsPanel ? tasks.filter((t) => isCarriedOver(t, todayKey)).length : 0),
    [showSettingsPanel, tasks, todayKey],
  );
  function carryOverPastTasks() {
    const { moved } = carryOverToToday(snapshot().tasks, todayKey);
    if (!moved.length) { setToast("今日より前の未完了タスクはありません"); return; }
    const [, m, d] = todayKey.split("-");
    const ok = window.confirm(`今日より前の日付で終わっていないタスク ${moved.length}件を、今日（${Number(m)}/${Number(d)}）に移します。\n今日の列のいちばん下に並びます。よろしいですか？`);
    if (!ok) return;
    commitTasks((prev) => carryOverToToday(prev, todayKey).rows);
    setToast(`${moved.length}件を今日に移しました（Ctrl+Z で戻せます）`);
  }

  // この端末のいまの並びを、全端末の並びにする（設計の段 2 の最初の割り当て）。
  // 全部の行にキーを振り直して送る。ほかの端末は、届いたキーの順に並び直る。
  function adoptThisDeviceOrder() {
    const count = snapshot().tasks.length;
    const ok = window.confirm(
      `この端末のいまの並び（${count}件）を、すべての端末の並びにします。\n`
      + "ほかの端末の並びは、この端末に合わせて並び直ります。よろしいですか？"
    );
    if (!ok) return;
    commitTasks((prev) => repairOrderKeys(prev.map((t) => ({ ...t, orderKey: null }))).rows);
    addSyncLog(`🧭 この端末の並びで、${count}件に並び順を振りました（送っています）`);
    setToast("この端末の並びを、全端末の並びにしました");
  }

  // 向こうの行が空のままで直らないときの逃げ道。
  // この端末の内容を、全部まとめて送り直す。
  function resendEverything() {
    syncedTasksRef.current = new Map();
    syncedTrayRef.current = new Map();
    setToast("この端末の内容を Supabase に送り直しています…");
    // 保存は tasks の変化で走るので、同じ中身で作り直して火をつける
    commitTasks((prev) => prev.map((t) => ({ ...t })));
  }

  // 画像にあったボードの構成を、そのまま組み立てて入れる。
  // いまあるブロックは消さず、新しい行として足す。
  function insertBoardTemplate() {
    const rowKey = `row-${uid()}`;
    const made = [];
    if (BOARD_TEMPLATE.done) {
      made.push(normalizeTask({
        id: uid(), title: BOARD_TEMPLATE.done, category: "", project: "", status: "完了",
        plain: true, pageId: BOARD_PAGE_ID, blockType: "task",
      }));
    }
    BOARD_TEMPLATE.columns.forEach(([name, color, items], col) => {
      const head = normalizeTask({
        id: uid(), title: name, category: "", project: "", status: "未着手", plain: true,
        pageId: BOARD_PAGE_ID, blockType: "column", rowKey, col,
        style: { color, size: 13, weight: 700 },
      });
      made.push(head);
      const walk = (list, parentId) => {
        for (const [title, opt = {}, children] of list) {
          const node = normalizeTask({
            id: uid(), title, category: "", project: "", status: "未着手", plain: true,
            pageId: BOARD_PAGE_ID, blockType: opt.type || "task", rowKey, col, parentId,
            style: opt.color ? { color: opt.color } : null,
          });
          made.push(node);
          if (children?.length) walk(children, node.id);
        }
      };
      walk(items, null);
    });
    addRawBlocks(made);
    setToast(`ボードに${BOARD_TEMPLATE.columns.length}列・${made.length}件を入れました（Ctrl+Z で取り消せます）`);
  }

  function addWeekRow() {
    const base = getWeekDays(new Date());
    const rowKey = `row-${uid()}`;
    const made = base.map((d, i) => normalizeTask({
      id: uid(), title: "", category: "", project: "", status: "未着手", plain: true,
      pageId: BOARD_PAGE_ID, blockType: "day", dayDate: toDateKey(d),
      rowKey, col: i,
    }));
    addRawBlocks(made);
    setToast("一週間ぶんの日付ブロックを並べました");
  }

  // 縦のカテゴリを1本足す。頭の行を作って、そこから書き始められるようにする。
  // ボードの中身を、親ブロックごとに縦の列へ分ける。
  // 「DESIGNART / WORK / 結婚式関連」のように、頭の行とその子で1列になる。


  // 日付ブロックが 7days と同じ実体を触るのに要るもの
  const dayDeps = {
    tasks: filteredTasks, projectRules, childrenOf, toggleDone, removeTask,
    categoryTone, setSelectedTaskId, selectedTaskId, setSelectedProject, addTask,
    stockViews, stockRootsByView, updateStockView,
  };

  // 7days の下の自由ブロック。ページ本文と同じものを、固定の持ち主で置いている。
  const boardBlocks = (
    <div data-board className="mt-3 rounded-lg border border-white/10 bg-white/[0.02] px-3 py-3 sm:px-5">
      {/* 狭い画面ではボタンが入りきらないので折り返す */}
      <div className="mb-2 flex flex-wrap items-center gap-2">
        <input
          aria-label="この場所の名前"
          value={boardName}
          onChange={(e) => {
            setBoardName(e.target.value);
            try { localStorage.setItem(BOARD_NAME_KEY, e.target.value); } catch { /* quota */ }
          }}
          placeholder="名前をつける"
          className="min-w-[8rem] flex-1 bg-transparent text-sm font-semibold tracking-tight ts-text outline-none placeholder:text-neutral-700"
        />
        <button
          onClick={addBoardColumn}
          title="PJ の箱をひとつ足す（入りきらないぶんは下の段へ）"
          className="shrink-0 rounded border border-white/10 px-1.5 py-1 text-[10px] text-neutral-500 transition hover:bg-white/[0.06] hover:text-neutral-300"
        >
          ＋PJ
        </button>
      </div>
      {typeEditor && (
        <BlockTypeEditor
          customTypes={customBlockTypes}
          onSave={persistCustomTypes}
          onClose={() => setTypeEditor(false)}
        />
      )}
      <BlockArea
        pageId={BOARD_PAGE_ID}
        tasks={tasks}
        upsertTask={upsertTask}
        removeTask={removeTask}
        toggleDone={toggleDone}
        setSelectedTaskId={setSelectedTaskId}
        childrenOf={childrenOf}
        addTask={addTask}
        mapTasks={mapTasks}
        onReorder={swapTaskOrder}
        onPlacePj={placePjColumn}
        onMergeBlocks={mergeBlockInto}
        // Shift+Tab: 1段だけ戻し、もとの親のすぐ後ろ（＝同じ PJ の箱）に置く
        onOutdentBlocks={(ids, patches) => commitTasks((prev) => outdentBlocks(prev, ids, patches))}
        dayDeps={dayDeps}
        placeholder="ここは自由。クリックして書き始める。/ でコマンド、/PJを追加する で PJ の箱。"
        tailClass="mt-1 min-h-[120px] cursor-text pt-2 text-[13px] text-neutral-700"
      />
    </div>
  );

  // タスク画面の中身。枠（ペイン）のどこに置くか選べるよう、変数にしておく。
  const taskBody = (
    <>
        {viewMode === "list" && use5col && (
          <>
          {(
            <div className={classNames("block ", (selectedTask || selectedProject) && "md:pr-[384px]")}>
              <SevenDayView tasks={filteredTasks} projectRules={projectRules} taskMap={taskMap} childrenOf={childrenOf} upsertTask={upsertTask} removeTask={removeTask} addTask={addTask} toggleDone={toggleDone} categoryTone={categoryTone} setSelectedTaskId={setSelectedTaskId} selectedTaskId={selectedTaskId} setSelectedProject={setSelectedProject} />
              {boardBlocks}
            </div>
          )}
          <div
            style={{ gridTemplateColumns: "repeat(auto-fit, minmax(220px, 1fr))" }}
            className={classNames("grid gap-2 items-start pb-2", (selectedTask || selectedProject) && "md:pr-[384px]")}
          >
            {/* TRAY column。しまってあるときは出さない（中身はそのまま） */}
            {!hiddenPanels.has("tray") && (
            <div className="min-w-0">
              <div className="rounded-lg border border-white/10 bg-white/[0.02]">
                <div className="sticky top-0 flex items-baseline justify-between gap-2 border-b border-white/10 ts-bg-veil px-2 py-1.5 backdrop-blur">
                  <span className="text-sm font-bold text-neutral-200">TRAY</span>
                  <span className="text-[10px] text-neutral-500">{tasks.filter(t => !t.archived && !t.stock && !t.pageId).length + inboxItems.length}</span>
                </div>
                <div className="flex flex-col gap-0.5 px-2 py-2">
                  {(() => {
                    // TRAY は「まだどこにも置いていないもの」だけ。
                    // 日付が付いていれば 7days に、pageId があればボードに出ているので、
                    // ここに重ねて出すと同じものが2か所に見える。
                    const rootTrayTasks = tasks.filter(t => !t.archived && !t.stock && !t.pageId && !t.scheduledDate && !t.parentId);
                    return rootTrayTasks.map((task, idx) => (
                      <TrayTask
                        key={task.id}
                        task={task}
                        listNumber={numberedIndex(rootTrayTasks, idx)}
                        depth={0}
                        toggleDone={toggleDone}
                        upsertTask={upsertTask}
                        removeTask={removeTask}
                        setSelectedTaskId={setSelectedTaskId}
                        selectedTaskId={selectedTaskId}
                        childrenOf={childrenOf}
                        selectMode={selectMode}
                        selectedIds={selectedIds}
                        onToggleSelect={onToggleSelect}
                        onIndent={() => {
                          if (idx === 0) return;
                          const prev = rootTrayTasks[idx - 1];
                          upsertTask({ id: task.id, parentId: prev.id });
                        }}
                        onOutdent={() => {
                          if (!task.parentId) return;
                          upsertTask({ id: task.id, parentId: null });
                        }}
                      />
                    ));
                  })()}
                  {inboxItems.map((item) => (
                    <div
                      key={item.id}
                      data-tray-id={item.id}
                      onClick={() => onToggleTraySelect(item.id)}
                      onDoubleClick={() => acceptInboxItem(item.id, "", "", { plain: true }, {})}
                      className={classNames(
                        "flex items-start gap-1 rounded px-1.5 py-1 text-[12.5px] transition cursor-pointer hover:bg-white/[0.06]",
                      )}
                    >
                      <span className="mt-0.5 shrink-0 text-[9px] text-neutral-600 font-bold">n</span>
                      <div className="min-w-0 flex-1">
                        <div className="break-words text-neutral-300">{item.title}</div>
                        <div className="text-[9px] text-neutral-600">{item.source}</div>
                      </div>
                    </div>
                  ))}
                </div>
              </div>
            </div>
            )}
            {/* STOCK views。しまっているときは丸ごと出さない */}
            {!hiddenPanels.has("stock") && stockViews.map((view) => (
              <div key={view.id} className="min-w-0">
                <StockColumn
                  view={view}
                  tasks={stockRootsByView.get(view.id) || []}
                  childrenOf={childrenOf}
                  categoryTone={categoryTone}
                  toggleDone={toggleDone}
                  upsertTask={upsertTask}
                  removeTask={removeTask}
                  selectedTaskId={selectedTaskId}
                  setSelectedTaskId={setSelectedTaskId}
                  selectMode={selectMode}
                  onUnstock={(id) => upsertTask({ id, stock: false, stockViewId: null })}
                  onUpdateView={(patch) => updateStockView(view.id, patch)}
                  onRemoveView={() => removeStockView(view.id)}
                  canRemove={stockViews.length > 1}
                />
              </div>
            ))}
            {!hiddenPanels.has("stock") && (
              <div className="min-w-0">
                <button
                  onClick={addStockView}
                  className="flex w-full items-center justify-center gap-1.5 rounded-lg border border-dashed border-white/15 px-3 py-3 text-xs text-neutral-500 transition hover:border-white/30 hover:bg-white/[0.04] hover:text-neutral-300"
                >
                  <Plus className="h-3.5 w-3.5" />
                  STOCKビューを追加
                </button>
              </div>
            )}
          </div>
          {/* 5列モードでもカレンダーは下に残す */}
          <div className={classNames("block ", (selectedTask || selectedProject) && "md:pr-[384px]")}>
            <CalendarView month={calendarMonth} setMonth={setCalendarMonth} tasks={filteredTasks} projectRules={projectRules} categoryTone={categoryTone} setSelectedTaskId={setSelectedTaskId} setSelectedProject={setSelectedProject} />
          </div>
          </>
        )}

        {viewMode === "list" && !use5col && (
        <div className={classNames("flex flex-col gap-2 ", (selectedTask || selectedProject) && "md:pr-[384px]")}>
          {(() => {
            // Group consecutive board-type sections into a shared auto-fit grid
            const BOARD_KEYS = new Set(["tray", "today", "weekly"]);
            const chunks = [];
            for (const key of panelOrder) {
              // しまってある段は組み立てない（中身はそのまま残る）
              if (hiddenPanels.has(key)) continue;
              if (BOARD_KEYS.has(key)) {
                if (chunks.length && chunks[chunks.length - 1].type === "board-group") {
                  chunks[chunks.length - 1].keys.push(key);
                } else {
                  chunks.push({ type: "board-group", keys: [key] });
                }
              } else {
                chunks.push({ type: "standalone", key });
              }
            }

            const trayEl = (
              <InboxTray
                label={sectionLabels.tray}
                items={inboxItems}
                updateInboxItem={updateInboxItem}
                removeInboxItem={removeInboxItem}
                moveInboxItem={moveInboxItem}
                addInboxItem={addInboxItem}
                acceptInboxItem={acceptInboxItem}
                selectMode={selectMode}
                selectedTrayIds={selectedTrayIds}
                onToggleTraySelect={onToggleTraySelect}
              />
            );
            const todayEl = (
              <TodayColumn
                label={sectionLabels.today}
                wrapClass=""
                todayTasks={todayTasks}
                collapsed={collapsed}
                setCollapsed={setCollapsed}
                taskMap={taskMap}
                categoryTone={categoryTone}
                upsertTask={upsertTask}
                removeTask={removeTask}
                toggleDone={toggleDone}
                toggleWeek={toggleWeek} toggleToday={toggleToday}
                selectedTaskId={selectedTaskId}
                setSelectedTaskId={setSelectedTaskId}
                handleDropOnTask={handleDropOnTask}
                handleDropOnToday={handleDropOnToday}
                moveTodayTask={moveTodayTask}
                acceptInboxItem={acceptInboxItem}
                returnTaskToTray={returnTaskToTray}
                defaultCategory={quickCategory}
                defaultProject={quickProject}
                addTask={addTask}
                selectMode={selectMode}
              />
            );
            const weeklyEl = (extraClass = "") => (
              <WeeklyColumn
                label={sectionLabels.weekly}
                className={classNames("flex", extraClass)}
                collapsed={collapsed}
                setCollapsed={setCollapsed}
                weeklyRoots={weeklyRoots}
                weeklyFlat={weeklyFlat}
                setWeeklyFlat={setWeeklyFlat}
                childrenOf={childrenOf}
                taskMap={taskMap}
                categoryTone={categoryTone}
                upsertTask={upsertTask}
                removeTask={removeTask}
                toggleDone={toggleDone}
                toggleWeek={toggleWeek} toggleToday={toggleToday}
                selectedTaskId={selectedTaskId}
                setSelectedTaskId={setSelectedTaskId}
                handleDropOnTask={handleDropOnTask}
                handleDropOnWeekly={handleDropOnWeekly}
                moveWeeklyTask={moveWeeklyTask}
                addTask={addTask}
                addInboxItem={addInboxItem}
                returnTaskToTray={returnTaskToTray}
                selectMode={selectMode}
              />
            );

            function renderBoardSection(key) {
              if (key === "tray") return <div key="tray" className="min-w-[200px] flex-1">{trayEl}</div>;
              if (key === "today") return <div key="today" className="min-w-[200px] flex-1">{todayEl}</div>;
              if (key === "weekly") return <div key="weekly" className="min-w-[200px] flex-1">{weeklyEl()}</div>;
              return null;
            }

            return chunks.map((chunk, ci) => {
              if (chunk.type === "board-group") {
                const isVisibleMobile = mobileView === "board";
                const hasWeekly = chunk.keys.includes("weekly");
                // Stack tray+today in one column if adjacent
                const colItems = [];
                const keys = chunk.keys;
                let ki = 0;
                while (ki < keys.length) {
                  if (keys[ki] === "tray" && keys[ki + 1] === "today") {
                    colItems.push({ type: "stack", first: "tray", second: "today" });
                    ki += 2;
                  } else if (keys[ki] === "today" && keys[ki + 1] === "tray") {
                    colItems.push({ type: "stack", first: "today", second: "tray" });
                    ki += 2;
                  } else {
                    colItems.push({ type: "single", key: keys[ki] });
                    ki++;
                  }
                }

                return (
                  <div key={`group-${ci}`} className={classNames(isVisibleMobile ? "flex" : "hidden md:flex", "flex-wrap gap-2 md:flex-nowrap md:items-start")}>
                    {colItems.map((col, j) => {
                      if (col.type === "stack") {
                        const firstEl = col.first === "tray" ? trayEl : todayEl;
                        const secondEl = col.second === "tray" ? trayEl : todayEl;
                        return (
                          <div key={`stack-${j}`} className="flex min-w-[200px] flex-1 flex-col gap-2">
                            {firstEl}
                            {secondEl}
                          </div>
                        );
                      }
                      return renderBoardSection(col.key);
                    })}
                    {/* mobile weekly タブでも weekly を表示 */}
                    {!isVisibleMobile && hasWeekly && mobileView === "weekly" && (
                      <div className="flex-1 md:hidden">{weeklyEl()}</div>
                    )}
                  </div>
                );
              }
              // standalone section
              const { key } = chunk;
              if (key === "7days") return (
                <div key="7days" className={mobileView === "7days" ? "block" : show7Days ? "hidden md:block" : "hidden"}>
                  <SevenDayView tasks={filteredTasks} projectRules={projectRules} taskMap={taskMap} childrenOf={childrenOf} upsertTask={upsertTask} removeTask={removeTask} addTask={addTask} toggleDone={toggleDone} categoryTone={categoryTone} setSelectedTaskId={setSelectedTaskId} selectedTaskId={selectedTaskId} setSelectedProject={setSelectedProject} />
              {boardBlocks}
                </div>
              );
              if (key === "calendar") return (
                <div key="calendar" className={mobileView === "calendar" ? "block" : "hidden md:block"}>
                  <CalendarView month={calendarMonth} setMonth={setCalendarMonth} tasks={filteredTasks} projectRules={projectRules} categoryTone={categoryTone} setSelectedTaskId={setSelectedTaskId} setSelectedProject={setSelectedProject} />
                </div>
              );
              return null;
            });
          })()}
        </div>
        )}

        <div className={classNames("", (selectedTask || selectedProject) && "md:pr-[384px]")}>
          <ArchiveSection tasks={tasks} upsertTask={upsertTask} removeTask={removeTask} categoryTone={categoryTone} />
        </div>

        <TaskInspector task={selectedTask} taskMap={taskMap} categories={categories} projectsByCategory={projectsByCategory} upsertTask={upsertTask} removeTask={removeTask} addTask={addTask} onClose={() => setSelectedTaskId(null)} />
    </>
  );

  return (
    <BlockTypesContext.Provider value={blockTypesValue}>
    <SelectionContext.Provider value={selectionValue}>
    <SlashContext.Provider value={slashValue}>
    <BlockEditContext.Provider value={blockEditValue}>
    <ToggleFoldContext.Provider value={toggleFoldValue}>
    <TaskMapContext.Provider value={taskIndex}>
    <DndContext sensors={sensors} collisionDetection={taskFirstCollision} onDragStart={handleDragStart} onDragEnd={handleDragEnd}>
    {/* 画面の高さに収める。はみ出した分は、下の枠それぞれの中で転がす。 */}
    <div data-app-root className="flex h-[100dvh] flex-col overflow-hidden ts-bg ts-text" style={{ fontFamily: appFontCss }}>
      <div className="mx-auto flex h-full w-full max-w-[2400px] min-h-0 flex-col gap-2 px-3 py-2">
        <header className="sticky top-0 z-30 -mx-2 flex flex-wrap items-center gap-2 border-b border-white/10 ts-bg-veil px-2 py-2 backdrop-blur">
          {/* 枠（ペイン）。1つなら全画面、増やすと横に並べて分け合う。 */}
          <div data-panes-bar aria-label="表示する枠" className="flex max-w-full flex-wrap items-end gap-1 border-b border-white/15 px-1 pt-1">
            {panes.map((pane) => (
              <div key={pane.id} data-pane-chip={pane.id} data-pane-visible={pane.group === activePane.group ? "true" : "false"} className="ts-pane-tab flex min-w-0 items-center rounded-t-lg border px-1">
                <button data-pane-tab={pane.id} type="button" aria-pressed={pane.group === activePane.group} onClick={() => activatePane(pane.id)} className="min-h-9 rounded-t-md px-2 text-xs">
                  {pane.mode === "tasks" ? "task" : "outliner"}
                </button>
                <div className="relative flex h-9 w-6 items-center justify-center [@media(pointer:coarse)]:h-10 [@media(pointer:coarse)]:w-8">
                  <span aria-hidden="true" className="px-1 text-xs text-neutral-500">⌄</span>
                <select
                  data-pane-mode={pane.id}
                  value={pane.mode}
                  onChange={(e) => setPaneMode(pane.id, e.target.value)}
                  aria-label="枠の種類"
                  className="absolute inset-0 h-full w-full opacity-0"
                >
                  <option value="tasks">task</option>
                  <option value="outline">outliner</option>
                </select>
                </div>
                {panes.length > 1 && (
                  <button
                    data-pane-close={pane.id}
                    onClick={() => closePane(pane.id)}
                    title="この枠を閉じる"
                    aria-label="この枠を閉じる"
                    className="flex h-8 w-8 items-center justify-center rounded text-neutral-500 transition hover:bg-white/10 hover:text-neutral-200"
                  >
                    <X className="h-3 w-3" />
                  </button>
                )}
              </div>
            ))}
            <div ref={paneAddRef}>
            <button
              data-pane-add
              onClick={() => setShowPaneAdd((value) => !value)}
              disabled={panes.length >= MAX_PANES}
              title="タブか分割を追加"
              aria-expanded={showPaneAdd}
              aria-label="枠を追加"
              className="mb-1 flex h-8 w-8 items-center justify-center rounded-md text-neutral-500 transition hover:bg-white/[0.07] hover:text-neutral-200 disabled:opacity-30"
            >
              ＋
            </button>
            {showPaneAdd && (
              <div data-pane-add-menu className="absolute left-0 top-full z-50 mt-1 w-44 rounded-lg border border-white/15 ts-surface p-1 shadow-xl">
                <button data-pane-add-tab type="button" onClick={() => addPane(false)} className="w-full rounded px-3 py-2 text-left text-xs hover:bg-white/10">タブで開く</button>
                <button data-pane-add-split type="button" onClick={() => addPane(true)} className="w-full rounded px-3 py-2 text-left text-xs hover:bg-white/10">画面を分割する</button>
                <button data-pane-add-row type="button" onClick={() => addPane(true, "row")} className="w-full rounded px-3 py-2 text-left text-xs hover:bg-white/10">左右に分割する</button>
                <button data-pane-add-column type="button" onClick={() => addPane(true, "column")} className="w-full rounded px-3 py-2 text-left text-xs hover:bg-white/10">上下に分割する</button>
              </div>
            )}
            </div>
          </div>

          <div data-header-actions className="flex w-full flex-wrap items-stretch justify-start gap-1.5 sm:ml-auto sm:w-auto sm:justify-end">
            <button
              onClick={() => { setQuickAddMode("note"); setQuickAddOpen(true); }}
              title="タスクかメモを書きとめる"
              data-quick-add
              className="flex min-w-0 flex-1 items-center justify-center gap-1.5 overflow-hidden rounded-md border border-accent-400/40 bg-accent-500/15 px-3 py-1.5 text-xs font-medium text-accent-300 transition hover:bg-accent-500/25 sm:flex-none"
            >
              <NotebookPen className="h-3.5 w-3.5 shrink-0" />
              <span className="truncate">note</span>
            </button>
            <button
              type="button"
              data-today-focus
              aria-label="today"
              title="today：今日のぶんだけ大きく出す（画面は消えません）"
              onClick={() => setTodayFocus(true)}
              className="relative flex min-h-9 min-w-9 items-center justify-center rounded-md border border-accent-400/40 bg-accent-500/15 px-2.5 text-accent-300 transition hover:bg-accent-500/25"
            >
              <CalendarDays aria-hidden="true" className="h-3.5 w-3.5" />
            </button>
            <button type="button" data-header-sketch aria-label="sketch" title="sketch：手書きのページを開く" onClick={() => { location.href = "/sketch.html"; }}
              className="relative flex min-h-9 min-w-9 items-center justify-center rounded-md border border-accent-400/40 bg-accent-500/15 px-2.5 text-accent-300 transition hover:bg-accent-500/25">
              <Pencil aria-hidden="true" className="h-3.5 w-3.5" />
              {quickAddSketch.length > 0 && <span aria-hidden="true" className="absolute right-1 top-1 h-1.5 w-1.5 rounded-full bg-accent-400" />}
            </button>
            <button
              type="button"
              data-app-reload
              data-update-ready={updateReady ? "" : undefined}
              disabled={reloading}
              onClick={() => { setReloading(true); reloadToLatest(); }}
              title={updateReady ? "再読み込み（新しい版に切り替わります）" : "再読み込み"}
              className="relative rounded-md border border-white/10 bg-white/[0.03] px-2 py-1.5 text-xs text-neutral-400 transition hover:bg-white/[0.07]"
            >
              <RefreshCw className={classNames("h-3.5 w-3.5", reloading && "animate-spin")} />
              {updateReady && <span aria-hidden="true" className="absolute right-0.5 top-0.5 h-1.5 w-1.5 rounded-full bg-accent-400" />}
            </button>
            <button onClick={undo} disabled={!history.past.length} title="Undo (Ctrl+Z)" className="rounded-md border border-white/10 bg-white/[0.03] px-2 py-1.5 text-xs text-neutral-400 transition hover:bg-white/[0.07] disabled:cursor-not-allowed disabled:opacity-30"><Undo2 className="h-3.5 w-3.5" /></button>
            <button onClick={redo} disabled={!history.future.length} title="Redo (Ctrl+Y)" className="rounded-md border border-white/10 bg-white/[0.03] px-2 py-1.5 text-xs text-neutral-400 transition hover:bg-white/[0.07] disabled:cursor-not-allowed disabled:opacity-30"><Redo2 className="h-3.5 w-3.5" /></button>
            {/* 設定だけ入れ物に包まれているので、包みも伸ばさないと高さが揃わない */}
            <div className="relative flex">
              <button
                onClick={() => setShowSettingsPanel((v) => !v)}
                className={classNames("rounded-md border px-2 py-1.5 text-xs transition", showSettingsPanel ? "border-white/25 bg-white/10 ts-text" : "border-white/10 bg-white/[0.03] text-neutral-400 hover:bg-white/[0.07]")}
                title="Settings"
              >
                <Settings2 className="h-3.5 w-3.5" />
              </button>
              {/* 帯が折り返しても下へ開く。固定の上端位置ではボタン列を覆ってしまう。 */}
              {showSettingsPanel && (
                <div
                  data-header-settings
                  className="absolute right-0 top-full z-50 mt-1 w-72 rounded-lg border border-white/15 ts-surface p-3 shadow-2xl max-h-[60dvh] overflow-y-auto md:w-64">
                  <div className="mb-3 flex items-center justify-between">
                    <div className="flex items-baseline gap-2">
                      <span className="text-xs font-semibold text-neutral-200">fragments</span>
                      <span data-app-version className="text-[11px] text-neutral-500">v{__APP_VERSION__}</span>
                    </div>
                    <button onClick={() => setShowSettingsPanel(false)} className="text-neutral-500 hover:text-neutral-200"><X className="h-3.5 w-3.5" /></button>
                  </div>

                  {/* 配色 */}
                  <div className="mb-3">
                    <div className="mb-1.5 text-[11px] text-neutral-500">配色</div>
                    <div className="mb-2 grid grid-cols-4 gap-1.5">
                      {APP_THEME_PRESETS.map((preset) => {
                        const active = appTheme.bg === preset.bg && appTheme.text === preset.text;
                        return (
                          <button
                            key={preset.name}
                            onClick={() => persistAppTheme({ bg: preset.bg, text: preset.text })}
                            title={preset.name}
                            className={classNames(
                              "flex h-9 flex-col items-center justify-center rounded border text-[9px] transition",
                              active ? "border-white ring-1 ring-white/50" : "border-white/15 hover:border-white/40"
                            )}
                            style={{ backgroundColor: preset.bg, color: preset.text }}
                          >
                            {preset.name}
                          </button>
                        );
                      })}
                    </div>
                    <div className="flex items-center gap-2">
                      <label className="flex flex-1 items-center gap-1.5 text-[10px] text-neutral-500">
                        背景
                        <input
                          type="color"
                          value={appTheme.bg}
                          onChange={(e) => persistAppTheme({ ...appTheme, bg: e.target.value })}
                          className="h-6 w-full cursor-pointer rounded border border-white/10 bg-transparent"
                        />
                      </label>
                      <label className="flex flex-1 items-center gap-1.5 text-[10px] text-neutral-500">
                        文字
                        <input
                          type="color"
                          value={appTheme.text}
                          onChange={(e) => persistAppTheme({ ...appTheme, text: e.target.value })}
                          className="h-6 w-full cursor-pointer rounded border border-white/10 bg-transparent"
                        />
                      </label>
                    </div>
                    {(appTheme.bg !== DEFAULT_APP_THEME.bg || appTheme.text !== DEFAULT_APP_THEME.text) && (
                      <button
                        onClick={() => persistAppTheme(DEFAULT_APP_THEME)}
                        className="mt-1.5 w-full rounded border border-white/10 py-1 text-[10px] text-neutral-500 transition hover:bg-white/[0.07] hover:text-neutral-300"
                      >
                        既定に戻す
                      </button>
                    )}
                  </div>

                  <div data-app-accent-settings className="mb-3">
                    <div className="mb-1.5 text-[11px] text-neutral-500">アクセントカラー</div>
                    <div className="mb-2 grid grid-cols-6 gap-1">
                      {APP_ACCENT_PRESETS.map((preset) => (
                        <button key={preset.color} type="button" data-app-accent={preset.color} aria-label={preset.name} aria-pressed={appAccent.toLowerCase() === preset.color} title={preset.name} onClick={() => persistAppAccent(preset.color)} className="flex h-8 items-center justify-center rounded border border-white/15 aria-pressed:border-white aria-pressed:ring-1 aria-pressed:ring-white/50">
                          <span className="h-4 w-4 rounded-full" style={{ backgroundColor: preset.color }} />
                        </button>
                      ))}
                    </div>
                    <label className="flex items-center gap-2 text-[10px] text-neutral-500">
                      好きな色
                      <input data-app-accent-custom aria-label="アクセントカラー" type="color" value={appAccent} onChange={(event) => persistAppAccent(event.target.value)} className="h-7 min-w-0 flex-1 rounded border border-white/10 bg-transparent" />
                    </label>
                    {appAccent !== DEFAULT_APP_ACCENT && <button type="button" data-app-accent-reset onClick={() => persistAppAccent(DEFAULT_APP_ACCENT)} className="mt-1.5 w-full rounded border border-white/10 py-1 text-[10px] text-neutral-500 hover:bg-white/[0.07]">アクセントを既定に戻す</button>}
                  </div>

                  {/* Zoom */}
                  <div className="mb-3">
                    <div className="mb-1.5 text-[11px] text-neutral-500">表示サイズ</div>
                    <div className="flex items-center gap-2">
                      <button onClick={() => changeZoom(zoom - 0.1)} className="rounded border border-white/10 px-2 py-1 text-xs text-neutral-400 hover:bg-white/[0.07]">−</button>
                      <div className="flex-1 text-center text-xs text-neutral-300">{Math.round(zoom * 100)}%</div>
                      <button onClick={() => changeZoom(zoom + 0.1)} className="rounded border border-white/10 px-2 py-1 text-xs text-neutral-400 hover:bg-white/[0.07]">＋</button>
                      <button onClick={() => changeZoom(1)} className="rounded border border-white/10 px-2 py-1 text-[10px] text-neutral-500 hover:bg-white/[0.07]">reset</button>
                    </div>
                  </div>
                  {/* Font Size */}
                  <div className="mb-3">
                    <div className="mb-1.5 text-[11px] text-neutral-500">文字サイズ</div>
                    <div className="flex items-center gap-2">
                      <button onClick={() => changeFontSize(fontSize - 0.1)} className="rounded border border-white/10 px-2 py-1 text-xs text-neutral-400 hover:bg-white/[0.07]">−</button>
                      <div className="flex-1 text-center text-xs text-neutral-300">{Math.round(fontSize * 100)}%</div>
                      <button onClick={() => changeFontSize(fontSize + 0.1)} className="rounded border border-white/10 px-2 py-1 text-xs text-neutral-400 hover:bg-white/[0.07]">＋</button>
                      <button onClick={() => changeFontSize(1.2)} className="rounded border border-white/10 px-2 py-1 text-[10px] text-neutral-500 hover:bg-white/[0.07]">reset</button>
                    </div>
                  </div>

                  <div className="mb-3 border-t border-white/10 pt-3">
                    <div className="mb-1.5 text-[11px] text-neutral-500">表示</div>
                    <button onClick={() => setShowDone((v) => !v)} className={classNames("mb-1.5 w-full rounded border px-2 py-1.5 text-left text-xs transition", showDone ? "border-accent-400/30 bg-accent-400/10 text-accent-200" : "border-white/10 bg-white/[0.03] text-neutral-400 hover:bg-white/[0.07]")}>
                      {showDone ? "✓ 完了タスクを表示中" : "完了タスクを非表示中"}
                    </button>
                  </div>

                  <div className="mb-3 border-t border-white/10 pt-3">
                    <div className="mb-1.5 text-[11px] text-neutral-500">フォント</div>
                    <select
                      value={appFont}
                      onChange={(e) => { setAppFont(e.target.value); localStorage.setItem("taskspace-font", e.target.value); }}
                      className="w-full rounded border border-white/10 bg-black/25 px-2 py-1.5 text-xs outline-none"
                    >
                      {FONT_OPTIONS.map((f) => <option key={f.key} value={f.key}>{f.label}</option>)}
                    </select>
                  </div>

                  <div className="mb-3 border-t border-white/10 pt-3">
                    <div className="mb-1.5 text-[11px] text-neutral-500">ブロック</div>
                    <button
                      onClick={() => { setTypeEditor(true); setShowSettingsPanel(false); }}
                      className="mb-1 flex w-full items-center gap-1 rounded border border-white/10 bg-white/[0.03] px-2 py-1.5 text-left text-xs text-neutral-400 transition hover:bg-white/[0.07]"
                    >
                      <Settings2 className="h-3 w-3" /> ブロックの種別を作る
                    </button>
                  </div>

                  <div className="mb-3 border-t border-white/10 pt-3">
                    <div className="mb-1.5 text-[11px] text-neutral-500">同期</div>
                    <button
                      onClick={() => { resendEverything(); setShowSettingsPanel(false); }}
                      className="mb-1 w-full rounded border border-white/10 bg-white/[0.03] px-2 py-1.5 text-left text-xs text-neutral-400 transition hover:bg-white/[0.07]"
                    >
                      この端末の内容を送り直す
                    </button>
                    <div className="mb-2 text-[10px] leading-relaxed text-neutral-600">
                      Supabase に列を足したあと、前に書いたぶんが空のままのときに。
                      この端末に出ているものが、そのまま向こうの中身になります。
                    </div>
                  </div>

                  <KeepAwakeSetting keep={keepScreen} />

                  <div className="mb-3 border-t border-white/10 pt-3">
                    <div className="mb-1.5 text-[11px] text-neutral-500">ひな形</div>
                    <button
                      onClick={() => { insertBoardTemplate(); setShowSettingsPanel(false); }}
                      className="mb-1 w-full rounded border border-white/10 bg-white/[0.03] px-2 py-1.5 text-left text-xs text-neutral-400 transition hover:bg-white/[0.07]"
                    >
                      ボードにいつもの4列を入れる
                    </button>
                    <div className="mb-2 text-[10px] leading-relaxed text-neutral-600">
                      NOMLAB / NOMURA / DESIGNART / PRIVATE を中身ごと足します。いまある
                      ブロックは消しません。取り消しもできます。
                    </div>
                  </div>

                  <div className="mb-3 border-t border-white/10 pt-3">
                    <div className="mb-1.5 text-[11px] text-neutral-500">片付け</div>
                    <button
                      onClick={() => (confirmUnproject ? moveProjectTasksToTray() : setConfirmUnproject(true))}
                      onBlur={() => setConfirmUnproject(false)}
                      className={classNames(
                        "mb-1 w-full rounded border px-2 py-1.5 text-left text-xs transition",
                        confirmUnproject
                          ? "border-amber-400/40 bg-amber-400/10 text-amber-200"
                          : "border-white/10 bg-white/[0.03] text-neutral-400 hover:bg-white/[0.07]",
                      )}
                    >
                      {confirmUnproject
                        ? (() => {
                            const n = tasks.filter((t) => t.category || t.project).length;
                            return n ? `もう一度押すと実行：${n}件を TRAY へ` : "もう一度押すと実行：古い所属を消す";
                          })()
                        : "残っている Category / Project を消す"}
                    </button>
                    <div className="mb-2 text-[10px] leading-relaxed text-neutral-600">
                      PJボードをやめる前のタスクに残っている Category / Project を外します。タスクも親子も消えません。取り消しもできます。
                    </div>
                  </div>

                  <div className="mb-3 border-t border-white/10 pt-3">
                    <div className="mb-1.5 text-[11px] text-neutral-500">しまう／出す</div>
                    <div className="mb-1 text-[10px] leading-relaxed text-neutral-600">
                      しまっても中身は消えません。いつでも戻せます。
                    </div>
                    {[
                      ["stock", "STOCK"],
                      ["tray", "TRAY"],
                      ["7days", "7days"],
                      ["calendar", "カレンダー"],
                    ].map(([key, label]) => (
                      <button
                        key={key}
                        onClick={() => togglePanel(key)}
                        className={classNames(
                          "mb-1 flex w-full items-center justify-between rounded border px-2 py-1.5 text-left text-xs transition",
                          hiddenPanels.has(key)
                            ? "border-white/10 bg-white/[0.03] text-neutral-500 hover:bg-white/[0.07]"
                            : "border-accent-400/30 bg-accent-400/10 text-accent-200",
                        )}
                      >
                        <span>{label}</span>
                        <span className="text-[10px]">{hiddenPanels.has(key) ? "しまってある" : "出ている"}</span>
                      </button>
                    ))}
                  </div>

                  <div className="mb-3 border-t border-white/10 pt-3">
                    <div className="mb-1.5 text-[11px] text-neutral-500">セクション順序</div>
                    <div className="flex flex-col gap-1">
                      {panelOrder.map((key, idx) => {
                        const hints = { "7days": "横7曜日", tray: "受信トレイ", today: "今日のタスク", weekly: "週次リスト", calendar: "カレンダー" };
                        return (
                          <div key={key} className="flex items-center gap-1 rounded border border-white/5 bg-black/15 px-2 py-1">
                            <input
                              value={sectionLabels[key] ?? DEFAULT_SECTION_LABELS[key] ?? key}
                              onChange={(e) => updateSectionLabel(key, e.target.value)}
                              className="flex-1 min-w-0 bg-transparent text-[11px] text-neutral-300 outline-none placeholder:text-neutral-600"
                              placeholder={DEFAULT_SECTION_LABELS[key] || key}
                            />
                            <span className="shrink-0 text-[9px] text-neutral-600">{hints[key]}</span>
                            <button onClick={() => movePanelSection(key, -1)} disabled={idx === 0} className="rounded p-0.5 text-neutral-500 hover:text-neutral-200 disabled:opacity-20"><ChevronUp className="h-3 w-3" /></button>
                            <button onClick={() => movePanelSection(key, 1)} disabled={idx === panelOrder.length - 1} className="rounded p-0.5 text-neutral-500 hover:text-neutral-200 disabled:opacity-20"><ChevronDown className="h-3 w-3" /></button>
                          </div>
                        );
                      })}
                    </div>
                  </div>

                  <div className="mb-3 border-t border-white/10 pt-3">
                    <div className="mb-1.5 text-[11px] text-neutral-500">カラム設定</div>
                    <button onClick={() => { setShowColumnsPanel((v) => !v); setShowSettingsPanel(false); }} className="w-full rounded border border-white/10 bg-white/[0.03] px-2 py-1.5 text-left text-xs text-neutral-300 transition hover:bg-white/[0.07]">
                      Columns を編集…
                    </button>
                  </div>

                  <div className="mb-3 border-t border-white/10 pt-3">
                    <div className="mb-1.5 text-[11px] text-neutral-500">今日へ持ってくる</div>
                    <button
                      data-carry-over
                      onClick={carryOverPastTasks}
                      disabled={carryOverCount === 0}
                      className="w-full rounded border border-accent-400/30 bg-accent-500/10 px-2 py-1.5 text-left text-xs text-accent-200 transition hover:bg-accent-500/20 disabled:cursor-default disabled:opacity-40"
                    >
                      過去の未完了タスクを、今日に移す（{carryOverCount}件）
                    </button>
                  </div>

                  <div className="border-t border-white/10 pt-3">
                    <div className="mb-1.5 text-[11px] text-neutral-500">アーカイブ</div>
                    <div className="flex flex-col gap-1.5">
                      <button onClick={() => { archiveAll(); setShowSettingsPanel(false); }} className="w-full rounded border border-violet-400/25 bg-violet-500/10 px-2 py-1.5 text-left text-xs text-violet-200 transition hover:bg-violet-500/20">
                        完了タスクをすべてアーカイブ
                      </button>
                      {selectedIds.size > 0 && (
                        <button onClick={() => { bulkArchive(); setShowSettingsPanel(false); }} className="w-full rounded border border-violet-400/25 bg-violet-500/10 px-2 py-1.5 text-left text-xs text-violet-200 transition hover:bg-violet-500/20">
                          選択中の{selectedIds.size}件をアーカイブ
                        </button>
                      )}
                    </div>
                  </div>

                  <div className="mt-3 border-t border-white/10 pt-3">
                    <div className="mb-2 text-[11px] text-neutral-500">同期ステータス</div>
                    <div className="flex items-center gap-2 rounded-md border border-white/10 bg-black/20 px-2.5 py-2">
                      <div className={classNames("h-2 w-2 rounded-full shrink-0", realtimeStatus === "SUBSCRIBED" ? "bg-emerald-400" : realtimeStatus === "disabled" ? "bg-neutral-600" : realtimeStatus === "TIMED_OUT" || realtimeStatus === "CHANNEL_ERROR" ? "bg-red-400" : "bg-amber-400 animate-pulse")} />
                      <span className="text-[11px] text-neutral-400">
                        {realtimeStatus === "SUBSCRIBED" ? "リアルタイム同期中" : realtimeStatus === "disabled" ? "Supabase 未設定" : realtimeStatus === "TIMED_OUT" ? "タイムアウト" : realtimeStatus === "CHANNEL_ERROR" ? "接続エラー" : "接続中…"}
                      </span>
                    </div>
                    {/* 並び順（設計の段 2）。最初の1回だけ、いちばん正しい並びの端末で振る。 */}
                    <div data-order-status className="mt-1.5 rounded border border-white/[0.07] bg-black/20 px-1.5 py-1 text-[10px] leading-5 text-neutral-500">
                      {!columnSupported("order_key") ? (
                        <span>並び順の列がまだありません（Supabase に order_key を足すと、全端末で並びが揃います）</span>
                      ) : isKeyedOrder(tasks) ? (
                        <div className="flex items-center justify-between gap-2">
                          <span>🧭 並び順：全端末で揃えています</span>
                          <button data-order-adopt onClick={adoptThisDeviceOrder} className="shrink-0 text-neutral-600 underline-offset-2 hover:text-neutral-300 hover:underline">この端末で揃え直す</button>
                        </div>
                      ) : (
                        <div className="flex flex-col gap-1">
                          <span>並び順はまだ端末ごとです。いちばん正しい並びの端末で、1回だけ押してください。</span>
                          <button data-order-adopt onClick={adoptThisDeviceOrder} className="self-start rounded border border-accent-400/40 bg-accent-500/15 px-2 py-0.5 text-accent-300 transition hover:bg-accent-500/25">この端末の並びを、全端末の並びにする</button>
                        </div>
                      )}
                    </div>
                    {account && (
                      <div data-sync-account className="mt-1.5 rounded border border-white/[0.07] bg-black/20 px-1.5 py-1 font-mono text-[10px] leading-5 text-neutral-500">
                        <div className="truncate">👤 {account.email || "（メール不明）"}</div>
                        <div className="truncate">🗄 {account.ref || "（置き場不明）"}</div>
                      </div>
                    )}
                    <div className="mt-2">
                      <div className="mb-1 flex items-center justify-between">
                        {/* 画面写しだけで版が分かるよう、ここにも出す */}
                        <span className="text-[10px] text-neutral-600">同期ログ（最新8件）· v{__APP_VERSION__}</span>
                        {syncLog.length > 0 && <button onClick={() => setSyncLog([])} className="text-[10px] text-neutral-600 hover:text-neutral-400">クリア</button>}
                      </div>
                      <div data-sync-log className="rounded border border-white/[0.07] bg-black/30 p-1.5 font-mono">
                        {syncLog.length === 0
                          ? <div className="text-[10px] leading-5 text-neutral-700">（まだログなし）</div>
                          : syncLog.slice(0, 8).map((line, i) => (
                            <div key={i} className="text-[10px] leading-5 text-neutral-500">{line}</div>
                          ))
                        }
                      </div>
                    </div>
                    {/* 立ち上がりのどこで待っているか。推測で直すと、だいたい外す。 */}
                    <div className="mt-2">
                      <div className="mb-1 flex items-center justify-between">
                        <span className="text-[10px] text-neutral-600">起動の内訳</span>
                        {bootLines.length > 0 && (
                          <button
                            data-boot-copy
                            onClick={() => { navigator.clipboard?.writeText(bootLines.join("\n")).then(() => setToast("起動の内訳をコピーしました"), () => setToast("コピーできませんでした")); }}
                            className="text-[10px] text-neutral-600 hover:text-neutral-400"
                          >
                            コピー
                          </button>
                        )}
                      </div>
                      <div data-boot-marks className="rounded border border-white/[0.07] bg-black/30 p-1.5 font-mono">
                        {bootLines.length === 0
                          ? <div className="text-[10px] leading-5 text-neutral-700">（まだ計れていません）</div>
                          : bootLines.map((line, i) => (
                            <div key={i} className="text-[10px] leading-5 text-neutral-500">{line}</div>
                          ))
                        }
                      </div>
                    </div>
                    {/* どの機能が使われているか。外す前に、推測ではなく件数で確かめる。題名は出さない。 */}
                    <div className="mt-2">
                      <div className="mb-1 flex items-center justify-between">
                        <span className="text-[10px] text-neutral-600">使用状況（件数だけ）</span>
                        <button
                          data-usage-copy
                          onClick={() => {
                            navigator.clipboard?.writeText(usageLines.join("\n")).then(
                              () => toast("使用状況をコピーしました"),
                              () => toast("コピーできませんでした"),
                            );
                          }}
                          className="text-[10px] text-neutral-600 hover:text-neutral-400"
                        >
                          コピー
                        </button>
                      </div>
                      <div data-usage-report className="rounded border border-white/[0.07] bg-black/30 p-1.5 font-mono">
                        {usageLines.map((line, i) => (
                          <div key={i} className="whitespace-pre text-[10px] leading-5 text-neutral-500">{line}</div>
                        ))}
                      </div>
                    </div>
                  </div>

                  <div className="mt-3 border-t border-white/10 pt-3">
                    <div className="mb-1.5 flex items-center justify-between">
                      <span className="text-[11px] text-neutral-500">Notion 連携</span>
                      {notionLastSync && <span className="text-[10px] text-neutral-600">最終: {notionLastSync}</span>}
                    </div>
                    <input
                      type="password"
                      value={notionToken}
                      onChange={(e) => { setNotionToken(e.target.value); localStorage.setItem("taskspace-notion-token", e.target.value); }}
                      placeholder="Integration Token (secret_...)"
                      className="mb-1.5 w-full rounded border border-white/10 bg-black/25 px-2 py-1.5 text-[11px] outline-none placeholder:text-neutral-600"
                    />
                    <input
                      value={notionDbId}
                      onChange={(e) => { setNotionDbId(e.target.value); localStorage.setItem("taskspace-notion-dbid", e.target.value); }}
                      onBlur={(e) => { const v = e.target.value.trim(); if (v) dbSaveSetting("notion_db_id", v).then((err) => addSyncLog(err ? `❌ DB ID保存失敗: ${err.message || err}` : "💾 Notion DB ID を全端末に保存")); }}
                      placeholder="DB ID (32文字 or URL)"
                      className="mb-1.5 w-full rounded border border-white/10 bg-black/25 px-2 py-1.5 text-[11px] outline-none placeholder:text-neutral-600"
                    />
                    <button
                      onClick={() => syncNotion()}
                      disabled={notionSyncing}
                      className="w-full rounded border border-neutral-400/20 bg-neutral-500/10 px-2 py-1.5 text-xs text-neutral-300 transition hover:bg-neutral-500/20 disabled:opacity-50"
                    >
                      {notionSyncing ? "同期中…" : "今すぐTRAYに同期"}
                    </button>

                    <div className="mt-1.5 flex items-center justify-between gap-2">
                      <label className="flex cursor-pointer items-center gap-1.5 text-[10px] text-neutral-500">
                        <input
                          type="checkbox"
                          checked={notionAutoSync}
                          onChange={(e) => { setNotionAutoSync(e.target.checked); localStorage.setItem("taskspace-notion-auto", e.target.checked ? "on" : "off"); }}
                          className="h-3 w-3 accent-neutral-400"
                        />
                        自動同期（起動時＋5分ごと）
                      </label>
                      <button
                        onClick={() => { localStorage.removeItem("taskspace-notion-seen"); setToast("取り込み済みIDをリセットしました"); }}
                        className="text-[10px] text-neutral-600 underline-offset-2 hover:text-neutral-400 hover:underline"
                        title="一度取り込んだページを再取得できるようにリセット"
                      >
                        履歴リセット
                      </button>
                    </div>

                    {notionError && (
                      <div className="mt-2 rounded border border-red-500/30 bg-red-500/10 p-2 text-[10px] leading-relaxed text-red-200">
                        <div className="mb-1 flex items-center justify-between">
                          <span className="font-semibold">Notionエラー詳細</span>
                          <button onClick={() => setNotionError(null)} className="text-red-300/60 hover:text-red-200">×</button>
                        </div>
                        <div className="space-y-0.5 text-red-200/90">
                          <div>段階: <span className="font-mono">{notionError.stage}</span></div>
                          <div>HTTP: <span className="font-mono">{notionError.status}</span>{notionError.code ? <> / <span className="font-mono">{notionError.code}</span></> : null}</div>
                          <div className="break-words">内容: {notionError.message}</div>
                          {notionError.hint && <div className="mt-1 rounded bg-black/20 p-1.5 text-amber-200/90">💡 {notionError.hint}</div>}
                        </div>
                      </div>
                    )}
                  </div>

                  <div className="mt-3 border-t border-white/10 pt-3">
                    <button onClick={() => { resetDemo(); setShowSettingsPanel(false); }} className="flex w-full items-center gap-1.5 rounded border border-white/10 bg-white/[0.03] px-2 py-1.5 text-xs text-neutral-500 transition hover:bg-white/[0.07]">
                      <RotateCcw className="h-3 w-3" />サンプルデータに戻す
                    </button>
                  </div>

                  {isSupabaseEnabled && (
                    <div className="mt-3 border-t border-white/10 pt-3">
                      <button
                        onClick={async () => { await supabase.auth.signOut(); setShowSettingsPanel(false); }}
                        className="flex w-full items-center gap-1.5 rounded border border-red-500/20 bg-red-500/[0.06] px-2 py-1.5 text-xs text-red-400 transition hover:bg-red-500/[0.12]"
                      >
                        ログアウト
                      </button>
                    </div>
                  )}
                </div>
              )}
            </div>
          </div>
        </header>

        {visiblePanes.length > 1 && <div className="flex items-center gap-2 px-1 py-1 text-xs text-neutral-400">
          <label className="flex items-center gap-2">分割 <select data-pane-direction aria-label="分割の向き" value={paneDirection} onChange={(e) => rememberPaneLayout({ direction: e.target.value, reversed: !!paneLayout.reversed })} style={{ backgroundColor: "var(--ts-bg)", color: "var(--ts-text)" }} className="min-w-16 appearance-none rounded border border-white/15 px-2 py-1 text-center"><option value="auto">自動</option><option value="row">左右</option><option value="column">上下</option></select></label>
          <span>中央の短いバーをタップで分割メニュー</span>
        </div>}
        {paneMenu && <div data-pane-menu ref={paneMenuRef} onPointerDown={() => { paneMenuPointerRef.current = true; }} onClickCapture={(event) => { if (event.detail > 0 && !paneMenuPointerRef.current) { event.preventDefault(); event.stopPropagation(); } }} role="group" aria-label="分割の操作" style={{ left: paneMenu.x, top: paneMenu.y, backgroundColor: "var(--ts-panel, #414544)" }} className="fixed z-[100] flex gap-1 rounded-full border border-white/20 p-1.5 text-neutral-200 shadow-xl">
          <button data-pane-turn aria-label="分割の向きを切り替え" title="分割の向き" className="flex h-11 w-12 items-center justify-center rounded-full hover:bg-white/10" onClick={() => { rememberPaneLayout({ direction: panesInRow ? "column" : "row", reversed: !!paneLayout.reversed }); setPaneMenu(null); }}><span aria-hidden="true" className="relative h-6 w-5 rounded border-2 border-current"><span className="absolute inset-x-0 top-1/2 border-t-2 border-current" /></span></button>
          <button data-pane-swap aria-label="ペインを入れ替え" title="入れ替え" className="flex h-11 w-12 items-center justify-center rounded-full text-2xl hover:bg-white/10" onClick={() => { rememberPaneLayout({ direction: paneDirection, reversed: !paneLayout.reversed }); setPaneMenu(null); }}><span aria-hidden="true">⇆</span></button>
        </div>}
        {/* 向きと順番は表示だけに適用し、編集中の枠を作り直さない。 */}
        <div
          data-panes
          data-pane-axis={panesInRow ? "row" : "column"}
          ref={panesRef}
          className={classNames(
            // 残りの高さをぜんぶ使い、はみ出しは枠の中で見る
            "flex min-h-0 flex-1 gap-2 items-stretch",
            panesInRow ? "flex-row" : "flex-col",
          )}
        >
          {panes.map((pane) => {
            const i = visiblePanes.findIndex((p) => p.id === pane.id);
            const visible = i >= 0;
            // タスク画面は1つの枠にだけ出せる（同じものを2枚描くと、
            // ドラッグの行き先が重なって動かなくなるため）
            const dupTask = pane.mode === "tasks" && visiblePanes.findIndex((p) => p.mode === "tasks") !== i;
            return (
              <React.Fragment key={pane.id}>
                {visible && i > 0 && visiblePanes.length > 1 && (
                  <div
                    data-pane-handle={i}
                    style={{ order: i * 2 - 1 }}
                    onPointerDown={(e) => { e.stopPropagation(); startPaneResize(e, i); }}
                    onDoubleClick={() => { clearTimeout(paneMenuTimerRef.current); setPaneMenu(null); evenPanes(); }}
                    title="ドラッグで取り分を変える／ダブルクリックで均等に戻す"
                    className={classNames("group/handle relative flex shrink-0 touch-none items-center justify-center", panesInRow ? "w-3 cursor-col-resize" : "h-3 w-full cursor-row-resize")}
                  >
                    <span className={classNames("rounded-full bg-white/15 transition group-hover/handle:bg-accent-400/60", panesInRow ? "h-10 w-[3px]" : "h-[3px] w-10")} />
                    <button data-pane-rotate type="button" aria-label="分割メニューを開く" aria-expanded={!!paneMenu} title="タップでメニュー／ドラッグで大きさを調整" onKeyDown={(event) => { if (event.key === "Enter" || event.key === " ") { event.preventDefault(); event.stopPropagation(); openPaneMenu(event.currentTarget); } }} onClick={(event) => { event.stopPropagation(); if (event.detail === 0 && performance.now() - paneLastPointerRef.current > 700) openPaneMenu(event.currentTarget); }} className="absolute left-1/2 top-1/2 z-10 h-11 w-11 -translate-x-1/2 -translate-y-1/2 rounded-lg bg-transparent focus-visible:outline focus-visible:outline-accent-400" />
                  </div>
                )}
                <div
                  data-pane={pane.mode}
                  data-pane-id={pane.id}
                  style={!visible ? { display: "none" } : visiblePanes.length > 1 ? { flexGrow: pane.weight ?? 1, flexBasis: 0, order: i * 2 } : undefined}
                  className={classNames(
                    // 枠ごとに転がす。隣や画面ぜんたいを巻き込まない。
                    "ts-pane min-h-0 min-w-0 flex-1 overflow-y-auto overscroll-contain",
                    visiblePanes.length > 1 && "rounded-lg border border-white/[0.07] p-1",
                  )}
                >
                  {pane.mode === "tasks" && !visible ? null : dupTask ? (
                    <div data-pane-dup className="p-4 text-[11px] leading-relaxed text-neutral-600">
                      タスクは1つの枠にだけ出せます。この枠はアウトラインに切り替えてください。
                    </div>
                  ) : pane.mode === "tasks" ? taskBody : <Outliner />}
                </div>
              </React.Fragment>
            );
          })}
        </div>

        {visiblePanes.some((p) => p.mode === "tasks") && <MarqueeSelect onSelect={handleMarqueeSelect} />}

        {STALL_PROBE && <StallProbe />}

        {(selectedIds.size > 0 || selectedTrayIds.size > 0) && (
          <>
          <div className="fixed bottom-4 left-1/2 -translate-x-1/2 z-50 flex items-center gap-2 rounded-xl border border-white/20 ts-surface px-3 py-2.5 shadow-2xl max-w-[calc(100vw-1.5rem)] overflow-x-auto scrollbar-none">
            <span className="flex-shrink-0 whitespace-nowrap rounded-full border border-accent-400/30 bg-accent-500/15 px-2 py-0.5 text-[10px] text-accent-100">
              {selectedIds.size + selectedTrayIds.size}件選択中{selectedTrayIds.size > 0 && selectedIds.size > 0 && <span className="ml-1 text-neutral-400">({selectedTrayIds.size})</span>}
            </span>
            {getWeekDays().map((date, i) => {
              const dKey = toDateKey(date);
              const isToday = dKey === toDateKey(new Date());
              return (
                <button key={dKey} onClick={() => {
                  if (selectedIds.size > 0) commitTasks((prev) => prev.map((t) => selectedIds.has(t.id) ? { ...t, scheduledDate: dKey, today: false, thisWeek: false } : t));
                  if (selectedTrayIds.size > 0) { const ids = [...selectedTrayIds]; ids.forEach((id) => acceptInboxItem(id, "", "", { scheduledDate: dKey, plain: true })); }
                  setToast(`${selectedIds.size + selectedTrayIds.size}件を${DAY_LABELS[i]}に追加しました`);
                  exitSelectMode();
                }} className={classNames("flex-shrink-0 rounded-md border px-2 py-1.5 text-xs transition", isToday ? "border-accent-400/40 bg-accent-500/15 text-accent-200 hover:bg-accent-500/25" : "border-white/10 bg-white/[0.05] text-neutral-200 hover:bg-white/[0.12]")}>{DAY_LABELS[i]}</button>
              );
            })}
            <div className="relative flex-shrink-0">
              <button onClick={() => setShowMovePanel((v) => !v)} className={classNames("rounded-md border px-2.5 py-1.5 text-xs transition", showMovePanel ? "border-accent-400/40 bg-accent-500/15 text-accent-200" : "border-white/10 bg-white/[0.05] text-neutral-200 hover:bg-white/[0.12]")}>Move…</button>
            </div>
            {selectedIds.size > 0 && (
              <div className="flex flex-shrink-0 items-center gap-1 rounded-md border border-white/10 bg-white/[0.05] px-1.5 py-1">
                <button
                  onClick={() => bulkSetStyle({ bold: !selectionAllBold })}
                  title="太字"
                  className={classNames(
                    "rounded px-1.5 py-0.5 text-xs font-bold transition",
                    selectionAllBold ? "bg-white/20 text-neutral-50" : "text-neutral-300 hover:bg-white/10"
                  )}
                >B</button>
                <span className="h-3.5 w-px bg-white/15" />
                {TASK_TEXT_COLORS.map((c) => (
                  <button
                    key={c.key || "default"}
                    onClick={() => bulkSetStyle({ color: c.key })}
                    title={c.label}
                    className={classNames(
                      "h-4 w-4 rounded-full border transition",
                      selectionColor === c.key ? "border-white ring-1 ring-white/60" : "border-white/20 hover:border-white/50"
                    )}
                    style={c.key ? { backgroundColor: c.key } : undefined}
                  >
                    {!c.key && <span className="text-[8px] leading-none text-neutral-400">×</span>}
                  </button>
                ))}
              </div>
            )}
            <button onClick={() => {
              if (selectedIds.size > 0) bulkDelete();
              if (selectedTrayIds.size > 0) bulkTrayDelete();
            }} className="flex-shrink-0 rounded-md border border-red-400/25 bg-red-500/10 px-2.5 py-1.5 text-xs text-red-200 transition hover:bg-red-500/20">Delete</button>
            <button onClick={exitSelectMode} className="flex-shrink-0 ml-1 rounded-full border border-white/10 p-1 text-neutral-400 transition hover:bg-white/[0.07] hover:ts-text"><X className="h-3.5 w-3.5" /></button>
          </div>
          {showMovePanel && (
            <div className="fixed bottom-20 left-1/2 -translate-x-1/2 z-[60] w-64 max-h-[60vh] overflow-y-auto rounded-xl border border-white/15 ts-surface p-1.5 shadow-2xl">
              <div className="mb-1 px-2 text-[10px] text-neutral-600">移動先を選択</div>
              <div className="my-1 border-t border-white/10" />
              <div className="px-2 pt-0.5 pb-1 text-[10px] font-semibold text-neutral-500">STOCK</div>
              {stockViews.map((view) => (
                <button
                  key={view.id}
                  onClick={() => bulkMoveToStock(view.id)}
                  className="flex w-full items-center gap-2 rounded-lg px-3 py-1.5 text-left text-xs font-medium transition hover:bg-white/[0.07]"
                  style={{ color: view.color }}
                >
                  <span className="h-2 w-2 shrink-0 rounded-full" style={{ backgroundColor: view.color }} />
                  <span className="min-w-0 flex-1 truncate">{view.name}</span>
                </button>
              ))}
              <div className="my-1 border-t border-white/10" />
              {categories.map((cat) => (
                <div key={cat.key}>
                  <div className="px-2 pt-1.5 pb-0.5 text-[10px] font-semibold text-neutral-500">{cat.label}</div>
                  {(projectsByCategory[cat.key] || []).map((proj) => (
                    <button key={proj} onClick={() => bulkMoveTo(cat.key, proj)} className="w-full rounded-lg px-3 py-1.5 text-left text-xs text-neutral-300 hover:bg-white/[0.07]">{proj}</button>
                  ))}
                </div>
              ))}
            </div>
          )}
          </>
        )}
        {quickFind && (
          <QuickFind
            tasks={tasks}
            onClose={() => setQuickFind(false)}
            onPick={(hit) => {
              setQuickFind(false);
              // 描き直しを待ってから、その行まで送る
              setTimeout(() => {
                document.querySelector(`[data-task-id="${hit.id}"]`)
                  ?.scrollIntoView({ behavior: "smooth", block: "center" });
              }, 120);
              setSelectedTaskId(null);
            }}
          />
        )}
        {missingColumns.length > 0 && (
          <div
            data-missing-columns
            className="fixed bottom-3 left-1/2 z-[60] w-[min(560px,92vw)] -translate-x-1/2 rounded-lg border border-amber-400/30 bg-amber-400/[0.08] p-3 text-[11px] leading-relaxed text-amber-100 shadow-2xl backdrop-blur"
          >
            <div className="mb-1 font-semibold">
              この端末にしか残らない設定があります
            </div>
            <div className="mb-1.5 text-amber-100/80">
              Supabase に置き場が無いので、ほかの端末には伝わりません：
              {missingColumns.map((c) => c.note).join("、")}
            </div>
            <div className="mb-1 text-[10px] text-amber-100/70">
              Supabase の SQL Editor に貼って実行してください。足りないぶんだけでなく、
              あとから出てこないように任意の列をまとめて作ります（既にある列はそのまま）。
            </div>
            <pre className="mb-2 max-h-40 overflow-auto whitespace-pre-wrap break-all rounded bg-black/30 p-2 text-[10px] text-amber-50/90">
{optionalColumnsSql()}
            </pre>
            <div className="flex gap-1.5">
              <button
                onClick={async () => {
                  try {
                    await navigator.clipboard.writeText(optionalColumnsSql());
                    setToast("SQL をコピーしました");
                  } catch { setToast("コピーできませんでした。手で選んでください"); }
                }}
                className="rounded border border-amber-300/30 px-2 py-1 text-[10px] text-amber-100 transition hover:bg-amber-400/15"
              >
                SQL をコピー
              </button>
              <button
                onClick={() => setMissingColumns([])}
                className="rounded border border-amber-300/30 px-2 py-1 text-[10px] text-amber-100 transition hover:bg-amber-400/15"
              >
                閉じる
              </button>
            </div>
          </div>
        )}
        {/* タスク追加。スマホでも打ちやすいよう、画面の真ん中に大きく出す。 */}
        {quickAddOpen && (
          <div
            data-quick-add-dialog
            data-sketch-dialog={quickAddMode === "sketch" ? "" : undefined}
            aria-label={quickAddMode === "sketch" ? "sketch" : "note"}
            onKeyDown={event => { if (event.key === "Escape") { event.stopPropagation(); closeQuickAdd(); } }}
            role="dialog"
            aria-modal="true"
            onPointerDown={(e) => e.stopPropagation()}
            // 後ろは暗くしない。押したら閉じる受け皿としてだけ置く。
            className={quickAddMode === "sketch" ? "fixed inset-0 z-[200] flex items-stretch justify-center" : "fixed inset-0 z-[200] flex items-start justify-center p-4 pt-[12vh]"}
            onClick={(e) => { if (e.target === e.currentTarget) closeQuickAdd(); }}
          >
            {quickAddMode === "sketch" ? <SketchBoard strokes={quickAddSketch} onChange={changeSketch} onClose={closeQuickAdd} onSave={() => submitQuickAdd("memo")} saving={sketchSaving} message={sketchMessage} /> : <form
              data-note-board
              onSubmit={(e) => {
                e.preventDefault();
                submitQuickAdd(quickAddKind);
              }}
              className="max-h-[80dvh] w-full max-w-md overflow-y-auto overscroll-contain rounded-2xl border border-white/20 ts-surface p-4 shadow-[0_18px_50px_-12px_rgba(0,0,0,0.8)]"
            >
              <div className="mb-3 flex items-center justify-between">
                <span className="text-sm font-semibold ts-text">note</span>
                <button
                  type="button"
                  onClick={closeQuickAdd}
                  aria-label="閉じる"
                  className="rounded-md border border-white/10 p-1.5 text-neutral-400 transition hover:bg-white/[0.07]"
                >
                  <X className="h-4 w-4" />
                </button>
              </div>

              <div className="mb-3 flex items-center gap-2">
                <button
                  type="button"
                  data-add-task
                  disabled={sketchSaving || !quickAddTitle.trim()}
                  onClick={() => submitQuickAdd("task")}
                  className={classNames(
                    "flex-1 rounded-xl border px-3 py-2.5 text-sm font-medium transition disabled:opacity-30",
                    quickAddKind === "task"
                      ? "border-accent-400/50 bg-accent-500/25 text-accent-100 hover:bg-accent-500/35"
                      : "border-accent-400/20 bg-accent-500/10 text-accent-200/70 hover:bg-accent-500/20",
                  )}
                >
                  add task
                </button>
                <button
                  type="button"
                  data-add-memo
                  disabled={sketchSaving || !quickAddTitle.trim()}
                  onClick={() => submitQuickAdd("memo")}
                  className={classNames(
                    "flex-1 rounded-xl border px-3 py-2.5 text-sm font-medium transition disabled:opacity-30",
                    quickAddKind === "memo"
                      ? "border-accent-400/50 bg-accent-500/25 text-accent-100 hover:bg-accent-500/35"
                      : "border-accent-400/20 bg-accent-500/10 text-accent-200/70 hover:bg-accent-500/20",
                  )}
                >
                  add memo
                </button>
              </div>
              <div className={classNames("mb-3 flex-wrap gap-1.5", quickAddKind === "task" ? "flex" : "hidden")}>
                {[["today", toDateKey(new Date())], ["tomorrow", toDateKey(new Date(Date.now() + 86400000))], ["no date", "none"]].map(([label, value]) => (
                  <button
                    key={label}
                    type="button"
                    onClick={() => setQuickAddWhen(value)}
                    className={classNames(
                      "rounded-full border px-3 py-1.5 text-xs transition",
                      quickAddWhen === value
                        ? "border-accent-400/50 bg-accent-500/20 text-accent-100"
                        : "border-white/10 bg-white/[0.03] text-neutral-400 hover:bg-white/[0.07]",
                    )}
                  >
                    {label}
                  </button>
                ))}
              </div>

              <textarea
                ref={quickAddInputRef}
                autoFocus
                disabled={sketchSaving}
                value={quickAddTitle}
                style={{ height: quickAddHeight }}
                onChange={(e) => { quickAddVoice.cancel(); setQuickAddTitle(e.target.value); }}
                onKeyDown={(e) => {
                  if (e.key === "Escape") closeQuickAdd();
                  // Enter で追加、Shift+Enter で改行
                  if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); e.currentTarget.form?.requestSubmit(); }
                }}
                aria-label="noteの本文"
                className="w-full resize-none rounded-xl border border-white/15 bg-black/25 px-3 py-2.5 text-base ts-text outline-none focus:border-accent-400/50"
              />
              {/* 下の帯をつかんで、入力欄の高さを変える。指でも動かせるように
                  ブラウザ標準のつまみではなく自前で持つ。 */}
              <div
                data-quick-add-resize
                onPointerDown={(e) => {
                  e.preventDefault();
                  // 後ろの一覧に伝わると、範囲選択やブロックの移動が始まってしまう
                  e.stopPropagation();
                  // 帯の外まで引いても、指を離したクリックで背景が閉じないようにする。
                  e.currentTarget.setPointerCapture(e.pointerId);
                  const from = e.clientY;
                  const base = quickAddHeight;
                  const max = Math.max(160, window.innerHeight * 0.6);
                  const move = (ev) => {
                    const next = Math.round(Math.min(max, Math.max(72, base + (ev.clientY - from))));
                    setQuickAddHeight(next);
                  };
                  const up = () => {
                    window.removeEventListener("pointermove", move);
                    window.removeEventListener("pointerup", up);
                    setQuickAddHeight((h) => {
                      try { localStorage.setItem(QUICK_ADD_HEIGHT_KEY, String(h)); } catch { /* 覚えられなくても動く */ }
                      return h;
                    });
                  };
                  window.addEventListener("pointermove", move);
                  window.addEventListener("pointerup", up);
                }}
                onDoubleClick={() => {
                  setQuickAddHeight(QUICK_ADD_HEIGHT);
                  try { localStorage.setItem(QUICK_ADD_HEIGHT_KEY, String(QUICK_ADD_HEIGHT)); } catch { /* noop */ }
                }}
                title="ドラッグで大きさを変える／ダブルクリックで戻す"
                className="mx-auto -mt-1 flex h-5 w-24 cursor-ns-resize touch-none items-center justify-center"
              >
                <span className="h-1 w-10 rounded-full bg-white/20" />
              </div>

              <div className="mt-1 flex flex-wrap items-center gap-2">
                <button type="button" data-quick-add-voice aria-label={quickAddVoice.phase === "idle" ? "音声入力" : quickAddVoice.phase === "stopping" ? "音声を確定中" : "音声入力を停止"} title="音声入力" data-voice-phase={quickAddVoice.phase} aria-pressed={quickAddVoice.phase !== "idle"} onClick={quickAddVoice.toggle} disabled={sketchSaving || quickAddVoice.phase === "stopping"} className={classNames("flex h-11 w-11 shrink-0 items-center justify-center rounded-lg border text-xs transition disabled:opacity-50", quickAddVoice.phase !== "idle" ? "border-accent-400/50 bg-accent-500/15 text-accent-200" : "border-white/15 text-neutral-300 hover:bg-white/10")}>
                  {quickAddVoice.phase !== "idle" ? <Square aria-hidden="true" className="h-3.5 w-3.5" /> : <Mic aria-hidden="true" className="h-3.5 w-3.5" />}
                </button>
                <span data-quick-add-voice-status role="status" className="min-w-0 flex-1 text-[11px] text-neutral-500">{quickAddVoice.message}</span>
              </div>
              {sketchMessage && <div data-sketch-status role="status" className="mt-2 text-xs text-neutral-400">{sketchMessage}</div>}

              <div className="mt-2 text-[10px] leading-relaxed text-neutral-600">
                {quickAddKind === "memo"
                  ? `メモは アウトライン の「${toDateKey(new Date())}」の下に入ります。`
                  : "タスクは選んだ日に入ります。"}
                {" "}Enter は前に使ったほう（いまは{quickAddKind === "memo" ? "メモ" : "タスク"}）。続けて打てば何件でも。
              </div>
            </form>}
          </div>
        )}

        <Toaster
          position="bottom-center"
          theme="dark"
          closeButton
          // この app の配色・丸みに合わせる（既定のカードは浮きすぎる）
          toastOptions={{
            unstyled: false,
            classNames: {
              toast: "!rounded-xl !border !border-white/10 !bg-[var(--ts-panel,#2b2e2d)] !text-neutral-200 !shadow-2xl",
              description: "!text-neutral-400",
              actionButton: "!rounded !bg-white/10 !text-neutral-100",
              cancelButton: "!rounded !bg-transparent !text-neutral-400",
              closeButton: "!border-white/15 !bg-[var(--ts-panel,#2b2e2d)] !text-neutral-400",
            },
          }}
        />
      </div>
    </div>
    {todayFocus && (
      <TodayFocus
        tasks={todayColumnTasks}
        childrenOf={childrenOf}
        categoryTone={categoryTone}
        onClose={() => setTodayFocus(false)}
        toggleDone={toggleDone}
        addTask={addTask}
        upsertTask={upsertTask}
        removeTask={removeTask}
        selectedTaskId={selectedTaskId}
        setSelectedTaskId={setSelectedTaskId}
        todayKey={todayKey}
      />
    )}
    <DragOverlay dropAnimation={null}>
      <span data-drag-ghost />
      {activeDrag?.type === "task" && (
        selectedIds.size > 1 && selectedIds.has(activeDrag.id) ? (
          <div className="flex items-center gap-2 rounded-md border border-accent-400/50 bg-neutral-800/95 px-2 py-1.5 text-[12.5px] font-medium ts-text shadow-2xl opacity-95">
            <span className="rounded-full border border-accent-400/40 bg-accent-500/20 px-1.5 text-[10px] text-accent-100">{selectedIds.size}</span>
            <span className="max-w-xs truncate">{taskMap.get(activeDrag.id)?.title || "…"}</span>
            <span className="text-[10px] text-neutral-400">ほか{selectedIds.size - 1}件</span>
          </div>
        ) : (
          <div className="max-w-xs whitespace-pre-wrap rounded-md border border-white/30 bg-neutral-800/95 px-2 py-1.5 text-[12.5px] font-medium ts-text shadow-2xl opacity-95">{taskMap.get(activeDrag.id)?.title || "…"}</div>
        )
      )}
      {activeDrag?.type === "tray" && <div className="max-w-xs whitespace-pre-wrap rounded-md border border-white/30 bg-neutral-800/95 px-2 py-1.5 text-[12.5px] font-medium ts-text shadow-2xl opacity-95">{activeDrag.title || "…"}</div>}
      {activeDrag?.type === "column" && <div className="whitespace-nowrap rounded-md border border-white/30 bg-neutral-800/95 px-2 py-1.5 text-xs font-semibold ts-text shadow-2xl opacity-95">{activeDrag.label || activeDrag.key}</div>}
      {activeDrag?.type === "project" && <div className="whitespace-nowrap rounded-md border border-white/30 bg-neutral-800/95 px-2 py-1.5 text-xs font-semibold ts-text shadow-2xl opacity-95">{activeDrag.project}</div>}
    </DragOverlay>
    </DndContext>
    </TaskMapContext.Provider>
    </ToggleFoldContext.Provider>
    </BlockEditContext.Provider>
    </SlashContext.Provider>
    </SelectionContext.Provider>
    </BlockTypesContext.Provider>
  );
}

const TODAY_WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const TODAY_MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

// Today だけを大きく出す画面。今日ぶんを順に片づけるためのもので、
// 開いているあいだは画面を消させない（手が離れても暗くならない）。
// 設定の「画面を消さない」とは別に、この画面のあいだだけ取り直す。
// 設定を切っている人でも、ここを開いているあいだは消えてほしくない。
function TodayFocus({ tasks, childrenOf, categoryTone, onClose, toggleDone, addTask, upsertTask, removeTask, selectedTaskId, setSelectedTaskId, todayKey }) {
  const [draft, setDraft] = useState("");
  const [focusEndId, setFocusEndId] = useState(null);
  const [awake, setAwake] = useState(hasWakeLock ? "waiting" : "unavailable");
  const lockRef = useRef(null);
  const inputRef = useRef(null);

  useEffect(() => {
    if (!hasWakeLock) return undefined;
    let alive = true;
    async function acquire() {
      if (!alive || document.visibilityState !== "visible" || lockRef.current) return;
      try {
        const lock = await navigator.wakeLock.request("screen");
        // 待っているあいだに閉じられていたら、取ったそばから返す
        if (!alive) { lock.release?.().catch(() => {}); return; }
        lockRef.current = lock;
        lock.addEventListener?.("release", () => { lockRef.current = null; });
        setAwake("on");
      } catch {
        // 黙って失敗すると、消えないつもりで消える。画面で知らせる。
        setAwake("failed");
      }
    }
    acquire();
    // 裏に回ると外れるので、戻ってきたら取り直す。
    // 「触ってからでないと渡さない」機械もあるので、最初の操作でも取りにいく。
    document.addEventListener("visibilitychange", acquire);
    document.addEventListener("pointerdown", acquire);
    return () => {
      alive = false;
      document.removeEventListener("visibilitychange", acquire);
      document.removeEventListener("pointerdown", acquire);
      lockRef.current?.release?.().catch(() => {});
      lockRef.current = null;
    };
  }, []);

  useEffect(() => {
    function onKey(e) {
      if (e.key !== "Escape") return;
      // 書いている途中の Esc は、まず入力から抜ける
      if (document.activeElement === inputRef.current) { inputRef.current.blur(); return; }
      e.stopPropagation();
      onClose();
    }
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  // 親が今日のぶんに居る行は、その親の下で出すので頭からは外す。
  // 外さないと、同じ行が上と下の二か所に出る。
  const inToday = new Set(tasks.map((t) => t.id));
  const roots = tasks.filter((t) => !t.parentId || !inToday.has(t.parentId));
  // 「のこり」は画面に出ている行で数える。子は日付を持たないので、
  // 今日のぶんの一覧だけで数えると、見えている丸と数が合わない。
  const shown = [];
  const seen = new Set();
  (function walk(list) {
    for (const task of list) {
      if (seen.has(task.id)) continue;
      seen.add(task.id);
      shown.push(task);
      walk(childrenOf?.(task.id) || []);
    }
  })(roots);
  const left = shown.filter((t) => t.status !== "完了");
  // 時計は分まで。止まった時刻が出ていると、見るたびに信用できない。
  const [now, setNow] = useState(() => new Date());
  useEffect(() => {
    const id = setInterval(() => setNow(new Date()), 10000);
    return () => clearInterval(id);
  }, []);
  const dateLabel = `${TODAY_WEEKDAYS[now.getDay()]}, ${TODAY_MONTHS[now.getMonth()]} ${now.getDate()}`;
  const clock = `${String(now.getHours()).padStart(2, "0")}:${String(now.getMinutes()).padStart(2, "0")}`;

  function submitDraft() {
    const title = draft.trim();
    if (!title) return;
    // 列と同じ「今日」に入れる。昔からの today 旗だけだと、
    // 7days の今日の列に出ず、足したのに見当たらないことになる。
    addTask({ title, category: "", project: "", scheduledDate: todayKey, today: false, plain: true, select: false, atEnd: true });
    setDraft("");
  }

  // 行そのものは 7days と同じ部品を使う。クリックで書き始められ、
  // Enter で下に足せて、/ で種別も変えられる。ここだけ作り直すと、
  // タスクビューでできることとすぐ食い違う。
  const makeIndent = (id) => {
    const i = roots.findIndex((t) => t.id === id);
    if (i <= 0) return;
    upsertTask?.({ id, parentId: roots[i - 1].id });
  };
  const makeOutdent = (id) => {
    upsertTask?.({ id, parentId: null, scheduledDate: todayKey });
  };
  // 空の行を消したあとの行き先。ここに居ない行（子）は呼び出し側に任せる。
  const handleDeleteFocusPrev = (id) => {
    const i = roots.findIndex((t) => t.id === id);
    if (i <= 0) return false;
    setFocusEndId(roots[i - 1].id);
    return true;
  };

  return (
    <div
      data-today-focus-screen
      role="dialog"
      aria-modal="true"
      aria-label="today"
      className="fixed inset-0 z-[150] flex flex-col ts-bg ts-text"
    >
      {/* 折りたたみの分割画面など、狭い枠でも1行に収める。
          日付は折り返さず、入らなければ端を省く。時計と札は縮めない。 */}
      <div className="flex items-center gap-2 border-b border-white/10 px-3 py-2.5 sm:gap-3 sm:px-4 sm:py-3">
        <CalendarDays className="hidden h-5 w-5 shrink-0 text-accent-300 min-[380px]:block" />
        <div className="min-w-0 flex-1">
          <div data-today-date className="truncate whitespace-nowrap text-[15px] font-semibold sm:text-[18px]">{dateLabel}</div>
          <div data-today-left className="whitespace-nowrap text-[12px] text-neutral-500 sm:text-[13px]">
            {left.length > 0 ? `${left.length} left` : "all done"}
          </div>
        </div>
        <div data-today-clock className="shrink-0 text-[20px] font-semibold leading-none tabular-nums sm:text-[26px]">{clock}</div>
        <span
          data-today-awake={awake}
          title={awake === "on" ? "開いているあいだ、画面を消しません"
            : awake === "waiting" ? "画面を消さないようにしています"
            : awake === "failed" ? "画面を保てませんでした"
            : "この機械では画面を保てません"}
          className={classNames(
            // いちばん狭いときは札を伏せる。時計と日付のほうが要る。
            "hidden shrink-0 rounded-full border px-2.5 py-1 text-[11px] tracking-wide min-[480px]:inline-block",
            awake === "on" ? "border-accent-400/40 bg-accent-500/10 text-accent-200" : "border-white/10 text-neutral-500",
          )}
        >
          {awake === "on" ? "awake" : awake === "waiting" ? "awake…" : "sleeps"}
        </span>
        <button
          type="button"
          data-today-close
          onClick={onClose}
          title="Close (Esc)"
          aria-label="Close"
          className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg border border-white/10 text-neutral-400 transition hover:bg-white/10 hover:text-neutral-100 sm:h-10 sm:w-10"
        >
          <X className="h-4 w-4" />
        </button>
      </div>

      <div data-block-area className="min-h-0 flex-1 overflow-y-auto px-2 py-3 sm:px-4 sm:py-4">
        <div className="mx-auto flex w-full max-w-3xl flex-col gap-0.5">
          {roots.map((task, i) => (
            <DayTask
              key={task.id}
              task={task}
              listNumber={numberedIndex(roots, i)}
              siblings={roots}
              idx={i}
              big
              idPrefix="todayfocus"
              editScope="today"
              dayDateKey={todayKey}
              childrenOf={childrenOf}
              categoryTone={categoryTone}
              toggleDone={toggleDone}
              upsertTask={upsertTask}
              removeTask={removeTask}
              addTask={addTask}
              setSelectedTaskId={setSelectedTaskId}
              selectedTaskId={selectedTaskId}
              showProjectChip
              autoFocusEnd={focusEndId === task.id}
              onFocusEndDone={() => setFocusEndId(null)}
              onDeleteFocusPrev={handleDeleteFocusPrev}
              onIndent={() => makeIndent(task.id)}
              onOutdent={() => makeOutdent(task.id)}
            />
          ))}
          {roots.length === 0 && (
            <div className="rounded-xl border border-dashed border-white/15 p-8 text-center text-sm text-neutral-500">
              Nothing for today yet.
            </div>
          )}
        </div>
      </div>

      <div className="border-t border-white/10 px-3 py-2.5 sm:px-4 sm:py-3">
        <div className="mx-auto flex w-full max-w-3xl gap-2">
          <input
            ref={inputRef}
            data-today-add
            data-app-undo
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            onKeyDown={(e) => { if (e.key === "Enter") submitDraft(); }}
            aria-label="Add to today"
            className="min-w-0 flex-1 rounded-lg border border-white/15 bg-black/25 px-3 py-2.5 text-[15px] outline-none sm:px-3.5 sm:py-3 sm:text-[17px]"
          />
          <button
            type="button"
            onClick={submitDraft}
            className="shrink-0 rounded-lg border border-accent-400/40 bg-accent-500/15 px-4 text-[14px] text-accent-300 transition hover:bg-accent-500/25 sm:px-5 sm:text-[15px]"
          >
            Add
          </button>
        </div>
      </div>
    </div>
  );
}

function TodayColumn({
  label = "Today",
  todayTasks,
  collapsed,
  setCollapsed,
  taskMap,
  categoryTone,
  upsertTask,
  removeTask,
  toggleDone,
  toggleWeek,
  toggleToday,
  selectedTaskId,
  setSelectedTaskId,
  handleDropOnTask,
  handleDropOnToday,
  moveTodayTask,
  acceptInboxItem,
  returnTaskToTray,
  defaultCategory,
  defaultProject,
  addTask,
  wrapClass = "",
  selectMode,
  selectedIds,
  onToggleSelect,
}) {
  const [draft, setDraft] = useState("");
  const { setNodeRef: todayDropRef, isOver: isTodayOver } = useDroppable({ id: "today-column", data: { type: "today" } });
  // プロジェクト側にもあるタスクはTodayから外すだけ。plainタスクはTRAYに戻す
  function removeTodayTask(id) {
    const t = taskMap.get(id);
    if (t && !t.plain && t.category) { upsertTask({ id, today: false, scheduledDate: "" }); }
    else if (t) { returnTaskToTray(t); }
  }

  function submitDraft() {
    const title = draft.trim();
    if (!title) return;
    addTask({ title, category: "", project: "", today: true, plain: true, select: false });
    setDraft("");
  }

  return (
    <aside ref={todayDropRef} className={classNames("flex min-h-[180px] flex-col rounded-lg border border-cyan-400/20 bg-cyan-500/[0.035] p-2 transition", isTodayOver && "border-cyan-300/50 bg-cyan-500/[0.07]", collapsed["column:today"] && "min-h-0", wrapClass)}>
      <div className="mb-2 flex items-center justify-between gap-2 border-b border-cyan-200/10 pb-1.5">
        <button
          onClick={() => setCollapsed((prev) => ({ ...prev, ["column:today"]: !prev["column:today"] }))}
          className="flex min-w-0 flex-1 items-center gap-1.5 text-left text-cyan-200"
        >
          {collapsed["column:today"] ? <ChevronRight className="h-4 w-4 text-neutral-500" /> : <ChevronDown className="h-4 w-4 text-neutral-500" />}
          <CalendarDays className="h-3.5 w-3.5" />
          <h2 className="text-sm font-semibold">{label}</h2>
          <span className="rounded-full border border-cyan-200/15 px-1.5 py-0.5 text-[10px] text-cyan-100/45">{todayTasks.length}</span>
        </button>
      </div>
      {!collapsed["column:today"] && (
        <div className="flex flex-col gap-1">
          <div className="flex gap-1">
            <input
              value={draft}
              onChange={(e) => setDraft(e.target.value)}
              onKeyDown={(e) => e.key === "Enter" && submitDraft()}
              placeholder="Add to Today"
              className="min-w-0 flex-1 rounded border border-cyan-300/15 bg-black/25 px-2 py-1.5 text-xs outline-none placeholder:text-cyan-100/30"
            />
            <button onClick={submitDraft} className="rounded border border-cyan-300/25 bg-cyan-500/10 px-2 py-1.5 text-xs text-cyan-200">Add</button>
          </div>
          <div className="flex flex-col gap-0.5">
            <AnimatePresence initial={false}>
              {todayTasks.map((task) => (
                <TaskCard
                  key={task.id}
                  task={task}
                  taskMap={taskMap}
                  categoryTone={categoryTone}
                  depth={0}
                  children={[]}
                  collapsed={collapsed}
                  setCollapsed={setCollapsed}
                  upsertTask={upsertTask}
                  removeTask={removeTodayTask}
                  toggleDone={toggleDone}
                  toggleWeek={toggleWeek} toggleToday={toggleToday}
                  selectedTaskId={selectedTaskId}
                  setSelectedTaskId={setSelectedTaskId}
                  handleDropOnTask={handleDropOnTask}
                  compact
                  selectMode={selectMode}
                />
              ))}
            </AnimatePresence>
            {todayTasks.length === 0 && <div className="rounded-md border border-dashed border-cyan-200/20 p-3 text-center text-xs text-cyan-100/50">今日のタスクはまだありません。</div>}
          </div>
        </div>
      )}
    </aside>
  );
}

function WeeklyColumn({
  label = "Weekly",
  className = "",
  collapsed,
  setCollapsed,
  weeklyRoots,
  weeklyFlat,
  setWeeklyFlat,
  childrenOf,
  taskMap,
  categoryTone,
  upsertTask,
  removeTask,
  toggleDone,
  toggleWeek,
  toggleToday,
  selectedTaskId,
  setSelectedTaskId,
  handleDropOnTask,
  handleDropOnWeekly,
  moveWeeklyTask,
  addTask,
  addInboxItem,
  returnTaskToTray,
  selectMode,
  selectedIds,
  onToggleSelect,
}) {
  const [draft, setDraft] = useState("");
  const { setNodeRef: weeklyDropRef, isOver: isWeeklyOver } = useDroppable({ id: `weekly-column-${className || "main"}`, data: { type: "weekly" } });

  function removeWeeklyTask(id) {
    const t = taskMap.get(id);
    if (t && !t.plain && t.category) { upsertTask({ id, thisWeek: false, scheduledDate: "" }); }
    else if (t) { returnTaskToTray(t); }
  }

  function submitDraft() {
    const title = draft.trim();
    if (!title) return;
    addTask({ title, category: "", project: "", thisWeek: true, plain: true, select: false });
    setDraft("");
  }

  return (
    <aside ref={weeklyDropRef} className={classNames("flex-col rounded-lg border border-amber-400/20 bg-amber-500/[0.035] p-2 transition", isWeeklyOver && "border-amber-300/50 bg-amber-500/[0.07]", collapsed["column:weekly"] ? "min-h-0" : "min-h-[260px] md:min-h-[360px] xl:min-h-[430px]", className)}>
      <div className="mb-2 flex items-center justify-between gap-2 border-b border-amber-200/10 pb-1.5">
        <button
          onClick={() => setCollapsed((prev) => ({ ...prev, ["column:weekly"]: !prev["column:weekly"] }))}
          className="flex min-w-0 flex-1 items-center gap-1.5 text-left text-amber-200"
        >
          {collapsed["column:weekly"] ? <ChevronRight className="h-4 w-4 text-neutral-500" /> : <ChevronDown className="h-4 w-4 text-neutral-500" />}
          <CalendarDays className="h-3.5 w-3.5" />
          <h2 className="text-sm font-semibold">{label}</h2>
          <span className="rounded-full border border-amber-200/15 px-1.5 py-0.5 text-[10px] text-amber-100/45">{weeklyRoots.length}</span>
        </button>
        {!collapsed["column:weekly"] && (
          <button onClick={() => setWeeklyFlat((value) => !value)} className="rounded border border-amber-200/15 bg-black/20 px-1.5 py-1 text-[10px] text-amber-100/70 transition hover:bg-amber-100/10" title="子タスク表示切替">{weeklyFlat ? <Columns3 className="h-3.5 w-3.5" /> : <ListTree className="h-3.5 w-3.5" />}</button>
        )}
      </div>
      {!collapsed["column:weekly"] && (
        <div className="flex flex-col gap-1">
          <div className="flex gap-1">
            <input
              value={draft}
              onChange={(e) => setDraft(e.target.value)}
              onKeyDown={(e) => e.key === "Enter" && submitDraft()}
              placeholder="Add to Weekly"
              className="min-w-0 flex-1 rounded border border-amber-300/15 bg-black/25 px-2 py-1.5 text-xs outline-none placeholder:text-amber-100/30"
            />
            <button onClick={submitDraft} className="rounded border border-amber-300/25 bg-amber-500/10 px-2 py-1.5 text-xs text-amber-200">Add</button>
          </div>
          <div className="flex flex-col gap-0.5">
            <AnimatePresence initial={false}>{weeklyRoots.map((task) => <TaskCard key={task.id} task={task} taskMap={taskMap} categoryTone={categoryTone} depth={0} children={weeklyFlat ? [] : childrenOf(task.id).filter((child) => isThisWeekUnscheduled(child))} childrenOf={childrenOf} collapsed={collapsed} setCollapsed={setCollapsed} upsertTask={upsertTask} removeTask={removeWeeklyTask} toggleDone={toggleDone} toggleWeek={toggleWeek} toggleToday={toggleToday} selectedTaskId={selectedTaskId} setSelectedTaskId={setSelectedTaskId} handleDropOnTask={handleDropOnTask} moveWeeklyTask={moveWeeklyTask} compact selectMode={selectMode} />)}</AnimatePresence>
            {weeklyRoots.length === 0 && <div className="rounded-md border border-dashed border-amber-200/20 p-4 text-center text-xs text-amber-100/50">今週タスクはまだありません。</div>}
          </div>
        </div>
      )}
    </aside>
  );
}

// STOCK ビュー: 日付を決めずに寝かせておくタスクの置き場。
// プロジェクト所属は保ったままなので PJ ボードにも出続ける（Notion の同期ブロック的な見え方）。
// ビュー内に親がいる場合はその下にぶら下がるので、親子階層もそのまま持ち込める。
// zoneKey: 同じ STOCK を2か所（パネルとブロック）に出すので、置き場の名札を分ける。
// 同じ名札だと dnd-kit がどちらか一方しか見なくなり、落としても入らない。
function StockColumn({ view, tasks, childrenOf, categoryTone, toggleDone, upsertTask, removeTask, selectedTaskId, setSelectedTaskId, selectMode, selectedIds, onToggleSelect, onUnstock, onUpdateView, onRemoveView, canRemove, zoneKey = "panel" }) {
  const { setNodeRef, isOver } = useDroppable({
    id: `stock-zone-${zoneKey}-${view.id}`,
    data: { type: "stock-zone", viewId: view.id },
  });
  const [editingName, setEditingName] = useState(false);
  const [nameDraft, setNameDraft] = useState(view.name);
  const [showColors, setShowColors] = useState(false);

  useEffect(() => { setNameDraft(view.name); }, [view.name]);

  function commitName() {
    const clean = nameDraft.trim();
    if (clean && clean !== view.name) onUpdateView({ name: clean });
    else setNameDraft(view.name);
    setEditingName(false);
  }

  return (
    <div
      ref={setNodeRef}
      className={classNames("rounded-lg border bg-white/[0.02] transition", isOver && "brightness-125")}
      style={{ borderColor: isOver ? view.color : "rgba(255,255,255,0.1)", backgroundColor: isOver ? `${view.color}14` : undefined }}
    >
      <div className="sticky top-0 flex items-center gap-1.5 border-b border-white/10 ts-bg-veil px-2 py-1.5 backdrop-blur">
        <button
          onClick={() => setShowColors((v) => !v)}
          title="色を変える"
          className="h-2.5 w-2.5 shrink-0 rounded-full ring-1 ring-white/20 transition hover:ring-white/60"
          style={{ backgroundColor: view.color }}
        />
        {editingName ? (
          <input
            autoFocus
            value={nameDraft}
            onChange={(e) => setNameDraft(e.target.value)}
            onBlur={commitName}
            onKeyDown={(e) => {
              if (e.key === "Enter") { e.preventDefault(); commitName(); }
              if (e.key === "Escape") { setNameDraft(view.name); setEditingName(false); }
            }}
            className="min-w-0 flex-1 rounded border-b border-white/25 bg-transparent text-sm font-bold outline-none"
            style={{ color: view.color }}
          />
        ) : (
          <button
            onClick={() => setEditingName(true)}
            title="クリックで名前を変更"
            className="group/name flex min-w-0 flex-1 items-center gap-1 text-left text-sm font-bold"
            style={{ color: view.color }}
          >
            <span className="min-w-0 truncate">{view.name}</span>
            <Pencil className="h-2.5 w-2.5 shrink-0 opacity-0 transition group-hover/name:opacity-60" />
          </button>
        )}
        <span className="shrink-0 text-[10px] text-neutral-500">{tasks.length}</span>
        {canRemove && (
          <button
            onClick={onRemoveView}
            title="このビューを削除（中のタスクは消えません）"
            className="shrink-0 rounded p-0.5 text-neutral-600 transition hover:bg-white/10 hover:text-red-300"
          >
            <Trash2 className="h-3 w-3" />
          </button>
        )}
      </div>

      {showColors && (
        <div className="flex flex-wrap gap-1.5 border-b border-white/10 px-2 py-1.5">
          {STOCK_VIEW_COLORS.map((c) => (
            <button
              key={c}
              onClick={() => { onUpdateView({ color: c }); setShowColors(false); }}
              className={classNames(
                "h-4 w-4 rounded-full transition",
                view.color === c ? "ring-2 ring-white/70" : "ring-1 ring-white/20 hover:ring-white/50"
              )}
              style={{ backgroundColor: c }}
            />
          ))}
        </div>
      )}

      <div className="flex min-h-[80px] flex-col gap-0.5 px-2 py-2">
        {tasks.length === 0 ? (
          <div className="rounded-md border border-dashed border-white/10 p-3 text-center text-[11px] leading-relaxed text-neutral-600">
            日付を決めずに
            <br />
            寝かせるタスクをここへ
          </div>
        ) : (
          tasks.map((task, idx) => (
            <div key={task.id} className="group/stock relative">
              <TrayTask
                listNumber={numberedIndex(tasks, idx)}
                task={task}
                depth={0}
                toggleDone={toggleDone}
                upsertTask={upsertTask}
                removeTask={removeTask}
                setSelectedTaskId={setSelectedTaskId}
                selectedTaskId={selectedTaskId}
                childrenOf={childrenOf}
                selectMode={selectMode}
                onIndent={() => {
                  if (idx === 0) return;
                  upsertTask({ id: task.id, parentId: tasks[idx - 1].id });
                }}
                onOutdent={() => {
                  if (!task.parentId) return;
                  upsertTask({ id: task.id, parentId: null });
                }}
              />
              {task.project && (
                <span className={classNames(
                  "pointer-events-none absolute right-6 top-1 rounded border px-1 py-px text-[9px] leading-none",
                  categoryTone(task.category).panel,
                  categoryTone(task.category).accent
                )}>
                  {task.project}
                </span>
              )}
              <button
                onClick={(e) => { e.stopPropagation(); onUnstock(task.id); }}
                title="ストックから戻す"
                className="absolute right-1 top-1 rounded p-0.5 text-neutral-600 opacity-0 transition hover:bg-white/10 hover:text-neutral-200 group-hover/stock:opacity-100"
              >
                <X className="h-3 w-3" />
              </button>
            </div>
          ))
        )}
      </div>
    </div>
  );
}


function InboxTray({ label = "TRAY", items, updateInboxItem, removeInboxItem, moveInboxItem, addInboxItem, acceptInboxItem, selectMode, selectedTrayIds, onToggleTraySelect }) {
  const [open, setOpen] = useState(true);
  const [draft, setDraft] = useState("");

  function submitDraft() {
    addInboxItem(draft);
    setDraft("");
  }

  return (
    <div className="w-full rounded-lg border border-neutral-400/15 bg-neutral-500/[0.055] p-2">
      <button onClick={() => setOpen((value) => !value)} className="mb-2 flex w-full items-center justify-between gap-2 border-b border-white/10 pb-1.5 text-left">
        <div className="flex min-w-0 items-center gap-2">
          {open ? <ChevronDown className="h-4 w-4 text-neutral-500" /> : <ChevronRight className="h-4 w-4 text-neutral-500" />}
          <span className="truncate text-sm font-semibold text-neutral-300">{label}</span>
          <span className="rounded-full border border-white/10 px-1.5 py-0.5 text-[10px] text-neutral-500">{items.length}</span>
        </div>
        <span className="text-[10px] text-neutral-600">Notion</span>
      </button>

      {open && (
        <div className="flex flex-col gap-2">
          <div className="flex gap-1">
            <input
              value={draft}
              onChange={(event) => setDraft(event.target.value)}
              onKeyDown={(event) => event.key === "Enter" && submitDraft()}
              placeholder="Add to TRAY"
              className="min-w-0 flex-1 rounded border border-white/10 bg-black/25 px-2 py-1.5 text-xs outline-none placeholder:text-neutral-600"
            />
            <button onClick={submitDraft} className="rounded bg-white px-2 py-1.5 text-xs font-medium text-neutral-950">Add</button>
          </div>
          <div className="flex flex-col gap-1 pr-1">
            {items.length === 0 ? (
              <div className="rounded-md border border-dashed border-white/10 p-3 text-center text-xs text-neutral-600">TRAY is empty</div>
            ) : (
              items.map((item) => (
                <TrayItem
                  key={item.id}
                  item={item}
                  updateInboxItem={updateInboxItem}
                  removeInboxItem={removeInboxItem}
                  moveInboxItem={moveInboxItem}
                  acceptInboxItem={acceptInboxItem}
                  selectMode={selectMode}
                  isSelected={selectedTrayIds && selectedTrayIds.has(item.id)}
                  onToggleSelect={onToggleTraySelect}
                />
              ))
            )}
          </div>
        </div>
      )}
    </div>
  );
}

function TrayItem({ item, updateInboxItem, removeInboxItem, moveInboxItem, acceptInboxItem, selectMode = false, isSelected = false, onToggleSelect }) {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(item.title);

  useEffect(() => {
    setDraft(item.title);
  }, [item.id, item.title]);

  const { attributes: trayDragAttrs, listeners: trayDragListeners, setNodeRef: trayDragRef, isDragging: isTrayDragging } = useDraggable({
    id: `tray-${item.id}`,
    data: { type: "tray", id: item.id, title: item.title },
    disabled: editing || selectMode,
  });
  const { setNodeRef: trayDropRef, isOver } = useDroppable({ id: `tray-drop-${item.id}`, data: { type: "tray", id: item.id } });

  function commitTitle() {
    const clean = normalizeTitle(draft);
    if (!clean) {
      setDraft(item.title);
      setEditing(false);
      return;
    }
    if (clean !== item.title) updateInboxItem(item.id, { title: clean });
    setEditing(false);
  }

  function cancelTitle() {
    setDraft(item.title);
    setEditing(false);
  }

  // Merge refs
  function setRefs(el) {
    trayDragRef(el);
    trayDropRef(el);
  }

  return (
    <div
      ref={setRefs}
      {...(!selectMode ? trayDragListeners : {})}
      {...(!selectMode ? trayDragAttrs : {})}
      onContextMenu={e => e.preventDefault()}
      onClick={() => onToggleSelect?.(item.id)}
      data-draggable
      data-tray-id={item.id}
      style={{ userSelect: "none", WebkitUserSelect: "none" }}
      className={classNames(
        "group rounded-md border bg-black/20 p-2 transition hover:border-white/20 hover:bg-white/[0.045]",
        isOver ? "border-white/30 bg-white/[0.06]" : "border-white/10",
        isTrayDragging && "opacity-40",
        isSelected && "border-accent-500/50 bg-accent-500/10",
        selectMode && "cursor-pointer",
      )}
    >
      <div className="flex items-start gap-2">
        {selectMode ? (
          <div className={classNames("mt-0.5 h-3.5 w-3.5 shrink-0 rounded border flex items-center justify-center transition", isSelected ? "border-accent-400 bg-accent-500/30" : "border-neutral-600")}>
            {isSelected && <div className="h-2 w-2 rounded-sm bg-accent-400" />}
          </div>
        ) : (
          <GripVertical className="mt-0.5 h-3.5 w-3.5 shrink-0 cursor-grab text-neutral-600 opacity-50 transition group-hover:opacity-100" />
        )}
        <div className="min-w-0 flex-1">
          {editing ? (
            <input
              value={draft}
              autoFocus
              onClick={(event) => event.stopPropagation()}
              onMouseDown={(event) => event.stopPropagation()}
              onChange={(event) => setDraft(event.target.value)}
              onBlur={commitTitle}
              onKeyDown={(event) => {
                if (event.key === "Enter") {
                  event.preventDefault();
                  commitTitle();
                  event.currentTarget.blur();
                }
                if ((event.key === "Backspace" || event.key === "Delete") && event.currentTarget.value.length === 0) {
                  event.preventDefault();
                  removeInboxItem(item.id);
                  return;
                }
                if (event.key === "Escape") {
                  event.preventDefault();
                  cancelTitle();
                  event.currentTarget.blur();
                }
              }}
              className="ts-row-text w-full rounded border border-white/15 bg-black/30 px-1 py-0.5 text-[12.5px] font-medium leading-[1.35] text-neutral-200 outline-none focus:border-white/35"
            />
          ) : (
            <div
              onDoubleClick={(e) => { e.stopPropagation(); setEditing(true); }}
              className="ts-row-text block w-full break-words [overflow-wrap:anywhere] text-left text-[12.5px] font-medium leading-[1.35] text-neutral-200"
            >
              {item.title}
            </div>
          )}
        </div>
        {!selectMode && (
          <div className="flex shrink-0 gap-1">
            <button onClick={(e) => { e.stopPropagation(); acceptInboxItem(item.id, "", "", { scheduledDate: toDateKey(new Date()), plain: true }); }} className="rounded border border-white/10 px-1.5 py-0.5 text-[9px] text-neutral-500 transition hover:border-cyan-300/30 hover:bg-cyan-300/15 hover:text-cyan-100">今日</button>
            <button onClick={(e) => { e.stopPropagation(); acceptInboxItem(item.id, "", "", { thisWeek: true, plain: true }); }} className="rounded border border-white/10 px-1.5 py-0.5 text-[9px] text-neutral-500 transition hover:border-amber-300/30 hover:bg-amber-300/15 hover:text-amber-100">週</button>
          </div>
        )}
      </div>
    </div>
  );
}

// Long-press context menu component
function LongPressMenu({ x, y, task, upsertTask, projectsByCategory, categories, onClose }) {
  const [showProjectPicker, setShowProjectPicker] = useState(false);

  useEffect(() => {
    function handleClick() { onClose(); }
    window.addEventListener("pointerdown", handleClick, { capture: true });
    return () => window.removeEventListener("pointerdown", handleClick, { capture: true });
  }, [onClose]);

  return (
    <div
      className="fixed z-[200] min-w-[180px] rounded-xl border border-white/15 ts-surface p-1.5 shadow-2xl backdrop-blur"
      style={{ left: Math.min(x, window.innerWidth - 196), top: Math.min(y, window.innerHeight - 300) }}
      onPointerDown={(e) => e.stopPropagation()}
    >
      {(() => {
        const tKey = toDateKey(new Date());
        const wk = weekDateKeys(new Date());
        const taskIsToday = schedIsToday(task, tKey);
        const taskIsWeek = schedIsThisWeek(task, wk);
        return (
          <>
            {!taskIsToday && (
              <button
                className="flex w-full items-center gap-2 rounded-lg px-3 py-2 text-left text-xs text-neutral-200 hover:bg-white/10"
                onClick={() => { upsertTask({ id: task.id, scheduledDate: tKey, today: false, thisWeek: false }); onClose(); }}
              >Move to Today</button>
            )}
            {taskIsToday && (
              <button
                className="flex w-full items-center gap-2 rounded-lg px-3 py-2 text-left text-xs text-neutral-400 hover:bg-white/10"
                onClick={() => { upsertTask({ id: task.id, scheduledDate: "", today: false, thisWeek: false }); onClose(); }}
              >Remove from Today</button>
            )}
            {!taskIsWeek && (
              <button
                className="flex w-full items-center gap-2 rounded-lg px-3 py-2 text-left text-xs text-neutral-200 hover:bg-white/10"
                onClick={() => { upsertTask({ id: task.id, thisWeek: true, today: false, scheduledDate: "" }); onClose(); }}
              >Move to Weekly</button>
            )}
            {taskIsWeek && (
              <button
                className="flex w-full items-center gap-2 rounded-lg px-3 py-2 text-left text-xs text-neutral-400 hover:bg-white/10"
                onClick={() => { upsertTask({ id: task.id, thisWeek: false, today: false, scheduledDate: "" }); onClose(); }}
              >Remove from Weekly</button>
            )}
          </>
        );
      })()}
      <button
        className="flex w-full items-center gap-2 rounded-lg px-3 py-2 text-left text-xs text-neutral-200 hover:bg-white/10"
        onClick={() => setShowProjectPicker((v) => !v)}
      >Move to Project…</button>
      {showProjectPicker && (
        <div className="mt-1 max-h-48 overflow-y-auto rounded-lg border border-white/10 bg-black/40 p-1">
          {categories.map((cat) =>
            (projectsByCategory[cat.key] || []).map((proj) => (
              <button
                key={`${cat.key}::${proj}`}
                className="flex w-full flex-col rounded px-2 py-1.5 text-left text-[11px] hover:bg-white/10"
                onClick={() => { upsertTask({ id: task.id, category: cat.key, project: proj, parentId: null }); onClose(); }}
              >
                <span className="text-neutral-400">{cat.key}</span>
                <span className="text-neutral-200">{proj}</span>
              </button>
            ))
          )}
        </div>
      )}
    </div>
  );
}

// 編集終了と同じフレームでカードへフォーカスを戻すためのフック。
// setTimeout(0) では Enter を素早く 2 回押したとき、2 回目がフォーカス移動前に
// 届いて取りこぼされる。
// タスク1行ぶんの振る舞いをまとめたフック。
//
// PJボード・TRAY/STOCK・7days で「1行」の見た目は違うが、中身の振る舞い
// （選択・フォーカスモード・ドラッグ・インライン編集・キーボード操作）は同じ。
// ここに1つだけ持たせて、各ビューは返ってきた props を撒いて自分の装飾を足す。
//
// ビューごとに事情が違う3点だけ差し込めるようにしてある:
//   onTab           インデント/アウトデントの解決方法（兄弟の求め方が違う）
//   onDeleteEmpty   空ブロックを消したあとの行き先（7days だけ前の行を編集状態で開く）
//   dragDisabled    ドラッグを止める条件
function useTaskBlock({
  task,
  // この行がどの画面のものか。今見ている画面の行だけが編集を受け取る。
  editScope = "main",
  dragId,
  dragData,
  dropId,
  dropData,
  dragDisabled = false,
  upsertTask,
  removeTask,
  onTab,
  onDeleteEmpty,
  clickGuard,
  initialEditing = false,
  // 前の行から送られてきたとき、編集状態にして末尾にカーソルを置く
  autoFocusEnd = false,
  onFocusEndDone,
  // ページ本文だけ Notion と同じキー操作・クリック操作にする。
  // タスク側のビューは「クリック＝選択」「Enter 2回でブロック追加」のままにしたいので、
  // 全体を切り替えず、この旗を立てたビューだけ挙動を変える。
  notionMode = false,
  onEnterBlock,   // Enter: 直下に同じ種類のブロックを作る
  onMergeBack,    // 行頭 Backspace: 前のブロックに繋げる
  onMergeForward, // 行末 Delete: 次のブロックを引き上げる
  onIndentSelection, // 選んだブロックをまとめて字下げ
  onMoveBlock,    // Alt+Shift+↑↓: 並びを入れ替える
  onDuplicate,    // Cmd+D: ブロックを複製する
}) {
  const { addBlockBelow, markForEdit, pendingEditId, claimPendingEdit, pendingKeepsText, pendingCaret, undo, redo, historyEpoch } = useBlockEdit();
  const { selectedIds, toggleTask, selectRange, noteAnchor, selectMany } = useSelection();
  const slashCtx = useSlash();
  const { types } = useBlockTypes();
  const commands = useMemo(() => allSlashCommands(types), [types]);

  // "/" で開くコマンドメニュー
  const sq = useSlashQuery({
    enabled: !!slashCtx,
    commands,
    onPick: (cmd, rest) => {
      setEditing(false);
      // タイトルが残っていれば先に確定してからコマンドを走らせる
      if (rest && rest !== task.title) upsertTask?.({ id: task.id, title: rest });
      // 空の行から呼んだときも、コマンドは必ず走らせる。
      // 先に消して打ち切ると、打ったのに何も起きないように見える。
      cmd.run({ task, ctx: slashCtx });
      // 行そのものを使わないコマンドは、空の行を残さない
      if (!rest && !task.title && cmd.standalone) removeTask?.(task.id);
    },
  });

  const cardRef = useRef(null);
  const textareaRef = useRef(null);
  const [editing, setEditing] = useState(initialEditing);
  const [draft, setDraft] = useState(initialEditing ? "" : task.title);
  const refocusCard = useRefocusAfterEdit(editing, cardRef);

  const isSelected = !!selectedIds?.has(task.id);
  // 列の頭（＋列で作ったもの）は置きっぱなしにする。
  // うっかり掴んで動くと、せっかく組んだ段組みが崩れてしまう。
  const isColumnHead = task.blockType === "column";
  const dragOff = dragDisabled || isColumnHead;

  const { attributes, listeners, setNodeRef: dragRef, isDragging } = useDraggable({
    id: dragId,
    data: dragData,
    disabled: dragOff,
  });
  const { setNodeRef: dropRef, isOver } = useDroppable({ id: dropId, data: dropData });

  // 重ねているあいだ、どこに入るかを線で出す。指の位置で決めるので、
  // 実際に落ちる場所（handleDragEnd）と同じ基準になる。
  // 7days の行は段組みを作らないので、左右ではなく上下だけで判断する。
  const dayRow = dropData?.type === "task-in-day";
  const [dropHint, setDropHint] = useState(null);
  useEffect(() => {
    if (!isOver || !notionMode) { setDropHint(null); return; }
    function onMove(ev) {
      const r = cardRef.current?.getBoundingClientRect();
      if (!r) return;
      // 上下の端なら前後へ差し込み、真ん中なら子にする（落とし先の計算と同じ帯）
      if (dayRow) {
        const band = Math.min(r.height * 0.35, 14);
        if (ev.clientY < r.top + band) return setDropHint("top");
        if (ev.clientY > r.bottom - band) return setDropHint("bottom");
        return setDropHint("inside");
      }
      const edge = Math.min(r.width * 0.3, 140);
      if (ev.clientX < r.left + edge) return setDropHint("left");
      if (ev.clientX > r.right - edge) return setDropHint("right");
      // トグルは真ん中に落とすと中に入る
      if (task.blockType === "toggle") {
        const band = Math.min(r.height * 0.3, 12);
        if (ev.clientY > r.top + band && ev.clientY < r.bottom - band) return setDropHint("inside");
      }
      setDropHint(ev.clientY > r.top + r.height / 2 ? "bottom" : "top");
    }
    window.addEventListener("pointermove", onMove);
    return () => window.removeEventListener("pointermove", onMove);
  }, [isOver, notionMode, task.blockType, dayRow]);

  const setRefs = (el) => {
    dragRef(el);
    dropRef(el);
    cardRef.current = el;
  };

  // 取り消し・やり直しで中身が戻ったら、書いている最中の行もその中身にする。
  // そのままだと、打ちかけの字が自動保存で書き戻されて、取り消しが効かない。
  const [seenEpoch, setSeenEpoch] = useState(historyEpoch);
  if (seenEpoch !== historyEpoch) {
    setSeenEpoch(historyEpoch);
    if (editing) setDraft(task.title);
  }

  // 編集していない間だけ外からの変更（他端末の同期など）を取り込む。
  // これから編集に入るブロック（pendingEditId）も対象外。さもないと
  // マウント直後のこの effect が、空にしたドラフトを placeholder で上書きしてしまう。
  useEffect(() => {
    if (editing || pendingEditId === task.id) return;
    setDraft(task.title);
  }, [task.id, task.title, editing, pendingEditId]);

  // Enter で作られた直後の空ブロックは、そのまま編集状態で開く。
  // useEffect（描画後）だと textarea が載るまでに1フレーム空き、
  // 続けて打った文字を取りこぼすので layout 相で入る。
  React.useLayoutEffect(() => {
    if (pendingEditId !== task.id) return;
    if (!claimPendingEdit?.(task.id, editScope)) return;
    setEditing(true);
    // 既定は空（Enter で作ったばかりのブロック）。中身のあるブロックを
    // 開くときだけ保つ。無条件に空にすると自動保存が中身を消す。
    setDraft(pendingKeepsText?.() ? (task.title || "") : "");
    // Tab の字下げで開き直したときは、押す直前に居た位置へカーソルを戻す。
    // autoFocus の focusEnd が末尾へ送ったあとに当てたいので1拍置く。
    const caret = pendingCaret?.();
    if (caret != null) {
      const at = caret;
      setTimeout(() => {
        const el = textareaRef.current;
        if (!el) return;
        const pos = Math.min(at, el.value.length);
        el.focus();
        el.setSelectionRange(pos, pos);
      }, 0);
    }
  }, [pendingEditId, task.id]);

  useEffect(() => {
    if (!autoFocusEnd) return;
    setEditing(true);
    setDraft(task.title);
    onFocusEndDone?.();
    setTimeout(() => {
      const el = textareaRef.current;
      if (el) { el.focus(); focusEnd(el); }
    }, 0);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [autoFocusEnd]);

  // ページ本文は打っている最中も保存する。確定が離脱時だけだと、
  // 書いている途中でリロードすると消えてしまい Notion と違う。
  // 毎打鍵だと履歴が細かくなりすぎるので、少し止まってから書く。
  useEffect(() => {
    if (!notionMode || !editing) return;
    if (normalizeBlockText(draft) === task.title) return;
    const id = setTimeout(() => {
      const clean = normalizeBlockText(draft);
      if (clean !== task.title) upsertTask?.({ id: task.id, title: clean });
    }, 400);
    return () => clearTimeout(id);
  }, [draft, editing, notionMode, task.id, task.title]); // eslint-disable-line react-hooks/exhaustive-deps

  function commit() {
    const clean = notionMode ? normalizeBlockText(draft) : normalizeTitle(draft);
    if (!clean) return false; // 空 → 呼び出し側が削除を決める
    if (clean !== task.title) upsertTask?.({ id: task.id, title: clean });
    return true;
  }

  function removeAndLeave() {
    const cur = cardRef.current;
    setEditing(false);
    // 消したあとだと cur は DOM から外れていて、隣が引けない。
    // 行き先は消す前に決めておく。画面に並んでいる順の1つ上なので、
    // 子の先頭から消したときは親が行き先になる。
    const all = Array.from(document.querySelectorAll("[data-task-id][tabindex]"));
    const prevId = all[all.indexOf(cur) - 1]?.getAttribute("data-task-id") || null;
    // 自前の行き先を持つビュー（7days）には先に任せる。
    // 子の行は向こうの一覧（ルートだけ）に居らず false が返るので、
    // そのときは画面の並びから引いた1つ上へ戻す。
    const handled = onDeleteEmpty ? onDeleteEmpty(task.id, cur) !== false : false;
    removeTask?.(task.id);
    // 消えた行の跡で宙ぶらりんにならないよう、1つ上を書ける状態で開く。
    if (!handled && prevId) markForEdit?.(prevId, true);
  }

  // カードにフォーカスがある状態でのキー操作（Notion のブロック選択に相当）
  function onCardKeyDown(e) {
    if (editing) return;
    if (e.key === "Enter") {
      e.preventDefault();
      addBlockBelow?.(task);
      return;
    }
    // 選んでいるときの Tab は、選んだぶんをまとめて字下げする
    if (e.key === "Tab" && isSelected && selectedIds?.size && onIndentSelection) {
      e.preventDefault();
      e.stopPropagation();
      onIndentSelection([...selectedIds], e.shiftKey ? -1 : 1);
      return;
    }
    if (e.key === "ArrowUp" || e.key === "ArrowDown") {
      e.preventDefault();
      const dir = e.key === "ArrowUp" ? -1 : 1;
      const next = focusAdjacentBlock(e.currentTarget, dir);
      // 選んだ状態のまま動かすときは、選択も一緒に連れていく（Notion と同じ）。
      // Shift を押していれば、通ったところを足していく。
      if (next && isSelected) {
        const nextId = next.getAttribute("data-task-id");
        if (!e.shiftKey) toggleTask?.(task.id);
        if (!selectedIds?.has(nextId)) toggleTask?.(nextId);
      }
      return;
    }
    // 印字可能文字でそのまま編集開始。
    // preventDefault しないと、直後に開く textarea にも同じ文字が入って重複する。
    if (e.key.length === 1 && !e.metaKey && !e.ctrlKey && !e.altKey) {
      e.preventDefault();
      setDraft(e.key);
      setEditing(true);
    }
  }

  // 選んでいる範囲。装飾バーを出す位置と、掛ける相手を決めるのに使う。
  const [mark, setMark] = useState(null);      // { start, end, top, left }
  const [linkRange, setLinkRange] = useState(null);

  function applyMark(kind) {
    const el = textareaRef.current;
    if (!el) return;
    const next = toggleInlineMark(draft, el.selectionStart, el.selectionEnd, kind);
    if (!next) return;
    setDraft(next.text);
    requestAnimationFrame(() => {
      el.focus();
      el.setSelectionRange(next.start, next.end);
    });
  }

  function applyLink(url) {
    const el = textareaRef.current;
    const [a, z] = linkRange || [];
    setLinkRange(null);
    if (!el || a == null || !url) return;
    const text = draft.slice(0, a) + `[${draft.slice(a, z)}](${url})` + draft.slice(z);
    setDraft(text);
    // その場で確定する。URL 欄から戻る途中でフォーカスが外れることがあり、
    // あとの commit 任せにすると書いたリンクごと消える。
    upsertTask?.({ id: task.id, title: normalizeBlockText(text) });
    requestAnimationFrame(() => el.focus());
  }

  // 範囲を選んでいるあいだだけ装飾バーを出す（Notion と同じ）
  function syncMarkBar() {
    const el = textareaRef.current;
    if (!el || !notionMode) return;
    const [a, z] = [el.selectionStart, el.selectionEnd];
    if (a === z) { setMark(null); return; }
    const box = el.getBoundingClientRect();
    setMark({ start: a, end: z, top: box.top, left: box.left });
  }

  function onTextareaKeyDown(e) {
    // メニューが開いている間はそちらの操作を優先する
    if (sq.handleKeyDown(e, draft)) return;

    // Ctrl+Z / Ctrl+Y は、書いている最中でもアプリの取り消し・やり直し（Notion と同じ）。
    // 打ちかけの字は先に保存して1手にするので、まず直近に打った字が戻る。
    if ((e.metaKey || e.ctrlKey) && !e.altKey && !e.nativeEvent?.isComposing && undo) {
      const k = e.key.toLowerCase();
      const isUndo = k === "z" && !e.shiftKey;
      const isRedo = (k === "z" && e.shiftKey) || (k === "y" && !e.shiftKey);
      if (isUndo || isRedo) {
        e.preventDefault();
        e.stopPropagation();
        if (isUndo) {
          const clean = notionMode ? normalizeBlockText(draft) : normalizeTitle(draft);
          if (clean && clean !== task.title) upsertTask?.({ id: task.id, title: clean });
          undo();
        } else {
          redo();
        }
        return;
      }
    }

    const el = e.currentTarget;
    const atStart = el.selectionStart === 0 && el.selectionEnd === 0;
    const atEnd = el.selectionStart === el.value.length && el.selectionEnd === el.value.length;

    // Alt+Shift+↑↓ でブロックの並びを入れ替える（Notion と同じ）
    if (notionMode && e.altKey && e.shiftKey && (e.key === "ArrowUp" || e.key === "ArrowDown")) {
      e.preventDefault();
      // 確定と並べ替えを別々に書くと、後の書き込みが確定前の状態を元にして
      // タイトルを巻き戻すので、まとめて渡す
      onMoveBlock?.(task, e.key === "ArrowUp" ? -1 : 1, normalizeBlockText(draft));
      return;
    }
    // Cmd/Ctrl+B / I / E / U / Shift+S で選択範囲を装飾する（Notion と同じ割り当て）。
    // 同じキーをもう一度押すと外れる。
    if (notionMode && (e.metaKey || e.ctrlKey)) {
      const k = e.key.toLowerCase();
      const mark = e.shiftKey
        ? (k === "s" ? "strike" : null)
        : { b: "bold", i: "italic", e: "code", u: "underline" }[k];
      if (mark) {
        e.preventDefault();
        applyMark(mark);
        return;
      }
      // Cmd+K: 選んだところをリンクにする
      if (!e.shiftKey && k === "k" && el.selectionStart !== el.selectionEnd) {
        e.preventDefault();
        setLinkRange([el.selectionStart, el.selectionEnd]);
        return;
      }
    }
    // Cmd/Ctrl+A は段階的に広がる（Notion と同じ）。
    // 1回目は本文を全選択、すでに全部選べていたら本文全体のブロック選択へ。
    if (notionMode && (e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "a") {
      const whole = el.selectionStart === 0 && el.selectionEnd === el.value.length && el.value.length > 0;
      if (!whole) return; // 1回目はブラウザ任せ
      const area = cardRef.current?.closest("[data-block-area]");
      if (!area) return;
      const ids = Array.from(area.querySelectorAll("[data-task-id][tabindex]"))
        .map((n) => n.getAttribute("data-task-id"));
      if (!ids.length) return;
      e.preventDefault();
      commit();
      setEditing(false);
      selectMany?.(ids);
      return;
    }
    // Cmd/Ctrl+Opt+1〜3 で見出し、0 でテキストに戻す（Notion と同じ割り当て）
    if (notionMode && (e.metaKey || e.ctrlKey) && e.altKey && "0123".includes(e.key)) {
      e.preventDefault();
      const kind = { 0: "text", 1: "heading1", 2: "heading2", 3: "heading3" }[e.key];
      upsertTask?.({ id: task.id, blockType: kind, title: normalizeBlockText(draft) });
      return;
    }
    // Cmd/Ctrl+D でブロックを複製する
    if (notionMode && (e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "d") {
      e.preventDefault();
      onDuplicate?.(task, normalizeBlockText(draft));
      return;
    }
    // Cmd/Ctrl+Enter で完了を切り替える
    if (notionMode && e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
      e.preventDefault();
      slashCtx?.toggleDone?.(task);
      return;
    }

    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      if (notionMode) {
        // 空のリスト項目で Enter → リストを抜けてテキストに戻る
        const kind = blockTypeOf(task, types);
        // 列の頭だけは、空でも別の種別に変えない（列ごと消えてしまうので）
        if (!normalizeBlockText(draft) && kind !== "text" && kind !== "task" && kind !== "column") {
          slashCtx?.setBlockType?.(task, "text");
          return;
        }
        // カーソルのところで割る。末尾なら after は空。
        const before = draft.slice(0, el.selectionStart);
        const after = draft.slice(el.selectionEnd);
        setEditing(false);
        onEnterBlock?.(task, before, after);
        return;
      }
      // 空のまま確定したブロックは残さない
      if (!normalizeTitle(draft)) { removeAndLeave(); return; }
      commit();
      // カードにフォーカスを戻す → もう一度 Enter で下にブロック追加
      refocusCard.current = true;
      setEditing(false);
      return;
    }
    if (e.key === "Escape") {
      e.preventDefault();
      if (notionMode) {
        // Notion は Escape で「ブロックを選択した状態」に抜ける。
        // ここで止めないと、同じネイティブイベントが window まで届いて
        // 「Esc で選択解除」が直後に走り、選択が消えてしまう。
        e.stopPropagation();
        e.nativeEvent?.stopImmediatePropagation?.();
        commit();
        refocusCard.current = true;
        setEditing(false);
        toggleTask?.(task.id);
        return;
      }
      setDraft(task.title);
      setEditing(false);
      return;
    }
    if (e.key === "Backspace" || e.key === "Delete") {
      if (notionMode && e.key === "Backspace" && atStart) {
        const kind = blockTypeOf(task, types);
        // 列の頭は、Backspace では種別も変えないし消さない。
        // 消すのは ⠿ のメニューの「この列を消す」から。
        if (kind === "column") { e.preventDefault(); return; }
        // まず種類をテキストに戻し、それから前のブロックに繋げる
        if (kind !== "text" && kind !== "task") {
          e.preventDefault();
          // 種類とタイトルを1回で書く。別々だと、まだ保存していない
          // 打ちかけの文字が種類変更の書き込みに巻き込まれて消える。
          upsertTask?.({ id: task.id, blockType: "text", title: normalizeBlockText(draft) });
          return;
        }
        e.preventDefault();
        onMergeBack?.(task, draft);
        return;
      }
      if (notionMode && e.key === "Delete" && atEnd && el.value) {
        e.preventDefault();
        // 引き上げた文字を手元の下書きにも反映する。
        // 忘れると、開いたままの編集欄が古い下書きを書き戻して消える。
        const merged = onMergeForward?.(task, draft);
        if (typeof merged === "string") setDraft(merged);
        return;
      }
      if (!el.value) {
        e.preventDefault();
        // 列の頭は、中身が空でも残す。列ごと消すのは ⠿ のメニューから。
        if (task.blockType !== "column") removeAndLeave();
        return;
      }
    }
    // 端で上下キーを押したら、隣のブロックの編集に移る（Notion と同じ）。
    // 以前は Enter の合成イベントを投げていたが、選択中のカードの Enter は
    // 「下にブロックを足す」なので、移るどころか空行が増えていた。
    if (notionMode && (e.key === "ArrowUp" || e.key === "ArrowDown")) {
      const leaving = e.key === "ArrowUp" ? atStart : atEnd;
      if (leaving) {
        const nextId = adjacentBlockId(cardRef.current, e.key === "ArrowUp" ? -1 : 1);
        if (nextId) {
          e.preventDefault();
          commit();
          setEditing(false);
          markForEdit?.(nextId, true);
          return;
        }
      }
    }
    if (e.key === "Tab" && onTab) {
      e.preventDefault();
      e.stopPropagation();
      // 字下げすると行が別の親の下へ移り、要素ごと作り直される。
      // 編集を閉じるとカーソルも消えるので、同じ行を編集状態で開き直す。
      const at = el.selectionStart;
      const keepEditing = () => markForEdit?.(task.id, true, at);
      onTab(e, { draft, setEditing, keepEditing });
    }
  }

  const blockProps = {
    ref: setRefs,
    "data-task-id": task.id,
    tabIndex: editing ? -1 : 0,
    onKeyDown: onCardKeyDown,
    onClick: (e) => {
      if (clickGuard?.()) return;
      if (editing) return;
      // Shift+クリックは、起点からここまでをまとめて選ぶ（Notion と同じ）
      if (e?.shiftKey) { e.preventDefault(); selectRange?.(task.id); return; }
      // Cmd/Ctrl+クリックは、飛び飛びに選ぶ
      if (e?.metaKey || e?.ctrlKey) { e.preventDefault(); toggleTask?.(task.id); return; }
      // ページ本文はクリックでそのまま書き始められる（選択ではなく編集）
      if (notionMode) { noteAnchor?.(task.id); setEditing(true); return; }
      toggleTask?.(task.id);
    },
    ...(dragOff ? {} : attributes),
    ...(dragOff ? {} : listeners),
  };

  const textareaProps = {
    autoFocus: true,
    rows: 1,
    value: draft,
    ref: (el) => { textareaRef.current = el; autoResize(el); },
    onFocus: (e) => focusEnd(e.target),
    onChange: (e) => {
      const v = e.target.value;
      // 行頭の "# " や "- " はその場で種別に変える（Notion と同じ）
      const md = slashCtx && matchMarkdownPrefix(v, types);
      if (md) {
        setDraft("");
        slashCtx.setBlockType(task, md.key);
        return;
      }
      setDraft(v);
      autoResize(e.target);
      sq.detect(v, e.target.selectionStart);
    },
    "data-block-input": true,
    onKeyDown: onTextareaKeyDown,
    onSelect: syncMarkBar,
    onClick: (e) => { e.stopPropagation(); syncMarkBar(); },
    onPointerDown: (e) => e.stopPropagation(),
    onMouseDown: (e) => e.stopPropagation(),
  };

  // メニューを開いたまま外れたら閉じる
  useEffect(() => { if (!editing && sq.slash) sq.setSlash(null); }, [editing]); // eslint-disable-line react-hooks/exhaustive-deps

  const titleProps = {
    onDoubleClick: (e) => { e.stopPropagation(); setEditing(true); },
    style: taskTextStyle(task),
  };
  // Notion では Enter でも編集に入れる（選択状態からの復帰）
  const notionEditable = notionMode;

  // フォーカスモード中に付ける目印（全ビュー共通）
  const focusRingClass = false;

  return {
    editing, setEditing, draft, setDraft,
    isSelected, isDragging, isOver,
    cardRef, textareaRef,
    blockProps, textareaProps, titleProps, focusRingClass, dropHint,
    mark, applyMark, linkRange, setLinkRange, applyLink,
    commit, removeAndLeave,
    addBelow: () => addBlockBelow?.(task),
    notionMode,
    slash: sq.slash, slashMatches: sq.matches,
    hoverSlash: (i) => sq.setSlash((cur) => (cur ? { ...cur, index: i } : cur)),
    runSlash: (cmd) => sq.pick(cmd, draft),
  };
}

// "/" で開くコマンドメニュー。編集中の textarea の直下に出す。
function SlashMenu({ slash, matches, onPick, onHover }) {
  const slashMatches = matches;
  const runSlash = onPick;
  if (!slashMatches.length) {
    return (
      <div data-slash-menu className="absolute left-0 top-full z-[120] mt-1 w-56 rounded-lg border border-white/15 ts-surface p-2 text-[11px] text-neutral-500 shadow-2xl">
        該当なし
      </div>
    );
  }
  return (
    <div data-slash-menu className="absolute left-0 top-full z-[120] mt-1 max-h-56 w-56 overflow-y-auto rounded-lg border border-white/15 ts-surface p-1 shadow-2xl">
      {slashMatches.map((cmd, i) => (
        <button
          key={cmd.key}
          // blur より先に拾わないとメニューが閉じてしまう
          onMouseDown={(e) => { e.preventDefault(); runSlash(cmd); }}
          // 乗せた項目を選択状態にする。Enter と手の行き先を一致させる。
          onMouseEnter={() => onHover?.(i)}
          className={classNames(
            "flex w-full items-center gap-2 rounded px-2 py-1.5 text-left text-[11px] transition",
            i === slash.index ? "bg-white/15 ts-text" : "text-neutral-300 hover:bg-white/[0.07]",
            cmd.danger && "text-red-300",
          )}
        >
          {cmd.swatch
            ? <span className="h-2.5 w-2.5 shrink-0 rounded-full" style={{ backgroundColor: cmd.swatch }} />
            : <span className="h-2.5 w-2.5 shrink-0" />}
          <span className="min-w-0 flex-1 truncate font-medium">{cmd.label}</span>
          <span className="shrink-0 text-[9px] text-neutral-600">{cmd.hint}</span>
        </button>
      ))}
    </div>
  );
}

// 列末尾の「追加…」欄。ここでも "/" でコマンドを出せるようにして、
// 「書きながら仕分ける」流れをブロックの中と揃える。
function AddBlockInput({ value, onChange, onSubmit, placeholder, className, inputRef }) {
  const slashCtx = useSlash();
  const { types } = useBlockTypes();
  const commands = useMemo(() => allSlashCommands(types), [types]);
  const sq = useSlashQuery({
    enabled: !!slashCtx,
    commands,
    onPick: (cmd, rest) => {
      // 残りの文字列でタスクを作ってから、そのタスクにコマンドを当てる
      const created = onSubmit(rest || "新規タスク");
      onChange("");
      if (created) cmd.run({ task: created, ctx: slashCtx });
    },
  });

  return (
    <div className="relative min-w-0 flex-1">
      <input
        ref={inputRef}
        data-app-undo
        value={value}
        onChange={(e) => { onChange(e.target.value); sq.detect(e.target.value, e.target.selectionStart); }}
        onKeyDown={(e) => {
          if (sq.handleKeyDown(e, value)) return;
          if (e.key === "Enter") {
            e.preventDefault();
            if (value.trim()) { onSubmit(value.trim()); onChange(""); }
          }
        }}
        onBlur={() => { if (!sq.slash) sq.setSlash(null); }}
        placeholder={placeholder}
        className={className}
      />
      {sq.slash && <SlashMenu slash={sq.slash} matches={sq.matches} onPick={(cmd) => sq.pick(cmd, value)} />}
    </div>
  );
}

// 自分でブロック種別を作る画面。見た目の設定だけを持たせて、
// あとは組み込みの種別と同じ扱いにする（/ メニューにも ⠿ メニューにも並ぶ）。
function BlockTypeEditor({ customTypes, onSave, onClose }) {
  const [draft, setDraft] = useState(customTypes);
  const sizes = [null, 12, 13, 14, 15, 17, 20];

  function update(id, patch) {
    setDraft((prev) => prev.map((d) => (d.id === id ? { ...d, ...patch } : d)));
  }
  function add() {
    setDraft((prev) => [...prev, {
      id: uid(), label: `じぶんのブロック${prev.length + 1}`,
      marker: "", size: null, weight: null, color: "", panel: "none", checkbox: false, md: "",
    }]);
  }

  return (
    <div className="fixed inset-0 z-[200] flex items-center justify-center bg-black/70 p-4" onClick={onClose}>
      <div
        onClick={(e) => e.stopPropagation()}
        className="max-h-[80vh] w-full max-w-lg overflow-y-auto rounded-xl border border-white/15 ts-surface p-4 shadow-2xl"
      >
        <div className="mb-3 flex items-center justify-between">
          <div>
            <div className="text-sm font-semibold ts-text">ブロックを作る</div>
            <div className="text-[10px] text-neutral-500">作った種別は / メニューと ⠿ メニューに並びます</div>
          </div>
          <button onClick={onClose} className="rounded-full border border-white/10 p-1.5 text-neutral-400 hover:bg-white/10"><X className="h-3.5 w-3.5" /></button>
        </div>

        {draft.length === 0 && (
          <div className="rounded-lg border border-dashed border-white/15 p-4 text-center text-[11px] text-neutral-500">
            まだありません。下の「追加」から作れます。
          </div>
        )}

        <div className="flex flex-col gap-3">
          {draft.map((d) => (
            <div key={d.id} className="rounded-lg border border-white/10 p-2.5">
              <div className="mb-2 flex items-center gap-2">
                <input
                  value={d.label}
                  onChange={(e) => update(d.id, { label: e.target.value })}
                  placeholder="名前"
                  className="min-w-0 flex-1 rounded border border-white/10 bg-black/25 px-2 py-1 text-xs ts-text outline-none"
                />
                <button
                  onClick={() => setDraft((prev) => prev.filter((x) => x.id !== d.id))}
                  title="この種別を消す"
                  className="shrink-0 rounded p-1 text-neutral-600 hover:text-red-300"
                ><Trash2 className="h-3.5 w-3.5" /></button>
              </div>

              <div className="grid grid-cols-2 gap-2 text-[10px] text-neutral-500">
                <label className="flex items-center gap-1.5">
                  行頭の記号
                  <input
                    value={d.marker || ""}
                    onChange={(e) => update(d.id, { marker: e.target.value.slice(0, 2) })}
                    placeholder="例: ▸"
                    className="min-w-0 flex-1 rounded border border-white/10 bg-black/25 px-1.5 py-1 text-center text-xs ts-text outline-none"
                  />
                </label>
                <label className="flex items-center gap-1.5">
                  記法
                  <input
                    value={d.md || ""}
                    onChange={(e) => update(d.id, { md: e.target.value })}
                    placeholder="例: !! "
                    className="min-w-0 flex-1 rounded border border-white/10 bg-black/25 px-1.5 py-1 text-xs ts-text outline-none"
                  />
                </label>
                <label className="flex items-center gap-1.5">
                  文字サイズ
                  <select
                    value={d.size || ""}
                    onChange={(e) => update(d.id, { size: e.target.value ? Number(e.target.value) : null })}
                    className="min-w-0 flex-1 rounded border border-white/10 bg-black/25 px-1 py-1 text-xs ts-text outline-none"
                  >
                    {sizes.map((v) => <option key={v || "base"} value={v || ""}>{v ? `${v}px` : "既定"}</option>)}
                  </select>
                </label>
                <label className="flex items-center gap-1.5">
                  太さ
                  <select
                    value={d.weight || ""}
                    onChange={(e) => update(d.id, { weight: e.target.value ? Number(e.target.value) : null })}
                    className="min-w-0 flex-1 rounded border border-white/10 bg-black/25 px-1 py-1 text-xs ts-text outline-none"
                  >
                    <option value="">既定</option>
                    <option value="500">やや太い</option>
                    <option value="700">太い</option>
                  </select>
                </label>
                <label className="flex items-center gap-1.5">
                  面
                  <select
                    value={d.panel || "none"}
                    onChange={(e) => update(d.id, { panel: e.target.value })}
                    className="min-w-0 flex-1 rounded border border-white/10 bg-black/25 px-1 py-1 text-xs ts-text outline-none"
                  >
                    {Object.entries(BLOCK_PANELS).map(([k, v]) => <option key={k} value={k}>{v.label}</option>)}
                  </select>
                </label>
                <label className="flex items-center gap-1.5">
                  チェック
                  <input
                    type="checkbox"
                    checked={!!d.checkbox}
                    onChange={(e) => update(d.id, { checkbox: e.target.checked })}
                    className="h-3.5 w-3.5"
                  />
                </label>
              </div>

              <div className="mt-2 flex flex-wrap items-center gap-1.5">
                <span className="text-[10px] text-neutral-500">文字色</span>
                {TASK_TEXT_COLORS.map((c) => (
                  <button
                    key={c.key || "default"}
                    onClick={() => update(d.id, { color: c.key })}
                    title={c.label}
                    className={classNames(
                      "h-4 w-4 rounded-full border transition",
                      (d.color || "") === c.key ? "border-white ring-1 ring-white/60" : "border-white/20 hover:border-white/50",
                    )}
                    style={c.key ? { backgroundColor: c.key } : undefined}
                  >{!c.key && <span className="text-[8px] leading-none text-neutral-400">×</span>}</button>
                ))}
              </div>

              {/* 作りながら見た目を確かめられるように */}
              <div className="mt-2 rounded border border-white/5 bg-black/20 p-2">
                <div className="mb-1 text-[9px] text-neutral-600">見え方</div>
                <div className={classNames("flex items-start gap-1.5", BLOCK_PANELS[d.panel || "none"]?.cls)}>
                  {d.checkbox && <Circle className="mt-1 h-3 w-3 shrink-0 text-neutral-600" />}
                  {d.marker && <span className="mt-0.5 shrink-0 text-[11px] leading-none">{d.marker}</span>}
                  <span style={{ fontSize: d.size || 14, fontWeight: d.weight || undefined, color: d.color || undefined }}>
                    {d.label || "サンプル"}
                  </span>
                </div>
              </div>
            </div>
          ))}
        </div>

        <div className="mt-3 flex items-center gap-2">
          <button onClick={add} className="flex items-center gap-1 rounded border border-white/10 px-2.5 py-1.5 text-xs text-neutral-300 hover:bg-white/[0.07]">
            <Plus className="h-3 w-3" /> 追加
          </button>
          <div className="flex-1" />
          <button onClick={onClose} className="rounded px-2.5 py-1.5 text-xs text-neutral-500 hover:text-neutral-300">やめる</button>
          <button
            onClick={() => { onSave(draft); onClose(); }}
            className="rounded bg-white px-3 py-1.5 text-xs font-medium text-neutral-950"
          >保存</button>
        </div>
      </div>
    </div>
  );
}

// ページ本文の1ブロック。Notion の本文行に合わせて、列ビューより少し大きめ。
const CODE_LANGS = ["js", "ts", "jsx", "tsx", "html", "css", "json", "sql", "python", "bash", "md", "yaml"];

const HEADING_DEPTH = { heading1: 0, heading2: 1, heading3: 2 };

// 日付ブロック。7days の1日ぶんを、そのままブロックとして置けるようにしたもの。
// 中身は 7days と同じ実体なので、どちらで触っても同じところが変わる。
function DayBlock({ task, upsertTask, deps }) {
  const { tasks, projectRules, childrenOf, toggleDone, removeTask, categoryTone,
    setSelectedTaskId, selectedTaskId, setSelectedProject, addTask } = deps || {};
  const [draft, setDraft] = useState("");

  const dateKey = task.dayDate || toDateKey(new Date());
  const date = useMemo(() => {
    const [y, m, d] = dateKey.split("-").map(Number);
    return new Date(y, (m || 1) - 1, d || 1);
  }, [dateKey]);
  const todayK = toDateKey(new Date());
  const dow = date.getDay();               // 0=日
  const labelIndex = (dow + 6) % 7;        // DAY_LABELS は月はじまり

  const shown = useMemo(
    () => rootTasksForDay({ tasks: tasks || [], projectRules: projectRules || {}, dateKey, date, todayKey: todayK }),
    [tasks, projectRules, dateKey, date, todayK],
  );

  function shiftDay(n) {
    const next = new Date(date);
    next.setDate(next.getDate() + n);
    upsertTask?.({ id: task.id, dayDate: toDateKey(next) });
  }

  return (
    <div className="min-w-0">
      {/* どの日を見ているかを変えられる。既定は作った日。 */}
      <div className="mb-0.5 flex items-center gap-1 text-[10px] text-neutral-600">
        <button onClick={(e) => { e.stopPropagation(); shiftDay(-1); }} title="前の日" className="rounded px-1 py-0.5 transition hover:bg-white/10 hover:text-neutral-200">‹</button>
        <button onClick={(e) => { e.stopPropagation(); upsertTask?.({ id: task.id, dayDate: todayK }); }} title="今日にする" className="rounded px-1 py-0.5 transition hover:bg-white/10 hover:text-neutral-200">今日</button>
        <button onClick={(e) => { e.stopPropagation(); shiftDay(1); }} title="次の日" className="rounded px-1 py-0.5 transition hover:bg-white/10 hover:text-neutral-200">›</button>
      </div>
      <DayColumn
        zoneKey={`block-${task.id}`}
        dateKey={dateKey}
        label={DAY_LABELS[labelIndex]}
        date={date}
        isToday={dateKey === todayK}
        isSat={dow === 6}
        isSun={dow === 0}
        stacked
        tasks={shown}
        allTasks={tasks || []}
        childrenOf={childrenOf}
        newTitle={draft}
        setNewTitle={setDraft}
        onAdd={(title) => {
          const clean = (title ?? draft).trim();
          if (!clean) return;
          addTask?.({ title: clean, category: "", project: "", plain: true, scheduledDate: dateKey, silent: true });
          setDraft("");
        }}
        toggleDone={toggleDone}
        upsertTask={upsertTask}
        removeTask={removeTask}
        categoryTone={categoryTone}
        setSelectedTaskId={setSelectedTaskId}
        selectedTaskId={selectedTaskId}
        projectRules={projectRules}
        flatView
        setSelectedProject={setSelectedProject}
        addTask={addTask}
      />
    </div>
  );
}

// 目次。本文の見出しを拾って並べ、押すとそこへ飛ぶ。
function TableOfContents({ blocks }) {
  const heads = (blocks || []).filter((t) => HEADING_DEPTH[t.blockType] !== undefined && t.title.trim());
  if (!heads.length) {
    return <div className="px-1 py-1 text-[11.5px] text-neutral-600">目次。見出しを作るとここに並ぶ。</div>;
  }
  return (
    <div data-toc className="py-0.5">
      {heads.map((h) => (
        <button
          key={h.id}
          onClick={(e) => {
            e.stopPropagation();
            const el = document.querySelector(`[data-task-id="${h.id}"]`);
            el?.scrollIntoView({ behavior: "smooth", block: "center" });
          }}
          style={{ paddingLeft: 4 + HEADING_DEPTH[h.blockType] * 14 }}
          className="block w-full truncate rounded py-[3px] pr-1 text-left text-[12.5px] text-neutral-400 underline decoration-transparent underline-offset-2 transition hover:bg-white/[0.05] hover:text-neutral-100 hover:decoration-current"
        >
          {h.title}
        </button>
      ))}
    </div>
  );
}

function StockBlock({ task, upsertTask, deps }) {
  const { stockViews, stockRootsByView, childrenOf, categoryTone, toggleDone, removeTask,
    setSelectedTaskId, selectedTaskId, updateStockView } = deps || {};
  const views = stockViews || [];
  const view = views.find((v) => v.id === task.viewId) || views[0];
  if (!view) return <div className="px-1 py-1 text-[11.5px] text-neutral-600">STOCK がありません。</div>;

  return (
    <div className="min-w-0">
      {/* どのビューを見ているか。STOCK が何本かあるときだけ選ばせる。 */}
      {views.length > 1 && (
        <div className="mb-0.5 flex flex-wrap items-center gap-1">
          {views.map((v) => (
            <button
              key={v.id}
              onClick={(e) => { e.stopPropagation(); upsertTask?.({ id: task.id, viewId: v.id }); }}
              className={classNames(
                "rounded px-1 py-0.5 text-[9px] transition",
                v.id === view.id ? "ts-text" : "text-neutral-600 hover:text-neutral-300",
              )}
              style={v.id === view.id ? { color: v.color } : undefined}
            >
              {v.name}
            </button>
          ))}
        </div>
      )}
      <StockColumn
        zoneKey={`block-${task.id}`}
        view={view}
        tasks={stockRootsByView?.get(view.id) || []}
        childrenOf={childrenOf}
        categoryTone={categoryTone}
        toggleDone={toggleDone}
        upsertTask={upsertTask}
        removeTask={removeTask}
        selectedTaskId={selectedTaskId}
        setSelectedTaskId={setSelectedTaskId}
        selectMode={false}
        onUnstock={(id) => upsertTask?.({ id, stock: false, stockViewId: null })}
        onUpdateView={(patch) => updateStockView?.(view.id, patch)}
        onRemoveView={() => {}}
        canRemove={false}
      />
    </div>
  );
}

function PageBlock({ task, depth, childrenOf, listNumber, upsertTask, removeTask, toggleDone, setSelectedTaskId, siblings, idx, ops, collapsedSet, onToggleCollapse, dayDeps }) {
  const children = childrenOf?.(task.id) || [];
  // トグルは閉じている間、子を隠す
  const isCollapsed = task.blockType === "toggle" && collapsedSet?.has(task.id);
  return (
    // 字下げの幅。⠿ の余白（26px）とは別に付くので、24px だと寄りすぎる。
    <div style={depth > 0 ? { marginLeft: depth * 16 } : undefined}>
      <TaskBlock
        task={task}
        listNumber={listNumber}
        dragId={`page-${task.id}`}
        dragData={{ type: "task", id: task.id }}
        dropId={`page-drop-${task.id}`}
        // ページ内の並べ替えはプロジェクト移動とは別の意味なので型を分ける
        dropData={{ type: "page-block", id: task.id }}
        upsertTask={upsertTask}
        removeTask={removeTask}
        setSelectedTaskId={setSelectedTaskId}
        notionMode
        collapsed={isCollapsed}
        bodySlot={
          task.blockType === "toc" ? () => <TableOfContents blocks={siblings} />
          : task.blockType === "day" ? () => <DayBlock task={task} upsertTask={upsertTask} deps={dayDeps} />
          : undefined
        }
        onToggleCollapse={onToggleCollapse}
        onEnterBlock={(t, before, after) => ops.enterBlock(t, before, after)}
        onMergeBack={(t, draft) => ops.mergeBack(t, draft, siblings, idx)}
        onMergeForward={(t, draft) => ops.mergeForward(t, draft, siblings, idx)}
        onIndentSelection={(ids, dir) => ops.indentSelection(ids, dir)}
        onMoveBlock={(t, dir, title) => ops.moveBlock(t, dir, siblings, idx, title)}
        onDuplicate={(t, title) => ops.duplicate(t, title)}
        onDuplicateBlock={(t) => ops.duplicate(t)}
        onTab={(e, { draft, keepEditing }) => {
          // 確定と親子変更を1回で書く。別々だと、後の書き込みが確定前の
          // 状態を元にしてタイトルを巻き戻す。
          const title = normalizeBlockText(draft);
          if (e.shiftKey) ops.outdent(task, title);
          else if (idx > 0) upsertTask({ id: task.id, title, parentId: siblings[idx - 1].id });
          else upsertTask({ id: task.id, title });
          // 親が変わると行が作り直されるので、同じ行を書ける状態で開き直す
          keepEditing?.();
        }}
        rowClassName={(b) => classNames(
          "rounded px-1 py-[3px] transition hover:bg-white/[0.035]",
          b.focusRingClass,
          b.isSelected && "bg-accent-500/[0.12] ring-1 ring-inset ring-accent-400/40",
          b.isDragging && "opacity-30",
          // 入る場所を線で出す。上下なら並べ替え、左右ならそこに列ができる。
          b.dropHint && "relative",
          b.dropHint === "left" && "[box-shadow:inset_3px_0_0_rgb(96,165,250)]",
          b.dropHint === "right" && "[box-shadow:inset_-3px_0_0_rgb(96,165,250)]",
          // 中に入る合図は、字下げの位置に縦線を出す
          b.dropHint === "inside" && "[box-shadow:inset_16px_0_0_-13px_var(--ts-accent)] bg-accent-400/[0.07]",
        )}
        // 字の大きさと行間は 7days の行にそろえる。大きさは「字の大きさ」設定の .ts-block-text が決める。
        // text-[12.5px] は設定側で !important が付き、見出しの類が持つ大きさまで潰すので使わない
        // （length: と書くと同じ 12.5px でも別の名前になり、潰されない）。
        textareaClassName={() => "ts-block-text w-full resize-none overflow-hidden bg-transparent text-[length:12.5px] leading-[1.35] ts-text outline-none"}
        titleClassName={(b) => classNames(
          "ts-block-text min-w-0 flex-1 break-words [overflow-wrap:anywhere] text-[length:12.5px] leading-[1.35] ts-text",
          "cursor-text",
          task.status === "完了" && "line-through opacity-40",
        )}
        leading={() => (
          <button
            onClick={(e) => { e.stopPropagation(); toggleDone(task); }}
            className={classNames("mt-0.5 shrink-0 transition", task.status === "完了" ? "text-accent-400" : "text-neutral-600 hover:text-neutral-300")}
          >
            {task.status === "完了" ? <CheckCircle2 className="h-3 w-3" /> : <Circle className="h-3 w-3" />}
          </button>
        )}
      />
      {/* 開いたのに何も無いと、壊れたのか空なのか分からない（Notion も断り書きを出す） */}
      {!isCollapsed && task.blockType === "toggle" && children.length === 0 && (
        <div className="pl-7 text-[11.5px] text-neutral-600">空のトグル。クリックして中身を書く。</div>
      )}
      {!isCollapsed && children.map((child, i) => (
        <PageBlock
          key={child.id}
          task={child}
          depth={depth + 1}
          idx={i}
          siblings={children}
          listNumber={numberedIndex(children, i)}
          childrenOf={childrenOf}
          upsertTask={upsertTask}
          removeTask={removeTask}
          toggleDone={toggleDone}
          setSelectedTaskId={setSelectedTaskId}
          ops={ops}
          collapsedSet={collapsedSet}
          onToggleCollapse={onToggleCollapse}
        />
      ))}
    </div>
  );
}

// ドキュメント型のページ。左にページ一覧、右に本文。
// 本文は同じ TaskBlock なので、種別もコマンドもそのまま使える。
// ダッシュボードのひな形。上段に曜日、下段にプロジェクト。
// 中身は書き換える前提の例なので、構造だけ合っていればいい。


// ブロック本文。ページでも 7days の下でも同じものを使う。
// pageId で持ち主が決まるだけで、中の操作感は Notion のページと同じ。
function BlockArea({
  pageId, tasks, upsertTask, removeTask, toggleDone, setSelectedTaskId, childrenOf,
  addTask, mapTasks, onReorder, onPlacePj, onMergeBlocks, onOutdentBlocks, placeholder = "クリックして書き始める。/ でコマンド。",
  tailClass = "mt-1 min-h-[40vh] cursor-text pt-2 text-[13px] text-neutral-700",
  // 日付ブロックが 7days と同じ実体を触るのに要るもの
  dayDeps,
}) {
  const { markForEdit } = useBlockEdit();
  // トグルの開閉は画面共通の持ちもの（App 側）から借りる
  const { foldedIds: collapsed, toggleFold: toggleCollapse } = useToggleFold();

  const blocks = useMemo(() => {
    const order = new Map(tasks.map((t, i) => [t.id, i]));
    return tasks
      .filter((t) => t.pageId === pageId && !t.archived && !t.parentId)
      .sort((a, b) => (order.get(a.id) ?? 0) - (order.get(b.id) ?? 0));
  }, [tasks, pageId]);

  // 本文を「行 → 列 → ブロック」に組み直す。
  // rowKey を持たないブロックは、それ単独で1行（＝いままで通りの縦並び）。
  const rows = useMemo(() => {
    // 同じ rowKey は、配列の上で離れていてもひとつの行に束ねる。
    // 並べ替えで間に別のブロックが入っても段組みが割れないように。
    const out = [];
    const byKey = new Map();
    for (const b of blocks) {
      if (!b.rowKey) { out.push({ key: b.id, single: true, cols: [[b]] }); continue; }
      let current = byKey.get(b.rowKey);
      if (!current) {
        current = { key: b.rowKey, single: false, byCol: new Map() };
        byKey.set(b.rowKey, current);
        out.push(current);
      }
      const c = b.col ?? 0;
      if (!current.byCol.has(c)) current.byCol.set(c, []);
      current.byCol.get(c).push(b);
    }
    // 列は番号順に並べる。番号は飛んでいることがあるので、位置そのものも覚えておく。
    for (const r of out) {
      if (r.single) continue;
      const entries = [...r.byCol.entries()].sort((a, b) => a[0] - b[0]);
      r.colNums = entries.map(([n]) => n);
      // 列の見出しは「列ブロック」。並びが入れ替わっても見出しは先頭に置く。
      // ここを配列の先頭任せにしていたため、並びが変わると別のブロックが
      // 見出しの帯になってしまっていた。
      r.cols = entries.map(([, v]) => {
        const head = v.findIndex((b) => b.blockType === "column");
        return head <= 0 ? v : [v[head], ...v.filter((_, i) => i !== head)];
      });
    }
    return out;
  }, [blocks]);

  // Notion のブロック操作。並びは tasks の配列順なので、入れ替えもそこを動かす。
  const ops = useMemo(() => ({
    // Enter: カーソルのところで割って、後ろ半分を下のブロックに送る（Notion と同じ）。
    // 末尾なら after が空なので、これまで通り空のブロックが増えるだけ。
    enterBlock: (task, before, after = "") => {
      const kind = task.blockType || "task";
      // 割った前半を先に確定する。commit と別々に書くと、後の書き込みが
      // 確定前の状態を元にして前半を巻き戻す。
      upsertTask({ id: task.id, title: normalizeBlockText(before ?? task.title) });
      const created = addTask({
        title: after,
        blockText: true,
        allowEmpty: true,
        plain: true,
        pageId: task.pageId,
        parentId: task.parentId || null,
        // 見出しの類と列の頭は、改行したら中身（ふつうのテキスト）になる
        blockType: kind === "heading1" || kind === "heading2" || kind === "heading3"
          || kind === "callout" || kind === "quote" || kind === "column" ? "text" : kind,
        afterId: task.id,
        silent: true,
        // 段組みの中で改行したら、同じ列に留まる。
        // ここを落とすと行から外れ、段組みが割れる。
        rowKey: task.rowKey || null,
        col: task.col ?? 0,
        colWidth: task.colWidth ?? null,
      });
      // 後ろ半分を連れていったときは、その中身のまま開く
      if (created) markForEdit?.(created.id, !!after);
    },
    // 行頭 Backspace: 前のブロックの末尾に文字を足して、自分は消える
    mergeBack: (task, draft, siblings, idx) => {
      const prev = siblings[idx - 1];
      if (!prev) return;
      onMergeBlocks(prev.id, task.id, (prev.title || "") + (draft || ""));
    },
    // 選んだブロックをまとめて字下げ／戻す
    indentSelection: (ids, dir) => {
      const set = new Set(ids);
      const here = tasks.filter((t) => t.pageId === pageId && !t.archived);
      const patch = new Map();
      // 戻すときは、もとの親のすぐ後ろへ動かす（親を外すだけだと、配列の上で
      // 別の箱の見出しの後ろにいた行が、その箱へ飛んでしまう）
      if (dir < 0) {
        onOutdentBlocks?.(ids);
        return;
      }
      for (const t of here) {
        if (!set.has(t.id)) continue;
        // 直前の兄弟の子になる。その兄弟も一緒に選ばれているなら、
        // そちらの移動先に揃える（選んだ塊の中で入れ子にならないように）。
        const sibs = here.filter((x) => (x.parentId ?? null) === (t.parentId ?? null));
        const prev = sibs[sibs.findIndex((x) => x.id === t.id) - 1];
        if (!prev) continue;
        if (set.has(prev.id)) {
          if (patch.has(prev.id)) patch.set(t.id, patch.get(prev.id));
          continue;
        }
        patch.set(t.id, prev.id);
      }
      if (!patch.size) return;
      mapTasks((t) => (patch.has(t.id) ? { ...t, parentId: patch.get(t.id) } : t));
    },
    // Shift+Tab: 書きかけの名前と一緒に、1段だけ戻す
    outdent: (task, title) => {
      if (!task.parentId) {
        if (title !== task.title) upsertTask({ id: task.id, title });
        return;
      }
      onOutdentBlocks?.([task.id], new Map([[task.id, { title }]]));
    },
    // 行末 Delete: 次のブロックを引き上げて繋げる（Backspace の逆）
    mergeForward: (task, draft, siblings, idx) => {
      const next = siblings[idx + 1];
      if (!next) return null;
      const merged = (draft || "") + (next.title || "");
      onMergeBlocks(task.id, next.id, merged);
      return merged;
    },
    // Cmd+D: 同じ内容のブロックを直下に作る
    duplicate: (task, title) => {
      const created = addTask({
        title: title || task.title || "",
        allowEmpty: true,
        plain: true,
        pageId: task.pageId,
        parentId: task.parentId || null,
        blockType: task.blockType || "task",
        afterId: task.id,
        silent: true,
        rowKey: task.rowKey || null,
        col: task.col ?? 0,
        colWidth: task.colWidth ?? null,
      });
      // 複製は編集状態で開かない。開くと空のドラフトが自動保存で
      // 複製した中身を上書きしてしまう（Notion も開かない）。
      return created;
    },
    // Alt+Shift+↑↓: 並びを入れ替える
    moveBlock: (task, dir, siblings, idx, title) => {
      const target = siblings[idx + dir];
      if (!target) return;
      onReorder(task.id, target.id, title);
    },
  }), [addTask, markForEdit, onReorder, onMergeBlocks, onOutdentBlocks, upsertTask, mapTasks, tasks, pageId]);

  // 列をまるごと左右に差し替える。col の値を2つの列のあいだで入れ替えるだけ。
  const swapColumns = useCallback((rowKey, a, b) => {
    mapTasks((t) => {
      if (t.rowKey !== rowKey) return t;
      const c = t.col ?? 0;
      if (c === a) return { ...t, col: b };
      if (c === b) return { ...t, col: a };
      return t;
    });
  }, [mapTasks]);

  // PJ をつかんだ位置へ入れ込む。入れ替えではなく、抜いて差し込む並べ替え。
  // 列の番号は飛んでいることがあるので、実際に使われている番号の並びで考える。

  // 列の取り分を変える。列の全ブロックに同じ値を書く。
  const setColumnWidth = useCallback((rowKey, col, width) => {
    const w = Math.max(0.3, Math.min(4, width));
    mapTasks((t) => (t.rowKey === rowKey && (t.col ?? 0) === col ? { ...t, colWidth: w } : t));
  }, [mapTasks]);

  // PJ の箱をつかんで入れ替える。中のブロックのドラッグとは別物なので、
  // 帯のつまみだけで動かす（dnd-kit は中のブロック用に使っている）。
  const [pjDrag, setPjDrag] = useState(null);
  const [pjOver, setPjOver] = useState(null); // { col, after }
  const pjRow = useRef(null), pjBox = useRef(null);
  function startPjDrag(rowKey, colNum, headId, e) {
    e.stopPropagation?.();
    pjRow.current = rowKey;
    pjBox.current = headId;
    setPjDrag(colNum);
    setPjOver(null);
    // 重ねている列と、その左右どちら側に入るか。真ん中より右なら後ろに差し込む。
    const spotAt = (ev) => {
      const at = document.elementFromPoint(ev.clientX, ev.clientY);
      const rowEl = at?.closest("[data-row-key]");
      if (!rowEl) return null;
      const key = rowEl.getAttribute("data-row-key");
      // 横の位置で、どの列のところかを決める。
      // 列より下の余白も、その列のうち（画像の「PRIVATE の下の空き」がここ）。
      const columns = [...rowEl.querySelectorAll("[data-col-index]")]
        .map((el) => ({ n: Number(el.getAttribute("data-col-index")), r: el.getBoundingClientRect() }))
        .filter((c) => !Number.isNaN(c.n));
      const hit = columns.find((c) => ev.clientX >= c.r.left && ev.clientX <= c.r.right)
        // 列と列のあいだに落ちたときは、近いほうの列として扱う
        || columns.reduce((best, c) => {
          const gap = Math.min(Math.abs(ev.clientX - c.r.left), Math.abs(ev.clientX - c.r.right));
          return !best || gap < best.gap ? { ...c, gap } : best;
        }, null);
      if (!hit) return null;
      const same = key === rowKey && hit.n === colNum;
      // その列より下、または列の下のほう → その列に積む
      if (!same && (ev.clientY > hit.r.bottom || ev.clientY > hit.r.top + hit.r.height * 0.72)) {
        return { kind: "stack", rowKey: key, col: hit.n };
      }
      return { kind: "into", rowKey: key, col: hit.n, after: ev.clientX > hit.r.left + hit.r.width / 2 };
    };
    const move = (ev) => setPjOver(spotAt(ev));
    const up = (ev) => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
      const spot = spotAt(ev);
      if (spot) onPlacePj?.(pjRow.current, colNum, spot, pjBox.current);
      setPjDrag(null);
      setPjOver(null);
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
    e.preventDefault();
  }

  function addBlockAtEnd() {
    const last = blocks[blocks.length - 1];
    if (last && !last.title.trim()) return; // 末尾が空なら増やさない

    const created = addTask({ title: "", allowEmpty: true, plain: true, pageId, silent: true, afterId: last?.id });
    if (created) markForEdit?.(created.id);
  }

  return (
    <>
      <div data-block-area className="flex flex-col">
        {rows.map((row) => (
          <div
            key={row.key}
            data-row-key={row.single ? undefined : row.key}
            // 段組みは広い画面だけ。狭い画面では縦に積む。
            // PJ は横に並べ、入りきらなくなったら下の段へ回す。
            className={classNames(
              row.single ? undefined : "group/row flex flex-col gap-x-5 gap-y-3 sm:flex-row sm:flex-wrap sm:items-start",
            )}
          >
            {row.cols.map((colBlocks, ci) => {
              const colNum = row.single ? 0 : row.colNums[ci];
              const width = colBlocks.find((b) => b.colWidth)?.colWidth || 1;
              // 先頭が「枠つき」の列は、STOCK ビューのような囲みで描く。
              // 先頭の行が見出しの帯、その下が中身になる。
              // 枠は列のどれかが持っていれば立てる。先頭に何か入っただけで
              // 枠が消えると、列を作り直したように見えてしまう。
              const framed = !row.single && colBlocks.some((x) => x.blockType === "column" || x.style?.framed);
              // 列の中に箱がいくつも積めるよう、見出しのところで区切る。
              // 先頭の見出しより前にあるものは、枠を付けずそのまま置く。
              const boxes = [];
              for (const b of colBlocks) {
                const head = b.blockType === "column" || b.style?.framed;
                if (head || !boxes.length) boxes.push({ head: head ? b : null, items: [] });
                boxes[boxes.length - 1].items.push(b);
              }
              return (
                <div
                  key={ci}
                  data-col-index={colNum}
                  className={classNames(
                    "min-w-0",
                    pjDrag != null && pjOver?.kind === "into" && pjOver?.col === colNum && "relative",
                    pjDrag != null && pjOver?.kind === "into" && pjOver?.col === colNum && (pjOver.after
                      ? "shadow-[inset_-3px_0_0_0_rgb(56_189_248)]"
                      : "shadow-[inset_3px_0_0_0_rgb(56_189_248)]"),
                    pjDrag === colNum && "opacity-50",
                    framed && "relative flex flex-col gap-3",
                    // 列の下（余白もふくむ）へ落とすと、その列の末尾へ積む
                    pjDrag != null && pjOver?.kind === "stack" && pjOver.col === colNum && pjOver.rowKey === row.key
                      && "relative rounded-lg shadow-[0_3px_0_0_rgb(56_189_248)]",
                  )}
                  // flexBasis を 0 にすると何本でも1段に詰め込んでしまう。
                  // 目安の幅を持たせて、入らないぶんは折り返させる。
                  style={row.single ? undefined : {
                    flexGrow: width, flexBasis: `${PJ_BASIS * width}px`, flexShrink: 1, minWidth: PJ_MIN,
                  }}
                >
                  {boxes.map((box, bi) => (
                    <div
                      key={box.head?.id || `loose-${bi}`}
                      data-col-box={box.head?.id || undefined}
                      // 見出しの帯からそのまま掴める。少し動かしてから始めるので、
                      // 押しただけのときは、これまで通り名前を直せる。
                      // 捕まえる側で受ける。ブロックのドラッグや範囲選択より先に
                      // 止めておかないと、掴んだ瞬間に両方が走ってしまう。
                      onPointerDownCapture={box.head && !row.single ? (event) => {
                        if (event.button !== 0 || !event.isPrimary) return;
                        const band = event.currentTarget.firstElementChild;
                        if (!band?.contains(event.target)) return;
                        if (event.target.closest("button, textarea, input, [data-pj-grab], [data-block-grip]")) return;
                        // ここから先は PJ の箱の操作。ほかのドラッグには渡さない。
                        event.stopPropagation();
                        const from = { x: event.clientX, y: event.clientY };
                        const started = event;
                        const move = (ev) => {
                          if (Math.hypot(ev.clientX - from.x, ev.clientY - from.y) < 6) return;
                          stop();
                          startPjDrag(row.key, colNum, box.head.id, started);
                        };
                        const stop = () => {
                          window.removeEventListener("pointermove", move);
                          window.removeEventListener("pointerup", stop);
                        };
                        window.addEventListener("pointermove", move);
                        window.addEventListener("pointerup", stop);
                      } : undefined}
                      className={classNames(
                        "min-w-0",
                        box.head && "relative rounded-lg border border-white/10 bg-white/[0.02] [&>*:first-child]:rounded-t-lg [&>*:first-child]:border-b [&>*:first-child]:border-white/10 [&>*:first-child]:bg-white/[0.03] [&>*:first-child]:px-2 [&>*:first-child]:py-1.5 [&>*:first-child]:cursor-grab",
                      )}
                    >
                      {box.items.map((task) => (
                        <PageBlock
                          key={task.id}
                          task={task}
                          depth={0}
                          idx={blocks.indexOf(task)}
                          siblings={blocks}
                          // 単独行は1ブロックずつ別の行なので、そこで数えると常に 1. になる。
                          // 段組みの中だけ列で数え、それ以外は本文全体の並びで数える。
                          listNumber={row.single
                            ? numberedIndex(blocks, blocks.indexOf(task))
                            : numberedIndex(colBlocks, colBlocks.indexOf(task))}
                          childrenOf={childrenOf}
                          upsertTask={upsertTask}
                          removeTask={removeTask}
                          toggleDone={toggleDone}
                          setSelectedTaskId={setSelectedTaskId}
                          ops={ops}
                          collapsedSet={collapsed}
                          onToggleCollapse={toggleCollapse}
                          dayDeps={dayDeps}
                        />
                      ))}
                      {box.head && !row.single && (
                        <ColumnBar
                          floating
                          first={ci === 0}
                          last={ci === row.cols.length - 1}
                          width={width}
                          onMove={(dir) => swapColumns(row.key, colNum, row.colNums[ci + dir])}
                          onWidth={(w) => setColumnWidth(row.key, colNum, w)}
                          onGrab={(e) => startPjDrag(row.key, colNum, box.head.id, e)}
                        />
                      )}
                      {box.head && (
                        <span
                          data-col-count
                          className="pointer-events-none absolute right-2 top-1.5 z-10 text-[10px] text-neutral-500 transition group-hover/row:opacity-0"
                        >
                          {countInColumn(box.items, childrenOf)}
                        </span>
                      )}
                    </div>
                  ))}
                  {/* 見出しの無い列（PJ の箱でない段組み）は、列ごとに操作を置く。
                      箱がある列は、箱それぞれが自分の操作列を持っている。 */}
                  {!row.single && !boxes.some((b) => b.head) && (
                    <ColumnBar
                      first={ci === 0}
                      last={ci === row.cols.length - 1}
                      width={width}
                      onMove={(dir) => swapColumns(row.key, colNum, row.colNums[ci + dir])}
                      onWidth={(w) => setColumnWidth(row.key, colNum, w)}
                      onGrab={(e) => startPjDrag(row.key, colNum, null, e)}
                    />
                  )}
                </div>
              );
            })}
          </div>
        ))}
      </div>

      {/* 本文の下の空き。クリックで末尾にブロックを足す（Notion と同じ）。
          ここは 7days からブロックを引っぱってくる受け皿でもある。 */}
      <BlockTailZone pageId={pageId} onClick={addBlockAtEnd} className={tailClass}>
        {blocks.length === 0 && placeholder}
      </BlockTailZone>
    </>
  );
}

// 本文の末尾の空き。落とすとそのページの末尾に移る。
function BlockTailZone({ pageId, onClick, className, children }) {
  const { setNodeRef, isOver } = useDroppable({ id: `page-zone-${pageId}`, data: { type: "page-zone", pageId } });
  return (
    <div
      ref={setNodeRef}
      data-block-tail
      onClick={onClick}
      className={classNames(className, isOver && "rounded bg-accent-400/[0.07] ring-1 ring-inset ring-accent-400/30")}
    >
      {children}
    </div>
  );
}

// 列の頭に出る操作帯。ふだんは見えず、行にさわると現れる。
// 列の中にあるものの数（ぶら下がっている子も数える）
function countInColumn(colBlocks, childrenOf) {
  const walk = (id) => {
    const kids = childrenOf?.(id) || [];
    return kids.length + kids.reduce((n, k) => n + walk(k.id), 0);
  };
  // 先頭の行は見出しなので数に入れない
  return colBlocks.slice(1).length + colBlocks.reduce((n, b) => n + walk(b.id), 0);
}

function ColumnBar({ first, last, width, onMove, onWidth, onGrab, floating = false }) {
  const drag = useRef(null);

  function onPointerDown(e) {
    if (e.button !== 0) return;
    const row = e.currentTarget.closest("[data-col]")?.parentElement;
    drag.current = { id: e.pointerId, x: e.clientX, w: width, span: row?.getBoundingClientRect().width || 600 };
    e.currentTarget.setPointerCapture(e.pointerId);
    e.preventDefault();
  }
  function onPointerMove(e) {
    const d = drag.current;
    if (!d || d.id !== e.pointerId) return;
    // 行全体の幅に対する割合で動かす。取り分はおおよそ 0.1 刻みにまるめる。
    const delta = ((e.clientX - d.x) / d.span) * 4;
    onWidth(Math.round((d.w + delta) * 10) / 10);
  }
  function onPointerUp() { drag.current = null; }

  return (
    <div
      data-col
      className={classNames(
        // ふだんから薄く見せる（ホバーでしか出ないと、掴めることに気づけない）
        "flex h-5 items-center gap-0.5 opacity-50 transition group-hover/row:opacity-100",
        // 枠つきの列では帯の中に重ねる。行を1本増やすと見出しが浮いてしまう。
        floating && "absolute right-1.5 top-1 z-20",
      )}
    >
      <button
        disabled={first}
        onClick={() => onMove(-1)}
        title="この列を左へ"
        className="rounded p-0.5 text-neutral-600 transition hover:bg-white/10 hover:text-neutral-200 disabled:invisible"
      >
        <ChevronLeft className="h-3 w-3" />
      </button>
      <button
        disabled={last}
        onClick={() => onMove(1)}
        title="この列を右へ"
        className="rounded p-0.5 text-neutral-600 transition hover:bg-white/10 hover:text-neutral-200 disabled:invisible"
      >
        <ChevronRight className="h-3 w-3" />
      </button>
      {onGrab && (
        <span
          data-pj-grab
          onPointerDown={onGrab}
          title="ドラッグで動かす（見出しの帯からも掴めます）"
          className="flex h-5 w-5 cursor-grab select-none items-center justify-center rounded text-[13px] leading-none text-neutral-400 transition hover:bg-white/10 hover:text-neutral-100"
        >
          ⠿
        </span>
      )}
      <span
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerUp}
        onDoubleClick={() => onWidth(1)}
        title="ドラッグで幅を変える／ダブルクリックで戻す"
        className="ml-auto cursor-col-resize select-none px-1 text-[9px] leading-none text-neutral-700 transition hover:text-neutral-300"
      >
        {width === 1 ? "⇔" : `⇔ ${width}`}
      </span>
    </div>
  );
}



// ブロック左端の操作列（Notion の + と ⠿）。ホバーで出る。
// 場所は常に確保しておく。出入りで幅が変わると行がガタつくため。
function BlockGutter({ block, compact, task, onDuplicate }) {
  const slashCtx = useSlash();
  const { types } = useBlockTypes();
  // 種別が持っている既定の大きさ・太さ。ブロックごとの指定が無いときの土台。
  const cfgOfType = types[blockTypeOf(task, types)] || {};
  // 大きさを持たない種別（タスク・テキスト・トグルなど）は、本文の既定＝7days の行と同じ 12.5px
  const cfgSize = cfgOfType.size ?? 12.5;
  const cfgWeight = cfgOfType.weight ?? 400;
  const [menu, setMenu] = useState(false);
  const grabbed = useRef(false);

  // ⠿ はドラッグの掴みどころ。動かさずに離したらメニューを出す（Notion と同じ）。
  // 外側を触ったら閉じる。capture で拾うので、メニュー自身の中かどうかは
  // 要素の包含で見る（target 側の stopPropagation では止められない）。
  const menuRef = useRef(null);
  useEffect(() => {
    if (!menu) return;
    function close(e) {
      if (menuRef.current?.contains(e.target)) return;
      setMenu(false);
    }
    function onEsc(e) {
      if (e.key !== "Escape") return;
      // 選択解除まで走らせない。閉じるのはメニューだけ。
      e.stopPropagation();
      e.preventDefault();
      setMenu(false);
    }
    window.addEventListener("pointerdown", close, { capture: true });
    window.addEventListener("keydown", onEsc, { capture: true });
    return () => {
      window.removeEventListener("pointerdown", close, { capture: true });
      window.removeEventListener("keydown", onEsc, { capture: true });
    };
  }, [menu]);

  // 色は一覧の末尾に文字で並べても見つからないので、見本の丸を上に出す。
  // 見出しの色を変えるのが、いちばんよく使う操作なので。
  const groups = useMemo(() => {
    const by = new Map();
    for (const cmd of allSlashCommands(types)) {
      const g = cmd.group || "その他";
      if (cmd.key.startsWith("color-")) continue;
      if (!by.has(g)) by.set(g, []);
      by.get(g).push(cmd);
    }
    return [...by.entries()];
  }, [types]);

  const colorCommands = useMemo(
    () => allSlashCommands(types).filter((c) => c.key.startsWith("color-")),
    [types],
  );

  // 決め打ちの7色だけだと足りないので、好きな色も選べるようにする。
  // 使った色は見本として残しておく（毎回つまみ直さなくていいように）。
  const [recentColors, setRecentColors] = useState(readRecentColors);
  const current = task.style?.color || "";

  // 見本や色コードは「これ」と決めた1回なので、そのまま控える
  function pickColor(color) {
    slashCtx.setStyle(task, { color });
    setRecentColors(rememberColor(color));
  }

  // 端末の色みほんは、つまみを動かしているあいだずっと通知してくる。
  // 素直に受けると通った色を全部控えて取り消し履歴も埋まるので、
  // 見た目だけ先に追いかけ、控えるのは手が止まってから。
  const colorTimers = useRef({ apply: null, keep: null });
  useEffect(() => () => {
    clearTimeout(colorTimers.current.apply);
    clearTimeout(colorTimers.current.keep);
  }, []);
  function dragColor(color) {
    const t = colorTimers.current;
    clearTimeout(t.apply);
    clearTimeout(t.keep);
    t.apply = setTimeout(() => slashCtx.setStyle(task, { color }), 120);
    t.keep = setTimeout(() => setRecentColors(rememberColor(color)), 700);
  }

  return (
    <div className={classNames("relative flex shrink-0 items-center self-start pt-0.5", compact ? "w-[14px]" : "w-[26px]")}>
      {/* 薄く出すのはアイコンだけ。メニューまで透けると下の文字と重なって読めない。 */}
      <div
        className={classNames(
          "ts-gutter flex items-center transition group-hover/block:opacity-60 focus-within:opacity-60",
          menu ? "opacity-60" : "opacity-0",
        )}
      >
      {!compact && (
        <button
          onClick={(e) => { e.stopPropagation(); block.addBelow(); }}
          title="下にブロックを追加"
          className="rounded p-px text-neutral-400 hover:bg-white/10 hover:text-neutral-100"
        >
          <Plus className="h-3 w-3" />
        </button>
      )}
      <span
        onPointerDown={() => { grabbed.current = false; }}
        onPointerMove={() => { grabbed.current = true; }}
        onClick={(e) => {
          e.stopPropagation();
          // ドラッグしたときはメニューを出さない
          if (grabbed.current) return;
          setMenu((v) => !v);
        }}
        data-block-grip
        title={task.blockType === "column" ? "クリックでメニュー（列は動かせません）" : "ドラッグで移動／クリックでメニュー"}
        className={classNames(
          "rounded p-px text-neutral-500 hover:text-neutral-200",
          task.blockType === "column" ? "cursor-pointer" : "cursor-grab",
        )}
      >
        <GripVertical className="h-3 w-3" />
      </span>
      </div>

      {menu && (
        <div
          ref={menuRef}
          data-block-menu
          onClick={(e) => e.stopPropagation()}
          className="absolute left-0 top-full z-[130] mt-1 max-h-72 w-52 overflow-y-auto rounded-lg border border-white/15 ts-surface p-1 shadow-2xl"
        >
          <button
            onMouseDown={(e) => { e.preventDefault(); onDuplicate?.(task); setMenu(false); }}
            className="flex w-full items-center gap-2 rounded px-2 py-1.5 text-left text-[11px] text-neutral-300 transition hover:bg-white/[0.07]"
          >
            <Copy className="h-3 w-3 shrink-0" /> 複製
          </button>
          {task.blockType === "column" && (
            <button
              onMouseDown={(e) => {
                e.preventDefault();
                slashCtx.removeColumn(task);
                setMenu(false);
              }}
              className="flex w-full items-center gap-2 rounded px-2 py-1.5 text-left text-[11px] text-red-300 transition hover:bg-white/[0.07]"
            >
              <Trash2 className="h-3 w-3 shrink-0" /> この列を消す（中身は残る）
            </button>
          )}
          <button
            onMouseDown={(e) => {
              e.preventDefault();
              const url = `${location.origin}${location.pathname}#block-${task.id}`;
              try { navigator.clipboard?.writeText?.(url); } catch { /* 不許可 */ }
              setMenu(false);
            }}
            className="flex w-full items-center gap-2 rounded px-2 py-1.5 text-left text-[11px] text-neutral-300 transition hover:bg-white/[0.07]"
          >
            <LinkIcon className="h-3 w-3 shrink-0" /> リンクをコピー
          </button>

          <div className="px-2 pb-0.5 pt-1.5 text-[9px] font-semibold text-neutral-600">字</div>
          <div className="flex items-center gap-1 px-2 pb-1">
            <button
              onMouseDown={(e) => { e.preventDefault(); slashCtx.setStyle(task, { size: stepTextSize(task.style?.size ?? cfgSize, -1) }); }}
              title="小さく"
              className="rounded border border-white/10 px-1.5 py-0.5 text-[11px] text-neutral-400 transition hover:bg-white/10 hover:text-neutral-100"
            >
              −
            </button>
            <span className="min-w-[34px] text-center text-[10px] tabular-nums text-neutral-500">
              {task.style?.size ?? cfgSize}
            </span>
            <button
              onMouseDown={(e) => { e.preventDefault(); slashCtx.setStyle(task, { size: stepTextSize(task.style?.size ?? cfgSize, 1) }); }}
              title="大きく"
              className="rounded border border-white/10 px-1.5 py-0.5 text-[11px] text-neutral-400 transition hover:bg-white/10 hover:text-neutral-100"
            >
              ＋
            </button>
            <span className="mx-0.5 h-3 w-px bg-white/10" />
            {[["ほそ", 400], ["ふつう", 600], ["ふとい", 700]].map(([label, w]) => (
              <button
                key={w}
                onMouseDown={(e) => { e.preventDefault(); slashCtx.setStyle(task, { weight: w, bold: w >= 700 }); }}
                title={`太さ：${label}`}
                className={classNames(
                  "rounded border px-1.5 py-0.5 text-[10px] transition",
                  (task.style?.weight ?? (task.style?.bold ? 700 : cfgWeight)) === w
                    ? "border-white/40 ts-text"
                    : "border-white/10 text-neutral-500 hover:bg-white/10 hover:text-neutral-200",
                )}
                style={{ fontWeight: w }}
              >
                A
              </button>
            ))}
            <button
              onMouseDown={(e) => { e.preventDefault(); slashCtx.setStyle(task, { size: null, weight: null, bold: false }); }}
              title="字の設定を戻す"
              className="ml-auto rounded px-1 py-0.5 text-[9px] text-neutral-600 transition hover:bg-white/10 hover:text-neutral-300"
            >
              戻す
            </button>
          </div>

          <div className="px-2 pb-0.5 pt-1.5 text-[9px] font-semibold text-neutral-600">色</div>
          <div className="flex flex-wrap items-center gap-1 px-2 pb-1">
            {colorCommands.map((cmd) => (
              <button
                key={cmd.key}
                onMouseDown={(e) => { e.preventDefault(); cmd.run({ task, ctx: slashCtx }); setMenu(false); }}
                title={cmd.label}
                className={classNames(
                  "h-4 w-4 rounded-full border transition hover:scale-110",
                  (task.style?.color || "") === (cmd.swatch || "")
                    ? "border-white/70"
                    : "border-white/15 hover:border-white/40",
                )}
                style={cmd.swatch
                  ? { backgroundColor: cmd.swatch }
                  : { backgroundImage: "linear-gradient(135deg, transparent 45%, rgba(255,255,255,.45) 45%, rgba(255,255,255,.45) 55%, transparent 55%)" }}
              />
            ))}

            {/* 自分で選んだ色の控え */}
            {recentColors.map((c) => (
              <button
                key={c}
                onMouseDown={(e) => { e.preventDefault(); pickColor(c); setMenu(false); }}
                title={c}
                className={classNames(
                  "h-4 w-4 rounded-full border transition hover:scale-110",
                  current.toLowerCase() === c.toLowerCase() ? "border-white/70" : "border-white/15 hover:border-white/40",
                )}
                style={{ backgroundColor: c }}
              />
            ))}

            {/* 好きな色。丸を押すと端末の色みほんが開く */}
            <label
              title="好きな色を選ぶ"
              className="relative h-4 w-4 shrink-0 cursor-pointer overflow-hidden rounded-full border border-white/25 transition hover:scale-110"
              style={{ backgroundImage: "conic-gradient(#f87171,#fbbf24,#34d399,#60a5fa,#a78bfa,#f472b6,#f87171)" }}
            >
              <input
                type="color"
                aria-label="好きな色"
                value={isHexColor(current) ? current : "#60a5fa"}
                onChange={(e) => dragColor(e.target.value)}
                onBlur={(e) => pickColor(e.target.value)}
                className="absolute inset-0 cursor-pointer opacity-0"
              />
            </label>
          </div>

          {/* 値で指し示したいとき用。#abc でも abc123 でも受け取る */}
          <div className="px-2 pb-1.5">
            <input
              aria-label="色コード"
              defaultValue={isHexColor(current) ? current : ""}
              placeholder="#60a5fa"
              spellCheck={false}
              onMouseDown={(e) => e.stopPropagation()}
              onKeyDown={(e) => {
                e.stopPropagation();
                if (e.key !== "Enter") return;
                const hex = normalizeHex(e.currentTarget.value);
                if (!hex) return;
                pickColor(hex);
                setMenu(false);
              }}
              className="w-full rounded border border-white/10 bg-black/25 px-1.5 py-1 text-[10px] ts-text outline-none placeholder:text-neutral-600 focus:border-white/25"
            />
          </div>
          {groups.map(([name, cmds]) => (
            <div key={name}>
              <div className="px-2 pb-0.5 pt-1.5 text-[9px] font-semibold text-neutral-600">{name}</div>
              {cmds.map((cmd) => (
                <button
                  key={cmd.key}
                  onMouseDown={(e) => { e.preventDefault(); cmd.run({ task, ctx: slashCtx }); setMenu(false); }}
                  className={classNames(
                    "flex w-full items-center gap-2 rounded px-2 py-1.5 text-left text-[11px] transition hover:bg-white/[0.07]",
                    cmd.danger ? "text-red-300" : "text-neutral-300",
                  )}
                >
                  {cmd.swatch
                    ? <span className="h-2.5 w-2.5 shrink-0 rounded-full" style={{ backgroundColor: cmd.swatch }} />
                    : <span className="h-2.5 w-2.5 shrink-0" />}
                  <span className="min-w-0 flex-1 truncate">{cmd.label}</span>
                </button>
              ))}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

// タスク1行。ビューごとに違うのは飾り（左のボタン類・チップ・下の補助行）だけなので、
// それだけをスロットで受け取り、行そのもの（枠・タイトル・インライン編集）はここが持つ。
// スロットは useTaskBlock の戻り値 b を受け取る関数で、選択状態などに応じて描き分けられる。
function TaskBlock({
  rowClassName,
  titleClassName,
  textareaClassName,
  titleWrapperClassName,
  leading,
  meta,
  trailing,
  titleExtra,
  extraProps,
  titleAttrs,
  setSelectedTaskId,
  onEmptyBlur,
  compactGutter = false,
  listNumber,
  collapsed = false,
  onToggleCollapse,
  onDuplicateBlock,
  bodySlot,
  ...blockOptions
}) {
  const b = useTaskBlock(blockOptions);
  const task = blockOptions.task;
  const patchTask = blockOptions.upsertTask;
  // 開閉のやり方を渡されていないビューは、画面共通の持ちものを使う。
  // ここが無いと、本文以外ではトグルの三角を押しても何も起きなかった。
  const { foldedIds, toggleFold } = useToggleFold();
  const folded = onToggleCollapse ? collapsed : !!foldedIds?.has(task.id);
  const foldRow = onToggleCollapse || toggleFold;
  const { types } = useBlockTypes();
  const kind = blockTypeOf(task, types);
  const cfg = types[kind];
  // Notion はフォーカス中の空ブロックにだけヒントを出す
  const draftPlaceholder = b.draft ? "" : (b.notionMode ? "「/」でコマンド" : "コマンドは / または ；");

  // 画像。本文に URL を書くと、その絵を出す。
  if (kind === "image") {
    const src = (task.title || "").trim();
    return (
      <div
        {...b.blockProps}
        {...extraProps}
        className={classNames(
          "group/block flex items-start gap-1 rounded px-1 py-[3px] outline-none transition",
          b.focusRingClass,
          b.isSelected && "bg-accent-500/[0.12] ring-1 ring-inset ring-accent-400/40",
          b.isDragging && "opacity-30",
        )}
      >
        <BlockGutter block={b} compact={compactGutter} task={task} onDuplicate={onDuplicateBlock} />
        <div className="min-w-0 flex-1">
          {b.editing ? (
            <div className="relative">
              <textarea {...b.textareaProps} placeholder="画像のURLを貼る" />
              {b.slash && <SlashMenu slash={b.slash} matches={b.slashMatches} onPick={b.runSlash} onHover={b.hoverSlash} />}
            </div>
          ) : /^https?:\/\//.test(src) ? (
            <img
              src={src}
              alt=""
              onDoubleClick={(e) => { e.stopPropagation(); b.setEditing(true); }}
              className="max-h-[60vh] max-w-full rounded border border-white/10"
            />
          ) : (
            <div {...b.titleProps} className="cursor-text py-1 text-[12.5px] text-neutral-600">
              画像のURLを貼る（ダブルクリックで書く）
            </div>
          )}
        </div>
      </div>
    );
  }

  // 目次のように、文字ではなく中身を描くブロック
  if (bodySlot) {
    return (
      <div
        {...b.blockProps}
        {...extraProps}
        className={classNames(
          "group/block flex items-start gap-1 rounded px-1 py-[3px] outline-none transition",
          b.focusRingClass,
          b.isSelected && "bg-accent-500/[0.12] ring-1 ring-inset ring-accent-400/40",
          b.isDragging && "opacity-30",
        )}
      >
        <BlockGutter block={b} compact={compactGutter} task={task} onDuplicate={onDuplicateBlock} />
        <div className="min-w-0 flex-1">{bodySlot()}</div>
        {/* 日付や STOCK のブロックは中身が自前の見た目なので、⠿ のメニューに
            気づきにくい。消す口を直接出しておく。 */}
        <button
          onClick={(e) => { e.stopPropagation(); blockOptions.removeTask?.(task.id); }}
          title="このブロックを消す（中のタスクは消えません）"
          className="mt-0.5 shrink-0 rounded p-1 text-neutral-500 transition hover:bg-red-400/15 hover:text-red-300"
        >
          <X className="h-3.5 w-3.5" />
        </button>
      </div>
    );
  }

  // 区切り線は本文を持たない。選択とドラッグはできるので行そのものは残す。
  if (kind === "divider") {
    return (
      <div
        {...b.blockProps}
        {...extraProps}
        className={classNames(
          "group/block flex items-center gap-1 px-1.5 py-1.5 outline-none",
          b.focusRingClass,
          b.isSelected && "rounded bg-accent-500/[0.12] ring-1 ring-inset ring-accent-400/40",
          b.isDragging && "opacity-30",
        )}
      >
        <BlockGutter block={b} compact={compactGutter} task={task} onDuplicate={onDuplicateBlock} />
        <span role="separator" className="h-px w-full shrink-0 bg-current opacity-40" />
      </div>
    );
  }

  return (
    <div
      {...b.blockProps}
      {...extraProps}
      className={classNames(
        "group/block",
        rowClassName?.(b),
        cfg.callout && "border-l-2 border-l-amber-300/50 bg-amber-300/[0.05]",
        cfg.quote && "border-l-2 border-l-current/30 pl-2 opacity-80",
        cfg.code && "rounded border border-white/10 bg-black/30 font-mono",
        cfg.panelCls,
      )}
    >
      {(b.dropHint === "top" || b.dropHint === "bottom") && (
        <div
          data-drop-line
          className="pointer-events-none absolute left-0 right-0 h-[2px] rounded-full bg-accent-400"
          style={b.dropHint === "top" ? { top: -1 } : { bottom: -1 }}
        />
      )}
      <div className="flex w-full min-w-0 items-start gap-1.5">
        <BlockGutter block={b} compact={compactGutter} task={task} onDuplicate={onDuplicateBlock} />
        {cfg.toggle && (
          <button
            onClick={(e) => { e.stopPropagation(); foldRow?.(task.id); }}
            title={folded ? "開く" : "閉じる"}
            className="mt-0.5 shrink-0 text-neutral-500 transition hover:text-neutral-200"
          >
            {folded ? <ChevronRight className="h-3.5 w-3.5" /> : <ChevronDown className="h-3.5 w-3.5" />}
          </button>
        )}
        {cfg.code && (
          <select
            data-code-lang
            aria-label="コードの言語"
            value={task.codeLang || ""}
            onClick={(e) => e.stopPropagation()}
            onChange={(e) => { e.stopPropagation(); patchTask?.({ id: task.id, codeLang: e.target.value }); }}
            className="mt-0.5 shrink-0 rounded border border-white/10 bg-black/30 px-1 py-px text-[9px] text-neutral-400 outline-none"
          >
            <option value="">言語</option>
            {CODE_LANGS.map((l) => <option key={l} value={l}>{l}</option>)}
          </select>
        )}
        {cfg.marker && <span className="mt-0.5 shrink-0 text-[11px] leading-none">{cfg.marker}</span>}
        {cfg.numbered && <span className="mt-0.5 shrink-0 text-[11px] leading-none tabular-nums opacity-60">{listNumber ?? 1}.</span>}
        {cfg.checkbox && leading?.(b)}
        <div className="min-w-0 flex-1">
          {b.editing ? (
            <div className="relative">
              {b.notionMode && (b.mark || b.linkRange) && (
                <FormatBar
                  onMark={b.applyMark}
                  linking={!!b.linkRange}
                  onLink={() => b.setLinkRange([b.mark.start, b.mark.end])}
                  onLinkDone={b.applyLink}
                  onLinkCancel={() => b.setLinkRange(null)}
                />
              )}
              <textarea
                {...b.textareaProps}
                placeholder={draftPlaceholder}
                onBlur={(e) => {
                  // メニュー操作でフォーカスが外れただけのときは閉じない
                  if (b.slash) return;
                  // 装飾バー（リンク入力）に移っただけのときも閉じない。
                  // 閉じるとバーごと消えて、URL を打つ場所がなくなる。
                  if (e.relatedTarget?.closest?.("[data-format-bar]")) return;
                  if (b.linkRange) return;
                  // 空のまま離れたブロックの扱いはビュー次第。
                  // ページ本文は Notion と同じく空行を残す。
                  if (!b.commit() && !b.notionMode && onEmptyBlur) onEmptyBlur();
                  b.setEditing(false);
                }}
                className={textareaClassName?.(b)}
                style={{
                  ...(cfg.size ? { fontSize: cfg.size, fontWeight: cfg.weight } : null),
                  // 読んでいるときと書いているときで、大きさが変わらないように
                  ...b.titleProps.style,
                }}
              />
              {b.slash && <SlashMenu slash={b.slash} matches={b.slashMatches} onPick={b.runSlash} onHover={b.hoverSlash} />}
            </div>
          ) : (
            <div className="flex min-w-0 items-start gap-1 group/title">
              <div className={titleWrapperClassName || "min-w-0 flex-1"}>
                <div
                  {...b.titleProps}
                  {...titleAttrs?.(b)}
                  className={titleClassName?.(b)}
                  style={{
                    ...(cfg.size ? { fontSize: cfg.size, fontWeight: cfg.weight, letterSpacing: "0.01em" } : null),
                    ...(cfg.color ? { color: cfg.color } : null),
                    // ブロックごとに決めたぶんが、種別の既定より強い
                    ...b.titleProps.style,
                  }}
                >
                  {task.title
                    ? (b.notionMode ? renderBlockText(task.title) : task.title)
                    : <span className="opacity-25">&nbsp;</span>}
                </div>
                {titleExtra?.(b)}
              </div>
              {setSelectedTaskId && (
                <button
                  onClick={(e) => { e.stopPropagation(); setSelectedTaskId(task.id); }}
                  title="詳細を開く"
                  className="shrink-0 mt-0.5 opacity-0 group-hover/title:opacity-100 transition text-neutral-500 hover:text-neutral-300"
                >
                  <Info className="h-3 w-3" />
                </button>
              )}
            </div>
          )}
          {meta?.(b)}
        </div>
        {trailing?.(b)}
      </div>
    </div>
  );
}

function useRefocusAfterEdit(editing, cardRef) {
  const pending = useRef(false);
  React.useLayoutEffect(() => {
    if (!editing && pending.current) {
      pending.current = false;
      cardRef.current?.focus();
    }
  }, [editing, cardRef]);
  return pending;
}

// 本文のインライン装飾。**太字** *斜体* `コード` ~打ち消し~ と、URL の自動リンク。
// 編集中は記法のまま見せて、確定表示のときだけ組む（軽量なマークダウン表示）。
const INLINE_RULES = [
  { re: /\*\*([^*]+)\*\*/g, render: (t, k) => <strong key={k}>{t}</strong> },
  { re: /(?<!\*)\*([^*\n]+)\*(?!\*)/g, render: (t, k) => <em key={k}>{t}</em> },
  { re: /`([^`\n]+)`/g, render: (t, k) => <code key={k} className="rounded bg-white/10 px-1 py-px text-[0.9em]">{t}</code> },
  { re: /~~([^~\n]+)~~/g, render: (t, k) => <s key={k} className="opacity-60">{t}</s> },
  { re: /(?<!~)~([^~\n]+)~(?!~)/g, render: (t, k) => <s key={k} className="opacity-60">{t}</s> },
  { re: /__([^_\n]+)__/g, render: (t, k) => <u key={k}>{t}</u> },
  // [文字](URL)。表示は文字だけで、リンク先は裏に持つ。
  {
    re: /\[([^\]\n]+)\]\((https?:\/\/[^\s)]+)\)/g,
    render: (t, k, m) => (
      <a key={k} href={m[2]} target="_blank" rel="noreferrer" className="underline decoration-dotted underline-offset-2 hover:opacity-80" onClick={(e) => e.stopPropagation()}>{t}</a>
    ),
  },
  { re: /(https?:\/\/[^\s]+)/g, render: (t, k) => (
      <a key={k} href={t} target="_blank" rel="noreferrer" className="underline decoration-dotted underline-offset-2 hover:opacity-80" onClick={(e) => e.stopPropagation()}>{t}</a>
    ) },
];

function renderInline(text) {
  if (!text) return text;
  // 一番早く現れた記法から順に切り出していく
  let rest = text;
  const out = [];
  let key = 0;
  let guard = 0;
  while (rest && guard++ < 200) {
    let best = null;
    for (const rule of INLINE_RULES) {
      rule.re.lastIndex = 0;
      const m = rule.re.exec(rest);
      if (m && (!best || m.index < best.m.index)) best = { rule, m };
    }
    if (!best) break;
    if (best.m.index > 0) out.push(rest.slice(0, best.m.index));
    out.push(best.rule.render(best.m[1], key++, best.m));
    rest = rest.slice(best.m.index + best.m[0].length);
  }
  if (rest) out.push(rest);
  return out.length ? out : text;
}

// Shift+Enter の改行を保った表示
function renderBlockText(text) {
  const lines = String(text ?? "").split("\n");
  return lines.map((line, i) => (
    <React.Fragment key={i}>
      {i > 0 && <br />}
      {renderInline(line)}
    </React.Fragment>
  ));
}

// #rrggbb の相対輝度（0=黒, 1=白）
function relativeLuminance(hex) {
  const m = /^#?([0-9a-f]{6})$/i.exec(hex || "");
  if (!m) return 0;
  const n = parseInt(m[1], 16);
  const ch = [(n >> 16) & 255, (n >> 8) & 255, n & 255].map((v) => {
    const c = v / 255;
    return c <= 0.03928 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
  });
  return 0.2126 * ch[0] + 0.7152 * ch[1] + 0.0722 * ch[2];
}

// 自分で選んだ色の控え。見本として並べ直せるように端末内に持つ。
const RECENT_COLORS_KEY = "taskspace-recent-colors";
const PRESET_COLOR_KEYS = new Set(
  TASK_TEXT_COLORS.map((c) => c.key).filter(Boolean).map((c) => c.toLowerCase()),
);
function readRecentColors() {
  try {
    const v = JSON.parse(localStorage.getItem(RECENT_COLORS_KEY) || "[]");
    return Array.isArray(v) ? v.filter(isHexColor) : [];
  } catch { return []; }
}
function rememberColor(color) {
  // 見本に元からある色は控えない（同じ丸が2つ並ぶだけなので）
  if (!isHexColor(color) || PRESET_COLOR_KEYS.has(color.toLowerCase())) return readRecentColors();
  const next = [color, ...readRecentColors().filter((c) => c.toLowerCase() !== color.toLowerCase())].slice(0, 8);
  try { localStorage.setItem(RECENT_COLORS_KEY, JSON.stringify(next)); } catch { /* quota */ }
  return next;
}
function isHexColor(v) {
  return typeof v === "string" && /^#[0-9a-fA-F]{6}$/.test(v);
}
// #abc や abc123 のような書き方も受け取る
function normalizeHex(v) {
  let s = String(v || "").trim().replace(/^#/, "");
  if (/^[0-9a-fA-F]{3}$/.test(s)) s = s.split("").map((c) => c + c).join("");
  return /^[0-9a-fA-F]{6}$/.test(s) ? `#${s.toLowerCase()}` : null;
}

// 選んだところに記法を掛ける／外す。
// すでに掛かっていたら外す（Notion と同じく、同じキーで行き来する）。
const INLINE_MARKS = { bold: "**", italic: "*", code: "`", underline: "__", strike: "~~" };
function toggleInlineMark(text, start, end, mark) {
  const m = INLINE_MARKS[mark];
  if (!m || start === end) return null;
  const inside = text.slice(start, end);
  // 選んだ範囲の内側に記法がある場合
  if (inside.startsWith(m) && inside.endsWith(m) && inside.length > m.length * 2) {
    const stripped = inside.slice(m.length, -m.length);
    return { text: text.slice(0, start) + stripped + text.slice(end), start, end: start + stripped.length };
  }
  // 選んだ範囲のすぐ外側にある場合
  if (text.slice(start - m.length, start) === m && text.slice(end, end + m.length) === m) {
    return {
      text: text.slice(0, start - m.length) + inside + text.slice(end + m.length),
      start: start - m.length,
      end: end - m.length,
    };
  }
  return {
    text: text.slice(0, start) + m + inside + m + text.slice(end),
    start: start + m.length,
    end: end + m.length,
  };
}

// Cmd+P / Cmd+Shift+P で開く、ページと行の早見。
function QuickFind({ tasks, onClose, onPick }) {
  const [q, setQ] = useState("");
  const [index, setIndex] = useState(0);

  const hits = useMemo(() => {
    const needle = kana(q).trim();
    const blockRows = tasks
      .filter((t) => t.pageId && !t.archived && t.title.trim())
      .map((t) => ({
        kind: "block",
        id: t.id,
        pageId: t.pageId,
        icon: "·",
        label: t.title,
        sub: "ボード",
      }));
    const all = blockRows;
    if (!needle) return all.slice(0, 40);
    return all.filter((r) => kana(`${r.label} ${r.sub}`).includes(needle)).slice(0, 40);
  }, [q, tasks]);

  useEffect(() => { setIndex(0); }, [q]);

  function onKeyDown(e) {
    e.stopPropagation();
    if (e.key === "Escape") { e.preventDefault(); onClose(); return; }
    if (e.key === "ArrowDown") { e.preventDefault(); setIndex((i) => Math.min(i + 1, hits.length - 1)); return; }
    if (e.key === "ArrowUp") { e.preventDefault(); setIndex((i) => Math.max(i - 1, 0)); return; }
    if (e.key === "Enter") { e.preventDefault(); if (hits[index]) onPick(hits[index]); }
  }

  return (
    <div className="fixed inset-0 z-[200] flex items-start justify-center bg-black/50 pt-[12vh]" onMouseDown={onClose}>
      <div
        data-quick-find
        onMouseDown={(e) => e.stopPropagation()}
        className="w-[min(560px,92vw)] overflow-hidden rounded-xl border border-white/15 ts-surface shadow-2xl"
      >
        <input
          autoFocus
          aria-label="さがす"
          value={q}
          onChange={(e) => setQ(e.target.value)}
          onKeyDown={onKeyDown}
          placeholder="ページや行をさがす"
          className="w-full border-b border-white/10 bg-transparent px-3 py-2.5 text-[13px] ts-text outline-none placeholder:text-neutral-600"
        />
        <div className="max-h-[52vh] overflow-y-auto p-1">
          {hits.length === 0 && <div className="px-3 py-4 text-center text-[11.5px] text-neutral-600">見つかりません</div>}
          {hits.map((r, i) => (
            <button
              key={`${r.kind}-${r.id}`}
              onMouseEnter={() => setIndex(i)}
              onMouseDown={(e) => { e.preventDefault(); onPick(r); }}
              className={classNames(
                "flex w-full items-center gap-2 rounded px-2 py-1.5 text-left text-[12px] transition",
                i === index ? "bg-white/15 ts-text" : "text-neutral-300 hover:bg-white/[0.07]",
              )}
            >
              <span className="w-4 shrink-0 text-center text-[11px] opacity-70">{r.icon}</span>
              <span className="min-w-0 flex-1 truncate">{r.label}</span>
              <span className="shrink-0 text-[10px] text-neutral-500">{r.sub}</span>
            </button>
          ))}
        </div>
      </div>
    </div>
  );
}

// 文字を選んでいるあいだ、その上に浮く装飾バー。Notion の要。
// mousedown では preventDefault して、選んだ範囲が外れないようにする。
function FormatBar({ onMark, linking, onLink, onLinkDone, onLinkCancel }) {
  const [url, setUrl] = useState("");
  const hit = (fn) => (e) => { e.preventDefault(); e.stopPropagation(); fn(); };

  if (linking) {
    return (
      <div
        data-format-bar
        onMouseDown={(e) => e.stopPropagation()}
        className="absolute bottom-full left-0 z-[140] mb-1 flex items-center gap-1 rounded-lg border border-white/15 ts-surface p-1 shadow-2xl"
      >
        <input
          autoFocus
          aria-label="リンク先のURL"
          placeholder="https://"
          value={url}
          onChange={(e) => setUrl(e.target.value)}
          onKeyDown={(e) => {
            e.stopPropagation();
            if (e.key === "Enter") { e.preventDefault(); onLinkDone(url.trim()); }
            if (e.key === "Escape") { e.preventDefault(); onLinkCancel(); }
          }}
          className="w-52 rounded border border-white/10 bg-black/25 px-1.5 py-1 text-[11px] ts-text outline-none placeholder:text-neutral-600"
        />
        <button onMouseDown={hit(() => onLinkDone(url.trim()))} className="rounded px-1.5 py-1 text-[11px] text-neutral-300 hover:bg-white/10">付ける</button>
      </div>
    );
  }

  const items = [
    ["bold", "B", "太字", "font-bold"],
    ["italic", "i", "斜体", "italic font-serif"],
    ["underline", "U", "下線", "underline"],
    ["strike", "S", "打ち消し線", "line-through"],
    ["code", "</>", "コード", "font-mono text-[9px]"],
  ];
  return (
    <div
      data-format-bar
      role="toolbar"
      onMouseDown={(e) => e.stopPropagation()}
      className="absolute bottom-full left-0 z-[140] mb-1 flex items-center gap-0.5 rounded-lg border border-white/15 ts-surface p-0.5 shadow-2xl"
    >
      {items.map(([kind, label, title, cls]) => (
        <button
          key={kind}
          title={title}
          aria-label={title}
          onMouseDown={hit(() => onMark(kind))}
          className={classNames("min-w-[22px] rounded px-1 py-1 text-[11px] leading-none text-neutral-300 transition hover:bg-white/10 hover:text-neutral-100", cls)}
        >
          {label}
        </button>
      ))}
      <span className="mx-0.5 h-3 w-px bg-white/10" />
      <button
        title="リンク"
        aria-label="リンク"
        onMouseDown={hit(onLink)}
        className="rounded px-1 py-1 text-neutral-300 transition hover:bg-white/10 hover:text-neutral-100"
      >
        <LinkIcon className="h-3 w-3" />
      </button>
    </div>
  );
}

// 外のアプリに渡すときの書き方。Notion も Markdown で渡してくる。
function blockToMarkdown(task) {
  const text = task.title || "";
  switch (task.blockType) {
    case "heading1": return `# ${text}`;
    case "heading2": return `## ${text}`;
    case "heading3": return `### ${text}`;
    case "bulleted": return `- ${text}`;
    case "numbered": return `1. ${text}`;
    case "toggle": return `> ${text}`;
    case "quote": return `> ${text}`;
    case "code": return "```\n" + text + "\n```";
    case "divider": return "---";
    case "task": return `- [${task.status === "完了" ? "x" : " "}] ${text}`;
    default: return text;
  }
}

// タスク個別の見た目（色・太さ）を style 属性に落とす
function taskTextStyle(task) {
  const st = task?.style;
  if (!st) return undefined;
  const out = {};
  if (st.color) out.color = st.color;
  if (st.size) out.fontSize = `${st.size}px`;
  // weight は「太さを決めた」ぶん。bold は昔からの入／切。
  if (st.weight) out.fontWeight = st.weight;
  else if (st.bold) out.fontWeight = 700;
  return Object.keys(out).length ? out : undefined;
}

// 字の大きさの段階。これを −／＋ で行き来する。
const TEXT_SIZES = [11, 12.5, 14, 16, 18, 22, 28];
function stepTextSize(current, dir) {
  const i = TEXT_SIZES.indexOf(current);
  if (i === -1) {
    // 決めていないときは、いまの見た目にいちばん近いところから動かす
    const near = TEXT_SIZES.reduce((a, b) => (Math.abs(b - (current || 14)) < Math.abs(a - (current || 14)) ? b : a));
    return TEXT_SIZES[Math.min(TEXT_SIZES.length - 1, Math.max(0, TEXT_SIZES.indexOf(near) + dir))];
  }
  return TEXT_SIZES[Math.min(TEXT_SIZES.length - 1, Math.max(0, i + dir))];
}

function autoResize(el) {
  if (!el) return;
  el.style.height = "auto";
  el.style.height = el.scrollHeight + "px";
}
function focusEnd(el) {
  if (!el) return;
  const len = el.value.length;
  el.setSelectionRange(len, len);
}

function TaskCard({ task, listNumber, taskMap, categoryTone, children = [], childrenOf, depth, collapsed, setCollapsed, upsertTask, removeTask, toggleDone, toggleWeek, toggleToday, selectedTaskId, setSelectedTaskId, handleDropOnTask, moveWeeklyTask, compact = false, projectsByCategory, categories, selectMode = false }) {
  const hasChildren = children.length > 0;
  // 自前のたたみ方と、トグルブロックの開閉。どちらで閉じても子は隠す。
  const folded = useFolded(task);
  const isCollapsed = collapsed[task.id] || folded;
  const selected = selectedTaskId === task.id;
  const parent = task.parentId && taskMap ? taskMap.get(task.parentId) : null;
  const [contextMenu, setContextMenu] = useState(null); // { x, y }
  const longPressTimer = useRef(null);
  const longPressActive = useRef(false);

  // Today/Weekly の縮小カードは並べ替え先を区別する必要があるので drop type を変える
  const dropType = compact
    ? (schedIsToday(task, toDateKey(new Date())) ? "task-in-today" : "task-in-weekly")
    : "task";


  function handlePointerDown(e) {
    if (e.pointerType !== "touch") return;
    const x = e.clientX;
    const y = e.clientY;
    longPressActive.current = false;
    longPressTimer.current = setTimeout(() => {
      longPressActive.current = true;
      setContextMenu({ x, y });
    }, 600);
    // dnd-kit の dragStart からキャンセルできるよう登録
    window.__taskspaceLongPressCancel = () => {
      clearTimeout(longPressTimer.current);
      longPressActive.current = false;
    };
  }

  function cancelLongPress() {
    clearTimeout(longPressTimer.current);
    window.__taskspaceLongPressCancel = null;
  }

  return (
    <motion.div initial={{ opacity: 0, y: 6 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0 }} transition={{ duration: 0.14 }} className="flex flex-col gap-0.5" style={{ marginLeft: depth ? Math.min(depth * 14, 32) : 0 }}>
      {contextMenu && projectsByCategory && categories && (
        <LongPressMenu
          x={contextMenu.x}
          y={contextMenu.y}
          task={task}
          upsertTask={upsertTask}
          projectsByCategory={projectsByCategory}
          categories={categories}
          onClose={() => setContextMenu(null)}
        />
      )}
      <TaskBlock
        task={task}
        listNumber={listNumber}
        dragId={`task-${task.id}`}
        dragData={{ type: "task", id: task.id, category: task.category, project: task.project, parentId: task.parentId }}
        dropId={`task-drop-${task.id}`}
        dropData={{ type: dropType, id: task.id, category: task.category, project: task.project }}
        dragDisabled={selectMode}
        upsertTask={upsertTask}
        removeTask={removeTask}
        setSelectedTaskId={setSelectedTaskId}
        // 長押しメニューを出したときはクリック扱いにしない
        clickGuard={() => longPressActive.current}
        // このビューだけ、兄弟を並び順から引いて親子を決める
        onTab={(e, { draft, keepEditing }) => {
          const titleClean = normalizeTitle(draft);
          const titlePatch = titleClean && titleClean !== task.title ? { title: titleClean } : {};
          const patchOnly = () => { if (Object.keys(titlePatch).length) upsertTask({ id: task.id, ...titlePatch }); };
          if (e.shiftKey) {
            if (task.parentId) upsertTask({ id: task.id, ...titlePatch, parentId: taskMap.get(task.parentId)?.parentId ?? null });
            else patchOnly();
          } else if (depth < 3) {
            const siblings = [...taskMap.values()]
              .filter((t) => !t.archived && t.parentId === (task.parentId ?? null) && t.category === task.category && t.project === task.project)
              .sort((x, y) => {
                const xo = typeof x.sortOrder === "number" ? x.sortOrder : 999999;
                const yo = typeof y.sortOrder === "number" ? y.sortOrder : 999999;
                return xo !== yo ? xo - yo : x.title.localeCompare(y.title, "ja");
              });
            const prevSibling = siblings[siblings.findIndex((t) => t.id === task.id) - 1];
            if (prevSibling) upsertTask({ id: task.id, ...titlePatch, parentId: prevSibling.id });
            else patchOnly();
          } else {
            patchOnly();
          }
          keepEditing();
        }}
        extraProps={{
          onPointerDown: handlePointerDown,
          onPointerUp: cancelLongPress,
          onPointerMove: cancelLongPress,
          onContextMenu: (e) => e.preventDefault(),
          "data-draggable": true,
          style: { userSelect: "none", WebkitUserSelect: "none" },
        }}
        rowClassName={(b) => classNames(
          "group rounded-md border px-1.5 py-1 transition",
          b.isSelected ? "border-accent-400/40 bg-accent-500/[0.08]" : selected ? "border-white/35 bg-white/[0.07]" : b.isOver ? "border-white/25 bg-white/[0.06]" : "border-transparent bg-transparent hover:border-white/10 hover:bg-white/[0.045]",
          b.focusRingClass,
          task.status === "完了" && "mt-1 border-t border-t-white/25 pt-2 opacity-45",
          b.isDragging && "opacity-40",
        )}
        textareaClassName={() => classNames(
          "ts-row-text w-full resize-none overflow-hidden rounded border border-white/15 bg-black/30 px-1 py-0.5 text-[12.5px] font-medium leading-[1.35] outline-none focus:border-white/35",
          task.status === "完了" && "line-through",
        )}
        titleClassName={(b) => classNames(
          "ts-row-text min-w-0 flex-1 break-words [overflow-wrap:anywhere] text-[12.5px] font-medium leading-[1.35]",
          "cursor-pointer",
          task.status === "完了" && "line-through",
        )}
        leading={(b) => (
          <>
            {selectMode && (
              <button
                onClick={(e) => { e.stopPropagation(); b.blockProps.onClick(); }}
                className="mt-0.5 shrink-0 text-neutral-500 transition hover:text-accent-300"
              >
                <CheckSquare className={classNames("h-3.5 w-3.5", b.isSelected ? "text-accent-400" : "opacity-30")} />
              </button>
            )}
            <button onClick={(e) => { e.stopPropagation(); toggleDone(task); }} className="mt-0.5 shrink-0 text-neutral-500 transition hover:text-accent-300">
              {task.status === "完了" ? <CheckCircle2 className="h-3.5 w-3.5" /> : <Circle className="h-3.5 w-3.5" />}
            </button>
            {hasChildren ? (
              <button onClick={(e) => { e.stopPropagation(); setCollapsed((prev) => ({ ...prev, [task.id]: !prev[task.id] })); }} className="mt-0.5 shrink-0 text-neutral-500">
                {isCollapsed ? <ChevronRight className="h-3.5 w-3.5" /> : <ChevronDown className="h-3.5 w-3.5" />}
              </button>
            ) : <span className="w-3.5 shrink-0" />}
          </>
        )}
        meta={() => (
          <>
            {task.pinnedDate && (
              <div className="mt-0.5 flex items-center gap-0.5 text-[9px] text-amber-300/80">
                <Pin className="h-2.5 w-2.5" />
                <span>{task.pinnedDate.slice(5).replace("-", "/")}</span>
              </div>
            )}
            {compact && (
              <div className="mt-0.5 flex flex-wrap items-center gap-1 text-[9px] text-neutral-500">
                {task.category || task.project ? (
                  <>
                    <span>{task.category || NO_CATEGORY_LABEL}</span>
                    {task.project && <><span>/</span><span>{task.project}</span></>}
                  </>
                ) : (
                  <span>{NO_CATEGORY_LABEL}</span>
                )}
                {task.dueDate && <span>・〆{task.dueDate.slice(5).replace("-", "/")}</span>}
              </div>
            )}
          </>
        )}
        trailing={() => task.memo?.trim() && <FileText className="h-3 w-3 text-neutral-500" title="メモあり" />}
      />
      {hasChildren && !isCollapsed && (
        <div className={classNames("flex flex-col gap-0.5", compact && "ml-2 border-l border-amber-200/10 pl-2")}>
          {children.map((child, i) => (
            <TaskCard
              key={child.id}
              listNumber={numberedIndex(children, i)}
              task={child}
              taskMap={taskMap}
              children={childrenOf ? childrenOf(child.id) : []}
              childrenOf={childrenOf}
              categoryTone={categoryTone}
              depth={depth + 1}
              collapsed={collapsed}
              setCollapsed={setCollapsed}
              upsertTask={upsertTask}
              removeTask={removeTask}
              toggleDone={toggleDone}
              toggleWeek={toggleWeek} toggleToday={toggleToday}
              selectedTaskId={selectedTaskId}
              setSelectedTaskId={setSelectedTaskId}
              handleDropOnTask={handleDropOnTask}
              compact={compact}
              moveWeeklyTask={moveWeeklyTask}
              projectsByCategory={projectsByCategory}
              categories={categories}
              selectMode={selectMode}
            />
          ))}
        </div>
      )}
    </motion.div>
  );
}

function ArchiveSection({ tasks, upsertTask, removeTask, categoryTone }) {
  const [open, setOpen] = useState(false);
  const archivedTasks = tasks.filter((t) => t.archived);

  function unarchive(id) {
    upsertTask(id, { archived: false, status: "未着手" });
  }

  return (
    <div className="mt-2 rounded-lg border border-violet-400/15 bg-violet-500/[0.03] p-2">
      <button
        onClick={() => setOpen((v) => !v)}
        className="flex w-full items-center gap-2 border-b border-violet-200/10 pb-1.5 text-left"
      >
        {open ? <ChevronDown className="h-4 w-4 text-neutral-500" /> : <ChevronRight className="h-4 w-4 text-neutral-500" />}
        <span className="text-sm font-semibold text-violet-200">Archive</span>
        <span className="rounded-full border border-violet-200/15 px-1.5 py-0.5 text-[10px] text-violet-100/45">{archivedTasks.length}</span>
        <span className="ml-auto text-[10px] text-violet-100/30">完了タスクの保管庫</span>
      </button>
      {open && (
        <div className="mt-2 flex flex-col gap-0.5">
          {archivedTasks.length === 0 ? (
            <div className="rounded-md border border-dashed border-violet-200/15 p-4 text-center text-xs text-violet-100/40">アーカイブは空です</div>
          ) : (
            archivedTasks.map((task) => {
              const tone = categoryTone(task.category);
              return (
                <div key={task.id} className="flex items-center gap-2 rounded px-2 py-1.5 text-xs text-neutral-400 hover:bg-white/[0.03]">
                  <CheckCircle2 className="h-3.5 w-3.5 shrink-0 text-accent-500/50" />
                  <span className="min-w-0 flex-1 truncate line-through opacity-50">{task.title}</span>
                  {task.category && (
                    <span className={classNames("shrink-0 rounded border px-1.5 py-0.5 text-[10px]", tone.tag)}>{task.category}</span>
                  )}
                  {task.project && <span className="shrink-0 text-[10px] text-neutral-600">{task.project}</span>}
                  <button
                    onClick={() => unarchive(task.id)}
                    className="shrink-0 rounded border border-white/10 px-1.5 py-0.5 text-[10px] text-neutral-500 hover:bg-white/[0.07] hover:text-neutral-300"
                  >
                    戻す
                  </button>
                  <button
                    onClick={() => removeTask(task.id)}
                    className="shrink-0 text-neutral-700 hover:text-red-400"
                  >
                    <X className="h-3 w-3" />
                  </button>
                </div>
              );
            })
          )}
        </div>
      )}
    </div>
  );
}

const DAY_LABELS = ["🌙月", "🔥火", "🌊水", "🌳木", "🪙金", "🪐土", "☀️日"];


// 日をまたぐ帯。端をつまんで左右に伸ばすと、始まりと締め切りが動く。
// 列の幅は帯が入っているグリッドから測る（曜日の列と同じ割り付け）。
// 名前の後ろに出す「どの箱のものか」の札。箱に入ったままなら箱の見出しの今の姿、
// 箱から出たものは覚えた札（見出しが残っていれば今の姿）。見出しが無題なら出さない。
function pjTagOfTask(task, taskIndex) {
  if (!task) return null;
  const boxHead = taskIndex?.boxHeads?.get(task.id);
  if (boxHead) {
    const label = String(boxHead.title || "").trim();
    return label ? { label, color: boxHead.style?.color || null } : null;
  }
  return resolvePjTag(task.style?.pjTag, taskIndex?.byId);
}

// 名前のすぐ後ろに並べる札。
//   もといた PJ の箱の札 … 見出しの色
//   プロジェクトの札     … カテゴリの色
function TaskChips({ pjTag, project, tone, big = false, spaced = true }) {
  const base = classNames(
    "inline-block whitespace-nowrap rounded-md border px-1.5 py-0.5 align-middle font-medium leading-none",
    spaced && "ml-1.5",
    big ? "text-[12px]" : "text-[9.5px]",
  );
  return (
    <>
      {pjTag && (
        <span
          data-pj-tag={pjTag.label}
          title={`もといた PJ の箱：${pjTag.label}`}
          className={classNames(base, !pjTag.color && "border-white/20 bg-white/[0.06] text-neutral-300")}
          style={pjTag.color ? { color: pjTag.color, borderColor: `${pjTag.color}66`, backgroundColor: `${pjTag.color}1f` } : undefined}
        >
          {pjTag.label}
        </span>
      )}
      {project && (
        <span data-project-chip={project} className={classNames(base, tone?.panel, tone?.accent)}>
          {project}
        </span>
      )}
    </>
  );
}

function SpanBar({ bar, span, leftRound, rightRound, tone, chipTone, dayKeys, colOffset, cols, onChange, onDone, onMoveToDay, onRename }) {
  // 締め切りの帯（タスク）は、日の列の行と同じく名前の後ろに札を出す
  const taskIndex = React.useContext(TaskMapContext);
  const barTask = bar.kind === "due" && bar.taskId ? taskIndex?.byId?.get(bar.taskId) : null;
  const barPjTag = pjTagOfTask(barTask, taskIndex);
  const barProject = barTask?.project || "";
  const ref = useRef(null);
  const editable = bar.kind === "due" && !!bar.taskId && !!onChange;
  // 名前を押したら、その場で書き換えられる（締め切りの帯だけ。繰り返しの帯はプロジェクトの名前）
  const canRename = bar.kind === "due" && !!bar.taskId && !!onRename;
  const [renaming, setRenaming] = useState(false);
  const [draft, setDraft] = useState(bar.label);
  // つかんで動かしたあとの「押した」は、書き換えの始まりにしない
  const movedRef = useRef(false);
  function startRename() {
    if (!canRename) return;
    setDraft(bar.label);
    setRenaming(true);
  }
  function finishRename(save) {
    setRenaming(false);
    const title = draft.trim();
    if (save && title && title !== bar.label) onRename(bar.taskId, title);
  }

  // 帯そのものをつかんで、曜日の中に落とすと「その日のタスク」に戻る。
  function grabBody(e) {
    if (!onMoveToDay || !bar.taskId || e.target.closest("[data-span-grab],[data-span-done],[data-span-date]")) return;
    e.preventDefault();
    const from = { x: e.clientX, y: e.clientY };
    let moved = false;
    const move = (ev) => {
      if (Math.abs(ev.clientX - from.x) + Math.abs(ev.clientY - from.y) > 6) moved = true;
      if (moved) ref.current?.classList.add("opacity-50");
    };
    const up = (ev) => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
      ref.current?.classList.remove("opacity-50");
      movedRef.current = moved;
      if (!moved) return;
      const el = document.elementFromPoint(ev.clientX, ev.clientY)?.closest("[data-day-col]");
      const key = el?.getAttribute("data-day-col");
      if (key) onMoveToDay(bar.taskId, key);
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
  }

  function grab(edge, e) {
    if (!editable) return;
    e.preventDefault();
    e.stopPropagation();
    const grid = ref.current?.parentElement;
    if (!grid) return;
    const rect = grid.getBoundingClientRect();
    const colAt = (x) => {
      const n = Math.floor(((x - rect.left) / rect.width) * cols);
      return Math.max(0, Math.min(cols - 1, n)) + colOffset;
    };
    const move = (ev) => {
      const col = colAt(ev.clientX);
      // 最後の列は土日をまとめているので、終わりを伸ばすときは日曜まで
      const key = edge === "end" && col >= 5 ? dayKeys[6] : dayKeys[Math.min(col, dayKeys.length - 1)];
      if (key) onChange(bar.taskId, edge, key);
    };
    const up = () => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
  }

  return (
    <div
      ref={ref}
      data-span-bar={bar.taskId || bar.id}
      onPointerDown={grabBody}
      style={{ gridColumn: `${bar.gridStart} / span ${span}` }}
      title={bar.kind === "due" ? `${bar.label}（締め切り: ${bar.dueDate}）` : `${bar.label}（リピート）`}
      className={classNames(
        "group/bar relative flex h-6 items-center gap-1.5 overflow-hidden px-2.5 text-[11px] font-medium leading-none",
        onMoveToDay && bar.taskId && "cursor-grab",
        leftRound ? "rounded-l-none" : "rounded-l",
        rightRound ? "rounded-r-none" : "rounded-r",
        bar.isOverdue ? "bg-red-500/25 text-red-200" : tone,
        bar.isDone && "opacity-45",
      )}
    >
      {editable && (
        <span
          data-span-grab="start"
          onPointerDown={(e) => grab("start", e)}
          title="ドラッグで始まりの日を変える"
          className="absolute inset-y-0 left-0 flex w-2.5 cursor-ew-resize items-center justify-center rounded-l bg-white/0 text-[8px] leading-none opacity-0 transition group-hover/bar:bg-white/20 group-hover/bar:opacity-100 hover:bg-white/35"
        >
          ‖
        </span>
      )}
      {onDone && bar.taskId && (
        <button
          data-span-done
          onPointerDown={(e) => e.stopPropagation()}
          onClick={(e) => { e.stopPropagation(); onDone(bar.taskId); }}
          title={bar.isDone ? "押すと未完了に戻す" : "押すと完了にする"}
          className={classNames(
            "grid h-3.5 w-3.5 shrink-0 place-items-center rounded-full border border-current text-[8px] leading-none transition hover:bg-white/25 hover:opacity-100",
            bar.isDone ? "opacity-100" : "opacity-70",
          )}
        >
          {bar.isDone ? "✓" : <span className="sr-only">完了にする</span>}
        </button>
      )}
      {renaming ? (
        <input
          data-span-rename
          autoFocus
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          onFocus={(e) => e.target.select()}
          onPointerDown={(e) => e.stopPropagation()}
          onKeyDown={(e) => {
            if (e.nativeEvent.isComposing) return;
            if (e.key === "Enter") { e.preventDefault(); finishRename(true); }
            if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); finishRename(false); }
          }}
          onBlur={() => finishRename(true)}
          className="min-w-0 flex-1 rounded bg-black/30 px-1 py-0.5 text-[11px] font-medium leading-none text-inherit outline-none ring-1 ring-white/30"
        />
      ) : (
        <span
          data-span-label
          onClick={(e) => {
            if (movedRef.current) { movedRef.current = false; return; }
            if (!canRename) return;
            e.stopPropagation();
            startRename();
          }}
          title={canRename ? "押すと名前を書き換えられます" : undefined}
          className={classNames("truncate", canRename && "cursor-text", bar.isDone && "line-through")}
        >
          {bar.label}
        </span>
      )}
      {!renaming && (barPjTag || barProject) && (
        <span data-span-chips className="flex shrink-0 items-center gap-1">
          <TaskChips pjTag={barPjTag} project={barProject} tone={chipTone} spaced={false} />
        </span>
      )}
      {bar.kind === "due" && (
        // 締め切りの日付は、押すと日付を選べる。見た目の文字の上に、透明な日付欄を重ねる
        // （iPad は触れるとそのまま日付の輪が出る。PC は押したときに選ぶ画面を開く）。
        <span className="relative ml-auto shrink-0 pl-1 opacity-70 hover:opacity-100">
          {bar.extendsRight ? `〜${bar.dueDate.slice(5).replace("-", "/")}→` : `〆${bar.dueDate.slice(5).replace("-", "/")}`}
          {editable && (
            <input
              type="date"
              data-span-date
              aria-label="締め切りの日付を選ぶ"
              title="押すと締め切りの日付を選べます"
              value={bar.dueDate}
              onPointerDown={(e) => e.stopPropagation()}
              onClick={(e) => {
                e.stopPropagation();
                try { e.currentTarget.showPicker?.(); } catch { /* 開けない機械は、そのまま触って選ぶ */ }
              }}
              onChange={(e) => { if (e.target.value) onChange(bar.taskId, "end", e.target.value); }}
              className="absolute inset-0 h-full w-full cursor-pointer opacity-0"
            />
          )}
        </span>
      )}
      {bar.kind === "repeat" && bar.rangeEndDay != null && <span className="ml-auto shrink-0 pl-1 opacity-60">{bar.extendsRight ? `〜${bar.rangeEndDay}日→` : `〜${bar.rangeEndDay}日`}</span>}
      {bar.kind === "repeat" && bar.rangeEndDay == null && bar.extendsRight && <span className="ml-auto shrink-0 pl-1 opacity-50">→</span>}
      {editable && (
        <span
          data-span-grab="end"
          onPointerDown={(e) => grab("end", e)}
          title="ドラッグで終わりの日を変える"
          className="absolute inset-y-0 right-0 flex w-2.5 cursor-ew-resize items-center justify-center rounded-r bg-white/0 text-[8px] leading-none opacity-0 transition group-hover/bar:bg-white/20 group-hover/bar:opacity-100 hover:bg-white/35"
        >
          ‖
        </span>
      )}
    </div>
  );
}

function SevenDayView({ tasks, projectRules, taskMap, childrenOf, upsertTask, removeTask, addTask, toggleDone, categoryTone, setSelectedTaskId, selectedTaskId, setSelectedProject }) {
  const todayKey = toDateKey(new Date());
  const [weekOffset, setWeekOffset] = useState(0);
  const [newTitles, setNewTitles] = useState({});

  const weekDays = useMemo(() => {
    const base = new Date();
    base.setDate(base.getDate() + weekOffset * 7);
    return getWeekDays(base);
  }, [weekOffset]);

  function tasksForDay(dateKey, date) {
    return rootTasksForDay({ tasks, projectRules, dateKey, date, todayKey });
  }

  function handleAdd(dateKey, titleArg) {
    const title = (titleArg ?? newTitles[dateKey] ?? "").trim();
    if (!title) return null;
    // addTask は App 側の commitTasks を内包しているので、scheduledDate を含むタスクを渡す
    // 下の「追加…」欄から足すので、その日のいちばん下に入れる
    const created = addTask({ title, category: "", project: "", scheduledDate: dateKey, plain: true, today: false, thisWeek: false, atEnd: true });
    setNewTitles((prev) => ({ ...prev, [dateKey]: "" }));
    return created;
  }

  const [forceHorizontal, setForceHorizontal] = useState(false);
  const [flatView, setFlatView] = useState(false);
  // 何列ずつ並べるかは、画面ではなく「この枠の幅」で決める
  const [weekRef, weekWidth] = useOwnWidth();
  const colsPerRow = weekWidth === 0 ? 6
    : weekWidth >= 1000 ? 6
    : weekWidth >= 740 ? 3
    : weekWidth >= 520 ? 2
    : 1;

  const [forceMonth, setForceMonth] = useState(false);

  const monthWeeks = useMemo(() => {
    if (!forceMonth) return null;
    // 今日を含む週を起点に4週分（約1か月）
    const startMon = weekDays[0];
    const weeks = [];
    for (let i = 0; i < 4; i++) {
      const d = new Date(startMon);
      d.setDate(startMon.getDate() + i * 7);
      weeks.push(getWeekDays(d));
    }
    return weeks;
  }, [forceMonth, weekOffset]);

  const navigateMonth = (dir) => setWeekOffset((v) => v + dir);

  // 帯の端をドラッグしたとき。始まりは scheduledDate、終わりは dueDate。
  // 追い越したら、もう片方を連れていく（逆さまの帯を作らない）。
  function setSpanEdge(taskId, edge, key) {
    const t = tasks.find((x) => x.id === taskId);
    if (!t) return;
    if (edge === "start") {
      if (t.scheduledDate === key) return;
      upsertTask({ id: taskId, scheduledDate: key, dueDate: t.dueDate && t.dueDate < key ? key : t.dueDate });
    } else {
      if (t.dueDate === key) return;
      upsertTask({ id: taskId, dueDate: key, scheduledDate: t.scheduledDate && t.scheduledDate > key ? key : t.scheduledDate });
    }
  }

  // 帯を曜日の中に落としたとき。締め切りを外して、その日のふつうのタスクに戻す。
  function moveBarToDay(taskId, dateKey) {
    upsertTask({ id: taskId, scheduledDate: dateKey, dueDate: "", today: false, thisWeek: false });
  }

  // Builds allBars for any given weekDays array (reused for each week in month view)
  const computeWeekBars = (wDays) => {
    const wKeys = wDays.map(toDateKey);
    const wStart = wKeys[0];
    const wEnd = wKeys[6];
    const toCol = (key) => { const idx = wKeys.indexOf(key); if (idx < 0) return key < wStart ? 0 : 5; return Math.min(idx, 5); };
    const dueBars = tasks
      // 完了しても帯は消さない。線を引いて、そのまま置いておく。
      .filter((t) => t.dueDate && !t.archived && t.dueDate >= wStart)
      .map((t) => {
        const rawStart = t.scheduledDate && t.scheduledDate >= wStart ? t.scheduledDate : wStart;
        const rawEnd = t.dueDate <= wEnd ? t.dueDate : wEnd;
        const startCol = toCol(rawStart);
        const endCol = toCol(rawEnd);
        const isDone = t.status === "完了";
        const isOverdue = !isDone && t.dueDate < todayKey;
        const extendsLeft = !!(t.scheduledDate && t.scheduledDate < wStart);
        const extendsRight = t.dueDate > wEnd;
        return { kind: "due", id: `${t.id}-${wStart}`, taskId: t.id, isDone, label: t.title, category: t.category || "", startCol, endCol, isOverdue, extendsLeft, extendsRight, dueDate: t.dueDate };
      })
      .filter((b) => b.endCol >= b.startCol);
    const ruleBars = [];
    if (projectRules) {
      Object.entries(projectRules).forEach(([ruleKey, rule]) => {
        if (!rule || rule.recurrence === "none" || !rule.showRepeatBar) return;
        if (rule.recurrenceEnd && wStart > rule.recurrenceEnd) return;
        if (rule.recurrenceStart && wEnd < rule.recurrenceStart) return;
        const { category, project } = (() => { const [cat, ...rest] = ruleKey.split("::"); return { category: cat, project: rest.join("::") }; })();
        const isRangeBar = rule.recurrence === "monthlyDateRange" || (rule.recurrence === "monthlyDate" && rule.recurrenceDateTo != null);
        if (isRangeBar) {
          const from = rule.recurrence === "monthlyDateRange" ? Number(rule.recurrenceDateFrom ?? 1) : Number(rule.recurrenceDate ?? 1);
          const to = Number(rule.recurrenceDateTo ?? 1);
          const matchingKeys = wDays.filter((d) => {
            const dd = d.getDate();
            const match = from <= to ? dd >= from && dd <= to : dd >= from || dd <= to;
            const key = toDateKey(d);
            if (rule.recurrenceStart && key < rule.recurrenceStart) return false;
            if (rule.recurrenceEnd && key > rule.recurrenceEnd) return false;
            return match;
          }).map(toDateKey);
          if (matchingKeys.length === 0) return;
          const startCol = toCol(matchingKeys[0]);
          const endCol = toCol(matchingKeys[matchingKeys.length - 1]);
          ruleBars.push({ kind: "repeat", id: `rule-${ruleKey}-${wStart}`, label: project, category, startCol, endCol, rangeEndDay: to, extendsLeft: startCol === 0 && matchingKeys[0] === wKeys[0], extendsRight: endCol === 5 && matchingKeys[matchingKeys.length - 1] === wKeys[5] && to !== wDays[Math.min(5, wDays.length - 1)].getDate() });
        } else {
          wDays.forEach((d, i) => {
            const key = toDateKey(d);
            if (!ruleMatchesWeekday(rule, d, key)) return;
            const col = Math.min(i, 5);
            ruleBars.push({ kind: "repeat", id: `rule-${ruleKey}-${key}`, label: project, category, startCol: col, endCol: col, extendsLeft: false, extendsRight: false });
          });
        }
      });
    }
    return [...dueBars, ...ruleBars];
  };

  const renderBarRow = (bars, wDays = weekDays) => {
    if (bars.length === 0) return null;
    const dayKeys = wDays.map(toDateKey);
    return (
      <div className="mb-2 grid gap-x-1 gap-y-1" style={{ gridTemplateColumns: "repeat(6, minmax(0, 1fr))" }}>
        {bars.map((bar) => (
          <SpanBar
            key={bar.id}
            bar={{ ...bar, gridStart: bar.startCol + 1 }}
            span={bar.endCol - bar.startCol + 1}
            leftRound={bar.extendsLeft}
            rightRound={bar.extendsRight}
            tone={categoryTone(bar.category).tag}
            chipTone={categoryTone(bar.category)}
            dayKeys={dayKeys}
            colOffset={0}
            cols={6}
            onChange={setSpanEdge}
            onDone={(id) => { const t = tasks.find((x) => x.id === id); if (t) toggleDone(t); }}
            onMoveToDay={moveBarToDay}
            onRename={(id, title) => upsertTask({ id, title })}
          />
        ))}
      </div>
    );
  };

  const dayColPropsFor = (wDays, i, stacked = false) => {
    const date = wDays[i];
    const dateKey = toDateKey(date);
    return {
      key: dateKey, dateKey, label: DAY_LABELS[i], date,
      isToday: dateKey === todayKey, isSat: i === 5, isSun: i === 6, stacked,
      tasks: rootTasksForDay({ tasks, projectRules, dateKey, date, todayKey }),
      allTasks: tasks,
      childrenOf,
      newTitle: newTitles[dateKey] || "",
      setNewTitle: (v) => setNewTitles((prev) => ({ ...prev, [dateKey]: v })),
      onAdd: (title) => handleAdd(dateKey, title),
      toggleDone, upsertTask, removeTask, categoryTone, setSelectedTaskId, selectedTaskId, projectRules, flatView, setSelectedProject, addTask,
    };
  };

  const firstDay = weekDays[0];
  const lastDay = weekDays[6];
  const headerLabel = forceMonth
    ? (() => { const end = new Date(weekDays[0]); end.setDate(end.getDate() + 27); return `${firstDay.getMonth()+1}/${firstDay.getDate()} - ${end.getMonth()+1}/${end.getDate()}`; })()
    : `${firstDay.getMonth() + 1}/${firstDay.getDate()} - ${lastDay.getMonth() + 1}/${lastDay.getDate()}`;

  return (
    <section ref={weekRef} data-week-cols={colsPerRow} className="rounded-lg border border-white/10 bg-white/[0.025] p-2">
      <div className="mb-2 flex flex-wrap items-center justify-between gap-2 border-b border-white/10 pb-1.5">
        <div className="flex items-center gap-2">
          <button
            onClick={() => forceMonth ? navigateMonth(-1) : setWeekOffset((v) => v - 1)}
            className="rounded border border-white/10 p-1.5 text-neutral-400 hover:bg-white/10 hover:text-neutral-200"
          >
            <ChevronLeft className="h-4 w-4" />
          </button>
          <span className="text-sm font-semibold text-neutral-300 min-w-[120px] text-center">{headerLabel}</span>
          <button
            onClick={() => forceMonth ? navigateMonth(1) : setWeekOffset((v) => v + 1)}
            className="rounded border border-white/10 p-1.5 text-neutral-400 hover:bg-white/10 hover:text-neutral-200"
          >
            <ChevronRight className="h-4 w-4" />
          </button>
        </div>
        <div className="flex items-center gap-2">
          {weekOffset !== 0 && (
            <button
              onClick={() => setWeekOffset(0)}
              className="text-xs text-neutral-500 hover:text-neutral-300"
            >
              {forceMonth ? "今日に戻す" : "今週に戻す"}
            </button>
          )}
          <button
            onClick={() => { setForceHorizontal((v) => !v); setForceMonth(false); }}
            title="7日横並び表示"
            className={classNames(
              "rounded border px-2 py-1 text-[11px] font-medium transition",
              forceHorizontal
                ? "border-cyan-400/40 bg-cyan-400/10 text-cyan-300"
                : "border-white/10 text-neutral-500 hover:bg-white/10 hover:text-neutral-300"
            )}
          >
            6d
          </button>
          <button
            onClick={() => { setForceMonth((v) => !v); setForceHorizontal(false); }}
            title="1か月表示"
            className={classNames(
              "rounded border px-2 py-1 text-[11px] font-medium transition",
              forceMonth
                ? "border-violet-400/40 bg-violet-400/10 text-violet-300"
                : "border-white/10 text-neutral-500 hover:bg-white/10 hover:text-neutral-300"
            )}
          >
            1m
          </button>
          <button
            onClick={() => setFlatView((v) => !v)}
            title="フラット表示（タスク名＋プロジェクトチップ）"
            className={classNames(
              "rounded border px-2 py-1 text-[11px] font-medium transition",
              flatView
                ? "border-rose-400/40 bg-rose-400/10 text-rose-300"
                : "border-white/10 text-neutral-500 hover:bg-white/10 hover:text-neutral-300"
            )}
          >
            flat
          </button>
        </div>
      </div>

      {/* 締め切り & リピートバー + 曜日カラム */}
      {forceMonth ? (
        /* 月ビュー: 各週をブロックとして縦積み */
        <div className="overflow-x-auto pb-2">
          <div className="min-w-[480px] flex flex-col gap-3">
            {(monthWeeks || []).map((wDays) => {
              const wBars = computeWeekBars(wDays);
              const wStart = toDateKey(wDays[0]);
              const wLabel = `${wDays[0].getMonth() + 1}/${wDays[0].getDate()}（${["日","月","火","水","木","金","土"][wDays[0].getDay()]}）〜`;
              return (
                <div key={wStart} className="border-t border-white/[0.06] pt-1.5">
                  <div className="mb-1 text-[10px] text-neutral-600">{wLabel}</div>
                  {renderBarRow(wBars, wDays)}
                  <div className="grid gap-1" style={{ gridTemplateColumns: "repeat(6, minmax(0, 1fr))" }}>
                    {[0, 1, 2, 3, 4].map((i) => <DayColumn key={i} {...dayColPropsFor(wDays, i, true)} />)}
                    <div className="flex flex-col gap-1">
                      {[5, 6].map((i) => <DayColumn key={i} {...dayColPropsFor(wDays, i, true)} />)}
                    </div>
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      ) : (() => {
        const allBars = computeWeekBars(weekDays);
        const barRow = renderBarRow(allBars);

        // 列グループ [groupStart, groupEnd] に対応するバーをスライスして描画
        const renderBarSlice = (groupStart, groupEnd) => {
          const groupSize = groupEnd - groupStart + 1;
          const dayKeys = weekDays.map(toDateKey);
          const sliceBars = allBars
            .filter((b) => b.endCol >= groupStart && b.startCol <= groupEnd)
            .map((b) => ({
              ...b,
              adjStart: Math.max(b.startCol, groupStart) - groupStart,
              adjEnd: Math.min(b.endCol, groupEnd) - groupStart,
              sliceExtendsLeft: b.startCol < groupStart,
              sliceExtendsRight: b.endCol > groupEnd,
            }));
          if (sliceBars.length === 0) return null;
          return (
            <div className="mb-1.5 grid gap-x-1 gap-y-1" style={{ gridTemplateColumns: `repeat(${groupSize}, minmax(0, 1fr))` }}>
              {sliceBars.map((bar) => (
                <SpanBar
                  key={bar.id}
                  bar={{ ...bar, gridStart: bar.adjStart + 1 }}
                  span={bar.adjEnd - bar.adjStart + 1}
                  leftRound={bar.extendsLeft || bar.sliceExtendsLeft}
                  rightRound={bar.extendsRight || bar.sliceExtendsRight}
                  tone={categoryTone(bar.category).tag}
                  chipTone={categoryTone(bar.category)}
                  dayKeys={dayKeys}
                  colOffset={groupStart}
                  cols={groupSize}
                  onChange={setSpanEdge}
                  onDone={(id) => { const t = tasks.find((x) => x.id === id); if (t) toggleDone(t); }}
                  onMoveToDay={moveBarToDay}
                  onRename={(id, title) => upsertTask({ id, title })}
                />
              ))}
            </div>
          );
        };

        const numGroups = Math.ceil(6 / colsPerRow);
        const responsiveGroups = Array.from({ length: numGroups }, (_, g) => {
          const groupStart = g * colsPerRow;
          const groupEnd = Math.min(groupStart + colsPerRow - 1, 5);
          return { groupStart, groupEnd };
        });

        return (
          <div className="pb-2">
            {forceHorizontal ? (
              <div className="overflow-x-auto">
                <div className="min-w-[480px]">
                  {barRow}
                  <div className="grid gap-1" style={{ gridTemplateColumns: "repeat(6, minmax(0, 1fr))" }}>
                    {[0, 1, 2, 3, 4].map((i) => <DayColumn key={i} {...dayColPropsFor(weekDays, i, true)} />)}
                    <div className="flex flex-col gap-1">
                      {[5, 6].map((i) => <DayColumn key={i} {...dayColPropsFor(weekDays, i, true)} />)}
                    </div>
                  </div>
                </div>
              </div>
            ) : (
              <>
                {barRow}
                <div className="flex flex-col gap-2">
                  {responsiveGroups.map(({ groupStart, groupEnd }) => {
                    const groupSize = groupEnd - groupStart + 1;
                    return (
                      <div key={groupStart} className="grid gap-1 min-w-0" style={{ gridTemplateColumns: `repeat(${groupSize}, minmax(0, 1fr))` }}>
                        {Array.from({ length: groupSize }, (_, j) => {
                          const dayIdx = groupStart + j;
                          if (dayIdx === 5) {
                            return (
                              <div key="satsu" className="flex flex-col gap-1">
                                <DayColumn {...dayColPropsFor(weekDays, 5, true)} />
                                <DayColumn {...dayColPropsFor(weekDays, 6, true)} />
                              </div>
                            );
                          }
                          return <DayColumn key={dayIdx} {...dayColPropsFor(weekDays, dayIdx)} />;
                        })}
                      </div>
                    );
                  })}
                </div>
              </>
            )}
          </div>
        );
      })()}
    </section>
  );
}

function TrayTask({ task, listNumber, depth = 0, toggleDone, upsertTask, removeTask, setSelectedTaskId, selectedTaskId, onIndent, onOutdent, childrenOf, selectMode = false }) {
  // トグルにして閉じているあいだは、ぶら下がりを隠す
  const folded = useFolded(task);
  const isDone = task.status === "完了";
  const children = childrenOf?.(task.id) || [];

  return (
    <div style={depth > 0 ? { marginLeft: depth * 12 } : undefined}>
      <TaskBlock
        task={task}
        listNumber={listNumber}
        dragId={`traytask-${task.id}`}
        dragData={{ type: "task", id: task.id }}
        dropId={`traytask-drop-${task.id}`}
        dropData={{ type: "task", id: task.id }}
        dragDisabled={selectMode}
        upsertTask={upsertTask}
        removeTask={removeTask}
        setSelectedTaskId={setSelectedTaskId}
        // タイトルを確定してから親子を変える。同じ tick で2回書くと
        // 後の書き込みが前を消すので、間に1フレーム挟む。
        onTab={(e, { draft, keepEditing }) => {
          const isShift = e.shiftKey;
          const clean = draft.trim();
          if (clean && clean !== task.title) upsertTask({ id: task.id, title: clean });
          setTimeout(() => {
            if (isShift) onOutdent?.(); else onIndent?.();
            keepEditing();
          }, 0);
        }}
        rowClassName={(b) => classNames(
          "flex items-start gap-1 rounded px-1.5 py-1 text-[12.5px] transition",
          b.focusRingClass,
          selectMode ? "cursor-pointer" : b.editing ? "cursor-text" : "cursor-grab",
          b.isSelected ? "bg-accent-500/[0.12] ring-1 ring-inset ring-accent-400/30" : selectedTaskId === task.id && "bg-white/[0.09]",
          b.editing && "bg-white/[0.07]",
          b.isDragging && "opacity-30",
          b.isOver && !b.isDragging && "ring-1 ring-inset ring-white/20 bg-white/[0.05]",
        )}
        textareaClassName={() => "ts-row-text w-full resize-none overflow-hidden rounded border-b border-white/25 bg-transparent text-[12.5px] font-medium ts-text outline-none"}
        titleClassName={(b) => classNames(
          "ts-row-text min-w-0 flex-1 break-words [overflow-wrap:anywhere] text-[12.5px] ts-text",
          "cursor-pointer",
          isDone && "line-through opacity-40",
        )}
        leading={(b) => selectMode ? (
          <button onClick={(e) => { e.stopPropagation(); b.blockProps.onClick(); }} className="mt-0.5 shrink-0 text-neutral-500 transition hover:text-accent-300">
            <CheckSquare className={classNames("h-3 w-3", b.isSelected && "text-accent-400")} />
          </button>
        ) : (
          <button
            onClick={(e) => { e.stopPropagation(); toggleDone(task); }}
            aria-label={isDone ? "未完了に戻す" : "完了にする"}
            className={classNames("mt-0.5 shrink-0 transition", isDone ? "text-accent-400" : "text-neutral-600 hover:text-neutral-300")}
          >
            {isDone ? <CheckCircle2 className="h-3 w-3" /> : <Circle className="h-3 w-3" />}
          </button>
        )}
        meta={() => task.pinnedDate && (
          <div className="flex items-center gap-0.5 text-[9px] text-amber-300/80">
            <Pin className="h-2.5 w-2.5" />
            <span>{task.pinnedDate.slice(5).replace("-", "/")}</span>
          </div>
        )}
      />
      {!folded && children.map((child, idx) => (
        <TrayTask
          key={child.id}
          listNumber={numberedIndex(children, idx)}
          task={child}
          depth={depth + 1}
          toggleDone={toggleDone}
          upsertTask={upsertTask}
          removeTask={removeTask}
          setSelectedTaskId={setSelectedTaskId}
          selectedTaskId={selectedTaskId}
          childrenOf={childrenOf}
          selectMode={selectMode}
          onIndent={() => {
            if (idx === 0) return;
            upsertTask({ id: child.id, parentId: children[idx - 1].id });
          }}
          onOutdent={() => {
            upsertTask({ id: child.id, parentId: task.parentId || null });
          }}
        />
      ))}
    </div>
  );
}

// 7days の行。today の画面も同じものを使う。操作をそこだけ作り直すと、
// 編集・追加・種別の変更といった「タスクビューでできること」がすぐ食い違う。
// big は大きく出すとき、idPrefix と editScope は同じ行が二画面に出るとき用。
function DayTask({ task, listNumber, depth = 0, hideProject = false, childrenOf, categoryTone, toggleDone, upsertTask, removeTask, setSelectedTaskId, selectedTaskId, onIndent, onOutdent, dayDateKey, autoFocusEnd, onFocusEndDone, onDeleteFocusPrev, showProjectChip, addTask, siblings = [], idx = 0, big = false, idPrefix = "daytask", editScope = "main" }) {
  const tone = categoryTone(task.category);
  const isDone = task.status === "完了";
  const children = childrenOf?.(task.id) || [];
  // トグルにして閉じているあいだは、ぶら下がりを隠す
  const folded = useFolded(task);
  const { markForEdit } = useBlockEdit();
  // 名前の後ろに出す札
  const taskIndex = React.useContext(TaskMapContext);
  const pjTag = pjTagOfTask(task, taskIndex);
  const showProject = !!task.project && !hideProject && (showProjectChip || depth === 0);

  // 本文と同じ操作感にするぶん、ブロックの操作も同じだけ用意する。
  // 渡し忘れると、Enter も行頭 Backspace も黙って何も起きない。
  const enterBlock = (t, before, after = "") => {
    upsertTask?.({ id: t.id, title: normalizeBlockText(before ?? t.title) });
    const made = addTask?.({
      title: after, blockText: true, allowEmpty: true, plain: true,
      scheduledDate: dayDateKey || "", parentId: t.parentId || null,
      afterId: t.id, silent: true,
    });
    if (made) markForEdit?.(made.id, !!after);
  };
  const mergeBack = (t, draft) => {
    const prev = siblings[idx - 1];
    if (!prev) {
      // 前の兄弟がいないときは、空なら消えるだけ（Notion と同じ）。
      // ただし子の先頭なら、親へカーソルを戻してそのまま書き続けられるようにする。
      if (!String(draft || "").trim()) {
        removeTask?.(t.id);
        if (t.parentId) markForEdit?.(t.parentId, true);
      }
      return;
    }
    const merged = (prev.title || "") + (draft || "");
    upsertTask?.({ id: prev.id, title: merged });
    removeTask?.(t.id);
    markForEdit?.(prev.id, true);
  };

  return (
    <div style={depth > 0 ? { marginLeft: depth * (big ? 14 : 12) } : undefined}>
      <TaskBlock
        task={task}
        listNumber={listNumber}
        editScope={editScope}
        dragId={`${idPrefix}-${task.id}`}
        dragData={{ type: "task", id: task.id }}
        dropId={`${idPrefix}-drop-${task.id}`}
        // 別タスクをこのタスクに重ねると親子化する（プロジェクトにも反映）
        dropData={{ type: "task-in-day", id: task.id }}
        upsertTask={upsertTask}
        removeTask={removeTask}
        autoFocusEnd={autoFocusEnd}
        onFocusEndDone={onFocusEndDone}
        // 7days だけは、空ブロックを消したら前の行を編集状態で末尾にカーソルを置いて開く
        onDeleteEmpty={(id) => onDeleteFocusPrev?.(id) === true}
        onEmptyBlur={() => removeTask?.(task.id)}
        onTab={(e, { draft, keepEditing }) => {
          const isShift = e.shiftKey;
          const clean = (draft || "").trim();
          if (clean && clean !== task.title) upsertTask?.({ id: task.id, title: clean });
          if (isShift) onOutdent?.(); else onIndent?.();
          keepEditing();
        }}
        setSelectedTaskId={setSelectedTaskId}
        extraProps={{ "data-daytask": "true" }}
        // 7days も本文と同じ操作感にする。クリックで書き始められ、
        // Esc で選択、Enter はカーソルのところで割れる。
        notionMode
        onEnterBlock={enterBlock}
        onMergeBack={mergeBack}
        compactGutter
        rowClassName={(b) => classNames(
          big
            ? "flex items-start gap-2.5 rounded-lg px-3 py-1.5 text-[15px] transition hover:bg-white/[0.07] outline-none"
            : "flex items-start gap-1 rounded px-1.5 py-1 text-[11px] transition hover:bg-white/[0.07] outline-none",
          b.focusRingClass,
          b.editing ? "cursor-text" : "cursor-grab",
          b.isSelected && "bg-accent-500/[0.12] ring-1 ring-inset ring-accent-400/40",
          selectedTaskId === task.id && "bg-white/[0.09]",
          // 子にするときだけ枠で囲む。前後に差し込むときは線を出すので、
          // 両方出すとどちらに入るのか分からなくなる。
          b.isOver && b.dropHint !== "top" && b.dropHint !== "bottom" && "ring-1 ring-inset ring-cyan-300/40 bg-cyan-300/[0.06]",
          b.dropHint === "top" || b.dropHint === "bottom" ? "relative" : null,
          b.isDragging && "opacity-30",
        )}
        textareaClassName={() => classNames(
          "ts-row-text w-full resize-none overflow-hidden rounded border-b border-white/25 bg-transparent font-medium ts-text outline-none",
          big ? "text-[18px] leading-[1.25] sm:text-[22px]" : "text-[12.5px] leading-[1.35]",
        )}
        titleClassName={(b) => classNames(
          "ts-row-text break-words [overflow-wrap:anywhere] font-medium ts-text",
          // 名前のすぐ後ろに札を並べるため、行の中に流す
          (task.project || pjTag) && "inline",
          big ? "text-[18px] leading-[1.25] sm:text-[22px]" : "text-[12.5px] leading-[1.35]",
          "cursor-pointer",
          isDone && "line-through opacity-40",
        )}
        titleAttrs={() => ({ title: "ダブルクリックで名前を編集" })}
        leading={() => (
          <button
            onClick={(e) => { e.stopPropagation(); toggleDone(task); }}
            aria-label={isDone ? "未完了に戻す" : "完了にする"}
            className={classNames("mt-0.5 shrink-0 transition", isDone ? "text-accent-400" : "text-neutral-600 hover:text-neutral-300")}
          >
            {isDone
              ? <CheckCircle2 className={big ? "h-6 w-6" : "h-3 w-3"} />
              : <Circle className={big ? "h-6 w-6" : "h-3 w-3"} />}
          </button>
        )}
        // 名前のすぐ後ろに札を並べる。
        //   もといた PJ の箱の札 … 見出しの色（箱から 7days へ持ってきたもの）
        //   プロジェクトの札     … カテゴリの色（プロジェクトの束の中では見出しと同じなので出さない）
        titleExtra={() => (
          <TaskChips pjTag={pjTag} project={showProject ? task.project : ""} tone={tone} big={big} />
        )}
      />
      {!folded && children.map((child, i) => (
        <DayTask
          key={child.id}
          listNumber={numberedIndex(children, i)}
          task={child}
          depth={depth + 1}
          addTask={addTask}
          siblings={children}
          idx={i}
          big={big}
          idPrefix={idPrefix}
          editScope={editScope}
          dayDateKey={dayDateKey}
          childrenOf={childrenOf}
          categoryTone={categoryTone}
          toggleDone={toggleDone}
          upsertTask={upsertTask}
          removeTask={removeTask}
          setSelectedTaskId={setSelectedTaskId}
          selectedTaskId={selectedTaskId}
          dayDateKey={dayDateKey}
          onIndent={() => {
            const idx = children.findIndex((t) => t.id === child.id);
            if (idx <= 0) return;
            upsertTask({ id: child.id, parentId: children[idx - 1].id });
          }}
          onOutdent={() => {
            upsertTask({ id: child.id, parentId: task.parentId || null, scheduledDate: dayDateKey || "" });
          }}
        />
      ))}
    </div>
  );
}

function DayProjectGroup({ g, tone, collapsed, onToggle, childrenOf, categoryTone, toggleDone, upsertTask, setSelectedTaskId, selectedTaskId, dateKey, onIndent, onOutdent, focusEndId, onFocusEndDone, onDeleteFocusPrev, onOpenInspector, addTask }) {
  const { setNodeRef, isOver } = useDroppable({
    id: `day-proj-drop-${dateKey}-${g.key}`,
    data: { type: "project", category: g.category, project: g.project },
  });
  return (
    <div ref={setNodeRef} className={classNames("rounded-md border px-1 py-0.5 transition", tone.panel, isOver && "ring-1 ring-inset ring-white/30 brightness-110")}>
      <div className="flex w-full items-center gap-1 px-0.5 py-0.5">
        <button onClick={onToggle} className="shrink-0 text-neutral-500 hover:text-neutral-300">
          {collapsed ? <ChevronRight className="h-3 w-3" /> : <ChevronDown className="h-3 w-3" />}
        </button>
        <button onClick={onOpenInspector} className={classNames("min-w-0 flex-1 truncate text-left text-[10px] font-semibold hover:underline", tone.accent)}>
          {g.project || g.category}
        </button>
        {g.items.some((t) => t.__ghost) && <span className="shrink-0 text-[9px] text-neutral-400">↺</span>}
        <span className="shrink-0 text-[9px] text-neutral-500">{g.items.length}</span>
      </div>
      {!collapsed && (
        <div className="flex flex-col gap-0.5">
          {g.items.map((task, i) => (
            <DayTask key={task.id} listNumber={numberedIndex(g.items, i)} task={task} addTask={addTask} siblings={g.items} idx={i} hideProject childrenOf={childrenOf} categoryTone={categoryTone} toggleDone={toggleDone} upsertTask={upsertTask} setSelectedTaskId={setSelectedTaskId} selectedTaskId={selectedTaskId} dayDateKey={dateKey} onIndent={() => onIndent(task.id)} onOutdent={() => onOutdent(task.id)} autoFocusEnd={focusEndId === task.id} onFocusEndDone={onFocusEndDone} onDeleteFocusPrev={onDeleteFocusPrev} />
          ))}
        </div>
      )}
    </div>
  );
}

// zoneKey: 同じ日を2か所（7days とブロック）に出すので、置き場の名札を分ける。
function DayColumn({ dateKey, label, date, isToday, isSat, isSun, stacked = false, tasks, allTasks, childrenOf, newTitle, setNewTitle, onAdd, toggleDone, upsertTask, removeTask, categoryTone, setSelectedTaskId, selectedTaskId, projectRules, flatView, setSelectedProject, zoneKey = "week", addTask }) {
  const { setNodeRef, isOver } = useDroppable({ id: `day-col-${zoneKey}-${dateKey}`, data: { type: "day-column", date: dateKey, label } });
  // 日付のところに落とすと「終日」の帯になる。列の中に落とすのとは別の置き場。
  const { setNodeRef: headRef, isOver: headOver } = useDroppable({
    id: `day-head-${zoneKey}-${dateKey}`, data: { type: "day-header", date: dateKey, label },
  });
  const [collapsedProj, setCollapsedProj] = useState({});
  const [focusEndId, setFocusEndId] = useState(null);
  const addInputRef = useRef(null);


  // プロジェクト所属タスクはプロジェクトごとにまとめ、それ以外(plain)はフラット表示
  const pgMap = new Map();
  const plainTasks = [];
  for (const t of tasks) {
    const key = `${t.category}::${t.project}`;
    // 繰り返しルールに登録されているプロジェクトのみグループ化
    if (t.category && t.project && projectRules?.[key]) {
      if (!pgMap.has(key)) {
        pgMap.set(key, { key, category: t.category, project: t.project, items: [] });
      }
    } else {
      plainTasks.push(t);
    }
  }
  // 繰り返しルールがマッチする日に、実タスクがあるプロジェクトのグループを確保
  const src = allTasks || tasks;
  if (projectRules && date) {
    Object.entries(projectRules).forEach(([ruleKey, rule]) => {
      if (pgMap.has(ruleKey)) return;
      if (!ruleMatchesWeekday(rule, date, dateKey)) return;
      const [cat, ...rest] = ruleKey.split("::");
      const proj = rest.join("::");
      pgMap.set(ruleKey, { key: ruleKey, category: cat, project: proj, items: [] });
    });
  }
  // プロジェクトグループのタスク一覧はallTasksから全件引く（PJボードと同じ表示）
  pgMap.forEach((g) => {
    g.items = src.filter((t) => !t.archived && !t.plain && !t.parentId && t.category === g.category && t.project === g.project);
  });
  // 並び順: 時刻未設定プロジェクト → 時刻設定プロジェクト（時刻昇順）
  const projectGroups = [...pgMap.values()].sort((a, b) => {
    const ta = projectRules?.[a.key]?.recurrenceTime || "";
    const tb = projectRules?.[b.key]?.recurrenceTime || "";
    // 未設定("")は先頭、設定ありは後ろに（時刻昇順）
    if (!ta && !tb) return 0;
    if (!ta) return -1;
    if (!tb) return 1;
    return ta < tb ? -1 : ta > tb ? 1 : 0;
  });

  // Tab/Shift+Tab 用: 表示順のルートタスク一覧（plain → projectGroups の順）
  const allProjectTasks = (allTasks || []).filter((t) => !t.archived && !t.plain && !t.parentId);
  const flatRoots = flatView
    ? [...plainTasks, ...allProjectTasks]
    : [...plainTasks, ...projectGroups.flatMap((g) => g.items)];

  // 行き先を決められたかを返す。ここに載っているのはルートだけなので、
  // 子の行は呼び出し側（画面の並びの1つ上＝親）に任せる。
  const handleDeleteFocusPrev = (taskId) => {
    const idx = flatRoots.findIndex((t) => t.id === taskId);
    if (idx <= 0) return false;
    setFocusEndId(flatRoots[idx - 1].id);
    return true;
  };

  function makeIndent(taskId) {
    const idx = flatRoots.findIndex((t) => t.id === taskId);
    if (idx <= 0) return; // 先頭は親にできない
    const prev = flatRoots[idx - 1];
    upsertTask({ id: taskId, parentId: prev.id });
  }

  function makeOutdent(taskId) {
    upsertTask({ id: taskId, parentId: null, scheduledDate: dateKey });
  }

  const headColor = isToday
    ? "text-accent-300 border-accent-400"
    : isSun ? "text-rose-300 border-white/10"
    : isSat ? "text-sky-300 border-white/10"
    : "text-neutral-300 border-white/10";

  return (
    <div
      ref={setNodeRef}
      data-day-col={dateKey}
      className={classNames(
        "flex flex-col rounded-md p-1 transition",
        // 狭い画面では空の曜日に高さを取らせない。縦に積むので、
        // 1日あたり160pxもあると何も無い日を延々とスクロールすることになる。
        stacked ? "min-h-0 sm:min-h-[120px] md:min-h-[200px]" : "min-h-0 sm:min-h-[160px] md:min-h-[420px]",
        isOver ? "bg-white/[0.06]" : "bg-transparent",
      )}
    >
      {/* 日付ヘッダー（シンプルな下線のみ） */}
      <div
        ref={headRef}
        data-daycol-head
        data-day-head={dateKey}
        className={classNames(
          "mb-1 flex items-baseline gap-1.5 rounded-t px-1 transition",
          // 今日は下線を太くして目立たせる。太くしたぶん下の余白を詰めて、
          // ほかの日と行の高さをそろえる（1px+4px = 3px+2px）。
          isToday ? "border-b-[3px] pb-0.5" : "border-b pb-1",
          headColor,
          headOver && "bg-accent-400/20 ring-1 ring-accent-300/50",
        )}
      >
        <span className="text-sm font-bold">{label}</span>
        <span className="text-[10px] opacity-60">{date.getMonth() + 1}/{date.getDate()}</span>
        {headOver && <span className="ml-auto text-[9px] text-accent-100">終日にする</span>}
        {!headOver && isToday && <span className="ml-auto text-[9px] font-bold tracking-wide">TODAY</span>}
      </div>

      {/* タスク一覧 */}
      <div className="flex flex-col gap-1">
        {flatView ? (
          // Bモード: フラット表示（全タスク＋プロジェクトチップ）
          flatRoots.map((task, i) => (
            <DayTask key={task.id} listNumber={numberedIndex(flatRoots, i)} task={task} addTask={addTask} siblings={flatRoots} idx={i} childrenOf={childrenOf} categoryTone={categoryTone} toggleDone={toggleDone} upsertTask={upsertTask} removeTask={removeTask} setSelectedTaskId={setSelectedTaskId} selectedTaskId={selectedTaskId} dayDateKey={dateKey} onIndent={() => makeIndent(task.id)} onOutdent={() => makeOutdent(task.id)} autoFocusEnd={focusEndId === task.id} onFocusEndDone={() => setFocusEndId(null)} onDeleteFocusPrev={handleDeleteFocusPrev} showProjectChip />
          ))
        ) : (
          // Aモード: プロジェクトグループヘッダーあり（現状）
          <>
            {plainTasks.map((task, i) => (
              <DayTask key={task.id} listNumber={numberedIndex(plainTasks, i)} task={task} addTask={addTask} siblings={plainTasks} idx={i} childrenOf={childrenOf} categoryTone={categoryTone} toggleDone={toggleDone} upsertTask={upsertTask} removeTask={removeTask} setSelectedTaskId={setSelectedTaskId} selectedTaskId={selectedTaskId} dayDateKey={dateKey} onIndent={() => makeIndent(task.id)} onOutdent={() => makeOutdent(task.id)} autoFocusEnd={focusEndId === task.id} onFocusEndDone={() => setFocusEndId(null)} onDeleteFocusPrev={handleDeleteFocusPrev} />
            ))}
            {projectGroups.map((g) => (
              <DayProjectGroup
                addTask={addTask}
                key={g.key}
                g={g}
                tone={categoryTone(g.category)}
                collapsed={!!collapsedProj[g.key]}
                onToggle={() => setCollapsedProj((p) => ({ ...p, [g.key]: !p[g.key] }))}
                childrenOf={childrenOf}
                categoryTone={categoryTone}
                toggleDone={toggleDone}
                upsertTask={upsertTask}
                setSelectedTaskId={setSelectedTaskId}
                selectedTaskId={selectedTaskId}
                dateKey={dateKey}
                onIndent={makeIndent}
                onOutdent={makeOutdent}
                focusEndId={focusEndId}
                onFocusEndDone={() => setFocusEndId(null)}
                onDeleteFocusPrev={handleDeleteFocusPrev}
                onOpenInspector={setSelectedProject ? () => setSelectedProject({ category: g.category, project: g.project }) : undefined}
              />
            ))}
          </>
        )}
      </div>

      {/* 追加入力（最後のタスクのすぐ下） */}
      <div className="mt-0.5 flex gap-1">
        <AddBlockInput
          inputRef={addInputRef}
          value={newTitle}
          onChange={setNewTitle}
          onSubmit={(title) => { const t = onAdd(title); setTimeout(() => addInputRef.current?.focus(), 0); return t; }}
          placeholder="追加…"
          className="w-full rounded border border-transparent bg-transparent px-1.5 py-1 text-[10px] outline-none placeholder:text-neutral-700 focus:border-white/20 focus:bg-white/[0.025]"
        />
        <button onClick={onAdd} className="rounded border border-white/5 px-1.5 py-1 text-neutral-500 hover:bg-white/10 hover:text-neutral-200">
          <Plus className="h-3 w-3" />
        </button>
      </div>
    </div>
  );
}

function CalendarView({ month, setMonth, tasks, projectRules, categoryTone, setSelectedTaskId, setSelectedProject }) {
  const [open, setOpen] = useState(true);
  const first = new Date(month.getFullYear(), month.getMonth(), 1);
  const start = new Date(first);
  start.setDate(first.getDate() - first.getDay());
  const days = Array.from({ length: 42 }, (_, i) => {
    const d = new Date(start);
    d.setDate(start.getDate() + i);
    return d;
  });
  const tasksByDate = useMemo(() => {
    const map = {};
    days.forEach((date) => {
      const key = toDateKey(date);
      map[key] = [];
      tasks.forEach((task) => {
        const exactDate = task.dueDate === key;
        // scheduledDate で配置された日に表示。legacy today は当日扱い
        const scheduledMatch = task.scheduledDate
          ? task.scheduledDate === key
          : (task.today && key === toDateKey(new Date()));
        const weeklyMatch = task.recurrence === "weekly" && Number(task.recurrenceDay) === date.getDay();
        const beforeEnd = !task.recurrenceEnd || key <= task.recurrenceEnd;
        if ((exactDate || scheduledMatch || (weeklyMatch && beforeEnd)) && !map[key].some((item) => item.id === task.id)) {
          map[key].push({ type: "task", ...task, calendarFromToday: scheduledMatch });
        }
      });
      Object.entries(projectRules || {}).forEach(([ruleKey, rule]) => {
        const info = projectLabelFromKey(ruleKey);
        const ruleMatch = matchesProjectRule(rule, date);
        if (ruleMatch) {
          const projectTasks = tasks
            .filter((task) => task.category === info.category && task.project === info.project)
            .sort((a, b) => {
              if (!a.parentId && b.parentId) return -1;
              if (a.parentId && !b.parentId) return 1;
              return a.title.localeCompare(b.title, "ja");
            });
          map[key].push({
            type: "project",
            id: `project-${ruleKey}-${key}`,
            category: info.category,
            project: info.project,
            title: info.project,
            tasks: projectTasks,
          });
        }
      });
    });
    return map;
  }, [tasks, projectRules, month]);
  const monthLabel = `${month.getFullYear()}-${String(month.getMonth() + 1).padStart(2, "0")}`;
  const todayKey = toDateKey(new Date());

  return (
    <section className="rounded-lg border border-white/10 bg-white/[0.025] p-2">
      <div className="mb-2 flex flex-wrap items-center justify-between gap-2 border-b border-white/10 pb-1.5">
        <button onClick={() => setOpen((value) => !value)} className="flex items-center gap-2 text-left text-sm font-semibold text-neutral-300">
          {open ? <ChevronDown className="h-4 w-4 text-neutral-500" /> : <ChevronRight className="h-4 w-4 text-neutral-500" />}
          <CalendarDays className="h-4 w-4" />
          Calendar
          <span className="text-[11px] text-neutral-500">{monthLabel}</span>
        </button>
        <div className="flex items-center gap-1">
          <button onClick={() => setMonth(new Date(month.getFullYear(), month.getMonth() - 1, 1))} className="rounded border border-white/10 px-1.5 py-1 text-neutral-400 hover:bg-white/10"><ChevronLeft className="h-4 w-4" /></button>
          <button onClick={() => setMonth(new Date())} className="rounded border border-white/10 px-2 py-1 text-[11px] text-neutral-400 hover:bg-white/10">Today</button>
          <button onClick={() => setMonth(new Date(month.getFullYear(), month.getMonth() + 1, 1))} className="rounded border border-white/10 px-1.5 py-1 text-neutral-400 hover:bg-white/10"><ChevronRight className="h-4 w-4" /></button>
        </div>
      </div>
      {open && (
      <div className="grid grid-cols-7 gap-px overflow-hidden rounded-md border border-white/10 bg-white/10 text-[10px] md:text-xs">
        {["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"].map((day) => <div key={day} className="ts-bg px-2 py-1 text-[10px] font-medium text-neutral-500">{day}</div>)}
        {days.map((d) => {
          const key = toDateKey(d);
          const list = tasksByDate[key] || [];
          const inMonth = d.getMonth() === month.getMonth();
          const isToday = key === todayKey;
          return (
            <div
              key={key}
              className={classNames(
                "min-h-[96px] ts-bg p-1 align-top md:min-h-[140px] md:p-1.5",
                !inMonth && "opacity-35",
                isToday && "relative ring-2 ring-accent-300/60 ring-inset bg-accent-300/[0.055]"
              )}
            >
              <div className={classNames("mb-1 flex items-center justify-between gap-1 text-[10px]", isToday ? "text-accent-100" : "text-neutral-500")}>
                <span className={classNames(isToday && "rounded-full bg-accent-300/20 px-1.5 py-0.5 font-semibold text-accent-100")}>{d.getDate()}</span>
                {isToday && <span className="rounded-full border border-accent-200/25 px-1.5 py-0.5 text-[9px] font-medium text-accent-100">Today</span>}
              </div>
              <div className="flex flex-col gap-1">
                {list.map((item) => (
                  item.type === "project" ? (
                    <div key={item.id} className={classNames("rounded border p-1 text-[10px]", categoryTone(item.category).tag)}>
                      <button
                        onClick={() => {
                          setSelectedTaskId(null);
                          setSelectedProject({ category: item.category, project: item.project });
                        }}
                        className="block w-full whitespace-normal break-words text-left font-semibold leading-snug"
                      >
                        ↺ {item.title}
                      </button>
                      <div className="mt-1 flex flex-col gap-0.5 border-l border-current/25 pl-1.5">
                        {(item.tasks || []).map((task) => (
                          <button
                            key={task.id}
                            onClick={() => setSelectedTaskId(task.id)}
                            className="whitespace-normal break-words rounded bg-black/15 px-1 py-0.5 text-left leading-snug opacity-90 hover:bg-black/25"
                          >
                            {task.parentId ? "↳ " : "・"}{task.title}
                          </button>
                        ))}
                      </div>
                    </div>
                  ) : (
                    <button
                      key={item.id}
                      onClick={() => setSelectedTaskId(item.id)}
                      className={classNames("whitespace-normal break-words rounded border px-1.5 py-0.5 text-left text-[10px] leading-snug", categoryTone(item.category || "").tag)}
                    >
                      {item.calendarFromToday ? "Today / " : item.recurrence === "weekly" ? "↺ " : ""}{item.title}
                    </button>
                  )
                ))}
              </div>
            </div>
          );
        })}
      </div>
      )}
    </section>
  );
}


function TaskInspector({ task, taskMap, categories, projectsByCategory, upsertTask, removeTask, addTask, onClose }) {
  const [subTitle, setSubTitle] = useState("");
  if (!task) return null;
  const parent = task.parentId ? taskMap.get(task.parentId) : null;
  const siblingProjects = projectsByCategory[task.category] || [];
  function createSubTask() {
    // 子の一覧の下の欄から足すので、いちばん下の子にする
    const created = addTask({ title: subTitle, parentId: task.id, atEnd: true });
    if (created) setSubTitle("");
  }
  return (
    <aside className="fixed bottom-0 right-0 z-40 max-h-[78vh] w-full overflow-y-auto rounded-t-2xl border-t border-white/10 ts-bg-veil p-3 shadow-2xl backdrop-blur md:top-[56px] md:max-h-[calc(100vh-56px)] md:w-[360px] md:max-w-[360px] md:rounded-none md:border-l md:border-t-0">
      <div className="mb-3 flex items-start justify-between gap-3">
        <div className="min-w-0 flex-1">
          <textarea
            value={task.title}
            onChange={(event) => upsertTask({ id: task.id, title: event.target.value })}
            onInput={(event) => { event.target.style.height = "auto"; event.target.style.height = event.target.scrollHeight + "px"; }}
            ref={(el) => { if (el) { el.style.height = "auto"; el.style.height = el.scrollHeight + "px"; } }}
            rows={1}
            className="w-full resize-none overflow-hidden bg-transparent text-base font-semibold tracking-tight outline-none leading-snug"
          />
        </div>
        <button onClick={onClose} className="rounded-full border border-white/10 p-1.5 text-neutral-400 transition hover:bg-white/10 hover:ts-text"><X className="h-3.5 w-3.5" /></button>
      </div>
      <div className="space-y-2">
        <PropertyRow label="Category"><select value={task.category || ""} onChange={(event) => { const category = event.target.value; upsertTask({ id: task.id, category, project: category ? (projectsByCategory[category]?.[0] || task.project) : "", plain: !category }); }} className="min-w-0 w-full rounded-lg border border-white/10 bg-black/25 px-2 py-1.5 text-xs outline-none"><option value="">{NO_CATEGORY_LABEL}</option>{categories.map((cat) => <option key={cat.key} value={cat.key}>{cat.key}</option>)}</select></PropertyRow>
        <PropertyRow label="Project"><select value={task.project || ""} onChange={(event) => upsertTask({ id: task.id, project: event.target.value, plain: !task.category && !event.target.value })} className="min-w-0 w-full rounded-lg border border-white/10 bg-black/25 px-2 py-1.5 text-xs outline-none"><option value="">{task.category ? "（未選択）" : NO_CATEGORY_LABEL}</option>{siblingProjects.map((project) => <option key={project} value={project}>{project}</option>)}{task.project && !siblingProjects.includes(task.project) && <option value={task.project}>{task.project}</option>}</select></PropertyRow>
        <PropertyRow label="Status"><select value={task.status} onChange={(event) => upsertTask({ id: task.id, status: event.target.value })} className="min-w-0 w-full rounded-lg border border-white/10 bg-black/25 px-2 py-1.5 text-xs outline-none"><option>未着手</option><option>進行中</option><option>完了</option></select></PropertyRow>
        <PropertyRow label="Due"><DueDatePicker value={task.dueDate || ""} onChange={(v) => upsertTask({ id: task.id, dueDate: v })} /></PropertyRow>
        <PropertyRow label="Pin日"><DueDatePicker value={task.pinnedDate || ""} onChange={(v) => upsertTask({ id: task.id, pinnedDate: v })} /></PropertyRow>
        <PropertyRow label="Repeat">
          <div className="grid min-w-0 gap-1.5">
            <select value={task.recurrence || "none"} onChange={(event) => upsertTask({ id: task.id, recurrence: event.target.value, recurrenceDay: event.target.value === "weekly" ? Number(task.recurrenceDay ?? 3) : null })} className="min-w-0 w-full rounded-lg border border-white/10 bg-black/25 px-2 py-1.5 text-xs outline-none">
              <option value="none">なし</option>
              <option value="weekly">毎週</option>
            </select>
            {task.recurrence === "weekly" && (
              <div className="grid min-w-0 grid-cols-2 gap-1.5">
                <select value={Number(task.recurrenceDay ?? 3)} onChange={(event) => upsertTask({ id: task.id, recurrenceDay: Number(event.target.value) })} className="min-w-0 w-full rounded-lg border border-white/10 bg-black/25 px-2 py-1.5 text-xs outline-none">
                  <option value={0}>日曜</option>
                  <option value={1}>月曜</option>
                  <option value={2}>火曜</option>
                  <option value={3}>水曜</option>
                  <option value={4}>木曜</option>
                  <option value={5}>金曜</option>
                  <option value={6}>土曜</option>
                </select>
                <input type="date" value={task.recurrenceEnd || ""} onChange={(event) => upsertTask({ id: task.id, recurrenceEnd: event.target.value })} className="min-w-0 w-full rounded-lg border border-white/10 bg-black/25 px-2 py-1.5 text-xs outline-none" title="繰り返し終了日" />
              </div>
            )}
          </div>
        </PropertyRow>
        {(() => {
          const tdk = toDateKey(new Date());
          const wk = weekDateKeys(new Date());
          const tIsToday = schedIsToday(task, tdk);
          const tIsWeek = schedIsThisWeek(task, wk);
          return (
            <>
            </>
          );
        })()}
        <PropertyRow label="Parent"><div className="rounded-lg border border-white/10 bg-black/25 px-2 py-1.5 text-xs text-neutral-300">{parent ? parent.title : "親なし"}</div></PropertyRow>
        <PropertyRow label="Memo"><textarea value={task.memo || ""} onChange={(event) => upsertTask({ id: task.id, memo: event.target.value })} placeholder="メモ" rows={6} className="w-full resize-y rounded-lg border border-white/10 bg-black/25 px-2 py-1.5 text-xs leading-5 outline-none placeholder:text-neutral-600" /></PropertyRow>
      </div>
      <div className="mt-4 rounded-xl border border-white/10 bg-white/[0.03] p-3">
        <div className="mb-2 text-xs font-medium text-neutral-400">子タスクを追加</div>
        <div className="flex gap-1.5">
          <input value={subTitle} onChange={(event) => setSubTitle(event.target.value)} onKeyDown={(event) => event.key === "Enter" && createSubTask()} placeholder="子タスク名" className="min-w-0 flex-1 rounded-lg border border-white/10 bg-black/25 px-2 py-1.5 text-xs outline-none placeholder:text-neutral-600" />
          <button onClick={createSubTask} className="rounded-lg bg-white px-3 py-1.5 text-xs font-medium text-neutral-950">追加</button>
        </div>
      </div>
      <button onClick={() => removeTask(task.id)} className="mt-3 w-full rounded-xl border border-red-300/20 bg-red-400/10 px-3 py-2 text-xs text-red-100 transition hover:bg-red-400/15">Delete Task</button>
    </aside>
  );
}

function DueDatePicker({ value, onChange }) {
  const [open, setOpen] = useState(false);
  const ref = useRef(null);
  const todayKey = toDateKey(new Date());

  // 表示用の月（開いた時点のvalueまたは今月）
  const initMonth = () => {
    if (value) { const [y, m] = value.split("-"); return new Date(Number(y), Number(m) - 1, 1); }
    const n = new Date(); return new Date(n.getFullYear(), n.getMonth(), 1);
  };
  const [month, setMonth] = useState(initMonth);

  // 開くたびに月をリセット
  useEffect(() => { if (open) setMonth(initMonth()); }, [open]);

  // 外クリックで閉じる
  useEffect(() => {
    if (!open) return;
    function handler(e) { if (ref.current && !ref.current.contains(e.target)) setOpen(false); }
    document.addEventListener("mousedown", handler);
    return () => document.removeEventListener("mousedown", handler);
  }, [open]);

  const year = month.getFullYear();
  const mon = month.getMonth();
  const first = new Date(year, mon, 1);
  const startDow = first.getDay();
  const daysInMonth = new Date(year, mon + 1, 0).getDate();
  const cells = Array.from({ length: Math.ceil((startDow + daysInMonth) / 7) * 7 }, (_, i) => {
    const d = i - startDow + 1;
    return d >= 1 && d <= daysInMonth ? d : null;
  });

  const displayLabel = value
    ? (() => { const [y, m, d] = value.split("-"); return `${y}/${m}/${d}`; })()
    : "日付を選択";

  return (
    <div className="relative" ref={ref}>
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        className={classNames(
          "flex w-full items-center gap-2 rounded-lg border px-2 py-1.5 text-xs transition",
          value ? "border-white/10 bg-black/25 text-neutral-200 hover:bg-black/40" : "border-white/10 bg-black/25 text-neutral-500 hover:bg-black/40"
        )}
      >
        <CalendarDays className="h-3.5 w-3.5 shrink-0 text-neutral-500" />
        <span className="flex-1 text-left">{displayLabel}</span>
        {value && (
          <span onClick={(e) => { e.stopPropagation(); onChange(""); }} className="shrink-0 text-neutral-600 hover:text-red-400 transition">
            <X className="h-3 w-3" />
          </span>
        )}
      </button>

      {open && (
        <div className="absolute left-0 top-full z-50 mt-1 w-64 rounded-xl border border-white/15 ts-surface p-3 shadow-2xl">
          {/* 月ナビ */}
          <div className="mb-2 flex items-center justify-between">
            <button onClick={() => setMonth(new Date(year, mon - 1, 1))} className="rounded p-1 text-neutral-400 hover:bg-white/10"><ChevronLeft className="h-3.5 w-3.5" /></button>
            <span className="text-xs font-semibold text-neutral-300">{year}年{mon + 1}月</span>
            <button onClick={() => setMonth(new Date(year, mon + 1, 1))} className="rounded p-1 text-neutral-400 hover:bg-white/10"><ChevronRight className="h-3.5 w-3.5" /></button>
          </div>
          {/* 曜日ヘッダ */}
          <div className="mb-1 grid grid-cols-7 text-center">
            {["日","月","火","水","木","金","土"].map((d, i) => (
              <div key={d} className={classNames("text-[10px] font-medium", i === 0 ? "text-rose-400" : i === 6 ? "text-sky-400" : "text-neutral-600")}>{d}</div>
            ))}
          </div>
          {/* 日付グリッド */}
          <div className="grid grid-cols-7 gap-px">
            {cells.map((d, i) => {
              if (!d) return <div key={i} />;
              const key = `${year}-${String(mon + 1).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
              const isToday = key === todayKey;
              const isSelected = key === value;
              const dow = i % 7;
              return (
                <button
                  key={key}
                  onClick={() => { onChange(key); setOpen(false); }}
                  className={classNames(
                    "rounded py-1 text-[11px] transition",
                    isSelected ? "bg-accent-500 font-semibold text-white" :
                    isToday ? "bg-accent-500/20 font-semibold text-accent-300 hover:bg-accent-500/30" :
                    dow === 0 ? "text-rose-300 hover:bg-white/10" :
                    dow === 6 ? "text-sky-300 hover:bg-white/10" :
                    "text-neutral-300 hover:bg-white/10"
                  )}
                >{d}</button>
              );
            })}
          </div>
          {/* Today shortcut */}
          <button
            onClick={() => { onChange(todayKey); setOpen(false); }}
            className="mt-2 w-full rounded-lg border border-accent-400/25 bg-accent-500/10 py-1 text-[11px] text-accent-300 transition hover:bg-accent-500/20"
          >今日</button>
        </div>
      )}
    </div>
  );
}

// Notion 風のドラッグ範囲選択（マーキー）。
// 余白から左ドラッグを始めたときだけ矩形を出し、重なったタスク／TRAY行を選択する。
// タスクカード上から始まったドラッグは dnd-kit の移動なので手を出さない。
function MarqueeSelect({ onSelect }) {
  const [rect, setRect] = useState(null);
  const startRef = useRef(null);

  useEffect(() => {
    function isInteractive(el) {
      return !!el.closest(
        "[data-draggable],[data-daytask],[data-task-id],[data-tray-id],[data-span-bar]," +
        // 前に出ているもの（ポップアップやメニュー）の上は、本文の空き地ではない。
        // ここを拾っていないと、後ろの一覧まで範囲選択が走る。
        "[data-quick-add-dialog],[data-block-menu],[data-format-bar],[role='dialog']," +
        // 枠と枠のあいだのつまみ。ここを掴むのは幅の調整で、範囲選択ではない。
        "[data-pane-handle]," +
        "button,input,textarea,select,a,[contenteditable='true']"
      );
    }

    function onPointerDown(e) {
      // 左ボタンのマウス操作のみ。タッチはスクロールを潰すので対象外。
      if (e.pointerType !== "mouse" || e.button !== 0) return;
      if (isInteractive(e.target)) return;
      startRef.current = { x: e.clientX, y: e.clientY };
    }

    function onPointerMove(e) {
      const s = startRef.current;
      if (!s) return;
      const dx = Math.abs(e.clientX - s.x);
      const dy = Math.abs(e.clientY - s.y);
      // 誤爆防止：一定距離動いてから矩形を出す
      if (!rect && dx < 5 && dy < 5) return;
      // ブラウザ標準の文字選択が走らないようにする
      document.body.style.userSelect = "none";
      document.body.style.webkitUserSelect = "none";
      window.getSelection()?.removeAllRanges();
      const r = {
        left: Math.min(s.x, e.clientX),
        top: Math.min(s.y, e.clientY),
        width: Math.abs(e.clientX - s.x),
        height: Math.abs(e.clientY - s.y),
      };
      setRect(r);

      const taskIds = [];
      const trayIds = [];
      document.querySelectorAll("[data-task-id],[data-tray-id]").forEach((el) => {
        const b = el.getBoundingClientRect();
        const hit = b.left < r.left + r.width && b.right > r.left &&
                    b.top < r.top + r.height && b.bottom > r.top;
        if (!hit) return;
        const tid = el.getAttribute("data-task-id");
        if (tid) taskIds.push(tid); else trayIds.push(el.getAttribute("data-tray-id"));
      });
      onSelect(taskIds, trayIds);
    }

    function onPointerUp() {
      startRef.current = null;
      setRect(null);
      document.body.style.userSelect = "";
      document.body.style.webkitUserSelect = "";
    }

    window.addEventListener("pointerdown", onPointerDown);
    window.addEventListener("pointermove", onPointerMove);
    window.addEventListener("pointerup", onPointerUp);
    return () => {
      window.removeEventListener("pointerdown", onPointerDown);
      window.removeEventListener("pointermove", onPointerMove);
      window.removeEventListener("pointerup", onPointerUp);
      document.body.style.userSelect = "";
      document.body.style.webkitUserSelect = "";
    };
  }, [rect, onSelect]);

  if (!rect) return null;
  return (
    <div
      data-marquee
      className="pointer-events-none fixed z-[250] rounded-sm border border-accent-400/70 bg-accent-400/10"
      style={{ left: rect.left, top: rect.top, width: rect.width, height: rect.height }}
    />
  );
}

// 画面スリープ防止。
// 本命は Screen Wake Lock API（iPadOS 16.4+ / Chrome / Edge）。
// iOS Safari は標準の PiP API を持たず webkitSetPresentationMode のみなので、
// Wake Lock が無い環境向けに PiP をフォールバックとして残す。
const hasWakeLock = typeof navigator !== "undefined" && "wakeLock" in navigator;
// WebKit（iPad/iPhone は Chrome も中身は WebKit）は昔からの
// webkitSetPresentationMode しか通らない。標準の API を名乗っていても、
// 作った映像（MediaStream）は「対応していない」と断ってくる。
// なので、webkit のやり方が使えるならそちらを先に選ぶ。
function pipFlavor() {
  if (typeof document === "undefined") return null;
  const v = document.createElement("video");
  if (typeof v.webkitSetPresentationMode === "function") return "webkit";
  if (document.pictureInPictureEnabled) return "standard";
  return null;
}

// 実際の映像で、どのやり方が使えるかを見る
function pipModeFor(video) {
  if (typeof video.webkitSetPresentationMode === "function"
      && (typeof video.webkitSupportsPresentationMode !== "function"
          || video.webkitSupportsPresentationMode("picture-in-picture"))) {
    return "webkit";
  }
  if (document.pictureInPictureEnabled && !video.disablePictureInPicture) return "standard";
  return null;
}

// 画面を保たせる設定。やり方は2つあり、別々に入／切できる。
//  1) Wake Lock：見ているあいだ画面を消させない。タブを離れると外れる。
//  2) Picture in Picture：小窓を出す。ほかの画面に移っても残るので、
//     Wake Lock が効かない機械（タブレットなど）はこちらが頼り。
function useKeepScreen(todayLeft = 0) {
  // 開いているあいだは画面を消さない、を既定にする。
  // わざわざ切ったときだけ覚えて、切れたままにする。
  const [awake, setAwake] = useState(() => {
    try { return localStorage.getItem(KEEP_AWAKE_KEY) !== "0"; } catch { return true; }
  });
  const [awakeFailed, setAwakeFailed] = useState(false);
  const [pip, setPip] = useState(false);
  const [pipFailed, setPipFailed] = useState("");
  // 小窓に対応していない機械だと分かったら、出し方を変える
  const [pipUnavailable, setPipUnavailable] = useState(() => {
    try { return localStorage.getItem(PIP_UNAVAILABLE_KEY) === "1"; } catch { return false; }
  });
  const sentinelRef = useRef(null);
  const videoRef = useRef(null);
  const rafRef = useRef(null);
  const noteRef = useRef("");
  const flavor = useMemo(pipFlavor, []);

  // 小窓に出す文字は、持ち直さずに書き換える（描画は毎フレーム読む）
  useEffect(() => {
    noteRef.current = todayLeft > 0 ? `今日 のこり ${todayLeft}` : "今日はおしまい";
  }, [todayLeft]);

  const releasePip = useCallback(() => {
    cancelAnimationFrame(rafRef.current);
    const v = videoRef.current;
    if (v) {
      try {
        if (flavor === "webkit" && v.webkitPresentationMode === "picture-in-picture") {
          v.webkitSetPresentationMode("inline");
        } else if (document.pictureInPictureElement === v) {
          document.exitPictureInPicture();
        }
      } catch { /* すでに閉じている */ }
      v.pause();
      v.remove();
      videoRef.current = null;
    }
  }, [flavor]);

  // Wake Lock はタブが背面に回ると自動解放される。戻ってきたら取り直す。
  // 読み込み直後も同じ道を通るので、覚えてある設定がそのまま効く。
  useEffect(() => {
    if (!awake || !hasWakeLock) return;
    let alive = true;
    async function acquire() {
      if (!alive || document.visibilityState !== "visible" || sentinelRef.current) return;
      try {
        sentinelRef.current = await navigator.wakeLock.request("screen");
        sentinelRef.current.addEventListener("release", () => { sentinelRef.current = null; });
        setAwakeFailed(false);
      } catch {
        // 黙って失敗すると、入っているつもりで画面が消える。表示で知らせる。
        setAwakeFailed(true);
      }
    }
    acquire();
    document.addEventListener("visibilitychange", acquire);
    // 「操作のあとでないと渡さない」機械もあるので、最初に触ったときにも取りにいく
    document.addEventListener("pointerdown", acquire);
    return () => {
      alive = false;
      document.removeEventListener("visibilitychange", acquire);
      document.removeEventListener("pointerdown", acquire);
    };
  }, [awake]);

  useEffect(() => () => {
    sentinelRef.current?.release().catch(() => {});
    releasePip();
  }, [releasePip]);

  function remember(on) {
    try { localStorage.setItem(KEEP_AWAKE_KEY, on ? "1" : "0"); } catch { /* 覚えられなくても動く */ }
  }

  async function startAwake() {
    setAwakeFailed(false);
    try {
      sentinelRef.current = await navigator.wakeLock.request("screen");
      sentinelRef.current.addEventListener("release", () => { sentinelRef.current = null; });
      setAwake(true);
      remember(true);
    } catch {
      setAwakeFailed(true);
    }
  }

  async function stopAwake() {
    try { await sentinelRef.current?.release(); } catch { /* noop */ }
    sentinelRef.current = null;
    setAwake(false);
    remember(false);
  }

  // 小窓は「押した直後」でないと開けない。await をひとつでも挟むと
  // その資格が切れて "not triggered by a user activation" で断られる。
  // そこで映像は先に作って流しておき、押した瞬間は頼むだけにする。
  const prepare = useCallback((useClip = false) => {
    if (videoRef.current) return videoRef.current;

    const video = document.createElement("video");
    video.muted = true;
    video.autoplay = true;
    video.loop = true;
    video.playsInline = true;
    video.setAttribute("playsinline", "");
    video.disablePictureInPicture = false;
    // 画面の外に置く。透明にすると「見えない映像」として断る機械がある
    video.style.cssText = "position:fixed;left:-9999px;top:0;width:320px;height:180px;";

    // Safari は作った映像（MediaStream）を小窓に出せない。
    // 「この映像は小窓に対応していない」と断られるので、小さな動画を回す。
    // 設定を開いた時点でも準備するため、未対応の映像APIで画面全体を落とさない。
    if (useClip || flavor === "webkit" || typeof HTMLCanvasElement.prototype.captureStream !== "function") {
      // 機械によって再生できる形が違う。出せるほうを選ぶ。
      const mp4 = video.canPlayType('video/mp4; codecs="avc1.42E01E"');
      video.src = `${import.meta.env.BASE_URL}keep-awake.${mp4 ? "mp4" : "webm"}`;
      video.preload = "auto";
      video.dataset.keepAwakeClip = "1";
      video.load();
    } else {
      const canvas = document.createElement("canvas");
      canvas.width = 320;
      canvas.height = 180;
      const ctx = canvas.getContext("2d");
      function draw() {
        const now = new Date();
        const t = [now.getHours(), now.getMinutes()].map((n) => String(n).padStart(2, "0")).join(":");
        ctx.fillStyle = "#0a0a0a";
        ctx.fillRect(0, 0, 320, 180);
        ctx.fillStyle = "#e5e5e5";
        ctx.font = "bold 64px monospace";
        ctx.textAlign = "center";
        ctx.textBaseline = "middle";
        ctx.fillText(t, 160, 76);
        ctx.fillStyle = "#a3a3a3";
        ctx.font = "16px sans-serif";
        ctx.fillText(noteRef.current, 160, 132);
        ctx.fillStyle = "#525252";
        ctx.font = "12px sans-serif";
        ctx.fillText("fragments", 160, 160);
        rafRef.current = requestAnimationFrame(draw);
      }
      draw(); // 1枚描いてから流す。空のまま渡すと中身が無いと断られる
      video.srcObject = canvas.captureStream(30);
    }

    document.body.appendChild(video);
    videoRef.current = video;
    video.play().catch(() => { /* 押したときに取り直す */ });
    return video;
  }, [flavor]);

  // 作った映像が断られたときに、小さな動画へ乗り換える
  function swapToClip() {
    cancelAnimationFrame(rafRef.current);
    const old = videoRef.current;
    if (old) { old.pause(); old.remove(); }
    videoRef.current = null;
    return prepare(true);
  }

  function watchLeaving(video) {
    if (flavor === "webkit") {
      video.addEventListener("webkitpresentationmodechanged", () => {
        if (video.webkitPresentationMode !== "picture-in-picture") setPip(false);
      });
    } else {
      video.addEventListener("leavepictureinpicture", () => setPip(false), { once: true });
    }
  }

  // 押した瞬間に呼ぶ。await を挟まない道を必ず通す。
  function startPip() {
    setPipFailed("");
    const video = prepare();
    if (!video) { setPipFailed("この機械では小窓を出せません"); return; }

    // 小窓そのものに対応していない機械（Android の Chrome など）は、
    // 何度押しても同じ。英語の文言を出し続けても仕方がないので、
    // 使えないことを覚えて、代わりの手を案内する。
    const fail = (e) => {
      const msg = e?.message || String(e) || "理由は分かりませんでした";
      if (/does not support|not supported|DisabledBySystem/i.test(msg)) {
        setPipUnavailable(true);
        try { localStorage.setItem(PIP_UNAVAILABLE_KEY, "1"); } catch { /* 覚えられなくても動く */ }
        // スリープ防止は使えることが多いので、そちらに切り替えておく
        if (hasWakeLock && !awake) startAwake();
        return;
      }
      setPipFailed(msg);
    };

    try {
      // 押した瞬間に、その映像で通るやり方を選ぶ
      if (pipModeFor(video) === "webkit") {
        video.play().catch(() => {});
        video.webkitSetPresentationMode("picture-in-picture");
        watchLeaving(video);
        setPip(true);
        return;
      }
      // ここで await しない。資格を持ったまま頼む。
      const req = video.requestPictureInPicture();
      watchLeaving(video);
      Promise.resolve(req).then(() => setPip(true)).catch((e) => {
        // 作った映像を断る機械がある。小さな動画に乗り換えてもう一度。
        const clip = video.dataset.keepAwakeClip ? video : swapToClip();
        const ask = () => {
          clip.play().catch(() => {});
          clip.requestPictureInPicture().then(() => { watchLeaving(clip); setPip(true); }).catch(() => fail(e));
        };
        if (clip.readyState >= 1 && clip.videoWidth) ask();
        else clip.addEventListener("loadedmetadata", ask, { once: true });
      });
    } catch (e) {
      fail(e);
    }
  }

  function stopPip() {
    const v = videoRef.current;
    try {
      if (flavor === "webkit" && v?.webkitPresentationMode === "picture-in-picture") {
        v.webkitSetPresentationMode("inline");
      } else if (document.pictureInPictureElement === v) {
        document.exitPictureInPicture();
      }
    } catch { /* すでに閉じている */ }
    setPip(false);
  }

  return { awake, awakeFailed, pip, pipFailed, pipUnavailable, startAwake, stopAwake, startPip, stopPip, prepare, flavor };
}

// 設定パネルの中の見た目。状態は App が持っているので、
// パネルを閉じても小窓やスリープ防止は切れない。
function KeepAwakeSetting({ keep }) {
  const { awake, awakeFailed, pip, pipFailed, pipUnavailable, startAwake, stopAwake, startPip, stopPip, prepare, flavor } = keep;
  // 開いた時点で映像を用意しておく。押してから作ると間に合わない。
  useEffect(() => { prepare(); }, [prepare]);

  const line = (key, label, on, failed, onClick, hint) => (
    <>
      <button
        data-keep-awake={key}
        onClick={onClick}
        className={classNames(
          "mb-1 flex w-full items-center justify-between gap-2 rounded border px-2 py-1.5 text-left text-xs transition",
          failed ? "border-red-400/40 bg-red-400/10 text-red-200"
          : on ? "border-accent-400/40 bg-accent-400/10 text-accent-200"
          : "border-white/10 bg-white/[0.03] text-neutral-400 hover:bg-white/[0.07]",
        )}
      >
        <span className="flex items-center gap-1.5"><Airplay className="h-3 w-3 shrink-0" /> {label}</span>
        <span className="shrink-0 text-[10px]">{failed ? "できなかった" : on ? "ON" : "OFF"}</span>
      </button>
      <div className={classNames("mb-2 text-[10px] leading-relaxed", failed ? "text-red-300/80" : "text-neutral-600")}>
        {failed && typeof failed === "string" ? `出せませんでした：${failed}` : hint}
      </div>
    </>
  );

  return (
    <div className="mb-3 border-t border-white/10 pt-3">
      <div className="mb-1.5 text-[11px] text-neutral-500">画面</div>
      {hasWakeLock && line(
        "wake", "開いているあいだ、画面を消さない", awake, awakeFailed,
        awake ? stopAwake : startAwake,
        "このアプリを開いているあいだ、画面が自動で消えないようにします。既定で入っています。ほかの画面に移ると一旦外れ、戻ってくると自動で入り直します。",
      )}
      {flavor && !pipUnavailable && line(
        "pip", "小窓（ピクチャインピクチャ）を出す", pip, pipFailed,
        pip ? stopPip : startPip,
        "時計と今日の残りを小窓で出しておきます。ほかの画面に移っても残るので、スリープ防止が効かない機械はこちらを。小窓を閉じると解除されます。",
      )}
      {flavor && pipUnavailable && (
        <div data-pip-unavailable className="mb-2 rounded border border-white/10 bg-white/[0.02] px-2 py-1.5 text-[10px] leading-relaxed text-neutral-500">
          この機械は小窓（ピクチャインピクチャ）に対応していませんでした。
          {hasWakeLock
            ? "上の「画面を自動でスリープさせない」を入れてあります。こちらは効くはずです。"
            : "画面が消えるときは、機械の側で画面が消えるまでの時間を延ばしてください。"}
        </div>
      )}
      {!hasWakeLock && !flavor && (
        <div className="mb-2 text-[10px] leading-relaxed text-neutral-600">
          この機械では、画面のスリープを止められません。
        </div>
      )}
    </div>
  );
}

function PropertyRow({ label, children }) {
  return (
    <div className="grid min-w-0 grid-cols-1 items-start gap-1 sm:grid-cols-[76px_minmax(0,1fr)] sm:gap-2">
      <div className="pt-1 text-[10px] font-medium uppercase tracking-wide text-neutral-600 sm:pt-2">{label}</div>
      <div className="min-w-0">{children}</div>
    </div>
  );
}

export default App;
