// 過去の日付に置いたまま終わっていないタスクを、今日へ持ってくる。
//
// 持ってくるもの … 終わっていない・しまっていない・今日より前の日付に置いたもの
// 持ってこないもの … 繰り返しのタスク（日付は繰り返しの決まりが持っている）
//                  STOCK に入れたもの（日付で動かすものではない）
//                  日をまたぐ帯で、終わりがまだ来ていないもの（今日も続いている）
//
// 持ってきた行は、今日の列のいちばん下に並べる（古い日付のものから）。
// 今日にもともとあった並びは崩さない。ボードのブロック（pageId）は、並べ替えると
// 本文の中で動いてしまうので、日付だけ変えて位置はそのまま。

export function isCarriedOver(task, todayKey) {
  if (!task || task.archived || task.status === "完了" || task.stock) return false;
  if (task.recurrence && task.recurrence !== "none") return false;
  if (!task.scheduledDate || task.scheduledDate >= todayKey) return false;
  // 日をまたぐ帯：終わりの日がまだ来ていなければ、今日も続いているので動かさない
  if (task.dueDate && task.dueDate >= todayKey) return false;
  return true;
}

export function carryOverToToday(tasks, todayKey) {
  const moved = [];
  const updated = tasks.map((task) => {
    if (!isCarriedOver(task, todayKey)) return task;
    moved.push(task.id);
    return {
      ...task,
      scheduledDate: todayKey,
      // 終わった帯は、今日1日の帯にする（始まりより終わりが前、にならないよう）
      ...(task.dueDate ? { dueDate: todayKey } : {}),
      today: false,
    };
  });
  if (!moved.length) return { rows: tasks, moved };

  // 並べ直すのは、ボードのブロックではない、親を持たない行だけ
  const movedSet = new Set(moved);
  const byId = new Map(updated.map((task) => [task.id, task]));
  const tail = tasks
    .filter((task) => movedSet.has(task.id) && !task.parentId && !task.pageId)
    .sort((a, b) => (a.scheduledDate < b.scheduledDate ? -1 : a.scheduledDate > b.scheduledDate ? 1 : 0))
    .map((task) => byId.get(task.id));
  const tailSet = new Set(tail.map((task) => task.id));
  const rows = [...updated.filter((task) => !tailSet.has(task.id)), ...tail];
  return { rows, moved };
}
