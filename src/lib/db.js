import { supabase, isSupabaseEnabled } from './supabase'
import { markBoot } from './boot-timing'
import { isPullPage, PULL_PAGE, PULL_MAX_PAGES } from './task-pull.js'

const nowMs = () => (typeof performance !== 'undefined' && performance.now ? performance.now() : Date.now())

const STORAGE_KEY = 'notion-like-taskdb-prototype-v4'

// あとから足した tasks の列。まだ ALTER TABLE していない環境でも同期全体が
// 落ちないよう、列が無いと分かった時点でその列を送るのをやめる。
const OPTIONAL_TASK_COLUMNS = {
  stock: { note: 'STOCK の在／不在', type: 'boolean not null default false' },
  stock_view_id: { note: 'どの STOCK ビューに入れたか', type: 'text' },
  style: { note: 'タスクごとの色・太さ', type: 'jsonb' },
  block_type: { note: '見出し・区切り線などのブロック種別', type: 'text' },
  canvas_x: { note: 'キャンバス上の位置', type: 'real' },
  canvas_y: { note: 'キャンバス上の位置', type: 'real' },
  page_id: { note: 'どのページに書かれたブロックか', type: 'text' },
  row_key: { note: '段組みの行', type: 'text' },
  col_index: { note: '段組みの列位置', type: 'integer not null default 0' },
  col_width: { note: '段組みの列幅（取り分）', type: 'real' },
  code_lang: { note: 'コードブロックの言語', type: 'text' },
  day_date: { note: '日付ブロックが見ている日', type: 'text' },
  // 並びのキー（分数インデックス）。文字コードの順で比べるので collate "C"。
  order_key: { note: '並び順（全端末で揃える）', type: 'text collate "C"' },
}

// 足りないと分かった列だけを足すと、次に別の機能を使ったときにまた出る。
// 一度で済むように、任意列はまとめて作る文を出す。
export function optionalColumnsSql() {
  return Object.entries(OPTIONAL_TASK_COLUMNS)
    .map(([name, { type }]) => `alter table tasks add column if not exists ${name} ${type};`)
    .join('\n')
}
const optionalColumnSupported = Object.fromEntries(
  Object.keys(OPTIONAL_TASK_COLUMNS).map((c) => [c, true])
)

// 未作成の列名を error から拾う。PostgREST は PGRST204 で列名を message に含める。
export function missingOptionalColumn(error) {
  if (!error) return null
  const text = `${error.message ?? ''} ${error.details ?? ''} ${error.hint ?? ''}`
  if (error.code !== 'PGRST204' && !/column/i.test(text)) return null
  // 長い名前から先に判定する（stock より stock_view_id を優先）
  const names = Object.keys(OPTIONAL_TASK_COLUMNS).sort((a, b) => b.length - a.length)
  return names.find((c) => optionalColumnSupported[c] && text.includes(c)) ?? null
}

// 列が足りないと分かったら落とす。落とせたら true（＝再試行する価値がある）。
// 無かった列を覚えておく。黙って落とすと、他の端末に伝わっていないことに
// 気づけないので、アプリ側から知らせられるようにする。
const missingColumns = new Set()
// その列が向こうにあるか（無いと分かった列は送らない）。
export function columnSupported(name) {
  return optionalColumnSupported[name] === true
}

export function getMissingOptionalColumns() {
  return [...missingColumns].map((name) => ({ name, note: OPTIONAL_TASK_COLUMNS[name]?.note || '' }))
}

function disableOptionalColumn(name) {
  if (!name || !optionalColumnSupported[name]) return false
  optionalColumnSupported[name] = false
  missingColumns.add(name)
  console.warn(`[db] tasks.${name} 列が無いため「${OPTIONAL_TASK_COLUMNS[name].note}」はこの端末内のみで保持されます`)
  return true
}

// --- camelCase <-> snake_case mappers ---

function taskToRow(t) {
  const row = {}
  if (optionalColumnSupported.stock) row.stock = t.stock ?? false
  if (optionalColumnSupported.stock_view_id) row.stock_view_id = t.stockViewId ?? null
  if (optionalColumnSupported.style) {
    row.style = t.style && Object.keys(t.style).length ? JSON.stringify(t.style) : null
  }
  if (optionalColumnSupported.block_type) row.block_type = t.blockType ?? 'task'
  if (optionalColumnSupported.canvas_x) row.canvas_x = t.canvasX ?? null
  if (optionalColumnSupported.canvas_y) row.canvas_y = t.canvasY ?? null
  if (optionalColumnSupported.page_id) row.page_id = t.pageId ?? null
  if (optionalColumnSupported.row_key) row.row_key = t.rowKey ?? null
  if (optionalColumnSupported.col_index) row.col_index = t.col ?? 0
  if (optionalColumnSupported.col_width) row.col_width = t.colWidth ?? null
  if (optionalColumnSupported.code_lang) row.code_lang = t.codeLang ?? ''
  if (optionalColumnSupported.day_date) row.day_date = t.dayDate ?? ''
  if (optionalColumnSupported.order_key) row.order_key = t.orderKey ?? null
  return {
    ...row,
    id: t.id,
    title: t.title ?? '',
    category: t.category ?? '',
    project: t.project ?? '',
    status: t.status ?? '未着手',
    today: t.today ?? false,
    today_order: t.todayOrder ?? null,
    this_week: t.thisWeek ?? false,
    weekly_order: t.weeklyOrder ?? null,
    parent_id: t.parentId ?? null,
    memo: t.memo ?? '',
    due_date: t.dueDate ?? '',
    recurrence: t.recurrence ?? 'none',
    recurrence_day: t.recurrenceDay ?? null,
    recurrence_end: t.recurrenceEnd ?? '',
    plain: t.plain ?? false,
    sort_order: t.sortOrder ?? null,
    archived: t.archived ?? false,
    scheduled_date: t.scheduledDate ?? '',
  }
}

