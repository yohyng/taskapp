import { describe, it, expect, vi, afterEach } from "vitest";
import { settleWorker, reloadToLatest, followUpdates, watchForUpdates } from "./app-update.js";

// sw まわりの小さな作り物。EventTarget に状態を持たせるだけ。
function fakeWorker(state = "installing") {
  const w = new EventTarget();
  w.state = state;
  w.become = (next) => { w.state = next; w.dispatchEvent(new Event("statechange")); };
  return w;
}
function fakeContainer({ controller = null, reg = null } = {}) {
  const c = new EventTarget();
  c.controller = controller;
  c.getRegistration = async () => reg;
  c.takeover = (worker) => { c.controller = worker; c.dispatchEvent(new Event("controllerchange")); };
  return c;
}
function fakeDoc() {
  const d = new EventTarget();
  d.visibilityState = "visible";
  d.activeElement = null;
  d.hide = () => { d.visibilityState = "hidden"; d.dispatchEvent(new Event("visibilitychange")); };
  d.show = () => { d.visibilityState = "visible"; d.dispatchEvent(new Event("visibilitychange")); };
  return d;
}

afterEach(() => { vi.useRealTimers(); });

describe("取り込み中の sw を待つ", () => {
  it("働き始めたら true", async () => {
    const w = fakeWorker();
    const done = settleWorker(w, fakeContainer(), 1000);
    w.become("installed");
    w.become("activated");
    await expect(done).resolves.toBe(true);
  });

  it("取り込みに失敗したら false（待ち続けない）", async () => {
    const w = fakeWorker();
    const done = settleWorker(w, fakeContainer(), 1000);
    w.become("redundant");
    await expect(done).resolves.toBe(false);
  });

  it("時間切れなら false", async () => {
    vi.useFakeTimers();
    const done = settleWorker(fakeWorker(), fakeContainer(), 1000);
    await vi.advanceTimersByTimeAsync(1000);
    await expect(done).resolves.toBe(false);
  });
});

