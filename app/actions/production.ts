"use server";

import { revalidatePath } from "next/cache";
import { createClient } from "@/lib/supabase/server";
import { requireRole, requireSignedIn, type Actor } from "./auth";
import { PRODUCTION_WRITE } from "./auth-helpers";
import { logAudit } from "@/lib/audit";
import {
  checkProductsActive,
  parseVarianceTolerance,
  sumFinishedOutputs,
  varianceExceedsTolerance,
} from "./production-helpers";
import { isUniqueViolation } from "@/lib/idempotency";
import {
  writeCostLedgerRows,
  getValuationMethod,
  ingredientUnitCosts,
  type CostLedgerEntry,
} from "@/lib/cost-ledger";
import {
  roundWeight,
  roundMoney,
  ledgerRunningBalance,
  stockBalanceFromRows,
  yieldPct,
  variance,
  plannedComponentQty,
  packingCharge,
  validateMassBalance,
  aggregateQuantities,
} from "@/lib/calc";
import { clearMastersCache, listGodowns, listProducts, listMachines, listPackagingTypes, listParties } from "./masters";
import { getStockSummary } from "./inventory";
import { getBardanaLedger } from "./finance";
import { listProcessingTypes } from "./processing-types";

/**
 * Recipe + production-batch server actions.
 *
 * Versioning: recipes are immutable once created. An edit NEVER updates a
 * live recipe row — createRecipeVersion retires the current version and
 * inserts a NEW row with the same code and version + 1. Batches record
 * recipe_id + recipe_version_used at draft time, so old batches keep the
 * version they actually ran even after a newer version is approved.
 *
 * Batch flow: createBatchDraft -> postBatch -> reverseBatch(reason).
 * Posting (exactly once, status guard + clientToken):
 *   1. Stock-guards every actual input in its godown (party-scoped when
 *      the material is customer-owned — service work on customer-owned
 *      material must NOT deduct company-owned stock).
 *   2. Deducts actual inputs (batch_consume ledger rows).
 *   3. Adds finished output + by-product stock (batch_produce rows).
 *      Waste is recorded on the header but never added to stock.
 *      A by-product is stocked ONLY if the caller supplies a
 *      byproductProductId — whether a by-product is saleable stock is a
 *      configured decision, not an assumption (client spec §6.4).
 *   4. Consumes packaging per recipe/batch (packaging_types.current_stock
 *      decremented, guarded; a packing_records row is written AND a
 *      bardana_ledger consumption row, so the ledger agrees with the
 *      stock card; reversal writes the restoration row).
 *   5. Computes yield % (usable output / total actual input) and per-input
 *      variance vs plan, stored on the batch (variances column) and
 *      returned, so variances survive posting instead of being dropped.
 *   Mass balance (output + by-product + waste <= input, no negatives,
 *   no output from zero input) is enforced here on the server, at
 *   draft creation AND at posting — the UI check is not trusted.
 *   Stock guards aggregate duplicate lines per (product, party)
 *   before comparing with the balance (inward B7 class of bug).
 */

type Db = Awaited<ReturnType<typeof createClient>>;
type ActionResult<T = unknown> = { success: boolean; data?: T; error?: string };

function ok<T = unknown>(data: T): ActionResult<T> {
  return { success: true, data };
}
function fail<T = never>(error: string): ActionResult<T> {
  return { success: false, error };
}
function errMessage(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}
function revalidateProduction(): void {
  revalidatePath("/production");
  revalidatePath("/inventory");
  revalidatePath("/dashboard");
}

async function requireWrite(
  db: Db,
): Promise<{ actor: Actor } | { error: string }> {
  const gate = await requireRole(db, PRODUCTION_WRITE);
  if (!gate.ok) return { error: gate.error };
  return { actor: gate.actor };
}

/**
 * Variance tolerance from the settings team's `variance_tolerance_pct`
 * app_settings key. Absent / unparseable = null = gate disabled (never
 * a hard-coded %). The settings team owns the setting itself; this
 * only reads it.
 */
async function getVarianceTolerancePct(supabase: Db): Promise<number | null> {
  try {
    const { data, error } = await supabase
      .from("app_settings")
      .select("value")
      .eq("key", "variance_tolerance_pct")
      .maybeSingle();
    if (error || !data) return null;
    return parseVarianceTolerance((data as { value?: unknown }).value);
  } catch {
    return null;
  }
}

// Processing-type dropdowns: the machinery + packing pages import
// listProcessingTypes from app/actions/processing-types.ts (settings
// team, import only). An empty/failed result there means the forms
// fall back to free-text input — see that action's contract comment.

async function nextDocNumber(supabase: Db, series: string, prefix: string): Promise<string> {
  const rpc = await supabase.rpc("next_doc_number", { p_series: series, p_prefix: prefix });
  if (!rpc.error && typeof rpc.data === "string" && rpc.data) return rpc.data;
  const existing = await supabase.from("doc_numbering").select("*").eq("series", series).single();
  if (!existing.error && existing.data) {
    const next = Number(existing.data.last_no ?? 0) + 1;
    const updated = await supabase
      .from("doc_numbering")
      .update({ last_no: next })
      .eq("series", series)
      .select()
      .single();
    if (!updated.error) {
      const pfx = (existing.data.prefix as string) || prefix;
      return `${pfx}-${String(next).padStart(6, "0")}`;
    }
  } else {
    await supabase.from("doc_numbering").insert({ series, prefix, last_no: 1 });
    return `${prefix}-000001`;
  }
  return `${prefix}-${Date.now().toString(36).toUpperCase()}`;
}

async function checkIdempotency(supabase: Db, scope: string, clientToken?: string): Promise<ActionResult | null> {
  if (!clientToken) return null;
  const { data, error } = await supabase
    .from("idempotency_keys")
    .select("result")
    .eq("client_token", clientToken)
    .eq("scope", scope)
    .single();
  if (!error && data) return { success: true, data: data.result };
  return null;
}

async function storeIdempotency(
  supabase: Db,
  scope: string,
  clientToken: string | undefined,
  voucherType: string,
  voucherId: string,
  voucherNo: string,
  result: unknown,
): Promise<void> {
  if (!clientToken) return;
  await supabase.from("idempotency_keys").upsert(
    { client_token: clientToken, scope, voucher_type: voucherType, voucher_id: voucherId, voucher_no: voucherNo, result },
    { onConflict: "client_token,scope" },
  );
}

/** Bardana ledger row, mirroring the finance bardanaEntry helper
 * (finance.ts): quantities are BAG counts, running balance is the
 * previous row for this packaging type plus in minus out. */
async function bardanaEntry(
  supabase: Db,
  input: {
    date: string;
    voucherType: string;
    voucherId: string;
    voucherNo: string;
    packagingTypeId: string;
    godownId?: string | null;
    inQty: number;
    outQty: number;
    notes?: string;
    userId?: string | null;
    lineNo?: number;
  },
): Promise<void> {
  const { data: prev } = await supabase
    .from("bardana_ledger")
    .select("running_balance")
    .eq("packaging_type_id", input.packagingTypeId)
    .order("created_at", { ascending: false })
    .limit(1)
    .maybeSingle();
  const running = (prev ? Number(prev.running_balance) || 0 : 0) + input.inQty - input.outQty;
  const { error } = await supabase.from("bardana_ledger").insert({
    date: input.date,
    packaging_type_id: input.packagingTypeId,
    godown_id: input.godownId ?? null,
    voucher_type: input.voucherType,
    voucher_id: input.voucherId,
    voucher_no: input.voucherNo,
    in_qty: input.inQty,
    out_qty: input.outQty,
    running_balance: running,
    notes: input.notes ?? null,
    created_by: input.userId ?? null,
    line_no: input.lineNo ?? 0,
  });
  if (error && isUniqueViolation(error)) return;
  if (error) throw new Error(`bardana_ledger insert failed: ${error.message}`);
}

async function stockBalance(supabase: Db, godownId: string, productId: string, partyId: string | null): Promise<number> {
  let query = supabase
    .from("stock_ledger")
    .select("inward_qty, outward_qty")
    .eq("godown_id", godownId)
    .eq("product_id", productId);
  if (partyId) query = query.eq("party_id", partyId);
  else query = query.is("party_id", null);
  const { data, error } = await query;
  if (error) throw new Error(error.message);
  return stockBalanceFromRows((data ?? []) as { inward_qty: number; outward_qty: number }[]);
}

async function appendLedger(
  supabase: Db,
  row: {
    voucher_type: string;
    voucher_id: string;
    voucher_no: string;
    godown_id: string;
    product_id: string;
    party_id: string | null;
    inward_qty: number;
    outward_qty: number;
    notes?: string;
    entryKind: string;
    lineNo: number;
  },
  by: string,
): Promise<void> {
  const prev = await stockBalance(supabase, row.godown_id, row.product_id, row.party_id);
  const running = ledgerRunningBalance(prev, row.inward_qty, row.outward_qty);
  const { error } = await supabase.from("stock_ledger").insert({
    voucher_type: row.voucher_type,
    voucher_id: row.voucher_id,
    voucher_no: row.voucher_no,
    godown_id: row.godown_id,
    product_id: row.product_id,
    party_id: row.party_id,
    inward_qty: row.inward_qty,
    outward_qty: row.outward_qty,
    unit: "kg",
    running_balance: running,
    notes: row.notes ?? null,
    created_by: by,
    entry_kind: row.entryKind,
    line_no: row.lineNo,
  });
  // A unique-violation here means this exact line is already written
  // (concurrent post, or a retry after a crash): skip it so the post
  // converges instead of failing on its own rows.
  if (error && isUniqueViolation(error)) return;
  if (error) throw new Error(error.message);
}

// ---------------- Recipes ----------------
export async function listRecipes(includeRetired = false): Promise<ActionResult> {
  try {
    const supabase = await createClient();
    const gate = await requireSignedIn(supabase);
    if (!gate.ok) return fail(gate.error);
    // Only the columns the production page and the batch dialog read:
    // the register table (code, name, version, expected_yield_pct) and
    // the batch dialog's recipe dropdown + input prefill (id, code,
    // version, name, output_product_id, recipe_items product/ratio).
    // Recipes are master data (code × version unique), not a growing
    // transaction log, so no row limit — the dialog needs the full
    // active list to offer every recipe. Status ships too so the
    // register can show Retire/Delete/Reactivate per row. Unused
    // header columns (notes, packaging_type_id, created_at) are not shipped.
    let query = supabase
      .from("recipes")
      .select("id, code, name, version, status, output_product_id, expected_yield_pct, effective_from, recipe_items(product_id, required_ratio_pct)")
      .order("code")
      .order("version", { ascending: false });
    if (!includeRetired) query = query.eq("status", "active");
    const { data, error } = await query;
    if (error) return fail(error.message);
    return ok(data);
  } catch (e) {
    return fail(errMessage(e));
  }
}

export async function getRecipe(id: string): Promise<ActionResult> {
  try {
    if (!id) return fail("id is required");
    const supabase = await createClient();
    const gate = await requireSignedIn(supabase);
    if (!gate.ok) return fail(gate.error);
    const { data, error } = await supabase
      .from("recipes")
      .select("*, recipe_items(*)")
      .eq("id", id)
      .single();
    if (error) return fail(error.message);
    return ok(data);
  } catch (e) {
    return fail(errMessage(e));
  }
}

function validateRecipeItems(items: { productId: string; ratioPct: number }[]): string | null {
  if (!items?.length) return "A recipe needs at least one component item";
  for (const item of items) {
    if (!item.productId) return "Every recipe item needs a productId";
    if (!Number.isFinite(item.ratioPct) || item.ratioPct <= 0 || item.ratioPct > 100) {
      return "Every recipe ratio must be between 0 and 100";
    }
  }
  const sum = items.reduce((s, i) => s + i.ratioPct, 0);
  if (Math.abs(sum - 100) > 0.01) {
    return `Recipe component ratios must sum to 100 (got ${sum})`;
  }
  return null;
}

