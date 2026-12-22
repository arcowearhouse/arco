"use server";

import { revalidatePath } from "next/cache";
import { createClient } from "@/lib/supabase/server";
import { requireRole, requireSignedIn } from "./auth";
import { MASTERS_WRITE } from "./auth-helpers";
import { logAudit } from "@/lib/audit";

/**
 * Master-data server actions (godowns, products, parties, machines,
 * packaging_types, employees).
 *
 * Rules enforced here (single-ledger / spec §3):
 * - Referenced masters are never deleted out from under history:
 *   deleteProduct/deleteParty (client request, demo-data cleanup)
 *   hard-delete ONLY when no transactional row references the master,
 *   cascading just its opening/demo rows (see deleteMaster below);
 *   otherwise they return a clear blocker list and delete nothing.
 *   Deactivation (is_active = false) remains for history-keeping.
 * - Codes are unique per table (enforced by DB unique constraints); a
 *   duplicate code returns { success: false } instead of overwriting.
 * - Every action returns { success, data?, error? }. No action throws
 *   to the caller.
 * - No client-supplied id is trusted for creation: ids are DB-generated.
 */

type Db = Awaited<ReturnType<typeof createClient>>;
type ActionResult<T = unknown> = { success: boolean; data?: T; error?: string };

function ok<T = unknown>(data: T): ActionResult<T> {
  return { success: true, data };
}
function fail(error: string): ActionResult<never> {
  return { success: false, error };
}
function errMessage(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}
async function db(): Promise<Db> {
  return createClient();
}
// Reference-data cache: module entries, 5-minute TTL, in-flight dedup
// via mastersPending. In-process writes in this file clear it through
// revalidateMasters(); writers in OTHER files must do the same —
// finance.ts (cash_accounts, via getCommonMasters) and production.ts
// (packaging_types.current_stock) both call clearMastersCache() after
// a successful write. The TTL is only a backstop for out-of-band edits.
const mastersCache = new Map<string, { data: unknown; expires: number }>();
const mastersPending = new Map<string, Promise<ActionResult>>();

export async function clearMastersCache(): Promise<void> {
  mastersCache.clear();
  mastersPending.clear();
}

function revalidateMasters(): void {
  mastersCache.clear();
  mastersPending.clear();
  revalidatePath("/masters");
  revalidatePath("/dashboard");
  revalidatePath("/employees");
  revalidatePath("/parties");
  revalidatePath("/ledgers");
  revalidatePath("/people");
}

async function listTable(
  table: string,
  includeInactive: boolean,
  orderBy: string,
): Promise<ActionResult> {
  // The signed-in gate runs BEFORE the cache lookup: a cached hit must
  // never serve master rows to an unauthenticated caller. The gate
  // itself is actor-cached (auth.ts), so this costs no extra query
  // on the hot path; the client is React-cached (lib/supabase/server).
  const supabase = await db();
  const gate = await requireSignedIn(supabase);
  if (!gate.ok) return fail(gate.error);
  const cacheKey = `${table}:${includeInactive}:${orderBy}`;
  const cached = mastersCache.get(cacheKey);
  if (cached && Date.now() < cached.expires) {
    return ok(cached.data);
  }
  const pending = mastersPending.get(cacheKey);
  if (pending) return pending;

  const fetchPromise = (async () => {
    try {
      let query = supabase.from(table).select("*").order(orderBy);
      if (!includeInactive) query = query.eq("is_active", true);
      const { data, error } = await query;
      if (error) return fail(error.message);
      mastersCache.set(cacheKey, { data, expires: Date.now() + 300000 }); // 5 minutes cache
      return ok(data);
    } catch (e) {
      return fail(errMessage(e));
    } finally {
      mastersPending.delete(cacheKey);
    }
  })();

  mastersPending.set(cacheKey, fetchPromise);
  return fetchPromise;
}

/** Preload all frequently needed master lists in one server call */
export async function getCommonMasters(): Promise<ActionResult<{
  godowns: any[];
  products: any[];
  parties: any[];
  packagingTypes: any[];
  cashAccounts: any[];
}>> {
  try {
    const [g, pr, pa, pk, ca] = await Promise.all([
      listTable("godowns", false, "name"),
      listTable("products", false, "name"),
      listTable("parties", false, "name"),
      listTable("packaging_types", false, "name"),
      listTable("cash_accounts", false, "name"),
    ]);
    return ok({
      godowns: (Array.isArray(g.data) ? g.data : []) as any[],
      products: (Array.isArray(pr.data) ? pr.data : []) as any[],
      parties: (Array.isArray(pa.data) ? pa.data : []) as any[],
      packagingTypes: (Array.isArray(pk.data) ? pk.data : []) as any[],
      cashAccounts: (Array.isArray(ca.data) ? ca.data : []) as any[],
    });
  } catch (e) {
    return fail(errMessage(e));
  }
}