describe("↻ で新しい版にする", () => {
  it("取り込み中の新しい版があれば、働き始めてから読み直す", async () => {
    const next = fakeWorker();
    const reg = { installing: next, waiting: null, update: vi.fn(async () => {}) };
    const container = fakeContainer({ reg });
    const reload = vi.fn();
    const done = reloadToLatest({ container, reload });
    await Promise.resolve();
    await Promise.resolve();
    expect(reload).not.toHaveBeenCalled();
    next.become("activated");
    await done;
    expect(reload).toHaveBeenCalledTimes(1);
    expect(reg.update).not.toHaveBeenCalled();
  });

  it("まだ気づいていなければ、確かめに行ってから待つ", async () => {
    const next = fakeWorker();
    const reg = { installing: null, waiting: null };
    reg.update = vi.fn(async () => { reg.installing = next; });
    const container = fakeContainer({ reg });
    const reload = vi.fn();
    const done = reloadToLatest({ container, reload });
    await vi.waitFor(() => expect(reg.update).toHaveBeenCalled());
    await Promise.resolve();
    expect(reload).not.toHaveBeenCalled();
    container.takeover(next);
    await done;
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it("新しい版が無ければ、すぐ読み直す", async () => {
    const reg = { installing: null, waiting: null, update: vi.fn(async () => {}) };
    const reload = vi.fn();
    await reloadToLatest({ container: fakeContainer({ reg }), reload });
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it("確かめに行けない（圏外）・sw が無いときも、読み直しはする", async () => {
    const reg = { installing: null, waiting: null, update: vi.fn(async () => { throw new Error("offline"); }) };
    const reload = vi.fn();
    await reloadToLatest({ container: fakeContainer({ reg }), reload });
    await reloadToLatest({ container: undefined, reload });
    expect(reload).toHaveBeenCalledTimes(2);
  });
});

describe("起動のあとで新しい版が主導権を握ったとき", () => {
  const setup = (over = {}) => {
    const old = fakeWorker("activated");
    const container = fakeContainer({ controller: old });
    const doc = fakeDoc();
    const win = new EventTarget();
    const reload = vi.fn();
    const onReady = vi.fn();
    const stop = followUpdates({ container, doc, win, reload, onReady, initialController: old, ...over });
    return { container, doc, win, reload, onReady, stop, next: fakeWorker("activated") };
  };

  it("まだ触っていなければ、すぐ読み直す（開いた直後の一回で新しい版になる）", () => {
    const { container, next, reload, onReady } = setup();
    container.takeover(next);
    expect(onReady).toHaveBeenCalledTimes(1);
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it("触ったあとなら、画面を離れたときに読み直す", () => {
    const { container, doc, win, next, reload } = setup();
    win.dispatchEvent(new Event("pointerdown"));
    container.takeover(next);
    expect(reload).not.toHaveBeenCalled();
    doc.hide();
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it("書いている途中は、裏に回っても読み直さない（打ちかけを消さない）", async () => {
    const { container, doc, next, reload } = setup();
    doc.activeElement = { tagName: "TEXTAREA" };
    container.takeover(next);
    doc.hide();
    expect(reload).not.toHaveBeenCalled();
    // 入力欄を離れたら、そこで読み直す
    doc.activeElement = null;
    doc.dispatchEvent(new Event("focusout"));
    await new Promise((r) => setTimeout(r, 0));
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it("起動からしばらく経っていたら、触っていなくても目の前では読み直さない", () => {
    let t = 0;
    const { container, next, reload, doc } = setup({ now: () => t });
    t = 60_000;
    container.takeover(next);
    expect(reload).not.toHaveBeenCalled();
    doc.hide();
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it("初めて開いたとき（前の sw が無い）は、入れ替わりではないので読み直さない", () => {
    const { container, next, reload, onReady } = setup({ initialController: null });
    container.takeover(next);
    expect(onReady).not.toHaveBeenCalled();
    expect(reload).not.toHaveBeenCalled();
  });

  it("画面を組み立てているあいだに入れ替わっていても、拾って読み直す", () => {
    const old = fakeWorker("activated");
    const container = fakeContainer({ controller: fakeWorker("activated") });
    const reload = vi.fn();
    followUpdates({ container, doc: fakeDoc(), win: new EventTarget(), reload, initialController: old });
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it("後片付けのあとは何もしない", () => {
    const { container, next, reload, stop } = setup();
    stop();
    container.takeover(next);
    expect(reload).not.toHaveBeenCalled();
  });
});

describe("開いたまま・裏から戻したときに新しい版を確かめる", () => {
  const setup = (over = {}) => {
    vi.useFakeTimers();
    let t = 1_000_000;
    const reg = { update: vi.fn(async () => {}) };
    const container = fakeContainer({ reg });
    const doc = fakeDoc();
    const off = watchForUpdates({ container, doc, now: () => t, minGapMs: 600_000, intervalMs: 3_600_000, ...over });
    return { reg, container, doc, off, pass: (ms) => { t += ms; } };
  };

  it("しばらく裏にいて戻ってきたら、確かめに行く", async () => {
    const { reg, doc, pass } = setup();
    doc.hide();
    pass(700_000);
    doc.show();
    await vi.advanceTimersByTimeAsync(0);
    expect(reg.update).toHaveBeenCalledTimes(1);
  });

  it("すぐ戻ってきただけなら、確かめに行かない（行き来のたびに通信しない）", async () => {
    const { reg, doc, pass } = setup();
    doc.hide();
    pass(30_000);
    doc.show();
    await vi.advanceTimersByTimeAsync(0);
    expect(reg.update).not.toHaveBeenCalled();
  });

  it("開きっぱなしでも、ときどき確かめる", async () => {
    const { reg, pass } = setup();
    pass(3_600_000);
    await vi.advanceTimersByTimeAsync(3_600_000);
    expect(reg.update).toHaveBeenCalledTimes(1);
  });

  it("裏にいるあいだは確かめない", async () => {
    const { reg, doc, pass } = setup();
    doc.hide();
    pass(3_600_000);
    await vi.advanceTimersByTimeAsync(3_600_000);
    expect(reg.update).not.toHaveBeenCalled();
  });

  it("確かめに行けなくても（圏外）、次の機会にまた確かめる", async () => {
    const { reg, doc, pass } = setup();
    reg.update.mockRejectedValueOnce(new Error("圏外"));
    doc.hide(); pass(700_000); doc.show();
    await vi.advanceTimersByTimeAsync(0);
    doc.hide(); pass(700_000); doc.show();
    await vi.advanceTimersByTimeAsync(0);
    expect(reg.update).toHaveBeenCalledTimes(2);
  });

  it("後片付けのあとは何もしない", async () => {
    const { reg, doc, pass, off } = setup();
    off();
    doc.hide(); pass(700_000); doc.show();
    await vi.advanceTimersByTimeAsync(3_600_000);
    expect(reg.update).not.toHaveBeenCalled();
  });
});