export async function createRecipe(input: {
  code: string;
  name: string;
  outputProductId: string;
  expectedYieldPct?: number;
  packagingTypeId?: string;
  notes?: string;
  /** Nullable effective-from date (YYYY-MM-DD). No approval workflow:
   *  status stays active/retired as today. */
  effectiveFrom?: string | null;
  items: { productId: string; ratioPct: number; unit?: string }[];
  clientToken?: string;
}): Promise<ActionResult> {
  try {
    if (!input?.code?.trim() || !input?.name?.trim() || !input?.outputProductId) {
      return fail("Recipe code, name and outputProductId are required");
    }
    const itemError = validateRecipeItems(input.items);
    if (itemError) return fail(itemError);
    const supabase = await createClient();
    const gate = await requireWrite(supabase);
    if ("error" in gate) return fail(gate.error);
    const replay = await checkIdempotency(supabase, "recipe:create", input.clientToken);
    if (replay) return replay;
    // Server-side is_active check (UI filtering is never trusted).
    const activeError = await checkProductsActive(supabase, [
      input.outputProductId,
      ...input.items.map((i) => i.productId),
    ]);
    if (activeError) return fail(activeError);
    // Single-active-version guard (server side; the partial unique
    // index in migration-production-fixes.sql is the backstop).
    const { data: existingActive } = await supabase
      .from("recipes")
      .select("id")
      .eq("code", input.code.trim())
      .eq("status", "active")
      .limit(1);
    if (existingActive?.length) {
      return fail(
        `Recipe ${input.code.trim()} already has an active version — save a new version instead of creating a second active recipe.`,
      );
    }
    const { data: recipe, error } = await supabase
      .from("recipes")
      .insert({
        code: input.code.trim(),
        name: input.name.trim(),
        version: 1,
        output_product_id: input.outputProductId,
        expected_yield_pct: input.expectedYieldPct ?? null,
        packaging_type_id: input.packagingTypeId ?? null,
        effective_from: input.effectiveFrom ?? null,
        status: "active",
        notes: input.notes ?? null,
      })
      .select()
      .single();
    if (error) {
      // Unique-violation path (concurrent create racing this one):
      // surface it plainly, never as a silent second active version.
      if ((error as { code?: string }).code === "23505") {
        return fail(
          `Recipe ${input.code.trim()} already has an active version — save a new version instead of creating a second active recipe.`,
        );
      }
      return fail(error.message);
    }
    const { error: iError } = await supabase.from("recipe_items").insert(
      input.items.map((item) => ({
        recipe_id: recipe.id,
        product_id: item.productId,
        required_ratio_pct: item.ratioPct,
        unit: item.unit ?? "kg",
      })),
    );
    if (iError) {
      await supabase.from("recipes").delete().eq("id", recipe.id);
      return fail(iError.message);
    }
    await storeIdempotency(supabase, "recipe:create", input.clientToken, "recipe", recipe.id, recipe.code, { ...recipe, items: input.items });
    revalidateProduction();
    return ok({ ...recipe, items: input.items });
  } catch (e) {
    return fail(errMessage(e));
  }
}

/**
 * Edit a recipe by versioning: retires the current active version of
 * `code` and creates a new active version (version + 1). Existing batches
 * keep pointing at their original recipe row/version.
 */
export async function createRecipeVersion(input: {
  code: string;
  name?: string;
  outputProductId: string;
  expectedYieldPct?: number;
  packagingTypeId?: string;
  notes?: string;
  effectiveFrom?: string | null;
  items: { productId: string; ratioPct: number; unit?: string }[];
  clientToken?: string;
}): Promise<ActionResult> {
  try {
    if (!input?.code?.trim() || !input?.outputProductId) {
      return fail("Recipe code and outputProductId are required");
    }
    const itemError = validateRecipeItems(input.items);
    if (itemError) return fail(itemError);
    const supabase = await createClient();
    const gate = await requireWrite(supabase);
    if ("error" in gate) return fail(gate.error);
    const replay = await checkIdempotency(supabase, "recipe:version", input.clientToken);
    if (replay) return replay;
    const activeError = await checkProductsActive(supabase, [
      input.outputProductId,
      ...input.items.map((i) => i.productId),
    ]);
    if (activeError) return fail(activeError);
    let { data: current, error: cError } = await supabase
      .from("recipes")
      .select("*")
      .eq("code", input.code.trim())
      .eq("status", "active")
      .order("version", { ascending: false })
      .limit(1)
      .single();
    if (cError || !current) {
      // Editing a retired recipe: version from its latest row, so the
      // corrected recipe comes back active at version + 1.
      const latest = await supabase
        .from("recipes")
        .select("*")
        .eq("code", input.code.trim())
        .order("version", { ascending: false })
        .limit(1)
        .single();
      if (latest.error || !latest.data) {
        return fail(`No recipe found for code ${input.code.trim()}: ${latest.error?.message ?? cError?.message ?? "not found"}`);
      }
      current = latest.data;
      cError = null;
    }
    // Retire FIRST, then insert: with the single-active partial unique
    // index, inserting the new active version before retiring the old
    // one would violate the index. The retire is error-checked and
    // guarded on still-active, so a concurrent edit that retired this
    // version first fails here plainly instead of colliding silently.
    if (current.status === "active") {
      const { data: retired, error: rError } = await supabase
        .from("recipes")
        .update({ status: "retired" })
        .eq("id", current.id)
        .eq("status", "active")
        .select("id");
      if (rError) return fail(`Could not retire the current version of ${input.code.trim()}: ${rError.message}`);
      if (!retired?.length) {
        return fail(
          `Recipe ${input.code.trim()} was changed by someone else just now — reload the recipe list and try again.`,
        );
      }
    }
    const { data: recipe, error } = await supabase
      .from("recipes")
      .insert({
        code: input.code.trim(),
        name: (input.name ?? current.name).trim(),
        version: Number(current.version) + 1,
        output_product_id: input.outputProductId,
        expected_yield_pct: input.expectedYieldPct ?? current.expected_yield_pct ?? null,
        packaging_type_id: input.packagingTypeId ?? current.packaging_type_id ?? null,
        effective_from: input.effectiveFrom ?? current.effective_from ?? null,
        status: "active",
        notes: input.notes ?? current.notes ?? null,
      })
      .select()
      .single();
    if (error) {
      // Best-effort restore: the old version was retired but its
      // replacement failed, so put the old version back to active
      // rather than leaving the code with no active version.
      if (current.status === "active") await supabase.from("recipes").update({ status: "active" }).eq("id", current.id);
      if ((error as { code?: string }).code === "23505") {
        return fail(
          `Another active version of ${input.code.trim()} was created concurrently — reload the recipe list and try again.`,
        );
      }
      return fail(error.message);
    }
    const { error: iError } = await supabase.from("recipe_items").insert(
      input.items.map((item) => ({
        recipe_id: recipe.id,
        product_id: item.productId,
        required_ratio_pct: item.ratioPct,
        unit: item.unit ?? "kg",
      })),
    );
    if (iError) {
      await supabase.from("recipes").delete().eq("id", recipe.id);
      if (current.status === "active") await supabase.from("recipes").update({ status: "active" }).eq("id", current.id);
      return fail(iError.message);
    }
    await storeIdempotency(supabase, "recipe:version", input.clientToken, "recipe", recipe.id, recipe.code, { ...recipe, items: input.items, previous_version_id: current.id });
    revalidateProduction();
    return ok({ ...recipe, items: input.items, previous_version_id: current.id });
  } catch (e) {
    return fail(errMessage(e));
  }
}

// ---------------- Batches ----------------
export async function listBatches(filters?: {
  status?: string;
  godownId?: string;
  recipeId?: string;
  from?: string;
  to?: string;
}): Promise<ActionResult> {
  try {
    const supabase = await createClient();
    const gate = await requireSignedIn(supabase);
    if (!gate.ok) return fail(gate.error);
    // Header columns only — no nested input/output lines. The
    // register table reads header aggregates (actual_input_kg,
    // actual_output_kg, byproduct_kg, yield_pct); the packing page
    // reads header fields only (id, status, batch_no,
    // output_product_id, actual_output_kg); print re-fetches the
    // single batch via getBatch. Deliberately NO row limit: the page
    // filters client-side (today / posted drill-downs over all
    // batches), so a server cap would silently drop old batches
    // from those views.
    let query = supabase.from("production_batches").select("*").order("date", { ascending: false });
    if (filters?.status) query = query.eq("status", filters.status);
    if (filters?.godownId) query = query.eq("godown_id", filters.godownId);
    if (filters?.recipeId) query = query.eq("recipe_id", filters.recipeId);
    if (filters?.from) query = query.gte("date", filters.from);
    if (filters?.to) query = query.lte("date", filters.to);
    const { data, error } = await query;
    if (error) return fail(error.message);
    return ok(data);
  } catch (e) {
    return fail(errMessage(e));
  }
}

export async function getBatch(id: string): Promise<ActionResult> {
  try {
    if (!id) return fail("id is required");
    const supabase = await createClient();
    const gate = await requireSignedIn(supabase);
    if (!gate.ok) return fail(gate.error);
    const { data, error } = await supabase
      .from("production_batches")
      .select("*, production_batch_inputs(*), production_batch_outputs(*)")
      .eq("id", id)
      .single();
    if (error) return fail(error.message);
    return ok(data);
  } catch (e) {
    return fail(errMessage(e));
  }
}