async function getRow(table: string, id: string): Promise<ActionResult> {
  try {
    if (!id) return fail("id is required");
    const supabase = await db();
    const gate = await requireSignedIn(supabase);
    if (!gate.ok) return fail(gate.error);
    const { data, error } = await supabase
      .from(table)
      .select("*")
      .eq("id", id)
      .single();
    if (error) return fail(error.message);
    return ok(data);
  } catch (e) {
    return fail(errMessage(e));
  }
}

async function createRow(table: string, row: Record<string, unknown>): Promise<ActionResult> {
  try {
    const supabase = await db();
    const gate = await requireRole(supabase, MASTERS_WRITE);
    if (!gate.ok) return fail(gate.error);
    const { data, error } = await supabase.from(table).insert(row).select().single();
    if (error) return fail(error.message);
    await logAudit(supabase, {
      action: "create", entityType: table, entityId: (data as { id?: string })?.id ?? null,
      after: { code: row.code ?? null, name: (row.name ?? row.full_name) ?? null },
      userId: gate.actor.userId, userEmail: gate.actor.email,
    });
    revalidateMasters();
    return ok(data);
  } catch (e) {
    return fail(errMessage(e));
  }
}

async function deactivateRow(table: string, id: string): Promise<ActionResult> {
  try {
    if (!id) return fail("id is required");
    const supabase = await db();
    const gate = await requireRole(supabase, MASTERS_WRITE);
    if (!gate.ok) return fail(gate.error);
    const { data, error } = await supabase
      .from(table)
      .update({ is_active: false })
      .eq("id", id)
      .select()
      .single();
    if (error) return fail(error.message);
    await logAudit(supabase, {
      action: "deactivate", entityType: table, entityId: id,
      before: { is_active: true }, after: { is_active: false },
      userId: gate.actor.userId, userEmail: gate.actor.email,
    });
    revalidateMasters();
    return ok(data);
  } catch (e) {
    return fail(errMessage(e));
  }
}

async function reactivateRow(table: string, id: string): Promise<ActionResult> {
  try {
    if (!id) return fail("id is required");
    const supabase = await db();
    const gate = await requireRole(supabase, MASTERS_WRITE);
    if (!gate.ok) return fail(gate.error);
    const { data, error } = await supabase
      .from(table)
      .update({ is_active: true })
      .eq("id", id)
      .select()
      .single();
    if (error) return fail(error.message);
    await logAudit(supabase, {
      action: "reactivate", entityType: table, entityId: id,
      before: { is_active: false }, after: { is_active: true },
      userId: gate.actor.userId, userEmail: gate.actor.email,
    });
    revalidateMasters();
    return ok(data);
  } catch (e) {
    return fail(errMessage(e));
  }
}

// ---------------- Delete (products & parties) ----------------
/**
 * Hard delete for demo/entered-data cleanup (client request).
 *
 * Semantics — deliberately NOT a blind cascade:
 * - Every table that references the master (RESTRICT or SET NULL FKs
 *   in supabase/schema*.sql + migrations) is counted first. Any
 *   transactional reference (inward/gate-pass/purchase/invoice lines,
 *   production/machinery rows, party ledger, receipts/payments,
 *   expenses, transfers, adjustments, non-opening stock-ledger rows…)
 *   BLOCKS the delete: nothing is deleted and the error names each
 *   blocker with its count, so the client deletes/reverses those
 *   entries first (their own Edit/Delete buttons) and retries. This
 *   keeps cash/ledger/stock balances from being silently corrupted
 *   or orphaned (SET NULL history is treated as a blocker too).
 * - The only rows deleted along with the master are opening/demo
 *   rows that exist solely because of it: opening_balances of the
 *   matching kind (stock for a product, party for a party) and, for
 *   a product, stock_ledger rows whose voucher_type is an opening
 *   type. A product showing on the dashboard only through opening
 *   stock is therefore deletable in one click, stock included.
 * - Deletes are verified by the rows PostgREST returns: under RLS a
 *   denied DELETE returns zero rows with no error, so a zero-row
 *   result is reported as blocked (delete policy missing) instead of
 *   a false success. Cascade rows go first and are count-verified
 *   before the master row is touched.
 * - Reference tables/columns from migrations that may not be applied
 *   live yet are skipped on missing-table/column errors only; any
 *   other count error aborts the delete (never delete blind).
 * - Owner/Admin only (MASTERS_WRITE), audit-logged with the deleted
 *   row snapshot, cascaded counts and the optional reason.
 */
type RefCheck = { table: string; column: string; label: string };
const OPENING_STOCK_VOUCHER_TYPES = ["opening", "opening_balance", "opening_stock", "demo", "seed"];

