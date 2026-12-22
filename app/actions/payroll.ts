"use server";

/**
 * Attendance & payroll server actions (spec §13).
 *
 * Rules that the spec marks "client confirmation" are NOT hard-coded:
 * they live in the app_settings 'payroll_rules' row (see
 * supabase/schema-finance.sql) and are read at run time. The seeded
 * values are placeholders pending client sign-off — weekly_off_days,
 * half_day_factor, leave_paid, holiday_paid, monthly_mode and the
 * proration denominator. Changing a rule changes FUTURE runs only:
 * every payroll row stores the applied_rate actually used, so a later
 * employee-rate change can never rewrite history (§13.1).
 *
 * Payroll arithmetic uses @/lib/calc (dailyPay, monthlyProratedPay,
 * pieceRatePay, computePayroll): base + overtime + bonus − advance
 * recovery − deductions (+ previous balance carried in, which is a
 * signed amount owed to the employee from a prior period).
 *
 * Attendance: one row per employee/date (unique constraint). A second
 * mark is an error — corrections go through correctAttendance with a
 * mandatory reason + audit entry. Payroll periods lock on approval;
 * later corrections use adjustPayroll (audited) or a reversal.
 *
 * Roles: attendance + runs + approvals are Owner/Admin + HR/payroll;
 * paying may also be done by Accountant (cash handling); reads are
 * Owner/Admin + HR/payroll + Accountant. Salary detail never goes to
 * storekeeper / production / gate / read-only roles.
 */

import {
  getDb,
  requireRole,
  type ActionResult,
  type Actor,
} from "./auth";
import {
  errMsg,
  OWNER_ONLY,
  PAYROLL_WRITE,
  PAYROLL_PAY,
  PAYROLL_READ,
} from "./auth-helpers";
import { logAudit } from "@/lib/audit";
import { isUniqueViolation } from "@/lib/idempotency";
import {
  roundMoney,
  dailyPay,
  monthlyProratedPay,
  pieceRatePay,
  computePayroll,
  cashRunningBalance,
  payrollPeriodStatus,
  payrollNetAfterEdit,
} from "@/lib/calc";
import { listEmployees } from "./masters";
import { listCashAccounts } from "./finance";

type Db = Awaited<ReturnType<typeof import("@/lib/supabase/server").createClient>>;

function fail<T = never>(error: string): ActionResult<T> {
  return { success: false, error };
}

async function requireWrite(db: Db): Promise<{ actor: Actor } | { error: string }> {
  const gate = await requireRole(db, PAYROLL_WRITE);
  if (!gate.ok) return { error: gate.error };
  return { actor: gate.actor };
}

async function requirePay(db: Db): Promise<{ actor: Actor } | { error: string }> {
  const gate = await requireRole(db, PAYROLL_PAY);
  if (!gate.ok) return { error: gate.error };
  return { actor: gate.actor };
}

async function byToken(
  db: Db,
  token: string | undefined | null,
): Promise<Record<string, unknown> | null> {
  if (!token) return null;
  const { data } = await db.from("payroll_payments").select("*").eq("client_token", token).maybeSingle();
  return (data as Record<string, unknown> | null) ?? null;
}

async function requireRead(db: Db): Promise<{ actor: Actor } | { error: string }> {
  const gate = await requireRole(db, PAYROLL_READ);
  if (!gate.ok) return { error: gate.error };
  return { actor: gate.actor };
}

// ------------------------------------------------------------ shared helpers

type CashKind = "cash" | "bank" | "online";

/** Missing table/column = that migration is not live yet; probe-and-skip
 * is safe only for the optional Group C columns/tables guarded below. */
function isMissingRelation(e: { code?: string; message?: string } | null | undefined): boolean {
  if (!e) return false;
  if (["42P01", "42703", "PGRST204", "PGRST205"].includes(e.code ?? "")) return true;
  return /does not exist|could not find/i.test(e.message ?? "");
}

const DELETE_BLOCKED =
  "the database refused the delete (missing delete permission — run " +
  "supabase/migration-payroll-people-cogs-delete.sql once in Supabase). Nothing was deleted.";

/** Hard delete verified by returned rows: under RLS a denied DELETE
 * returns zero rows with no error, never report that as success. */
async function deleteVerified(
  db: Db, table: string, id: string,
): Promise<{ ok: true } | { ok: false; error: string }> {
  const { data, error } = await db.from(table).delete().eq("id", id).select("id");
  if (error) return { ok: false, error: error.message };
  if (!data || data.length !== 1) return { ok: false, error: DELETE_BLOCKED };
  return { ok: true };
}

/**
 * One cash_ledger leg with a running balance scoped to its account
 * (same shape payPayroll writes). The (voucher_type, voucher_id,
 * line_no) unique index makes a retry after a partial failure replay
 * instead of double-posting: callers pick a deterministic voucher_type
 * per logical leg ('advance', 'advance_reversal', …).
 */
async function cashLeg(
  db: Db,
  input: {
    date: string; voucherType: string; voucherId: string; voucherNo: string;
    account: CashKind; cashAccountId?: string | null;
    debit: number; credit: number; description: string;
    settlementKind?: string; lineNo?: number; userId: string;
  },
): Promise<{ ok: true } | { ok: false; error: string }> {
  let prevBal = 0;
  const lastQ = input.cashAccountId
    ? db.from("cash_ledger").select("running_balance").eq("cash_account_id", input.cashAccountId)
    : db.from("cash_ledger").select("running_balance").eq("account", input.account);
  const { data: last } = await lastQ.order("created_at", { ascending: false }).limit(1).maybeSingle();
  prevBal = last ? Number(last.running_balance) || 0 : 0;
  const row: Record<string, unknown> = {
    date: input.date, voucher_type: input.voucherType, voucher_id: input.voucherId,
    voucher_no: input.voucherNo, account: input.account,
    cash_account_id: input.cashAccountId ?? null,
    debit: roundMoney(input.debit), credit: roundMoney(input.credit),
    running_balance: cashRunningBalance(prevBal, roundMoney(input.debit), roundMoney(input.credit)),
    description: input.description, settlement_kind: input.settlementKind ?? null,
    created_by: input.userId,
  };
  if (input.lineNo !== undefined) row.line_no = input.lineNo;
  let { error } = await db.from("cash_ledger").insert(row);
  if (error && isMissingRelation(error) && "line_no" in row) {
    delete row.line_no;
    ({ error } = await db.from("cash_ledger").insert(row));
  }
  if (error && isUniqueViolation(error)) return { ok: true }; // already posted
  if (error) return { ok: false, error: `cash_ledger insert failed: ${error.message}` };
  return { ok: true };
}

/** Original cash leg of an advance/payment, if one was posted. */
async function findCashLeg(db: Db, voucherType: string, voucherId: string) {
  const { data } = await db.from("cash_ledger").select("*")
    .eq("voucher_type", voucherType).eq("voucher_id", voucherId)
    .order("created_at", { ascending: true }).limit(1).maybeSingle();
  return data ?? null;
}

/** Payroll payment created by a vendor-payment allocation: its cash
 * and allocation live in finance, so it is reversed there, not here. */
const isVendorAllocated = (pay: Record<string, unknown>) =>
  typeof pay.notes === "string" && pay.notes.startsWith("Via vendor payment ");

const isDaybookWage = (adv: Record<string, unknown>) =>
  typeof adv.notes === "string" && adv.notes.includes("[daybook-expense:");

/**
 * Give a period's advance recovery back to the employee's advances.
 * Exact when payroll_advance_recoveries rows exist (written by
 * runPayroll once the Group C migration is live); for older periods
 * the total is restored newest-advance-first, which keeps the
 * employee's open balance exact even if per-advance status differs.
 * Daybook-wage rows are never touched. Caller zeroes
 * advance_recovery on the period so a later delete cannot re-restore.
 */
async function restoreAdvanceRecovery(
  db: Db, period: Record<string, any>,
): Promise<{ restored: number }> {
  const total = roundMoney(Number(period.advance_recovery) || 0);
  if (total <= 0) return { restored: 0 };
  let remaining = total;
  const { data: detail, error: detailError } = await db
    .from("payroll_advance_recoveries").select("*").eq("payroll_id", period.id);
  if (!detailError && detail && detail.length > 0) {
    for (const row of detail as any[]) {
      const { data: adv } = await db.from("employee_advances").select("*")
        .eq("id", row.advance_id).maybeSingle();
      if (!adv || adv.status === "reversed") continue;
      const recovered = Math.max(0, roundMoney(Number(adv.recovered_amount) - Number(row.amount)));
      await db.from("employee_advances").update({
        recovered_amount: recovered,
        status: recovered >= Number(adv.amount) ? "recovered" : "open",
      }).eq("id", adv.id);
      remaining = roundMoney(remaining - Number(row.amount));
    }
    await db.from("payroll_advance_recoveries").delete().eq("payroll_id", period.id);
    return { restored: roundMoney(total - Math.max(0, remaining)) };
  }
  const { data: advances } = await db.from("employee_advances").select("*")
    .eq("employee_id", period.employee_id).gt("recovered_amount", 0)
    .order("date", { ascending: false });
  for (const adv of (advances ?? []) as any[]) {
    if (remaining <= 0) break;
    if (adv.status === "reversed" || isDaybookWage(adv)) continue;
    const take = Math.min(roundMoney(Number(adv.recovered_amount)), remaining);
    const recovered = roundMoney(Number(adv.recovered_amount) - take);
    await db.from("employee_advances").update({
      recovered_amount: recovered,
      status: recovered >= Number(adv.amount) ? "recovered" : "open",
    }).eq("id", adv.id);
    remaining = roundMoney(remaining - take);
  }
  return { restored: roundMoney(total - Math.max(0, remaining)) };
}

const periodStatus = payrollPeriodStatus;

export interface PayrollRules {
  weeklyOffDays: number[]; // 0 = Sunday … 6 = Saturday, client-configured
  weeklyOffPaid: boolean;
  halfDayFactor: number;
  leavePaid: boolean;
  holidayPaid: boolean;
  monthlyMode: "fixed" | "prorated";
  prorationDenominator: "calendar" | "working";
  overtimeRatePerHour: number | null;
}

