"use client"

/**
 * Gate pass create dialog on the shared Modal kit (POS pattern: the
 * dialog owns its form state; the page keeps only the register).
 *
 * Moved verbatim from the Gate Pass page's hand-rolled creator modal:
 * same fields, same validation (including the stock guard), same
 * createGatePassDraft / postGatePass payloads, same draft → confirm →
 * print flow. The only intentional changes are the ones the shared kit
 * requires: the form resets on a fresh open (it used to keep typed
 * values across closes), and errors show in the dialog's own banner.
 */
import * as React from "react"
import { Plus, CheckCircle2, Trash2 } from "lucide-react"
import { postToken, submissionToken, resetSubmissionToken } from "@/lib/idempotency"
import { createGatePassDraft, postGatePass, getGatePass, updateGatePassDraft } from "@/app/actions/gatepass"
import { listGodowns, listProducts, listParties, createParty, createGodown, createProduct } from "@/app/actions/masters"
import { InlineAdd, PARTY_FIELDS, GODOWN_FIELDS, PRODUCT_FIELDS } from "@/components/print/inline-add"
import type { GatePassItem, Godown, Product, Party } from "@/lib/types/database"
import { formatWeight, formatBags } from "@/lib/utils"
import { kgPerBag } from "@/lib/dialog-calcs"
import { AlertBanner, ConfirmDialog, SubmitSpinner, isPositive } from "@/components/erp-ui"
import { Modal, inputClass, primaryButtonClass, secondaryButtonClass } from "@/components/erp-form"

type GatePassRow = {
  id: string
  pass_no: string
  date: string
  customer_id: string
  customer_name?: string
  destination?: string
  receiver_name?: string
  receiver_contact?: string
  dispatch_mode?: string
  godown_id: string
  godown_name?: string
  vehicle_no: string
  driver_name: string
  driver_phone?: string
  transporter?: string
  order_ref?: string
  status: string
  total_bags: number
  total_weight_kg: number
  notes?: string
  items: GatePassItem[]
  created_at: string
  dispatched_at: string
}

