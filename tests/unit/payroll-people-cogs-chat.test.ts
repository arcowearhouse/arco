/**
 * Group C Edit/Delete: payroll period status un-sticking, net-after-edit
 * math, and chat message edit/delete list helpers. Pure functions only.
 */
import { describe, expect, it } from "vitest";
import { payrollNetAfterEdit, payrollPeriodStatus } from "@/lib/calc/payroll";
import {
  deleteMessageFromList,
  editMessageInList,
  type ChatMessage,
} from "@/lib/ai/chat-storage";

describe("payrollPeriodStatus (paid period un-sticks)", () => {
  it("paid stays paid while balance is zero", () => {
    expect(payrollPeriodStatus(50000, 50000, "paid")).toBe("paid");
  });
  it("deleting/shrinking a payment re-opens a paid period", () => {
    expect(payrollPeriodStatus(50000, 20000, "paid")).toBe("partially_paid");
    expect(payrollPeriodStatus(50000, 0, "paid")).toBe("approved");
  });
  it("raising net above paid re-opens; paying in full closes", () => {
    expect(payrollPeriodStatus(60000, 50000, "paid")).toBe("partially_paid");
    expect(payrollPeriodStatus(50000, 50000, "partially_paid")).toBe("paid");
  });
  it("draft and reversed never change here", () => {
    expect(payrollPeriodStatus(50000, 0, "draft")).toBe("draft");
    expect(payrollPeriodStatus(50000, 50000, "reversed")).toBe("reversed");
  });
});

describe("payrollNetAfterEdit", () => {
  it("recomputes gross/net keeping run snapshots", () => {
    // base 40000 + overtime 2000 + bonus 3000 = 45000 gross;
    // - advance 5000 - deductions 1000 + previous 500 = 39500 net.
    expect(payrollNetAfterEdit({
      basePay: 40000, overtimePay: 2000, bonus: 3000,
      advanceRecovery: 5000, deductions: 1000, previousBalance: 500,
    })).toEqual({ grossPay: 45000, netPayable: 39500 });
  });
  it("includes adjustment amount and floors net at zero", () => {
    expect(payrollNetAfterEdit({
      basePay: 1000, overtimePay: 0, bonus: 0, advanceRecovery: 5000,
      deductions: 0, previousBalance: 0, adjustmentAmount: 250,
    }).netPayable).toBe(0);
  });
});

const msgs: ChatMessage[] = [
  { id: "1", role: "user", content: "hello", timestamp: "10:00" },
  { id: "2", role: "assistant", content: "hi", timestamp: "10:00" },
];

describe("chat message edit/delete (local)", () => {
  it("edits one message in place and marks it edited", () => {
    const next = editMessageInList(msgs, "1", "  hello again ");
    expect(next[0]).toMatchObject({ content: "hello again", edited: true });
    expect(next[1].content).toBe("hi");
    expect(msgs[0].content).toBe("hello");
  });
  it("refuses an empty edit", () => {
    expect(editMessageInList(msgs, "1", "   ")).toBe(msgs);
  });
  it("deletes only the chosen message", () => {
    expect(deleteMessageFromList(msgs, "1").map((m) => m.id)).toEqual(["2"]);
    expect(deleteMessageFromList(msgs, "missing")).toHaveLength(2);
  });
});