const DEFAULT_RULES: PayrollRules = {
  weeklyOffDays: [],
  weeklyOffPaid: false,
  halfDayFactor: 0.5,
  leavePaid: false,
  holidayPaid: true,
  monthlyMode: "fixed",
  prorationDenominator: "calendar",
  overtimeRatePerHour: null,
};

async function getPayrollRules(db: Db): Promise<PayrollRules> {
  const { data } = await db.from("app_settings").select("value").eq("key", "payroll_rules").maybeSingle();
  const v = (data?.value ?? {}) as Record<string, unknown>;
  return {
    weeklyOffDays: Array.isArray(v.weekly_off_days) ? (v.weekly_off_days as number[]) : DEFAULT_RULES.weeklyOffDays,
    weeklyOffPaid: typeof v.weekly_off_paid === "boolean" ? v.weekly_off_paid : DEFAULT_RULES.weeklyOffPaid,
    halfDayFactor: typeof v.half_day_factor === "number" ? v.half_day_factor : DEFAULT_RULES.halfDayFactor,
    leavePaid: typeof v.leave_paid === "boolean" ? v.leave_paid : DEFAULT_RULES.leavePaid,
    holidayPaid: typeof v.holiday_paid === "boolean" ? v.holiday_paid : DEFAULT_RULES.holidayPaid,
    monthlyMode: v.monthly_mode === "prorated" ? "prorated" : "fixed",
    prorationDenominator: v.proration_denominator === "working" ? "working" : "calendar",
    overtimeRatePerHour: typeof v.overtime_rate_per_hour === "number" ? v.overtime_rate_per_hour : null,
  };
}

/** Update the configurable payroll rules — Owner/Admin only. */
export async function updatePayrollRules(
  rules: Partial<PayrollRules>,
  reason: string,
): Promise<ActionResult> {
  const { db, error } = await getDb();
  if (!db) return fail(error);
  const gate = await requireRole(db, ["owner_admin"]);
  if (!gate.ok) return fail(gate.error);
  if (!reason?.trim()) return fail("A reason is required to change payroll rules.");
  const current = await getPayrollRules(db);
  const next: PayrollRules = { ...current, ...rules };
  const value = {
    weekly_off_days: next.weeklyOffDays,
    weekly_off_paid: next.weeklyOffPaid,
    half_day_factor: next.halfDayFactor,
    leave_paid: next.leavePaid,
    holiday_paid: next.holidayPaid,
    monthly_mode: next.monthlyMode,
    proration_denominator: next.prorationDenominator,
    overtime_rate_per_hour: next.overtimeRatePerHour,
  };
  const { data, error: uError } = await db
    .from("app_settings")
    .upsert({ key: "payroll_rules", value, updated_by: gate.actor.userId })
    .select()
    .single();
  if (uError) return fail(uError.message);
  await logAudit(db, {
    action: "permission_change", entityType: "app_settings", entityId: "payroll_rules",
    before: current as unknown as Record<string, unknown>,
    after: value as unknown as Record<string, unknown>,
    reason, userId: gate.actor.userId, userEmail: gate.actor.email,
  });
  return { success: true, data };
}

// ---------------------------------------------------------------- attendance

export type AttendanceStatus = "present" | "absent" | "half_day" | "leave" | "holiday";

/** A payroll period that is approved, partially paid, or paid locks its
 * month: later attendance changes must go through adjustPayroll (or a
 * reversal), never through a silent re-mark. Draft periods do not lock. */
async function lockedPeriodStatus(db: Db, employeeId: string, date: string): Promise<string | null> {
  const month = Number(date.slice(5, 7));
  const year = Number(date.slice(0, 4));
  if (!month || !year) return null;
  const { data } = await db.from("payroll_periods").select("status")
    .eq("employee_id", employeeId).eq("month", month).eq("year", year)
    .in("status", ["approved", "partially_paid", "paid"]).maybeSingle();
  return data?.status ?? null;
}

export async function markAttendance(input: {
  employeeId: string;
  date: string; // YYYY-MM-DD
  status: AttendanceStatus;
  overtimeHours?: number;
  notes?: string;
}): Promise<ActionResult> {
  const { db, error } = await getDb();
  if (!db) return fail(error);
  const gate = await requireWrite(db);
  if ("error" in gate) return fail(gate.error);
  const locked = await lockedPeriodStatus(db, input.employeeId, input.date);
  if (locked) return fail(`Payroll for this month is ${locked} and locked: attendance can no longer be marked here. Use adjustPayroll on the approved period, or reverse it first.`);
  const ot = input.overtimeHours ?? 0;
  if (!Number.isFinite(ot) || ot < 0) return fail("overtimeHours must be >= 0.");
  const { data, error: iError } = await db
    .from("attendance")
    .insert({
      employee_id: input.employeeId, date: input.date, status: input.status,
      overtime_hours: ot, notes: input.notes ?? null, created_by: gate.actor.userId,
    })
    .select()
    .single();
  if (iError) {
    if (iError.message.includes("duplicate") || iError.code === "23505") {
      return fail("Attendance already exists for this employee and date. Use correctAttendance with a reason to change it.");
    }
    return fail(iError.message);
  }
  await logAudit(db, {
    action: "create", entityType: "attendance", entityId: data.id,
    after: { employee_id: input.employeeId, date: input.date, status: input.status },
    userId: gate.actor.userId, userEmail: gate.actor.email,
  });
  return { success: true, data };
}

export async function correctAttendance(input: {
  employeeId: string;
  date: string;
  status: AttendanceStatus;
  overtimeHours?: number;
  reason: string;
}): Promise<ActionResult> {
  const { db, error } = await getDb();
  if (!db) return fail(error);
  const gate = await requireWrite(db);
  if ("error" in gate) return fail(gate.error);
  if (!input.reason?.trim()) return fail("A reason is mandatory for attendance corrections.");
  const locked = await lockedPeriodStatus(db, input.employeeId, input.date);
  if (locked) return fail(`Payroll for this month is ${locked} and locked: this correction is blocked. Use adjustPayroll on the approved period, or reverse it first.`);
  const { data: before } = await db.from("attendance").select("*")
    .eq("employee_id", input.employeeId).eq("date", input.date).maybeSingle();
  if (!before) return fail("No attendance row exists for this employee and date — mark it first.");
  const ot = input.overtimeHours ?? Number(before.overtime_hours) ?? 0;
  if (!Number.isFinite(ot) || ot < 0) return fail("overtimeHours must be >= 0.");
  const { data, error: uError } = await db
    .from("attendance")
    .update({
      status: input.status, overtime_hours: ot,
      correction_reason: input.reason, updated_by: gate.actor.userId,
      updated_at: new Date().toISOString(),
    })
    .eq("id", before.id)
    .select()
    .single();
  if (uError) return fail(uError.message);
  await logAudit(db, {
    action: "attendance_correction", entityType: "attendance", entityId: before.id,
    before: { status: before.status, overtime_hours: before.overtime_hours },
    after: { status: input.status, overtime_hours: ot },
    reason: input.reason, userId: gate.actor.userId, userEmail: gate.actor.email,
  });
  return { success: true, data };
}

/** Delete one attendance mark (per-row Delete). Locked months stay
 * locked: reverse/adjust the payroll instead. Verified delete. */
export async function deleteAttendance(input: {
  employeeId: string;
  date: string;
  reason?: string;
}): Promise<ActionResult> {
  const { db, error } = await getDb();
  if (!db) return fail(error);
  const gate = await requireWrite(db);
  if ("error" in gate) return fail(gate.error);
  const locked = await lockedPeriodStatus(db, input.employeeId, input.date);
  if (locked) return fail(`Payroll for this month is ${locked} and locked: attendance can no longer be deleted here. Reverse the payroll first.`);
  const { data: before } = await db.from("attendance").select("*")
    .eq("employee_id", input.employeeId).eq("date", input.date).maybeSingle();
  if (!before) return fail("No attendance row exists for this employee and date.");
  const del = await deleteVerified(db, "attendance", before.id);
  if (!del.ok) return fail(del.error);
  await logAudit(db, {
    action: "delete", entityType: "attendance", entityId: before.id,
    before: { employee_id: input.employeeId, date: input.date, status: before.status, overtime_hours: before.overtime_hours },
    after: { deleted: true }, reason: input.reason?.trim() || null,
    userId: gate.actor.userId, userEmail: gate.actor.email,
  });
  return { success: true, data: { id: before.id, deleted: true } };
}

export async function listAttendance(filters: {
  employeeId?: string;
  from?: string;
  to?: string;
} = {}): Promise<ActionResult> {
  const { db, error } = await getDb();
  if (!db) return fail(error);
  const gate = await requireRead(db);
  if ("error" in gate) return fail(gate.error);
  let q = db.from("attendance").select("id, employee_id, date, status, overtime_hours, notes").order("date", { ascending: true });
  if (filters.employeeId) q = q.eq("employee_id", filters.employeeId);
  if (filters.from) q = q.gte("date", filters.from);
  if (filters.to) q = q.lte("date", filters.to);
  const { data, error: qError } = await q;
  if (qError) return fail(qError.message);
  return { success: true, data };
}

export async function getAttendanceSummary(input: {
  employeeId?: string;
  from: string;
  to: string;
}): Promise<ActionResult> {
  const { db, error } = await getDb();
  if (!db) return fail(error);
  const gate = await requireRead(db);
  if ("error" in gate) return fail(gate.error);
  let q = db.from("attendance").select("employee_id, status, overtime_hours")
    .gte("date", input.from).lte("date", input.to);
  if (input.employeeId) q = q.eq("employee_id", input.employeeId);
  const { data, error: qError } = await q;
  if (qError) return fail(qError.message);
  const byEmployee = new Map<string, Record<string, number>>();
  for (const r of data ?? []) {
    const row = byEmployee.get(r.employee_id) ?? {
      present: 0, absent: 0, half_day: 0, leave: 0, holiday: 0, overtime_hours: 0, total: 0,
    };
    row[r.status as string] = (row[r.status as string] ?? 0) + 1;
    row.overtime_hours = roundMoney(row.overtime_hours + (Number(r.overtime_hours) || 0));
    row.total += 1;
    byEmployee.set(r.employee_id, row);
  }
  return {
    success: true,
    data: { from: input.from, to: input.to, employees: [...byEmployee.entries()].map(([employeeId, counts]) => ({ employeeId, ...counts })) },
  };
}

