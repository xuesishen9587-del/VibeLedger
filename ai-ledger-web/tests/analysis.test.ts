import { expect, it } from "vitest";
import { linePath, scaleFor } from "../src/lib/analysis";
it("does not bridge missing amounts or turn them into zero", () => {
  const pos = (n: number) => n;
  expect(
    linePath([null, "0.00", "12.5", null, "-1.00", null], pos, pos).trim(),
  ).toBe("M1 0 L2 12.5  M4 -1");
});
it("keeps negative refunds, positive months and all-zero windows on a finite axis", () => {
  for (const amounts of [
    [null],
    ["0.00"],
    ["-123.45"],
    ["0.05", "-0.01"],
    ["15000.05", "0.00"],
  ]) {
    const ticks = scaleFor(amounts);
    expect(ticks).toContain(0);
    expect(ticks.length).toBeGreaterThan(1);
    expect(ticks.every(Number.isFinite)).toBe(true);
    expect(ticks[0]).toBeLessThanOrEqual(Math.min(...amounts.map(Number)));
    expect(ticks[ticks.length - 1]).toBeGreaterThanOrEqual(
      Math.max(...amounts.map(Number)),
    );
  }
});
