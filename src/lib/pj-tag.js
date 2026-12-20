// 7days の下の「PJ の箱」（＋PJ で作った、色付きの見出しで区切った箱）から
// タスクを持ち出したとき、もといた箱の札を付ける。
//
// 箱は、本文（pageId）の同じ段（rowKey）・同じ列（col）のブロックを、並び順に見て、
// 見出し（blockType "column" か、枠つき style.framed）で区切ったもの。
// 子タスクは、いちばん上の親が入っている箱に属する。
//
// 札は style.pjTag に { headId, label, color } で置く。style は同期される列なので、
// SQL を足さずに全端末へ届く。見出しの名前や色をあとで変えても追従するよう、
// 表示のときは見出しの今の姿を引き、見出しが消えていたら覚えた姿を使う。

const isHead = (block) => block?.blockType === "column" || !!block?.style?.framed;

// ボードの1列の、画面に出る順。列の見出し（column）は配列のどこにあっても先頭に出す。
// 箱の中身はこの順で区切る。配列の順のまま区切ると、見出しより前に並んでいる行が
// 画面では箱の中に見えるのに、箱を動かすと置いていかれる（札も付かない）。
export function columnDisplayOrder(list) {
  const head = list.findIndex((b) => b.blockType === "column");
  return head <= 0 ? list : [list[head], ...list.filter((_, i) => i !== head)];
}

function rootOf(task, byId) {
  let node = task;
  const seen = new Set();
  while (node?.parentId && !seen.has(node.id)) {
    seen.add(node.id);
    const parent = byId.get(node.parentId);
    if (!parent) break;
    node = parent;
  }
  return node;
}

// 箱（本文）の中の行か。いちばん上の親が本文にいれば、子も箱の中。見出しそのものは除く。
// 箱の中の行は、日へ持っていっても箱に置いたまま、日付だけ付ける。
export function isInBox(task, byId) {
  if (!task || task.blockType === "column") return false;
  const root = rootOf(task, byId || new Map());
  return !!root?.pageId;
}

export function boxHeadOf(task, tasks, byId = new Map(tasks.map((t) => [t.id, t]))) {
  const root = rootOf(task, byId);
  if (!root?.pageId || !root.rowKey) return null;
  // 見出しの下に字下げして書いた行は、その見出しの箱
  if (isHead(root)) return root.id !== task.id ? root : null;
  const column = tasks.filter((block) => !block.archived && !block.parentId
    && block.pageId === root.pageId && block.rowKey === root.rowKey && (block.col ?? 0) === (root.col ?? 0));
  let head = null;
  for (const block of columnDisplayOrder(column)) {
    if (isHead(block)) head = block;
    if (block.id === root.id) return head && head.id !== root.id ? head : null;
  }
  return null;
}

export function pjTagFor(task, tasks, byId) {
  const head = boxHeadOf(task, tasks, byId);
  if (!head || !String(head.title || "").trim()) return null;
  return { headId: head.id, label: String(head.title).trim(), color: head.style?.color || null };
}

// 札を付けた（または外した）style を返す。空になったら null。
export function styleWithPjTag(style, tag) {
  const next = { ...(style || {}) };
  if (tag) next.pjTag = tag;
  else delete next.pjTag;
  return Object.keys(next).length ? next : null;
}

// 表示用：見出しが残っていれば今の名前と色、消えていれば覚えた姿。
export function resolvePjTag(tag, byId) {
  if (!tag?.label && !tag?.headId) return null;
  const head = tag.headId ? byId?.get(tag.headId) : null;
  if (head && !head.archived && isHead(head) && String(head.title || "").trim()) {
    return { label: String(head.title).trim(), color: head.style?.color || tag.color || null };
  }
  return tag.label ? { label: tag.label, color: tag.color || null } : null;
}

// 全部のタスクについて「どの箱の見出しの下にいるか」をまとめて求める（1回なめるだけ）。
// 7days の行は、箱に入ったままのタスクなら、この表から今の見出しを引いて札にする。
export function computeBoxHeads(tasks) {
  const byId = new Map(tasks.map((t) => [t.id, t]));
  const roots = new Map();
  const columns = new Map();
  for (const block of tasks) {
    if (block.archived || block.parentId || !block.pageId || !block.rowKey) continue;
    const key = `${block.pageId}|${block.rowKey}|${block.col ?? 0}`;
    if (!columns.has(key)) columns.set(key, []);
    columns.get(key).push(block);
  }
  for (const column of columns.values()) {
    let head = null;
    for (const block of columnDisplayOrder(column)) {
      if (isHead(block)) { head = block; continue; }
      if (head) roots.set(block.id, head);
    }
  }
  const result = new Map(roots);
  for (const task of tasks) {
    if (!task.parentId || result.has(task.id)) continue;
    const root = rootOf(task, byId);
    if (root && roots.has(root.id)) result.set(task.id, roots.get(root.id));
    // 見出しの下に字下げして書いた行は、その見出しの箱
    else if (root && root.pageId && root.rowKey && !root.archived && isHead(root)) result.set(task.id, root);
  }
  return result;
}
