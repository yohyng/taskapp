import { describe, it, expect } from "vitest";
import { retryDelay, RETRY_STEPS } from "./save-retry.js";

describe("保存のやり直し", () => {
  it("失敗が続くほど間を空ける", () => {
    expect(retryDelay(1)).toBe(5_000);
    expect(retryDelay(2)).toBe(15_000);
    expect(retryDelay(3)).toBe(60_000);
  });

  it("それ以上は空け続けない（忘れない）", () => {
    expect(retryDelay(9)).toBe(RETRY_STEPS[RETRY_STEPS.length - 1]);
  });

  it("失敗していなければ、やり直さない", () => {
    expect(retryDelay(0)).toBe(0);
    expect(retryDelay(-1)).toBe(0);
    expect(retryDelay(undefined)).toBe(0);
  });
});
