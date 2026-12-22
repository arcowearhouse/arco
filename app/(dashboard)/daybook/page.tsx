"use client"

import { submissionToken, resetSubmissionToken } from "@/lib/idempotency"

import * as React from "react"
import {
  Wallet,
  Plus,
  ArrowDownRight,
  ArrowUpRight,
  Calendar,
  Building2,
  DollarSign,
  Receipt,
  CheckCircle2,
  CreditCard,
} from "lucide-react"
import { getDaybook, listExpenses, postExpense, reverseExpense, deleteExpenseDraft, listCashAccounts, postTransfer, listCashTransfers, reverseCashTransfer, listExpenseCategories, getDaybookInitData, editPostedExpense, editPostedTransfer } from "@/app/actions/finance"
import { listParties } from "@/app/actions/masters"
import { ExpenseVoucher } from "@/lib/types/database"
import { AttachmentLink } from "@/components/attachment-fields"
import { formatCurrency, formatDate } from "@/lib/utils"
import {
  AlertBanner,
  EmptyState,
  ReversalDialog,
  ConfirmDialog,
} from "@/components/erp-ui"
import { exportReportToCsv, exportToExcel } from "@/lib/export-utils"
import { logExport } from "@/app/actions/audit-log"
import { DaybookExpenseDialog } from "@/components/daybook-expense-dialog"
import { DaybookExpenseEditDialog } from "@/components/daybook-expense-edit-dialog"
import { PostedEditDialog, type PostedEditValues } from "@/components/posted-edit-dialog"
import { ExpenseVoucherPrint } from "@/components/print/expense-voucher-print"
import { PrintButton } from "@/components/print/print-button"
import { amountInWordsPKR } from "@/lib/calc/finance"
import { DaybookSkeleton } from "@/components/route-skeletons"

// One expense row, memoized on the expense object reference plus stable
// callbacks. Typing in the cash-transfer form re-renders the page while
// the expense list is unchanged; unchanged rows now skip re-rendering.
// The row below is the old inline row, copied verbatim, with the per-row
// closures replaced by the stable callbacks passed in as props.
const ExpenseRow = React.memo(function ExpenseRow(props: {
  expense: any
  onPost: (row: any) => void
  onEdit: (row: any) => void
  onEditPosted: (row: any) => void
  onReverse: (row: any) => void
  onDelete: (row: any) => void
}) {
  const { expense: e, onPost, onEdit, onEditPosted, onReverse, onDelete } = props
  return (<tr><td className="py-2 font-mono font-bold">{e.expense_no}</td><td className="py-2 text-muted-foreground">{formatDate(e.date)}</td><td className="py-2">{e.category_name}</td><td className="py-2">{e.payee}{(e as any).attachment_url ? (<div><AttachmentLink url={(e as any).attachment_url} note={(e as any).attachment_note} /></div>) : null}</td><td className="py-2 text-muted-foreground">{e.location || "—"}</td><td className="py-2 text-right font-bold">{formatCurrency(Number(e.amount || 0))}</td><td className="py-2 text-center">{e.status}{e.settlement ? ` (${e.settlement})` : ""}{e.status === "draft" && (<><button type="button" onClick={() => onPost(e)} className="ml-2 px-2 py-0.5 rounded-md bg-emerald-500/10 hover:bg-emerald-500/20 text-emerald-600 dark:text-emerald-400 text-[11px] font-semibold cursor-pointer">Post</button><button type="button" onClick={() => onEdit(e)} className="ml-2 px-2 py-0.5 rounded-md hover:bg-muted text-[11px] font-semibold cursor-pointer">Edit</button><button type="button" onClick={() => onDelete(e)} className="ml-2 px-2 py-0.5 rounded-md hover:bg-red-500/10 text-red-600 dark:text-red-400 text-[11px] font-semibold cursor-pointer">Delete</button></>)} {e.status === "posted" && (<button type="button" onClick={() => onEditPosted(e)} className="ml-2 px-2 py-0.5 rounded-md hover:bg-muted text-[11px] font-semibold cursor-pointer">Edit</button>)}{e.status === "posted" && (<button type="button" onClick={() => onReverse(e)} className="ml-2 px-2 py-0.5 rounded-md hover:bg-red-500/10 text-red-600 dark:text-red-400 text-[11px] font-semibold cursor-pointer">Delete</button>)}</td></tr>)
})