// ---------------------------------------------------------------- payroll runs

function daysInMonth(year: number, month: number): number {
  return new Date(year, month, 0).getDate();
}

export async function runPayroll(input: {
  employeeId: string;
  month: number;
  year: number;
  bonus?: number;
  advanceRecoveryRequested?: number;
  deductions?: number;
  previousBalance?: number;
  overtimeRatePerHour?: number;
  pieces?: number;
  notes?: string;
  clientToken?: string;
}): Promise<ActionResult> {
  const { db, error } = await getDb();
  if (!db) return fail(error);
  const gate = await requireWrite(db);
  if ("error" in gate) return fail(gate.error);
  try {
    if (!Number.isInteger(input.month) || input.month < 1 || input.month > 12) {
      return fail("month must be 1–12.");
    }
    // All run inputs are validated up front: bonus, deductions, pieces,
    // advance recovery and overtime rate are never negative; previous
    // balance is a signed carry-in (see module header), so it must only
    // be finite, never NaN.
    for (const [label, v] of [
      ["bonus", input.bonus], ["deductions", input.deductions],
      ["pieces", input.pieces], ["advanceRecoveryRequested", input.advanceRecoveryRequested],
      ["overtimeRatePerHour", input.overtimeRatePerHour],
    ] as const) {
      if (v !== undefined && (!Number.isFinite(v) || v < 0)) return fail(`${label} must be >= 0.`);
    }
    if (input.previousBalance !== undefined && !Number.isFinite(input.previousBalance)) {
      return fail("previousBalance must be a number.");
    }
    if (input.clientToken) {
      const { data: existing } = await db.from("payroll_periods").select("*")
        .eq("client_token", input.clientToken).maybeSingle();
      if (existing) return { success: true, data: existing };
    }
    const { data: employee } = await db.from("employees").select("*").eq("id", input.employeeId).maybeSingle();
    if (!employee) return fail("Employee not found.");
    const { data: live } = await db.from("payroll_periods").select("id, status")
      .eq("employee_id", input.employeeId).eq("month", input.month).eq("year", input.year)
      .neq("status", "reversed").maybeSingle();
    if (live) return fail(`A live payroll run already exists for this employee and period (status: ${live.status}). Reverse it first, or adjust it.`);
    const rules = await getPayrollRules(db);
    const start = `${input.year}-${String(input.month).padStart(2, "0")}-01`;
    const end = `${input.year}-${String(input.month).padStart(2, "0")}-${daysInMonth(input.year, input.month)}`;
    const { data: rows } = await db.from("attendance").select("*")
      .eq("employee_id", input.employeeId).gte("date", start).lte("date", end);
    let present = 0;
    let half = 0;
    let leave = 0;
    let absent = 0;
    let holiday = 0;
    let overtimeHours = 0;
    const markedDates = new Set<string>();
    for (const r of rows ?? []) {
      markedDates.add(r.date as string);
      overtimeHours = roundMoney(overtimeHours + (Number(r.overtime_hours) || 0));
      if (r.status === "present") present += 1;
      else if (r.status === "half_day") half += 1;
      else if (r.status === "leave") leave += 1;
      else if (r.status === "absent") absent += 1;
      else if (r.status === "holiday") holiday += 1;
    }
    // Configurable weekly-off days with NO attendance row: paid only when
    // the (client-confirmable) weekly_off_paid rule says so.
    let weeklyOffPaidDays = 0;
    if (rules.weeklyOffPaid && rules.weeklyOffDays.length) {
      const dim = daysInMonth(input.year, input.month);
      for (let d = 1; d <= dim; d++) {
        const iso = `${input.year}-${String(input.month).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
        if (markedDates.has(iso)) continue;
        if (rules.weeklyOffDays.includes(new Date(input.year, input.month - 1, d).getDay())) {
          weeklyOffPaidDays += 1;
        }
      }
    }
    const paidDays = present + half * rules.halfDayFactor
      + (rules.leavePaid ? leave : 0)
      + (rules.holidayPaid ? holiday : 0)
      + weeklyOffPaidDays;
    const payableDays = roundMoney(paidDays);
    // HISTORICAL snapshot: the employee's rate at run time.
    const appliedRate = roundMoney(Number(employee.base_rate) || 0);
    let basePay: number;
    const warnings: string[] = [];
    if (employee.pay_type === "daily") {
      basePay = dailyPay(present + weeklyOffPaidDays, half, appliedRate, rules.halfDayFactor);
      // dailyPay counts present + half-day; leave/holiday paid days are
      // added at the same daily rate when the rules mark them paid.
      if (rules.leavePaid && leave) basePay = roundMoney(basePay + leave * appliedRate);
      if (rules.holidayPaid && holiday) basePay = roundMoney(basePay + holiday * appliedRate);
    } else if (employee.pay_type === "monthly") {
      if (rules.monthlyMode === "prorated") {
        const dim = daysInMonth(input.year, input.month);
        let denom = dim;
        if (rules.prorationDenominator === "working" && rules.weeklyOffDays.length) {
          let off = 0;
          for (let d = 1; d <= dim; d++) {
            if (rules.weeklyOffDays.includes(new Date(input.year, input.month - 1, d).getDay())) off += 1;
          }
          denom = Math.max(1, dim - off);
        }
        basePay = monthlyProratedPay(appliedRate, payableDays, denom);
      } else {
        basePay = roundMoney(appliedRate);
      }
    } else {
      // piece_rate: pieces x rate when pieces are supplied; otherwise fall
      // back to payable days x rate and say so (piece counts are not
      // tracked by attendance alone).
      if (input.pieces !== undefined) {
        basePay = pieceRatePay(input.pieces, appliedRate);
      } else {
        warnings.push("Piece-rate employee run without a pieces count: base pay falls back to payable days x rate. Supply pieces for a true piece-rate run.");
        basePay = dailyPay(present, half, appliedRate, rules.halfDayFactor);
      }
    }
    const overtimeRate = input.overtimeRatePerHour ?? rules.overtimeRatePerHour ?? 0;
    if (overtimeHours > 0 && overtimeRate === 0) {
      warnings.push("Overtime hours exist but no overtime rate was supplied or configured — overtime pay is 0.");
    }
    const bonus = roundMoney(input.bonus ?? 0);
    const deductions = roundMoney(input.deductions ?? 0);
    if (bonus < 0 || deductions < 0) return fail("Bonus and deductions must be >= 0.");
    // Advance recovery is capped by the employee's open advance balance.
    const { data: advances } = await db.from("employee_advances").select("amount, recovered_amount")
      .eq("employee_id", input.employeeId).eq("status", "open");
    const advanceBalance = (advances ?? []).reduce(
      (s, a) => roundMoney(s + (Number(a.amount) || 0) - (Number(a.recovered_amount) || 0)), 0);
    const breakdown = computePayroll({
      basePay,
      overtimeHours,
      overtimeRatePerHour: overtimeRate,
      bonus,
      advanceBalance,
      advanceRecoveryRequested: input.advanceRecoveryRequested ?? 0,
      deductions,
    });
    const previousBalance = roundMoney(input.previousBalance ?? 0);
    const netPayable = Math.max(0, roundMoney(breakdown.netPayable + previousBalance));
    const { data, error: iError } = await db
      .from("payroll_periods")
      .insert({
        employee_id: input.employeeId, period_start: start, period_end: end,
        month: input.month, year: input.year, pay_type: employee.pay_type,
        applied_rate: appliedRate, payable_days: payableDays,
        present_days: present, half_days: half, leave_days: leave,
        absent_days: absent, holiday_days: holiday,
        overtime_hours: overtimeHours, base_pay: breakdown.basePay,
        overtime_pay: breakdown.overtimePay, bonus: breakdown.bonus,
        advance_recovery: breakdown.advanceRecovered, deductions: breakdown.deductions,
        previous_balance: previousBalance, gross_pay: breakdown.grossPay,
        net_payable: netPayable, paid_amount: 0, balance_amount: netPayable,
        status: "draft", client_token: input.clientToken ?? null,
        notes: input.notes ?? null, created_by: gate.actor.userId,
      })
      .select()
      .single();
    if (iError) return fail(iError.message);
    if (breakdown.advanceRecovered > 0) {
      // Apply the recovery against open advances, oldest first.
      let remaining = breakdown.advanceRecovered;
      const { data: openAdv } = await db.from("employee_advances").select("*")
        .eq("employee_id", input.employeeId).eq("status", "open").order("date", { ascending: true });
      for (const adv of openAdv ?? []) {
        if (remaining <= 0) break;
        const owed = roundMoney(Number(adv.amount) - Number(adv.recovered_amount));
        const take = Math.min(owed, remaining);
        remaining = roundMoney(remaining - take);
        const recovered = roundMoney(Number(adv.recovered_amount) + take);
        await db.from("employee_advances").update({
          recovered_amount: recovered,
          status: recovered >= Number(adv.amount) ? "recovered" : "open",
        }).eq("id", adv.id);
        // Exact per-advance detail so a later reversal restores these
        // rows, not a guess. Best-effort until the Group C migration
        // creates the table; restore falls back to the total then.
        await db.from("payroll_advance_recoveries").insert({
          payroll_id: data.id, advance_id: adv.id, amount: take,
        });
      }
    }
    await logAudit(db, {
      action: "create", entityType: "payroll_periods", entityId: data.id,
      after: {
        employee_id: input.employeeId, month: input.month, year: input.year,
        applied_rate: appliedRate, payable_days: payableDays, net_payable: netPayable,
        status: "draft",
      },
      userId: gate.actor.userId, userEmail: gate.actor.email,
    });
    return { success: true, data: { ...data, warnings, rulesApplied: rules } };
  } catch (err) {
    return fail(errMsg(err));
  }
}

export async function listPayroll(filters: {
  employeeId?: string;
  month?: number;
  year?: number;
  status?: string;
} = {}): Promise<ActionResult> {
  const { db, error } = await getDb();
  if (!db) return fail(error);
  const gate = await requireRead(db);
  if ("error" in gate) return fail(gate.error);
  let q = db.from("payroll_periods").select("*").order("year", { ascending: false }).order("month", { ascending: false });
  if (filters.employeeId) q = q.eq("employee_id", filters.employeeId);
  if (filters.month) q = q.eq("month", filters.month);
  if (filters.year) q = q.eq("year", filters.year);
  if (filters.status) q = q.eq("status", filters.status);
  const { data, error: qError } = await q;
  if (qError) return fail(qError.message);
  return { success: true, data };
}

export async function approvePayroll(id: string, opts: { note?: string } = {}): Promise<ActionResult> {
  const { db, error } = await getDb();
  if (!db) return fail(error);
  const gate = await requireWrite(db);
  if ("error" in gate) return fail(gate.error);
  const { data: period } = await db.from("payroll_periods").select("*").eq("id", id).single();
  if (!period) return fail("Payroll period not found.");
  // Already approved is a successful replay, not a second approval.
  if (period.status === "approved") return { success: true, data: period };
  if (period.status !== "draft") return fail(`Only a draft payroll can be approved (status: ${period.status}).`);
  const { data: updated, error: uError } = await db
    .from("payroll_periods")
    .update({ status: "approved", approved_by: gate.actor.userId, approved_at: new Date().toISOString(), updated_by: gate.actor.userId })
    .eq("id", id)
    .eq("status", "draft")
    .select()
    .single();
  if (uError || !updated) {
    const { data: now } = await db.from("payroll_periods").select("*").eq("id", id).maybeSingle();
    if (now?.status === "approved") return { success: true, data: now };
    return fail("Payroll could not be approved (concurrent change?).");
  }
  await logAudit(db, {
    action: "approve", entityType: "payroll_periods", entityId: id,
    before: { status: "draft" }, after: { status: "approved", net_payable: period.net_payable },
    reason: opts.note ?? null, userId: gate.actor.userId, userEmail: gate.actor.email,
  });
  return { success: true, data: updated };
}

/**
 * Authorized adjustment to an APPROVED (not fully paid) payroll: the
 * period stays locked otherwise. The adjustment changes net/balance by
 * exactly `delta` and is audited with a mandatory reason.
 */
export async function adjustPayroll(
  id: string,
  delta: number,
  reason: string,
): Promise<ActionResult> {
  const { db, error } = await getDb();
  if (!db) return fail(error);
  const gate = await requireWrite(db);
  if ("error" in gate) return fail(gate.error);
  if (!reason?.trim()) return fail("A reason is mandatory for payroll adjustments.");
  if (!Number.isFinite(delta)) return fail("delta must be a finite number.");
  const { data: period } = await db.from("payroll_periods").select("*").eq("id", id).single();
  if (!period) return fail("Payroll period not found.");
  if (!["approved", "partially_paid", "paid"].includes(period.status)) {
    return fail(`Only an approved payroll can be adjusted (status: ${period.status}).`);
  }
  const net = roundMoney(Number(period.net_payable) + delta);
  if (net < Number(period.paid_amount)) {
    return fail("Adjustment would take net payable below amounts already paid.");
  }
  const { data: updated, error: uError } = await db
    .from("payroll_periods")
    .update({
      adjustment_amount: roundMoney(Number(period.adjustment_amount) + delta),
      net_payable: net,
      balance_amount: roundMoney(net - Number(period.paid_amount)),
      // A positive adjustment on a paid period re-opens its balance
      // instead of leaving it stuck at "paid" with money still owed.
      status: periodStatus(net, Number(period.paid_amount), period.status),
    })
    .eq("id", id)
    .select()
    .single();
  if (uError) return fail(uError.message);
  await logAudit(db, {
    action: "payroll_adjustment", entityType: "payroll_periods", entityId: id,
    before: { net_payable: period.net_payable },
    after: { net_payable: net, adjustment_delta: delta },
    reason, userId: gate.actor.userId, userEmail: gate.actor.email,
  });
  return { success: true, data: updated };
}

/**
 * Pay a payroll period. Multiple partial payments are allowed; each
 * keeps its own date/method/reference. When a cash account is given,
 * the outflow is recorded once in cash_ledger as a payroll settlement
 * (distinct from purchase/expense settlements). paid_amount is
 * maintained incrementally — payroll_payments rows are the history.
 */
export async function payPayroll(input: {
  payrollId: string;
  amount: number;
  date?: string;
  paymentMethod?: string;
  cashAccountId?: string | null;
  account?: "cash" | "bank" | "online";
  referenceNo?: string;
  notes?: string;
  /** Stable per-submission token: a double-click or retry replays the first payment. */
  clientToken?: string;
}): Promise<ActionResult> {
  const { db, error } = await getDb();
  if (!db) return fail(error);
  const gate = await requirePay(db);
  if ("error" in gate) return fail(gate.error);
  try {
    const amount = Number(input.amount);
    if (!Number.isFinite(amount) || amount <= 0) return fail("Payment amount must be > 0.");
    const { data: period } = await db.from("payroll_periods").select("*").eq("id", input.payrollId).single();
    if (!period) return fail("Payroll period not found.");
    if (!["approved", "partially_paid"].includes(period.status)) {
      return fail(`Only an approved payroll can be paid (status: ${period.status}).`);
    }
    if (amount > Number(period.balance_amount)) {
      return fail(`Payment (${amount}) exceeds the unpaid balance (${period.balance_amount}).`);
    }
    // Same-submission replay: the payment already exists, so this
    // call returns the period as it now stands instead of paying
    // a second time. (Two different operators paying the same
    // period concurrently is a separate, still-open race on the
    // balance read -- see the Phase D report.)
    if (input.clientToken) {
      const existing = await byToken(db, input.clientToken);
      if (existing) {
        const { data: current } = await db.from("payroll_periods").select("*").eq("id", input.payrollId).maybeSingle();
        return { success: true, data: current ?? period };
      }
    }
    const date = input.date ?? new Date().toISOString();
    const { data: payment, error: iError } = await db
      .from("payroll_payments")
      .insert({
        payroll_id: input.payrollId, date, amount: roundMoney(amount),
        payment_method: input.paymentMethod ?? "cash",
        cash_account_id: input.cashAccountId ?? null, account: input.account ?? null,
        reference_no: input.referenceNo ?? null, notes: input.notes ?? null,
        client_token: input.clientToken ?? null,
        created_by: gate.actor.userId,
      })
      .select()
      .single();
    if (iError) {
      // Lost the insert race to the same token: replay the winner.
      if (isUniqueViolation(iError) && input.clientToken) {
        const existing = await byToken(db, input.clientToken);
        if (existing) {
          const { data: current } = await db.from("payroll_periods").select("*").eq("id", input.payrollId).maybeSingle();
          return { success: true, data: current ?? period };
        }
      }
      return fail(iError.message);
    }
    if (input.cashAccountId || input.account) {
      const kind = input.account ?? "cash";
      let acctId = input.cashAccountId ?? null;
      let prevBal = 0;
      if (acctId) {
        const { data: last } = await db.from("cash_ledger").select("running_balance")
          .eq("cash_account_id", acctId).order("created_at", { ascending: false }).limit(1).maybeSingle();
        prevBal = last ? Number(last.running_balance) || 0 : 0;
      } else {
        const { data: last } = await db.from("cash_ledger").select("running_balance")
          .eq("account", kind).order("created_at", { ascending: false }).limit(1).maybeSingle();
        prevBal = last ? Number(last.running_balance) || 0 : 0;
      }
      const { error: cError } = await db.from("cash_ledger").insert({
        date, voucher_type: "payroll", voucher_id: payment.id,
        voucher_no: `PAYROLL-${period.year}-${String(period.month).padStart(2, "0")}`,
        account: kind, cash_account_id: acctId, debit: 0, credit: roundMoney(amount),
        running_balance: cashRunningBalance(prevBal, 0, roundMoney(amount)),
        description: `Salary payment — employee ${period.employee_id}`,
        settlement_kind: "payroll", created_by: gate.actor.userId,
      });
      if (cError) return fail(cError.message);
    }
    const paid = roundMoney(Number(period.paid_amount) + amount);
    const balance = roundMoney(Number(period.net_payable) - paid);
    const { data: updated, error: uError } = await db
      .from("payroll_periods")
      .update({
        paid_amount: paid, balance_amount: balance,
        status: balance <= 0 ? "paid" : "partially_paid",
      })
      .eq("id", input.payrollId)
      .select()
      .single();
    if (uError) return fail(uError.message);
    await logAudit(db, {
      action: "pay", entityType: "payroll_periods", entityId: input.payrollId,
      before: { paid_amount: period.paid_amount, balance_amount: period.balance_amount },
      after: { paid_amount: paid, balance_amount: balance },
      reason: input.referenceNo ?? null, userId: gate.actor.userId, userEmail: gate.actor.email,
    });
    return { success: true, data: updated };
  } catch (err) {
    return fail(errMsg(err));
  }
}

/**
 * Mirror back the NET cash still out for one payment (original leg +
 * any edit mirrors), per account, under a unique-keyed voucher type
 * so a retry never double-mirrors.
 */
async function mirrorPaymentCash(
  db: Db, pay: any, period: any, voucherType: string, description: string, userId: string,
): Promise<{ ok: true } | { ok: false; error: string }> {
  const { data: legs } = await db.from("cash_ledger").select("*")
    .eq("voucher_id", pay.id).in("voucher_type", ["payroll", "payroll_edit"]);
  const byAccount = new Map<string, { account: CashKind; cashAccountId: string | null; net: number }>();
  for (const l of (legs ?? []) as any[]) {
    const key = `${l.account}|${l.cash_account_id ?? ""}`;
    const entry = byAccount.get(key) ?? {
      account: (l.account ?? "cash") as CashKind, cashAccountId: l.cash_account_id ?? null, net: 0,
    };
    entry.net = roundMoney(entry.net + (Number(l.credit) || 0) - (Number(l.debit) || 0));
    byAccount.set(key, entry);
  }
  let lineNo = 0;
  for (const entry of byAccount.values()) {
    if (entry.net === 0) continue;
    const mirror = await cashLeg(db, {
      date: new Date().toISOString(), voucherType, voucherId: pay.id,
      voucherNo: `PAYROLL-${period.year}-${String(period.month).padStart(2, "0")}-R`,
      account: entry.account, cashAccountId: entry.cashAccountId,
      debit: entry.net > 0 ? entry.net : 0, credit: entry.net < 0 ? -entry.net : 0,
      description, settlementKind: "payroll", lineNo: lineNo++, userId,
    });
    if (!mirror.ok) return mirror;
  }
  return { ok: true };
}

/**
 * Reverse a payroll period, unwinding everything it posted: each
 * payment's cash leg is mirrored back (unique-keyed, so a retry never
 * double-mirrors) and its row deleted, and the advance recovery is
 * restored to the employee's advances. A paid period is therefore no
 * longer stuck — reversal is the audited way out, with a reason.
 */
export async function reversePayroll(id: string, reason: string): Promise<ActionResult> {
  const { db, error } = await getDb();
  if (!db) return fail(error);
  const gate = await requireWrite(db);
  if ("error" in gate) return fail(gate.error);
  if (!reason?.trim()) return fail("A reason is mandatory to reverse a payroll period.");
  const { data: period } = await db.from("payroll_periods").select("*").eq("id", id).single();
  if (!period) return fail("Payroll period not found.");
  if (period.status === "reversed") return { success: true, data: period };
  const { data: payments } = await db.from("payroll_payments").select("*").eq("payroll_id", id);
  const vendorPaid = (payments ?? []).find((pay: any) => isVendorAllocated(pay));
  if (vendorPaid) {
    return fail(`This payroll was paid through a vendor payment (${vendorPaid.notes}). Reverse that vendor payment in the Daybook first, then reverse this payroll. Nothing was changed.`);
  }
  for (const pay of (payments ?? []) as any[]) {
    const mirror = await mirrorPaymentCash(
      db, pay, period, "payroll_reversal",
      `Payroll payment reversal: ${reason}`, gate.actor.userId,
    );
    if (!mirror.ok) return fail(mirror.error);
    const del = await deleteVerified(db, "payroll_payments", pay.id);
    if (!del.ok) return fail(`Could not remove a payment of this payroll: ${del.error} Cash already mirrored is unique-keyed, so retrying after fixing the cause will not double-post it.`);
  }
  const { restored } = await restoreAdvanceRecovery(db, period);
  const { data: updated, error: uError } = await db
    .from("payroll_periods")
    .update({
      status: "reversed", reversal_reason: reason, balance_amount: 0,
      paid_amount: 0, advance_recovery: 0, updated_by: gate.actor.userId,
    })
    .eq("id", id)
    .select()
    .single();
  if (uError) {
    const { data: now } = await db.from("payroll_periods").select("*").eq("id", id).maybeSingle();
    if (now?.status === "reversed") return { success: true, data: now };
    return fail(uError.message);
  }
  await logAudit(db, {
    action: "reverse", entityType: "payroll_periods", entityId: id,
    before: { status: period.status, paid_amount: period.paid_amount, advance_recovery: period.advance_recovery },
    after: { status: "reversed", payments_reversed: (payments ?? []).length, advance_restored: restored },
    reason, userId: gate.actor.userId, userEmail: gate.actor.email,
  });
  return { success: true, data: updated };
}

/**
 * Per-row Edit of a payroll period (draft or finalized): bonus,
 * deductions, previous balance and notes. Base/overtime/advance
 * recovery are run snapshots and stay; net/balance/status recompute,
 * so raising net on a paid period re-opens it. Net may never drop
 * below what is already paid — delete/edit a payment first.
 */
export async function updatePayrollPeriod(input: {
  id: string;
  bonus?: number;
  deductions?: number;
  previousBalance?: number;
  notes?: string | null;
  reason?: string;
}): Promise<ActionResult> {
  const { db, error } = await getDb();
  if (!db) return fail(error);
  const gate = await requireWrite(db);
  if ("error" in gate) return fail(gate.error);
  const { data: period } = await db.from("payroll_periods").select("*").eq("id", input.id).maybeSingle();
  if (!period) return fail("Payroll period not found.");
  if (period.status === "reversed") return fail("A reversed payroll cannot be edited. Run a new payroll for this period.");
  const bonus = input.bonus !== undefined ? roundMoney(input.bonus) : Number(period.bonus);
  const deductions = input.deductions !== undefined ? roundMoney(input.deductions) : Number(period.deductions);
  const previousBalance = input.previousBalance !== undefined
    ? roundMoney(input.previousBalance) : Number(period.previous_balance);
  if (!Number.isFinite(bonus) || bonus < 0) return fail("Bonus must be >= 0.");
  if (!Number.isFinite(deductions) || deductions < 0) return fail("Deductions must be >= 0.");
  if (!Number.isFinite(previousBalance)) return fail("Previous balance must be a number.");
  const { grossPay: gross, netPayable: net } = payrollNetAfterEdit({
    basePay: Number(period.base_pay), overtimePay: Number(period.overtime_pay),
    bonus, advanceRecovery: Number(period.advance_recovery), deductions,
    previousBalance, adjustmentAmount: Number(period.adjustment_amount || 0),
  });
  const paid = Number(period.paid_amount);
  if (net < paid) return fail(`Edited net payable (${net}) is below amounts already paid (${paid}). Edit or delete a payment first.`);
  const { data: updated, error: uError } = await db.from("payroll_periods").update({
    bonus, deductions, previous_balance: previousBalance, gross_pay: gross,
    net_payable: net, balance_amount: roundMoney(net - paid),
    status: periodStatus(net, paid, period.status),
    notes: input.notes !== undefined ? input.notes : period.notes,
    updated_by: gate.actor.userId,
  }).eq("id", input.id).select().single();
  if (uError) return fail(uError.message);
  await logAudit(db, {
    action: "update", entityType: "payroll_periods", entityId: input.id,
    before: { bonus: period.bonus, deductions: period.deductions, previous_balance: period.previous_balance, net_payable: period.net_payable, status: period.status },
    after: { bonus, deductions, previous_balance: previousBalance, net_payable: net, status: updated.status },
    reason: input.reason?.trim() || null, userId: gate.actor.userId, userEmail: gate.actor.email,
  });
  return { success: true, data: updated };
}

/**
 * Per-row Delete of a payroll period (draft or finalized). Payments
 * block it (delete/reverse them first, or reverse the whole period);
 * the advance recovery is restored before the row goes, verified.
 */
export async function deletePayrollPeriod(id: string, reason?: string): Promise<ActionResult> {
  const { db, error } = await getDb();
  if (!db) return fail(error);
  const gate = await requireWrite(db);
  if ("error" in gate) return fail(gate.error);
  const { data: period } = await db.from("payroll_periods").select("*").eq("id", id).maybeSingle();
  if (!period) return fail("Payroll period not found.");
  const { count } = await db.from("payroll_payments")
    .select("id", { count: "exact", head: true }).eq("payroll_id", id);
  if ((count ?? 0) > 0) {
    return fail(`This payroll has ${count} payment(s). Delete those payments first, or reverse the payroll (which unwinds payments and advances). Nothing was deleted.`);
  }
  const { restored } = await restoreAdvanceRecovery(db, period);
  const del = await deleteVerified(db, "payroll_periods", id);
  if (!del.ok) return fail(del.error);
  await logAudit(db, {
    action: "delete", entityType: "payroll_periods", entityId: id,
    before: { employee_id: period.employee_id, month: period.month, year: period.year, status: period.status, net_payable: period.net_payable },
    after: { deleted: true, advance_restored: restored },
    reason: reason?.trim() || null, userId: gate.actor.userId, userEmail: gate.actor.email,
  });
  return { success: true, data: { id, deleted: true, advanceRestored: restored } };
}

/**
 * Per-row Edit of one payroll payment: amount/date/method/reference/
 * account. The cash leg is corrected by a delta mirror (or moved
 * between accounts), and the period's paid/balance/status recompute —
 * a paid period un-sticks when its payment shrinks. clientToken makes
 * the cash correction replay-safe.
 */
export async function updatePayrollPayment(input: {
  id: string;
  amount?: number;
  date?: string;
  paymentMethod?: string;
  cashAccountId?: string | null;
  account?: CashKind;
  referenceNo?: string | null;
  notes?: string | null;
  clientToken?: string;
}): Promise<ActionResult> {
  const { db, error } = await getDb();
  if (!db) return fail(error);
  const gate = await requirePay(db);
  if ("error" in gate) return fail(gate.error);
  const { data: pay } = await db.from("payroll_payments").select("*").eq("id", input.id).maybeSingle();
  if (!pay) return fail("Payroll payment not found.");
  if (isVendorAllocated(pay)) return fail(`This payment came from a vendor payment (${pay.notes}). Edit/reverse it in the Daybook so the allocation stays in step.`);
  const { data: period } = await db.from("payroll_periods").select("*").eq("id", pay.payroll_id).maybeSingle();
  if (!period) return fail("Payroll period not found.");
  if (period.status === "reversed") return fail("This payroll is reversed; its payments can no longer be edited.");
  const amount = input.amount !== undefined ? roundMoney(input.amount) : Number(pay.amount);
  if (!Number.isFinite(amount) || amount <= 0) return fail("Payment amount must be > 0.");
  const delta = roundMoney(amount - Number(pay.amount));
  const paidAfter = roundMoney(Number(period.paid_amount) + delta);
  if (paidAfter > Number(period.net_payable)) {
    return fail(`Edited payments (${paidAfter}) would exceed net payable (${period.net_payable}).`);
  }
  const account = input.account ?? (pay.account as CashKind | null) ?? undefined;
  const cashAccountId = input.cashAccountId !== undefined ? input.cashAccountId : pay.cash_account_id;
  const leg = await findCashLeg(db, "payroll", pay.id);
  const tokenTag = input.clientToken ? ` [edit:${input.clientToken}]` : "";
  if (leg) {
    const moved = (leg.cash_account_id ?? null) !== (cashAccountId ?? null)
      || (leg.account ?? "cash") !== (account ?? leg.account ?? "cash");
    if (moved) {
      const back = await cashLeg(db, {
        date: new Date().toISOString(), voucherType: "payroll_edit", voucherId: pay.id,
        voucherNo: `PAYROLL-${period.year}-${String(period.month).padStart(2, "0")}-E`,
        account: (leg.account ?? "cash") as CashKind, cashAccountId: leg.cash_account_id ?? null,
        debit: Number(leg.credit) || Number(pay.amount), credit: 0,
        description: `Payroll payment moved to another account${tokenTag}`,
        settlementKind: "payroll", lineNo: 0, userId: gate.actor.userId,
      });
      if (!back.ok) return fail(back.error);
      const out = await cashLeg(db, {
        date: input.date ?? pay.date, voucherType: "payroll_edit", voucherId: pay.id,
        voucherNo: `PAYROLL-${period.year}-${String(period.month).padStart(2, "0")}-E`,
        account: account ?? (leg.account as CashKind) ?? "cash", cashAccountId,
        debit: 0, credit: amount,
        description: `Payroll payment (edited account/amount)${tokenTag}`,
        settlementKind: "payroll", lineNo: 1, userId: gate.actor.userId,
      });
      if (!out.ok) return fail(out.error);
    } else if (delta !== 0) {
      const fix = await cashLeg(db, {
        date: new Date().toISOString(), voucherType: "payroll_edit", voucherId: pay.id,
        voucherNo: `PAYROLL-${period.year}-${String(period.month).padStart(2, "0")}-E`,
        account: (leg.account ?? "cash") as CashKind, cashAccountId: leg.cash_account_id ?? null,
        debit: delta < 0 ? -delta : 0, credit: delta > 0 ? delta : 0,
        description: `Payroll payment amount edited ${pay.amount} -> ${amount}${tokenTag}`,
        settlementKind: "payroll",
        lineNo: await nextEditLineNo(db, "payroll_edit", pay.id, tokenTag),
        userId: gate.actor.userId,
      });
      if (!fix.ok) return fail(fix.error);
    }
  } else if (cashAccountId || account) {
    // Legacy payment with no cash leg: editing it onto an account
    // posts the leg now, so cash finally reflects the payment.
    const out = await cashLeg(db, {
      date: input.date ?? pay.date, voucherType: "payroll", voucherId: pay.id,
      voucherNo: `PAYROLL-${period.year}-${String(period.month).padStart(2, "0")}`,
      account: account ?? "cash", cashAccountId, debit: 0, credit: amount,
      description: `Salary payment — employee ${period.employee_id}`,
      settlementKind: "payroll", userId: gate.actor.userId,
    });
    if (!out.ok) return fail(out.error);
  }
  const { data: updated, error: uError } = await db.from("payroll_payments").update({
    amount, date: input.date ?? pay.date,
    payment_method: input.paymentMethod ?? pay.payment_method,
    cash_account_id: cashAccountId ?? null, account: account ?? null,
    reference_no: input.referenceNo !== undefined ? input.referenceNo : pay.reference_no,
    notes: input.notes !== undefined ? input.notes : pay.notes,
  }).eq("id", input.id).select().single();
  if (uError) return fail(uError.message);
  const balance = roundMoney(Number(period.net_payable) - paidAfter);
  const { data: periodAfter, error: pError } = await db.from("payroll_periods").update({
    paid_amount: paidAfter, balance_amount: balance,
    status: periodStatus(Number(period.net_payable), paidAfter, period.status),
  }).eq("id", period.id).select().single();
  if (pError) return fail(pError.message);
  await logAudit(db, {
    action: "update", entityType: "payroll_payments", entityId: input.id,
    before: { amount: pay.amount, account: pay.account, cash_account_id: pay.cash_account_id },
    after: { amount, account: account ?? null, cash_account_id: cashAccountId ?? null, period_paid: paidAfter, period_status: periodAfter.status },
    userId: gate.actor.userId, userEmail: gate.actor.email,
  });
  return { success: true, data: { payment: updated, period: periodAfter } };
}

/** Next free line_no for edit mirrors; a retry carrying the same edit
 * token reuses its line, so the unique index replays it. */
async function nextEditLineNo(db: Db, voucherType: string, voucherId: string, tokenTag: string): Promise<number> {
  const { data } = await db.from("cash_ledger").select("line_no, description")
    .eq("voucher_type", voucherType).eq("voucher_id", voucherId);
  const rows = (data ?? []) as any[];
  if (tokenTag) {
    const mine = rows.find((r) => typeof r.description === "string" && r.description.includes(tokenTag));
    if (mine) return Number(mine.line_no) || 0;
  }
  return rows.reduce((m, r) => Math.max(m, (Number(r.line_no) || 0) + 1), 0);
}

/**
 * Per-row Delete of one payroll payment: cash mirrored back, row
 * deleted (verified), period paid/balance/status recomputed — a paid
 * period re-opens instead of staying stuck.
 */
export async function deletePayrollPayment(id: string, reason?: string): Promise<ActionResult> {
  const { db, error } = await getDb();
  if (!db) return fail(error);
  const gate = await requirePay(db);
  if ("error" in gate) return fail(gate.error);
  const { data: pay } = await db.from("payroll_payments").select("*").eq("id", id).maybeSingle();
  if (!pay) return fail("Payroll payment not found.");
  if (isVendorAllocated(pay)) return fail(`This payment came from a vendor payment (${pay.notes}). Reverse it in the Daybook so the allocation stays in step.`);
  const { data: period } = await db.from("payroll_periods").select("*").eq("id", pay.payroll_id).maybeSingle();
  if (!period) return fail("Payroll period not found.");
  if (period.status === "reversed") return fail("This payroll is reversed; its payments can no longer be deleted here.");
  const mirror = await mirrorPaymentCash(
    db, pay, period, "payroll_payment_reversal",
    `Payroll payment deleted${reason?.trim() ? `: ${reason.trim()}` : ""}`,
    gate.actor.userId,
  );
  if (!mirror.ok) return fail(mirror.error);
  const del = await deleteVerified(db, "payroll_payments", id);
  if (!del.ok) return fail(`${del.error} Cash already mirrored is unique-keyed, so retrying will not double-post it.`);
  const paidAfter = Math.max(0, roundMoney(Number(period.paid_amount) - Number(pay.amount)));
  const balance = roundMoney(Number(period.net_payable) - paidAfter);
  const { data: periodAfter, error: pError } = await db.from("payroll_periods").update({
    paid_amount: paidAfter, balance_amount: balance,
    status: periodStatus(Number(period.net_payable), paidAfter, period.status),
  }).eq("id", period.id).select().single();
  if (pError) return fail(pError.message);
  await logAudit(db, {
    action: "delete", entityType: "payroll_payments", entityId: id,
    before: { payroll_id: pay.payroll_id, amount: pay.amount, account: pay.account },
    after: { deleted: true, period_paid: paidAfter, period_status: periodAfter.status },
    reason: reason?.trim() || null, userId: gate.actor.userId, userEmail: gate.actor.email,
  });
  return { success: true, data: { id, deleted: true, period: periodAfter } };
}

// ---------------------------------------------------------------- reports & advances

export async function getPayrollRegister(input: {
  month: number;
  year: number;
}): Promise<ActionResult> {
  const { db, error } = await getDb();
  if (!db) return fail(error);
  const gate = await requireRead(db);
  if ("error" in gate) return fail(gate.error);
  const { data, error: qError } = await db.from("payroll_periods").select("*")
    .eq("month", input.month).eq("year", input.year)
    .neq("status", "reversed").order("employee_id", { ascending: true });
  if (qError) return fail(qError.message);
  const totals = (data ?? []).reduce((t, p) => ({
    gross: roundMoney(t.gross + (Number(p.gross_pay) || 0)),
    net: roundMoney(t.net + (Number(p.net_payable) || 0)),
    paid: roundMoney(t.paid + (Number(p.paid_amount) || 0)),
    balance: roundMoney(t.balance + (Number(p.balance_amount) || 0)),
  }), { gross: 0, net: 0, paid: 0, balance: 0 });
  return { success: true, data: { month: input.month, year: input.year, rows: data, totals } };
}

/**
 * Payroll estimate for one month, computed server-side from the
 * CONFIGURED payroll rules (app_settings 'payroll_rules') — never from
 * hard-coded factors on the page. Read-only: it creates no periods and
 * recovers no advances. The estimate assumes open advances are recovered
 * in full; a real run recovers only the amount requested, capped by the
 * balance. Piece-rate staff without a pieces count fall back to payable
 * days x rate, exactly as a run without pieces does, and are flagged.
 */
export async function getPayrollEstimate(input: {
  month: number;
  year: number;
}): Promise<ActionResult> {
  const { db, error } = await getDb();
  if (!db) return fail(error);
  const gate = await requireRead(db);
  if ("error" in gate) return fail(gate.error);
  if (!Number.isInteger(input.month) || input.month < 1 || input.month > 12 || !Number.isInteger(input.year)) {
    return fail("month must be 1–12 and year must be a year.");
  }
  const start = `${input.year}-${String(input.month).padStart(2, "0")}-01`;
  const end = `${input.year}-${String(input.month).padStart(2, "0")}-${daysInMonth(input.year, input.month)}`;
  const rules = await getPayrollRules(db);
  const [emps, att, advs] = await Promise.all([
    db.from("employees").select("*").eq("is_active", true).order("full_name", { ascending: true }),
    db.from("attendance").select("*").gte("date", start).lte("date", end),
    db.from("employee_advances").select("employee_id, amount, recovered_amount").eq("status", "open"),
  ]);
  if (emps.error) return fail(emps.error.message);
  if (att.error) return fail(att.error.message);
  if (advs.error) return fail(advs.error.message);
  const rows = (emps.data ?? []).map((employee: any) => {
    let present = 0; let half = 0; let leave = 0; let absent = 0; let holiday = 0; let overtimeHours = 0;
    const markedDates = new Set<string>();
    for (const r of (att.data ?? []) as any[]) {
      if (r.employee_id !== employee.id) continue;
      markedDates.add(r.date as string);
      overtimeHours = roundMoney(overtimeHours + (Number(r.overtime_hours) || 0));
      if (r.status === "present") present += 1;
      else if (r.status === "half_day") half += 1;
      else if (r.status === "leave") leave += 1;
      else if (r.status === "absent") absent += 1;
      else if (r.status === "holiday") holiday += 1;
    }
    let weeklyOffPaidDays = 0;
    if (rules.weeklyOffPaid && rules.weeklyOffDays.length) {
      const dim = daysInMonth(input.year, input.month);
      for (let d = 1; d <= dim; d++) {
        const iso = `${input.year}-${String(input.month).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
        if (markedDates.has(iso)) continue;
        if (rules.weeklyOffDays.includes(new Date(input.year, input.month - 1, d).getDay())) weeklyOffPaidDays += 1;
      }
    }
    const payableDays = roundMoney(
      present + half * rules.halfDayFactor + (rules.leavePaid ? leave : 0) + (rules.holidayPaid ? holiday : 0) + weeklyOffPaidDays,
    );
    const rate = roundMoney(Number(employee.base_rate) || 0);
    let basePay: number;
    let pieceFallback = false;
    if (employee.pay_type === "daily") {
      basePay = dailyPay(present + weeklyOffPaidDays, half, rate, rules.halfDayFactor);
      if (rules.leavePaid && leave) basePay = roundMoney(basePay + leave * rate);
      if (rules.holidayPaid && holiday) basePay = roundMoney(basePay + holiday * rate);
    } else if (employee.pay_type === "monthly") {
      if (rules.monthlyMode === "prorated") {
        const dim = daysInMonth(input.year, input.month);
        let denom = dim;
        if (rules.prorationDenominator === "working" && rules.weeklyOffDays.length) {
          let off = 0;
          for (let d = 1; d <= dim; d++) {
            if (rules.weeklyOffDays.includes(new Date(input.year, input.month - 1, d).getDay())) off += 1;
          }
          denom = Math.max(1, dim - off);
        }
        basePay = monthlyProratedPay(rate, payableDays, denom);
      } else {
        basePay = roundMoney(rate);
      }
    } else {
      pieceFallback = true;
      basePay = dailyPay(present, half, rate, rules.halfDayFactor);
    }
    const overtimeRate = rules.overtimeRatePerHour ?? 0;
    const overtimePayAmount = overtimeHours > 0 && overtimeRate > 0 ? roundMoney(overtimeHours * overtimeRate) : 0;
    const openAdvances = (advs.data ?? []).filter((a: any) => a.employee_id === employee.id)
      .reduce((s: number, a: any) => roundMoney(s + (Number(a.amount) || 0) - (Number(a.recovered_amount) || 0)), 0);
    const gross = roundMoney(basePay + overtimePayAmount);
    const estimatedNet = Math.max(0, roundMoney(gross - openAdvances));
    return {
      employeeId: employee.id, employeeName: employee.full_name, payType: employee.pay_type,
      present, half_day: half, leave, absent, holiday, overtime_hours: overtimeHours,
      payableDays, basePay, overtimePay: overtimePayAmount, openAdvances, estimatedNet, pieceFallback,
    };
  });
  const totals = rows.reduce((t, r) => ({
    base: roundMoney(t.base + r.basePay), overtime: roundMoney(t.overtime + r.overtimePay),
    advances: roundMoney(t.advances + r.openAdvances), net: roundMoney(t.net + r.estimatedNet),
  }), { base: 0, overtime: 0, advances: 0, net: 0 });
  return { success: true, data: { month: input.month, year: input.year, rules, rows, totals } };
}