export async function createBatchDraft(input: {
  recipeId?: string;
  machineId: string;
  godownId: string;
  plannedSizeKg: number;
  date?: string;
  notes?: string;
  isCustomerOwned?: boolean;
  ownerPartyId?: string;
  /** Customer the batch is run for (shown on the batch sheet). */
  customerId?: string | null;
  /** Customer order reference (shown on the batch sheet). */
  orderRef?: string | null;
  /** Operator who ran the batch (shown on the batch sheet). */
  operatorName?: string | null;
  /** Variance reason, recorded now when known; posting also accepts
   *  one via postBatch, so a draft is never stuck without a reason. */
  varianceReason?: string | null;
  inputs: { productId: string; actualQtyKg: number; plannedQtyKg?: number; partyId?: string }[];
  outputProductId: string;
  actualOutputKg: number;
  byproductProductId?: string;
  byproductKg?: number;
  wasteKg?: number;
  packagingTypeId?: string;
  bagsConsumed?: number;
  packingRatePerBag?: number;
  damagedBags?: number;
  clientToken?: string;
}): Promise<ActionResult> {
  try {
    if (!input?.machineId || !input?.godownId || !input?.outputProductId) {
      return fail("machineId, godownId and outputProductId are required");
    }
    if (!input.inputs?.length) return fail("A batch needs at least one actual input");
    if (input.plannedSizeKg <= 0) return fail("plannedSizeKg must be > 0");
    if (input.actualOutputKg < 0) return fail("actualOutputKg must be >= 0");
    for (const item of input.inputs) {
      if (!item.productId || item.actualQtyKg < 0) return fail("Every input needs a productId and actualQtyKg >= 0");
    }
    if ((input.bagsConsumed ?? 0) < 0 || (input.packingRatePerBag ?? 0) < 0 || (input.damagedBags ?? 0) < 0) {
      return fail("Bags consumed, packing rate and damaged bags cannot be negative");
    }
    // Server-side mass balance (trust boundary — never UI-only).
    const draftBalance = validateMassBalance({
      inputKg: input.inputs.reduce((s, i) => s + i.actualQtyKg, 0),
      outputKg: input.actualOutputKg,
      byproductKg: input.byproductKg ?? 0,
      wasteKg: input.wasteKg ?? 0,
    });
    if (draftBalance) return fail(draftBalance);
    const supabase = await createClient();
    const gate = await requireWrite(supabase);
    if ("error" in gate) return fail(gate.error);
    const replay = await checkIdempotency(supabase, "batch:create", input.clientToken);
    if (replay) return replay;
    // Server-side is_active check on every selected product.
    const activeError = await checkProductsActive(supabase, [
      input.outputProductId,
      input.byproductProductId,
      ...input.inputs.map((i) => i.productId),
    ]);
    if (activeError) return fail(activeError);
    let recipeVersion: number | null = null;
    let recipeItems: { product_id: string; required_ratio_pct: number }[] = [];
    if (input.recipeId) {
      const { data: recipe, error } = await supabase
        .from("recipes")
        .select("*, recipe_items(*)")
        .eq("id", input.recipeId)
        .single();
      if (error) return fail(error.message);
      recipeVersion = Number(recipe.version);
      recipeItems = (recipe.recipe_items ?? []) as { product_id: string; required_ratio_pct: number }[];
    }
    const totalInput = roundWeight(input.inputs.reduce((s, i) => s + i.actualQtyKg, 0));
    const batchNo = await nextDocNumber(supabase, "batch", "BAT");
    const { data: batch, error } = await supabase
      .from("production_batches")
      .insert({
        batch_no: batchNo,
        date: input.date ?? new Date().toISOString(),
        recipe_id: input.recipeId ?? null,
        recipe_version_used: recipeVersion,
        machine_id: input.machineId,
        godown_id: input.godownId,
        planned_size_kg: roundWeight(input.plannedSizeKg),
        actual_input_kg: totalInput,
        actual_output_kg: roundWeight(input.actualOutputKg),
        output_product_id: input.outputProductId,
        byproduct_product_id: input.byproductProductId ?? null,
        byproduct_kg: roundWeight(input.byproductKg ?? 0),
        waste_kg: roundWeight(input.wasteKg ?? 0),
        yield_pct: yieldPct(input.actualOutputKg, totalInput),
        packaging_type_id: input.packagingTypeId ?? null,
        bags_consumed: input.bagsConsumed ?? 0,
        packing_rate_per_bag: input.packingRatePerBag ?? 0,
        damaged_bags: input.damagedBags ?? 0,
        is_customer_owned: input.isCustomerOwned ?? false,
        owner_party_id: input.ownerPartyId ?? null,
        customer_id: input.customerId ?? null,
        order_ref: input.orderRef?.trim() || null,
        operator_name: input.operatorName?.trim() || null,
        variance_reason: input.varianceReason?.trim() || null,
        status: "draft",
        notes: input.notes ?? null,
        created_by: gate.actor.userId,
      })
      .select()
      .single();
    if (error) return fail(error.message);
    const inputRows = input.inputs.map((item) => {
      // Planned qty: caller-supplied, else recipe ratio x planned batch size,
      // else 0 (no recipe / no ratio for this component).
      let planned = item.plannedQtyKg ?? 0;
      if (item.plannedQtyKg === undefined || item.plannedQtyKg === null) {
        const ratio = recipeItems.find((r) => r.product_id === item.productId)?.required_ratio_pct;
        planned = ratio !== undefined ? plannedComponentQty(input.plannedSizeKg, ratio) : 0;
      }
      return {
        batch_id: batch.id,
        product_id: item.productId,
        planned_qty_kg: roundWeight(planned),
        actual_qty_kg: roundWeight(item.actualQtyKg),
        party_id: item.partyId ?? (input.isCustomerOwned ? input.ownerPartyId ?? null : null),
      };
    });
    const { error: iError } = await supabase.from("production_batch_inputs").insert(inputRows);
    if (iError) {
      await supabase.from("production_batches").delete().eq("id", batch.id);
      return fail(iError.message);
    }
    const outputRows = [
      { batch_id: batch.id, product_id: input.outputProductId, output_type: "finished", qty_kg: roundWeight(input.actualOutputKg) },
    ];
    if (input.byproductProductId && (input.byproductKg ?? 0) > 0) {
      outputRows.push({
        batch_id: batch.id,
        product_id: input.byproductProductId,
        output_type: "byproduct",
        qty_kg: roundWeight(input.byproductKg ?? 0),
      });
    }
    const { error: oError } = await supabase.from("production_batch_outputs").insert(outputRows);
    if (oError) {
      await supabase.from("production_batches").delete().eq("id", batch.id);
      return fail(oError.message);
    }
    await storeIdempotency(supabase, "batch:create", input.clientToken, "batch", batch.id, batch.batch_no, { ...batch, inputs: inputRows, outputs: outputRows });
    revalidateProduction();
    return ok({ ...batch, inputs: inputRows, outputs: outputRows });
  } catch (e) {
    return fail(errMessage(e));
  }
}

/** Rewrites a DRAFT batch in place (header + inputs + outputs).
 * No stock has moved for a draft, so nothing reverses. */
export async function updateBatchDraft(
  id: string,
  input: {
    machineId: string;
    godownId: string;
    plannedSizeKg: number;
    isCustomerOwned?: boolean;
    ownerPartyId?: string;
    customerId?: string | null;
    varianceReason?: string | null;
    inputs: { productId: string; actualQtyKg: number; plannedQtyKg?: number; partyId?: string }[];
    outputProductId: string;
    actualOutputKg: number;
    byproductProductId?: string;
    byproductKg?: number;
    wasteKg?: number;
    packagingTypeId?: string;
    bagsConsumed?: number;
    packingRatePerBag?: number;
    damagedBags?: number;
    recipeId?: string;
    date?: string;
    notes?: string;
    orderRef?: string | null;
    operatorName?: string | null;
  },
): Promise<ActionResult> {
  try {
    if (!id) return fail("id is required");
    if (!input?.machineId || !input?.godownId || !input?.outputProductId) {
      return fail("machineId, godownId and outputProductId are required");
    }
    if (!input.inputs?.length) return fail("A batch needs at least one actual input");
    if (input.plannedSizeKg <= 0) return fail("plannedSizeKg must be > 0");
    if (input.actualOutputKg < 0) return fail("actualOutputKg must be >= 0");
    for (const item of input.inputs) {
      if (!item.productId || item.actualQtyKg < 0) return fail("Every input needs a productId and actualQtyKg >= 0");
    }
    if ((input.bagsConsumed ?? 0) < 0 || (input.packingRatePerBag ?? 0) < 0 || (input.damagedBags ?? 0) < 0) {
      return fail("Bags consumed, packing rate and damaged bags cannot be negative");
    }
    const draftBalance = validateMassBalance({
      inputKg: input.inputs.reduce((s, i) => s + i.actualQtyKg, 0),
      outputKg: input.actualOutputKg,
      byproductKg: input.byproductKg ?? 0,
      wasteKg: input.wasteKg ?? 0,
    });
    if (draftBalance) return fail(draftBalance);
    const supabase = await createClient();
    const gate = await requireWrite(supabase);
    if ("error" in gate) return fail(gate.error);
    const { data: existing } = await supabase.from("production_batches").select("id, batch_no, status").eq("id", id).maybeSingle();
    if (!existing) return fail("Batch not found");
    if (existing.status !== "draft") return fail("Only a draft batch can be edited — delete a posted batch and run a new one instead");
    const activeError = await checkProductsActive(supabase, [
      input.outputProductId,
      input.byproductProductId,
      ...input.inputs.map((i) => i.productId),
    ]);
    if (activeError) return fail(activeError);
    const totalInput = roundWeight(input.inputs.reduce((s, i) => s + i.actualQtyKg, 0));
    const { data: batch, error } = await supabase
      .from("production_batches")
      .update({
        machine_id: input.machineId,
        godown_id: input.godownId,
        planned_size_kg: roundWeight(input.plannedSizeKg),
        actual_input_kg: totalInput,
        actual_output_kg: roundWeight(input.actualOutputKg),
        output_product_id: input.outputProductId,
        byproduct_product_id: input.byproductProductId ?? null,
        byproduct_kg: roundWeight(input.byproductKg ?? 0),
        waste_kg: roundWeight(input.wasteKg ?? 0),
        yield_pct: yieldPct(input.actualOutputKg, totalInput),
        packaging_type_id: input.packagingTypeId ?? null,
        bags_consumed: input.bagsConsumed ?? 0,
        packing_rate_per_bag: input.packingRatePerBag ?? 0,
        damaged_bags: input.damagedBags ?? 0,
        is_customer_owned: input.isCustomerOwned ?? false,
        owner_party_id: input.ownerPartyId ?? null,
        customer_id: input.customerId ?? null,
        variance_reason: input.varianceReason?.trim() || null,
        ...(input.recipeId !== undefined ? { recipe_id: input.recipeId ?? null } : {}),
        ...(input.date !== undefined ? { date: input.date } : {}),
        ...(input.notes !== undefined ? { notes: input.notes ?? null } : {}),
        ...(input.orderRef !== undefined ? { order_ref: input.orderRef?.trim() || null } : {}),
        ...(input.operatorName !== undefined ? { operator_name: input.operatorName?.trim() || null } : {}),
      })
      .eq("id", id)
      .eq("status", "draft")
      .select()
      .single();
    if (error) return fail(error.message);
    const { error: delInError } = await supabase.from("production_batch_inputs").delete().eq("batch_id", id);
    if (delInError) return fail(delInError.message);
    const inputRows = input.inputs.map((item) => ({
      batch_id: id,
      product_id: item.productId,
      planned_qty_kg: roundWeight(item.plannedQtyKg ?? 0),
      actual_qty_kg: roundWeight(item.actualQtyKg),
      party_id: item.partyId ?? (input.isCustomerOwned ? input.ownerPartyId ?? null : null),
    }));
    const { error: iError } = await supabase.from("production_batch_inputs").insert(inputRows);
    if (iError) return fail(iError.message);
    const { error: delOutError } = await supabase.from("production_batch_outputs").delete().eq("batch_id", id);
    if (delOutError) return fail(delOutError.message);
    const outputRows = [
      { batch_id: id, product_id: input.outputProductId, output_type: "finished", qty_kg: roundWeight(input.actualOutputKg) },
    ];
    if (input.byproductProductId && (input.byproductKg ?? 0) > 0) {
      outputRows.push({
        batch_id: id,
        product_id: input.byproductProductId,
        output_type: "byproduct",
        qty_kg: roundWeight(input.byproductKg ?? 0),
      });
    }
    const { error: oError } = await supabase.from("production_batch_outputs").insert(outputRows);
    if (oError) return fail(oError.message);
    await logAudit(supabase, {
      action: "update",
      entityType: "production_batches",
      entityId: id,
      voucherNo: existing.batch_no,
      after: { actual_input_kg: totalInput, actual_output_kg: roundWeight(input.actualOutputKg) },
      userId: gate.actor.userId,
      userEmail: gate.actor.email,
    });
    revalidateProduction();
    return ok({ ...batch, inputs: inputRows, outputs: outputRows });
  } catch (e) {
    return fail(errMessage(e));
  }
}