export function rowToTask(r) {
  return {
    id: r.id,
    title: r.title,
    category: r.category,
    project: r.project,
    status: r.status,
    today: r.today,
    todayOrder: r.today_order,
    thisWeek: r.this_week,
    weeklyOrder: r.weekly_order,
    parentId: r.parent_id,
    memo: r.memo,
    dueDate: r.due_date,
    recurrence: r.recurrence,
    recurrenceDay: r.recurrence_day,
    recurrenceEnd: r.recurrence_end,
    plain: r.plain,
    sortOrder: r.sort_order ?? null,
    archived: r.archived ?? false,
    scheduledDate: r.scheduled_date ?? '',
    stock: r.stock ?? false,
    stockViewId: r.stock_view_id ?? null,
    style: parseStyle(r.style),
    blockType: r.block_type ?? 'task',
    canvasX: r.canvas_x ?? null,
    canvasY: r.canvas_y ?? null,
    pageId: r.page_id ?? null,
    rowKey: r.row_key ?? null,
    col: r.col_index ?? 0,
    colWidth: r.col_width ?? null,
    codeLang: r.code_lang ?? '',
    orderKey: r.order_key ?? null,
    dayDate: r.day_date ?? '',
  }
}

function parseStyle(raw) {
  if (!raw) return null
  if (typeof raw === 'object') return raw
  try { return JSON.parse(raw) } catch { return null }
}

function rowToCategory(r) {
  return { key: r.key, label: r.label, tone: r.tone }
}

// 繰り返しの予定を1件、置き場の行にする。キーは「色のキー::名前」。
function projectRuleToRow(key, rule) {
  const [category, ...rest] = String(key).split('::')
  return {
    id: key,
    category,
    project: rest.join('::'),
    recurrence: rule.recurrence ?? 'none',
    recurrence_day: rule.recurrenceDay ?? null,
    recurrence_date: rule.recurrenceDate ?? null,
    recurrence_week: rule.recurrenceWeek ?? null,
    recurrence_start: rule.recurrenceStart ?? '',
    recurrence_end: rule.recurrenceEnd ?? '',
    recurrence_time: rule.recurrenceTime ?? '',
    description: rule.description ?? '',
    color: rule.color ?? '',
    emoji: rule.emoji ?? '',
  }
}

function rowsToProjectRules(rows) {
  const rules = {}
  for (const r of rows) {
    const key = `${r.category}::${r.project}`
    rules[key] = {
      recurrence: r.recurrence,
      recurrenceDay: r.recurrence_day,
      recurrenceDate: r.recurrence_date,
      recurrenceWeek: r.recurrence_week,
      recurrenceStart: r.recurrence_start,
      recurrenceEnd: r.recurrence_end,
      recurrenceTime: r.recurrence_time ?? '',
      description: r.description ?? '',
      color: r.color ?? '',
      emoji: r.emoji ?? '',
    }
  }
  return rules
}

function trayToRow(item, index) {
  return {
    id: item.id,
    title: item.title,
    source: item.source ?? '',
    sort_order: item.sortOrder ?? index,
    created_at: item.createdAt ?? '',
  }
}

export function rowToTray(r) {
  return { id: r.id, title: r.title, source: r.source, createdAt: r.created_at, sortOrder: r.sort_order ?? null }
}

// --- localStorage helpers ---

export function loadLocal() {
  try {
    return JSON.parse(localStorage.getItem(STORAGE_KEY) || 'null')
  } catch {
    return null
  }
}

export function saveLocal(data) {
  localStorage.setItem(STORAGE_KEY, JSON.stringify(data))
}

// tasks の任意列 → アプリ側の名前。読み込んだ行に列そのものが無いときの
// 見分けに使う（列が無ければキーごと返ってこない。null とは意味が違う）。
const OPTIONAL_FIELD_BY_COLUMN = {
  stock: 'stock',
  stock_view_id: 'stockViewId',
  style: 'style',
  block_type: 'blockType',
  canvas_x: 'canvasX',
  canvas_y: 'canvasY',
  page_id: 'pageId',
  row_key: 'rowKey',
  col_index: 'col',
  col_width: 'colWidth',
  code_lang: 'codeLang',
  day_date: 'dayDate',
  order_key: 'orderKey',
}