const PRODUCT_REFS: RefCheck[] = [
  { table: "incoming_goods_items", column: "product_id", label: "inward item(s)" },
  { table: "gate_pass_items", column: "product_id", label: "gate pass item(s)" },
  { table: "gate_pass_returns", column: "product_id", label: "gate pass return(s)" },
  { table: "purchase_items", column: "product_id", label: "purchase item(s)" },
  { table: "invoice_lines", column: "product_id", label: "invoice line(s)" },
  { table: "recipes", column: "output_product_id", label: "recipe(s)" },
  { table: "recipe_items", column: "product_id", label: "recipe item(s)" },
  { table: "production_batch_inputs", column: "product_id", label: "production batch input(s)" },
  { table: "production_batch_outputs", column: "product_id", label: "production batch output(s)" },
  { table: "production_batches", column: "output_product_id", label: "production batch(es) as output" },
  { table: "production_batches", column: "byproduct_product_id", label: "production batch(es) as by-product" },
  { table: "machinery_jobs", column: "input_product_id", label: "machinery job(s) as input" },
  { table: "machinery_jobs", column: "output_product_id", label: "machinery job(s) as output" },
  { table: "machinery_jobs", column: "byproduct_product_id", label: "machinery job(s) as by-product" },
  { table: "machinery_job_lines", column: "input_product_id", label: "machinery job line(s) as input" },
  { table: "machinery_job_lines", column: "output_product_id", label: "machinery job line(s) as output" },
  { table: "machinery_job_lines", column: "byproduct_product_id", label: "machinery job line(s) as by-product" },
  { table: "packing_records", column: "output_product_id", label: "packing record(s) as output" },
  { table: "packing_records", column: "source_product_id", label: "packing record(s) as source" },
  { table: "godown_transfers", column: "product_id", label: "godown transfer(s)" },
  { table: "stock_adjustments", column: "product_id", label: "stock adjustment(s)" },
];

const PARTY_REFS: RefCheck[] = [
  { table: "incoming_goods", column: "party_id", label: "inward voucher(s)" },
  { table: "incoming_goods", column: "owner_party_id", label: "inward voucher(s) as stock owner" },
  { table: "gate_passes", column: "customer_id", label: "gate pass(es)" },
  { table: "gate_pass_items", column: "party_id", label: "gate pass item(s)" },
  { table: "gate_pass_returns", column: "party_id", label: "gate pass return(s)" },
  { table: "purchases", column: "vendor_id", label: "purchase(s)" },
  { table: "customer_invoices", column: "customer_id", label: "customer invoice(s)" },
  { table: "customer_receipts", column: "customer_id", label: "customer receipt(s)" },
  { table: "vendor_payments", column: "vendor_id", label: "vendor payment(s)" },
  { table: "party_ledger", column: "party_id", label: "party ledger entr(ies)" },
  { table: "expenses", column: "vendor_id", label: "expense(s)" },
  { table: "machinery_jobs", column: "customer_id", label: "machinery job(s)" },
  { table: "production_batches", column: "owner_party_id", label: "production batch(es) as stock owner" },
  { table: "production_batches", column: "customer_id", label: "production batch(es) as customer" },
  { table: "production_batch_inputs", column: "party_id", label: "production batch input(s)" },
  { table: "packing_records", column: "party_id", label: "packing record(s)" },
  { table: "godown_transfers", column: "party_id", label: "godown transfer(s)" },
  { table: "stock_adjustments", column: "party_id", label: "stock adjustment(s)" },
  { table: "stock_ledger", column: "party_id", label: "stock ledger entr(ies)" },
];


const GODOWN_REFS: RefCheck[] = [
  { table: "incoming_goods", column: "godown_id", label: "inward voucher(s)" },
  { table: "production_batches", column: "godown_id", label: "production batch(es)" },
  { table: "gate_passes", column: "godown_id", label: "gate pass(es)" },
  { table: "machinery_jobs", column: "godown_id", label: "machinery job(s)" },
  { table: "godown_transfers", column: "from_godown_id", label: "godown transfer(s) out" },
  { table: "godown_transfers", column: "to_godown_id", label: "godown transfer(s) in" },
  { table: "stock_adjustments", column: "godown_id", label: "stock adjustment(s)" },
  { table: "stock_ledger", column: "godown_id", label: "stock ledger entr(ies)" },
  { table: "purchases", column: "godown_id", label: "purchase(s)" },
  { table: "bardana_ledger", column: "godown_id", label: "bardana ledger entr(ies)" },
];

const MACHINE_REFS: RefCheck[] = [
  { table: "production_batches", column: "machine_id", label: "production batch(es)" },
  { table: "machinery_jobs", column: "machine_id", label: "machinery job(s)" },
];

const PACKAGING_REFS: RefCheck[] = [
  { table: "recipes", column: "packaging_type_id", label: "recipe(s)" },
  { table: "production_batches", column: "packaging_type_id", label: "production batch(es)" },
  { table: "packing_records", column: "packaging_type_id", label: "packing record(s)" },
  { table: "packing_lines", column: "packaging_type_id", label: "packing line(s)" },
  { table: "purchase_items", column: "packaging_type_id", label: "purchase item(s)" },
  { table: "bardana_ledger", column: "packaging_type_id", label: "bardana ledger entr(ies)" },
  { table: "gate_pass_items", column: "packaging_type_id", label: "gate pass item(s)" },
];

