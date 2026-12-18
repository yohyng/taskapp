// 本文（ページ・PJ の箱）のブロックを、1段だけ字下げを戻す（Shift+Tab）。
//
// 本文の並びは tasks の配列順で、PJ の箱は「同じ段・同じ列のブロックを配列順に見て、
// 見出しで区切ったもの」。親を外すだけだと、配列の上でたまたま別の箱の見出しの
// 後ろにいた行は、その箱へ飛んでしまう。そこで WorkFlowy と同じく、
//   - 親の親の子になる（1段だけ上がる）
//   - 配列の上では、もとの親のすぐ後ろへ動かす（＝同じ箱の、親の次）
//   - いちばん上に出るときは、もとの親の置き場（ページ・段・列・幅）を引き継ぐ
// 自分の子はそのまま付いてくる。後ろの兄弟は、もとの親の下に残る。

export function outdentBlocks(rows, ids, patches = new Map()) {
  const wanted = new Set(ids);
  const index = new Map(rows.map((row, i) => [row.id, i]));
  const byId = new Map(rows.map((row) => [row.id, row]));

  // 先祖も一緒に戻すなら、その先祖に付いていく（自分は動かさない）
  const hasWantedAncestor = (row) => {
    const seen = new Set();
    let p = row.parentId ? byId.get(row.parentId) : null;
    while (p && !seen.has(p.id)) {
      if (wanted.has(p.id)) return true;
      seen.add(p.id);
      p = p.parentId ? byId.get(p.parentId) : null;
    }
    return false;
  };

  const targets = [...wanted]
    .map((id) => byId.get(id))
    .filter((row) => row?.parentId && byId.has(row.parentId) && !hasWantedAncestor(row))
    .sort((a, b) => index.get(a.id) - index.get(b.id));
  // 書きかけの名前などは、動かない行にも書く
  const patched = patches.size
    ? rows.map((row) => (patches.has(row.id) ? { ...row, ...patches.get(row.id) } : row))
    : rows;
  if (!targets.length) return patched;

  let next = [...patched];
  // 同じ親から続けて戻すときは、先に戻した行の後ろへ並べる（選んだ順を保つ）
  const lastPlaced = new Map();
  for (const row of targets) {
    const parent = byId.get(row.parentId);
    const newParentId = parent.parentId ?? null;
    const shape = newParentId
      ? {}
      : { pageId: parent.pageId ?? null, rowKey: parent.rowKey ?? null, col: parent.col ?? 0, colWidth: parent.colWidth ?? null };
    const order = typeof parent.sortOrder === "number" ? { sortOrder: parent.sortOrder } : {};
    const moved = { ...row, ...(patches.get(row.id) || {}), parentId: newParentId, ...shape, ...order };

    next = next.filter((r) => r.id !== row.id);
    const anchor = lastPlaced.get(parent.id) ?? parent.id;
    const at = next.findIndex((r) => r.id === anchor);
    next.splice(at + 1, 0, moved);
    lastPlaced.set(parent.id, row.id);
  }
  return next;
}
