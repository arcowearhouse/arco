"use server";

import { revalidatePath } from "next/cache";
import { createClient } from "@/lib/supabase/server";
import { requireRole, requireSignedIn, type Actor } from "./auth";
import { STOCK_WRITE } from "./auth-helpers";
import { logAudit } from "@/lib/audit";
import { roundWeight, stockBalanceFromRows } from "@/lib/calc";
import { callAtomicStockTransition } from "@/lib/atomic";
import { fifoAgeing } from "@/lib/stock-helpers";

/**
 * Inventory server actions: ledger-derived stock summary, transfers and
 * adjustments.
 *
 * Single-ledger rule: stock balances are COMPUTED from stock_ledger rows
 * (getStockSummary aggregates them). Nothing here writes a balance total
 * directly — every movement is a ledger row, and every ledger row carries
 * voucher_type / voucher_no / voucher_id + created_by + timestamp.
 *
 * Transfers move stock between godowns without changing total enterprise
 * stock (same quantity out of one godown, into the other, same product
 * and same owner party). A product transformation is NOT a transfer —
 * that is a production batch (see production.ts).
 *
 * Adjustments require reason + approver + before/after quantities, and
 * the "before" quantity is verified against the live ledger balance both
 * at creation and at posting; a mismatch fails instead of silently
 * overwriting history.
 */

type Db = Awaited<ReturnType<typeof createClient>>;
type ActionResult = { success: boolean; data?: unknown; error?: string };

function ok(data: unknown): ActionResult {
  return { success: true, data };
}
function fail(error: string): ActionResult {
  return { success: false, error };
}
function errMessage(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}
function revalidateInventory(): void {
  revalidatePath("/inventory");
  revalidatePath("/dashboard");
}

async function requireWrite(
  db: Db,
): Promise<{ actor: Actor } | { error: string }> {
  const gate = await requireRole(db, STOCK_WRITE);
  if (!gate.ok) return { error: gate.error };
  return { actor: gate.actor };
}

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
  supabase: Db, scope: string, clientToken: string | undefined,
  voucherType: string, voucherId: string, voucherNo: string, result: unknown,
): Promise<void> {
  if (!clientToken) return;
  await supabase.from("idempotency_keys").upsert(
    { client_token: clientToken, scope, voucher_type: voucherType, voucher_id: voucherId, voucher_no: voucherNo, result },
    { onConflict: "client_token,scope" },
  );
}