export async function postBatch(id: string, clientToken?: string, varianceReason?: string): Promise<ActionResult> {
  try {
    if (!id) return fail("id is required");
    const supabase = await createClient();
    const gate = await requireWrite(supabase);
    if ("error" in gate) return fail(gate.error);
    const replay = await checkIdempotency(supabase, "batch:post", clientToken);
    if (replay) return replay;
    const { data: batch, error } = await supabase
      .from("production_batches")
      .select("*, production_batch_inputs(*), production_batch_outputs(*)")
      .eq("id", id)
      .single();
    if (error) return fail(error.message);
    // Already posted is a successful replay, not a second posting.
    if (batch.status === "posted") return ok(batch);
    if (batch.status !== "draft") return fail(`Only a draft can be posted (status: ${batch.status})`);
    // Variance-tolerance gate, BEFORE any stock moves: when the
    // configured tolerance exists and an input variance exceeds it,
    // a variance reason must be on the batch (stored, or supplied
    // with this post call) before posting. Null tolerance = disabled.
    const gateInputs = (batch.production_batch_inputs ?? []) as {
      planned_qty_kg: number;
      actual_qty_kg: number;
    }[];
    const gateVariances = gateInputs.map((item) => ({
      ...variance(item.actual_qty_kg, item.planned_qty_kg),
    }));
    const tolerance = await getVarianceTolerancePct(supabase);
    if (varianceExceedsTolerance(gateVariances, tolerance)) {
      const supplied = varianceReason?.trim() || "";
      if (!supplied && !(batch.variance_reason ?? "").trim()) {
        return fail(
          `Batch ${batch.batch_no} cannot be posted: an input variance exceeds the configured tolerance of ${tolerance}% — record a variance reason for this batch and post again.`,
        );
      }
      if (supplied) {
        await supabase
          .from("production_batches")
          .update({ variance_reason: supplied })
          .eq("id", id)
          .eq("status", "draft");
        batch.variance_reason = supplied;
      }
    }
    const inputs = (batch.production_batch_inputs ?? []) as {
      product_id: string;
      planned_qty_kg: number;
      actual_qty_kg: number;
      party_id: string | null;
    }[];
    const outputs = (batch.production_batch_outputs ?? []) as {
      product_id: string;
      output_type: string;
      qty_kg: number;
    }[];
    if (!inputs.length) return fail("Cannot post a batch with no inputs");
    // Server-side mass balance re-check on the STORED values: a draft
    // created before this validation (or by any other caller) must
    // not post an impossible batch.
    const finishedForBalance = outputs.find((o) => o.output_type === "finished");
    const byproductForBalance = outputs.find((o) => o.output_type === "byproduct");
    const postBalance = validateMassBalance({
      inputKg: inputs.reduce((s, i) => s + i.actual_qty_kg, 0),
      outputKg: finishedForBalance?.qty_kg ?? batch.actual_output_kg,
      byproductKg: byproductForBalance?.qty_kg ?? batch.byproduct_kg ?? 0,
      wasteKg: batch.waste_kg ?? 0,
    });
    if (postBalance) return fail(`Cannot post batch ${batch.batch_no}: ${postBalance}`);
    // Stock guard, aggregated per (product, party): duplicate lines
    // must not each pass against the same pre-post balance (B7 class).
    for (const item of aggregateQuantities(
      inputs.map((i) => ({ productId: i.product_id, partyId: i.party_id ?? null, qtyKg: i.actual_qty_kg })),
    )) {
      const available = await stockBalance(supabase, batch.godown_id, item.productId, item.partyId);
      if (available < roundWeight(item.qtyKg)) {
        return fail(
          `Insufficient stock for batch ${batch.batch_no}: product ${item.productId} has ${available} kg available, batch needs ${item.qtyKg} kg`,
        );
      }
    }
    // Packaging guard: packed + damaged bags both leave stock.
    let packaging: { id: string; capacity_kg: number; current_stock: number } | null = null;
    const bags = Number(batch.bags_consumed ?? 0);
    const damagedForGuard = Number(batch.damaged_bags ?? 0);
    if (batch.packaging_type_id && bags > 0) {
      const { data: pkg, error: pError } = await supabase
        .from("packaging_types")
        .select("id, capacity_kg, current_stock")
        .eq("id", batch.packaging_type_id)
        .single();
      if (pError) return fail(pError.message);
      packaging = pkg;
      if (Number(pkg.current_stock) < bags + damagedForGuard) {
        return fail(
          `Insufficient packaging stock for batch ${batch.batch_no}: ${pkg.current_stock} bags available, batch needs ${bags + damagedForGuard} (${bags} packed + ${damagedForGuard} damaged)`,
        );
      }
    }
    const by = gate.actor.userId;
    const ownerParty: string | null = batch.is_customer_owned ? batch.owner_party_id ?? null : null;
    // Batch posting stays loop-based, NOT on atomic_stock_transition:
    // the flip also writes computed fields (yield, variances) and the
    // packaging stock / bardana / packing-record legs sit outside any
    // stock-only function. Exact-once for the LEDGER legs comes from
    // the (voucher_type, voucher_id, entry_kind, line_no) identity
    // plus skip-on-duplicate above, and from the flip replay below —
    // so a retry after a crash converges instead of duplicating.
    // Residual risk (packaging legs) is stated in the Phase D report.
    for (let i = 0; i < inputs.length; i++) {
      const item = inputs[i];
      await appendLedger(
        supabase,
        {
          voucher_type: "batch_consume",
          voucher_id: batch.id,
          voucher_no: batch.batch_no,
          godown_id: batch.godown_id,
          product_id: item.product_id,
          party_id: item.party_id ?? null,
          inward_qty: 0,
          outward_qty: roundWeight(item.actual_qty_kg),
          entryKind: "post",
          lineNo: i,
        },
        by,
      );
    }
    for (let i = 0; i < outputs.length; i++) {
      const out = outputs[i];
      await appendLedger(
        supabase,
        {
          voucher_type: "batch_produce",
          voucher_id: batch.id,
          voucher_no: batch.batch_no,
          godown_id: batch.godown_id,
          product_id: out.product_id,
          // Outputs of a customer-owned job belong to the owner, not the company.
          party_id: ownerParty,
          inward_qty: roundWeight(out.qty_kg),
          outward_qty: 0,
          entryKind: "post",
          lineNo: i,
        },
        by,
      );
    }
    const damaged = Number(batch.damaged_bags ?? 0);
    if (packaging && bags > 0) {
      const { error: pkgError } = await supabase
        .from("packaging_types")
        .update({ current_stock: Number(packaging.current_stock) - (bags + damaged) })
        .eq("id", packaging.id);
      if (pkgError) return fail(pkgError.message);
      // packaging_types is cached by masters.ts (listPackagingTypes):
      // this stock movement must not leave a stale current_stock behind.
      await clearMastersCache();
      // Bardana ledger consumption (bags packed + bags damaged both
      // leave bardana stock), so the ledger agrees with the stock card.
      await bardanaEntry(supabase, {
        date: batch.date,
        voucherType: "batch_packing",
        voucherId: batch.id,
        voucherNo: batch.batch_no,
        packagingTypeId: packaging.id,
        godownId: batch.godown_id,
        inQty: 0,
        outQty: bags + damaged,
        notes: `Batch packing ${batch.batch_no}: ${bags} packed + ${damaged} damaged`,
        userId: by,
      });
      const { data: packRecord, error: recError } = await supabase.from("packing_records").insert({
        packing_no: batch.batch_no,
        date: batch.date,
        job_or_batch_id: batch.id,
        output_product_id: batch.output_product_id ?? null,
        packaging_type_id: packaging.id,
        bags_count: bags,
        capacity_kg: packaging.capacity_kg,
        // Real packed weight: the batch's actual output, never
        // bags x current capacity.
        total_packed_kg: roundWeight(batch.actual_output_kg),
        packing_rate: batch.packing_rate_per_bag ?? 0,
        packing_charge: packingCharge(bags, batch.packing_rate_per_bag ?? 0),
        damaged_bags: damaged,
        status: "posted",
        created_by: by,
      })
        .select()
        .single();
      if (recError) return fail(recError.message);
      // Batch packing writes exactly ONE packing line (compatibility:
      // the standalone form may write many). Best-effort so a live
      // database that has not applied the lines migration yet does
      // not fail a batch post — the header row above is the record.
      try {
        if (packRecord?.id) {
          await supabase.from("packing_lines").insert({
            packing_record_id: packRecord.id,
            line_no: 0,
            packaging_type_id: packaging.id,
            bags,
            packed_kg: roundWeight(batch.actual_output_kg),
            charge: packingCharge(bags, batch.packing_rate_per_bag ?? 0),
          });
        }
      } catch (lineErr) {
        console.error("[packing] batch packing_lines insert failed:", lineErr);
      }
    }
    const totalInput = roundWeight(inputs.reduce((s, i) => s + i.actual_qty_kg, 0));
    // Yield = SUM of ALL finished outputs / total input (by-product
    // never counts). Taking only the first finished row understated
    // multi-output batches. A batch with no finished rows at all
    // (legacy data) still falls back to its header output weight.
    const finishedKg = outputs.some((o) => o.output_type === "finished")
      ? sumFinishedOutputs(outputs)
      : Number(batch.actual_output_kg ?? 0);
    const computedYield = yieldPct(finishedKg, totalInput);
    const variances = inputs.map((item) => ({
      product_id: item.product_id,
      planned_qty_kg: roundWeight(item.planned_qty_kg),
      actual_qty_kg: roundWeight(item.actual_qty_kg),
      ...variance(item.actual_qty_kg, item.planned_qty_kg),
    }));
    const { data: posted, error: uError } = await supabase
      .from("production_batches")
      .update({
        status: "posted",
        posted_at: new Date().toISOString(),
        updated_by: by,
        actual_input_kg: totalInput,
        yield_pct: computedYield,
        // Stored, not dropped: batch detail and the batch sheet
        // read these back instead of recomputing from live data.
        variances,
      })
      .eq("id", id)
      .eq("status", "draft")
      .select()
      .single();
    if (uError) {
      // A concurrent post may have flipped this batch after our
      // ledger rows landed: the union of both writers' rows is the
      // complete set (identity index), so a posted batch is a
      // successful replay, not a failure.
      const { data: now } = await supabase
        .from("production_batches")
        .select("*")
        .eq("id", id)
        .single();
      if (now?.status === "posted") return ok({ ...now, inputs, outputs });
      return fail(uError.message);
    }
    const result = { ...posted, inputs, outputs, variances, yield_pct: computedYield };
    await storeIdempotency(supabase, "batch:post", clientToken, "batch", id, batch.batch_no, result);
    // Cost-ledger (wave 2, gated, best-effort): when cost_ledger_enabled
    // is off this writes nothing; a ledger failure is logged, never a
    // reason to fail a batch that already posted.
    try {
      const dbForCosts = supabase as unknown as Parameters<
        typeof writeCostLedgerRows
      >[0];
      const method = await getValuationMethod(dbForCosts);
      const methodSet =
        method === "last_purchase_cost" || method === "average_cost";
      const basis = methodSet ? method : "unconfirmed-method";
      const unitCosts = await ingredientUnitCosts(
        dbForCosts,
        inputs.map((i) => i.product_id),
        method,
      );
      const costEntries: CostLedgerEntry[] = [];
      if (bags > 0) {
        costEntries.push({
          batchId: id,
          costType: "packaging",
          amount: packingCharge(bags, batch.packing_rate_per_bag ?? 0),
          qtyKg: roundWeight(batch.actual_output_kg),
          basis: "bags×rate",
        });
      }
      for (const item of inputs) {
        const unit = unitCosts.get(item.product_id) ?? null;
        costEntries.push({
          batchId: id,
          costType: "input",
          qtyKg: roundWeight(item.actual_qty_kg),
          amount:
            unit !== null
              ? roundMoney(roundWeight(item.actual_qty_kg) * unit)
              : null,
          basis,
        });
      }
      for (const out of outputs) {
        costEntries.push({
          batchId: id,
          costType: "output",
          qtyKg: roundWeight(out.qty_kg),
          amount: null,
          basis,
        });
      }
      const costRes = await writeCostLedgerRows(dbForCosts, costEntries);
      if (costRes.error) {
        console.error("[cost-ledger] batch cost write failed:", costRes.error);
      }
    } catch (costErr) {
      console.error("[cost-ledger] batch cost write failed:", costErr);
    }
    await logAudit(supabase, {
      action: "post",
      entityType: "production_batch",
      entityId: id,
      voucherNo: batch.batch_no,
      before: { status: "draft" },
      after: { status: "posted", yield_pct: computedYield, actual_input_kg: totalInput },
      userId: by,
      userEmail: gate.actor.email,
    });
    revalidateProduction();
    return ok(result);
  } catch (e) {
    return fail(errMessage(e));
  }
}

/** Record (or replace) a variance reason on a DRAFT batch, so a batch
 *  blocked by the tolerance gate can be posted without recreating it. */
export async function setBatchVarianceReason(id: string, reason: string): Promise<ActionResult> {
  try {
    if (!id) return fail("id is required");
    if (!reason?.trim()) return fail("A variance reason is required");
    const supabase = await createClient();
    const gate = await requireWrite(supabase);
    if ("error" in gate) return fail(gate.error);
    const { data, error } = await supabase
      .from("production_batches")
      .update({ variance_reason: reason.trim() })
      .eq("id", id)
      .eq("status", "draft")
      .select()
      .single();
    if (error || !data) return fail("Only a draft batch can take a variance reason");
    revalidateProduction();
    return ok(data);
  } catch (e) {
    return fail(errMessage(e));
  }
}