export async function getUnpaidSalaries(): Promise<ActionResult> {
  const { db, error } = await getDb();
  if (!db) return fail(error);
  const gate = await requireRead(db);
  if ("error" in gate) return fail(gate.error);
  const { data, error: qError } = await db.from("payroll_periods").select("*")
    .in("status", ["approved", "partially_paid"])
    .gt("balance_amount", 0)
    .order("year", { ascending: true }).order("month", { ascending: true });
  if (qError) return fail(qError.message);
  const totalUnpaid = (data ?? []).reduce((s, p) => roundMoney(s + (Number(p.balance_amount) || 0)), 0);
  return { success: true, data: { rows: data, totalUnpaid } };
}

export async function listPayrollPayments(payrollId: string): Promise<ActionResult> {
  const { db, error } = await getDb();
  if (!db) return fail(error);
  const gate = await requireRead(db);
  if ("error" in gate) return fail(gate.error);
  const { data, error: qError } = await db.from("payroll_payments").select("*")
    .eq("payroll_id", payrollId).order("date", { ascending: true });
  if (qError) return fail(qError.message);
  return { success: true, data };
}

/**
 * Record an advance: token-guarded (a double-click replays the first
 * row) and cash-posted — money given before payday leaves cash/bank
 * now, recovery later only reduces the salary payment. Defaults to
 * the cash kind when no account is chosen. Token/account columns are
 * probed: before the Group C migration the row still saves and the
 * cash leg (keyed by advance id) still posts.
 */
