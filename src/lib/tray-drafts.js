// TRAY の下書き（tray_items）の片づけ。
//
// 下書きの仕組みは外した。向こうに残っている下書きは、同じ id のふつうのタスクに変え、
// そのタスクが向こうに着いたのを確かめてから、もとの行を消す。
// ここは「いま何をしてよいか」を決めるだけ（書き込みは呼び出し側）。
//
//   drafts         … 向こうに残っている下書き（id → 題）
//   tasks          … 手元のタスク
//   isPending      … そのタスクが送信待ちか（まだ向こうに着いていない）
//   taskTombstones … 手元で消したタスクの id
//   marks          … もう「片づけてよい」と決めた下書きの id
//   convert        … タスクに変えてよいか（向こうを読めた直後だけ）
//
// 返すもの
//   create … タスクに変える下書き（{ id, title }）
//   mark   … 片づけてよいと決める下書きの id
//
// 片づけてよいのは、次のどれか。
//   ・同じ id のタスクが手元にあって、向こうにも着いている
//   ・同じ id のタスクを、手元で消した（消したものを作り直さない）
//   ・題が空（残すものが無い）
// タスクがまだ送信待ちなら、何もしない。先に下書きを消すと、送れないまま端末が
// 壊れたときに、どちらも残らない。
export function planDrafts({ drafts, tasks, isPending, taskTombstones, marks, convert }) {
  const byId = new Map(tasks.map((task) => [task.id, task]));
  const create = [];
  const mark = [];
  for (const [id, title] of drafts) {
    if (marks.has(id)) continue;
    const task = byId.get(id);
    // 手元にあるなら、消した印が残っていても「ある」ほうを採る（消して、取り消しで戻した行）
    if (task) { if (!isPending(task)) mark.push(id); }
    else if (taskTombstones.has(id)) mark.push(id);
    else if (!String(title ?? "").trim()) mark.push(id);
    else if (convert) create.push({ id, title });
  }
  return { create, mark };
}