export async function reverseBatch(id: string, reason: string, clientToken?: string): Promise<ActionResult> {
  try {
    if (!id) return fail("id is required");
    if (!reason?.trim()) return fail("A reversal reason is mandatory");
    const supabase = await createClient();
    const gate = await requireWrite(supabase);
    if ("error" in gate) return fail(gate.error);
    const replay = await checkIdempotency(supabase, "batch:reverse", clientToken);
    if (replay) return replay;
    const { data: batch, error } = await supabase
      .from("production_batches")
      .select("*, production_batch_inputs(*), production_batch_outputs(*)")
      .eq("id", id)
      .single();
    if (error) return fail(error.message);
    // Already reversed is a successful replay, not a second reversal.
    if (batch.status === "reversed") return ok(batch);
    if (batch.status !== "posted") {
      return fail(`Only a posted batch can be reversed (status: ${batch.status})`);
    }
    const inputs = (batch.production_batch_inputs ?? []) as {
      product_id: string;
      actual_qty_kg: number;
      party_id: string | null;
    }[];
    const outputs = (batch.production_batch_outputs ?? []) as {
      product_id: string;
      qty_kg: number;
    }[];
    const ownerParty: string | null = batch.is_customer_owned ? batch.owner_party_id ?? null : null;
    // Reversal guard, aggregated per (product, owner pool): duplicate
    // output lines must not each pass against the same balance.
    for (const out of aggregateQuantities(
      outputs.map((o) => ({ productId: o.product_id, partyId: ownerParty, qtyKg: o.qty_kg })),
    )) {
      const available = await stockBalance(supabase, batch.godown_id, out.productId, out.partyId);
      if (available < roundWeight(out.qtyKg)) {
        return fail(
          `Cannot reverse batch ${batch.batch_no}: output product ${out.productId} has only ${available} kg on hand, reversal needs ${out.qtyKg} kg`,
        );
      }
    }
    const by = gate.actor.userId;
    for (let i = 0; i < outputs.length; i++) {
      const out = outputs[i];
      await appendLedger(
        supabase,
        {
          voucher_type: "batch_produce",
          voucher_id: batch.id,
          voucher_no: batch.batch_no,
          godown_id: batch.godown_id,
          product_id: out.product_id,
          party_id: ownerParty,
          inward_qty: 0,
          outward_qty: roundWeight(out.qty_kg),
          notes: `Reversal of ${batch.batch_no}: ${reason.trim()}`,
          entryKind: "reversal",
          lineNo: i,
        },
        by,
      );
    }
    for (let i = 0; i < inputs.length; i++) {
      const item = inputs[i];
      await appendLedger(
        supabase,
        {
          voucher_type: "batch_consume",
          voucher_id: batch.id,
          voucher_no: batch.batch_no,
          godown_id: batch.godown_id,
          product_id: item.product_id,
          party_id: item.party_id ?? null,
          inward_qty: roundWeight(item.actual_qty_kg),
          outward_qty: 0,
          notes: `Reversal of ${batch.batch_no}: ${reason.trim()}`,
          entryKind: "reversal",
          lineNo: i,
        },
        by,
      );
    }
    const bags = Number(batch.bags_consumed ?? 0);
    const damaged = Number(batch.damaged_bags ?? 0);
    if (batch.packaging_type_id && bags > 0) {
      const { data: pkg } = await supabase
        .from("packaging_types")
        .select("current_stock")
        .eq("id", batch.packaging_type_id)
        .single();
      if (pkg) {
        const { error: pkgError } = await supabase
          .from("packaging_types")
          .update({ current_stock: Number(pkg.current_stock) + bags + damaged })
          .eq("id", batch.packaging_type_id);
        if (pkgError) return fail(pkgError.message);
        // See postBatch note: packaging_types is cached by masters.ts.
        await clearMastersCache();
      }
      // Bardana ledger restoration, mirroring the post consumption.
      await bardanaEntry(supabase, {
        date: new Date().toISOString(),
        voucherType: "batch_packing_reversal",
        voucherId: batch.id,
        voucherNo: `${batch.batch_no}-R`,
        packagingTypeId: batch.packaging_type_id,
        godownId: batch.godown_id,
        inQty: bags + damaged,
        outQty: 0,
        notes: `Reversal of ${batch.batch_no}: ${reason.trim()}`,
        userId: by,
      });
      const { error: recError } = await supabase
        .from("packing_records")
        .update({ status: "reversed" })
        .eq("job_or_batch_id", batch.id);
      if (recError) return fail(recError.message);
    }
    const { data: reversed, error: uError } = await supabase
      .from("production_batches")
      .update({ status: "reversed", reversal_reason: reason.trim(), reversed_at: new Date().toISOString(), updated_by: gate.actor.userId })
      .eq("id", id)
      .eq("status", "posted")
      .select()
      .single();
    if (uError) {
      const { data: now } = await supabase
        .from("production_batches")
        .select("*")
        .eq("id", id)
        .single();
      if (now?.status === "reversed") return ok({ ...now, inputs, outputs });
      return fail(uError.message);
    }
    const result = { ...reversed, inputs, outputs };
    await storeIdempotency(supabase, "batch:reverse", clientToken, "batch", id, batch.batch_no, result);
    await logAudit(supabase, {
      action: "reverse",
      entityType: "production_batch",
      entityId: id,
      voucherNo: batch.batch_no,
      before: { status: "posted" },
      after: { status: "reversed" },
      reason: reason.trim(),
      userId: by,
      userEmail: gate.actor.email,
    });
    revalidateProduction();
    return ok(result);
  } catch (e) {
    return fail(errMessage(e));
  }
}

// ---------------- Draft delete (orphan drafts) ----------------
/** Delete a batch that never posted (e.g. its post failed). Posted and
 * reversed batches are never deleted — they reverse, with a reason. */
export async function deleteBatchDraft(id: string): Promise<ActionResult> {
  try {
    if (!id) return fail("id is required");
    const supabase = await createClient();
    const gate = await requireWrite(supabase);
    if ("error" in gate) return fail(gate.error);
    const { data, error } = await supabase
      .from("production_batches")
      .delete()
      .eq("id", id)
      .eq("status", "draft")
      .select("id")
      .single();
    if (error || !data) return fail("Only a draft batch can be deleted");
    revalidateProduction();
    return ok({ id });
  } catch (e) {
    return fail(errMessage(e));
  }
}

// ---------------- Packing records (history truth) ----------------
/**
 * Packing history built from the packing_records table itself — real
 * stored values (packed kg, charge, damaged count, status), never
 * bags x current capacity and never a hardcoded status. Batch-linked
 * rows resolve their product/batch through the batch row; standalone
 * rows carry their own output_product_id.
 */
export async function listPackingRecords(): Promise<ActionResult> {
  try {
    const supabase = await createClient();
    const gate = await requireSignedIn(supabase);
    if (!gate.ok) return fail(gate.error);
    const { data: records, error } = await supabase
      .from("packing_records")
      .select("*")
      .order("date", { ascending: false });
    if (error) return fail(error.message);
    const rows = (records ?? []) as Record<string, unknown>[];
    const batchIds = [...new Set(rows.map((r) => r.job_or_batch_id).filter(Boolean))] as string[];
    const productIds = [...new Set(rows.map((r) => r.output_product_id).filter(Boolean))] as string[];
    const packagingIds = [...new Set(rows.map((r) => r.packaging_type_id).filter(Boolean))] as string[];
    const [batches, products, packaging] = await Promise.all([
      batchIds.length
        ? supabase.from("production_batches").select("id, batch_no, output_product_id").in("id", batchIds)
        : Promise.resolve({ data: [] as unknown[] }),
      productIds.length
        ? supabase.from("products").select("id, name").in("id", productIds)
        : Promise.resolve({ data: [] as unknown[] }),
      packagingIds.length
        ? supabase.from("packaging_types").select("id, name, capacity_kg").in("id", packagingIds)
        : Promise.resolve({ data: [] as unknown[] }),
    ]);
    const batchById = new Map(((batches.data ?? []) as Record<string, unknown>[]).map((b) => [b.id as string, b]));
    const productById = new Map(((products.data ?? []) as Record<string, unknown>[]).map((p) => [p.id as string, p]));
    const packagingById = new Map(((packaging.data ?? []) as Record<string, unknown>[]).map((p) => [p.id as string, p]));
    // Batch-linked rows without their own product resolve via the batch.
    const batchProductIds = [...new Set(
      rows
        .filter((r) => !r.output_product_id && r.job_or_batch_id)
        .map((r) => batchById.get(r.job_or_batch_id as string)?.output_product_id)
        .filter(Boolean),
    )] as string[];
    if (batchProductIds.length) {
      const { data: extra } = await supabase.from("products").select("id, name").in("id", batchProductIds);
      for (const p of (extra ?? []) as Record<string, unknown>[]) productById.set(p.id as string, p);
    }
    // Multi-line packing + treatment inputs, best-effort: a live
    // database that has not applied the lines migration yet still
    // lists its header rows.
    let linesByRecord = new Map<string, unknown[]>();
    let treatmentsByRecord = new Map<string, unknown[]>();
    try {
      const recordIds = rows.map((r) => r.id as string).filter(Boolean);
      if (recordIds.length) {
        const [lines, treatments] = await Promise.all([
          supabase.from("packing_lines").select("*").in("packing_record_id", recordIds).order("line_no"),
          supabase.from("packing_treatment_inputs").select("*").in("packing_record_id", recordIds),
        ]);
        for (const l of (lines.data ?? []) as Record<string, unknown>[]) {
          const key = l.packing_record_id as string;
          linesByRecord.set(key, [...(linesByRecord.get(key) ?? []), l]);
        }
        for (const t of (treatments.data ?? []) as Record<string, unknown>[]) {
          const key = t.packing_record_id as string;
          treatmentsByRecord.set(key, [...(treatmentsByRecord.get(key) ?? []), t]);
        }
      }
    } catch {
      // Header rows remain the truth; lines/treatments are enrichment.
    }
    const partyIds = [...new Set(rows.map((r) => r.party_id).filter(Boolean))] as string[];
    let partyById = new Map<string, unknown>();
    if (partyIds.length) {
      const { data: parties } = await supabase.from("parties").select("id, name").in("id", partyIds);
      partyById = new Map(((parties ?? []) as Record<string, unknown>[]).map((p) => [p.id as string, p]));
    }
    const enriched = rows.map((r) => {
      const batch = batchById.get(r.job_or_batch_id as string);
      const productId = (r.output_product_id as string) ?? (batch?.output_product_id as string);
      const pkg = packagingById.get(r.packaging_type_id as string);
      return {
        ...r,
        packing_no: r.packing_no ?? batch?.batch_no ?? null,
        output_product_id: productId ?? null,
        output_product_name: productById.get(productId)?.name ?? productId ?? null,
        packaging_name: pkg?.name ?? r.packaging_type_id,
        batch_no: batch?.batch_no ?? null,
        party_name: r.party_id ? (partyById.get(r.party_id as string) as { name?: string } | undefined)?.name ?? r.party_id : null,
        packing_lines: linesByRecord.get(r.id as string) ?? [],
        treatment_inputs: treatmentsByRecord.get(r.id as string) ?? [],
      };
    });
    return ok(enriched);
  } catch (e) {
    return fail(errMessage(e));
  }
}

/**
 * Standalone packing write (the Packing page's "New Packing" path):
 * consumes bardana (packed + damaged bags leave stock, with a ledger
 * row) and writes a real packing_records row with the ENTERED packed
 * weight — never bags x capacity. Seed stock is untouched: this packs
 * output that is already in stock. Packing that moves seed stock is
 * recorded by posting a production batch with packaging fields.
 */