// Supabase にまだ無い列を、行の形から見つける。
// 1行も無いときは判断できないので「分からない」= 空を返す。
export function absentTaskColumns(rows) {
  const sample = rows?.[0]
  if (!sample) return []
  return Object.keys(OPTIONAL_FIELD_BY_COLUMN).filter((col) => !(col in sample))
}

// サーバーが返したままの行から、任意の列の有無を確かめて覚える（全件読みでも差分読みでも同じ扱い）。
//   無い列 … 送るのをやめて、画面にも知らせられるようにする
//   ある列 … あとから SQL で足された列も、ここで使い始める（開き直さなくてよい）
// 行が1つも無いときは分からないので null。
export function noteTaskColumns(rows) {
  if (!rows?.length) return null
  const absentColumns = absentTaskColumns(rows)
  absentColumns.forEach(disableOptionalColumn)
  for (const name of Object.keys(OPTIONAL_TASK_COLUMNS)) {
    if (!absentColumns.includes(name)) optionalColumnSupported[name] = true
  }
  return absentColumns
}

export function fieldsForColumns(cols) {
  return cols.map((c) => OPTIONAL_FIELD_BY_COLUMN[c]).filter(Boolean)
}

// --- Supabase load (all tables at once) ---

// 1000 行ずつ、尽きるまで読む。並びは一意になるよう最後に id を足す
// （同じ値が並ぶ列だけで区切ると、境目で行が抜けたり重なったりする）。
export const READ_PAGE = 1000
export async function selectAllRows(table, orderBy = ['id'], client = supabase) {
  const out = []
  for (let from = 0; ; from += READ_PAGE) {
    let query = client.from(table).select('*')
    for (const column of orderBy) query = query.order(column)
    const { data, error } = await query.range(from, from + READ_PAGE - 1)
    if (error) return { data: null, error }
    out.push(...(data || []))
    if (!data || data.length < READ_PAGE) return { data: out, error: null }
    if (from > 500000) return { data: out, error: null } // 念のための止め
  }
}

// 「繰り返しの予定」と、その色（以前の分類）だけを読む。Realtime でこの2つが変わったときに使う。
// 色は読むだけ。繰り返しの予定は ⚙ の編集画面から、下の upsertProjectRule / deleteProjectRule で1件ずつ書く。
export async function loadMetaFromSupabase() {
  if (!isSupabaseEnabled) return null
  try {
    const [
      { data: catRows, error: e1 },
      { data: ruleRows, error: e2 },
    ] = await Promise.all([
      supabase.from('categories').select('*').order('sort_order'),
      supabase.from('project_rules').select('*'),
    ])
    if (e1 || e2) return null
    return {
      categories: catRows.map(rowToCategory),
      projectRules: rowsToProjectRules(ruleRows),
    }
  } catch {
    return null
  }
}

// --- 差分読み（docs/task-sync-design.md の段 2）---

function looksLikeMissingSyncRpc(error) {
  if (!error) return false
  const text = `${error.message ?? ''} ${error.details ?? ''} ${error.hint ?? ''} ${error.code ?? ''}`
  return /PGRST202|42883/.test(text) || (/taskspace_sync_(pull|digest)/i.test(text) && /not find|does not exist/i.test(text))
}

let bootPullMarked = false
// 通し番号（cursor）の続きを読む。tasks・tray_items・消した記録を、尽きるまでページを重ねて返す。
// cursor が 0 なら全件になる（同じ入口）。
//   { pages, absentColumns } … 読めた（サーバーが返したままのページの並び）。
//                        absentColumns は置き場に無い任意の列。タスクの行が1つも届かなければ null（分からない）
//   { missing: true } … サーバーに関数が無い（段 1 の SQL がまだ流れていない）
//   { error }         … 通信などで読めなかった
//   null              … Supabase を使っていない
export async function pullChanges(cursor = 0, { limit = PULL_PAGE, maxPages = PULL_MAX_PAGES } = {}) {
  if (!isSupabaseEnabled) return null
  const started = nowMs()
  const pages = []
  let at = Number(cursor) || 0
  try {
    for (let i = 0; i < maxPages; i += 1) {
      const { data, error } = await supabase.rpc('taskspace_sync_pull', { p_cursor: at, p_limit: limit })
      if (error) {
        if (looksLikeMissingSyncRpc(error)) return { missing: true, error }
        console.error('[db] sync pull error', error)
        return { error }
      }
      if (!isPullPage(data)) return { error: new Error('差分読みの返事が読めない形でした') }
      pages.push(data)
      if (!data.has_more) {
        if (!bootPullMarked) {
          bootPullMarked = true
          const count = pages.reduce((n, p) => n + p.tasks.length + p.tray.length + p.deleted.length, 0)
          markBoot('タスク読込', nowMs() - started, `${cursor ? '差分' : '全件'}${count}行`)
        }
        // 行はサーバーが to_jsonb で返すので、表にある列はすべてキーとして入っている
        const sample = pages.find((p) => p.tasks.length)?.tasks
        return { pages, absentColumns: noteTaskColumns(sample) }
      }
      const next = Number(data.next_cursor)
      // 続きがあると言いながら番号が進まないなら、同じページを読み続けてしまう
      if (!(next > at)) return { error: new Error('差分読みの番号が進みませんでした') }
      at = next
    }
    return { error: new Error('差分読みが終わりませんでした（ページが多すぎます）') }
  } catch (err) {
    console.error('[db] sync pull exception', err)
    return { error: err }
  }
}

