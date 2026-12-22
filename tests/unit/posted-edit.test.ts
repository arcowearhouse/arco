import { describe, expect, it } from "vitest";
import { trimAllocations, allocationsTotal } from "@/lib/posted-edit";

describe("trimAllocations (posted receipt/payment correction)", () => {
  it("keeps allocations unchanged when the corrected amount covers them", () => {
    const allocs = [{ id: "a", amount: 600 }, { id: "b", amount: 400 }];
    expect(trimAllocations(allocs, 1000)).toEqual(allocs);
    expect(trimAllocations(allocs, 1500)).toEqual(allocs);
  });

  it("trims from the last allocation backwards", () => {
    const allocs = [{ id: "a", amount: 600 }, { id: "b", amount: 400 }];
    expect(trimAllocations(allocs, 800)).toEqual([
      { id: "a", amount: 600 },
      { id: "b", amount: 200 },
    ]);
  });

  it("drops allocations trimmed to zero", () => {
    const allocs = [{ id: "a", amount: 600 }, { id: "b", amount: 400 }];
    expect(trimAllocations(allocs, 600)).toEqual([{ id: "a", amount: 600 }]);
    expect(trimAllocations(allocs, 0)).toEqual([]);
  });

  it("never exceeds the corrected amount and money-rounds", () => {
    const allocs = [{ amount: 33.333 }, { amount: 33.333 }, { amount: 33.334 }];
    const trimmed = trimAllocations(allocs, 50);
    expect(allocationsTotal(trimmed)).toBeLessThanOrEqual(50);
    expect(allocationsTotal([{ amount: 0.1 }, { amount: 0.2 }])).toBe(0.3);
  });
});