export async function recordAdvance(input: {
  employeeId: string;
  date?: string;
  amount: number;
  notes?: string;
  cashAccountId?: string | null;
  account?: CashKind;
  clientToken?: string;
}): Promise<ActionResult> {
  const { db, error } = await getDb();
  if (!db) return fail(error);
  const gate = await requireWrite(db);
  if ("error" in gate) return fail(gate.error);
  const amount = Number(input.amount);
  if (!Number.isFinite(amount) || amount <= 0) return fail("Advance amount must be > 0.");
  if (input.clientToken) {
    const { data: existing, error: tokenError } = await db.from("employee_advances")
      .select("*").eq("client_token", input.clientToken).maybeSingle();
    if (!tokenError && existing) return { success: true, data: existing };
  }
  const date = input.date ?? new Date().toISOString().slice(0, 10);
  const account: CashKind = input.account ?? "cash";
  const baseRow = {
    employee_id: input.employeeId, date,
    amount: roundMoney(amount), notes: input.notes ?? null,
    created_by: gate.actor.userId,
  };
  let { data, error: iError } = await db.from("employee_advances").insert({
    ...baseRow, client_token: input.clientToken ?? null,
    account, cash_account_id: input.cashAccountId ?? null,
  }).select().single();
  if (iError && isMissingRelation(iError)) {
    ({ data, error: iError } = await db.from("employee_advances")
      .insert(baseRow).select().single());
  }
  if (iError) {
    if (isUniqueViolation(iError) && input.clientToken) {
      const { data: existing } = await db.from("employee_advances")
        .select("*").eq("client_token", input.clientToken).maybeSingle();
      if (existing) return { success: true, data: existing };
    }
    return fail(iError.message);
  }
  const leg = await cashLeg(db, {
    date, voucherType: "advance", voucherId: data.id,
    voucherNo: `ADV-${String(data.id).slice(0, 8).toUpperCase()}`,
    account, cashAccountId: input.cashAccountId ?? null,
    debit: 0, credit: roundMoney(amount),
    description: `Employee advance — employee ${input.employeeId}`,
    settlementKind: "payroll", userId: gate.actor.userId,
  });
  if (!leg.ok) {
    return fail(`Advance saved but its cash entry failed: ${leg.error} Edit the advance onto an account to post the cash leg, or delete it and re-enter.`);
  }
  await logAudit(db, {
    action: "create", entityType: "employee_advances", entityId: data.id,
    after: { employee_id: input.employeeId, amount: roundMoney(amount), account },
    userId: gate.actor.userId, userEmail: gate.actor.email,
  });
  return { success: true, data };
}

