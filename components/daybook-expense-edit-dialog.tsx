"use client"

/**
 * Draft expense edit dialog, POS-style: one modal form on the shared
 * Modal kit — replacing the hand-rolled `fixed inset-0 ... bg-black/60`
 * edit modal on the Daybook page. Same fields, same validation, same
 * updateExpense action as the old modal. Only draft expenses can be
 * edited; posted expenses are corrected by reversal, as before.
 *
 * The old edit form had no attachment fields, and this one does not
 * either — attachments are only recorded at creation.
 */
import * as React from "react"
import { getDaybookExpenseWage, updateExpense } from "@/app/actions/finance"
import { SubmitSpinner, isPositive } from "@/components/erp-ui"
import {
  Field,
  Modal,
  inputClass,
  primaryButtonClass,
  secondaryButtonClass,
} from "@/components/erp-form"
import {
  DailyWageFields,
  ExpenseCategoryField,
  isWageCategoryName,
} from "@/components/daybook-expense-dialog"

export function DaybookExpenseEditDialog({
  open,
  onClose,
  expense,
  cashAccounts,
  vendors,
  expenseCategories,
  employees,
  onSaved,
}: {
  open: boolean
  onClose: () => void
  /** null = closed; a draft row = editing it. */
  expense: any | null
  cashAccounts: any[]
  vendors: any[]
  expenseCategories: any[]
  /** Active employees for the daily-wage worker selector. */
  employees: any[]
  /** (notice) — the page sets its notice and reloads. */
  onSaved: (notice: string) => void
}) {
  const [editCategoryName, setEditCategoryName] = React.useState("")
  const [editCategoryId, setEditCategoryId] = React.useState("")
  const [editPayee, setEditPayee] = React.useState("")
  const [editAmount, setEditAmount] = React.useState<number>(0)
  const [editPaymentMethod, setEditPaymentMethod] = React.useState<"cash" | "bank">("cash")
  const [editLocation, setEditLocation] = React.useState("")
  const [editDescription, setEditDescription] = React.useState("")
  const [editSettlement, setEditSettlement] = React.useState<"paid" | "credit">("paid")
  const [editVendorId, setEditVendorId] = React.useState("")
  const [editCashAccountId, setEditCashAccountId] = React.useState("")
  const [error, setError] = React.useState("")
  const [editPending, setEditPending] = React.useState(false)
  const [isWage, setIsWage] = React.useState(false)
  const [wageEmployeeId, setWageEmployeeId] = React.useState("")
  const [wageDate, setWageDate] = React.useState("")
  // The draft's existing wage link loads async; saving waits for it so
  // an edit can never silently drop the Employee-section record.
  const [wageLoading, setWageLoading] = React.useState(false)
  // If the wage-link check itself fails, saving stays blocked: sending
  // wageEmployeeId null on a guess would reverse a real wage record.
  const [wageLoadFailed, setWageLoadFailed] = React.useState(false)
  const saveGuard = React.useRef(false)
  const wagePayeeRef = React.useRef("")

  // Initialised from the row on every open, exactly as the old
  // openEditExpense did — including its bank-else-cash rule for the
  // payment method.
  React.useEffect(() => {
    if (!open || !expense) return
    setEditCategoryName(expense.category_name ?? "")
    setEditCategoryId(expense.category_id ?? "")
    setEditPayee(expense.payee ?? "")
    setEditAmount(Number(expense.amount || 0))
    setEditPaymentMethod(expense.payment_method === "bank" ? "bank" : "cash")
    setEditLocation(expense.location ?? "")
    setEditDescription(expense.description ?? "")
    setEditSettlement(expense.settlement === "credit" ? "credit" : "paid")
    setEditVendorId(expense.vendor_id ?? "")
    setEditCashAccountId(expense.cash_account_id ?? "")
    setError("")
    setEditPending(false)
    setIsWage(false)
    setWageEmployeeId("")
    setWageDate(String(expense.date ?? "").slice(0, 10))
    setWageLoading(true)
    setWageLoadFailed(false)
    wagePayeeRef.current = ""
    let cancelled = false
    getDaybookExpenseWage(expense.id)
      .then((res) => {
        if (cancelled) return
        if (!res.success) {
          setWageLoadFailed(true)
          setError(`Could not check this draft's daily-wage record (${res.error ?? "unknown error"}). Close and reopen the draft to retry — saving now could remove a wage record by mistake.`)
          return
        }
        const wage: any = res.data
        if (wage?.employeeId) {
          setIsWage(true)
          setWageEmployeeId(wage.employeeId)
          if (wage.date) setWageDate(wage.date)
        }
      })
      .catch(() => {
        if (cancelled) return
        setWageLoadFailed(true)
        setError("Could not check this draft's daily-wage record. Close and reopen the draft to retry — saving now could remove a wage record by mistake.")
      })
      .finally(() => { if (!cancelled) setWageLoading(false) })
    return () => { cancelled = true }
  }, [open, expense])

  const handleSaveExpenseEdit = async (e: React.FormEvent) => {
    e.preventDefault()
    if (!expense || editPending || wageLoading || wageLoadFailed || saveGuard.current) return
    if (!editPayee.trim()) return setError("Payee is required.")
    if (!editCategoryName.trim()) return setError("Select an expense category.")
    if (!isPositive(editAmount)) return setError("Expense amount must be greater than zero.")
    if (isWage && !wageEmployeeId) return setError("Select the worker this daily wage is paid to (or add them with + New).")
    if (isWage && !wageDate) return setError("Select the wage date.")
    if (editSettlement === "credit" && !editVendorId) return setError("A credit expense needs a vendor.")
    if (editSettlement === "paid" && !editCashAccountId) return setError("Select the cash account this expense is paid from.")
    saveGuard.current = true
    setEditPending(true)
    try {
      const res = await updateExpense({
        id: expense.id, categoryName: editCategoryName.trim(),
        categoryId: editCategoryId || null, payee: editPayee.trim(), amount: editAmount,
        paymentMethod: editPaymentMethod, location: editLocation.trim() || null,
        description: editDescription.trim() || null, settlement: editSettlement,
        vendorId: editSettlement === "credit" ? editVendorId : null,
        cashAccountId: editSettlement === "paid" ? editCashAccountId : null,
        // Daily wage: null removes the Employee-section record, an id
        // sets/moves it; amount and date re-sync either way.
        wageEmployeeId: isWage ? wageEmployeeId : null,
        date: isWage ? wageDate : undefined,
      })
      if (!res.success) { setError(res.error ?? "Could not update the expense."); return }
      onSaved(`Expense ${expense.expense_no} updated.${isWage ? " Daily wage recorded in Employees → Advances." : ""}`)
      onClose()
    } finally {
      setEditPending(false)
      saveGuard.current = false
    }
  }

  if (!open || !expense) return null
  return (
    <Modal
      open={open}
      onClose={onClose}
      title={`Edit draft expense ${expense.expense_no}`}
      description="Only draft expenses can be edited. Posted expenses are corrected by reversal."
      wide
    >
      <form onSubmit={handleSaveExpenseEdit} className="space-y-4 text-xs">
        {error && (
          <p className="text-xs text-red-600 dark:text-red-400">{error}</p>
        )}
        <ExpenseCategoryField
          id="edit-expense-category"
          categories={expenseCategories}
          value={editCategoryName}
          onChange={(name, categoryId) => {
            setEditCategoryName(name)
            setEditCategoryId(categoryId)
            if (isWageCategoryName(name)) {
              setIsWage(true)
              setEditSettlement("paid")
            }
          }}
        />
        <DailyWageFields
          idPrefix="edit-expense"
          employees={employees}
          isWage={isWage}
          onToggle={(on) => {
            setIsWage(on)
            if (on) setEditSettlement("paid")
          }}
          employeeId={wageEmployeeId}
          onEmployeeChange={(id, employee) => {
            setWageEmployeeId(id)
            if (employee && (!editPayee.trim() || editPayee.trim() === wagePayeeRef.current
              || employees.some((e: any) => e.full_name === editPayee.trim()))) {
              wagePayeeRef.current = employee.full_name
              setEditPayee(employee.full_name)
            }
          }}
          wageDate={wageDate}
          onWageDateChange={setWageDate}
          amount={editAmount}
        />
        {wageLoading && <p className="text-[11px] text-muted-foreground">Checking this draft&apos;s daily-wage record…</p>}
        <Field id="edit-payee" label="Payee" required>
          <input id="edit-payee" value={editPayee} onChange={(e) => setEditPayee(e.target.value)} className={inputClass} required />
        </Field>
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
          <Field id="edit-amount" label="Amount (PKR)" required>
            <input id="edit-amount" type="number" min="1" value={editAmount} onChange={(e) => setEditAmount(Number(e.target.value))} className={`${inputClass} font-mono`} required />
          </Field>
          <Field id="edit-paid-from" label="Paid From" required>
            <select id="edit-paid-from" required value={editPaymentMethod} onChange={(e) => setEditPaymentMethod(e.target.value as "cash" | "bank")} className={inputClass}>
              <option value="cash">Godown Cash Counter</option>
              <option value="bank">Bank Account</option>
            </select>
          </Field>
        </div>
        <Field id="edit-settlement" label="Settlement" required>
          <select id="edit-settlement" required disabled={isWage} value={editSettlement} onChange={(e) => setEditSettlement(e.target.value as "paid" | "credit")} className={inputClass}>
            <option value="paid">Paid now (cash out on posting)</option>
            <option value="credit">Credit (unpaid — settle later as a vendor payment)</option>
          </select>
        </Field>
        {editSettlement === "credit" && (
          <Field id="edit-vendor" label="Vendor owed" required>
            <select id="edit-vendor" value={editVendorId} onChange={(e) => setEditVendorId(e.target.value)} className={inputClass} required>
              <option value="">Select vendor</option>
              {vendors.map((v: any) => (<option key={v.id} value={v.id}>{v.name}</option>))}
            </select>
          </Field>
        )}
        {editSettlement === "paid" && (
          <Field id="edit-cash-account" label="Cash account" required>
            <select id="edit-cash-account" value={editCashAccountId} onChange={(e) => setEditCashAccountId(e.target.value)} className={inputClass} required>
              <option value="">Select account</option>
              {cashAccounts.filter((a) => a.account_kind === editPaymentMethod && a.is_active !== false).map((a) => (<option key={a.id} value={a.id}>{a.code} — {a.name}</option>))}
            </select>
          </Field>
        )}
        <Field id="edit-description" label="Particulars / Description" required>
          <input id="edit-description" required value={editDescription} onChange={(e) => setEditDescription(e.target.value)} className={inputClass} />
        </Field>
        <p className="text-[11px] text-muted-foreground">Only draft expenses can be edited. Posted expenses are corrected by reversal.</p>
        <div className="flex items-center justify-end gap-3 pt-2">
          <button type="button" onClick={onClose} className={secondaryButtonClass}>Cancel</button>
          <button type="submit" disabled={editPending || wageLoading || wageLoadFailed} className={primaryButtonClass}>
            {editPending ? <SubmitSpinner /> : null}
            <span>{editPending ? "Saving…" : "Save changes"}</span>
          </button>
        </div>
      </form>
    </Modal>
  )
}