const EXPENSE_CATEGORY_REFS: RefCheck[] = [
  { table: "expenses", column: "category_id", label: "expense(s)" },
];

const CASH_ACCOUNT_REFS: RefCheck[] = [
  { table: "cash_ledger", column: "cash_account_id", label: "cash ledger entr(ies)" },
  { table: "expenses", column: "cash_account_id", label: "expense(s)" },
  { table: "customer_receipts", column: "cash_account_id", label: "customer receipt(s)" },
  { table: "vendor_payments", column: "cash_account_id", label: "vendor payment(s)" },
  { table: "cash_transfers", column: "from_account_id", label: "cash transfer(s) out" },
  { table: "cash_transfers", column: "to_account_id", label: "cash transfer(s) in" },
  { table: "payroll_payments", column: "cash_account_id", label: "payroll payment(s)" },
];

type MasterTable = "products" | "parties" | "godowns" | "machines" | "packaging_types" | "expense_categories" | "cash_accounts";
const MASTER_REFS: Record<MasterTable, RefCheck[]> = {
  products: PRODUCT_REFS,
  parties: PARTY_REFS,
  godowns: GODOWN_REFS,
  machines: MACHINE_REFS,
  packaging_types: PACKAGING_REFS,
  expense_categories: EXPENSE_CATEGORY_REFS,
  cash_accounts: CASH_ACCOUNT_REFS,
};
const MASTER_NOUN: Record<MasterTable, string> = {
  products: "product", parties: "party", godowns: "godown", machines: "machine",
  packaging_types: "packaging type", expense_categories: "expense category", cash_accounts: "cash account",
};
/** Opening rows that exist solely because of the master cascade with it
 * (same rule as product/party); any other opening kind blocks. */
const MASTER_OPENING: Partial<Record<MasterTable, { kind: string; column: string }>> = {
  products: { kind: "stock", column: "product_id" },
  parties: { kind: "party", column: "party_id" },
  godowns: { kind: "stock", column: "godown_id" },
  packaging_types: { kind: "bardana", column: "packaging_type_id" },
  cash_accounts: { kind: "cash", column: "cash_account_id" },
};

/** Missing table/column = that migration is not live yet; the FK
 * cannot exist either, so skipping the check is safe. */
function isMissingRelation(e: { code?: string; message?: string } | null): boolean {
  if (!e) return false;
  if (["42P01", "42703", "PGRST204", "PGRST205"].includes(e.code ?? "")) return true;
  return /does not exist|could not find/i.test(e.message ?? "");
}

async function countRefs(
  supabase: Db, refs: RefCheck[], id: string,
): Promise<{ blockers: string[] } | { error: string }> {
  const results = await Promise.all(refs.map(async (r) => {
    const { count, error } = await supabase
      .from(r.table).select("id", { count: "exact", head: true }).eq(r.column, id);
    return { ...r, count: count ?? 0, error };
  }));
  const blockers: string[] = [];
  for (const r of results) {
    if (r.error) {
      if (isMissingRelation(r.error)) continue;
      return { error: `Could not check ${r.label} before deleting: ${r.error.message}` };
    }
    if (r.count > 0) blockers.push(`${r.count} ${r.label}`);
  }
  return { blockers };
}