/**
 * Per-row Edit of an advance. Amount may not drop below what payroll
 * already recovered; the cash leg follows by delta mirror (or moves
 * account). Daybook daily-wage rows are edited in the Daybook, where
 * their expense lives — editing them here would split the pair.
 */
export async function updateAdvance(input: {
  id: string;
  employeeId?: string;
  date?: string;
  amount?: number;
  notes?: string | null;
  cashAccountId?: string | null;
  account?: CashKind;
  clientToken?: string;
}): Promise<ActionResult> {
  const { db, error } = await getDb();
  if (!db) return fail(error);
  const gate = await requireWrite(db);
  if ("error" in gate) return fail(gate.error);
  const { data: adv } = await db.from("employee_advances").select("*").eq("id", input.id).maybeSingle();
  if (!adv) return fail("Advance not found.");
  if (isDaybookWage(adv)) return fail("This is a Daybook daily-wage record. Edit it in the Daybook expense so both records stay in step.");
  if (adv.status === "reversed") return fail("A reversed advance cannot be edited.");
  const amount = input.amount !== undefined ? roundMoney(input.amount) : Number(adv.amount);
  if (!Number.isFinite(amount) || amount <= 0) return fail("Advance amount must be > 0.");
  const recovered = Number(adv.recovered_amount) || 0;
  if (amount < recovered) {
    return fail(`Advance amount (${amount}) is below the ${recovered} already recovered by payroll. Reverse that payroll first.`);
  }
  if (input.employeeId && input.employeeId !== adv.employee_id && recovered > 0) {
    return fail("This advance is partly recovered by payroll, so it cannot move to another employee. Reverse that payroll first.");
  }
  const account: CashKind = input.account ?? (adv.account as CashKind | null) ?? "cash";
  const cashAccountId = input.cashAccountId !== undefined ? input.cashAccountId : (adv.cash_account_id ?? null);
  const leg = await findCashLeg(db, "advance", adv.id);
  const tokenTag = input.clientToken ? ` [edit:${input.clientToken}]` : "";
  if (leg) {
    const moved = (leg.cash_account_id ?? null) !== (cashAccountId ?? null)
      || (leg.account ?? "cash") !== account;
    if (moved) {
      const back = await cashLeg(db, {
        date: new Date().toISOString(), voucherType: "advance_edit", voucherId: adv.id,
        voucherNo: `ADV-${String(adv.id).slice(0, 8).toUpperCase()}-E`,
        account: (leg.account ?? "cash") as CashKind, cashAccountId: leg.cash_account_id ?? null,
        debit: Number(leg.credit) || Number(adv.amount), credit: 0,
        description: `Advance moved to another account${tokenTag}`,
        settlementKind: "payroll", lineNo: 0, userId: gate.actor.userId,
      });
      if (!back.ok) return fail(back.error);
      const out = await cashLeg(db, {
        date: input.date ?? adv.date, voucherType: "advance_edit", voucherId: adv.id,
        voucherNo: `ADV-${String(adv.id).slice(0, 8).toUpperCase()}-E`,
        account, cashAccountId, debit: 0, credit: amount,
        description: `Employee advance (edited account/amount)${tokenTag}`,
        settlementKind: "payroll", lineNo: 1, userId: gate.actor.userId,
      });
      if (!out.ok) return fail(out.error);
    } else {
      const delta = roundMoney(amount - Number(adv.amount));
      if (delta !== 0) {
        const fix = await cashLeg(db, {
          date: new Date().toISOString(), voucherType: "advance_edit", voucherId: adv.id,
          voucherNo: `ADV-${String(adv.id).slice(0, 8).toUpperCase()}-E`,
          account: (leg.account ?? "cash") as CashKind, cashAccountId: leg.cash_account_id ?? null,
          debit: delta < 0 ? -delta : 0, credit: delta > 0 ? delta : 0,
          description: `Advance amount edited ${adv.amount} -> ${amount}${tokenTag}`,
          settlementKind: "payroll",
          lineNo: await nextEditLineNo(db, "advance_edit", adv.id, tokenTag),
          userId: gate.actor.userId,
        });
        if (!fix.ok) return fail(fix.error);
      }
    }
  } else {
    // Legacy advance with no cash leg: posting the full leg on edit
    // would move cash today for money given earlier. Only post when
    // the user explicitly picks an account in this edit.
    if (input.account !== undefined || input.cashAccountId !== undefined) {
      const out = await cashLeg(db, {
        date: input.date ?? adv.date, voucherType: "advance", voucherId: adv.id,
        voucherNo: `ADV-${String(adv.id).slice(0, 8).toUpperCase()}`,
        account, cashAccountId, debit: 0, credit: amount,
        description: `Employee advance — employee ${input.employeeId ?? adv.employee_id}`,
        settlementKind: "payroll", userId: gate.actor.userId,
      });
      if (!out.ok) return fail(out.error);
    }
  }
  const patch: Record<string, unknown> = {
    employee_id: input.employeeId ?? adv.employee_id,
    date: input.date ?? adv.date, amount,
    notes: input.notes !== undefined ? input.notes : adv.notes,
    status: recovered >= amount ? "recovered" : "open",
  };
  let { data: updated, error: uError } = await db.from("employee_advances")
    .update({ ...patch, account, cash_account_id: cashAccountId })
    .eq("id", input.id).select().single();
  if (uError && isMissingRelation(uError)) {
    ({ data: updated, error: uError } = await db.from("employee_advances")
      .update(patch).eq("id", input.id).select().single());
  }
  if (uError) return fail(uError.message);
  await logAudit(db, {
    action: "update", entityType: "employee_advances", entityId: input.id,
    before: { employee_id: adv.employee_id, amount: adv.amount, date: adv.date },
    after: { employee_id: patch.employee_id, amount, date: patch.date },
    userId: gate.actor.userId, userEmail: gate.actor.email,
  });
  return { success: true, data: updated };
}