export default function DaybookPage() {
  const [expenses, setExpenses] = React.useState<ExpenseVoucher[]>([])
  const [cashClosing, setCashClosing] = React.useState(0)
  const [bankClosing, setBankClosing] = React.useState(0)
  const [onlineClosing, setOnlineClosing] = React.useState(0)
  const [totalClosing, setTotalClosing] = React.useState(0)
  const [unattributedOpening, setUnattributedOpening] = React.useState(0)
  const [accountBalances, setAccountBalances] = React.useState<any[]>([])
  const [cashAccounts, setCashAccounts] = React.useState<any[]>([])
  const [vendors, setVendors] = React.useState<any[]>([])
  const [trFrom, setTrFrom] = React.useState("")
  const [trTo, setTrTo] = React.useState("")
  const [trAmount, setTrAmount] = React.useState<number>(0)
  const [trRef, setTrRef] = React.useState("")
  const [trPending, setTrPending] = React.useState(false)
  const [fromDate, setFromDate] = React.useState("")
  const [toDate, setToDate] = React.useState("")
  const [expReverseTarget, setExpReverseTarget] = React.useState<any | null>(null)
  const [expDeleteTarget, setExpDeleteTarget] = React.useState<any | null>(null)
  const [expDeleting, setExpDeleting] = React.useState(false)
  const [transfers, setTransfers] = React.useState<any[]>([])
  const [trReverseTarget, setTrReverseTarget] = React.useState<any | null>(null)
  const [trReversing, setTrReversing] = React.useState(false)
  const [exportPending, setExportPending] = React.useState(false)
  const [expReversing, setExpReversing] = React.useState(false)
  const [editTarget, setEditTarget] = React.useState<any | null>(null)
  const [rowEdit, setRowEdit] = React.useState<any | null>(null)
  const [rowEditPending, setRowEditPending] = React.useState(false)
  const [rowEditError, setRowEditError] = React.useState("")
  const rowEditTokenRef = React.useRef<string | null>(null)

  // Expense Modal
  const [isExpenseModalOpen, setIsExpenseModalOpen] = React.useState(false)
  const [isLoading, setIsLoading] = React.useState(true)
  const [formError, setFormError] = React.useState("")
  const [formNotice, setFormNotice] = React.useState("")
  const [isPending, setIsPending] = React.useState(false)
  const transferTokenRef = React.useRef<string | null>(null)
  const [expenseCategories, setExpenseCategories] = React.useState<any[]>([])
  const [employees, setEmployees] = React.useState<any[]>([])
  const [printExpense, setPrintExpense] = React.useState<any | null>(null)
  const [expensePage, setExpensePage] = React.useState(1)
  const [totalExpenses, setTotalExpenses] = React.useState(0)
  const expensePageSize = 50

  // Month defaults come from a client-side effect, never from render:
  // reading new Date() during render blocks prerendering under
  // cacheComponents (blocking-prerender-current-time).
  React.useEffect(() => {
    const now = new Date()
    setFromDate(now.toISOString().slice(0, 8) + "01")
    setToDate(now.toISOString().slice(0, 10))
  }, [])

  const hasLoadedRef = React.useRef(false)
  const loadData = React.useCallback(async () => {
    if (!hasLoadedRef.current) {
      setIsLoading(true)
    }
    try {
      const initRes = await getDaybookInitData({
        from: fromDate,
        to: toDate,
        expensePage,
        expensePageSize,
      })
      if (!initRes.success) {
        setFormError(initRes.error ?? "Could not load daybook data.")
        return
      }
      const data = initRes.data as any
      const cash = data.cash
      const bank = data.bank
      const online = data.online
      const all = data.all
      const ex = data.expenses
      const ca = data.cashAccounts
      const pa = data.parties
      const ec = data.expenseCategories

      setCashClosing(Number((cash as any)?.closing || 0))
      setBankClosing(Number((bank as any)?.closing || 0))
      setOnlineClosing(Number((online as any)?.closing || 0))
      setTotalClosing(Number((all as any)?.closing || 0))
      setUnattributedOpening(Number((all as any)?.unattributedOpening || 0))
      const byId = new Map<string, any>()
      for (const d of [cash, bank, online] as any[]) {
        for (const b of (d?.balances ?? [])) byId.set(b.cashAccountId ?? `kind:${b.accountKind}`, b)
      }
      setAccountBalances([...byId.values()])
      setCashAccounts(Array.isArray(ca) ? ca : [])
      setVendors((Array.isArray(pa) ? pa : []).filter((x: any) => x.type === "supplier" || x.type === "both"))
      setExpenses(Array.isArray(ex) ? ex : ((ex as any)?.rows ?? []))
      setTotalExpenses(Array.isArray(ex) ? ex.length : Number((ex as any)?.total ?? 0))
      setExpenseCategories(Array.isArray(ec) ? ec : [])
      setEmployees(Array.isArray(data.employees) ? data.employees : [])
      const trRes = await listCashTransfers({ from: fromDate, to: toDate })
      if (trRes.success && Array.isArray(trRes.data)) setTransfers(trRes.data)
    } catch (err) {
      setFormError(err instanceof Error ? err.message : "Could not load daybook data.")
    } finally {
      hasLoadedRef.current = true
      setIsLoading(false)
    }
  }, [fromDate, toDate, expensePage])

  React.useEffect(() => {
    if (!fromDate || !toDate) return
    loadData()
  }, [loadData])

  const currentCashBalance = cashClosing
  const currentBankBalance = bankClosing
  const currentOnlineBalance = onlineClosing

  // Stable identity so ExpenseRow's memo is not defeated by a new
  // handler on every render; the body is unchanged. (onEdit/onReverse
  // need no wrapping: they are the setState functions themselves, which
  // React keeps stable.)
  const handlePostExpenseDraft = React.useCallback(async (row: any) => {
    if (isPending) return
    setIsPending(true)
    try {
      const posted = await postExpense(row.id)
      if (!posted.success) {
        setFormError(posted.error ?? "Could not post the expense.")
        return
      }
      const postedRow: any = posted.data ?? row
      setFormNotice(`${postedRow.expense_no ?? row.expense_no} posted — ${formatCurrency(Number(row.amount || 0))} for ${row.category_name ?? "expense"}.`)
      setPrintExpense({ ...row, ...postedRow, status: "posted" })
      await loadData()
    } finally {
      setIsPending(false)
    }
  }, [isPending, loadData])

  const handleTransfer = async (e: React.FormEvent) => {
    e.preventDefault()
    if (trPending) return
    if (!trFrom || !trTo) return setFormError("Select both transfer accounts.")
    if (trFrom === trTo) return setFormError("Transfer accounts must differ.")
    if (!(trAmount > 0)) return setFormError("Transfer amount must be greater than zero.")
    setTrPending(true)
    try {
      const res = await postTransfer({ fromAccountId: trFrom, toAccountId: trTo, amount: trAmount, referenceNo: trRef || undefined, clientToken: submissionToken(transferTokenRef, "transfer") })
      if (!res.success) { setFormError(res.error ?? "Could not post the transfer."); return }
      setFormNotice(`Transfer ${(res.data as any)?.transfer_no ?? ""} posted — ${formatCurrency(trAmount)} moved between accounts.`)
      resetSubmissionToken(transferTokenRef)
      await loadData()
    } finally { setTrPending(false) }
  }

  const handleExpenseReverse = async (reasonCode: string, reason: string) => {
    if (!expReverseTarget || expReversing) return
    setExpReversing(true)
    try {
      const res = await reverseExpense(expReverseTarget.id, `${reasonCode}: ${reason}`)
      if (!res.success) { setFormError(res.error ?? "Could not reverse the expense."); return }
      const wageWarning = (res.data as any)?.wageWarning
      setFormNotice(`Expense ${expReverseTarget.expense_no} deleted — its cash effect has been reversed.${wageWarning ? ` Warning: ${wageWarning}` : ""}`)
      setExpReverseTarget(null)
      await loadData()
    } finally { setExpReversing(false) }
  }

  const handleExpenseDelete = async () => {
    if (!expDeleteTarget || expDeleting) return
    setExpDeleting(true)
    try {
      const res = await deleteExpenseDraft(expDeleteTarget.id)
      if (!res.success) { setFormError(res.error ?? "Could not delete the expense draft."); setExpDeleteTarget(null); return }
      setFormNotice(`Expense draft ${expDeleteTarget.expense_no} deleted.`)
      setExpDeleteTarget(null)
      await loadData()
    } finally { setExpDeleting(false) }
  }

  const handleTransferReverse = async (reasonCode: string, reason: string) => {
    if (!trReverseTarget || trReversing) return
    setTrReversing(true)
    try {
      const res = await reverseCashTransfer(trReverseTarget.id, `${reasonCode}: ${reason}`)
      if (!res.success) { setFormError(res.error ?? "Could not delete the transfer."); return }
      setFormNotice(`Transfer ${trReverseTarget.transfer_no} deleted — both account balances restored.`)
      setTrReverseTarget(null)
      await loadData()
    } finally { setTrReversing(false) }
  }

  const openRowEdit = (cfg: any) => {
    resetSubmissionToken(rowEditTokenRef)
    setRowEditError("")
    setRowEdit(cfg)
  }

  const openPostedExpenseEdit = (e: any) => {
    openRowEdit({
      kind: "expense", row: e,
      title: `Edit expense ${e.expense_no}`,
      description: "Saving creates a corrected expense and reverses this one with your reason — cash / vendor payable effects are reversed and re-posted. A daily-wage link is carried to the corrected expense.",
      requireReason: true,
      fields: [
        { key: "categoryName", label: "Category", type: "select", required: true,
          options: expenseCategories.length
            ? expenseCategories.map((c: any) => ({ value: c.name, label: c.name }))
            : [{ value: e.category_name ?? "", label: e.category_name ?? "" }] },
        { key: "payee", label: "Payee", required: true },
        { key: "amount", label: "Amount (PKR)", type: "number", required: true, min: 0 },
        { key: "settlement", label: "Settlement", type: "select",
          options: [{ value: "paid", label: "Paid now (cash out)" }, { value: "credit", label: "Credit (owed to vendor)" }] },
        { key: "paymentMethod", label: "Payment method", type: "select",
          options: [{ value: "cash", label: "Cash" }, { value: "bank", label: "Bank" }] },
        { key: "cashAccountId", label: "Cash account", type: "select",
          options: [{ value: "", label: "No account (credit only)" }, ...cashAccounts.map((a: any) => ({ value: a.id, label: `${a.code} — ${a.name} (${a.account_kind})` }))] },
        { key: "vendorId", label: "Vendor (credit expenses)", type: "select",
          options: [{ value: "", label: "No vendor" }, ...vendors.map((v: any) => ({ value: v.id, label: v.name }))] },
        { key: "location", label: "Location" },
        { key: "description", label: "Description" },
      ],
      initial: {
        categoryName: e.category_name ?? "", payee: e.payee ?? "",
        amount: String(e.amount ?? ""), settlement: e.settlement ?? "paid",
        paymentMethod: e.payment_method ?? "cash", cashAccountId: e.cash_account_id ?? "",
        vendorId: e.vendor_id ?? "", location: e.location ?? "",
        description: e.description ?? "",
      },
    })
  }

  const openTransferEdit = (t: any) => {
    openRowEdit({
      kind: "transfer", row: t,
      title: `Edit transfer ${t.transfer_no}`,
      description: "Saving reverses this transfer and posts a corrected one with your reason — both account balances are restored and re-moved.",
      requireReason: true,
      fields: [
        { key: "fromAccountId", label: "From account", type: "select", required: true,
          options: cashAccounts.map((a: any) => ({ value: a.id, label: `${a.code} — ${a.name} (${a.account_kind})` })) },
        { key: "toAccountId", label: "To account", type: "select", required: true,
          options: cashAccounts.map((a: any) => ({ value: a.id, label: `${a.code} — ${a.name} (${a.account_kind})` })) },
        { key: "amount", label: "Amount (PKR)", type: "number", required: true, min: 0 },
        { key: "referenceNo", label: "Reference" },
      ],
      initial: {
        fromAccountId: t.from_account_id ?? "", toAccountId: t.to_account_id ?? "",
        amount: String(t.amount ?? ""), referenceNo: t.reference_no ?? "",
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
      if (rowEdit.kind === "expense") {
        const cat = expenseCategories.find((c: any) => c.name === values.categoryName)
        res = await editPostedExpense(row.id, {
          categoryName: values.categoryName, categoryId: cat?.id ?? row.category_id ?? null,
          payee: values.payee, vendorId: values.vendorId || null,
          amount: Number(values.amount),
          settlement: values.settlement as "paid" | "credit",
          cashAccountId: values.cashAccountId || null,
          paymentMethod: values.paymentMethod as "cash" | "bank",
          location: values.location || undefined, description: values.description || undefined,
          reason, clientToken: submissionToken(rowEditTokenRef, "expense-edit"),
        })
        if (res.success) setFormNotice(`Expense ${row.expense_no} corrected — new expense ${res.data?.corrected?.expense_no ?? ""} posted, original reversed.`)
      } else {
        res = await editPostedTransfer(row.id, {
          fromAccountId: values.fromAccountId, toAccountId: values.toAccountId,
          amount: Number(values.amount), referenceNo: values.referenceNo || undefined,
          reason, clientToken: submissionToken(rowEditTokenRef, "transfer-edit"),
        })
        if (res.success) setFormNotice(`Transfer ${row.transfer_no} corrected — new transfer ${res.data?.corrected?.transfer_no ?? ""} posted, original reversed.`)
      }
      if (!res.success) { setRowEditError(res.error ?? "Could not save the edit."); return }
      resetSubmissionToken(rowEditTokenRef)
      setRowEdit(null)
      await loadData()
    } finally { setRowEditPending(false) }
  }

  const handleExpensesExport = async (format: "csv" | "xlsx") => {
    if (exportPending) return
    setExportPending(true)
    try {
      const rows = expenses.map((e: any) => ({
        expense_no: e.expense_no, date: String(e.date ?? "").slice(0, 10), category: e.category_name ?? "",
        payee: e.payee ?? "", amount_pkr: Number(e.amount) || 0, status: e.status ?? "",
        settlement: e.settlement ?? "", particulars: e.particulars ?? e.description ?? "",
      }))
      const columns = [
        { key: "expense_no", label: "Expense No" }, { key: "date", label: "Date" },
        { key: "category", label: "Category" }, { key: "payee", label: "Payee / Vendor" },
        { key: "amount_pkr", label: "Amount (PKR)" }, { key: "status", label: "Status" },
        { key: "settlement", label: "Settlement" }, { key: "particulars", label: "Particulars" },
      ]
      const options = { title: `Operational Expenses ${fromDate} to ${toDate}`, totals: { amount_pkr: rows.reduce((a, r) => a + r.amount_pkr, 0) } }
      const ok = format === "csv"
        ? exportReportToCsv(rows, "operational_expenses", columns as any, options as any)
        : await exportToExcel(rows, "operational_expenses", columns as any, options as any)
      if (ok) void logExport({ report: "daybook_expenses", format })
    } finally { setExportPending(false) }
  }

  const handleDaybookExport = async (format: "csv" | "xlsx") => {
    if (exportPending) return
    setExportPending(true)
    try {
      const res = await getDaybook({ from: fromDate, to: toDate })
      if (!res.success) { setFormError(res.error ?? "Could not load daybook entries for export."); return }
      const entries = ((res.data as any)?.entries ?? []) as any[]
      const rows = entries.map((e: any) => ({
        date: String(e.date ?? "").slice(0, 10), voucher_no: e.voucher_no ?? "", type: e.voucher_type ?? "",
        account: e.account_label ?? e.account ?? "", description: e.description ?? "",
        in_pkr: Number(e.debit) || 0, out_pkr: Number(e.credit) || 0, balance_pkr: Number(e.running_balance) || 0,
      }))
      const columns = [
        { key: "date", label: "Date" }, { key: "voucher_no", label: "Voucher" }, { key: "type", label: "Type" },
        { key: "account", label: "Account" }, { key: "description", label: "Description" },
        { key: "in_pkr", label: "In (PKR)" }, { key: "out_pkr", label: "Out (PKR)" }, { key: "balance_pkr", label: "Balance (PKR)" },
      ]
      const options = { title: `Daybook ${fromDate} to ${toDate}`, totals: { in_pkr: rows.reduce((a, r) => a + r.in_pkr, 0), out_pkr: rows.reduce((a, r) => a + r.out_pkr, 0) } }
      const ok = format === "csv"
        ? exportReportToCsv(rows, "daybook", columns as any, options as any)
        : await exportToExcel(rows, "daybook", columns as any, options as any)
      if (ok) void logExport({ report: "daybook_entries", format })
    } finally { setExportPending(false) }
  }

  if (isLoading) return <DaybookSkeleton />


  return (
    <div className="space-y-6">
      <AlertBanner tone="error" message={formError} onDismiss={() => setFormError("")} />
      <AlertBanner tone="success" message={formNotice} onDismiss={() => setFormNotice("")} />
      {/* Header */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
        <div>
          <h1 className="text-2xl font-black tracking-tight text-foreground flex items-center gap-2">
            <Wallet className="h-6 w-6 text-emerald-500" />
            Daybook
          </h1>
        </div>

        <div className="flex items-center gap-2 flex-wrap">
          <button type="button" disabled={exportPending} onClick={() => void handleDaybookExport("xlsx")} className="px-3 py-2 rounded-lg bg-card border border-border text-xs font-semibold cursor-pointer disabled:opacity-60">{exportPending ? "Exporting…" : "Daybook Sheet (Excel)"}</button>
          <button type="button" disabled={exportPending} onClick={() => void handleDaybookExport("csv")} className="px-3 py-2 rounded-lg bg-card border border-border text-xs font-semibold cursor-pointer disabled:opacity-60">Daybook CSV</button>
          <button type="button" disabled={exportPending} onClick={() => void handleExpensesExport("xlsx")} className="px-3 py-2 rounded-lg bg-card border border-border text-xs font-semibold cursor-pointer disabled:opacity-60">Expenses Sheet (Excel)</button>
          <button type="button" disabled={exportPending} onClick={() => void handleExpensesExport("csv")} className="px-3 py-2 rounded-lg bg-card border border-border text-xs font-semibold cursor-pointer disabled:opacity-60">Expenses CSV</button>
          <button
            type="button"
            onClick={() => setIsExpenseModalOpen(true)}
            className="inline-flex items-center gap-1.5 px-4 py-2.5 rounded-lg bg-emerald-600 hover:bg-emerald-500 text-white text-xs font-semibold shadow-xs transition-colors cursor-pointer"
          >
          <Plus className="h-4 w-4" />
          <span>New Expense</span>
        </button>
        </div>
      </div>

      {/* Liquidity Summary Cards */}
      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
        <div className="expensive-card p-4">
          <div className="text-xs text-muted-foreground font-semibold uppercase tracking-wider">
            Cash in Hand
          </div>
          <div className="text-2xl font-black text-emerald-600 dark:text-emerald-400 mt-2">
            {formatCurrency(currentCashBalance)}
          </div>
        </div>

        <div className="expensive-card p-4">
          <div className="text-xs text-muted-foreground font-semibold uppercase tracking-wider">
            Bank
          </div>
          <div className="text-2xl font-black text-blue-600 dark:text-blue-400 mt-2">
            {formatCurrency(currentBankBalance)}
          </div>
        </div>

        <div className="expensive-card p-4">
          <div className="text-xs text-muted-foreground font-semibold uppercase tracking-wider">
            Online
          </div>
          <div className="text-2xl font-black text-violet-600 dark:text-violet-400 mt-2">
            {formatCurrency(currentOnlineBalance)}
          </div>
        </div>

        <div className="expensive-card p-4">
          <div className="text-xs text-muted-foreground font-semibold uppercase tracking-wider">
            Total Cash
          </div>
          <div className="text-2xl font-black text-foreground mt-2">
            {formatCurrency(totalClosing)}
          </div>
          {unattributedOpening !== 0 && (<p className="text-[11px] text-muted-foreground mt-1">Includes {formatCurrency(unattributedOpening)} opening recorded without an account.</p>)}
        </div>
      </div>

      {/* Balances by account: each account has its own balance chain. */}
      {accountBalances.length > 0 && (
        <div className="expensive-card p-5">
          <h2 className="text-sm font-bold text-foreground mb-3">Balances by account</h2>
          <div className="overflow-x-auto"><table className="w-full text-left text-xs min-w-[640px]"><thead><tr className="border-b border-border text-muted-foreground uppercase text-[10px] font-bold"><th className="pb-2">Account</th><th className="pb-2">Kind</th><th className="pb-2 text-right">Opening</th><th className="pb-2 text-right">Closing</th></tr></thead>
            <tbody className="divide-y divide-border">
              {accountBalances.map((b: any, i: number) => (<tr key={b.cashAccountId ?? `kind-${b.accountKind}-${i}`}><td className="py-2 font-semibold">{b.cashAccountId ? `${b.code} — ${b.name}` : b.name}</td><td className="py-2 uppercase text-muted-foreground">{b.accountKind}</td><td className="py-2 text-right font-mono">{formatCurrency(Number(b.opening || 0))}</td><td className="py-2 text-right font-bold font-mono">{formatCurrency(Number(b.closing || 0))}</td></tr>))}
            </tbody></table></div>
        </div>
      )}

      <DaybookExpenseDialog
        open={isExpenseModalOpen}
        onClose={() => { setIsExpenseModalOpen(false); void loadData() }}
        cashAccounts={cashAccounts}
        vendors={vendors}
        expenseCategories={expenseCategories}
        employees={employees}
        recordCount={totalExpenses}
        onPosted={(notice, printRow) => {
          setFormNotice(notice)
          setPrintExpense(printRow)
          void loadData()
        }}
        onDraftSaved={(notice) => {
          setFormNotice(notice)
          void loadData()
        }}
      />
      <div className="expensive-card p-4 flex flex-wrap items-end gap-3 text-xs">
        <div><label className="block font-medium text-foreground mb-1" htmlFor="from">From</label><input id="from" type="date" value={fromDate} onChange={(e) => setFromDate(e.target.value)} className="px-2.5 py-2 rounded-lg bg-background border border-border text-foreground" /></div>
        <div><label className="block font-medium text-foreground mb-1" htmlFor="to">To</label><input id="to" type="date" value={toDate} onChange={(e) => setToDate(e.target.value)} className="px-2.5 py-2 rounded-lg bg-background border border-border text-foreground" /></div>
        <button type="button" onClick={loadData} className="px-4 py-2 rounded-lg bg-emerald-600 hover:bg-emerald-500 text-white font-bold cursor-pointer">Load daybook</button>
        <span className="text-muted-foreground">Balances above are per account for this date range. The full cash ledger lives on the Ledgers Cash tab.</span>
      </div>
      <div className="expensive-card p-5">
        <h2 className="text-sm font-bold text-foreground mb-1">Cash transfer</h2>
        <p className="text-xs text-muted-foreground mb-4">Move cash between two accounts. A transfer is never revenue or expense.</p>
        <form onSubmit={handleTransfer} className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3 text-xs">
          <div><label className="block font-medium text-foreground mb-1" htmlFor="from-account">From account *</label><select id="from-account" title={cashAccounts.find((a) => a.id === trFrom) ? `${cashAccounts.find((a) => a.id === trFrom)?.code} — ${cashAccounts.find((a) => a.id === trFrom)?.name}` : ""} required value={trFrom} onChange={(e) => setTrFrom(e.target.value)} className="w-full px-2.5 py-2 rounded-lg bg-background border border-border text-foreground"><option value="">Select account</option>{cashAccounts.filter((a) => a.is_active !== false).map((a) => (<option key={a.id} value={a.id}>{a.code} — {a.name} ({a.account_kind})</option>))}</select></div>
          <div><label className="block font-medium text-foreground mb-1" htmlFor="to-account">To account *</label><select id="to-account" title={cashAccounts.find((a) => a.id === trTo) ? `${cashAccounts.find((a) => a.id === trTo)?.code} — ${cashAccounts.find((a) => a.id === trTo)?.name}` : ""} required value={trTo} onChange={(e) => setTrTo(e.target.value)} className="w-full px-2.5 py-2 rounded-lg bg-background border border-border text-foreground"><option value="">Select account</option>{cashAccounts.filter((a) => a.is_active !== false).map((a) => (<option key={a.id} value={a.id}>{a.code} — {a.name} ({a.account_kind})</option>))}</select></div>
          <div><label className="block font-medium text-foreground mb-1" htmlFor="amount">Amount *</label><input id="amount" type="number" value={trAmount} onChange={(e) => setTrAmount(Number(e.target.value))} min="0" className="w-full px-2.5 py-2 rounded-lg bg-background border border-border text-foreground font-mono" required /></div>
          <div><label className="block font-medium text-foreground mb-1" htmlFor="reference">Reference</label><input id="reference" value={trRef} onChange={(e) => setTrRef(e.target.value)} placeholder="Optional" className="w-full px-2.5 py-2 rounded-lg bg-background border border-border text-foreground" /></div>
          <div className="sm:col-span-2 lg:col-span-4 flex justify-end"><button type="submit" disabled={trPending} className="px-4 py-2 rounded-lg bg-emerald-600 hover:bg-emerald-500 text-white font-bold cursor-pointer disabled:opacity-60">{trPending ? "Posting…" : "Post transfer"}</button></div>
        </form>
      </div>
      <div className="expensive-card p-5">
        <div className="mb-3">
          <h2 className="text-sm font-bold text-foreground">Cash transfers in range</h2>
        </div>
        <div className="overflow-x-auto"><table className="w-full text-left text-xs min-w-[640px]"><thead><tr className="border-b border-border text-muted-foreground uppercase text-[10px] font-bold"><th className="pb-2">Transfer</th><th className="pb-2">Date</th><th className="pb-2">From</th><th className="pb-2">To</th><th className="pb-2 text-right">Amount</th><th className="pb-2 text-center">Status / Actions</th></tr></thead>
          <tbody className="divide-y divide-border">
            {transfers.length === 0 && <tr><td colSpan={6} className="py-4"><EmptyState title="No cash transfers in this range" hint="Post a transfer above and it will appear here." /></td></tr>}
            {transfers.map((t: any) => (<tr key={t.id}><td className="py-2 font-mono font-bold">{t.transfer_no}</td><td className="py-2 text-muted-foreground">{formatDate(t.date)}</td><td className="py-2">{t.from_account_name}</td><td className="py-2">{t.to_account_name}</td><td className="py-2 text-right font-bold">{formatCurrency(Number(t.amount || 0))}</td><td className="py-2 text-center">{t.reversed ? "Deleted (reversed)" : "Posted"}{!t.reversed && (<button type="button" onClick={() => openTransferEdit(t)} className="ml-2 px-2 py-0.5 rounded-md hover:bg-muted text-[11px] font-semibold cursor-pointer">Edit</button>)}{!t.reversed && (<button type="button" onClick={() => setTrReverseTarget(t)} className="ml-2 px-2 py-0.5 rounded-md hover:bg-red-500/10 text-red-600 dark:text-red-400 text-[11px] font-semibold cursor-pointer">Delete</button>)}</td></tr>))}
          </tbody></table></div>
      </div>
      <div className="expensive-card p-5">
        <div className="mb-3">
          <h2 className="text-sm font-bold text-foreground">Expenses in range</h2>
        </div>
        <div className="overflow-x-auto"><table className="w-full text-left text-xs min-w-[640px]"><thead><tr className="border-b border-border text-muted-foreground uppercase text-[10px] font-bold"><th className="pb-2">Expense</th><th className="pb-2">Date</th><th className="pb-2">Category</th><th className="pb-2">Payee</th><th className="pb-2">Location</th><th className="pb-2 text-right">Amount</th><th className="pb-2 text-center">Status / Actions</th></tr></thead>
          <tbody className="divide-y divide-border">
            {expenses.length === 0 && <tr><td colSpan={7} className="py-4"><EmptyState title="No expenses in this range" hint="An expense records money spent running the godown — fuel, repairs, wages. Record one with New Expense; posted expenses appear here and reduce cash." actionLabel="Record Expense" onAction={() => setIsExpenseModalOpen(true)} /></td></tr>}
            {expenses.map((e: any) => (<ExpenseRow key={e.id} expense={e} onPost={handlePostExpenseDraft} onEdit={setEditTarget} onEditPosted={openPostedExpenseEdit} onReverse={setExpReverseTarget} onDelete={setExpDeleteTarget} />))}
          </tbody></table>
          <div className="mt-3 flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground">
            <span>Showing {expenses.length === 0 ? 0 : (expensePage - 1) * expensePageSize + 1}–{(expensePage - 1) * expensePageSize + expenses.length} of {totalExpenses} expenses</span>
            <span className="flex gap-2">
              <button type="button" disabled={expensePage <= 1} onClick={() => setExpensePage((p) => Math.max(1, p - 1))} className="px-3 py-1.5 rounded-lg bg-card border border-border font-bold cursor-pointer disabled:opacity-50">Previous</button>
              <button type="button" disabled={expensePage * expensePageSize >= totalExpenses} onClick={() => setExpensePage((p) => p + 1)} className="px-3 py-1.5 rounded-lg bg-card border border-border font-bold cursor-pointer disabled:opacity-50">Next</button>
            </span>
          </div></div>
      </div>
      <DaybookExpenseEditDialog
        open={!!editTarget}
        onClose={() => { setEditTarget(null); void loadData() }}
        expense={editTarget}
        cashAccounts={cashAccounts}
        vendors={vendors}
        expenseCategories={expenseCategories}
        employees={employees}
        onSaved={(notice) => {
          setFormNotice(notice)
          void loadData()
        }}
      />
      {printExpense && printExpense.status === "posted" && (
        <div className="expensive-card p-4">
          <div className="flex items-center justify-between gap-3">
            <p className="text-xs text-muted-foreground">Expense voucher print document for {printExpense.expense_no}.</p>
            <div className="flex gap-2">
              <PrintButton label="Print voucher" className="px-4 py-2 rounded-lg bg-emerald-700 text-white text-xs font-bold cursor-pointer" />
              <button type="button" onClick={() => setPrintExpense(null)} className="px-4 py-2 rounded-lg bg-card border border-border text-xs font-semibold cursor-pointer">Close</button>
            </div>
          </div>
          <div className="hidden print:block mt-2">
            <ExpenseVoucherPrint
              expenseNo={printExpense.expense_no}
              date={formatDate(printExpense.date)}
              payee={printExpense.payee}
              category={printExpense.category_name}
              paymentMethod={printExpense.payment_method}
              account={cashAccounts.find((a) => a.id === printExpense.cash_account_id) ? `${cashAccounts.find((a) => a.id === printExpense.cash_account_id)?.code} — ${cashAccounts.find((a) => a.id === printExpense.cash_account_id)?.name}` : undefined}
              settlement={printExpense.settlement}
              amount={printExpense.amount}
              amountInWords={amountInWordsPKR(Number(printExpense.amount || 0))}
              description={printExpense.description}
              status={printExpense.status}
            />
          </div>
        </div>
      )}
      <ReversalDialog open={!!expReverseTarget} voucherLabel={expReverseTarget?.expense_no ?? ""} pending={expReversing} onConfirm={handleExpenseReverse} onCancel={() => setExpReverseTarget(null)} />
      <ConfirmDialog open={!!expDeleteTarget} title="Delete this expense draft?" description="This draft has not reduced any cash yet. Deleting it removes the entry completely." confirmLabel="Delete Draft" pending={expDeleting} onConfirm={() => void handleExpenseDelete()} onCancel={() => setExpDeleteTarget(null)} />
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
      <ReversalDialog open={!!trReverseTarget} voucherLabel={trReverseTarget?.transfer_no ?? ""} pending={trReversing} onConfirm={handleTransferReverse} onCancel={() => setTrReverseTarget(null)} />
    </div>
  )
}