async function deleteMaster(
  table: MasterTable, id: string, reason?: string,
): Promise<ActionResult> {
  try {
    if (!id) return fail("id is required");
    const supabase = await db();
    const gate = await requireRole(supabase, MASTERS_WRITE);
    if (!gate.ok) return fail(gate.error);
    const { data: before, error: beforeError } = await supabase
      .from(table).select("*").eq("id", id).maybeSingle();
    if (beforeError) return fail(beforeError.message);
    if (!before) return fail(`${MASTER_NOUN[table][0].toUpperCase()}${MASTER_NOUN[table].slice(1)} not found.`);
    const name = String((before as { name?: string }).name ?? id);
    const noun = MASTER_NOUN[table];

    const checked = await countRefs(supabase, MASTER_REFS[table], id);
    if ("error" in checked) return fail(checked.error);
    const blockers = [...checked.blockers];

    // Opening rows: matching kind cascades, any other kind blocks.
    let cascadeOpeningIds: string[] = [];
    const opening = MASTER_OPENING[table];
    if (opening) {
      const { data: openings, error: openingsError } = await supabase
        .from("opening_balances").select("id, balance_kind").eq(opening.column, id);
      if (openingsError && !isMissingRelation(openingsError)) {
        return fail(`Could not check opening balances before deleting: ${openingsError.message}`);
      }
      for (const row of (openings ?? []) as { id: string; balance_kind: string }[]) {
        if (row.balance_kind === opening.kind) cascadeOpeningIds.push(row.id);
        else blockers.push(`1 opening balance row of kind "${row.balance_kind}"`);
      }
    }
    // A cash account / packaging type carrying a non-zero opening or
    // stock balance is money/bags on the books: deleting it would
    // silently drop that balance, so it blocks until zeroed by an entry.
    if (table === "cash_accounts" && Number((before as { opening_balance?: number }).opening_balance ?? 0) !== 0) {
      blockers.push("a non-zero opening balance on the account itself");
    }
    if (table === "packaging_types" && Number((before as { current_stock?: number }).current_stock ?? 0) !== 0) {
      blockers.push(`${Number((before as { current_stock?: number }).current_stock)} bag(s) of current stock`);
    }

    // Product only: non-opening stock-ledger rows block; opening-type
    // rows cascade with the product.
    let cascadeLedgerIds: string[] = [];
    if (table === "products") {
      const { count, error } = await supabase
        .from("stock_ledger").select("id", { count: "exact", head: true })
        .eq("product_id", id)
        .not("voucher_type", "in", `(${OPENING_STOCK_VOUCHER_TYPES.map((t) => `"${t}"`).join(",")})`);
      if (error && !isMissingRelation(error)) {
        return fail(`Could not check stock ledger before deleting: ${error.message}`);
      }
      if ((count ?? 0) > 0) blockers.push(`${count} stock ledger entr(ies)`);
      const { data: openingLedger, error: ledgerError } = await supabase
        .from("stock_ledger").select("id").eq("product_id", id)
        .in("voucher_type", OPENING_STOCK_VOUCHER_TYPES);
      if (ledgerError && !isMissingRelation(ledgerError)) {
        return fail(`Could not check opening stock before deleting: ${ledgerError.message}`);
      }
      cascadeLedgerIds = ((openingLedger ?? []) as { id: string }[]).map((r) => r.id);
    }

    if (blockers.length > 0) {
      return fail(
        `Cannot delete ${noun} "${name}" — it is used by ${blockers.join(", ")}. ` +
        `Delete or reverse those entries first, then delete this ${noun}. Nothing was deleted.`,
      );
    }

    // Cascade opening/demo rows first, count-verified: a zero-row
    // delete under RLS means the delete policy is missing, and the
    // master must not be touched on a false assumption.
    const cascaded: Record<string, number> = {};
    const cascadeSteps: { table: string; ids: string[]; label: string }[] = [
      { table: "opening_balances", ids: cascadeOpeningIds, label: "opening balance row(s)" },
      { table: "stock_ledger", ids: cascadeLedgerIds, label: "opening stock ledger entr(ies)" },
    ];
    const cascadeNote = () => Object.keys(cascaded).length
      ? ` Its opening rows were already removed — fix the cause and retry the delete.`
      : " Nothing was deleted.";
    for (const step of cascadeSteps) {
      if (step.ids.length === 0) continue;
      const { data: deleted, error } = await supabase
        .from(step.table).delete().in("id", step.ids).select("id");
      if (error) return fail(`Could not delete ${step.label} for "${name}": ${error.message}.${cascadeNote()}`);
      if (!deleted || deleted.length !== step.ids.length) {
        return fail(
          `Could not delete the ${step.label} for "${name}" — the database refused the delete ` +
          `(missing delete permission).${cascadeNote()}`,
        );
      }
      cascaded[step.table] = deleted.length;
    }

    const { data: deletedMaster, error: deleteError } = await supabase
      .from(table).delete().eq("id", id).select("id");
    if (deleteError) {
      // 23503 = FK violation: a reference appeared (or exists outside
      // the checked list) between the check and the delete.
      if ((deleteError as { code?: string }).code === "23503") {
        return fail(
          `Cannot delete ${noun} "${name}" — other records still reference it. ` +
          `Delete or reverse those entries first, then retry.${cascadeNote()}`,
        );
      }
      return fail(`${deleteError.message}.${cascadeNote()}`);
    }
    if (!deletedMaster || deletedMaster.length !== 1) {
      return fail(
        `Could not delete ${noun} "${name}" — the database refused the delete ` +
        `(missing delete permission).${Object.keys(cascaded).length ? " Its opening rows were already removed; retry after the permission is added." : " Nothing was deleted."}`,
      );
    }

    await logAudit(supabase, {
      action: "delete", entityType: table, entityId: id,
      before: before as Record<string, unknown>,
      after: { deleted: true, cascaded },
      reason: reason?.trim() || null,
      userId: gate.actor.userId, userEmail: gate.actor.email,
    });
    revalidateMasters();
    return ok({ id, name, cascaded });
  } catch (e) {
    return fail(errMessage(e));
  }
}