// 照合。サーバーにある行の「先頭の番号・件数・id:番号 のハッシュ」を返す。
//   { digest } / { missing: true } / { error } / null（pullChanges と同じ）
export async function syncDigest() {
  if (!isSupabaseEnabled) return null
  try {
    const { data, error } = await supabase.rpc('taskspace_sync_digest')
    if (error) return looksLikeMissingSyncRpc(error) ? { missing: true, error } : { error }
    if (!data || typeof data !== 'object' || !data.tasks || !data.tray) return { error: new Error('照合の返事が読めない形でした') }
    return { digest: data }
  } catch (err) {
    return { error: err }
  }
}

let bootLoadMarked = false
export async function loadFromSupabase() {
  if (!isSupabaseEnabled) return null
  const started = nowMs()
  try {
    const [
      { data: taskRows, error: e1 },
      { data: catRows, error: e2 },
      { data: ruleRows, error: e3 },
      { data: trayRows, error: e5 },
    ] = await Promise.all([
      // 並び順を指定しないと、Postgres は更新のたびに違う順で返す。
      // ブロックの並びは配列の順そのものなので、毎回並びが変わってしまう。
      // id で並べれば、少なくとも読むたびに変わることはない。
      // 一度に返るのは 1000 行まで。それより先を「無いもの」と思うと、
      // 向こうで消えたと勘違いして手元から消してしまうので、必ず最後まで読む。
      selectAllRows('tasks', ['id']),
      supabase.from('categories').select('*').order('sort_order'),
      supabase.from('project_rules').select('*'),
      selectAllRows('tray_items', ['sort_order', 'id']),
    ])

    if (e1 || e2 || e3 || e5) {
      console.error('[db] Supabase load error', e1 || e2 || e3 || e5)
      return null
    }

    // 列が無いと分かったら、送るのをやめて画面にも知らせる。
    // 保存でエラーになるまで待たずに、読み込んだ時点で気づける。
    // 逆に、あとから SQL で足された列は、次の読み直しで使い始める（開き直さなくてよい）。
    const absentColumns = noteTaskColumns(taskRows) ?? []

    // 起動の内訳は最初の1回だけ。読み直しのたびに足すと、内訳が埋まってしまう。
    if (!bootLoadMarked) { bootLoadMarked = true; markBoot('タスク読込', nowMs() - started, `${taskRows.length}行`) }
    return {
      absentColumns,
      tasks: taskRows.map(rowToTask),
      categories: catRows.map(rowToCategory),
      projectRules: rowsToProjectRules(ruleRows),
      inboxItems: trayRows.map(rowToTray),
    }
  } catch (err) {
    console.error('[db] Supabase load exception', err)
    return null
  }
}

// --- Supabase save (upsert everything) ---

// 送るのはタスクと TRAY だけ。「繰り返しの予定」とその色は読むだけなので送らない。
export async function saveToSupabase({ tasks, inboxItems, deletedTaskIds = [], deletedTrayIds = [] }) {
  if (!isSupabaseEnabled) return
  try {
    // 一度に何本も投げると、弱い回線では「どれか」が落ちる（落ちる先は毎回変わる）。
    // 順番に1本ずつ送る。少し遅くなるが、落ちる確率はずっと下がる。
    // 中身が無いものは、そもそも投げない。
    const results = []
    results.push(tasks.length ? await upsertTasksTolerantly(() => tasks.map(taskToRow)) : { error: null })
    results.push(await upsertChunked('tray_items', inboxItems.map(trayToRow), 'id'))
    const labels = ['tasks', 'tray_items']
    const errors = []
    results.forEach((r, i) => { if (r.error) { console.error(`[db] save error (${labels[i]})`, r.error); errors.push(`${labels[i]}: ${r.error.message}`) } })
    // 消す側の失敗を黙って捨てない。消えていないのに消したつもりでいると、
    // 毎回の保存で同じ削除を送り続け、相手の端末にも残ったままになる。
    if (deletedTaskIds.length) {
      for (const part of chunk(deletedTaskIds, UPSERT_CHUNK)) {
        const { error } = await supabase.from('tasks').delete().in('id', part)
        if (error) { console.error('[db] delete error (tasks)', error); errors.push(`tasks削除: ${error.message}`); break }
      }
    }
    if (deletedTrayIds.length) {
      for (const part of chunk(deletedTrayIds, UPSERT_CHUNK)) {
        const { error } = await supabase.from('tray_items').delete().in('id', part)
        if (error) { console.error('[db] delete error (tray_items)', error); errors.push(`tray_items削除: ${error.message}`); break }
      }
    }
    return errors.length ? errors.join(' / ') : null
  } catch (err) {
    console.error('[db] Supabase save exception', err)
    return String(err)
  }
}

