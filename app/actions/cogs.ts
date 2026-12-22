"use server";

/**
 * COGS approval delete (Group C). Save/read live in finance.ts
 * (saveCogsApproval / getCogsApproval); the delete lives here so the
 * reports Clear button can remove the saved approval on the server
 * instead of only clearing local state (the old fake clear: the row
 * came back on reload). Same writer gate as saving: Owner/Admin +
 * Accountant. Verified by returned rows — under RLS a denied DELETE
 * returns zero rows with no error, and that is reported as blocked
 * (run supabase/migration-payroll-people-cogs-delete.sql), never as
 * a false success.
 */

import { getDb, requireRole, type ActionResult } from "./auth";
import { errMsg, FINANCE_WRITE } from "./auth-helpers";
import { logAudit } from "@/lib/audit";

export async function deleteCogsApproval(input: {
  month: number;
  year: number;
  reason?: string;
}): Promise<ActionResult> {
  const { db, error } = await getDb();
  if (!db) return { success: false, error };
  const gate = await requireRole(db, FINANCE_WRITE);
  if (!gate.ok) return { success: false, error: gate.error };
  try {
    const month = Number(input.month);
    const year = Number(input.year);
    if (!Number.isInteger(month) || month < 1 || month > 12) {
      return { success: false, error: "COGS approval month must be 1–12." };
    }
    if (!Number.isInteger(year) || year < 2000 || year > 2100) {
      return { success: false, error: "COGS approval year must be a four-digit year." };
    }
    const { data: existing } = await db.from("pl_cogs_approvals").select("*")
      .eq("period_year", year).eq("period_month", month).maybeSingle();
    if (!existing) {
      return { success: false, error: "No saved COGS approval exists for this period." };
    }
    const { data: deleted, error: dError } = await db.from("pl_cogs_approvals")
      .delete().eq("id", existing.id).select("id");
    if (dError) return { success: false, error: dError.message };
    if (!deleted || deleted.length !== 1) {
      return {
        success: false,
        error:
          "The database refused the COGS delete (missing delete permission — run " +
          "supabase/migration-payroll-people-cogs-delete.sql once in Supabase). " +
          "The saved approval is still there.",
      };
    }
    await logAudit(db, {
      action: "delete", entityType: "pl_cogs_approvals", entityId: existing.id,
      before: {
        period_month: month, period_year: year,
        amount: existing.amount, basis: existing.basis,
      },
      after: { deleted: true }, reason: input.reason?.trim() || null,
      userId: gate.actor.userId, userEmail: gate.actor.email,
    });
    return { success: true, data: { id: existing.id, deleted: true, month, year } };
  } catch (err) {
    return { success: false, error: errMsg(err) };
  }
}
