/**
 * Daybook daily-wage auto-enable: picking a wages/labour expense
 * category turns the daily-wage option on in both the create and
 * draft-edit expense dialogs (user can still turn it off). Pure
 * helper only — the wage sync itself is a server action (DB-bound).
 */
import { describe, expect, it } from "vitest";
import { isWageCategoryName } from "@/lib/dialog-calcs";

describe("isWageCategoryName", () => {
  it("matches wage categories in any casing", () => {
    expect(isWageCategoryName("Daily Wages")).toBe(true);
    expect(isWageCategoryName("Loading & Unloading Wages")).toBe(true);
    expect(isWageCategoryName("WAGE")).toBe(true);
    expect(isWageCategoryName("worker wage payment")).toBe(true);
  });

  it("matches labour/labor and mazdoori spellings", () => {
    expect(isWageCategoryName("Labour Charges")).toBe(true);
    expect(isWageCategoryName("Labor")).toBe(true);
    expect(isWageCategoryName("Mazdoori")).toBe(true);
    expect(isWageCategoryName("mazdoori - godown")).toBe(true);
  });

  it("does not match ordinary expense categories", () => {
    expect(isWageCategoryName("Generator Fuel & Diesel")).toBe(false);
    expect(isWageCategoryName("Transport & Local Cartage")).toBe(false);
    expect(isWageCategoryName("Machine Repair & Maintenance")).toBe(false);
    expect(isWageCategoryName("")).toBe(false);
  });
});
