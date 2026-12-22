"use client"

import { submissionToken, resetSubmissionToken } from "@/lib/idempotency"

import * as React from "react"
import {
  ShoppingCart,
  Plus,
  Building2,
  DollarSign,
  Package,
} from "lucide-react"
import { listPurchases, postPurchase, reversePurchase, deletePurchaseDraft, listPurchaseReturns, createPurchaseReturn, postPurchaseReturn, deletePurchaseReturnDraft, allocatePayment, listCashAccounts, getPurchasesInitData, updatePurchaseDraft, editPostedPurchase, updatePurchaseReturnDraft, editPostedPurchaseReturn, reversePurchaseReturn, reverseVendorPayment, editPostedVendorPayment } from "@/app/actions/finance"
import { listParties, listGodowns, listProducts } from "@/app/actions/masters"
import { PurchasePrint } from "@/components/print/purchase-print"
import { PurchaseVoucher, Party, Godown, Product } from "@/lib/types/database"
import { formatCurrency, formatWeight, formatDate } from "@/lib/utils"
import {
  AlertBanner,
  EmptyState,
  FilterBanner,
  ReversalDialog,
  ConfirmDialog,
  getUrlFilter,
} from "@/components/erp-ui"
import { PurchaseDialog } from "@/components/purchase-dialog"
import { PostedEditDialog, type PostedEditValues } from "@/components/posted-edit-dialog"
import { PurchasesSkeleton } from "@/components/route-skeletons"
import { PrintButton } from "@/components/print/print-button"

