// 向こう（Supabase）から届いた行を、手元に当てる。
//
// いちばん大事な約束は「送信待ちの行を、届いた値で巻き戻さない」こと。
// 自分の保存の折り返し（エコー）や、少し古い読み直しが、書いている途中の
// 続きを消してしまうのを防ぐ。
//
// 「送信待ち」は、最後に向こうと揃ったときの指紋（synced）と、今の手元の
// 指紋を比べて見分ける。指紋が無い行は、この端末で作ってまだ送っていない行。
//
// 設計の全体は docs/task-sync-design.md（段 1）。

// 行の中身から作る短い指紋（cyrb53）。中身そのものを覚えると
// 千行ぶんで数百KBになるので、端末に残すのはこちらにする。
export function rowHash(value) {
  const text = typeof value === "string" ? value : JSON.stringify(value);
  let h1 = 0xdeadbeef;
  let h2 = 0x41c6ce57;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 2654435761);
    h2 = Math.imul(h2 ^ ch, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return (4294967296 * (2097151 & h2) + (h1 >>> 0)).toString(36);
}

export function isPending(row, synced, hash = rowHash) {
  if (!row) return false;
  const known = synced.get(row.id);
  return known === undefined || known !== hash(row);
}

// 一度に消える数の上限。これを超えたら、読み損ないを疑って消さない。
const defaultMaxRemovals = (count) => Math.max(20, Math.ceil(count * 0.2));

export function mergeRemoteRows({
  local,
  remote,
  synced,
  hash = rowHash,
  tombstones = new Set(),
  mergeRow = (incoming) => incoming,
  full = false,
  maxRemovals = defaultMaxRemovals,
}) {
  const next = new Map(synced);
  const byId = new Map(local.map((row) => [row.id, row]));
  const replaced = new Map();
  const added = [];
  const updated = [];
  const kept = [];

  const seen = new Set();
  for (const incoming of remote) {
    if (!incoming?.id || tombstones.has(incoming.id)) continue;
    seen.add(incoming.id);
    const here = byId.get(incoming.id);
    if (!here) {
      const row = mergeRow(incoming, undefined);
      added.push(row);
      next.set(row.id, hash(row));
      continue;
    }
    // 手元のほうが新しい。届いた値は当てない（送ったあとで向こうも揃う）。
    if (isPending(here, synced, hash)) {
      kept.push(here);
      continue;
    }
    const row = mergeRow(incoming, here);
    const fingerprint = hash(row);
    next.set(row.id, fingerprint);
    if (fingerprint !== hash(here)) {
      replaced.set(row.id, row);
      updated.push(row);
    }
  }

  // 全部を読んだときだけ、向こうに無い行を「向こうで消えた」とみなす。
  // ただし向こうと揃っていた行に限る（手元で作った・直した行は消さない）。
  let removed = [];
  let heldRemovals = [];
  if (full) {
    const gone = local.filter((row) => !seen.has(row.id) && !tombstones.has(row.id) && !isPending(row, synced, hash));
    if (gone.length > maxRemovals(local.length)) heldRemovals = gone;
    else removed = gone;
  }
  const removedIds = new Set(removed.map((row) => row.id));
  for (const id of removedIds) next.delete(id);

  const rows = [];
  for (const row of local) {
    if (removedIds.has(row.id)) continue;
    rows.push(replaced.get(row.id) ?? row);
  }
  rows.push(...added);

  return { rows, synced: next, added, updated, kept, removed, heldRemovals };
}

export function removeRemoteRow({ local, id, synced }) {
  if (!local.some((row) => row.id === id)) return { rows: local, synced };
  const next = new Map(synced);
  next.delete(id);
  return { rows: local.filter((row) => row.id !== id), synced: next };
}

// 端末に残す形。版を付けておき、知らない版は「覚え無し」として扱う。
const SYNCED_FORMAT = 1;

export function serializeSynced(synced) {
  return JSON.stringify({ v: SYNCED_FORMAT, rows: Object.fromEntries(synced) });
}

export function parseSynced(text) {
  if (typeof text !== "string") return null;
  try {
    const data = JSON.parse(text);
    if (data?.v !== SYNCED_FORMAT || typeof data.rows !== "object" || !data.rows) return null;
    return new Map(Object.entries(data.rows));
  } catch {
    return null;
  }
}