// --- Delete helpers (for task/tray deletions) ---

export async function deleteTask(id) {
  if (!isSupabaseEnabled) return
  await supabase.from('tasks').delete().eq('id', id)
}

export async function deleteTrayItem(id) {
  if (!isSupabaseEnabled) return
  await supabase.from('tray_items').delete().eq('id', id)
}

// 繰り返しの予定は、編集画面で足す・直す・消すたびに、その1件だけを送る。
// どちらも、だめだったときはエラーを返す（呼び出し側が手元を元に戻す）。
export async function upsertProjectRule(key, rule) {
  if (!isSupabaseEnabled) return null
  try {
    const { error } = await supabase.from('project_rules').upsert([projectRuleToRow(key, rule)], { onConflict: 'id' })
    if (error) console.error('[db] upsertProjectRule error', error)
    return error ?? null
  } catch (err) {
    return err
  }
}

export async function deleteProjectRule(key) {
  if (!isSupabaseEnabled) return null
  try {
    const { error } = await supabase.from('project_rules').delete().eq('id', key)
    if (error) console.error('[db] deleteProjectRule error', error)
    return error ?? null
  } catch (err) {
    return err
  }
}

// --- App settings (key/value) ---

export async function loadSettings() {
  if (!isSupabaseEnabled) return {}
  const { data, error } = await supabase.from('app_settings').select('*')
  if (error) { console.error('[db] loadSettings error', error); return {} }
  const out = {}
  for (const r of data || []) out[r.key] = r.value
  return out
}

export async function saveSetting(key, value) {
  if (!isSupabaseEnabled) return null
  const { error } = await supabase.from('app_settings').upsert({ key, value }, { onConflict: 'key' })
  if (error) console.error('[db] saveSetting error', error)
  return error
}

// 未作成の任意列を1つずつ落としながら upsert を通す
// まとめて送ると、弱い回線では丸ごと落ちる（Safari の "Load failed" など）。
// 200件ずつに割って、落ちたところで止める。通ったぶんは向こうに残る。
const UPSERT_CHUNK = 200

async function upsertTasksTolerantly(rowsOf) {
  const first = rowsOf()
  const total = Array.isArray(first) ? first.length : (first ? 1 : 0)
  if (!total) return { error: null }
  for (let from = 0; from < total; from += UPSERT_CHUNK) {
    // 列を落としたあとに作り直せるよう、そのつど元から切り出す
    const part = () => {
      const rows = rowsOf()
      return Array.isArray(rows) ? rows.slice(from, from + UPSERT_CHUNK) : rows
    }
    let result = await supabase.from('tasks').upsert(part(), { onConflict: 'id' })
    // 足りない列が複数あることもあるので、落とせなくなるまで繰り返す
    while (disableOptionalColumn(missingOptionalColumn(result.error))) {
      result = await supabase.from('tasks').upsert(part(), { onConflict: 'id' })
    }
    if (result.error) return result
  }
  return { error: null }
}

async function upsertChunked(table, rows, onConflict) {
  if (!rows?.length) return { error: null }
  for (const part of chunk(rows, UPSERT_CHUNK)) {
    const result = await supabase.from(table).upsert(part, { onConflict })
    if (result.error) return result
  }
  return { error: null }
}

export async function upsertTaskRow(task) {
  if (!isSupabaseEnabled) return null
  const { error } = await upsertTasksTolerantly(() => taskToRow(task))
  if (error) console.error('[db] upsertTaskRow error', error, taskToRow(task))
  return error
}

export async function upsertTrayRow(item, index = 0) {
  if (!isSupabaseEnabled) return null
  const { error } = await supabase.from('tray_items').upsert(trayToRow(item, index), { onConflict: 'id' })
  if (error) console.error('[db] upsertTrayRow error', error, trayToRow(item, index))
  return error
}

// --- Realtime subscription ---

export function subscribeRealtime({ onTaskChange, onTrayChange, onCategoryChange, onProjectRuleChange, onStatusChange }) {
  if (!isSupabaseEnabled) { onStatusChange?.('disabled'); return () => {} }

  // 口の名前は毎回変える。同じ名前で作り直すと、supabase-js は閉じかけの古い口を
  // そのまま返す（名前で使い回す）。そこへ繋いでも何も届かず、開き直すまで止まる。
  const channel = supabase
    .channel(`taskspace-sync-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`)
    .on('postgres_changes', { event: '*', schema: 'public', table: 'tasks' }, (payload) => {
      onTaskChange?.(payload)
    })
    .on('postgres_changes', { event: '*', schema: 'public', table: 'tray_items' }, (payload) => {
      onTrayChange?.(payload)
    })
    .on('postgres_changes', { event: '*', schema: 'public', table: 'categories' }, (payload) => {
      onCategoryChange?.(payload)
    })
    .on('postgres_changes', { event: '*', schema: 'public', table: 'project_rules' }, (payload) => {
      onProjectRuleChange?.(payload)
    })
    .subscribe((status, err) => {
      if (err) console.error('[db] realtime subscribe error', err)
      onStatusChange?.(status, err) // 'SUBSCRIBED' | 'TIMED_OUT' | 'CLOSED' | 'CHANNEL_ERROR'
    })

  return () => supabase.removeChannel(channel)
}