export default function PurchasesPage() {
  const [purchases, setPurchases] = React.useState<PurchaseVoucher[]>([])
  const [vendors, setVendors] = React.useState<Party[]>([])
  const [godowns, setGodowns] = React.useState<Godown[]>([])
  const [products, setProducts] = React.useState<Product[]>([])

  // Modal
  const [isModalOpen, setIsModalOpen] = React.useState(false)
  const [isLoading, setIsLoading] = React.useState(true)
  const [formError, setFormError] = React.useState("")
  const [formNotice, setFormNotice] = React.useState("")
  const [isPending, setIsPending] = React.useState(false)
  const [reversalTarget, setReversalTarget] = React.useState<PurchaseVoucher | null>(null)
  const [isReversing, setIsReversing] = React.useState(false)
  const [drillFilter, setDrillFilter] = React.useState<string | null>(null)
  const [returns, setReturns] = React.useState<any[]>([])
  const [deletePurchaseTarget, setDeletePurchaseTarget] = React.useState<any | null>(null)
  const [deleteReturnTarget, setDeleteReturnTarget] = React.useState<any | null>(null)
  const [postingPurchaseId, setPostingPurchaseId] = React.useState<string | null>(null)
  const [draftDeleting, setDraftDeleting] = React.useState(false)
  const [retPurchaseId, setRetPurchaseId] = React.useState("")
  const [retQty, setRetQty] = React.useState<number>(0)
  const [retPrice, setRetPrice] = React.useState<number>(0)
  const [retReason, setRetReason] = React.useState("")
  const [retPending, setRetPending] = React.useState(false)
  const [retPostPending, setRetPostPending] = React.useState<string | null>(null)
  const [draftPostPending, setDraftPostPending] = React.useState<string | null>(null)
  const [cashAccounts, setCashAccounts] = React.useState<any[]>([])
  const [payCashAccountId, setPayCashAccountId] = React.useState("")
  const [payAccountKind, setPayAccountKind] = React.useState<"cash" | "bank" | "online">("cash")
  const [payPurchaseId, setPayPurchaseId] = React.useState("")
  const [payAmount, setPayAmount] = React.useState<number>(0)
  const [payPending, setPayPending] = React.useState(false)
  const [vendorPayments, setVendorPayments] = React.useState<any[]>([])
  const [rowEdit, setRowEdit] = React.useState<any | null>(null)
  const [rowEditPending, setRowEditPending] = React.useState(false)
  const [rowEditError, setRowEditError] = React.useState("")
  const rowEditTokenRef = React.useRef<string | null>(null)
  const [returnReverseTarget, setReturnReverseTarget] = React.useState<any | null>(null)
  const [returnReversing, setReturnReversing] = React.useState(false)
  const [paymentReverseTarget, setPaymentReverseTarget] = React.useState<any | null>(null)
  const [paymentReversing, setPaymentReversing] = React.useState(false)
  const returnTokenRef = React.useRef<string | null>(null)
  const payTokenRef = React.useRef<string | null>(null)
  // Purchase lines: the form submits N lines (server already accepted
  // items[]); each line is one seed product with its own qty/price.
  const [page, setPage] = React.useState(1)
  const [printPurchase, setPrintPurchase] = React.useState<PurchaseVoucher | null>(null)
  const [totalPurchases, setTotalPurchases] = React.useState(0)
  const pageSize = 50
  const hasLoadedRef = React.useRef(false)

  const loadData = React.useCallback(async () => {
    if (!hasLoadedRef.current) {
      setIsLoading(true)
    }
    try {
      const initRes = await getPurchasesInitData({ page, pageSize })
      if (!initRes.success) {
        setFormError(initRes.error ?? "Could not load purchase data.")
        return
      }
      const data = initRes.data as any
      const partyList = (Array.isArray(data.parties) ? data.parties : []) as Party[]
      const godownList = (Array.isArray(data.godowns) ? data.godowns : []) as Godown[]
      const productList = (Array.isArray(data.products) ? data.products : []) as Product[]
      setCashAccounts(Array.isArray(data.cashAccounts) ? data.cashAccounts : [])
      setVendors(partyList.filter((x) => x.type === "supplier" || x.type === "both"))
      setGodowns(godownList); setProducts(productList)
      setReturns(Array.isArray(data.returns) ? data.returns : [])
      setVendorPayments(Array.isArray(data.vendorPayments) ? data.vendorPayments : [])
      const pu = data.purchases
      const puRows = Array.isArray(pu) ? pu : ((pu as any)?.rows ?? [])
      setTotalPurchases(Array.isArray(pu) ? pu.length : Number((pu as any)?.total ?? 0))
      setPurchases((puRows as any[]).map((row: any) => ({
        ...row,
        vendor_name: partyList.find((x) => x.id === row.vendor_id)?.name ?? "Not set",
        godown_name: godownList.find((x) => x.id === row.godown_id)?.name ?? "Not set",
        items: (row.purchase_items ?? row.items ?? []).map((it: any) => ({
          ...it, product_name: productList.find((x) => x.id === it.product_id)?.name ?? "Not set",
        })),
      })))
    } catch (err) {
      setFormError(err instanceof Error ? err.message : "Could not load purchase data.")
    } finally {
      hasLoadedRef.current = true
      setIsLoading(false)
    }
  }, [page])

  // Mount load: without this the page never leaves its skeleton —
  // isLoading starts true and only post-action handlers reloaded before.
  // Dashboard drill-down links (?filter=payable) apply on mount too.
  React.useEffect(() => { loadData(); setDrillFilter(getUrlFilter()) }, [loadData])

  // Pay-section account default only. The purchase dialog owns its own
  // payment-account state now (see PurchaseDialog).
  React.useEffect(() => {
    if (cashAccounts.length > 0 && !payCashAccountId) {
      const first = cashAccounts.find((a) => a.account_kind === payAccountKind) ?? cashAccounts[0]
      if (first) { setPayCashAccountId(first.id); setPayAccountKind(first.account_kind) }
    }
  }, [cashAccounts, payCashAccountId, payAccountKind])


  const handlePostDraftPurchase = async (purchaseId: string) => {
    if (draftPostPending) return
    setDraftPostPending(purchaseId)
    try {
      const res = await postPurchase(purchaseId)
      if (!res.success) { setFormError(res.error ?? "Could not post the purchase."); return }
      setFormNotice(`Purchase ${(res.data as any)?.purchase_no ?? ""} posted — vendor payable recorded.`)
      await loadData()
    } finally { setDraftPostPending(null) }
  }

  const handlePostPurchaseDraft = async (p: any) => {
    if (postingPurchaseId) return
    setPostingPurchaseId(p.id)
    try {
      const res = await postPurchase(p.id)
      if (!res.success) { setFormError(res.error ?? "Could not post the purchase."); return }
      setFormNotice(`Purchase ${p.purchase_no} posted — stock and vendor payable updated.`)
      await loadData()
    } finally { setPostingPurchaseId(null) }
  }

  const handleDeletePurchaseDraft = async () => {
    if (!deletePurchaseTarget || draftDeleting) return
    setDraftDeleting(true)
    try {
      const res = await deletePurchaseDraft(deletePurchaseTarget.id)
      if (!res.success) { setFormError(res.error ?? "Could not delete the purchase draft."); setDeletePurchaseTarget(null); return }
      setFormNotice(`Purchase draft ${deletePurchaseTarget.purchase_no} deleted.`)
      setDeletePurchaseTarget(null)
      await loadData()
    } finally { setDraftDeleting(false) }
  }

  const handleDeleteReturnDraft = async () => {
    if (!deleteReturnTarget || draftDeleting) return
    setDraftDeleting(true)
    try {
      const res = await deletePurchaseReturnDraft(deleteReturnTarget.id)
      if (!res.success) { setFormError(res.error ?? "Could not delete the return draft."); setDeleteReturnTarget(null); return }
      setFormNotice(`Purchase return draft ${deleteReturnTarget.return_no} deleted.`)
      setDeleteReturnTarget(null)
      await loadData()
    } finally { setDraftDeleting(false) }
  }

  const handlePurchaseReturn = async (e: React.FormEvent) => {
    e.preventDefault()
    if (retPending) return
    const purchase = purchases.find((x) => x.id === retPurchaseId)
    const firstItem = (purchase as any)?.purchase_items?.[0] ?? (purchase as any)?.items?.[0]
    if (!purchase || !firstItem) return setFormError("Select a posted purchase with at least one line to return.")
    if (!retReason.trim()) return setFormError("A reason is required for a purchase return.")
    if (!(retQty > 0) || retPrice < 0) return setFormError("Return quantity must be > 0 and price cannot be negative.")
    setRetPending(true)
    try {
      const res = await createPurchaseReturn({
        purchaseId: retPurchaseId, reason: retReason.trim(), clientToken: submissionToken(returnTokenRef, "purchasereturn"),
        items: [{ purchaseItemId: firstItem.id, quantity: retQty, unitPrice: retPrice }],
      })
      if (!res.success) {
        setFormError(res.error ?? "Could not record the purchase return.")
        return
      }
      // B6: a return only takes effect when posted (stock out, vendor
      // credit, purchase balance). Post it now; if posting fails the
      // return stays a draft and the notice says so plainly.
      const createdReturn: any = res.data
      const postedReturn = await postPurchaseReturn(createdReturn.id)
      if (!postedReturn.success) {
        setFormNotice(`Purchase return ${createdReturn.return_no ?? ""} saved as a draft awaiting posting — posting failed: ${postedReturn.error ?? "unknown error"}. Post it from the draft returns list below.`)
      } else {
        setFormNotice(`Purchase return ${(postedReturn.data as any)?.return_no ?? createdReturn.return_no ?? ""} posted — stock out and vendor credit applied against ${purchase.purchase_no}.`)
      }
      resetSubmissionToken(returnTokenRef)
      await loadData()
    } finally {
      setRetPending(false)
    }
  }

  const handlePostDraftReturn = async (returnId: string) => {
    if (retPostPending) return
    setRetPostPending(returnId)
    try {
      const res = await postPurchaseReturn(returnId)
      if (!res.success) { setFormError(res.error ?? "Could not post the purchase return."); return }
      setFormNotice(`Purchase return ${(res.data as any)?.return_no ?? ""} posted — stock out and vendor credit applied.`)
      await loadData()
    } finally { setRetPostPending(null) }
  }

  const handlePayPurchase = async (e: React.FormEvent) => {
    e.preventDefault()
    if (payPending) return
    const purchase = purchases.find((x) => x.id === payPurchaseId)
    if (!purchase || purchase.status !== "posted") return setFormError("Select a posted purchase to pay.")
    if (!(payAmount > 0)) return setFormError("Payment amount must be greater than zero.")
    if (payAmount > Number(purchase.balance_amount)) return setFormError(`Payment (${formatCurrency(payAmount)}) exceeds the purchase balance (${formatCurrency(Number(purchase.balance_amount))}).`)
    if (!payCashAccountId) return setFormError("Select a cash account for this payment.")
    setPayPending(true)
    try {
      const res = await allocatePayment({
        vendorId: purchase.vendor_id, cashAccountId: payCashAccountId, account: payAccountKind,
        amount: payAmount, settlementKind: "purchase", clientToken: submissionToken(payTokenRef, "vendorpay"),
        allocations: [{ targetType: "purchase", targetId: purchase.id, amount: payAmount }],
      })
      if (!res.success) { setFormError(res.error ?? "Could not record the payment."); return }
      setFormNotice(`Paid ${formatCurrency(payAmount)} against ${purchase.purchase_no}. Remaining balance: ${formatCurrency(Number(purchase.balance_amount) - payAmount)}.`)
      resetSubmissionToken(payTokenRef)
      await loadData()
    } finally { setPayPending(false) }
  }

  // Spec §1.1: reversal never deletes. The invoice stays visible as
  // "reversed" and the payable added by it is unwound from the vendor.
  // Note: this prototype's purchases do not add stock, so no stock row
  // is unwound here — stock-linked purchase receipt lands in Phase 2.
  const handleConfirmReversal = async (reasonCode: string, reason: string) => {
    if (!reversalTarget || isReversing) return
    setIsReversing(true)
    try {
      const res = await reversePurchase(reversalTarget.id, `${reasonCode}: ${reason}`)
      if (!res.success) {
        setFormError(res.error ?? "Could not reverse the purchase.")
        return
      }
      setFormNotice(`${reversalTarget.purchase_no} reversed — vendor payable unwound. Reason recorded: ${reasonCode}.`)
      setReversalTarget(null)
      await loadData()
    } finally {
      setIsReversing(false)
    }
  }

  const openRowEdit = (cfg: any) => {
    resetSubmissionToken(rowEditTokenRef)
    setRowEditError("")
    setRowEdit(cfg)
  }

  const purchaseItemsOf = (row: any) => (row.purchase_items ?? row.items ?? []) as any[]

  const openPurchaseEdit = (row: any) => {
    const items = purchaseItemsOf(row)
    const singleSeed = items.length === 1 && items[0].item_type === "seed"
    const posted = row.status === "posted"
    openRowEdit({
      kind: "purchase", row, singleSeed,
      title: `Edit purchase ${row.purchase_no}`,
      description: posted
        ? "Saving creates a corrected purchase and reverses this one with your reason — stock and vendor payable are reversed and re-posted. Blocked while payments or posted returns stand against it."
        : "Draft purchase — saving updates it in place; no stock or payable has moved yet.",
      requireReason: posted,
      fields: [
        { key: "vendorId", label: "Supplier / grower", type: "select", required: true,
          options: vendors.map((v) => ({ value: v.id, label: v.name })) },
        { key: "godownId", label: "Godown", type: "select",
          options: [{ value: "", label: "No godown (bill only)" }, ...godowns.map((g) => ({ value: g.id, label: g.name }))] },
        { key: "invoiceRef", label: "Invoice ref" },
        { key: "receiptStatus", label: "Receipt status", type: "select",
          options: [{ value: "received", label: "Received (stock moves)" }, { value: "bill_only", label: "Bill only (payable only)" }] },
        ...(singleSeed ? [
          { key: "productId", label: "Product", type: "select" as const, required: true,
            options: products.map((pr) => ({ value: pr.id, label: pr.name })) },
          { key: "quantity", label: "Quantity (kg)", type: "number" as const, required: true, min: 0 },
          { key: "unitPrice", label: "Unit price (PKR/kg)", type: "number" as const, required: true, min: 0 },
          { key: "bagsCount", label: "Bags", type: "number" as const, min: 0 },
        ] : []),
        { key: "discountAmount", label: "Discount (PKR)", type: "number", min: 0,
          hint: singleSeed ? undefined : `This purchase has ${items.length} line(s); lines are preserved exactly, only the header fields here change.` },
        { key: "taxAmount", label: "Tax (PKR)", type: "number", min: 0 },
        { key: "notes", label: "Notes" },
      ],
      initial: {
        vendorId: row.vendor_id ?? "", godownId: row.godown_id ?? "",
        invoiceRef: row.invoice_ref ?? "", receiptStatus: row.receipt_status ?? "received",
        productId: singleSeed ? (items[0].product_id ?? "") : "",
        quantity: singleSeed ? String(items[0].quantity ?? 0) : "",
        unitPrice: singleSeed ? String(items[0].unit_price ?? 0) : "",
        bagsCount: singleSeed ? String(items[0].bags_count ?? 0) : "",
        discountAmount: String(row.discount_amount ?? 0), taxAmount: String(row.tax_amount ?? 0),
        notes: row.notes ?? "",
      },
    })
  }

  const openReturnEdit = (row: any) => {
    const lines = (row.purchase_return_items ?? []) as any[]
    const first = lines[0] ?? {}
    const posted = row.status === "posted"
    openRowEdit({
      kind: "return", row,
      title: `Edit purchase return ${row.return_no}`,
      description: posted
        ? "Saving reverses this return and posts a corrected one — stock and vendor credit are reversed and re-posted."
        : "Draft return — saving updates it in place; nothing has moved yet.",
      requireReason: posted,
      fields: [
        { key: "quantity", label: "Return quantity (kg)", type: "number", required: true, min: 0,
          hint: lines.length > 1 ? `This return has ${lines.length} lines; the corrected return will carry the first line only.` : undefined },
        { key: "unitPrice", label: "Unit price (PKR/kg)", type: "number", required: true, min: 0 },
        { key: "returnReason", label: "Return reason", required: true },
      ],
      initial: {
        quantity: String(first.quantity ?? 0), unitPrice: String(first.unit_price ?? 0),
        returnReason: row.reason ?? "",
      },
    })
  }

  const openPaymentEdit = (row: any) => {
    openRowEdit({
      kind: "payment", row,
      title: `Edit vendor payment ${row.payment_no}`,
      description: "Saving reverses this payment and posts a corrected one with your reason — cash and vendor payable are reversed and re-posted. Allocations are kept (trimmed from the last if the amount is smaller).",
      requireReason: true,
      fields: [
        { key: "amount", label: "Amount (PKR)", type: "number", required: true, min: 0 },
        { key: "cashAccountId", label: "Paid from account", type: "select", required: true,
          options: cashAccounts.map((a: any) => ({ value: a.id, label: `${a.code} — ${a.name} (${a.account_kind})` })) },
        { key: "referenceNo", label: "Reference" },
        { key: "notes", label: "Notes" },
      ],
      initial: {
        amount: String(row.amount ?? ""), cashAccountId: row.cash_account_id ?? "",
        referenceNo: row.reference_no ?? "", notes: row.notes ?? "",
      },
    })
  }

  const handleRowEditSave = async (values: PostedEditValues, reason: string) => {
    if (!rowEdit || rowEditPending) return
    setRowEditPending(true)
    setRowEditError("")
    try {
      const row = rowEdit.row
      let res: { success: boolean; data?: any; error?: string }
      if (rowEdit.kind === "purchase") {
        const items = rowEdit.singleSeed
          ? [{ itemType: "seed" as const, productId: values.productId, quantity: Number(values.quantity), unitPrice: Number(values.unitPrice), bagsCount: Number(values.bagsCount) || 0 }]
          : undefined
        const header = {
          vendorId: values.vendorId, godownId: values.godownId || null,
          invoiceRef: values.invoiceRef || undefined,
          receiptStatus: values.receiptStatus as "received" | "bill_only",
          discountAmount: Number(values.discountAmount) || 0,
          taxAmount: Number(values.taxAmount) || 0, notes: values.notes || undefined,
        }
        if (row.status === "posted") {
          res = await editPostedPurchase(row.id, { ...header, items, reason, clientToken: submissionToken(rowEditTokenRef, "purchase-edit") })
          if (res.success) setFormNotice(`Purchase ${row.purchase_no} corrected — new purchase ${res.data?.corrected?.purchase_no ?? ""} posted, original reversed.`)
        } else {
          const draftItems = items ?? purchaseItemsOf(row).map((it: any) => ({
            itemType: it.item_type, productId: it.product_id ?? null,
            packagingTypeId: it.packaging_type_id ?? null, quantity: Number(it.quantity) || 0,
            bagsCount: Number(it.bags_count) || 0, unit: it.unit ?? "kg", unitPrice: Number(it.unit_price) || 0,
          }))
          res = await updatePurchaseDraft(row.id, { ...header, items: draftItems })
          if (res.success) setFormNotice(`Purchase draft ${row.purchase_no} updated.`)
        }
      } else if (rowEdit.kind === "return") {
        const lines = (row.purchase_return_items ?? []) as any[]
        const items = [{ purchaseItemId: lines[0]?.purchase_item_id, quantity: Number(values.quantity), unitPrice: Number(values.unitPrice) }]
        if (row.status === "posted") {
          res = await editPostedPurchaseReturn(row.id, { returnReason: values.returnReason, items, reason, clientToken: submissionToken(rowEditTokenRef, "return-edit") })
          if (res.success) setFormNotice(`Purchase return ${row.return_no} corrected — new return ${res.data?.corrected?.return_no ?? ""} posted, original reversed.`)
        } else {
          res = await updatePurchaseReturnDraft(row.id, { reason: values.returnReason, items })
          if (res.success) setFormNotice(`Purchase return draft ${row.return_no} updated.`)
        }
      } else {
        const acct = cashAccounts.find((a: any) => a.id === values.cashAccountId)
        if (!acct) { setRowEditError("Select a cash account."); return }
        res = await editPostedVendorPayment(row.id, {
          amount: Number(values.amount), cashAccountId: values.cashAccountId,
          account: acct.account_kind, referenceNo: values.referenceNo || undefined,
          notes: values.notes || undefined, reason,
          clientToken: submissionToken(rowEditTokenRef, "vendorpay-edit"),
        })
        if (res.success) setFormNotice(`Vendor payment ${row.payment_no} corrected — new payment ${res.data?.corrected?.payment_no ?? ""} posted, original reversed.`)
      }
      if (!res.success) { setRowEditError(res.error ?? "Could not save the edit."); return }
      resetSubmissionToken(rowEditTokenRef)
      setRowEdit(null)
      await loadData()
    } finally { setRowEditPending(false) }
  }

  const handleReturnReverse = async (reasonCode: string, reason: string) => {
    if (!returnReverseTarget || returnReversing) return
    setReturnReversing(true)
    try {
      const res = await reversePurchaseReturn(returnReverseTarget.id, `${reasonCode}: ${reason}`)
      if (!res.success) { setFormError(res.error ?? "Could not delete the purchase return."); return }
      setFormNotice(`Purchase return ${returnReverseTarget.return_no} deleted — stock and vendor credit reversed.`)
      setReturnReverseTarget(null)
      await loadData()
    } finally { setReturnReversing(false) }
  }

  const handlePaymentReverse = async (reasonCode: string, reason: string) => {
    if (!paymentReverseTarget || paymentReversing) return
    setPaymentReversing(true)
    try {
      const res = await reverseVendorPayment(paymentReverseTarget.id, `${reasonCode}: ${reason}`)
      if (!res.success) { setFormError(res.error ?? "Could not delete the vendor payment."); return }
      setFormNotice(`Vendor payment ${paymentReverseTarget.payment_no} deleted — cash and vendor payable reversed.`)
      setPaymentReverseTarget(null)
      await loadData()
    } finally { setPaymentReversing(false) }
  }

  const visiblePurchases = drillFilter === "payable"
    ? purchases.filter((p) => p.status === "posted" && p.balance_amount > 0)
    : purchases

  if (isLoading) return <PurchasesSkeleton />

  return (
    <div className="space-y-6">
      <FilterBanner filter={drillFilter} onClear={() => setDrillFilter(null)} />
      <AlertBanner tone="error" message={formError} onDismiss={() => setFormError("")} />
      <AlertBanner tone="success" message={formNotice} onDismiss={() => setFormNotice("")} />
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
        <div>
          <h1 className="text-2xl font-black tracking-tight text-foreground flex items-center gap-2">
            <ShoppingCart className="h-6 w-6 text-emerald-500" />
            Purchases
          </h1>
        </div>

        <button
          type="button"
          onClick={() => setIsModalOpen(true)}
          className="inline-flex items-center gap-1.5 px-4 py-2.5 rounded-lg bg-emerald-600 hover:bg-emerald-500 text-white text-xs font-semibold shadow-xs transition-colors cursor-pointer"
        >
          <Plus className="h-4 w-4" />
          <span>New Purchase Invoice</span>
        </button>
      </div>

      {/* Purchases Table */}
      <div className="expensive-card p-5">
        <div className="flex items-center justify-between mb-4">
          <h2 className="text-sm font-bold text-foreground flex items-center gap-2">
            <Building2 className="h-4 w-4 text-emerald-500" />
            Invoices ({visiblePurchases.length})
          </h2>
        </div>

        <div className="overflow-x-auto">
          <table className="w-full text-left border-collapse text-xs min-w-[720px]">
            <thead>
              <tr className="border-b border-border text-muted-foreground uppercase text-[10px] font-bold">
                <th className="pb-3 font-bold">Purchase No</th>
                <th className="pb-3 font-bold">Date</th>
                <th className="pb-3 font-bold">Supplier / Grower</th>
                <th className="pb-3 font-bold">Invoice Ref</th>
                <th className="pb-3 font-bold text-right">Total Payable</th>
                <th className="pb-3 font-bold text-right">Paid Amount</th>
                <th className="pb-3 font-bold text-right">Remaining Balance</th>
                <th className="pb-3 font-bold text-center">Status</th>
                <th className="pb-3 font-bold text-center">Actions</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-border">
              {visiblePurchases.length === 0 && (
                <tr>
                  <td colSpan={9} className="py-4">
                    <EmptyState
                      title={drillFilter === "payable" ? "No outstanding vendor balances" : "No purchase vouchers recorded yet"}
                      hint={drillFilter === "payable" ? "Every posted purchase is fully paid." : "Record your first purchase."}
                      actionLabel="New Purchase Invoice"
                      onAction={() => setIsModalOpen(true)}
                    />
                  </td>
                </tr>
              )}
              {visiblePurchases.map((p) => (
                <tr key={p.id} className="hover:bg-muted transition-colors">
                  <td className="py-3 font-mono font-bold text-foreground">{p.purchase_no}</td>
                  <td className="py-3 text-muted-foreground">{formatDate(p.date)}</td>
                  <td className="py-3 font-semibold text-foreground">{p.vendor_name}</td>
                  <td className="py-3 font-mono text-muted-foreground">{p.invoice_ref || "-"}</td>
                  <td className="py-3 text-right font-black text-foreground">{formatCurrency(p.total_amount)}</td>
                  <td className="py-3 text-right font-semibold text-emerald-600 dark:text-emerald-400">
                    {formatCurrency(p.paid_amount)}
                  </td>
                  <td className="py-3 text-right font-bold text-amber-500 font-mono">
                    {formatCurrency(p.balance_amount)}
                  </td>
                  <td className="py-3 text-center">
                    <span className={p.status === "reversed" ? "px-2 py-0.5 rounded-md bg-red-500/15 text-red-600 dark:text-red-400 text-[10px] font-bold uppercase" : p.status === "draft" ? "px-2 py-0.5 rounded-md bg-amber-500/15 text-amber-600 dark:text-amber-400 text-[10px] font-bold uppercase" : "px-2 py-0.5 rounded-md bg-emerald-500/15 text-emerald-600 dark:text-emerald-400 text-[10px] font-bold uppercase"}>
                      {p.status === "reversed" ? "Reversed" : p.status === "draft" ? "Draft" : "Posted"}
                    </span>
                  </td>
                  <td className="py-3 text-center">
                    <button type="button" disabled={p.status !== "posted"} onClick={() => setPrintPurchase(p)} title={p.status === "posted" ? "Print purchase invoice" : "Printing is available only for posted purchases"} className="px-2 py-1 rounded-md bg-card hover:bg-muted border border-border text-[11px] font-semibold cursor-pointer disabled:opacity-50">Print</button>
                    {p.status === "posted" && Number(p.balance_amount) > 0 && (
                      <button
                        type="button"
                        onClick={() => { setPayPurchaseId(p.id); setPayAmount(Number(p.balance_amount)) }}
                        className="px-2 py-1 rounded-md bg-emerald-500/10 hover:bg-emerald-500/20 text-emerald-600 dark:text-emerald-400 text-[11px] font-semibold cursor-pointer"
                        title="Pay this posted purchase now"
                      >
                        Pay
                      </button>
                    )}
                    {p.status === "draft" && (
                      <button
                        type="button"
                        onClick={() => void handlePostPurchaseDraft(p)}
                        disabled={postingPurchaseId === p.id}
                        className="px-2 py-1 rounded-md bg-emerald-500/10 hover:bg-emerald-500/20 text-emerald-600 dark:text-emerald-400 text-[11px] font-semibold cursor-pointer disabled:opacity-60"
                        title="Post this draft: stock and vendor payable update"
                      >
                        Post
                      </button>
                    )}
                    {(p.status === "draft" || p.status === "posted") && (
                      <button type="button" onClick={() => openPurchaseEdit(p)} className="px-2 py-1 rounded-md hover:bg-muted text-[11px] font-semibold cursor-pointer" title={p.status === "posted" ? "Edit this posted purchase — a corrected purchase is posted and this one reversed" : "Edit this draft"}>Edit</button>
                    )}
                    {p.status === "draft" && (
                      <button
                        type="button"
                        onClick={() => setDeletePurchaseTarget(p)}
                        className="px-2 py-1 rounded-md hover:bg-red-500/10 text-red-600 dark:text-red-400 text-[11px] font-semibold cursor-pointer"
                        title="Delete this draft"
                      >
                        Delete
                      </button>
                    )}
                    {p.status === "posted" && (
                      <button
                        type="button"
                        onClick={() => setReversalTarget(p)}
                        className="px-2 py-1 rounded-md hover:bg-red-500/10 text-red-600 dark:text-red-400 text-[11px] font-semibold cursor-pointer"
                        title="Delete this posted purchase — stock and vendor balance are reversed (requires a reason)"
                      >
                        Delete
                      </button>
                    )}
                  </td>
                </tr>
              ))}

            </tbody>
          </table>
        </div>
        <div className="mt-4 flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground">
          <span>Showing {visiblePurchases.length === 0 ? 0 : (page - 1) * pageSize + 1}–{(page - 1) * pageSize + visiblePurchases.length} of {totalPurchases} purchases</span>
          <span className="flex gap-2">
            <button type="button" disabled={page <= 1} onClick={() => setPage((p) => Math.max(1, p - 1))} className="px-3 py-1.5 rounded-lg bg-card border border-border font-bold cursor-pointer disabled:opacity-50">Previous</button>
            <button type="button" disabled={page * pageSize >= totalPurchases} onClick={() => setPage((p) => p + 1)} className="px-3 py-1.5 rounded-lg bg-card border border-border font-bold cursor-pointer disabled:opacity-50">Next</button>
          </span>
        </div>
      </div>

      {purchases.filter((x) => x.status === "draft").length > 0 && (
        <div className="expensive-card p-5">
          <h2 className="text-sm font-bold text-foreground mb-1">Draft purchases awaiting posting</h2>
          <p className="text-xs text-muted-foreground mb-4">Drafts record nothing yet — no payable, no payment. Posting records the vendor payable; pay it from the Pay section below.</p>
          <div className="space-y-2">
            {purchases.filter((x) => x.status === "draft").map((x) => (
              <div key={x.id} className="flex flex-wrap items-center justify-between gap-2 p-2 rounded-lg bg-amber-500/10 border border-amber-500/20 text-xs">
                <span className="font-mono font-bold">{x.purchase_no}</span>
                <span className="text-muted-foreground">{x.vendor_name} — {formatCurrency(Number(x.total_amount || 0))} — draft only, nothing has moved yet</span>
<span className="flex gap-2">
                  <button type="button" onClick={() => openPurchaseEdit(x)} className="px-3 py-1.5 rounded-lg hover:bg-muted font-bold cursor-pointer">Edit</button>
                  <button type="button" onClick={() => setDeletePurchaseTarget(x)} className="px-3 py-1.5 rounded-lg hover:bg-red-500/10 text-red-600 dark:text-red-400 font-bold cursor-pointer">Delete</button>
                  <button type="button" disabled={draftPostPending === x.id} onClick={() => void handlePostDraftPurchase(x.id)} className="px-3 py-1.5 rounded-lg bg-emerald-600 hover:bg-emerald-500 text-white font-bold cursor-pointer disabled:opacity-60">{draftPostPending === x.id ? "Posting…" : "Post purchase"}</button>
                </span>
              </div>
            ))}
          </div>
        </div>
      )}
      <div className="expensive-card p-5">
        <h2 className="text-sm font-bold text-foreground mb-1">Pay a posted purchase</h2>
        <p className="text-xs text-muted-foreground mb-4">Pay a posted purchase later, in full or in part. The payment leaves the selected cash account and settles only that vendor&apos;s purchase.</p>
        <form onSubmit={handlePayPurchase} className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3 text-xs">
          <div><label className="block font-medium text-foreground mb-1" htmlFor="posted-purchase-2">Posted purchase *</label><select id="posted-purchase-2" value={payPurchaseId} onChange={(e) => { setPayPurchaseId(e.target.value); const pu = purchases.find((x) => x.id === e.target.value); if (pu) setPayAmount(Number(pu.balance_amount)) }} className="w-full px-2.5 py-2 rounded-lg bg-background border border-border text-foreground"><option value="">Select purchase</option>{purchases.filter((x) => x.status === "posted" && Number(x.balance_amount) > 0).map((x) => (<option key={x.id} value={x.id}>{x.purchase_no} — balance {formatCurrency(Number(x.balance_amount))}</option>))}</select></div>
          <div><label className="block font-medium text-foreground mb-1" htmlFor="payment-amount">Payment amount *</label><input id="payment-amount" type="number" value={payAmount} onChange={(e) => setPayAmount(Number(e.target.value))} min="0" className="w-full px-2.5 py-2 rounded-lg bg-background border border-border text-foreground font-mono" required /></div>
          <div><label className="block font-medium text-foreground mb-1" htmlFor="paid-from">Paid from *</label><select id="paid-from" value={payAccountKind} onChange={(e) => { const k = e.target.value as "cash" | "bank" | "online"; setPayAccountKind(k); const first = cashAccounts.find((a) => a.account_kind === k); setPayCashAccountId(first ? first.id : "") }} className="w-full px-2.5 py-2 rounded-lg bg-background border border-border text-foreground"><option value="cash">Cash</option><option value="bank">Bank</option><option value="online">Online</option></select></div>
          <div><label className="block font-medium text-foreground mb-1" htmlFor="cash-account">Cash account *</label><select id="cash-account" value={payCashAccountId} onChange={(e) => setPayCashAccountId(e.target.value)} className="w-full px-2.5 py-2 rounded-lg bg-background border border-border text-foreground"><option value="">Select account</option>{cashAccounts.filter((a) => a.account_kind === payAccountKind).map((a) => (<option key={a.id} value={a.id}>{a.code} — {a.name}</option>))}</select>{cashAccounts.filter((a) => a.account_kind === payAccountKind).length === 0 && (<p className="mt-1 text-[11px] text-muted-foreground">No {payAccountKind} account yet — create one on the Daybook page.</p>)}</div>
          <div className="sm:col-span-2 lg:col-span-4 flex justify-end"><button type="submit" disabled={payPending} className="px-4 py-2 rounded-lg bg-emerald-600 hover:bg-emerald-500 text-white font-bold cursor-pointer disabled:opacity-60">{payPending ? "Paying…" : "Pay purchase"}</button></div>
        </form>
      </div>

      <PurchaseDialog
        open={isModalOpen}
        onClose={() => setIsModalOpen(false)}
        vendors={vendors}
        godowns={godowns}
        products={products}
        cashAccounts={cashAccounts}
        totalPurchases={totalPurchases}
        onPosted={(notice, printPurchase) => {
          setFormNotice(notice)
          setPrintPurchase(printPurchase)
          void loadData()
        }}
        onDraftSaved={(notice) => {
          setFormNotice(notice)
          void loadData()
        }}
      />
      <div className="expensive-card p-5">
        <h2 className="text-sm font-bold text-foreground mb-1">Vendor Payments</h2>
        <p className="text-xs text-muted-foreground mb-4">Payments made to vendors, newest first. Edit posts a corrected payment and reverses the original; Delete reverses the payment so cash and the vendor payable are restored.</p>
        <div className="overflow-x-auto"><table className="w-full text-left text-xs min-w-[720px]">
          <thead><tr className="border-b border-border text-muted-foreground uppercase text-[10px] font-bold"><th className="pb-2">Payment</th><th className="pb-2">Date</th><th className="pb-2">Vendor</th><th className="pb-2 text-right">Amount</th><th className="pb-2">Account</th><th className="pb-2 text-center">Status / Actions</th></tr></thead>
          <tbody className="divide-y divide-border">
            {vendorPayments.length === 0 && <tr><td colSpan={6} className="py-4"><EmptyState title="No vendor payments yet" hint="Pay a posted purchase above and the payment will appear here." /></td></tr>}
            {vendorPayments.map((pay: any) => (
              <tr key={pay.id}>
                <td className="py-2 font-mono font-bold">{pay.payment_no}</td>
                <td className="py-2 text-muted-foreground">{formatDate(pay.date)}</td>
                <td className="py-2">{vendors.find((v) => v.id === pay.vendor_id)?.name ?? "Not set"}</td>
                <td className="py-2 text-right font-bold">{formatCurrency(Number(pay.amount || 0))}</td>
                <td className="py-2 uppercase text-muted-foreground">{pay.account}</td>
                <td className="py-2 text-center">{pay.status}
                  {pay.status === "posted" && (<button type="button" onClick={() => openPaymentEdit(pay)} className="ml-2 px-2 py-0.5 rounded-md hover:bg-muted text-[11px] font-semibold cursor-pointer">Edit</button>)}
                  {pay.status === "posted" && (<button type="button" onClick={() => setPaymentReverseTarget(pay)} className="ml-2 px-2 py-0.5 rounded-md hover:bg-red-500/10 text-red-600 dark:text-red-400 text-[11px] font-semibold cursor-pointer">Delete</button>)}
                </td>
              </tr>
            ))}
          </tbody></table></div>
      </div>
      <div className="expensive-card p-5">
        <h2 className="text-sm font-bold text-foreground mb-1">Purchase Returns</h2>
        <p className="text-xs text-muted-foreground mb-4">Returns need a posted purchase and a reason, and return the first line of the purchase. A return takes effect only when posted: stock out, vendor credit and purchase balance all update on posting. {returns.length} return(s) on record.</p>
        <div className="mb-4 overflow-x-auto"><table className="w-full text-left text-xs min-w-[720px]">
          <thead><tr className="border-b border-border text-muted-foreground uppercase text-[10px] font-bold"><th className="pb-2">Return</th><th className="pb-2">Date</th><th className="pb-2">Against purchase</th><th className="pb-2">Reason</th><th className="pb-2 text-right">Amount</th><th className="pb-2 text-center">Status / Actions</th></tr></thead>
          <tbody className="divide-y divide-border">
            {returns.length === 0 && <tr><td colSpan={6} className="py-4 text-muted-foreground">No purchase returns yet.</td></tr>}
            {returns.map((r: any) => (
              <tr key={r.id}>
                <td className="py-2 font-mono font-bold">{r.return_no}</td>
                <td className="py-2 text-muted-foreground">{formatDate(r.date)}</td>
                <td className="py-2 font-mono">{purchases.find((x) => x.id === r.purchase_id)?.purchase_no ?? "—"}</td>
                <td className="py-2 text-muted-foreground">{r.reason}</td>
                <td className="py-2 text-right font-bold">{formatCurrency(Number(r.total_amount || 0))}</td>
                <td className="py-2 text-center">{r.status}
                  {r.status === "draft" && (<button type="button" disabled={retPostPending === r.id} onClick={() => handlePostDraftReturn(r.id)} className="ml-2 px-2 py-0.5 rounded-md bg-emerald-500/10 hover:bg-emerald-500/20 text-emerald-600 dark:text-emerald-400 text-[11px] font-semibold cursor-pointer disabled:opacity-60">{retPostPending === r.id ? "Posting…" : "Post"}</button>)}
                  {(r.status === "draft" || r.status === "posted") && (<button type="button" onClick={() => openReturnEdit(r)} className="ml-2 px-2 py-0.5 rounded-md hover:bg-muted text-[11px] font-semibold cursor-pointer">Edit</button>)}
                  {r.status === "draft" && (<button type="button" onClick={() => setDeleteReturnTarget(r)} className="ml-2 px-2 py-0.5 rounded-md hover:bg-red-500/10 text-red-600 dark:text-red-400 text-[11px] font-semibold cursor-pointer">Delete</button>)}
                  {r.status === "posted" && (<button type="button" onClick={() => setReturnReverseTarget(r)} className="ml-2 px-2 py-0.5 rounded-md hover:bg-red-500/10 text-red-600 dark:text-red-400 text-[11px] font-semibold cursor-pointer">Delete</button>)}
                </td>
              </tr>
            ))}
          </tbody></table></div>
        <form onSubmit={handlePurchaseReturn} className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3 text-xs">
          <div><label className="block font-medium text-foreground mb-1" htmlFor="posted-purchase">Posted purchase *</label><select id="posted-purchase" value={retPurchaseId} onChange={(e) => setRetPurchaseId(e.target.value)} className="w-full px-2.5 py-2 rounded-lg bg-background border border-border text-foreground"><option value="">Select purchase</option>{purchases.filter((x) => x.status === "posted").map((x) => (<option key={x.id} value={x.id}>{x.purchase_no}</option>))}</select></div>
          <div><label className="block font-medium text-foreground mb-1" htmlFor="return-quantity">Return quantity *</label><input id="return-quantity" type="number" value={retQty} onChange={(e) => setRetQty(Number(e.target.value))} min="0" className="w-full px-2.5 py-2 rounded-lg bg-background border border-border text-foreground font-mono" required /></div>
          <div><label className="block font-medium text-foreground mb-1" htmlFor="unit-price">Unit price *</label><input id="unit-price" type="number" value={retPrice} onChange={(e) => setRetPrice(Number(e.target.value))} min="0" className="w-full px-2.5 py-2 rounded-lg bg-background border border-border text-foreground font-mono" required /></div>
          <div><label className="block font-medium text-foreground mb-1" htmlFor="reason">Reason *</label><input id="reason" value={retReason} onChange={(e) => setRetReason(e.target.value)} placeholder="Why is this being returned?" className="w-full px-2.5 py-2 rounded-lg bg-background border border-border text-foreground" required /></div>
          <p className="sm:col-span-2 lg:col-span-4 text-[11px] text-muted-foreground">Return amount: <strong className="text-foreground">{formatCurrency((Number(retQty) || 0) * (Number(retPrice) || 0))}</strong> ({Number(retQty) || 0} kg × {formatCurrency(Number(retPrice) || 0)} / kg)</p>
          <div className="sm:col-span-2 lg:col-span-4 flex justify-end"><button type="submit" disabled={retPending} className="px-4 py-2 rounded-lg bg-emerald-600 hover:bg-emerald-500 text-white font-bold cursor-pointer disabled:opacity-60">{retPending ? "Recording…" : "Record purchase return"}</button></div>
        </form>
      </div>
      {printPurchase && (
        <div className="expensive-card p-4">
          <div className="flex items-center justify-between gap-3">
            <p className="text-xs text-muted-foreground">Purchase print document for {printPurchase.purchase_no}.</p>
            <div className="flex gap-2">
              <PrintButton label="Print purchase" className="px-4 py-2 rounded-lg bg-emerald-700 text-white text-xs font-bold cursor-pointer" />
              <button type="button" onClick={() => setPrintPurchase(null)} className="px-4 py-2 rounded-lg bg-card border border-border text-xs font-semibold cursor-pointer">Close</button>
            </div>
          </div>
          <div className="hidden print:block mt-2">
            <PurchasePrint
              purchaseNo={printPurchase.purchase_no}
              date={formatDate(printPurchase.date)}
              vendorName={printPurchase.vendor_name}
              godown={printPurchase.godown_name}
              invoiceRef={printPurchase.invoice_ref}
              status={printPurchase.status}
              lines={(printPurchase.items ?? []).map((it: any) => ({ product: it.product_name ?? products.find((x) => x.id === it.product_id)?.name, quantity: it.quantity, unitPrice: it.unit_price ?? it.unitPrice, amount: it.line_total ?? it.amount }))}
              total={printPurchase.total_amount}
              paid={printPurchase.paid_amount}
              balance={printPurchase.balance_amount}
              notes={printPurchase.notes}
            />
          </div>
        </div>
      )}
      <ConfirmDialog open={!!deletePurchaseTarget} title="Delete this purchase draft?" description="This draft has not added stock or vendor payable yet. Deleting it removes the entry completely." confirmLabel="Delete Draft" pending={draftDeleting} onConfirm={() => void handleDeletePurchaseDraft()} onCancel={() => setDeletePurchaseTarget(null)} />
      <ConfirmDialog open={!!deleteReturnTarget} title="Delete this return draft?" description="This draft return has not moved any stock yet. Deleting it removes the entry completely." confirmLabel="Delete Draft" pending={draftDeleting} onConfirm={() => void handleDeleteReturnDraft()} onCancel={() => setDeleteReturnTarget(null)} />
      <PostedEditDialog
        open={!!rowEdit}
        title={rowEdit?.title ?? ""}
        description={rowEdit?.description ?? ""}
        fields={rowEdit?.fields ?? []}
        initial={rowEdit?.initial ?? {}}
        requireReason={!!rowEdit?.requireReason}
        pending={rowEditPending}
        error={rowEditError}
        onClose={() => setRowEdit(null)}
        onSave={handleRowEditSave}
      />
      <ReversalDialog open={!!returnReverseTarget} voucherLabel={returnReverseTarget?.return_no ?? ""} note="Stock and the vendor credit will be reversed." pending={returnReversing} onConfirm={handleReturnReverse} onCancel={() => setReturnReverseTarget(null)} />
      <ReversalDialog open={!!paymentReverseTarget} voucherLabel={paymentReverseTarget?.payment_no ?? ""} note="Cash and the vendor payable will be reversed." pending={paymentReversing} onConfirm={handlePaymentReverse} onCancel={() => setPaymentReverseTarget(null)} />
      <ReversalDialog
        open={!!reversalTarget}
        voucherLabel={reversalTarget?.purchase_no ?? ""}
        note="The vendor balance will be corrected."
        pending={isReversing}
        onConfirm={handleConfirmReversal}
        onCancel={() => setReversalTarget(null)}
      />
    </div>
  )
}
