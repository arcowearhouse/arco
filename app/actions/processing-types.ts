"use server";

import { revalidatePath } from "next/cache";
import { getDb, requireRole, requireSignedIn, type ActionResult } from "./auth";
import { MASTERS_WRITE } from "./auth-helpers";
import { logAudit } from "@/lib/audit";

/**
 * Processing-types master (new table `processing_types`: id, name,
 * is_active — see supabase/migration-settings-processing-types.sql).
 *
 * CONTRACT FOR THE PRODUCTION TEAM — keep these names stable:
 * - listProcessingTypes(includeInactive?): ActionResult rows ordered
 *   by name. When the returned list is EMPTY, callers fall back to
 *   free-text processing types (the machines page behaviour today).
 *   A failed result means the table/query itself failed — callers
 *   should treat that as free-text fallback too, never as "no types".
 * - createProcessingType(name): owner_admin only (MASTERS_WRITE).
 * - updateProcessingType(id, name): rename. Jobs/machines/packing
 *   store the type as free text, so old entries keep the old name;
 *   only future picks use the new one.
 * - deleteProcessingType(id): guarded hard delete, mirroring
 *   masters.ts — blocked (naming the blockers) while any machine,
 *   machinery job or packing record still carries this name as its
 *   processing_type text; otherwise the row is removed.
 * - deactivateProcessingType(id): owner_admin only.
 *
 * Names are unique (DB constraint); a duplicate returns
 * { success: false } instead of overwriting.
 */

export interface ProcessingType {
  id: string;
  name: string;
  is_active: boolean;
  created_at?: string;
}

function fail(error: string): ActionResult {
  return { success: false, error };
}

// Reference-data cache (same shape as masters.ts / settings.ts):
// module-level entries with a 5-minute TTL, plus an in-flight promise
// map so concurrent callers share one fetch. The signed-in gate runs
// BEFORE the cache lookup, so a cached hit never bypasses auth. The
// generation counter closes the clear-during-fetch race: a fetch that
// started before a write never repopulates the cache with pre-write
// rows. The TTL is only a backstop for out-of-band edits (direct SQL,
// another server instance); every in-process write below clears the
// cache synchronously on success.
const PROCESSING_TYPES_TTL_MS = 300000;
const processingTypesCache = new Map<
  string,
  { data: ProcessingType[]; expires: number }
>();
const processingTypesPending = new Map<
  string,
  Promise<ActionResult<ProcessingType[]>>
>();
let processingTypesGeneration = 0;

export async function clearProcessingTypesCache(): Promise<void> {
  processingTypesGeneration += 1;
  processingTypesCache.clear();
  processingTypesPending.clear();
}

/** All processing types, active first by name order. Any signed-in
 * operator may read. */
export async function listProcessingTypes(
  includeInactive = false,
): Promise<ActionResult<ProcessingType[]>> {
  const { db, error } = await getDb();
  if (!db) return { success: false, error };
  const gate = await requireSignedIn(db);
  if (!gate.ok) return { success: false, error: gate.error };
  const cacheKey = includeInactive ? "all" : "active";
  const cached = processingTypesCache.get(cacheKey);
  if (cached && Date.now() < cached.expires) {
    return { success: true, data: [...cached.data] };
  }
  const pending = processingTypesPending.get(cacheKey);
  if (pending) return pending;
  const generation = processingTypesGeneration;
  let fetchPromise: Promise<ActionResult<ProcessingType[]>> | null = null;
  fetchPromise = (async () => {
    try {
      let query = db.from("processing_types").select("*").order("name");
      if (!includeInactive) query = query.eq("is_active", true);
      const { data, error: qError } = await query;
      if (qError) return { success: false, error: qError.message };
      const rows = (data ?? []) as ProcessingType[];
      if (generation === processingTypesGeneration) {
        processingTypesCache.set(cacheKey, {
          data: rows,
          expires: Date.now() + PROCESSING_TYPES_TTL_MS,
        });
      }
      return { success: true, data: rows };
    } finally {
      if (processingTypesPending.get(cacheKey) === fetchPromise) {
        processingTypesPending.delete(cacheKey);
      }
    }
  })();
  processingTypesPending.set(cacheKey, fetchPromise);
  return fetchPromise;
}

export async function createProcessingType(
  name: string,
): Promise<ActionResult<ProcessingType>> {
  const clean = typeof name === "string" ? name.trim() : "";
  if (!clean) return { success: false, error: "Processing type name is required." };
  const { db, error } = await getDb();
  if (!db) return { success: false, error };
  const gate = await requireRole(db, MASTERS_WRITE);
  if (!gate.ok) return { success: false, error: gate.error };
  const { data, error: iError } = await db
    .from("processing_types")
    .insert({ name: clean })
    .select()
    .single();
  if (iError) return { success: false, error: iError.message };
  await clearProcessingTypesCache();
  await logAudit(db, {
    action: "create",
    entityType: "processing_types",
    entityId: (data as { id?: string })?.id ?? null,
    after: { name: clean },
    userId: gate.actor.userId,
    userEmail: gate.actor.email,
  });
  revalidatePath("/masters");
  revalidatePath("/settings");
  revalidatePath("/ledgers");
  return { success: true, data: data as ProcessingType };
}