/**
 * Per-row Delete of an advance: cash mirrored back (net of edits),
 * row deleted verified. Partly-recovered advances block — reverse
 * the payroll that recovered them first, so balances never strand.
 */
export async function deleteAdvance(id: string, reason?: string): Promise<ActionResult> {
  const { db, error } = await getDb();
  if (!db) return fail(error);
  const gate = await requireWrite(db);
  if ("error" in gate) return fail(gate.error);
  const { data: adv } = await db.from("employee_advances").select("*").eq("id", id).maybeSingle();
  if (!adv) return fail("Advance not found.");
  if (isDaybookWage(adv)) return fail("This is a Daybook daily-wage record. Delete it in the Daybook expense so both records stay in step.");
  if ((Number(adv.recovered_amount) || 0) > 0 && adv.status !== "reversed") {
    return fail(`This advance has ${adv.recovered_amount} recovered by payroll. Reverse that payroll first, then delete the advance. Nothing was deleted.`);
  }
  const { data: legs } = await db.from("cash_ledger").select("*")
    .eq("voucher_id", adv.id).in("voucher_type", ["advance", "advance_edit"]);
  const byAccount = new Map<string, { account: CashKind; cashAccountId: string | null; net: number }>();
  for (const l of (legs ?? []) as any[]) {
    const key = `${l.account}|${l.cash_account_id ?? ""}`;
    const entry = byAccount.get(key) ?? {
      account: (l.account ?? "cash") as CashKind, cashAccountId: l.cash_account_id ?? null, net: 0,
    };
    entry.net = roundMoney(entry.net + (Number(l.credit) || 0) - (Number(l.debit) || 0));
    byAccount.set(key, entry);
  }
  let lineNo = 0;
  for (const entry of byAccount.values()) {
    if (entry.net === 0) continue;
    const mirror = await cashLeg(db, {
      date: new Date().toISOString(), voucherType: "advance_reversal", voucherId: adv.id,
      voucherNo: `ADV-${String(adv.id).slice(0, 8).toUpperCase()}-R`,
      account: entry.account, cashAccountId: entry.cashAccountId,
      debit: entry.net > 0 ? entry.net : 0, credit: entry.net < 0 ? -entry.net : 0,
      description: `Advance deleted${reason?.trim() ? `: ${reason.trim()}` : ""}`,
      settlementKind: "payroll", lineNo: lineNo++, userId: gate.actor.userId,
    });
    if (!mirror.ok) return fail(mirror.error);
  }
  const del = await deleteVerified(db, "employee_advances", id);
  if (!del.ok) return fail(`${del.error} Cash already mirrored is unique-keyed, so retrying will not double-post it.`);
  await logAudit(db, {
    action: "delete", entityType: "employee_advances", entityId: id,
    before: { employee_id: adv.employee_id, amount: adv.amount, date: adv.date, status: adv.status },
    after: { deleted: true }, reason: reason?.trim() || null,
    userId: gate.actor.userId, userEmail: gate.actor.email,
  });
  return { success: true, data: { id, deleted: true } };
}