export async function deleteProduct(id: string, reason?: string): Promise<ActionResult> {
  return deleteMaster("products", id, reason);
}
export async function deleteParty(id: string, reason?: string): Promise<ActionResult> {
  return deleteMaster("parties", id, reason);
}
export async function deleteGodown(id: string, reason?: string): Promise<ActionResult> {
  return deleteMaster("godowns", id, reason);
}
export async function deleteMachine(id: string, reason?: string): Promise<ActionResult> {
  return deleteMaster("machines", id, reason);
}
export async function deletePackagingType(id: string, reason?: string): Promise<ActionResult> {
  return deleteMaster("packaging_types", id, reason);
}
/** Expense-category / cash-account hard delete lives here (not
 * finance.ts) so the Masters page has one delete surface; same
 * guarded semantics: referenced rows block, opening rows cascade. */
export async function deleteExpenseCategory(id: string, reason?: string): Promise<ActionResult> {
  return deleteMaster("expense_categories", id, reason);
}
export async function deleteCashAccount(id: string, reason?: string): Promise<ActionResult> {
  return deleteMaster("cash_accounts", id, reason);
}

function nonNegNumber(v: unknown, field: string): number | null {
  const n = Number(v);
  if (!Number.isFinite(n) || n < 0) return null;
  return n;
}

/** Whitelisted partial update: only fields in `patch` are written, and
 * numeric fields are rejected when negative or non-numeric. */
async function updateRow(table: string, id: string, patch: Record<string, unknown>): Promise<ActionResult> {
  try {
    if (!id) return fail("id is required");
    const clean: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(patch)) {
      if (v === undefined) continue;
      clean[k] = v;
    }
    if (Object.keys(clean).length === 0) return fail("Nothing to update.");
    const supabase = await db();
    const gate = await requireRole(supabase, MASTERS_WRITE);
    if (!gate.ok) return fail(gate.error);
    const { data: before } = await supabase.from(table).select("*").eq("id", id).maybeSingle();
    if (!before) return fail("Record not found.");
    const { data, error } = await supabase.from(table).update(clean).eq("id", id).select().single();
    if (error) return fail(error.message);
    await logAudit(supabase, {
      action: "update", entityType: table, entityId: id,
      before: before as Record<string, unknown>,
      after: clean,
      userId: gate.actor.userId, userEmail: gate.actor.email,
    });
    revalidateMasters();
    return ok(data);
  } catch (e) {
    return fail(errMessage(e));
  }
}

// ---------------- Godowns ----------------
export async function listGodowns(includeInactive = false): Promise<ActionResult> {
  return listTable("godowns", includeInactive, "code");
}
export async function getGodown(id: string): Promise<ActionResult> {
  return getRow("godowns", id);
}
export async function createGodown(input: {
  code: string;
  name: string;
  capacity_metric_tons?: number;
  address?: string;
}): Promise<ActionResult> {
  if (!input?.code?.trim() || !input?.name?.trim()) {
    return fail("Godown code and name are required");
  }
  return createRow("godowns", {
    code: input.code.trim(),
    name: input.name.trim(),
    capacity_metric_tons: input.capacity_metric_tons ?? null,
    address: input.address ?? null,
  });
}
export async function deactivateGodown(id: string): Promise<ActionResult> {
  return deactivateRow("godowns", id);
}

// ---------------- Products ----------------
export async function listProducts(includeInactive = false): Promise<ActionResult> {
  return listTable("products", includeInactive, "code");
}
export async function getProduct(id: string): Promise<ActionResult> {
  return getRow("products", id);
}
export async function createProduct(input: {
  code: string;
  name: string;
  category: string;
  default_unit?: string;
  weight_per_bag?: number;
  min_stock?: number;
  notes?: string;
}): Promise<ActionResult> {
  if (!input?.code?.trim() || !input?.name?.trim() || !input?.category) {
    return fail("Product code, name and category are required");
  }
  return createRow("products", {
    code: input.code.trim(),
    name: input.name.trim(),
    category: input.category,
    default_unit: input.default_unit ?? "kg",
    weight_per_bag: input.weight_per_bag ?? null,
    min_stock: input.min_stock ?? 0,
    notes: input.notes ?? null,
  });
}
export async function deactivateProduct(id: string): Promise<ActionResult> {
  return deactivateRow("products", id);
}

