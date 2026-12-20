import { describe, it, expect } from "vitest";
import { planDrafts } from "./tray-drafts";

const plan = (over = {}) => planDrafts({
  drafts: new Map([["d1", "下書き1"]]),
  tasks: [],
  isPending: () => false,
  taskTombstones: new Set(),
  marks: new Set(),
  convert: true,
  ...over,
});

describe("TRAY の下書きの片づけ", () => {
  it("同じ id のタスクが無ければ、タスクに変える", () => {
    expect(plan()).toEqual({ create: [{ id: "d1", title: "下書き1" }], mark: [] });
  });

  it("向こうを読む前は、変えない", () => {
    expect(plan({ convert: false })).toEqual({ create: [], mark: [] });
  });

  it("変えたタスクが送信待ちのあいだは、下書きを消さない", () => {
    const got = plan({ tasks: [{ id: "d1", title: "下書き1" }], isPending: () => true });
    expect(got).toEqual({ create: [], mark: [] });
  });

  it("タスクが向こうに着いたら、下書きを片づける", () => {
    const got = plan({ tasks: [{ id: "d1", title: "ほかの端末で直した題" }] });
    expect(got).toEqual({ create: [], mark: ["d1"] });
  });

  it("変えたタスクを消していたら、作り直さずに下書きを片づける", () => {
    const got = plan({ taskTombstones: new Set(["d1"]) });
    expect(got).toEqual({ create: [], mark: ["d1"] });
  });

  it("消して、取り消しで戻したタスクは「ある」ものとして扱う（送り終えるまで下書きを消さない）", () => {
    const got = plan({ tasks: [{ id: "d1" }], isPending: () => true, taskTombstones: new Set(["d1"]) });
    expect(got).toEqual({ create: [], mark: [] });
  });

  it("消した印は、向こうを読む前でも付く", () => {
    const got = plan({ taskTombstones: new Set(["d1"]), convert: false });
    expect(got.mark).toEqual(["d1"]);
  });

  it("片づけてよいと決めた下書きは、二度と変えない（タスクを消したあと、印が片づいても）", () => {
    expect(plan({ marks: new Set(["d1"]) })).toEqual({ create: [], mark: [] });
  });

  it("題が空の下書きは、変えずに片づける", () => {
    const got = plan({ drafts: new Map([["d1", "  "], ["d2", null], ["d3", "残す"]]) });
    expect(got).toEqual({ create: [{ id: "d3", title: "残す" }], mark: ["d1", "d2"] });
  });

  it("下書きごとに別々に決める", () => {
    const got = plan({
      drafts: new Map([["new", "まだ"], ["sent", "着いた"], ["waiting", "送信待ち"], ["gone", "消した"]]),
      tasks: [{ id: "sent" }, { id: "waiting" }],
      isPending: (task) => task.id === "waiting",
      taskTombstones: new Set(["gone"]),
    });
    expect(got).toEqual({ create: [{ id: "new", title: "まだ" }], mark: ["sent", "gone"] });
  });
});