/**
 * Hard-delete an employee (Owner/Admin only). Any attendance,
 * payroll, advance or opening-balance history blocks it with counts —
 * delete those entries first (their own Delete buttons) or deactivate
 * instead. Lives here, not masters.ts, per Group C file ownership.
 */
export async function deleteEmployeeHard(id: string, reason?: string): Promise<ActionResult> {
  const { db, error } = await getDb();
  if (!db) return fail(error);
  const gate = await requireRole(db, OWNER_ONLY);
  if (!gate.ok) return fail(gate.error);
  const { data: emp } = await db.from("employees").select("*").eq("id", id).maybeSingle();
  if (!emp) return fail("Employee not found.");
  const refs: { table: string; label: string }[] = [
    { table: "attendance", label: "attendance mark(s)" },
    { table: "payroll_periods", label: "payroll period(s)" },
    { table: "employee_advances", label: "advance(s)" },
    { table: "opening_balances", label: "opening balance row(s)" },
  ];
  const blockers: string[] = [];
  for (const ref of refs) {
    const { count, error: cError } = await db.from(ref.table)
      .select("id", { count: "exact", head: true }).eq("employee_id", id);
    if (cError) {
      if (isMissingRelation(cError)) continue;
      return fail(`Could not check ${ref.label} before deleting: ${cError.message}`);
    }
    if ((count ?? 0) > 0) blockers.push(`${count} ${ref.label}`);
  }
  if (blockers.length > 0) {
    return fail(
      `Cannot delete employee "${emp.full_name}" — they are used by ${blockers.join(", ")}. ` +
      `Delete those entries first, then delete this employee, or deactivate them instead. Nothing was deleted.`,
    );
  }
  const del = await deleteVerified(db, "employees", id);
  if (!del.ok) return fail(del.error);
  await logAudit(db, {
    action: "delete", entityType: "employees", entityId: id,
    before: emp as Record<string, unknown>, after: { deleted: true },
    reason: reason?.trim() || null, userId: gate.actor.userId, userEmail: gate.actor.email,
  });
  return { success: true, data: { id, deleted: true } };
}

export async function listAdvances(employeeId?: string): Promise<ActionResult> {
  const { db, error } = await getDb();
  if (!db) return fail(error);
  const gate = await requireRead(db);
  if ("error" in gate) return fail(gate.error);
  let q = db.from("employee_advances").select("*").order("date", { ascending: false });
  if (employeeId) q = q.eq("employee_id", employeeId);
  const { data, error: qError } = await q;
  if (qError) return fail(qError.message);
  return { success: true, data };
}

/** Unified init data for /employees page — replaces 11 client roundtrips with 1 */
export async function getEmployeesInitData(params: {
  attendanceDate: string;
  attYear: number;
  attMonth: number;
  rangeFrom: string;
  rangeTo: string;
}): Promise<ActionResult<{
  employees: unknown[];
  attendance: unknown[];
  payrollCurrentMonth: unknown[];
  unpaid: unknown[];
  allPayroll: unknown[];
  attendanceSummary: unknown[];
  advances: unknown[];
  cashAccounts: unknown[];
  attMonthPeriods: unknown[];
  register: unknown[];
  estimate: unknown;
}>> {
  try {
    const now = new Date();
    const [em, att, per, un, all, sum, adv, ca, attMonthPeriods, reg, est] = await Promise.all([
      listEmployees(),
      listAttendance({ from: params.attendanceDate, to: params.attendanceDate }),
      listPayroll({ month: now.getMonth() + 1, year: now.getFullYear() }),
      getUnpaidSalaries(),
      listPayroll({}),
      getAttendanceSummary({ from: params.rangeFrom, to: params.rangeTo }),
      listAdvances(),
      listCashAccounts(),
      listPayroll({ month: params.attMonth, year: params.attYear }),
      getPayrollRegister({ month: params.attMonth, year: params.attYear }),
      getPayrollEstimate({ month: params.attMonth, year: params.attYear }),
    ]);
    return {
      success: true,
      data: {
        employees: (Array.isArray(em.data) ? em.data : []) as any[],
        attendance: (Array.isArray(att.data) ? att.data : []) as any[],
        payrollCurrentMonth: (Array.isArray(per.data) ? per.data : []) as any[],
        unpaid: (Array.isArray(un.data) ? un.data : []) as any[],
        allPayroll: (Array.isArray(all.data) ? all.data : []) as any[],
        attendanceSummary: (Array.isArray(sum.data) ? sum.data : []) as any[],
        advances: (Array.isArray(adv.data) ? adv.data : []) as any[],
        cashAccounts: (Array.isArray(ca.data) ? ca.data : []) as any[],
        attMonthPeriods: (Array.isArray(attMonthPeriods.data) ? attMonthPeriods.data : []) as any[],
        register: (Array.isArray(reg.data) ? reg.data : []) as any[],
        estimate: est.data ?? null,
      },
    };
  } catch (e) {
    return fail(errMsg(e));
  }
}