export function GatePassDialog({
  open,
  onClose,
  godowns,
  products,
  customers,
  owners,
  summaryRows,
  approvalRequired,
  setGodowns,
  setProducts,
  setCustomers,
  setOwners,
  onSaved,
  onPrinted,
  editDraft,
}: {
  open: boolean
  onClose: () => void
  godowns: Godown[]
  products: Product[]
  customers: Party[]
  owners: Party[]
  packagingTypes: any[]
  summaryRows: any[]
  approvalRequired: boolean
  setGodowns: (g: Godown[]) => void
  setProducts: (p: Product[]) => void
  setCustomers: (p: Party[]) => void
  setOwners: (p: Party[]) => void
  setPackagingTypes: (p: any[]) => void
  /** Page sets the notice banner and reloads the register. */
  onSaved: (notice: string) => Promise<void> | void
  /** Page shows the print viewer for this posted pass. */
  onPrinted: (v: any) => void
  /** When set, the dialog edits this draft in place instead of creating. */
  editDraft?: {
    id: string
    pass_no?: string
    status?: string
    customer_id: string
    godown_id: string
    destination?: string | null
    notes?: string | null
    items?: { product_id: string; bags_count: number; net_weight_kg: number; remarks?: string | null; party_id?: string | null; packaging_type_id?: string | null }[]
  } | null
}) {
  const [customerId, setCustomerId] = React.useState("")
  const [godownId, setGodownId] = React.useState("")
  /** Manual gate pass number; empty = system assigns one automatically. */
  const [gatePassNo, setGatePassNo] = React.useState("")
  const [notes, setNotes] = React.useState("")
  const [items, setItems] = React.useState<{
    productId: string
    bags: number
    netWeight: number
    remarks: string
    ownerId: string
    packagingTypeId: string
  }[]>([{ productId: "", bags: 0, netWeight: 0, remarks: "", ownerId: "", packagingTypeId: "" }])
  const [error, setError] = React.useState("")
  const [isPending, setIsPending] = React.useState(false)
  const [isSavingDraft, setIsSavingDraft] = React.useState(false)
  const [showPostConfirm, setShowPostConfirm] = React.useState(false)
  const [draftPass, setDraftPass] = React.useState<GatePassRow | null>(null)
  const postGuard = React.useRef(false)
  // Ref guard (not just disabled state) so a fast double-click on
  // Save can never create two drafts before React re-renders.
  const saveGuard = React.useRef(false)
  // Draft created by a confirm-post attempt whose posting then failed
  // (e.g. stock guard): a retry must update THAT draft, not create a
  // second one — with a manual Gate Pass No the second create would
  // also fail as "already used" by the user's own failed attempt.
  const createdDraftIdRef = React.useRef<string | null>(null)
  // Duplicate guard for draft creation: one token per submission, so a
  // double-click / retry replays the created draft server-side.
  const createTokenRef = React.useRef<string | null>(null)

  React.useEffect(() => {
    if (!open) return
    if (editDraft) {
      setCustomerId(editDraft.customer_id)
      setGodownId(editDraft.godown_id)
      setGatePassNo(editDraft.pass_no ?? "")
      setNotes(editDraft.notes ?? "")
      setItems(
        (editDraft.items?.length ? editDraft.items : [{ product_id: products[0]?.id ?? "", bags_count: 0, net_weight_kg: 0 }]).map((it) => ({
          productId: it.product_id,
          bags: Number(it.bags_count) || 0,
          netWeight: Number(it.net_weight_kg) || 0,
          remarks: it.remarks ?? "",
          ownerId: it.party_id ?? "",
          packagingTypeId: it.packaging_type_id ?? "",
        })),
      )
      setError("")
      setIsPending(false)
      setIsSavingDraft(false)
      createdDraftIdRef.current = null
      setShowPostConfirm(false)
      setDraftPass(null)
      return
    }
    const finishedProds = products.filter((p) => p.category === "finished_seed" || p.category === "by_product")
    const targetGodown = godowns.find((g) => g.code === "GDN-02") ?? godowns[0]
    setCustomerId(customers[0]?.id ?? "")
    setGodownId(targetGodown?.id ?? "")
    setGatePassNo("")
    setNotes("")
    setItems([{
      productId: finishedProds[0]?.id ?? products[0]?.id ?? "",
      bags: 0,
      netWeight: 0,
      remarks: "",
      ownerId: "",
      packagingTypeId: ""
    }])
    setError("")
    setIsPending(false)
    setIsSavingDraft(false)
    createdDraftIdRef.current = null
    setShowPostConfirm(false)
    setDraftPass(null)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open ])

  const handleAddItem = () => {
    setItems((prev) => [
      ...prev,
      { productId: products[0]?.id || "", bags: 0, netWeight: 0, remarks: "", ownerId: "", packagingTypeId: "" },
    ])
  }

  const handleRemoveItem = (index: number) => {
    if (items.length <= 1) return
    setItems((prev) => prev.filter((_, i) => i !== index))
  }

  const handleItemChange = (index: number, field: string, value: any) => {
    setItems((prev) => prev.map((item, i) => (i === index ? { ...item, [field]: value } : item)))
  }

  const totalBags = items.reduce((sum, i) => sum + (Number(i.bags) || 0), 0)
  const totalWeight = items.reduce((sum, i) => sum + (Number(i.netWeight) || 0), 0)

  const draftPayload = () => ({
    customerId,
    godownId,
    gatePassNo: gatePassNo.trim() || undefined,
    // Delivery destination, bag type and packaging remarks were
    // removed from the form (client change): new passes send none
    // of them. Editing an old draft silently carries its existing
    // values (held in item state / editDraft) so history is kept.
    ...(editDraft ? { destination: editDraft.destination ?? undefined } : {}),
    notes: notes || undefined,
    items: items.map((it) => ({
      productId: it.productId,
      bags: Number(it.bags),
      netWeightKg: Number(it.netWeight),
      ...(editDraft
        ? { remarks: it.remarks || undefined, packagingTypeId: it.packagingTypeId || undefined }
        : {}),
      partyId: it.ownerId || undefined,
    })),
  })

  const handleIssueGatePass = (e: React.FormEvent) => {
    e.preventDefault()
    if (isPending || isSavingDraft || saveGuard.current) return
    if (!customerId) return setError("Select the customer / receiver before issuing a gate pass.")
    if (!godownId) return setError("Select the dispatch godown so stock is deducted from the right place.")
    for (let i = 0; i < items.length; i++) {
      const item = items[i]
      if (!item.productId) return setError(`Line ${i + 1}: select a product.`)
      if (!isPositive(Number(item.bags))) return setError(`Line ${i + 1}: bags must be greater than zero.`)
      if (!isPositive(Number(item.netWeight))) return setError(`Line ${i + 1}: net weight must be greater than zero.`)
      const ownerRow = summaryRows.find((r) => r.product_id === item.productId && r.godown_id === godownId && (r.party_id ?? null) === (item.ownerId || null))
      const available = Number(ownerRow?.balance_kg) || 0
      if (item.netWeight > available) {
        const prod = products.find((p) => p.id === item.productId)
        return setError(`Insufficient stock for ${prod?.name || "Product"}: ${available} kg available in this godown, but ${item.netWeight} kg requested. Reduce the quantity or pick another godown.`)
      }
    }
    setError("")
    const selectedCust = customers.find((c) => c.id === customerId)
    const selectedGodown = godowns.find((g) => g.id === godownId)
    const gatePassItems: GatePassItem[] = items.map((item, idx) => {
      const prod = products.find((p) => p.id === item.productId)
      return {
        id: `gpi-${Date.now()}-${idx}`,
        gate_pass_id: `gp-${Date.now()}`,
        product_id: item.productId,
        product_name: prod?.name || "Seed",
        bags_count: Number(item.bags),
        net_weight_kg: Number(item.netWeight),
        gross_weight_kg: Number(item.netWeight),
        remarks: item.remarks,
      }
    })
    setDraftPass({
      id: `gp-${Date.now()}`,
      pass_no: gatePassNo.trim(),
      date: new Date().toISOString(),
      customer_id: customerId,
      customer_name: selectedCust?.name,
      destination: editDraft?.destination ?? undefined,
      godown_id: godownId,
      godown_name: selectedGodown?.name,
      vehicle_no: "",
      driver_name: "",
      status: "posted",
      total_bags: totalBags,
      total_weight_kg: totalWeight,
      notes: notes || undefined,
      items: gatePassItems,
      created_at: new Date().toISOString(),
      dispatched_at: new Date().toISOString(),
    })
    setShowPostConfirm(true)
  }

  const handleSaveDraft = async () => {
    if (isPending || isSavingDraft || saveGuard.current || postGuard.current) return
    if (!customerId) return setError("Select the customer / receiver before saving a draft.")
    if (!godownId) return setError("Select the dispatch godown before saving a draft.")
    for (let i = 0; i < items.length; i++) {
      if (!items[i].productId) return setError(`Line ${i + 1}: select a product before saving a draft.`)
      if (!isPositive(Number(items[i].netWeight))) return setError(`Line ${i + 1}: net weight must be greater than zero before saving a draft.`)
    }
    setError("")
    saveGuard.current = true
    setIsSavingDraft(true)
    try {
      if (editDraft) {
        const updated = await updateGatePassDraft(editDraft.id, draftPayload())
        if (!updated.success) {
          setError(updated.error ?? "Could not save the gate pass changes.")
          return
        }
        await onSaved(editDraft.status === "awaiting_approval"
          ? `${(updated.data as any)?.pass_no || gatePassNo.trim() || editDraft.pass_no || "Gate pass"} updated — still awaiting approval, nothing has been deducted yet.`
          : `${(updated.data as any)?.pass_no || gatePassNo.trim() || editDraft.pass_no || "Gate pass"} updated — still a draft, nothing has been deducted yet.`)
        onClose()
        return
      }
      const created = await createGatePassDraft({ ...draftPayload(), clientToken: submissionToken(createTokenRef, "gatepass-draft") })
      if (!created.success || !(created.data as any)?.id) {
        setError(created.error ?? "Could not save the gate pass draft.")
        return
      }
      resetSubmissionToken(createTokenRef)
      await onSaved(`${(created.data as any).pass_no ?? "Gate pass"} saved as a draft — nothing has been deducted yet. Post it from the register when ready.`)
      onClose()
    } finally {
      setIsSavingDraft(false)
      saveGuard.current = false
    }
  }

  const handleConfirmPost = async () => {
    if (!draftPass || postGuard.current) return
    postGuard.current = true
    setIsPending(true)
    try {
      let created: { success: boolean; data?: any; error?: string }
      if (!editDraft && createdDraftIdRef.current) {
        const updated = await updateGatePassDraft(createdDraftIdRef.current, draftPayload())
        if (!updated.success) {
          setShowPostConfirm(false)
          setError(updated.error ?? "Could not save the gate pass changes.")
          return
        }
        created = { success: true, data: { id: createdDraftIdRef.current, pass_no: (updated.data as any)?.pass_no || gatePassNo.trim() } }
      } else if (editDraft) {
        const updated = await updateGatePassDraft(editDraft.id, draftPayload())
        if (!updated.success) {
          setShowPostConfirm(false)
          setError(updated.error ?? "Could not save the gate pass changes.")
          return
        }
        created = { success: true, data: { id: editDraft.id, pass_no: gatePassNo.trim() || editDraft.pass_no } }
      } else {
        created = await createGatePassDraft({ ...draftPayload(), clientToken: submissionToken(createTokenRef, "gatepass-draft") })
        if (!created.success || !(created.data as any)?.id) {
          // Close the confirm so the error is visible in the form banner
          // (it would otherwise sit behind the confirm overlay).
          setShowPostConfirm(false)
          setError(created.error ?? "Could not create the gate pass draft.")
          return
        }
        createdDraftIdRef.current = (created.data as any).id
      }
      const duplicateWarning = (created.data as any)?.duplicateOrderRefWarning as string | undefined
      const posted = await postGatePass((created.data as any).id, postToken("gatepass:post", (created.data as any).id))
      if (!posted.success) {
        setShowPostConfirm(false)
        setError(posted.error ?? "Could not post the gate pass.")
        return
      }
      const row: any = posted.data ?? created.data
      const notice =
        row.status === "awaiting_approval"
          ? `${row.pass_no} submitted for approval — stock will be deducted when it is approved.${duplicateWarning ? ` ${duplicateWarning}` : ""}`
          : `${row.pass_no} dispatched — ${formatWeight(row.total_weight_kg ?? draftPass.total_weight_kg)} deducted from ${draftPass.godown_name || "the godown"}.${duplicateWarning ? ` ${duplicateWarning}` : ""}`
      const fresh = await getGatePass((created.data as any).id)
      const serverRow: any = fresh.success ? fresh.data : row
      if (serverRow.status === "posted") {
        onPrinted({
          ...serverRow,
          customer_name: customers.find((x) => x.id === serverRow.customer_id)?.name ?? serverRow.customer_id,
          godown_name: godowns.find((x) => x.id === serverRow.godown_id)?.name ?? serverRow.godown_id,
          items: (serverRow.gate_pass_items ?? serverRow.items ?? []).map((it: any) => ({
            ...it,
            product_name: products.find((x) => x.id === it.product_id)?.name ?? "Not set",
          })),
        })
      }
      setShowPostConfirm(false)
      setDraftPass(null)
      resetSubmissionToken(createTokenRef)
      await onSaved(notice)
      onClose()
    } finally {
      setIsPending(false)
      postGuard.current = false
    }
  }

  if (!open) return null
  return (
    <>
      <Modal
        open={open}
        onClose={onClose}
        xl
        title={editDraft ? `Edit Gate Pass ${editDraft.pass_no ?? ""}`.trim() : "Issue Outward Gate Pass"}
        description="Upon authorization, stock is deducted from the godown inventory and an official A4 pass is generated."
      >
        <form onSubmit={handleIssueGatePass} className="space-y-4 text-xs">
          <AlertBanner tone="error" message={error} onDismiss={() => setError("")} />
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div>
              <label className="block font-medium text-foreground mb-1" htmlFor="customer-consignee">Customer / Consignee *</label>
              <div className="flex flex-wrap items-start gap-2"><select id="customer-consignee" title={customers.find((c) => c.id === customerId)?.name ?? ""}
                value={customerId}
                onChange={(e) => setCustomerId(e.target.value)}
                className="flex-1 min-w-0 px-2.5 py-2 rounded-lg bg-background border border-border text-foreground"
                required
              >
                {customers.map((c) => (
                  <option key={c.id} value={c.id}>
                    {c.name}
                  </option>
                ))}
              </select> <InlineAdd label="Party" fields={PARTY_FIELDS} createAction={async (v) => createParty({ code: v.code, name: v.name, type: v.type || "customer" })} onCreated={async (id) => { const r = await listParties(); if (r.success && Array.isArray(r.data)) { const list = r.data as any[]; setCustomers(list.filter((x) => x.type === "customer" || x.type === "both")); } setCustomerId(id); }} /></div>
            </div>

            <div>
              <label className="block font-medium text-foreground mb-1" htmlFor="dispatch-godown">Dispatch Godown *</label>
              <div className="flex flex-wrap items-start gap-2"><select id="dispatch-godown" title={godowns.find((g) => g.id === godownId)?.name ?? ""}
                value={godownId}
                onChange={(e) => setGodownId(e.target.value)}
                className="flex-1 min-w-0 px-2.5 py-2 rounded-lg bg-background border border-border text-foreground"
                required
              >
                {godowns.map((g) => (
                  <option key={g.id} value={g.id}>
                    {g.name}
                  </option>
                ))}
              </select> <InlineAdd label="Godown" fields={GODOWN_FIELDS} createAction={async (v) => createGodown({ code: v.code, name: v.name })} onCreated={async (id) => { const r = await listGodowns(); if (r.success && Array.isArray(r.data)) { const list = r.data as any[]; setGodowns(list); } setGodownId(id); }} /></div>
            </div>

            <div>
              <label className="block font-medium text-foreground mb-1" htmlFor="gate-pass-no">Gate Pass No</label>
              <input id="gate-pass-no" type="text" value={gatePassNo} onChange={(e) => setGatePassNo(e.target.value)} placeholder="Leave empty for auto number" className={inputClass} />
              <p className="mt-1 break-words text-muted-foreground">
                {editDraft
                  ? "This is the gate pass number on record — change it only if it is wrong."
                  : "Enter the gate pass number manually, or leave it empty and the system will assign one automatically."}
              </p>
            </div>

            <div>
              <label className="block font-medium text-foreground mb-1" htmlFor="gatepass-notes">Notes</label>
              <input id="gatepass-notes" type="text" value={notes} onChange={(e) => setNotes(e.target.value)} placeholder="Anything the pass should note" className={inputClass} />
            </div>
          </div>

          <div className="space-y-3 pt-2">
            <div className="flex items-center justify-between">
              <span className="text-xs font-bold text-foreground uppercase tracking-wider">Authorized Product Line Items</span>
              <button type="button" onClick={handleAddItem} className={`${secondaryButtonClass} inline-flex items-center gap-1.5`}>
                <Plus className="h-3 w-3" />
                <span>+ Add another product to this gate pass</span>
              </button>
            </div>
            <p className="text-xs text-muted-foreground">One gate pass can carry many products — add a line for each kind.</p>

            <div className="space-y-2">
              {items.map((item, idx) => {
                const ownerRow = item.productId ? summaryRows.find((r) => r.product_id === item.productId && r.godown_id === godownId && (r.party_id ?? null) === (item.ownerId || null)) : undefined
                const available = Number(ownerRow?.balance_kg) || 0
                return (
                  <div key={idx} className="grid grid-cols-1 sm:grid-cols-2 gap-2 p-2.5 rounded-lg bg-muted border border-border text-xs items-start">
                    <div className="sm:col-span-2">
                      <label className="block text-[10px] text-muted-foreground mb-0.5" htmlFor={`gatepass-item-product-${idx}`}>
                        Product * (Available: {formatWeight(available)})
                      </label>
                      <div className="flex flex-wrap items-start gap-2"><select id={`gatepass-item-product-${idx}`}
                        value={item.productId}
                        onChange={(e) => handleItemChange(idx, "productId", e.target.value)}
                        className="flex-1 min-w-0 px-2 py-1.5 rounded-md bg-background border border-border text-foreground"
                      >
                        {products.map((p) => (
                          <option key={p.id} value={p.id}>
                            {p.name}
                          </option>
                        ))}
                      </select> <InlineAdd label="Product" fields={PRODUCT_FIELDS} createAction={async (v) => createProduct({ code: v.code, name: v.name, category: v.category || "raw_seed" })} onCreated={async (id) => { const r = await listProducts(); if (r.success && Array.isArray(r.data)) { const list = r.data as any[]; setProducts(list); } handleItemChange(idx, "productId", id); }} /></div>
                    </div>

                    <div>
                      <label className="block text-[10px] text-muted-foreground mb-0.5" htmlFor={`bags-count-${idx}`}>Bags Count *</label>
                      <input id={`bags-count-${idx}`} type="number" value={item.bags} onChange={(e) => handleItemChange(idx, "bags", Number(e.target.value))} className="w-full px-2 py-1.5 rounded-md bg-background border border-border text-foreground font-mono" min="1" />
                    </div>

                    <div>
                      <label className="block text-[10px] text-muted-foreground mb-0.5" htmlFor={`net-wt-kg-${idx}`}>Net Wt (kg) *</label>
                      <input id={`net-wt-kg-${idx}`} type="number" value={item.netWeight} onChange={(e) => handleItemChange(idx, "netWeight", Number(e.target.value))} className="w-full px-2 py-1.5 rounded-md bg-background border border-border text-foreground font-mono" min="1" />
                    </div>

                    <div>
                      <label className="block text-[10px] text-muted-foreground mb-0.5" htmlFor={`stock-owner-${idx}`}>Stock owner</label>
                      <div className="flex flex-wrap items-start gap-2"><select id={`stock-owner-${idx}`}
                        value={item.ownerId}
                        onChange={(e) => handleItemChange(idx, "ownerId", e.target.value)}
                        className="flex-1 min-w-0 px-2 py-1.5 rounded-md bg-background border border-border text-foreground"
                      >
                        <option value="">Company stock</option>
                        {owners.map((o) => (
                          <option key={o.id} value={o.id}>
                            {o.name}
                          </option>
                        ))}
                      </select> <InlineAdd label="Party" fields={PARTY_FIELDS} createAction={async (v) => createParty({ code: v.code, name: v.name, type: v.type || "customer" })} onCreated={async (id) => { const r = await listParties(); if (r.success && Array.isArray(r.data)) { const list = r.data as any[]; setOwners(list); } handleItemChange(idx, "ownerId", id); }} /></div>
                    </div>

                    {items.length > 1 && (
                      <div className="flex items-end justify-end">
                        <button type="button" onClick={() => handleRemoveItem(idx)} className="p-1 text-destructive hover:bg-destructive/10 rounded cursor-pointer" title="Delete Row">
                          <Trash2 className="h-3.5 w-3.5" />
                        </button>
                      </div>
                    )}
                    <div className="sm:col-span-2 text-[11px] text-muted-foreground">
                      Line {idx + 1}: <strong className="text-foreground">{formatWeight(Number(item.netWeight) || 0)}</strong>
                      {Number(item.bags) > 0 && (
                        <> — {kgPerBag(Number(item.netWeight) || 0, Number(item.bags)).toFixed(2)} kg per bag</>
                      )}
                      {available > 0 && <> — {formatWeight(available)} available in this godown</>}
                    </div>
                  </div>
                )
              })}
            </div>
          </div>

          <div className="p-3 rounded-lg bg-blue-500/10 border border-blue-500/20 flex items-center justify-between text-xs">
            <div>
              <span className="text-muted-foreground">Total Bags Cleared: </span>
              <strong className="text-foreground font-mono">{formatBags(totalBags)}</strong>
            </div>
            <div>
              <span className="text-muted-foreground">Total Dispatched Weight: </span>
              <strong className="text-blue-600 dark:text-blue-400 font-mono text-sm">{formatWeight(totalWeight)}</strong>
            </div>
          </div>

          <div className="flex items-center justify-end gap-3 pt-2">
            <button type="button" onClick={onClose} className={secondaryButtonClass}>Cancel</button>
            <button type="button" onClick={() => void handleSaveDraft()} disabled={isPending || isSavingDraft} className="inline-flex items-center gap-1.5 px-5 py-2 rounded-lg bg-card border border-border text-foreground text-xs font-bold cursor-pointer disabled:opacity-60 disabled:cursor-not-allowed">
              {isSavingDraft ? <SubmitSpinner /> : null}
              <span>{isSavingDraft ? "Saving…" : editDraft ? "Save changes" : "Save as draft"}</span>
            </button>
            {editDraft?.status !== "awaiting_approval" && (
            <button type="submit" disabled={isPending || isSavingDraft} className={primaryButtonClass}>
              {isPending ? <SubmitSpinner /> : <CheckCircle2 className="h-4 w-4" />}
              <span>{isPending ? "Authorizing…" : "Authorize & Deduct Stock"}</span>
            </button>
            )}
          </div>
        </form>
      </Modal>
      <ConfirmDialog
        open={showPostConfirm}
        title="Authorize this gate pass?"
        description={draftPass ? (approvalRequired ? `Submitting will send ${draftPass.pass_no || "this pass"} for owner_admin approval — no stock moves until it is approved.${draftPass.pass_no ? "" : " A pass number is assigned automatically."}` : `Posting will deduct ${formatWeight(draftPass.total_weight_kg)} (${formatBags(draftPass.total_bags)}) from ${draftPass.godown_name || "the dispatch godown"}.${draftPass.pass_no ? ` Gate Pass No ${draftPass.pass_no} will be used.` : " A pass number is assigned automatically."} A posted pass can only be changed by reversal.`) : ""}
        confirmLabel={approvalRequired ? "Submit for Approval" : "Authorize & Deduct Stock"}
        pending={isPending}
        onConfirm={handleConfirmPost}
        onCancel={() => { setShowPostConfirm(false); setDraftPass(null) }}
      />
    </>
  )
}