export async function createPackingRecord(input: {
  packagingTypeId: string;
  outputProductId?: string;
  bagsPacked: number;
  damagedBags?: number;
  packingRatePerBag?: number;
  packedKg: number;
  godownId?: string;
  date?: string;
  /** Multi-line packing: each line packs one bag type. When omitted,
   *  the legacy single line (packagingTypeId / bagsPacked / packedKg)
   *  is used, so old callers keep working exactly as before. */
  lines?: { packagingTypeId: string; bags: number; packedKg: number }[];
  /** Customer/owner party the packing was done for (NULL = company). */
  partyId?: string | null;
  processingType?: string | null;
  sourceProductId?: string | null;
  netWeightKg?: number | null;
  processingAmount?: number;
  /** Manual packing-fee override: when the operator enters one, the
   *  header charge equals it instead of computed bags x rate, and it
   *  is stored in manual_packing_fee so the override is visible. */
  manualPackingFee?: number | null;
  notes?: string | null;
  /** Treatment inputs: RECORD-ONLY. They are stored and never deduct
   *  stock — no ledger row, no stock write of any kind is made here. */
  treatmentInputs?: { materialName: string; qty: number; unit?: string; note?: string }[];
  clientToken?: string;
}): Promise<ActionResult> {
  try {
    if (!input?.packagingTypeId) return fail("packagingTypeId is required");
    if ((input.damagedBags ?? 0) < 0) return fail("Damaged bags cannot be negative");
    if ((input.packingRatePerBag ?? 0) < 0) return fail("Packing rate cannot be negative");
    if ((input.processingAmount ?? 0) < 0) return fail("Processing amount cannot be negative");
    if (input.manualPackingFee !== undefined && input.manualPackingFee !== null && input.manualPackingFee < 0) {
      return fail("Manual packing fee cannot be negative");
    }
    const lines = input.lines?.length
      ? input.lines
      : [{ packagingTypeId: input.packagingTypeId, bags: input.bagsPacked, packedKg: input.packedKg }];
    for (const line of lines) {
      if (!line.packagingTypeId) return fail("Every packing line needs a packaging type");
      if (!(line.bags >= 0)) return fail("Bags per packing line cannot be negative");
      if (!(line.packedKg >= 0)) return fail("Packed weight per packing line cannot be negative");
    }
    const totalLineBags = lines.reduce((s, l) => s + l.bags, 0);
    if (!(totalLineBags > 0)) return fail("Bags packed must be greater than zero");
    const totalPackedKg = roundWeight(lines.reduce((s, l) => s + l.packedKg, 0));
    if (!(totalPackedKg >= 0)) return fail("Packed weight cannot be negative");
    const supabase = await createClient();
    const gate = await requireWrite(supabase);
    if ("error" in gate) return fail(gate.error);
    const replay = await checkIdempotency(supabase, "packing:create", input.clientToken);
    if (replay) return replay;
    const activeError = await checkProductsActive(supabase, [input.outputProductId, input.sourceProductId]);
    if (activeError) return fail(activeError);
    // Bardana guard, aggregated per packaging type: duplicate lines
    // for one bag type must not each pass against the same balance.
    // Damaged bags are of the header bag type (the legacy single type,
    // or the first line's type for multi-line runs).
    const damaged = input.damagedBags ?? 0;
    const damagedTypeId = input.packagingTypeId;
    const bagsByType = new Map<string, number>();
    for (const line of lines) {
      bagsByType.set(line.packagingTypeId, (bagsByType.get(line.packagingTypeId) ?? 0) + line.bags);
    }
    bagsByType.set(damagedTypeId, (bagsByType.get(damagedTypeId) ?? 0) + damaged);
    const pkgById = new Map<string, { id: string; capacity_kg: number; current_stock: number }>();
    for (const [typeId, needed] of bagsByType) {
      const { data: pkg, error: pError } = await supabase
        .from("packaging_types")
        .select("id, capacity_kg, current_stock")
        .eq("id", typeId)
        .single();
      if (pError) return fail(pError.message);
      pkgById.set(typeId, pkg);
      if (Number(pkg.current_stock) < needed) {
        return fail(
          `Insufficient packaging stock: ${pkg.current_stock} bags of this type available, ${needed} needed`,
        );
      }
    }
    const by = gate.actor.userId;
    const packingNo = await nextDocNumber(supabase, "packing", "PCK");
    const date = input.date ?? new Date().toISOString();
    const rate = input.packingRatePerBag ?? 0;
    const computedCharge = lines.reduce((s, l) => s + packingCharge(l.bags, rate), 0);
    const manualFee = input.manualPackingFee ?? null;
    const headerCharge = manualFee !== null ? manualFee : computedCharge;
    const headerPkg = pkgById.get(input.packagingTypeId);
    for (const [typeId, needed] of bagsByType) {
      const pkg = pkgById.get(typeId);
      if (!pkg) continue;
      const { error: pkgError } = await supabase
        .from("packaging_types")
        .update({ current_stock: Number(pkg.current_stock) - needed })
        .eq("id", typeId);
      if (pkgError) return fail(pkgError.message);
      // See postBatch note: packaging_types is cached by masters.ts.
      await clearMastersCache();
      await bardanaEntry(supabase, {
        date,
        voucherType: "packing",
        voucherId: packingNo,
        voucherNo: packingNo,
        packagingTypeId: typeId,
        godownId: input.godownId ?? null,
        inQty: 0,
        outQty: needed,
        notes: `Packing ${packingNo}: ${needed} bags`,
        userId: by,
      });
    }
    const { data: record, error } = await supabase
      .from("packing_records")
      .insert({
        packing_no: packingNo,
        date,
        job_or_batch_id: null,
        output_product_id: input.outputProductId ?? null,
        packaging_type_id: input.packagingTypeId,
        bags_count: totalLineBags,
        capacity_kg: headerPkg?.capacity_kg ?? 50,
        total_packed_kg: totalPackedKg,
        packing_rate: rate,
        packing_charge: headerCharge,
        damaged_bags: damaged,
        status: "posted",
        party_id: input.partyId ?? null,
        processing_type: input.processingType?.trim() || null,
        source_product_id: input.sourceProductId ?? input.outputProductId ?? null,
        net_weight_kg: input.netWeightKg ?? totalPackedKg,
        processing_amount: input.processingAmount ?? 0,
        notes: input.notes?.trim() || null,
        manual_packing_fee: manualFee,
        created_by: by,
      })
      .select()
      .single();
    if (error) return fail(error.message);
    // Packing lines (best-effort pre-migration: the header row above
    // is the record, lines are its breakdown).
    try {
      await supabase.from("packing_lines").insert(
        lines.map((line, i) => ({
          packing_record_id: record.id,
          line_no: i,
          packaging_type_id: line.packagingTypeId,
          bags: line.bags,
          packed_kg: roundWeight(line.packedKg),
          charge: packingCharge(line.bags, rate),
        })),
      );
    } catch (lineErr) {
      console.error("[packing] packing_lines insert failed:", lineErr);
    }
    // Treatment inputs: RECORD-ONLY. No stock deduction, no ledger
    // row — spec gates inventory impact on client confirmation.
    const treatments = (input.treatmentInputs ?? []).filter((t) => t.materialName?.trim());
    if (treatments.length) {
      try {
        await supabase.from("packing_treatment_inputs").insert(
          treatments.map((t) => ({
            packing_record_id: record.id,
            material_name: t.materialName.trim(),
            qty: t.qty,
            unit: t.unit?.trim() || "kg",
            note: t.note?.trim() || null,
          })),
        );
      } catch (treatErr) {
        console.error("[packing] treatment inputs insert failed:", treatErr);
      }
    }
    await logAudit(supabase, {
      action: "create",
      entityType: "packing_record",
      entityId: record.id,
      voucherNo: packingNo,
      after: { status: "posted", bags: totalLineBags, packed_kg: totalPackedKg, charge: headerCharge },
      userId: by,
      userEmail: gate.actor.email,
    });
    await storeIdempotency(supabase, "packing:create", input.clientToken, "packing", record.id, packingNo, record);
    revalidateProduction();
    return ok(record);
  } catch (e) {
    return fail(errMessage(e));
  }
}

/** Deletes a standalone packing record by reversing it: the bags it
 * consumed (packed + damaged) go back into packaging stock with a
 * bardana ledger row, and the record is marked reversed. Batch-linked
 * packing is removed by deleting its batch instead. */
export async function reversePackingRecord(id: string, reason: string, clientToken?: string): Promise<ActionResult> {
  try {
    if (!id) return fail("id is required");
    if (!reason?.trim()) return fail("A reason is mandatory to delete a packing record");
    const supabase = await createClient();
    const gate = await requireWrite(supabase);
    if ("error" in gate) return fail(gate.error);
    const replay = await checkIdempotency(supabase, "packing:reverse", clientToken);
    if (replay) return replay;
    const { data: record, error } = await supabase.from("packing_records").select("*").eq("id", id).maybeSingle();
    if (error) return fail(error.message);
    if (!record) return fail("Packing record not found");
    if (record.status === "reversed") return ok(record);
    if (record.status !== "posted") return fail(`Only a posted packing record can be deleted (status: ${record.status})`);
    if (record.job_or_batch_id) {
      return fail("This packing belongs to a production batch — delete the batch to reverse its packing and stock together");
    }
    // Bags to restore, per packaging type: packing lines when present,
    // else the header counts. Damaged bags belong to the header type.
    const bagsByType = new Map<string, number>();
    const { data: lines } = await supabase.from("packing_lines").select("*").eq("packing_record_id", id);
    if ((lines ?? []).length) {
      for (const line of lines as { packaging_type_id: string; bags: number }[]) {
        bagsByType.set(line.packaging_type_id, (bagsByType.get(line.packaging_type_id) ?? 0) + (Number(line.bags) || 0));
      }
    } else if (record.packaging_type_id) {
      bagsByType.set(record.packaging_type_id, Number(record.bags_count) || 0);
    }
    if (record.packaging_type_id) {
      bagsByType.set(record.packaging_type_id, (bagsByType.get(record.packaging_type_id) ?? 0) + (Number(record.damaged_bags) || 0));
    }
    const date = new Date().toISOString();
    for (const [typeId, qty] of bagsByType) {
      if (!(qty > 0)) continue;
      const { data: pkg } = await supabase.from("packaging_types").select("id, current_stock").eq("id", typeId).maybeSingle();
      if (!pkg) continue;
      const { error: pkgError } = await supabase
        .from("packaging_types")
        .update({ current_stock: Number(pkg.current_stock) + qty })
        .eq("id", typeId);
      if (pkgError) return fail(pkgError.message);
      await clearMastersCache();
      await bardanaEntry(supabase, {
        date,
        voucherType: "packing_reversal",
        voucherId: record.packing_no ?? id,
        voucherNo: `${record.packing_no ?? "PCK"}-R`,
        packagingTypeId: typeId,
        godownId: null,
        inQty: qty,
        outQty: 0,
        notes: `Packing reversal: ${reason.trim()}`,
        userId: gate.actor.userId,
      });
    }
    const { data: updated, error: uError } = await supabase
      .from("packing_records")
      .update({ status: "reversed" })
      .eq("id", id)
      .eq("status", "posted")
      .select()
      .single();
    if (uError || !updated) return fail("Packing record could not be deleted (concurrent change?)");
    await logAudit(supabase, {
      action: "reverse",
      entityType: "packing_record",
      entityId: id,
      voucherNo: record.packing_no,
      before: { status: "posted" },
      after: { status: "reversed" },
      reason: reason.trim(),
      userId: gate.actor.userId,
      userEmail: gate.actor.email,
    });
    await storeIdempotency(supabase, "packing:reverse", clientToken, "packing", id, record.packing_no ?? "", updated);
    revalidateProduction();
    return ok(updated);
  } catch (e) {
    return fail(errMessage(e));
  }
}