// ---------------- Parties ----------------
export async function listParties(includeInactive = false): Promise<ActionResult> {
  return listTable("parties", includeInactive, "code");
}
export async function getParty(id: string): Promise<ActionResult> {
  return getRow("parties", id);
}
export async function createParty(input: {
  code: string;
  name: string;
  type?: string;
  contact_person?: string;
  phone?: string;
  address?: string;
  opening_balance?: number;
  balance_type?: string;
  notes?: string;
  tax_id?: string;
  registration_no?: string;
}): Promise<ActionResult> {
  if (!input?.code?.trim() || !input?.name?.trim()) {
    return fail("Party code and name are required");
  }
  return createRow("parties", {
    code: input.code.trim(),
    name: input.name.trim(),
    type: input.type ?? "customer",
    contact_person: input.contact_person ?? null,
    phone: input.phone ?? null,
    address: input.address ?? null,
    opening_balance: input.opening_balance ?? 0,
    balance_type: input.balance_type ?? "receivable",
    notes: input.notes ?? null,
    tax_id: input.tax_id?.trim() || null,
    registration_no: input.registration_no?.trim() || null,
  });
}
export async function deactivateParty(id: string): Promise<ActionResult> {
  return deactivateRow("parties", id);
}

// ---------------- Machines ----------------
export async function listMachines(includeInactive = false): Promise<ActionResult> {
  return listTable("machines", includeInactive, "code");
}
export async function getMachine(id: string): Promise<ActionResult> {
  return getRow("machines", id);
}
export async function createMachine(input: {
  code: string;
  name: string;
  processing_type: string;
  capacity_kg_per_hour?: number;
  operator_name?: string;
  notes?: string;
}): Promise<ActionResult> {
  if (!input?.code?.trim() || !input?.name?.trim() || !input?.processing_type?.trim()) {
    return fail("Machine code, name and processing_type are required");
  }
  return createRow("machines", {
    code: input.code.trim(),
    name: input.name.trim(),
    processing_type: input.processing_type.trim(),
    capacity_kg_per_hour: input.capacity_kg_per_hour ?? null,
    operator_name: input.operator_name ?? null,
    notes: input.notes ?? null,
  });
}
export async function deactivateMachine(id: string): Promise<ActionResult> {
  return deactivateRow("machines", id);
}

// ---------------- Packaging types (Bardana) ----------------
export async function listPackagingTypes(includeInactive = false): Promise<ActionResult> {
  return listTable("packaging_types", includeInactive, "code");
}
export async function getPackagingType(id: string): Promise<ActionResult> {
  return getRow("packaging_types", id);
}
export async function createPackagingType(input: {
  code: string;
  name: string;
  capacity_kg?: number;
  cost_per_bag?: number;
  reorder_level?: number;
  current_stock?: number;
}): Promise<ActionResult> {
  if (!input?.code?.trim() || !input?.name?.trim()) {
    return fail("Packaging code and name are required");
  }
  return createRow("packaging_types", {
    code: input.code.trim(),
    name: input.name.trim(),
    capacity_kg: input.capacity_kg ?? null,
    cost_per_bag: input.cost_per_bag ?? 0,
    reorder_level: input.reorder_level ?? 0,
    // Opening bardana stock only: later movements go through packing
    // records / purchases (finance agent), never by editing this directly.
    current_stock: input.current_stock ?? 0,
  });
}
export async function deactivatePackagingType(id: string): Promise<ActionResult> {
  return deactivateRow("packaging_types", id);
}

// ---------------- Employees ----------------
export async function listEmployees(includeInactive = false): Promise<ActionResult> {
  return listTable("employees", includeInactive, "code");
}
export async function getEmployee(id: string): Promise<ActionResult> {
  return getRow("employees", id);
}
export async function createEmployee(input: {
  code: string;
  full_name: string;
  designation: string;
  phone?: string;
  pay_type?: string;
  base_rate?: number;
  joining_date?: string;
  payment_preference?: string;
}): Promise<ActionResult> {
  if (!input?.code?.trim() || !input?.full_name?.trim() || !input?.designation?.trim()) {
    return fail("Employee code, full name and designation are required");
  }
  return createRow("employees", {
    code: input.code.trim(),
    full_name: input.full_name.trim(),
    designation: input.designation.trim(),
    phone: input.phone ?? null,
    pay_type: input.pay_type ?? "monthly",
    base_rate: input.base_rate ?? 0,
    joining_date: input.joining_date ?? null,
    payment_preference: input.payment_preference?.trim() || null,
  });
}
export async function deactivateEmployee(id: string): Promise<ActionResult> {
  return deactivateRow("employees", id);
}

// ---------------- Updates & reactivation ----------------
// All updates and reactivations keep the same Owner/Admin-only gate as
// creation/deactivation (MASTERS_WRITE inside updateRow/reactivateRow).
export async function updateGodown(id: string, input: {
  name?: string; capacity_metric_tons?: number; address?: string;
}): Promise<ActionResult> {
  if (input.name !== undefined && !input.name.trim()) return fail("Godown name is required");
  if (input.capacity_metric_tons !== undefined && nonNegNumber(input.capacity_metric_tons, "capacity") === null) return fail("Capacity must be >= 0.");
  return updateRow("godowns", id, {
    name: input.name?.trim(), capacity_metric_tons: input.capacity_metric_tons, address: input.address,
  });
}
export async function reactivateGodown(id: string): Promise<ActionResult> {
  return reactivateRow("godowns", id);
}