export async function deactivateProcessingType(
  id: string,
): Promise<ActionResult<ProcessingType>> {
  if (!id) return { success: false, error: "id is required." };
  const { db, error } = await getDb();
  if (!db) return { success: false, error };
  const gate = await requireRole(db, MASTERS_WRITE);
  if (!gate.ok) return { success: false, error: gate.error };
  const { data, error: uError } = await db
    .from("processing_types")
    .update({ is_active: false })
    .eq("id", id)
    .select()
    .single();
  if (uError) return { success: false, error: uError.message };
  await clearProcessingTypesCache();
  await logAudit(db, {
    action: "deactivate",
    entityType: "processing_types",
    entityId: id,
    before: { is_active: true },
    after: { is_active: false },
    userId: gate.actor.userId,
    userEmail: gate.actor.email,
  });
  revalidatePath("/masters");
  revalidatePath("/settings");
  revalidatePath("/ledgers");
  return { success: true, data: data as ProcessingType };
}

export async function reactivateProcessingType(
  id: string,
): Promise<ActionResult<ProcessingType>> {
  if (!id) return { success: false, error: "id is required." };
  const { db, error } = await getDb();
  if (!db) return { success: false, error };
  const gate = await requireRole(db, MASTERS_WRITE);
  if (!gate.ok) return { success: false, error: gate.error };
  const { data, error: uError } = await db
    .from("processing_types")
    .update({ is_active: true })
    .eq("id", id)
    .select()
    .single();
  if (uError) return { success: false, error: uError.message };
  await clearProcessingTypesCache();
  await logAudit(db, {
    action: "reactivate",
    entityType: "processing_types",
    entityId: id,
    before: { is_active: false },
    after: { is_active: true },
    userId: gate.actor.userId,
    userEmail: gate.actor.email,
  });
  revalidatePath("/masters");
  revalidatePath("/settings");
  revalidatePath("/ledgers");
  return { success: true, data: data as ProcessingType };
}

async function revalidateProcessingTypes(): Promise<void> {
  await clearProcessingTypesCache();
  revalidatePath("/masters");
  revalidatePath("/settings");
  revalidatePath("/ledgers");
  revalidatePath("/machinery");
  revalidatePath("/packing");
}

export async function updateProcessingType(
  id: string,
  name: string,
): Promise<ActionResult<ProcessingType>> {
  const clean = typeof name === "string" ? name.trim() : "";
  if (!id) return { success: false, error: "id is required." };
  if (!clean) return { success: false, error: "Processing type name is required." };
  const { db, error } = await getDb();
  if (!db) return { success: false, error };
  const gate = await requireRole(db, MASTERS_WRITE);
  if (!gate.ok) return { success: false, error: gate.error };
  const { data: before } = await db.from("processing_types").select("*").eq("id", id).maybeSingle();
  if (!before) return { success: false, error: "Processing type not found." };
  const { data, error: uError } = await db
    .from("processing_types")
    .update({ name: clean })
    .eq("id", id)
    .select()
    .single();
  if (uError) {
    if ((uError as { code?: string }).code === "23505") {
      return { success: false, error: `A processing type named "${clean}" already exists.` };
    }
    return { success: false, error: uError.message };
  }
  await logAudit(db, {
    action: "update",
    entityType: "processing_types",
    entityId: id,
    before: { name: (before as { name?: string }).name ?? null },
    after: { name: clean },
    userId: gate.actor.userId,
    userEmail: gate.actor.email,
  });
  await revalidateProcessingTypes();
  return { success: true, data: data as ProcessingType };
}

/** Guarded hard delete: the name is stored as free text on machines,
 * machinery jobs and packing records, so any of those still carrying
 * this name blocks the delete (nothing is deleted, blockers named). */
export async function deleteProcessingType(
  id: string,
  reason?: string,
): Promise<ActionResult<{ id: string; name: string }>> {
  if (!id) return { success: false, error: "id is required." };
  const { db, error } = await getDb();
  if (!db) return { success: false, error };
  const gate = await requireRole(db, MASTERS_WRITE);
  if (!gate.ok) return { success: false, error: gate.error };
  const { data: before } = await db.from("processing_types").select("*").eq("id", id).maybeSingle();
  if (!before) return { success: false, error: "Processing type not found." };
  const name = String((before as { name?: string }).name ?? id);
  const refs = [
    { table: "machines", label: "machine(s)" },
    { table: "machinery_jobs", label: "machinery job(s)" },
    { table: "packing_records", label: "packing record(s)" },
  ];
  const blockers: string[] = [];
  for (const r of refs) {
    const { count, error: cError } = await db
      .from(r.table).select("id", { count: "exact", head: true }).eq("processing_type", name);
    if (cError) {
      // Missing table/column = migration not live; the text cannot be
      // referenced there either, so skipping is safe (masters.ts rule).
      if (["42P01", "42703", "PGRST204", "PGRST205"].includes((cError as { code?: string }).code ?? "")) continue;
      if (/does not exist|could not find/i.test(cError.message ?? "")) continue;
      return { success: false, error: `Could not check ${r.label} before deleting: ${cError.message}` };
    }
    if ((count ?? 0) > 0) blockers.push(`${count} ${r.label}`);
  }
  if (blockers.length > 0) {
    return {
      success: false,
      error: `Cannot delete processing type "${name}" — it is used by ${blockers.join(", ")}. Edit or delete those entries first, then delete this type. Nothing was deleted.`,
    };
  }
  const { data: deleted, error: dError } = await db
    .from("processing_types").delete().eq("id", id).select("id");
  if (dError) return { success: false, error: dError.message };
  if (!deleted || deleted.length !== 1) {
    return {
      success: false,
      error: `Could not delete processing type "${name}" — the database refused the delete (missing delete permission). Nothing was deleted.`,
    };
  }
  await logAudit(db, {
    action: "delete",
    entityType: "processing_types",
    entityId: id,
    before: before as Record<string, unknown>,
    after: { deleted: true },
    reason: reason?.trim() || null,
    userId: gate.actor.userId,
    userEmail: gate.actor.email,
  });
  await revalidateProcessingTypes();
  return { success: true, data: { id, name } };
}