/** Unified init data for /production page — replaces 8 client roundtrips with 1 */
export async function getProductionInitData(): Promise<ActionResult<{
  batches: unknown[];
  godowns: unknown[];
  products: unknown[];
  machines: unknown[];
  recipes: unknown[];
  summary: unknown[];
  packagingTypes: unknown[];
  parties: unknown[];
}>> {
  try {
    const [b, g, pr, m, r, sm, pk, pa] = await Promise.all([
      listBatches(),
      listGodowns(),
      listProducts(),
      listMachines(),
      listRecipes(true),
      getStockSummary(),
      listPackagingTypes(),
      listParties(),
    ]);
    return ok({
      batches: (Array.isArray(b.data) ? b.data : []) as any[],
      godowns: (Array.isArray(g.data) ? g.data : []) as any[],
      products: (Array.isArray(pr.data) ? pr.data : []) as any[],
      machines: (Array.isArray(m.data) ? m.data : []) as any[],
      recipes: (Array.isArray(r.data) ? r.data : []) as any[],
      summary: (Array.isArray(sm.data) ? sm.data : []) as any[],
      packagingTypes: (Array.isArray(pk.data) ? pk.data : []) as any[],
      parties: (Array.isArray(pa.data) ? pa.data : []) as any[],
    });
  } catch (e) {
    return fail(errMessage(e));
  }
}

/** Unified init data for /packing page — replaces 7 client roundtrips with 1 */
export async function getPackingInitData(): Promise<ActionResult<{
  packaging: unknown[];
  products: unknown[];
  bardanaEntries: unknown[];
  records: unknown[];
  parties: unknown[];
  processingTypes: string[];
  batches: unknown[];
}>> {
  try {
    const [pk, pr, ba, rec, pa, pt, bt] = await Promise.all([
      listPackagingTypes(),
      listProducts(),
      getBardanaLedger({}),
      listPackingRecords(),
      listParties(),
      listProcessingTypes(),
      listBatches(),
    ]);
    const entries = ba.success ? ((ba.data as any)?.entries ?? []) : [];
    const pTypes = pt.success && Array.isArray(pt.data) ? (pt.data as any[]).map((t) => t.name).filter(Boolean) : [];
    return ok({
      packaging: (Array.isArray(pk.data) ? pk.data : []) as any[],
      products: (Array.isArray(pr.data) ? pr.data : []) as any[],
      bardanaEntries: entries,
      records: (Array.isArray(rec.data) ? rec.data : []) as any[],
      parties: (Array.isArray(pa.data) ? pa.data : []) as any[],
      processingTypes: pTypes,
      batches: (Array.isArray(bt.data) ? bt.data : []) as any[],
    });
  } catch (e) {
    return fail(errMessage(e));
  }
}

// ---------------- Recipe retire / delete / reactivate ----------------
/** Retire a recipe version: it stops being offered for new batches;
 * batches that ran it keep their recipe_id + version. Edit is
 * createRecipeVersion (new active version, old retired). */
export async function retireRecipe(id: string, reason?: string): Promise<ActionResult> {
  try {
    if (!id) return fail("id is required");
    const supabase = await createClient();
    const gate = await requireWrite(supabase);
    if ("error" in gate) return fail(gate.error);
    const { data: before } = await supabase.from("recipes").select("*").eq("id", id).maybeSingle();
    if (!before) return fail("Recipe not found");
    if (before.status === "retired") return ok(before);
    const { data, error } = await supabase
      .from("recipes").update({ status: "retired" }).eq("id", id).eq("status", "active").select().single();
    if (error) return fail(error.message);
    await logAudit(supabase, {
      action: "deactivate", entityType: "recipes", entityId: id, voucherNo: before.code,
      before: { status: "active", version: before.version }, after: { status: "retired" },
      reason: reason?.trim() || null, userId: gate.actor.userId, userEmail: gate.actor.email,
    });
    revalidateProduction();
    return ok(data);
  } catch (e) {
    return fail(errMessage(e));
  }
}

/** Bring a retired version back, only when its code has no other
 * active version (the single-active rule createRecipe enforces). */
export async function reactivateRecipe(id: string): Promise<ActionResult> {
  try {
    if (!id) return fail("id is required");
    const supabase = await createClient();
    const gate = await requireWrite(supabase);
    if ("error" in gate) return fail(gate.error);
    const { data: before } = await supabase.from("recipes").select("*").eq("id", id).maybeSingle();
    if (!before) return fail("Recipe not found");
    if (before.status === "active") return ok(before);
    const { data: active } = await supabase
      .from("recipes").select("id, version").eq("code", before.code).eq("status", "active").limit(1);
    if (active?.length) {
      return fail(`Recipe ${before.code} already has an active version (v${active[0].version}) — retire it first, or edit the recipe to create a new version.`);
    }
    const { data, error } = await supabase
      .from("recipes").update({ status: "active" }).eq("id", id).eq("status", "retired").select().single();
    if (error) return fail(error.message);
    await logAudit(supabase, {
      action: "reactivate", entityType: "recipes", entityId: id, voucherNo: before.code,
      before: { status: "retired", version: before.version }, after: { status: "active" },
      userId: gate.actor.userId, userEmail: gate.actor.email,
    });
    revalidateProduction();
    return ok(data);
  } catch (e) {
    return fail(errMessage(e));
  }
}

/** Guarded hard delete of one recipe version: blocked while any
 * production batch ran it (history must keep its recipe). Its
 * recipe_items go with it (they exist only for this version).
 * Deleting the active version leaves the code with no active
 * version until another is reactivated or created. */
export async function deleteRecipe(id: string, reason?: string): Promise<ActionResult> {
  try {
    if (!id) return fail("id is required");
    const supabase = await createClient();
    const gate = await requireWrite(supabase);
    if ("error" in gate) return fail(gate.error);
    const { data: before } = await supabase.from("recipes").select("*").eq("id", id).maybeSingle();
    if (!before) return fail("Recipe not found");
    const { count, error: cError } = await supabase
      .from("production_batches").select("id", { count: "exact", head: true }).eq("recipe_id", id);
    if (cError && !["42P01", "42703", "PGRST204", "PGRST205"].includes((cError as { code?: string }).code ?? "")) {
      return fail(`Could not check production batches before deleting: ${cError.message}`);
    }
    if ((count ?? 0) > 0) {
      return fail(`Cannot delete recipe ${before.code} v${before.version} — ${count} production batch(es) ran it. Retire it instead so history keeps its recipe. Nothing was deleted.`);
    }
    const { data: items, error: iError } = await supabase
      .from("recipe_items").delete().eq("recipe_id", id).select("id");
    if (iError) return fail(`Could not delete the recipe items: ${iError.message}. Nothing was deleted.`);
    const { data: deleted, error: dError } = await supabase
      .from("recipes").delete().eq("id", id).select("id");
    if (dError || !deleted || deleted.length !== 1) {
      return fail(
        `Could not delete recipe ${before.code} v${before.version} — the database refused the delete (missing delete permission). Its ${(items ?? []).length} item(s) were already removed; retry after the permission is added.`,
      );
    }
    await logAudit(supabase, {
      action: "delete", entityType: "recipes", entityId: id, voucherNo: before.code,
      before: { code: before.code, version: before.version, status: before.status },
      after: { deleted: true, items: (items ?? []).length },
      reason: reason?.trim() || null, userId: gate.actor.userId, userEmail: gate.actor.email,
    });
    revalidateProduction();
    return ok({ id, code: before.code, version: before.version });
  } catch (e) {
    return fail(errMessage(e));
  }
}

// ---------------- Edit posted batch / packing (reverse + corrected repost) ----------------
type BatchEditInput = {
  recipeId?: string; machineId: string; godownId: string; plannedSizeKg: number;
  date?: string; notes?: string; isCustomerOwned?: boolean; ownerPartyId?: string;
  customerId?: string | null; orderRef?: string | null; operatorName?: string | null;
  varianceReason?: string | null;
  inputs: { productId: string; actualQtyKg: number; plannedQtyKg?: number; partyId?: string }[];
  outputProductId: string; actualOutputKg: number;
  byproductProductId?: string; byproductKg?: number; wasteKg?: number;
  packagingTypeId?: string; bagsConsumed?: number; packingRatePerBag?: number; damagedBags?: number;
};

function batchInputFromRow(batch: Record<string, any>): BatchEditInput {
  const inputs = (batch.production_batch_inputs ?? []) as any[];
  const outputs = (batch.production_batch_outputs ?? []) as any[];
  const finished = outputs.find((o) => o.output_type === "finished");
  const byproduct = outputs.find((o) => o.output_type === "byproduct");
  return {
    recipeId: batch.recipe_id ?? undefined,
    machineId: batch.machine_id, godownId: batch.godown_id,
    plannedSizeKg: Number(batch.planned_size_kg) || Number(batch.actual_input_kg) || 0,
    date: batch.date, notes: batch.notes ?? undefined,
    isCustomerOwned: !!batch.is_customer_owned, ownerPartyId: batch.owner_party_id ?? undefined,
    customerId: batch.customer_id ?? null, orderRef: batch.order_ref ?? null,
    operatorName: batch.operator_name ?? null, varianceReason: batch.variance_reason ?? null,
    inputs: inputs.map((i) => ({
      productId: i.product_id, actualQtyKg: Number(i.actual_qty_kg) || 0,
      plannedQtyKg: Number(i.planned_qty_kg) || 0, partyId: i.party_id ?? undefined,
    })),
    outputProductId: finished?.product_id ?? batch.output_product_id,
    actualOutputKg: finished ? Number(finished.qty_kg) || 0 : Number(batch.actual_output_kg) || 0,
    byproductProductId: byproduct?.product_id ?? batch.byproduct_product_id ?? undefined,
    byproductKg: byproduct ? Number(byproduct.qty_kg) || 0 : Number(batch.byproduct_kg) || 0,
    wasteKg: Number(batch.waste_kg) || 0,
    packagingTypeId: batch.packaging_type_id ?? undefined,
    bagsConsumed: Number(batch.bags_consumed) || 0,
    packingRatePerBag: Number(batch.packing_rate_per_bag) || 0,
    damagedBags: Number(batch.damaged_bags) || 0,
  };
}

/**
 * Edit a batch. Draft: rewritten in place. Posted: original reversed
 * (inputs restored, outputs + bardana taken back), corrected batch
 * created and posted — every stock/bardana effect reversed and
 * re-posted. Pre-flight before reversing: outputs still on hand,
 * corrected inputs available after the reversal restores the old
 * ones, bardana available after restoration, variance gate satisfied.
 * On corrected-post failure the original is re-posted as a fresh
 * batch (rollback) and the error says so.
 */