async function stockBalance(
  supabase: Db,
  godownId: string,
  productId: string,
  partyId: string | null,
): Promise<number> {
  // DB-side aggregate first (supabase/migration-stock-summary-rpc.sql);
  // falls back to the ledger scan when the RPC was never applied.
  const rpc = await supabase.rpc("stock_summary");
  if (!rpc.error && Array.isArray(rpc.data)) {
    const row = (rpc.data as { godown_id: string; product_id: string; party_id: string | null; balance_kg: number }[]).find(
      (r) => r.godown_id === godownId && r.product_id === productId && (r.party_id ?? null) === partyId,
    );
    return roundWeight(Number(row?.balance_kg) || 0);
  }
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

/** Opening stock (kind "stock") for one pool; a query error degrades to 0 (stricter guard). */
async function openingBalance(
  supabase: Db,
  godownId: string,
  productId: string,
  partyId: string | null,
): Promise<number> {
  let query = supabase
    .from("opening_balances")
    .select("quantity")
    .eq("balance_kind", "stock")
    .eq("godown_id", godownId)
    .eq("product_id", productId);
  if (partyId) query = query.eq("party_id", partyId);
  else query = query.is("party_id", null);
  const { data, error } = await query;
  if (error) return 0;
  return roundWeight((data ?? []).reduce((s, r: { quantity: number }) => s + (Number(r.quantity) || 0), 0));
}

/** Physical availability for guards: ledger balance + opening stock. */
async function physicalBalance(
  supabase: Db,
  godownId: string,
  productId: string,
  partyId: string | null,
): Promise<number> {
  return roundWeight(
    (await stockBalance(supabase, godownId, productId, partyId)) +
      (await openingBalance(supabase, godownId, productId, partyId)),
  );
}

/** Merge opening_balances rows of kind "stock" into a summary key map. */
async function applyOpeningBalances(
  supabase: Db,
  byKey: Map<string, { godown_id: string; product_id: string; party_id: string | null; balance: number }>,
): Promise<void> {
  // Existing write shape (finance.ts createOpeningBalance): balance_kind,
  // godown_id, product_id, party_id, quantity. Read shape unchanged.
  // A query error degrades to no openings (previous behaviour) rather
  // than failing the whole summary.
  const { data, error } = await supabase
    .from("opening_balances")
    .select("godown_id, product_id, party_id, quantity")
    .eq("balance_kind", "stock");
  if (error) return;
  for (const row of (data ?? []) as {
    godown_id: string;
    product_id: string;
    party_id: string | null;
    quantity: number;
  }[]) {
    if (!row.godown_id || !row.product_id) continue;
    const key = `${row.godown_id}|${row.product_id}|${row.party_id ?? ""}`;
    const entry = byKey.get(key) ?? {
      godown_id: row.godown_id,
      product_id: row.product_id,
      party_id: row.party_id,
      balance: 0,
    };
    entry.balance = roundWeight(entry.balance + (Number(row.quantity) || 0));
    byKey.set(key, entry);
  }
}

// ---------------- Reads ----------------
/** Balances computed from stock_ledger rows, grouped by godown x product x owner party. */
export async function getStockSummary(): Promise<ActionResult> {
  try {
    const supabase = await createClient();
    const gate = await requireSignedIn(supabase);
    if (!gate.ok) return fail(gate.error);
    // Prefer the DB-side aggregate (supabase/migration-stock-summary-rpc.sql):
    // one grouped sum instead of shipping the whole ledger to aggregate here.
    // The RPC is result-identical to the JS path below because every ledger
    // writer rounds quantities to 2dp on write, so a final 2dp rounding of
    // the exact decimal sum equals the old per-row rounded accumulation.
    // If the migration was never applied, the RPC errors and we fall back
    // to the JS aggregation — the app keeps working either way.
    const [rpc, godowns, products, parties] = await Promise.all([
      supabase.rpc("stock_summary"),
      supabase.from("godowns").select("id, name"),
      supabase.from("products").select("id, name, min_stock, category"),
      supabase.from("parties").select("id, name"),
    ]);
    const godownName = new Map((godowns.data ?? []).map((g: { id: string; name: string }) => [g.id, g.name]));
    const productInfo = new Map(
      (products.data ?? []).map((p: { id: string; name: string; min_stock: number; category?: string }) => [p.id, p]),
    );
    const partyName = new Map((parties.data ?? []).map((p: { id: string; name: string }) => [p.id, p.name]));
    const byKey = new Map<
      string,
      { godown_id: string; product_id: string; party_id: string | null; balance: number }
    >();
    if (!rpc.error && Array.isArray(rpc.data)) {
      for (const row of rpc.data as {
        godown_id: string;
        product_id: string;
        party_id: string | null;
        balance_kg: number;
      }[]) {
        byKey.set(`${row.godown_id}|${row.product_id}|${row.party_id ?? ""}`, {
          godown_id: row.godown_id,
          product_id: row.product_id,
          party_id: row.party_id,
          balance: roundWeight(Number(row.balance_kg) || 0),
        });
      }
    } else {
      // Last-resort fallback only: the whole ledger ships to JS to
      // aggregate. Figures are unchanged, but this is the slow path —
      // the warning makes the missing live migration visible in logs
      // instead of failing silently fast. Apply
      // supabase/migration-stock-summary-rpc.sql at go-live to stop it.
      console.warn(
        "[arco] stock_summary RPC unavailable in getStockSummary, falling back to full stock_ledger fetch:",
        rpc.error?.message ?? "unknown RPC error",
      );
      const ledger = await supabase
        .from("stock_ledger")
        .select("godown_id, product_id, party_id, inward_qty, outward_qty");
      if (ledger.error) return fail(ledger.error.message);
      for (const row of (ledger.data ?? []) as {
        godown_id: string;
        product_id: string;
        party_id: string | null;
        inward_qty: number;
        outward_qty: number;
      }[]) {
        const key = `${row.godown_id}|${row.product_id}|${row.party_id ?? ""}`;
        const entry = byKey.get(key) ?? {
          godown_id: row.godown_id,
          product_id: row.product_id,
          party_id: row.party_id,
          balance: 0,
        };
        entry.balance = roundWeight(entry.balance + row.inward_qty - row.outward_qty);
        byKey.set(key, entry);
      }
    }
    // Migration openings reach stock here, on both paths: rows of kind
    // "stock" add their quantity to their (godown, product, owner) pool.
    // Note for live verification: if an opening is ALSO posted as ledger
    // rows, it would double-count — the migration flow must write it in
    // exactly one place (see final report).
    await applyOpeningBalances(supabase, byKey);
    const summary = [...byKey.values()].map((e) => {
      const minStock = productInfo.get(e.product_id)?.min_stock ?? 0;
      return {
        godown_id: e.godown_id,
        godown_name: godownName.get(e.godown_id) ?? e.godown_id,
        product_id: e.product_id,
        product_name: productInfo.get(e.product_id)?.name ?? e.product_id,
        // Category is resolved server-side here (the page used to join
        // it client-side from the masters list).
        product_category: productInfo.get(e.product_id)?.category ?? null,
        // null party = company-owned stock with no recorded owner; a
        // party_id = stock held for / owned by that party.
        party_id: e.party_id,
        party_name: e.party_id ? (partyName.get(e.party_id) ?? e.party_id) : null,
        balance_kg: e.balance,
        unit: "kg",
        min_stock_kg: minStock,
        below_min_stock: e.balance < minStock,
      };
    });
    return ok(summary);
  } catch (e) {
    return fail(errMessage(e));
  }
}

/** Unified fast loader for the stock page: fetches summary, godowns, products, and parties in one round trip. */
export async function getInventoryInitData(): Promise<ActionResult> {
  try {
    const supabase = await createClient();
    const gate = await requireSignedIn(supabase);
    if (!gate.ok) return fail(gate.error);

    const [rpc, godowns, products, parties] = await Promise.all([
      supabase.rpc("stock_summary"),
      supabase.from("godowns").select("*").eq("is_active", true).order("code"),
      supabase.from("products").select("*").eq("is_active", true).order("code"),
      supabase.from("parties").select("*").eq("is_active", true).order("code"),
    ]);

    const godownName = new Map((godowns.data ?? []).map((g: { id: string; name: string }) => [g.id, g.name]));
    const productInfo = new Map(
      (products.data ?? []).map((p: { id: string; name: string; min_stock: number; category?: string }) => [p.id, p]),
    );
    const partyName = new Map((parties.data ?? []).map((p: { id: string; name: string }) => [p.id, p.name]));
    const byKey = new Map<
      string,
      { godown_id: string; product_id: string; party_id: string | null; balance: number }
    >();
    if (!rpc.error && Array.isArray(rpc.data)) {
      for (const row of rpc.data as {
        godown_id: string;
        product_id: string;
        party_id: string | null;
        balance_kg: number;
      }[]) {
        byKey.set(`${row.godown_id}|${row.product_id}|${row.party_id ?? ""}`, {
          godown_id: row.godown_id,
          product_id: row.product_id,
          party_id: row.party_id,
          balance: roundWeight(Number(row.balance_kg) || 0),
        });
      }
    } else {
      // Last-resort fallback only — same warning as getStockSummary:
      // figures unchanged, but the full-ledger fetch is the slow path.
      // Apply supabase/migration-stock-summary-rpc.sql at go-live.
      console.warn(
        "[arco] stock_summary RPC unavailable in getInventoryInitData, falling back to full stock_ledger fetch:",
        rpc.error?.message ?? "unknown RPC error",
      );
      const ledger = await supabase
        .from("stock_ledger")
        .select("godown_id, product_id, party_id, inward_qty, outward_qty");
      if (ledger.error) return fail(ledger.error.message);
      for (const row of (ledger.data ?? []) as {
        godown_id: string;
        product_id: string;
        party_id: string | null;
        inward_qty: number;
        outward_qty: number;
      }[]) {
        const key = `${row.godown_id}|${row.product_id}|${row.party_id ?? ""}`;
        const entry = byKey.get(key) ?? {
          godown_id: row.godown_id,
          product_id: row.product_id,
          party_id: row.party_id,
          balance: 0,
        };
        entry.balance = roundWeight(entry.balance + row.inward_qty - row.outward_qty);
        byKey.set(key, entry);
      }
    }
    await applyOpeningBalances(supabase, byKey);
    const summary = [...byKey.values()].map((e) => {
      const minStock = productInfo.get(e.product_id)?.min_stock ?? 0;
      return {
        godown_id: e.godown_id,
        godown_name: godownName.get(e.godown_id) ?? e.godown_id,
        product_id: e.product_id,
        product_name: productInfo.get(e.product_id)?.name ?? e.product_id,
        product_category: productInfo.get(e.product_id)?.category ?? null,
        party_id: e.party_id,
        party_name: e.party_id ? (partyName.get(e.party_id) ?? e.party_id) : null,
        balance_kg: e.balance,
        unit: "kg",
        min_stock_kg: minStock,
        below_min_stock: e.balance < minStock,
      };
    });
    return ok({
      summary,
      godowns: godowns.data ?? [],
      products: products.data ?? [],
      parties: parties.data ?? [],
    });
  } catch (e) {
    return fail(errMessage(e));
  }
}

export async function getStockLedger(filters?: {
  godownId?: string;
  productId?: string;
  partyId?: string;
  voucherNo?: string;
  /** Optional lot number filter (lot traceability). */
  lotNumber?: string;
  from?: string;
  to?: string;
  limit?: number;
  /** 1-based page; pageSize defaults to 50. */
  page?: number;
  pageSize?: number;
}): Promise<ActionResult> {
  try {
    const supabase = await createClient();
    const gate = await requireSignedIn(supabase);
    if (!gate.ok) return fail(gate.error);
    const pageSize = Math.min(Math.max(filters?.pageSize ?? 50, 1), 200);
    const page = Math.max(filters?.page ?? 1, 1);
    const fromRow = (page - 1) * pageSize;
    const toRow = fromRow + pageSize - 1;
    // The `to` bound is end-of-day, not midnight: a plain YYYY-MM-DD
    // compares as midnight, which silently dropped the whole `to` day.
    // Using an exclusive next-day bound includes every row dated `to`.
    const toExclusive = filters?.to
      ? (() => {
          const d = new Date(`${filters.to}T00:00:00Z`);
          if (Number.isNaN(d.getTime())) return undefined;
          d.setUTCDate(d.getUTCDate() + 1);
          return d.toISOString();
        })()
      : undefined;
    if (filters?.page !== undefined) {
      // Paged shape for the inventory register: { rows, total, page, pageSize }.
      let query = supabase
        .from("stock_ledger")
        .select("*", { count: "exact" })
        .order("date", { ascending: false })
        .order("created_at", { ascending: false });
      if (filters?.godownId) query = query.eq("godown_id", filters.godownId);
      if (filters?.productId) query = query.eq("product_id", filters.productId);
      if (filters?.partyId) query = query.eq("party_id", filters.partyId);
      if (filters?.voucherNo) query = query.eq("voucher_no", filters.voucherNo);
      if (filters?.lotNumber) query = query.eq("lot_number", filters.lotNumber);
      if (filters?.from) query = query.gte("date", filters.from);
      if (toExclusive) query = query.lt("date", toExclusive);
      const { data, error, count } = await query.range(fromRow, toRow);
      if (error) return fail(error.message);
      return ok({ rows: data, total: count ?? (data ?? []).length, page, pageSize });
    }
    // Legacy array shape for existing callers (dashboard, reports,
    // masters) that pass limit or no page: unchanged except the fixed
    // `to` bound above.
    let query = supabase
      .from("stock_ledger")
      .select("*")
      .order("date", { ascending: false })
      .order("created_at", { ascending: false })
      .limit(filters?.limit ?? 500);
    if (filters?.godownId) query = query.eq("godown_id", filters.godownId);
    if (filters?.productId) query = query.eq("product_id", filters.productId);
    if (filters?.partyId) query = query.eq("party_id", filters.partyId);
    if (filters?.voucherNo) query = query.eq("voucher_no", filters.voucherNo);
    if (filters?.lotNumber) query = query.eq("lot_number", filters.lotNumber);
    if (filters?.from) query = query.gte("date", filters.from);
    if (toExclusive) query = query.lt("date", toExclusive);
    const { data, error } = await query;
    if (error) return fail(error.message);
    return ok(data);
  } catch (e) {
    return fail(errMessage(e));
  }
}

/**
 * FIFO stock ageing per (godown, product, owner) pool, from ledger
 * dates. APPROXIMATION, documented on the inventory tab: ledger rows
 * are consumed oldest-first; opening_balances rows carry no ledger
 * date and are excluded; buckets are the standard 0–30 / 31–60 /
 * 61–90 / 90+ day buckets pending client confirmation of the bucket
 * edges. Rows dated after today are ignored.
 */
export async function getStockAgeing(): Promise<ActionResult> {
  try {
    const supabase = await createClient();
    const gate = await requireSignedIn(supabase);
    if (!gate.ok) return fail(gate.error);
    const today = new Date().toISOString().slice(0, 10);
    const { data, error } = await supabase
      .from("stock_ledger")
      .select("godown_id, product_id, party_id, date, inward_qty, outward_qty")
      .order("date", { ascending: true })
      .order("created_at", { ascending: true });
    if (error) return fail(error.message);
    const pools = fifoAgeing((data ?? []) as { godown_id: string; product_id: string; party_id: string | null; date: string; inward_qty: number; outward_qty: number }[], today);
    const [godowns, products, parties] = await Promise.all([
      supabase.from("godowns").select("id, name"),
      supabase.from("products").select("id, name"),
      supabase.from("parties").select("id, name"),
    ]);
    const godownName = new Map((godowns.data ?? []).map((g: { id: string; name: string }) => [g.id, g.name]));
    const productName = new Map((products.data ?? []).map((p: { id: string; name: string }) => [p.id, p.name]));
    const partyName = new Map((parties.data ?? []).map((p: { id: string; name: string }) => [p.id, p.name]));
    return ok(
      pools.map((pool) => ({
        ...pool,
        godown_name: godownName.get(pool.godown_id) ?? pool.godown_id,
        product_name: productName.get(pool.product_id) ?? pool.product_id,
        party_name: pool.party_id ? (partyName.get(pool.party_id) ?? pool.party_id) : null,
      })),
    );
  } catch (e) {
    return fail(errMessage(e));
  }
}

/** Transfer register (read-only list; writes stay behind STOCK_WRITE). */
export async function listTransfers(filters?: {
  status?: string;
  fromGodownId?: string;
  productId?: string;
  /** 1-based page; when set, returns { rows, total, page, pageSize } (same paged pattern as the stock ledger). */
  page?: number;
  pageSize?: number;
}): Promise<ActionResult> {
  try {
    const supabase = await createClient();
    const gate = await requireSignedIn(supabase);
    if (!gate.ok) return fail(gate.error);
    if (filters?.page !== undefined) {
      const pageSize = Math.min(Math.max(filters?.pageSize ?? 50, 1), 200);
      const page = Math.max(filters.page, 1);
      const fromRow = (page - 1) * pageSize;
      const toRow = fromRow + pageSize - 1;
      let query = supabase.from("godown_transfers").select("*", { count: "exact" }).order("date", { ascending: false });
      if (filters?.status) query = query.eq("status", filters.status);
      if (filters?.fromGodownId) query = query.eq("from_godown_id", filters.fromGodownId);
      if (filters?.productId) query = query.eq("product_id", filters.productId);
      const { data, error, count } = await query.range(fromRow, toRow);
      if (error) return fail(error.message);
      return ok({ rows: data, total: count ?? (data ?? []).length, page, pageSize });
    }
    let query = supabase.from("godown_transfers").select("*").order("date", { ascending: false });
    if (filters?.status) query = query.eq("status", filters.status);
    if (filters?.fromGodownId) query = query.eq("from_godown_id", filters.fromGodownId);
    if (filters?.productId) query = query.eq("product_id", filters.productId);
    const { data, error } = await query;
    if (error) return fail(error.message);
    return ok(data);
  } catch (e) {
    return fail(errMessage(e));
  }
}

/** Adjustment history (read-only list; writes stay behind STOCK_WRITE). */
export async function listAdjustments(filters?: {
  status?: string;
  godownId?: string;
  productId?: string;
  /** 1-based page; when set, returns { rows, total, page, pageSize } (same paged pattern as the stock ledger). */
  page?: number;
  pageSize?: number;
}): Promise<ActionResult> {
  try {
    const supabase = await createClient();
    const gate = await requireSignedIn(supabase);
    if (!gate.ok) return fail(gate.error);
    if (filters?.page !== undefined) {
      const pageSize = Math.min(Math.max(filters?.pageSize ?? 50, 1), 200);
      const page = Math.max(filters.page, 1);
      const fromRow = (page - 1) * pageSize;
      const toRow = fromRow + pageSize - 1;
      let query = supabase.from("stock_adjustments").select("*", { count: "exact" }).order("date", { ascending: false });
      if (filters?.status) query = query.eq("status", filters.status);
      if (filters?.godownId) query = query.eq("godown_id", filters.godownId);
      if (filters?.productId) query = query.eq("product_id", filters.productId);
      const { data, error, count } = await query.range(fromRow, toRow);
      if (error) return fail(error.message);
      return ok({ rows: data, total: count ?? (data ?? []).length, page, pageSize });
    }
    let query = supabase.from("stock_adjustments").select("*").order("date", { ascending: false });
    if (filters?.status) query = query.eq("status", filters.status);
    if (filters?.godownId) query = query.eq("godown_id", filters.godownId);
    if (filters?.productId) query = query.eq("product_id", filters.productId);
    const { data, error } = await query;
    if (error) return fail(error.message);
    return ok(data);
  } catch (e) {
    return fail(errMessage(e));
  }
}

// ---------------- Opening stock ----------------
/**
 * Creates one opening_balances row of kind "stock" for a godown x
 * product x owner pool. This is the manual-form counterpart of the
 * migration-page opening (finance.ts createOpeningBalance, same row
 * shape: balance_kind, entity_key, godown_id, product_id, party_id,
 * quantity, as_of, approved_by, created_by + audit entry) — but it
 * lives here, behind the stock write gate, so stock operators can add
 * openings from the Stock page without touching party openings.
 *
 * No ledger row is written, on purpose: getStockSummary /
 * getInventoryInitData already fold every kind-"stock" opening row
 * into the summary via applyOpeningBalances, and the summary comment
 * warns that writing it in both places would double-count. That also
 * means a new opening appears in the summary but NOT in the Movement
 * Ledger or Ageing views — exactly like every existing opening row,
 * which likewise carries no ledger date.
 *
 * One opening per pool: a second row for the same godown, product and
 * owner would add to the same summary pool, so it is refused with a
 * plain message (correct it with a stock adjustment instead). The
 * entity_key unique constraint is the backstop for the race; its
 * violation surfaces as the same plain failure, never a crash.
 * The opening date is required but has NO past-date restriction:
 * stock that is 10–15 days old is entered with its real past date,
 * and the summary ignores as_of entirely, so the date cannot hide
 * the row.
 */
export async function createOpeningStock(input: {
  godownId: string;
  productId: string;
  /** Optional owner party; omitted (null) means Company stock. */
  partyId?: string;
  quantityKg: number;
  /** Opening date, YYYY-MM-DD. Past dates are allowed. */
  asOf: string;
  clientToken?: string;
}): Promise<ActionResult> {
  try {
    if (!input?.godownId || !input?.productId) {
      return fail("Godown and product are required");
    }
    if (!Number.isFinite(input.quantityKg) || input.quantityKg <= 0) {
      return fail("Opening quantity must be > 0 kg");
    }
    if (!input.asOf?.trim()) return fail("Opening date is required");
    const asOf = input.asOf.trim();
    if (!/^\d{4}-\d{2}-\d{2}$/.test(asOf)) {
      return fail("Opening date must be a valid date (YYYY-MM-DD)");
    }
    const parsed = new Date(`${asOf}T00:00:00Z`);
    if (
      Number.isNaN(parsed.getTime()) ||
      parsed.toISOString().slice(0, 10) !== asOf
    ) {
      return fail("Opening date must be a valid date (YYYY-MM-DD)");
    }
    const supabase = await createClient();
    const gate = await requireWrite(supabase);
    if ("error" in gate) return fail(gate.error);
    const replay = await checkIdempotency(supabase, "opening-stock:create", input.clientToken);
    if (replay) return replay;
    const partyId = input.partyId?.trim() ? input.partyId.trim() : null;
    const godown = await supabase.from("godowns").select("id").eq("id", input.godownId).single();
    if (godown.error) return fail("Godown not found");
    const product = await supabase.from("products").select("id").eq("id", input.productId).single();
    if (product.error) return fail("Product not found");
    if (partyId) {
      const party = await supabase.from("parties").select("id").eq("id", partyId).single();
      if (party.error) return fail("Stock owner not found");
    }
    let dupQuery = supabase
      .from("opening_balances")
      .select("id")
      .eq("balance_kind", "stock")
      .eq("godown_id", input.godownId)
      .eq("product_id", input.productId);
    if (partyId) dupQuery = dupQuery.eq("party_id", partyId);
    else dupQuery = dupQuery.is("party_id", null);
    const dup = await dupQuery.limit(1);
    if (!dup.error && (dup.data ?? []).length > 0) {
      return fail(
        "An opening for this godown, product and owner already exists. Correct it with a stock adjustment — a second opening row would double-count stock.",
      );
    }
    const { data, error } = await supabase
      .from("opening_balances")
      .insert({
        balance_kind: "stock",
        entity_key: `stock:${input.godownId}:${input.productId}:${partyId ?? "company"}`,
        godown_id: input.godownId,
        product_id: input.productId,
        party_id: partyId,
        quantity: roundWeight(input.quantityKg),
        amount: 0,
        as_of: asOf,
        source_note: null,
        approved_by: gate.actor.userId,
        created_by: gate.actor.userId,
      })
      .select()
      .single();
    if (error) return fail(error.message);
    await logAudit(supabase, {
      action: "create",
      entityType: "opening_balances",
      entityId: data.id,
      after: {
        balance_kind: "stock",
        godown_id: input.godownId,
        product_id: input.productId,
        party_id: partyId,
        quantity: roundWeight(input.quantityKg),
        as_of: asOf,
      },
      userId: gate.actor.userId,
      userEmail: gate.actor.email,
    });
    await storeIdempotency(supabase, "opening-stock:create", input.clientToken, "opening_stock", data.id, data.id, data);
    revalidateInventory();
    return ok(data);
  } catch (e) {
    return fail(errMessage(e));
  }
}

// ---------------- Opening stock list / edit / delete ----------------
/** Current balance of one (godown, product, owner) pool: ledger
 * movements plus the pool's opening quantity. */
async function poolBalanceKg(
  supabase: Awaited<ReturnType<typeof createClient>>,
  godownId: string,
  productId: string,
  partyId: string | null,
): Promise<number> {
  let ledgerQuery = supabase
    .from("stock_ledger")
    .select("inward_qty, outward_qty")
    .eq("godown_id", godownId)
    .eq("product_id", productId);
  ledgerQuery = partyId ? ledgerQuery.eq("party_id", partyId) : ledgerQuery.is("party_id", null);
  const { data: ledger } = await ledgerQuery;
  let balance = 0;
  for (const row of (ledger ?? []) as { inward_qty: number; outward_qty: number }[]) {
    balance = roundWeight(balance + (Number(row.inward_qty) || 0) - (Number(row.outward_qty) || 0));
  }
  let openingQuery = supabase
    .from("opening_balances")
    .select("quantity")
    .eq("balance_kind", "stock")
    .eq("godown_id", godownId)
    .eq("product_id", productId);
  openingQuery = partyId ? openingQuery.eq("party_id", partyId) : openingQuery.is("party_id", null);
  const { data: openings } = await openingQuery;
  for (const row of (openings ?? []) as { quantity: number }[]) {
    balance = roundWeight(balance + (Number(row.quantity) || 0));
  }
  return balance;
}

export async function listOpeningStocks(): Promise<ActionResult> {
  try {
    const supabase = await createClient();
    const gate = await requireSignedIn(supabase);
    if (!gate.ok) return fail(gate.error);
    const { data, error } = await supabase
      .from("opening_balances")
      .select("*")
      .eq("balance_kind", "stock")
      .order("as_of", { ascending: false });
    if (error) return fail(error.message);
    const rows = (data ?? []) as Record<string, unknown>[];
    const [godowns, products, parties] = await Promise.all([
      supabase.from("godowns").select("id, name"),
      supabase.from("products").select("id, name"),
      supabase.from("parties").select("id, name"),
    ]);
    const godownName = new Map(((godowns.data ?? []) as { id: string; name: string }[]).map((g) => [g.id, g.name]));
    const productName = new Map(((products.data ?? []) as { id: string; name: string }[]).map((p) => [p.id, p.name]));
    const partyName = new Map(((parties.data ?? []) as { id: string; name: string }[]).map((p) => [p.id, p.name]));
    return ok(rows.map((r) => ({
      ...r,
      godown_name: godownName.get(r.godown_id as string) ?? r.godown_id,
      product_name: productName.get(r.product_id as string) ?? r.product_id,
      party_name: r.party_id ? (partyName.get(r.party_id as string) ?? r.party_id) : null,
    })));
  } catch (e) {
    return fail(errMessage(e));
  }
}

/** Edits an opening-stock entry (quantity and/or date). Refused when
 * the new quantity would drive the pool negative — stock already
 * issued against the opening cannot be edited away. */
export async function updateOpeningStock(input: {
  id: string;
  quantityKg: number;
  asOf: string;
}): Promise<ActionResult> {
  try {
    if (!input?.id) return fail("id is required");
    if (!Number.isFinite(input.quantityKg) || input.quantityKg <= 0) {
      return fail("Opening quantity must be > 0 kg");
    }
    if (!input.asOf?.trim()) return fail("Opening date is required");
    const asOf = input.asOf.trim();
    if (!/^\d{4}-\d{2}-\d{2}$/.test(asOf)) return fail("Opening date must be a valid date (YYYY-MM-DD)");
    const parsed = new Date(`${asOf}T00:00:00Z`);
    if (Number.isNaN(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== asOf) {
      return fail("Opening date must be a valid date (YYYY-MM-DD)");
    }
    const supabase = await createClient();
    const gate = await requireWrite(supabase);
    if ("error" in gate) return fail(gate.error);
    const { data: existing } = await supabase
      .from("opening_balances")
      .select("*")
      .eq("id", input.id)
      .eq("balance_kind", "stock")
      .maybeSingle();
    if (!existing) return fail("Opening stock entry not found");
    const partyId = (existing.party_id as string | null) ?? null;
    const balance = await poolBalanceKg(supabase, existing.godown_id, existing.product_id, partyId);
    const newBalance = roundWeight(balance - (Number(existing.quantity) || 0) + roundWeight(input.quantityKg));
    if (newBalance < 0) {
      return fail(
        `This opening cannot be reduced to ${roundWeight(input.quantityKg)} kg — ${roundWeight(-(balance - (Number(existing.quantity) || 0)))} kg of it has already been issued, so the pool would go negative. Correct the difference with a stock adjustment instead.`,
      );
    }
    const { data, error } = await supabase
      .from("opening_balances")
      .update({ quantity: roundWeight(input.quantityKg), as_of: asOf })
      .eq("id", input.id)
      .eq("balance_kind", "stock")
      .select()
      .single();
    if (error) return fail(error.message);
    await logAudit(supabase, {
      action: "update",
      entityType: "opening_balances",
      entityId: input.id,
      before: { quantity: existing.quantity, as_of: existing.as_of },
      after: { quantity: roundWeight(input.quantityKg), as_of: asOf },
      userId: gate.actor.userId,
      userEmail: gate.actor.email,
    });
    revalidateInventory();
    return ok(data);
  } catch (e) {
    return fail(errMessage(e));
  }
}

/** Deletes an opening-stock entry. Refused when part of the opening
 * has already been issued (deleting it would drive the pool
 * negative) — reverse those issues first, or use an adjustment. */
export async function deleteOpeningStock(id: string): Promise<ActionResult> {
  try {
    if (!id) return fail("id is required");
    const supabase = await createClient();
    const gate = await requireWrite(supabase);
    if ("error" in gate) return fail(gate.error);
    const { data: existing } = await supabase
      .from("opening_balances")
      .select("*")
      .eq("id", id)
      .eq("balance_kind", "stock")
      .maybeSingle();
    if (!existing) return fail("Opening stock entry not found");
    const partyId = (existing.party_id as string | null) ?? null;
    const balance = await poolBalanceKg(supabase, existing.godown_id, existing.product_id, partyId);
    const remaining = roundWeight(balance - (Number(existing.quantity) || 0));
    if (remaining < 0) {
      return fail(
        `This opening cannot be deleted — ${roundWeight(-remaining)} kg of it has already been issued, so deleting it would make the stock negative. Reverse those issues first, or correct it with a stock adjustment.`,
      );
    }
    const { error } = await supabase.from("opening_balances").delete().eq("id", id).eq("balance_kind", "stock");
    if (error) return fail(error.message);
    await logAudit(supabase, {
      action: "delete",
      entityType: "opening_balances",
      entityId: id,
      before: {
        balance_kind: "stock",
        godown_id: existing.godown_id,
        product_id: existing.product_id,
        party_id: partyId,
        quantity: existing.quantity,
        as_of: existing.as_of,
      },
      userId: gate.actor.userId,
      userEmail: gate.actor.email,
    });
    revalidateInventory();
    return ok({ id });
  } catch (e) {
    return fail(errMessage(e));
  }
}

/** Hard-deletes a DRAFT stock transfer (no ledger movement yet). */
export async function deleteTransferDraft(id: string): Promise<ActionResult> {
  try {
    if (!id) return fail("id is required");
    const supabase = await createClient();
    const gate = await requireWrite(supabase);
    if ("error" in gate) return fail(gate.error);
    const { data, error } = await supabase
      .from("godown_transfers")
      .delete()
      .eq("id", id)
      .eq("status", "draft")
      .select("id")
      .single();
    if (error || !data) return fail("Only a draft transfer can be deleted — delete a posted transfer to reverse its stock instead");
    await logAudit(supabase, {
      action: "delete",
      entityType: "godown_transfers",
      entityId: id,
      before: { status: "draft" },
      userId: gate.actor.userId,
      userEmail: gate.actor.email,
    });
    revalidateInventory();
    return ok({ id });
  } catch (e) {
    return fail(errMessage(e));
  }
}

/** Hard-deletes a DRAFT stock adjustment (no ledger movement yet). */
export async function deleteAdjustmentDraft(id: string): Promise<ActionResult> {
  try {
    if (!id) return fail("id is required");
    const supabase = await createClient();
    const gate = await requireWrite(supabase);
    if ("error" in gate) return fail(gate.error);
    const { data, error } = await supabase
      .from("stock_adjustments")
      .delete()
      .eq("id", id)
      .eq("status", "draft")
      .select("id")
      .single();
    if (error || !data) return fail("Only a draft adjustment can be deleted — delete a posted adjustment to reverse its stock instead");
    await logAudit(supabase, {
      action: "delete",
      entityType: "stock_adjustments",
      entityId: id,
      before: { status: "draft" },
      userId: gate.actor.userId,
      userEmail: gate.actor.email,
    });
    revalidateInventory();
    return ok({ id });
  } catch (e) {
    return fail(errMessage(e));
  }
}

// ---------------- Transfers ----------------
/** Creates a transfer in DRAFT status — no ledger movement until posted. */
export async function createTransfer(input: {
  fromGodownId: string;
  toGodownId: string;
  productId: string;
  quantityKg: number;
  reason: string;
  partyId?: string;
  notes?: string;
  clientToken?: string;
}): Promise<ActionResult> {
  try {
    if (!input?.fromGodownId || !input?.toGodownId || !input?.productId) {
      return fail("fromGodownId, toGodownId and productId are required");
    }
    if (input.fromGodownId === input.toGodownId) {
      return fail("Transfer source and destination godowns must differ");
    }
    if (!input.quantityKg || input.quantityKg <= 0) return fail("Transfer quantity must be > 0");
    if (!input.reason?.trim()) return fail("A transfer reason is required");
    const supabase = await createClient();
    const gate = await requireWrite(supabase);
    if ("error" in gate) return fail(gate.error);
    const replay = await checkIdempotency(supabase, "transfer:create", input.clientToken);
    if (replay) return replay;
    const transferNo = await nextDocNumber(supabase, "transfer", "TRF");
    const { data, error } = await supabase
      .from("godown_transfers")
      .insert({
        transfer_no: transferNo,
        from_godown_id: input.fromGodownId,
        to_godown_id: input.toGodownId,
        product_id: input.productId,
        quantity: roundWeight(input.quantityKg),
        unit: "kg",
        reason: input.reason.trim(),
        party_id: input.partyId ?? null,
        notes: input.notes ?? null,
        status: "draft",
      })
      .select()
      .single();
    if (error) return fail(error.message);
    await storeIdempotency(supabase, "transfer:create", input.clientToken, "transfer", data.id, data.transfer_no, data);
    revalidateInventory();
    return ok(data);
  } catch (e) {
    return fail(errMessage(e));
  }
}

export async function postTransfer(id: string, clientToken?: string): Promise<ActionResult> {
  try {
    if (!id) return fail("id is required");
    const supabase = await createClient();
    const gate = await requireWrite(supabase);
    if ("error" in gate) return fail(gate.error);
    const replay = await checkIdempotency(supabase, "transfer:post", clientToken);
    if (replay) return replay;
    const { data: transfer, error } = await supabase
      .from("godown_transfers")
      .select("*")
      .eq("id", id)
      .single();
    if (error) return fail(error.message);
    // Already posted is a successful replay, not a second transfer.
    if (transfer.status === "posted") return ok(transfer);
    if (transfer.status !== "draft") return fail(`Only a draft can be posted (status: ${transfer.status})`);
    const qty = roundWeight(transfer.quantity);
    // Stock guard on the source godown (party-scoped when an owner is set).
    const available = await physicalBalance(supabase, transfer.from_godown_id, transfer.product_id, transfer.party_id ?? null);
    if (available < qty) {
      return fail(
        `Insufficient stock for transfer ${transfer.transfer_no}: available ${available} kg in source godown, requested ${qty} kg`,
      );
    }
    // Atomic post (B4): both legs + status flip + idempotency key in
    // one transaction via atomic_stock_transition (see inward.ts).
    const transition = await callAtomicStockTransition(supabase, {
      voucherTable: "godown_transfers",
      voucherId: id,
      fromStatuses: ["draft"],
      toStatus: "posted",
      voucherType: "transfer",
      voucherNo: transfer.transfer_no,
      entryKind: "post",
      lines: [
        {
          lineNo: 0,
          godownId: transfer.from_godown_id,
          productId: transfer.product_id,
          partyId: transfer.party_id ?? null,
          inwardQty: 0,
          outwardQty: qty,
          notes: `Transfer out to godown ${transfer.to_godown_id}: ${transfer.reason ?? ""}`.trim(),
        },
        {
          lineNo: 1,
          godownId: transfer.to_godown_id,
          productId: transfer.product_id,
          partyId: transfer.party_id ?? null,
          inwardQty: qty,
          outwardQty: 0,
          notes: `Transfer in from godown ${transfer.from_godown_id}: ${transfer.reason ?? ""}`.trim(),
        },
      ],
      createdBy: gate.actor.userId,
      clientToken: clientToken ?? null,
      scope: "transfer:post",
    });
    if (!transition.ok) return fail(transition.error);
    if (transition.result.outcome === "invalid") {
      return fail(`Only a draft can be posted (status: ${transition.result.status})`);
    }
    const posted = transition.result.voucher as Record<string, unknown>;
    await logAudit(supabase, {
      action: "post",
      entityType: "godown_transfers",
      entityId: id,
      voucherNo: transfer.transfer_no,
      before: { status: "draft" },
      after: { status: "posted" },
      userId: gate.actor.userId,
      userEmail: gate.actor.email,
    });
    revalidateInventory();
    return ok(posted);
  } catch (e) {
    return fail(errMessage(e));
  }
}

export async function reverseTransfer(id: string, reason: string, clientToken?: string): Promise<ActionResult> {
  try {
    if (!id) return fail("id is required");
    if (!reason?.trim()) return fail("A reversal reason is mandatory");
    const supabase = await createClient();
    const gate = await requireWrite(supabase);
    if ("error" in gate) return fail(gate.error);
    const replay = await checkIdempotency(supabase, "transfer:reverse", clientToken);
    if (replay) return replay;
    const { data: transfer, error } = await supabase
      .from("godown_transfers")
      .select("*")
      .eq("id", id)
      .single();
    if (error) return fail(error.message);
    // Already reversed is a successful replay, not a second reversal.
    if (transfer.status === "reversed") return ok(transfer);
    if (transfer.status !== "posted") {
      return fail(`Only a posted transfer can be reversed (status: ${transfer.status})`);
    }
    const qty = roundWeight(transfer.quantity);
    const available = await physicalBalance(supabase, transfer.to_godown_id, transfer.product_id, transfer.party_id ?? null);
    if (available < qty) {
      return fail(
        `Cannot reverse transfer ${transfer.transfer_no}: destination godown holds only ${available} kg, reversal needs ${qty} kg`,
      );
    }
    // Atomic reversal (B4): both mirror legs + flip + key, one transaction.
    const transition = await callAtomicStockTransition(supabase, {
      voucherTable: "godown_transfers",
      voucherId: id,
      fromStatuses: ["posted"],
      toStatus: "reversed",
      voucherType: "transfer",
      voucherNo: transfer.transfer_no,
      entryKind: "reversal",
      lines: [
        {
          lineNo: 0,
          godownId: transfer.to_godown_id,
          productId: transfer.product_id,
          partyId: transfer.party_id ?? null,
          inwardQty: 0,
          outwardQty: qty,
          notes: `Reversal of ${transfer.transfer_no}: ${reason.trim()}`,
        },
        {
          lineNo: 1,
          godownId: transfer.from_godown_id,
          productId: transfer.product_id,
          partyId: transfer.party_id ?? null,
          inwardQty: qty,
          outwardQty: 0,
          notes: `Reversal of ${transfer.transfer_no}: ${reason.trim()}`,
        },
      ],
      createdBy: gate.actor.userId,
      clientToken: clientToken ?? null,
      scope: "transfer:reverse",
      reversalReason: reason.trim(),
    });
    if (!transition.ok) return fail(transition.error);
    if (transition.result.outcome === "invalid") {
      return fail(`Only a posted transfer can be reversed (status: ${transition.result.status})`);
    }
    const reversed = transition.result.voucher as Record<string, unknown>;
    await logAudit(supabase, {
      action: "reverse",
      entityType: "godown_transfers",
      entityId: id,
      voucherNo: transfer.transfer_no,
      before: { status: "posted" },
      after: { status: "reversed" },
      reason: reason.trim(),
      userId: gate.actor.userId,
      userEmail: gate.actor.email,
    });
    revalidateInventory();
    return ok(reversed);
  } catch (e) {
    return fail(errMessage(e));
  }
}

// ---------------- Adjustments ----------------
/** Creates an adjustment in DRAFT status. `quantityBefore` is verified against the live ledger balance. */
export async function createAdjustment(input: {
  godownId: string;
  productId: string;
  quantityBeforeKg: number;
  quantityAfterKg: number;
  reason: string;
  approver: string;
  partyId?: string;
  notes?: string;
  clientToken?: string;
}): Promise<ActionResult> {
  try {
    if (!input?.godownId || !input?.productId) return fail("godownId and productId are required");
    if (!input.reason?.trim()) return fail("An adjustment reason is required");
    if (!input.approver?.trim()) return fail("An approver is required for adjustments");
    if (input.quantityBeforeKg < 0 || input.quantityAfterKg < 0) {
      return fail("Adjustment quantities must be >= 0");
    }
    if (input.quantityBeforeKg === input.quantityAfterKg) {
      return fail("Adjustment before and after quantities are identical — nothing to adjust");
    }
    const supabase = await createClient();
    const gate = await requireWrite(supabase);
    if ("error" in gate) return fail(gate.error);
    const replay = await checkIdempotency(supabase, "adjustment:create", input.clientToken);
    if (replay) return replay;
    const live = await physicalBalance(supabase, input.godownId, input.productId, input.partyId ?? null);
    if (roundWeight(input.quantityBeforeKg) !== live) {
      return fail(
        `Adjustment "before" quantity (${input.quantityBeforeKg} kg) does not match the live ledger balance (${live} kg). Refresh and re-enter the adjustment.`,
      );
    }
    const adjustmentNo = await nextDocNumber(supabase, "adjustment", "ADJ");
    const { data, error } = await supabase
      .from("stock_adjustments")
      .insert({
        adjustment_no: adjustmentNo,
        godown_id: input.godownId,
        product_id: input.productId,
        party_id: input.partyId ?? null,
        quantity_before: roundWeight(input.quantityBeforeKg),
        quantity_after: roundWeight(input.quantityAfterKg),
        delta_qty: roundWeight(input.quantityAfterKg - input.quantityBeforeKg),
        reason: input.reason.trim(),
        approver: input.approver.trim(),
        notes: input.notes ?? null,
        status: "draft",
      })
      .select()
      .single();
    if (error) return fail(error.message);
    await storeIdempotency(supabase, "adjustment:create", input.clientToken, "adjustment", data.id, data.adjustment_no, data);
    revalidateInventory();
    return ok(data);
  } catch (e) {
    return fail(errMessage(e));
  }
}

export async function postAdjustment(id: string, clientToken?: string): Promise<ActionResult> {
  try {
    if (!id) return fail("id is required");
    const supabase = await createClient();
    const gate = await requireWrite(supabase);
    if ("error" in gate) return fail(gate.error);
    const replay = await checkIdempotency(supabase, "adjustment:post", clientToken);
    if (replay) return replay;
    const { data: adj, error } = await supabase.from("stock_adjustments").select("*").eq("id", id).single();
    if (error) return fail(error.message);
    // Already posted is a successful replay, not a second adjustment.
    if (adj.status === "posted") return ok(adj);
    if (adj.status !== "draft") return fail(`Only a draft can be posted (status: ${adj.status})`);
    // Re-verify "before" at posting time — stock may have moved since the draft.
    const live = await physicalBalance(supabase, adj.godown_id, adj.product_id, adj.party_id ?? null);
    if (roundWeight(adj.quantity_before) !== live) {
      return fail(
        `Cannot post adjustment ${adj.adjustment_no}: live balance is now ${live} kg, but the adjustment was recorded against ${adj.quantity_before} kg. Create a fresh adjustment.`,
      );
    }
    const delta = roundWeight(adj.delta_qty);
    if (delta < 0) {
      const available = live;
      if (available < Math.abs(delta)) {
        return fail(`Insufficient stock for adjustment ${adj.adjustment_no}: available ${available} kg, adjustment removes ${Math.abs(delta)} kg`);
      }
    }
    // Atomic post (B4): ledger row + flip + key, one transaction.
    const transition = await callAtomicStockTransition(supabase, {
      voucherTable: "stock_adjustments",
      voucherId: id,
      fromStatuses: ["draft"],
      toStatus: "posted",
      voucherType: "adjustment",
      voucherNo: adj.adjustment_no,
      entryKind: "post",
      lines: [
        {
          lineNo: 0,
          godownId: adj.godown_id,
          productId: adj.product_id,
          partyId: adj.party_id ?? null,
          inwardQty: delta > 0 ? delta : 0,
          outwardQty: delta < 0 ? Math.abs(delta) : 0,
          notes: `Adjustment approved by ${adj.approver}: ${adj.reason}`,
        },
      ],
      createdBy: gate.actor.userId,
      clientToken: clientToken ?? null,
      scope: "adjustment:post",
    });
    if (!transition.ok) return fail(transition.error);
    if (transition.result.outcome === "invalid") {
      return fail(`Only a draft can be posted (status: ${transition.result.status})`);
    }
    const posted = transition.result.voucher as Record<string, unknown>;
    await logAudit(supabase, {
      action: "post",
      entityType: "stock_adjustments",
      entityId: id,
      voucherNo: adj.adjustment_no,
      before: { status: "draft" },
      after: { status: "posted" },
      userId: gate.actor.userId,
      userEmail: gate.actor.email,
    });
    revalidateInventory();
    return ok(posted);
  } catch (e) {
    return fail(errMessage(e));
  }
}

export async function reverseAdjustment(id: string, reason: string, clientToken?: string): Promise<ActionResult> {
  try {
    if (!id) return fail("id is required");
    if (!reason?.trim()) return fail("A reversal reason is mandatory");
    const supabase = await createClient();
    const gate = await requireWrite(supabase);
    if ("error" in gate) return fail(gate.error);
    const replay = await checkIdempotency(supabase, "adjustment:reverse", clientToken);
    if (replay) return replay;
    const { data: adj, error } = await supabase.from("stock_adjustments").select("*").eq("id", id).single();
    if (error) return fail(error.message);
    // Already reversed is a successful replay, not a second reversal.
    if (adj.status === "reversed") return ok(adj);
    if (adj.status !== "posted") {
      return fail(`Only a posted adjustment can be reversed (status: ${adj.status})`);
    }
    const delta = roundWeight(adj.delta_qty);
    if (delta > 0) {
      const live = await physicalBalance(supabase, adj.godown_id, adj.product_id, adj.party_id ?? null);
      if (live < delta) {
        return fail(`Cannot reverse adjustment ${adj.adjustment_no}: available stock is ${live} kg, reversal removes ${delta} kg`);
      }
    }
    // Atomic reversal (B4): mirror row + flip + key, one transaction.
    const transition = await callAtomicStockTransition(supabase, {
      voucherTable: "stock_adjustments",
      voucherId: id,
      fromStatuses: ["posted"],
      toStatus: "reversed",
      voucherType: "adjustment",
      voucherNo: adj.adjustment_no,
      entryKind: "reversal",
      lines: [
        {
          lineNo: 0,
          godownId: adj.godown_id,
          productId: adj.product_id,
          partyId: adj.party_id ?? null,
          inwardQty: delta < 0 ? Math.abs(delta) : 0,
          outwardQty: delta > 0 ? delta : 0,
          notes: `Reversal of ${adj.adjustment_no}: ${reason.trim()}`,
        },
      ],
      createdBy: gate.actor.userId,
      clientToken: clientToken ?? null,
      scope: "adjustment:reverse",
      reversalReason: reason.trim(),
    });
    if (!transition.ok) return fail(transition.error);
    if (transition.result.outcome === "invalid") {
      return fail(`Only a posted adjustment can be reversed (status: ${transition.result.status})`);
    }
    const reversed = transition.result.voucher as Record<string, unknown>;
    await logAudit(supabase, {
      action: "reverse",
      entityType: "stock_adjustments",
      entityId: id,
      voucherNo: adj.adjustment_no,
      before: { status: "posted" },
      after: { status: "reversed" },
      reason: reason.trim(),
      userId: gate.actor.userId,
      userEmail: gate.actor.email,
    });
    revalidateInventory();
    return ok(reversed);
  } catch (e) {
    return fail(errMessage(e));
  }
}

// ---------------- Edit (draft in place; posted = reverse + corrected repost) ----------------
/**
 * Edit a transfer. A draft is rewritten in place (no stock moved yet).
 * A posted transfer is edited the only ledger-safe way: the original
 * is reversed (mirror legs, reason recorded) and a corrected transfer
 * is created and posted, so every stock effect is reversed and
 * re-posted — balances, ledger and ageing all follow. Feasibility is
 * checked BEFORE reversing (destination still holds the original qty;
 * source, after the reversal restores it, holds the corrected qty).
 * If the corrected post still fails, the original is re-posted as a
 * fresh transfer (rollback) and the error says so; the corrected
 * draft, if created, is named so it can be posted or deleted.
 * clientToken makes a double-click / retry replay instead of
 * reversing twice.
 */
export async function editTransfer(
  id: string,
  input: {
    fromGodownId: string; toGodownId: string; productId: string;
    quantityKg: number; reason: string; partyId?: string; notes?: string;
  },
  clientToken?: string,
): Promise<ActionResult> {
  try {
    if (!id) return fail("id is required");
    if (!input?.fromGodownId || !input?.toGodownId || !input?.productId) {
      return fail("fromGodownId, toGodownId and productId are required");
    }
    if (input.fromGodownId === input.toGodownId) return fail("Transfer source and destination godowns must differ");
    if (!input.quantityKg || input.quantityKg <= 0) return fail("Transfer quantity must be > 0");
    if (!input.reason?.trim()) return fail("A transfer reason is required");
    const supabase = await createClient();
    const gate = await requireWrite(supabase);
    if ("error" in gate) return fail(gate.error);
    const replay = await checkIdempotency(supabase, "transfer:edit", clientToken);
    if (replay) return replay;
    const { data: original, error } = await supabase.from("godown_transfers").select("*").eq("id", id).maybeSingle();
    if (error) return fail(error.message);
    if (!original) return fail("Transfer not found");
    if (original.status === "draft") {
      const { data, error: uError } = await supabase
        .from("godown_transfers")
        .update({
          from_godown_id: input.fromGodownId, to_godown_id: input.toGodownId,
          product_id: input.productId, quantity: roundWeight(input.quantityKg),
          reason: input.reason.trim(), party_id: input.partyId ?? null, notes: input.notes ?? null,
        })
        .eq("id", id).eq("status", "draft").select().single();
      if (uError) return fail(uError.message);
      await logAudit(supabase, {
        action: "update", entityType: "godown_transfers", entityId: id, voucherNo: original.transfer_no,
        before: { status: "draft" }, after: { quantity: roundWeight(input.quantityKg) },
        userId: gate.actor.userId, userEmail: gate.actor.email,
      });
      await storeIdempotency(supabase, "transfer:edit", clientToken, "transfer", id, original.transfer_no, data);
      revalidateInventory();
      return ok(data);
    }
    if (original.status !== "posted") {
      return fail(`Only a draft or posted transfer can be edited (status: ${original.status})`);
    }
    // Pre-flight, before anything reverses.
    const oldQty = roundWeight(original.quantity);
    const destAvailable = await physicalBalance(supabase, original.to_godown_id, original.product_id, original.party_id ?? null);
    if (destAvailable < oldQty) {
      return fail(`Cannot edit transfer ${original.transfer_no}: destination godown holds only ${destAvailable} kg, reversing needs ${oldQty} kg. Nothing was changed.`);
    }
    const newParty = input.partyId ?? null;
    let sourceAfter = await physicalBalance(supabase, input.fromGodownId, input.productId, newParty);
    // Reversal restores oldQty to the original source pool and removes
    // it from the original destination pool; credit/debit those pools
    // when the corrected source is one of them.
    if (input.fromGodownId === original.from_godown_id && input.productId === original.product_id && newParty === (original.party_id ?? null)) {
      sourceAfter = roundWeight(sourceAfter + oldQty);
    }
    if (input.fromGodownId === original.to_godown_id && input.productId === original.product_id && newParty === (original.party_id ?? null)) {
      sourceAfter = roundWeight(sourceAfter - oldQty);
    }
    if (sourceAfter < roundWeight(input.quantityKg)) {
      return fail(`Cannot edit transfer ${original.transfer_no}: source godown would hold ${sourceAfter} kg after reversing the original, corrected transfer needs ${roundWeight(input.quantityKg)} kg. Nothing was changed.`);
    }
    const token = clientToken ?? `transfer-edit-${id}-${Date.now()}`;
    const reversed = await reverseTransfer(id, `Edit of ${original.transfer_no}: corrected entry follows`, `${token}:reverse`);
    if (!reversed.success) return fail(reversed.error ?? "Could not reverse the original transfer. Nothing was changed.");
    const created = await createTransfer({ ...input, clientToken: `${token}:create` });
    const rollback = async (why: string): Promise<ActionResult> => {
      const clone = await createTransfer({
        fromGodownId: original.from_godown_id, toGodownId: original.to_godown_id,
        productId: original.product_id, quantityKg: oldQty,
        reason: original.reason, partyId: original.party_id ?? undefined, notes: original.notes ?? undefined,
        clientToken: `${token}:rollback-create`,
      });
      if (clone.success && (clone.data as { id?: string })?.id) {
        const reposted = await postTransfer((clone.data as { id: string }).id, `${token}:rollback-post`);
        if (reposted.success) {
          return fail(`${why} The original transfer was restored as ${(reposted.data as { transfer_no?: string })?.transfer_no ?? "a new transfer"} — stock is back as it was.`);
        }
      }
      return fail(`${why} The original ${original.transfer_no} is reversed and could not be restored automatically — re-enter it from the transfer list.`);
    };
    if (!created.success || !(created.data as { id?: string })?.id) {
      return rollback(`Could not create the corrected transfer: ${created.error ?? "unknown error"}.`);
    }
    const newId = (created.data as { id: string }).id;
    const posted = await postTransfer(newId, `${token}:post`);
    if (!posted.success) {
      const draftNo = (created.data as { transfer_no?: string }).transfer_no ?? newId;
      const result = await rollback(`Could not post the corrected transfer ${draftNo}: ${posted.error ?? "unknown error"}.`);
      return fail(`${result.error} The corrected draft ${draftNo} is kept in the list.`);
    }
    await logAudit(supabase, {
      action: "update", entityType: "godown_transfers", entityId: id, voucherNo: original.transfer_no,
      before: { status: "posted", quantity: oldQty },
      after: { status: "reversed", corrected_transfer_id: newId, quantity: roundWeight(input.quantityKg) },
      reason: `Edit of ${original.transfer_no}`,
      userId: gate.actor.userId, userEmail: gate.actor.email,
    });
    await storeIdempotency(supabase, "transfer:edit", clientToken, "transfer", newId, (posted.data as { transfer_no?: string })?.transfer_no ?? "", posted.data);
    revalidateInventory();
    return ok(posted.data);
  } catch (e) {
    return fail(errMessage(e));
  }
}

/**
 * Edit a stock adjustment. Draft: rewritten in place, "before"
 * re-verified against the live balance. Posted: original reversed,
 * corrected adjustment created against the post-reversal balance and
 * posted (or, when the corrected quantity equals that balance, the
 * reversal alone is the correction). Same pre-flight + rollback
 * contract as editTransfer.
 */
export async function editAdjustment(
  id: string,
  input: {
    godownId: string; productId: string; quantityAfterKg: number;
    reason: string; approver: string; partyId?: string; notes?: string;
  },
  clientToken?: string,
): Promise<ActionResult> {
  try {
    if (!id) return fail("id is required");
    if (!input?.godownId || !input?.productId) return fail("godownId and productId are required");
    if (!input.reason?.trim()) return fail("An adjustment reason is required");
    if (!input.approver?.trim()) return fail("An approver is required for adjustments");
    if (!Number.isFinite(input.quantityAfterKg) || input.quantityAfterKg < 0) {
      return fail("Adjustment quantity after must be >= 0");
    }
    const supabase = await createClient();
    const gate = await requireWrite(supabase);
    if ("error" in gate) return fail(gate.error);
    const replay = await checkIdempotency(supabase, "adjustment:edit", clientToken);
    if (replay) return replay;
    const { data: original, error } = await supabase.from("stock_adjustments").select("*").eq("id", id).maybeSingle();
    if (error) return fail(error.message);
    if (!original) return fail("Adjustment not found");
    const newParty = input.partyId ?? null;
    if (original.status === "draft") {
      const live = await physicalBalance(supabase, input.godownId, input.productId, newParty);
      if (roundWeight(input.quantityAfterKg) === live) {
        return fail("Adjustment before and after quantities are identical — nothing to adjust");
      }
      const { data, error: uError } = await supabase
        .from("stock_adjustments")
        .update({
          godown_id: input.godownId, product_id: input.productId, party_id: newParty,
          quantity_before: live, quantity_after: roundWeight(input.quantityAfterKg),
          delta_qty: roundWeight(input.quantityAfterKg - live),
          reason: input.reason.trim(), approver: input.approver.trim(), notes: input.notes ?? null,
        })
        .eq("id", id).eq("status", "draft").select().single();
      if (uError) return fail(uError.message);
      await logAudit(supabase, {
        action: "update", entityType: "stock_adjustments", entityId: id, voucherNo: original.adjustment_no,
        before: { status: "draft" }, after: { quantity_after: roundWeight(input.quantityAfterKg) },
        userId: gate.actor.userId, userEmail: gate.actor.email,
      });
      await storeIdempotency(supabase, "adjustment:edit", clientToken, "adjustment", id, original.adjustment_no, data);
      revalidateInventory();
      return ok(data);
    }
    if (original.status !== "posted") {
      return fail(`Only a draft or posted adjustment can be edited (status: ${original.status})`);
    }
    const oldDelta = roundWeight(original.delta_qty);
    const samePool = input.godownId === original.godown_id && input.productId === original.product_id
      && newParty === (original.party_id ?? null);
    if (oldDelta > 0) {
      const liveOld = await physicalBalance(supabase, original.godown_id, original.product_id, original.party_id ?? null);
      if (liveOld < oldDelta) {
        return fail(`Cannot edit adjustment ${original.adjustment_no}: available stock is ${liveOld} kg, reversing removes ${oldDelta} kg. Nothing was changed.`);
      }
    }
    // Balance the corrected adjustment will be recorded against,
    // i.e. after the original is reversed.
    const beforeAfterReversal = samePool
      ? roundWeight((await physicalBalance(supabase, input.godownId, input.productId, newParty)) - oldDelta)
      : await physicalBalance(supabase, input.godownId, input.productId, newParty);
    if (beforeAfterReversal < 0) {
      return fail(`Cannot edit adjustment ${original.adjustment_no}: reversing it would drive the pool negative. Nothing was changed.`);
    }
    const token = clientToken ?? `adjustment-edit-${id}-${Date.now()}`;
    const reversed = await reverseAdjustment(id, `Edit of ${original.adjustment_no}: corrected entry follows`, `${token}:reverse`);
    if (!reversed.success) return fail(reversed.error ?? "Could not reverse the original adjustment. Nothing was changed.");
    if (roundWeight(input.quantityAfterKg) === beforeAfterReversal) {
      // Corrected quantity is exactly the post-reversal balance:
      // the reversal itself is the whole correction.
      await storeIdempotency(supabase, "adjustment:edit", clientToken, "adjustment", id, original.adjustment_no, reversed.data);
      revalidateInventory();
      return ok(reversed.data);
    }
    const rollback = async (why: string): Promise<ActionResult> => {
      const liveNow = await physicalBalance(supabase, original.godown_id, original.product_id, original.party_id ?? null);
      const clone = await createAdjustment({
        godownId: original.godown_id, productId: original.product_id,
        quantityBeforeKg: liveNow, quantityAfterKg: roundWeight(liveNow + oldDelta),
        reason: original.reason, approver: original.approver,
        partyId: original.party_id ?? undefined, notes: original.notes ?? undefined,
        clientToken: `${token}:rollback-create`,
      });
      if (clone.success && (clone.data as { id?: string })?.id) {
        const reposted = await postAdjustment((clone.data as { id: string }).id, `${token}:rollback-post`);
        if (reposted.success) {
          return fail(`${why} The original adjustment was restored as ${(reposted.data as { adjustment_no?: string })?.adjustment_no ?? "a new adjustment"} — stock is back as it was.`);
        }
      }
      return fail(`${why} The original ${original.adjustment_no} is reversed and could not be restored automatically — re-enter it from the adjustment list.`);
    };
    const created = await createAdjustment({
      godownId: input.godownId, productId: input.productId,
      quantityBeforeKg: beforeAfterReversal, quantityAfterKg: input.quantityAfterKg,
      reason: input.reason, approver: input.approver,
      partyId: input.partyId, notes: input.notes,
      clientToken: `${token}:create`,
    });
    if (!created.success || !(created.data as { id?: string })?.id) {
      return rollback(`Could not create the corrected adjustment: ${created.error ?? "unknown error"}.`);
    }
    const newId = (created.data as { id: string }).id;
    const posted = await postAdjustment(newId, `${token}:post`);
    if (!posted.success) {
      const draftNo = (created.data as { adjustment_no?: string }).adjustment_no ?? newId;
      const result = await rollback(`Could not post the corrected adjustment ${draftNo}: ${posted.error ?? "unknown error"}.`);
      return fail(`${result.error} The corrected draft ${draftNo} is kept in the list.`);
    }
    await logAudit(supabase, {
      action: "update", entityType: "stock_adjustments", entityId: id, voucherNo: original.adjustment_no,
      before: { status: "posted", delta_qty: oldDelta },
      after: { status: "reversed", corrected_adjustment_id: newId, quantity_after: roundWeight(input.quantityAfterKg) },
      reason: `Edit of ${original.adjustment_no}`,
      userId: gate.actor.userId, userEmail: gate.actor.email,
    });
    await storeIdempotency(supabase, "adjustment:edit", clientToken, "adjustment", newId, (posted.data as { adjustment_no?: string })?.adjustment_no ?? "", posted.data);
    revalidateInventory();
    return ok(posted.data);
  } catch (e) {
    return fail(errMessage(e));
  }
}