// --- アウトライン（Quietliner 側）---
// 木を行ごとに置く。丸ごと1件にすると、2台で触ったときに片方が消える。
const OUTLINE_TABLE = 'outline_nodes'
let outlineTableMissing = false

export function isOutlineTableMissing() {
  return outlineTableMissing
}

export function outlineTableSql() {
  return `create table if not exists outline_nodes (
  id            text primary key,
  parent_id     text,
  sort_order    integer not null default 0,
  text          text    not null default '',
  collapsed     boolean not null default false,
  completed     boolean not null default false,
  favorite      boolean not null default false,
  date          text,
  heading_level integer,
  text_color    text,
  bg_color      text,
  image_width   integer,
  note          text,
  created_at    timestamptz not null default now(),
  updated_at    timestamptz not null default now()
);
create index if not exists outline_nodes_parent_idx on outline_nodes (parent_id, sort_order);
-- すでに表を作ってあるときは、こちらだけで足りる
alter table outline_nodes add column if not exists date text;
alter table outline_nodes add column if not exists image_width integer;
alter table outline_nodes add column if not exists note text;
-- ほかの端末の変化を、すぐ受け取るため
alter table outline_nodes replica identity full;
alter publication supabase_realtime add table outline_nodes;`
}

// --- すぐ伝える（Supabase Realtime） ---

// outline_nodes の変化を受け取る。返ってくるのは、やめるための関数。
// 置き場が無い・Realtime が有効でない環境では、何もせず null を返す。
export function subscribeOutline(onRows, onStatus = () => {}) {
  if (!isSupabaseEnabled || outlineTableMissing) { onStatus('off'); return null }
  const channel = supabase
    .channel(`outline-nodes-${Math.random().toString(36).slice(2, 8)}`)
    .on('postgres_changes', { event: '*', schema: 'public', table: OUTLINE_TABLE }, (payload) => {
      if (payload.eventType === 'DELETE') {
        const id = payload.old?.id
        if (id) onRows({ gone: [id] })
        return
      }
      if (payload.new) onRows({ rows: [outlineRowToNode(payload.new)] })
    })
    // つながった・切れたを、呼んだ側に伝える。
    // 携帯や iPad はしまうと websocket が切られるので、戻ったら繋ぎ直す。
    .subscribe((status) => {
      if (status === 'SUBSCRIBED') onStatus('live')
      else if (status === 'CLOSED') onStatus('closed')
      else if (status === 'CHANNEL_ERROR' || status === 'TIMED_OUT') onStatus('error')
    })
  return () => { try { supabase.removeChannel(channel) } catch { /* すでに閉じている */ } }
}

export function supabaseReady() {
  return isSupabaseEnabled && !outlineTableMissing
}

// Realtime を使うための SQL（表を作ったあと、1回だけ）
export function outlineRealtimeSql() {
  return `alter table outline_nodes replica identity full;
alter publication supabase_realtime add table outline_nodes;`
}

// 置き場が無いときのエラーを見分ける（テーブル未作成）
function looksLikeMissingTable(error) {
  if (!error) return false
  const text = `${error.message ?? ''} ${error.details ?? ''} ${error.hint ?? ''} ${error.code ?? ''}`
  return /42P01|PGRST205|PGRST106/.test(text) || /relation .*outline_nodes.* does not exist/i.test(text)
     || (/could not find the table/i.test(text) && /outline_nodes/i.test(text))
}

function outlineRowToNode(r) {
  return {
    id: r.id,
    parentId: r.parent_id ?? null,
    sortOrder: r.sort_order ?? 0,
    text: r.text ?? '',
    collapsed: !!r.collapsed,
    completed: !!r.completed,
    favorite: !!r.favorite,
    date: r.date ?? null,
    headingLevel: r.heading_level ?? null,
    textColor: r.text_color ?? null,
    bgColor: r.bg_color ?? null,
    imageWidth: r.image_width ?? null,
    note: r.note ?? null,
    createdAt: r.created_at ?? null,
    updatedAt: r.updated_at ?? null,
  }
}

// 置き場にまだ無い列（あとから足したもの）。
// 列が無いまま送ると upsert がまるごと断られ、端末どうしの同期が止まる。
const OUTLINE_OPTIONAL = ['date', 'image_width', 'note', 'heading_level', 'text_color', 'bg_color']
let outlineAbsent = new Set()

export function absentOutlineColumns() {
  return [...outlineAbsent]
}

const OUTLINE_COLUMN_TYPE = {
  date: 'text', image_width: 'integer', note: 'text', heading_level: 'integer', text_color: 'text', bg_color: 'text',
}

// 足りない列だけを足す SQL（表はもうある、というとき用）
export function outlineColumnsSql(cols = absentOutlineColumns()) {
  return cols
    .map((c) => `alter table outline_nodes add column if not exists ${c} ${OUTLINE_COLUMN_TYPE[c] || 'text'};`)
    .join('\n')
}