export async function updateProduct(id: string, input: {
  name?: string; category?: string; default_unit?: string;
  weight_per_bag?: number; min_stock?: number; notes?: string;
}): Promise<ActionResult> {
  if (input.name !== undefined && !input.name.trim()) return fail("Product name is required");
  if (input.weight_per_bag !== undefined && nonNegNumber(input.weight_per_bag, "weight") === null) return fail("Bag weight must be >= 0.");
  if (input.min_stock !== undefined && nonNegNumber(input.min_stock, "min_stock") === null) return fail("Minimum stock must be >= 0.");
  return updateRow("products", id, {
    name: input.name?.trim(), category: input.category, default_unit: input.default_unit,
    weight_per_bag: input.weight_per_bag, min_stock: input.min_stock, notes: input.notes,
  });
}
export async function reactivateProduct(id: string): Promise<ActionResult> {
  return reactivateRow("products", id);
}

export async function updateParty(id: string, input: {
  name?: string; type?: string; contact_person?: string; phone?: string;
  address?: string; opening_balance?: number; balance_type?: string; notes?: string;
  tax_id?: string | null; registration_no?: string | null;
}): Promise<ActionResult> {
  if (input.name !== undefined && !input.name.trim()) return fail("Party name is required");
  if (input.opening_balance !== undefined && nonNegNumber(input.opening_balance, "opening_balance") === null) return fail("Opening balance must be >= 0.");
  if (input.balance_type !== undefined && !["receivable", "payable"].includes(input.balance_type)) return fail("balance_type must be receivable or payable.");
  return updateRow("parties", id, {
    name: input.name?.trim(), type: input.type, contact_person: input.contact_person,
    phone: input.phone, address: input.address,
    opening_balance: input.opening_balance, balance_type: input.balance_type, notes: input.notes,
    tax_id: input.tax_id, registration_no: input.registration_no,
  });
}
export async function reactivateParty(id: string): Promise<ActionResult> {
  return reactivateRow("parties", id);
}

export async function updateMachine(id: string, input: {
  name?: string; processing_type?: string; capacity_kg_per_hour?: number;
  operator_name?: string; notes?: string;
}): Promise<ActionResult> {
  if (input.name !== undefined && !input.name.trim()) return fail("Machine name is required");
  if (input.processing_type !== undefined && !input.processing_type.trim()) return fail("Processing type is required");
  if (input.capacity_kg_per_hour !== undefined && nonNegNumber(input.capacity_kg_per_hour, "capacity") === null) return fail("Capacity must be >= 0.");
  return updateRow("machines", id, {
    name: input.name?.trim(), processing_type: input.processing_type?.trim(),
    capacity_kg_per_hour: input.capacity_kg_per_hour, operator_name: input.operator_name,
    notes: input.notes,
  });
}
export async function reactivateMachine(id: string): Promise<ActionResult> {
  return reactivateRow("machines", id);
}

export async function updatePackagingType(id: string, input: {
  name?: string; capacity_kg?: number; cost_per_bag?: number; reorder_level?: number;
}): Promise<ActionResult> {
  if (input.name !== undefined && !input.name.trim()) return fail("Packaging name is required");
  if (input.capacity_kg !== undefined && nonNegNumber(input.capacity_kg, "capacity") === null) return fail("Capacity must be >= 0.");
  if (input.cost_per_bag !== undefined && nonNegNumber(input.cost_per_bag, "cost") === null) return fail("Cost per bag must be >= 0.");
  if (input.reorder_level !== undefined && nonNegNumber(input.reorder_level, "reorder") === null) return fail("Reorder level must be >= 0.");
  return updateRow("packaging_types", id, {
    name: input.name?.trim(), capacity_kg: input.capacity_kg,
    cost_per_bag: input.cost_per_bag, reorder_level: input.reorder_level,
  });
}
export async function reactivatePackagingType(id: string): Promise<ActionResult> {
  return reactivateRow("packaging_types", id);
}

export async function updateEmployee(id: string, input: {
  full_name?: string; designation?: string; phone?: string;
  pay_type?: string; base_rate?: number; joining_date?: string;
  payment_preference?: string | null;
}): Promise<ActionResult> {
  if (input.full_name !== undefined && !input.full_name.trim()) return fail("Employee name is required");
  if (input.designation !== undefined && !input.designation.trim()) return fail("Designation is required");
  if (input.base_rate !== undefined && nonNegNumber(input.base_rate, "base_rate") === null) return fail("Base rate must be >= 0.");
  return updateRow("employees", id, {
    full_name: input.full_name?.trim(), designation: input.designation?.trim(),
    phone: input.phone, pay_type: input.pay_type,
    base_rate: input.base_rate, joining_date: input.joining_date,
    payment_preference: input.payment_preference,
  });
}
export async function reactivateEmployee(id: string): Promise<ActionResult> {
  return reactivateRow("employees", id);
}