export async function editBatch(id: string, input: BatchEditInput, clientToken?: string): Promise<ActionResult> {
  try {
    if (!id) return fail("id is required");
    const supabase = await createClient();
    const gate = await requireWrite(supabase);
    if ("error" in gate) return fail(gate.error);
    const replay = await checkIdempotency(supabase, "batch:edit", clientToken);
    if (replay) return replay;
    const { data: original, error } = await supabase
      .from("production_batches")
      .select("*, production_batch_inputs(*), production_batch_outputs(*)")
      .eq("id", id).maybeSingle();
    if (error) return fail(error.message);
    if (!original) return fail("Batch not found");
    if (original.status === "draft") {
      const updated = await updateBatchDraft(id, input);
      if (!updated.success) return updated;
      await storeIdempotency(supabase, "batch:edit", clientToken, "batch", id, original.batch_no, updated.data);
      return updated;
    }
    if (original.status !== "posted") {
      return fail(`Only a draft or posted batch can be edited (status: ${original.status})`);
    }
    // Mass balance + variance gate on the corrected values, up front.
    const balanceError = validateMassBalance({
      inputKg: input.inputs.reduce((s, i) => s + i.actualQtyKg, 0),
      outputKg: input.actualOutputKg, byproductKg: input.byproductKg ?? 0, wasteKg: input.wasteKg ?? 0,
    });
    if (balanceError) return fail(`Cannot edit batch ${original.batch_no}: ${balanceError}. Nothing was changed.`);
    const tolerance = await getVarianceTolerancePct(supabase);
    const variances = input.inputs.map((i) => ({ ...variance(i.actualQtyKg, i.plannedQtyKg ?? 0) }));
    if (varianceExceedsTolerance(variances, tolerance) && !(input.varianceReason ?? "").trim()) {
      return fail(`Cannot edit batch ${original.batch_no}: an input variance exceeds the configured tolerance of ${tolerance}% — record a variance reason and save again. Nothing was changed.`);
    }
    // Net stock effect of reversing the original, per pool:
    // +old inputs (their pools), -old outputs (owner pool).
    const oldOwner: string | null = original.is_customer_owned ? original.owner_party_id ?? null : null;
    const reversalNet = new Map<string, { godownId: string; productId: string; partyId: string | null; delta: number }>();
    const addNet = (productId: string, partyId: string | null, delta: number) => {
      const key = `${original.godown_id}|${productId}|${partyId ?? ""}`;
      const cur = reversalNet.get(key);
      reversalNet.set(key, { godownId: original.godown_id, productId, partyId, delta: roundWeight((cur?.delta ?? 0) + delta) });
    };
    for (const i of (original.production_batch_inputs ?? []) as any[]) {
      addNet(i.product_id, i.party_id ?? null, Number(i.actual_qty_kg) || 0);
    }
    for (const o of (original.production_batch_outputs ?? []) as any[]) {
      addNet(o.product_id, oldOwner, -(Number(o.qty_kg) || 0));
    }
    // Outputs must still be on hand to take back (reverseBatch rule),
    // and corrected inputs must fit the post-reversal balances.
    for (const pool of reversalNet.values()) {
      if (pool.delta >= 0) continue;
      const available = await stockBalance(supabase, pool.godownId, pool.productId, pool.partyId);
      if (available < -pool.delta) {
        return fail(`Cannot edit batch ${original.batch_no}: output product ${pool.productId} has only ${available} kg on hand, reversing needs ${-pool.delta} kg. Nothing was changed.`);
      }
    }
    for (const need of aggregateQuantities(
      input.inputs.map((i) => ({
        productId: i.productId,
        partyId: i.partyId ?? (input.isCustomerOwned ? input.ownerPartyId ?? null : null),
        qtyKg: i.actualQtyKg,
      })),
    )) {
      let available = await stockBalance(supabase, input.godownId, need.productId, need.partyId);
      const net = reversalNet.get(`${input.godownId}|${need.productId}|${need.partyId ?? ""}`);
      if (net) available = roundWeight(available + net.delta);
      if (available < roundWeight(need.qtyKg)) {
        return fail(`Cannot edit batch ${original.batch_no}: product ${need.productId} would have ${available} kg after reversing the original, corrected batch needs ${need.qtyKg} kg. Nothing was changed.`);
      }
    }
    // Bardana: corrected bags must fit after the original's restore.
    const newBags = Number(input.bagsConsumed ?? 0) + Number(input.damagedBags ?? 0);
    if (input.packagingTypeId && newBags > 0) {
      const { data: pkg } = await supabase
        .from("packaging_types").select("current_stock").eq("id", input.packagingTypeId).maybeSingle();
      let available = Number(pkg?.current_stock ?? 0);
      if (original.packaging_type_id === input.packagingTypeId) {
        available += Number(original.bags_consumed ?? 0) + Number(original.damaged_bags ?? 0);
      }
      if (available < newBags) {
        return fail(`Cannot edit batch ${original.batch_no}: ${available} bags available after restoring the original, corrected batch needs ${newBags}. Nothing was changed.`);
      }
    }
    const token = clientToken ?? `batch-edit-${id}-${Date.now()}`;
    const reversed = await reverseBatch(id, `Edit of ${original.batch_no}: corrected entry follows`, `${token}:reverse`);
    if (!reversed.success) return fail(reversed.error ?? "Could not reverse the original batch. Nothing was changed.");
    const rollback = async (why: string): Promise<ActionResult> => {
      const clone = await createBatchDraft({ ...batchInputFromRow(original), clientToken: `${token}:rollback-create` });
      if (clone.success && (clone.data as { id?: string })?.id) {
        const reposted = await postBatch((clone.data as { id: string }).id, `${token}:rollback-post`, original.variance_reason ?? undefined);
        if (reposted.success) {
          return fail(`${why} The original batch was restored as ${(reposted.data as { batch_no?: string })?.batch_no ?? "a new batch"} — stock is back as it was.`);
        }
      }
      return fail(`${why} The original ${original.batch_no} is reversed and could not be restored automatically — re-enter it from the batch list.`);
    };
    const created = await createBatchDraft({ ...input, clientToken: `${token}:create` });
    if (!created.success || !(created.data as { id?: string })?.id) {
      return rollback(`Could not create the corrected batch: ${created.error ?? "unknown error"}.`);
    }
    const newId = (created.data as { id: string }).id;
    const posted = await postBatch(newId, `${token}:post`, input.varianceReason ?? undefined);
    if (!posted.success) {
      const draftNo = (created.data as { batch_no?: string }).batch_no ?? newId;
      const result = await rollback(`Could not post the corrected batch ${draftNo}: ${posted.error ?? "unknown error"}.`);
      return fail(`${result.error} The corrected draft ${draftNo} is kept in the list.`);
    }
    await logAudit(supabase, {
      action: "update", entityType: "production_batch", entityId: id, voucherNo: original.batch_no,
      before: { status: "posted" },
      after: { status: "reversed", corrected_batch_id: newId },
      reason: `Edit of ${original.batch_no}`,
      userId: gate.actor.userId, userEmail: gate.actor.email,
    });
    await storeIdempotency(supabase, "batch:edit", clientToken, "batch", newId, (posted.data as { batch_no?: string })?.batch_no ?? "", posted.data);
    revalidateProduction();
    return ok(posted.data);
  } catch (e) {
    return fail(errMessage(e));
  }
}

type PackingEditInput = Parameters<typeof createPackingRecord>[0];

/**
 * Edit a standalone packing record: original reversed (bardana
 * restored), corrected record created (bardana re-consumed). Batch-
 * linked packing is edited through its batch. Same pre-flight +
 * rollback contract as editBatch.
 */
export async function editPackingRecord(id: string, input: PackingEditInput, clientToken?: string): Promise<ActionResult> {
  try {
    if (!id) return fail("id is required");
    const supabase = await createClient();
    const gate = await requireWrite(supabase);
    if ("error" in gate) return fail(gate.error);
    const replay = await checkIdempotency(supabase, "packing:edit", clientToken);
    if (replay) return replay;
    const { data: original, error } = await supabase.from("packing_records").select("*").eq("id", id).maybeSingle();
    if (error) return fail(error.message);
    if (!original) return fail("Packing record not found");
    if (original.job_or_batch_id) {
      return fail("This packing belongs to a production batch — edit the batch to change its packing and stock together");
    }
    if (original.status !== "posted") {
      return fail(`Only a posted packing record can be edited (status: ${original.status})`);
    }
    const { data: billed } = await supabase
      .from("customer_invoices").select("invoice_no")
      .eq("source_type", "packing").eq("source_id", id).eq("status", "posted").limit(1);
    if (billed?.length) {
      return fail(`Cannot edit packing ${original.packing_no ?? id}: invoice ${billed[0].invoice_no} already bills it — delete that invoice first, then edit. Nothing was changed.`);
    }
    const { data: oldLines } = await supabase.from("packing_lines").select("*").eq("packing_record_id", id);
    const { data: oldTreatments } = await supabase.from("packing_treatment_inputs").select("*").eq("packing_record_id", id);
    // Bardana the reversal restores, per type (lines + damaged on header type).
    const restored = new Map<string, number>();
    if ((oldLines ?? []).length) {
      for (const l of oldLines as any[]) restored.set(l.packaging_type_id, (restored.get(l.packaging_type_id) ?? 0) + (Number(l.bags) || 0));
    } else if (original.packaging_type_id) {
      restored.set(original.packaging_type_id, Number(original.bags_count) || 0);
    }
    if (original.packaging_type_id) {
      restored.set(original.packaging_type_id, (restored.get(original.packaging_type_id) ?? 0) + (Number(original.damaged_bags) || 0));
    }
    // Bardana the corrected record needs, per type.
    const newLines = input.lines?.length
      ? input.lines
      : [{ packagingTypeId: input.packagingTypeId, bags: input.bagsPacked, packedKg: input.packedKg }];
    const needed = new Map<string, number>();
    for (const l of newLines) needed.set(l.packagingTypeId, (needed.get(l.packagingTypeId) ?? 0) + l.bags);
    needed.set(input.packagingTypeId, (needed.get(input.packagingTypeId) ?? 0) + (input.damagedBags ?? 0));
    for (const [typeId, qty] of needed) {
      if (!(qty > 0)) continue;
      const { data: pkg } = await supabase.from("packaging_types").select("current_stock").eq("id", typeId).maybeSingle();
      const available = Number(pkg?.current_stock ?? 0) + (restored.get(typeId) ?? 0);
      if (available < qty) {
        return fail(`Cannot edit packing ${original.packing_no ?? id}: ${available} bags of this type available after restoring the original, corrected entry needs ${qty}. Nothing was changed.`);
      }
    }
    const token = clientToken ?? `packing-edit-${id}-${Date.now()}`;
    const reversed = await reversePackingRecord(id, `Edit of ${original.packing_no ?? id}: corrected entry follows`, `${token}:reverse`);
    if (!reversed.success) return fail(reversed.error ?? "Could not reverse the original packing record. Nothing was changed.");
    const rollback = async (why: string): Promise<ActionResult> => {
      const clone = await createPackingRecord({
        packagingTypeId: original.packaging_type_id,
        outputProductId: original.output_product_id ?? undefined,
        bagsPacked: Number(original.bags_count) || 0,
        damagedBags: Number(original.damaged_bags) || 0,
        packingRatePerBag: Number(original.packing_rate) || 0,
        packedKg: Number(original.total_packed_kg) || 0,
        lines: (oldLines ?? []).length
          ? (oldLines as any[]).map((l) => ({ packagingTypeId: l.packaging_type_id, bags: Number(l.bags) || 0, packedKg: Number(l.packed_kg) || 0 }))
          : undefined,
        partyId: original.party_id ?? undefined,
        processingType: original.processing_type ?? undefined,
        sourceProductId: original.source_product_id ?? undefined,
        netWeightKg: original.net_weight_kg ?? undefined,
        processingAmount: Number(original.processing_amount) || 0,
        manualPackingFee: original.manual_packing_fee ?? undefined,
        notes: original.notes ?? undefined,
        treatmentInputs: (oldTreatments ?? []).map((t: any) => ({
          materialName: t.material_name, qty: Number(t.qty) || 0, unit: t.unit ?? "kg", note: t.note ?? undefined,
        })),
        clientToken: `${token}:rollback-create`,
      });
      if (clone.success) {
        return fail(`${why} The original packing was restored as ${(clone.data as { packing_no?: string })?.packing_no ?? "a new record"} — bardana stock is back as it was.`);
      }
      return fail(`${why} The original ${original.packing_no ?? id} is reversed and could not be restored automatically — re-enter it from the packing list.`);
    };
    const created = await createPackingRecord({ ...input, clientToken: `${token}:create` });
    if (!created.success) {
      return rollback(`Could not create the corrected packing record: ${created.error ?? "unknown error"}.`);
    }
    await logAudit(supabase, {
      action: "update", entityType: "packing_record", entityId: id, voucherNo: original.packing_no,
      before: { status: "posted" },
      after: { status: "reversed", corrected_packing_id: (created.data as { id?: string })?.id ?? null },
      reason: `Edit of ${original.packing_no ?? id}`,
      userId: gate.actor.userId, userEmail: gate.actor.email,
    });
    await storeIdempotency(supabase, "packing:edit", clientToken, "packing", (created.data as { id?: string })?.id ?? id, (created.data as { packing_no?: string })?.packing_no ?? "", created.data);
    revalidateProduction();
    return ok(created.data);
  } catch (e) {
    return fail(errMessage(e));
  }
}
