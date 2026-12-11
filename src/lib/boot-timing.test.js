import { describe, it, expect, beforeEach } from "vitest";
import { markBoot, timeBoot, bootMarks, resetBootMarks, formatBootMarks, markNavigation, watchLongTasks, longTaskSummary, resetLongTasks, watchHeartbeat, heartbeatSummary, resetHeartbeat } from "./boot-timing.js";

describe("起動の計測", () => {
  beforeEach(() => resetBootMarks());

  it("印を順に残す", () => {
    markBoot("あ", 10);
    markBoot("い", 20, "2ページ");
    expect(bootMarks().map((m) => m.label)).toEqual(["あ", "い"]);
    expect(bootMarks()[1].note).toBe("2ページ");
  });

  it("包んで測ると、中身の結果はそのまま返る", async () => {
    const got = await timeBoot("読込", async () => "中身", (out) => `${out.length}文字`);
    expect(got).toBe("中身");
    const [mark] = bootMarks();
    expect(mark.label).toBe("読込");
    expect(mark.ms).toBeGreaterThanOrEqual(0);
    expect(mark.note).toBe("2文字");
  });

  it("失敗しても、かかった時間は残す", async () => {
    await expect(timeBoot("読込", async () => { throw new Error("だめ"); })).rejects.toThrow("だめ");
    expect(bootMarks()[0].note).toBe("失敗");
  });

  it("始まった時刻つきの行にする", () => {
    markBoot("本文", 8400, "12ページ/11438行");
    const line = formatBootMarks();
    expect(line).toMatch(/本文 8\.4s \(12ページ\/11438行\)/);
    expect(line.startsWith("+")).toBe(true);
  });

  it("ためすぎない", () => {
    for (let i = 0; i < 60; i += 1) markBoot(`x${i}`, 1);
    expect(bootMarks().length).toBe(40);
    expect(bootMarks()[0].label).toBe("x20");
  });

  it("終わった時刻を渡せる", () => {
    markBoot("あと置き", 1000, "", 5000);
    const [mark] = bootMarks();
    expect(mark.at).toBe(5000);
    expect(formatBootMarks()).toMatch(/^\+4\.0s あと置き 1\.0s$/);
  });

  it("ブラウザの記録からページの取得を拾う", () => {
    const perf = { getEntriesByType: () => [{ startTime: 0, responseEnd: 2000, domContentLoadedEventEnd: 2500, transferSize: 512 * 1024 }] };
    markNavigation(perf);
    expect(formatBootMarks()).toContain("ページの取得 2.0s (512KB)");
    expect(formatBootMarks()).toContain("DOMの組み立て 0.5s");
  });

  it("記録が無い機械では、何も足さない", () => {
    expect(markNavigation({ getEntriesByType: () => [] })).toBe(null);
    expect(bootMarks()).toEqual([]);
  });

  it("長いしごとを数える", () => {
    resetLongTasks();
    let sink;
    class FakeObserver {
      constructor(fn) { sink = fn; }
      observe() { this.on = true; }
    }
    expect(watchLongTasks(FakeObserver)).toBeTruthy();
    sink({ getEntries: () => [{ duration: 120 }, { duration: 340 }] });
    expect(longTaskSummary()).toEqual({ count: 2, longest: 340 });
  });

  it("対応していない機械では黙って諦める", () => {
    expect(watchLongTasks(null)).toBe(null);
  });

  it("脈を打って、いちばん大きな空きを覚える", () => {
    resetHeartbeat();
    let tick;
    const scope = { setInterval: (fn) => { tick = fn; return 7; }, clearInterval: (id) => { scope.cleared = id; } };
    const stop = watchHeartbeat(250, scope);
    tick(); tick();
    expect(heartbeatSummary().ticks).toBe(2);
    expect(heartbeatSummary().maxGap).toBeGreaterThanOrEqual(0);
    stop();
    expect(scope.cleared).toBe(7);
  });

  it("時計の無いところでは黙って諦める", () => {
    expect(watchHeartbeat(250, {})).toBe(null);
  });
});
