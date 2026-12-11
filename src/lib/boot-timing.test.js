import { describe, it, expect, beforeEach } from "vitest";
import { markBoot, timeBoot, bootMarks, resetBootMarks, formatBootMarks } from "./boot-timing.js";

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
});