// 読み込んだ行の形から、無い列を見つける（1行も無ければ分からないので触らない）
export function noteAbsentOutlineColumns(rows) {
  const sample = rows?.[0]
  if (!sample) return []
  outlineAbsent = new Set(OUTLINE_OPTIONAL.filter((col) => !(col in sample)))
  return [...outlineAbsent]
}

// 「その列が無い」と言われたときに、列名を拾う（PGRST204 など）
function missingColumnOf(error) {
  const text = `${error?.message ?? ''} ${error?.details ?? ''} ${error?.hint ?? ''}`
  const m = text.match(/'([a-z_]+)' column/i) || text.match(/column "?([a-z_]+)"? of relation/i)
  return m && OUTLINE_OPTIONAL.includes(m[1]) ? m[1] : null
}

function outlineNodeToRow(n) {
  const row = outlineNodeToFullRow(n)
  for (const col of outlineAbsent) delete row[col]
  return row
}

function outlineNodeToFullRow(n) {
  return {
    id: n.id,
    parent_id: n.parentId ?? null,
    sort_order: n.sortOrder ?? 0,
    text: n.text ?? '',
    collapsed: !!n.collapsed,
    completed: !!n.completed,
    favorite: !!n.favorite,
    date: n.date ?? null,
    heading_level: n.headingLevel ?? null,
    text_color: n.textColor ?? null,
    bg_color: n.bgColor ?? null,
    image_width: n.imageWidth ?? null,
    note: n.note ?? null,
    created_at: n.createdAt || new Date().toISOString(),
    updated_at: n.updatedAt || new Date().toISOString(),
  }
}

// 読む。置き場が無ければ null を返し、手元のものだけで動かす。
export async function loadOutlineRows() {
  if (!isSupabaseEnabled) return null
  // 一度に返る数には上限がある（既定で 1000 行）。
  // そのまま使うと、1000 行より先が「無いもの」として扱われ、
  // 消しても消えない・読み直すたびに別のぶんが戻る、という形で表に出る。
  const PAGE = 1000
  const out = []
  const started = nowMs()
  let pages = 0
  for (let from = 0; ; from += PAGE) {
    pages += 1
    const { data, error } = await supabase
      .from(OUTLINE_TABLE).select('*').order('id').range(from, from + PAGE - 1)
    if (error) {
      if (looksLikeMissingTable(error)) { outlineTableMissing = true; return null }
      console.error('[db] outline load error', error)
      return null
    }
    out.push(...(data || []))
    if (!data || data.length < PAGE) break
    if (from > 500000) break   // 念のための止め
  }
  outlineTableMissing = false
  markBoot('アウトライン本文', nowMs() - started, `${pages}ページ/${out.length}行`)
  noteAbsentOutlineColumns(out)
  return out.map(outlineRowToNode)
}

function looksLikeMissingOutlineRpc(error) {
  if (!error) return false
  const text = `${error.message ?? ''} ${error.details ?? ''} ${error.hint ?? ''} ${error.code ?? ''}`
  return /PGRST202|42883/.test(text) || /taskspace_outline_(heads|apply|recover_operations)/i.test(text) && /not find|does not exist/i.test(text)
}

// CASをまだ入れていない本番ではundefined、通信などで読めない場合はnullを返す。
// 片方を「未対応」と誤認すると通常保存へ抜けて保護を飛ばすため、区別する。
export async function loadOutlineRevisions() {
  if (!isSupabaseEnabled || outlineTableMissing) return undefined
  // 本文だけを全件読めても、世代が先頭1000件で途切れると既存行を新規と誤認する。
  // RPC側のnode_id順を明示し、削除済みの世代も含めて最後まで読む。
  const pageSize = 1000
  const revisions = new Map()
  const started = nowMs()
  let pages = 0
  for (let from = 0; ; from += pageSize) {
    pages += 1
    const { data, error } = await supabase.rpc('taskspace_outline_heads')
      .order('node_id').range(from, from + pageSize - 1)
    if (error) {
      if (looksLikeMissingOutlineRpc(error)) {
        markBoot('アウトライン世代', nowMs() - started, '未対応')
        return undefined
      }
      console.error('[db] outline revision load error', error)
      markBoot('アウトライン世代', nowMs() - started, '失敗')
      return null
    }
    for (const row of data || []) revisions.set(row.node_id, Number(row.revision))
    if (!data || data.length < pageSize) {
      markBoot('アウトライン世代', nowMs() - started, `${pages}ページ/${revisions.size}行`)
      return revisions
    }
  }
}

// ぜんぶ消す。手元が知っている id に頼らず、表そのものを空にする。
// （知っている ぶんだけ消すと、読めていなかった行が残って戻ってくる）
export async function clearOutlineRows() {
  if (!isSupabaseEnabled || outlineTableMissing) return null
  const { error } = await supabase.from(OUTLINE_TABLE).delete().neq('id', '')
  if (error) {
    if (looksLikeMissingTable(error)) { outlineTableMissing = true; return null }
    console.error('[db] outline clear error', error)
    return error.message || String(error)
  }
  return null
}

// 変わった行だけ送り、消した行は向こうからも消す
// 一度に送る量。取り込みや一括削除では万単位になるので、必ず小分けにする。
//   送る側（upsert）は中身が大きいので 500
//   消す側（delete）は id が URL に並ぶので、もっと細かく 200
export function chunk(list, size) {
  const out = []
  for (let at = 0; at < list.length; at += size) out.push(list.slice(at, at + size))
  return out
}

export async function saveOutlineRows(rows, deletedIds = []) {
  if (!isSupabaseEnabled || outlineTableMissing) return null

  // 消すほうも小分けにする。まとめて投げると URL が長すぎて届かず、
  // 消したはずの行が次の読み込みで戻ってくる。
  for (const part of chunk(deletedIds, 200)) {
    const { error } = await supabase.from(OUTLINE_TABLE).delete().in('id', part)
    if (error) {
      if (looksLikeMissingTable(error)) { outlineTableMissing = true; return null }
      console.error('[db] outline delete error', error)
      return error.message || String(error)
    }
  }

  for (const part of chunk(rows, 500)) {
    // 無い列を言われたら、その列を外してもう一度だけ試す。
    // ここで諦めると、端末どうしの同期がまるごと止まってしまう。
    for (let tries = 0; ; tries += 1) {
      const { error } = await supabase.from(OUTLINE_TABLE).upsert(part.map(outlineNodeToRow), { onConflict: 'id' })
      if (!error) break
      if (looksLikeMissingTable(error)) { outlineTableMissing = true; return null }
      const col = missingColumnOf(error)
      if (col && tries < OUTLINE_OPTIONAL.length) { outlineAbsent.add(col); continue }
      console.error('[db] outline save error', error)
      return error.message || String(error)
    }
  }
  return null
}

// 世代が一致する行だけを、ひとつの操作として確定する。
// undefinedはRPC未導入、errorは導入済みだが送れない、conflictsは古い端末からの保存。
export function outlineCasChanges(rows, deletedIds, expectedRevisions) {
  return [
    ...rows.map((row) => ({
      id: row.id, kind: 'put', expected_revision: expectedRevisions.get(row.id) ?? 0,
      row: outlineNodeToRow(row),
    })),
    ...deletedIds.map((id) => ({ id, kind: 'delete', expected_revision: expectedRevisions.get(id) ?? 0 })),
  ]
}

export async function saveOutlineRowsCas(rows, deletedIds, operationId, expectedRevisions, frozenChanges) {
  if (!isSupabaseEnabled || outlineTableMissing) return undefined
  const changes = frozenChanges ?? outlineCasChanges(rows, deletedIds, expectedRevisions)
  const { data, error } = await supabase.rpc('taskspace_outline_apply', {
    operation_id: operationId, changes,
  })
  if (error) {
    if (looksLikeMissingOutlineRpc(error)) return undefined
    console.error('[db] outline CAS save error', error)
    return { error: error.message || String(error) }
  }
  if (!data?.ok) return { conflicts: data?.conflicts || [] }
  return { revisions: new Map(Object.entries(data.revisions || {}).map(([id, revision]) => [id, Number(revision)])) }
}

// 元の要求が無い旧操作だけに使う。未着分はサーバー側で失効し、遅れた適用を防ぐ。
// RPC未導入・通信失敗・欠けた結果を、移行成功として扱わない。
export async function recoverOutlineOperationResults(operationIds) {
  if (!isSupabaseEnabled || outlineTableMissing) return undefined
  const ids = [...new Set(operationIds)]
  const { data, error } = await supabase.rpc('taskspace_outline_recover_operations', { operation_ids: ids })
  if (error) {
    if (looksLikeMissingOutlineRpc(error)) return undefined
    return { error: error.message || String(error) }
  }
  if (!Array.isArray(data) || data.length !== ids.length) return { error: '旧版の送信結果が揃っていません' }
  const results = new Map()
  for (const item of data) {
    const result = item?.result
    if (!ids.includes(item?.operation_id) || results.has(item.operation_id)
      || !result || typeof result.ok !== 'boolean'
      || (result.ok ? !result.revisions || typeof result.revisions !== 'object' || Array.isArray(result.revisions)
        : result.retired !== true && (!Array.isArray(result.conflicts) || !result.conflicts.length))) {
      return { error: '旧版の送信結果を読めませんでした' }
    }
    results.set(item.operation_id, result)
  }
  return { results }
}

// いま誰として、どこへ繋いでいるか。端末どうしで違っていれば、
// どれだけ同期を直しても合わない。見れば一目で分かるようにする。
export async function accountInfo() {
  if (!isSupabaseEnabled) return { enabled: false }
  let email = null
  let userId = null
  try {
    const { data } = await supabase.auth.getSession()
    email = data?.session?.user?.email ?? null
    userId = data?.session?.user?.id ?? null
  } catch { /* 取れなくても画面は出す */ }
  let ref = null
  try { ref = new URL(supabase.supabaseUrl ?? '').host.split('.')[0] || null } catch { /* URLが読めない形でも画面は出す */ }
  return { enabled: true, email, userId, ref }
}
