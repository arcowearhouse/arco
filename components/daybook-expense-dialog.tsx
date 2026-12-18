"use client"

/**
 * Daybook expense create dialog, POS-style: one modal form that owns
 * its own state, on the shared Modal kit — replacing the hand-rolled
 * `fixed inset-0 ... bg-black/60` expense modal on the Daybook page.
 * Same fields, same validation, same server actions, same
 * draft → post → print behaviour as the old modal.
 *
 * The expense print document still comes from the page: this dialog
 * hands the finished print row back via onPosted. The draft-edit
 * dialog lives in daybook-expense-edit-dialog.tsx.
 */
import * as React from "react"
import { CheckCircle2 } from "lucide-react"
import { submissionToken, resetSubmissionToken } from "@/lib/idempotency"
import { isWageCategoryName } from "@/lib/dialog-calcs"
import { createExpense, createExpenseCategory, postExpense } from "@/app/actions/finance"
import { createEmployee } from "@/app/actions/masters"
import type { ExpenseVoucher } from "@/lib/types/database"
import { formatCurrency } from "@/lib/utils"
import { ConfirmDialog, SubmitSpinner, isPositive } from "@/components/erp-ui"
import {
  Field,
  Modal,
  inputClass,
  primaryButtonClass,
  secondaryButtonClass,
} from "@/components/erp-form"

/** The fallback category names the old modal showed when the database had no active categories. */
export const FALLBACK_EXPENSE_CATEGORIES = [
  "Generator Fuel & Diesel",
  "Electricity & Utility Bills",
  "Machine Repair & Maintenance",
  "Loading & Unloading Wages",
  "Transport & Local Cartage",
  "Staff Refreshment & Food",
  "General Store Supplies",
]


/** Re-exported for the draft-edit dialog; the pure helper lives in
 * lib/dialog-calcs so it is unit-testable without server actions. */
export { isWageCategoryName }

/**
 * Expense category select with inline "+ New": add a custom category
 * right from the expense form (no trip to Masters), auto-selected on
 * save. A name that already exists (any casing) selects the existing
 * category instead of creating a duplicate; the server re-checks.
 * Shared by the create and draft-edit expense dialogs.
 */
export function ExpenseCategoryField({
  id,
  categories,
  value,
  onChange,
}: {
  id: string
  categories: any[]
  value: string
  onChange: (name: string, categoryId: string) => void
}) {
  const [added, setAdded] = React.useState<any[]>([])
  const [showNew, setShowNew] = React.useState(false)
  const [newName, setNewName] = React.useState("")
  const [saving, setSaving] = React.useState(false)
  const [error, setError] = React.useState("")
  const savingRef = React.useRef(false)

  const active = [...categories, ...added].filter(
    (c: any, i: number, arr: any[]) =>
      c.is_active !== false && arr.findIndex((x: any) => x.id === c.id) === i,
  )
  // Keep the current value selectable even if it is not (or no longer)
  // an active category row — e.g. a fallback name or a renamed draft.
  const options = !value || active.some((c: any) => c.name === value)
    ? active
    : [...active, { id: `current-${value}`, name: value }]

  const handleAdd = async () => {
    const name = newName.trim()
    if (!name || savingRef.current) return
    const existing = [...categories, ...added].find(
      (c: any) => String(c.name).trim().toLowerCase() === name.toLowerCase(),
    )
    if (existing) {
      if (existing.is_active === false) {
        setError(`"${existing.name}" already exists but is inactive — reactivate it on the Masters page.`)
        return
      }
      onChange(existing.name, existing.id)
      setShowNew(false)
      setNewName("")
      setError("")
      return
    }
    savingRef.current = true
    setSaving(true)
    setError("")
    try {
      const res = await createExpenseCategory({ name })
      if (!res.success || !(res.data as any)?.id) {
        setError(res.error ?? "Could not create the category.")
        return
      }
      const row: any = res.data
      setAdded((prev) => [...prev, row])
      onChange(row.name, row.id)
      setShowNew(false)
      setNewName("")
    } finally {
      savingRef.current = false
      setSaving(false)
    }
  }

  return (
    <Field id={id} label="Expense Category" required>
      <div className="flex gap-2">
        <select
          id={id}
          title={value}
          required
          value={value}
          onChange={(e) => {
            const cat = active.find((c: any) => c.name === e.target.value)
            onChange(e.target.value, cat ? cat.id : "")
          }}
          className={inputClass}
        >
          <option value="">Select category</option>
          {active.length > 0 ? (
            options.map((c: any) => (
              <option key={c.id} value={c.name}>{c.name}</option>
            ))
          ) : (
            FALLBACK_EXPENSE_CATEGORIES.map((name) => (
              <option key={name} value={name}>{name}</option>
            ))
          )}
        </select>
        <button
          type="button"
          onClick={() => { setShowNew((v) => !v); setError("") }}
          className="shrink-0 px-3 py-2 rounded-lg bg-card border border-border text-xs font-semibold cursor-pointer"
        >
          + New
        </button>
      </div>
      {active.length === 0 && (
        <p className="mt-1 text-[11px] text-muted-foreground">No categories in the database yet — these are fallback names, or add a real one with + New.</p>
      )}
      {showNew && (
        <div className="mt-2 flex gap-2">
          <input
            type="text"
            value={newName}
            onChange={(e) => setNewName(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") { e.preventDefault(); void handleAdd() }
            }}
            placeholder="New category name, e.g. Daily Wages"
            className={inputClass}
            autoFocus
          />
          <button
            type="button"
            onClick={() => void handleAdd()}
            disabled={saving || !newName.trim()}
            className="shrink-0 px-3 py-2 rounded-lg bg-emerald-600 hover:bg-emerald-500 text-white text-xs font-semibold cursor-pointer disabled:opacity-60"
          >
            {saving ? "Saving…" : "Add category"}
          </button>
        </div>
      )}
      {error && <p className="mt-1 text-[11px] text-red-600 dark:text-red-400">{error}</p>}
    </Field>
  )
}

/**
 * Daily wage / worker payment section of the expense form. When on,
 * the expense also records the payment against the selected employee
 * in the Employee section (Employees → Advances, status recovered —
 * already paid here, never deducted again). Includes inline
 * "+ New employee" for a worker who is not in the system yet.
 * Shared by the create and draft-edit expense dialogs.
 */
export function DailyWageFields({
  idPrefix,
  employees,
  isWage,
  onToggle,
  employeeId,
  onEmployeeChange,
  wageDate,
  onWageDateChange,
  amount,
}: {
  idPrefix: string
  employees: any[]
  isWage: boolean
  onToggle: (on: boolean) => void
  employeeId: string
  /** (id, employee row or null) — the dialog fills the payee from the row. */
  onEmployeeChange: (id: string, employee: any | null) => void
  wageDate: string
  onWageDateChange: (date: string) => void
  /** Current expense amount — becomes a new worker's daily rate. */
  amount: number
}) {
  const [added, setAdded] = React.useState<any[]>([])
  const [showNew, setShowNew] = React.useState(false)
  const [newName, setNewName] = React.useState("")
  const [newCode, setNewCode] = React.useState("")
  const [saving, setSaving] = React.useState(false)
  const [error, setError] = React.useState("")
  const savingRef = React.useRef(false)

  const active = [...employees, ...added].filter(
    (e: any, i: number, arr: any[]) =>
      e.is_active !== false && arr.findIndex((x: any) => x.id === e.id) === i,
  )

  const openNew = () => {
    setShowNew((v) => !v)
    setError("")
    if (!newCode) setNewCode(`DW-${String(active.length + 1).padStart(3, "0")}`)
  }

  const handleAddEmployee = async () => {
    const name = newName.trim()
    if (!name || savingRef.current) return
    const existing = [...employees, ...added].find(
      (e: any) => String(e.full_name).trim().toLowerCase() === name.toLowerCase(),
    )
    if (existing) {
      if (existing.is_active === false) {
        setError(`"${existing.full_name}" already exists but is inactive — reactivate them in Employees.`)
        return
      }
      onEmployeeChange(existing.id, existing)
      setShowNew(false)
      setNewName("")
      setError("")
      return
    }
    if (!newCode.trim()) return setError("Employee code is required.")
    if (active.some((e: any) => String(e.code).trim().toLowerCase() === newCode.trim().toLowerCase())) {
      return setError(`An employee with code "${newCode.trim()}" already exists. Pick a different code.`)
    }
    savingRef.current = true
    setSaving(true)
    setError("")
    try {
      const res = await createEmployee({
        code: newCode.trim(),
        full_name: name,
        designation: "Daily wage worker",
        pay_type: "daily",
        base_rate: amount > 0 ? amount : 0,
        joining_date: wageDate || undefined,
      })
      if (!res.success || !(res.data as any)?.id) {
        setError(res.error ?? "Could not create the employee.")
        return
      }
      const row: any = res.data
      setAdded((prev) => [...prev, row])
      onEmployeeChange(row.id, row)
      setShowNew(false)
      setNewName("")
      setNewCode("")
    } finally {
      savingRef.current = false
      setSaving(false)
    }
  }

  return (
    <div className="rounded-lg border border-border p-3 space-y-3">
      <label className="flex items-center gap-2 cursor-pointer font-semibold" htmlFor={`${idPrefix}-is-wage`}>
        <input
          id={`${idPrefix}-is-wage`}
          type="checkbox"
          checked={isWage}
          onChange={(e) => onToggle(e.target.checked)}
          className="h-4 w-4"
        />
        Daily wage / worker payment
      </label>
      {isWage && (
        <>
          <p className="text-[11px] text-muted-foreground">
            Paid from Daybook cash as usual, and also recorded against the worker in
            Employees → Advances (status: recovered — already paid, so payroll never deducts it again).
          </p>
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <Field id={`${idPrefix}-wage-employee`} label="Worker / Employee" required>
              <div className="flex gap-2">
                <select
                  id={`${idPrefix}-wage-employee`}
                  required
                  value={employeeId}
                  onChange={(e) => {
                    const emp = active.find((x: any) => x.id === e.target.value) ?? null
                    onEmployeeChange(e.target.value, emp)
                  }}
                  className={inputClass}
                >
                  <option value="">Select worker</option>
                  {employeeId && !active.some((e: any) => e.id === employeeId) && (
                    <option value={employeeId}>Current worker (not in active list)</option>
                  )}
                  {active.map((e: any) => (
                    <option key={e.id} value={e.id}>{e.full_name} ({e.code})</option>
                  ))}
                </select>
                <button
                  type="button"
                  onClick={openNew}
                  className="shrink-0 px-3 py-2 rounded-lg bg-card border border-border text-xs font-semibold cursor-pointer"
                >
                  + New
                </button>
              </div>
            </Field>
            <Field id={`${idPrefix}-wage-date`} label="Wage date" required>
              <input
                id={`${idPrefix}-wage-date`}
                type="date"
                required
                value={wageDate}
                onChange={(e) => onWageDateChange(e.target.value)}
                className={inputClass}
              />
            </Field>
          </div>
          {showNew && (
            <div className="grid grid-cols-1 sm:grid-cols-[1fr_auto_auto] gap-2">
              <input
                type="text"
                value={newName}
                onChange={(e) => setNewName(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter") { e.preventDefault(); void handleAddEmployee() }
                }}
                placeholder="Worker name, e.g. Ahmed"
                className={inputClass}
                autoFocus
              />
              <input
                type="text"
                value={newCode}
                onChange={(e) => setNewCode(e.target.value)}
                placeholder="Code"
                title="Employee code"
                className={`${inputClass} sm:w-28`}
              />
              <button
                type="button"
                onClick={() => void handleAddEmployee()}
                disabled={saving || !newName.trim()}
                className="shrink-0 px-3 py-2 rounded-lg bg-emerald-600 hover:bg-emerald-500 text-white text-xs font-semibold cursor-pointer disabled:opacity-60"
              >
                {saving ? "Saving…" : "Add worker"}
              </button>
            </div>
          )}
          {showNew && (
            <p className="text-[11px] text-muted-foreground">
              The new worker&apos;s daily rate will be set to this expense amount
              ({formatCurrency(amount > 0 ? amount : 0)}) — set the amount below first if the rate is different.
            </p>
          )}
          {error && <p className="text-[11px] text-red-600 dark:text-red-400">{error}</p>}
        </>
      )}
    </div>
  )
}

export function DaybookExpenseDialog({
  open,
  onClose,
  cashAccounts,
  vendors,
  expenseCategories,
  employees,
  recordCount,
  onPosted,
  onDraftSaved,
}: {
  open: boolean
  onClose: () => void
  cashAccounts: any[]
  vendors: any[]
  expenseCategories: any[]
  /** Active employees for the daily-wage worker selector. */
  employees: any[]
  /** expenses total — only used for the draft preview number. */
  recordCount: number
  /** (notice, print row) — the page sets its notice, shows the print document and reloads. */
  onPosted: (notice: string, printExpense: any) => void
  onDraftSaved: (notice: string) => void
}) {
  const [categoryName, setCategoryName] = React.useState("")
  const [expCategoryId, setExpCategoryId] = React.useState("")
  const [payee, setPayee] = React.useState("")
  const [amount, setAmount] = React.useState<number>(0)
  const [paymentMethod, setPaymentMethod] = React.useState<"cash" | "bank">("cash")
  const [description, setDescription] = React.useState("")
  const [expSettlement, setExpSettlement] = React.useState<"paid" | "credit">("paid")
  const [expVendorId, setExpVendorId] = React.useState("")
  const [expCashAccountId, setExpCashAccountId] = React.useState("")
  const [isWage, setIsWage] = React.useState(false)
  const [wageEmployeeId, setWageEmployeeId] = React.useState("")
  const [wageDate, setWageDate] = React.useState("")
  const [error, setError] = React.useState("")
  const [isPending, setIsPending] = React.useState(false)
  const [showConfirm, setShowConfirm] = React.useState(false)
  const [draftExpense, setDraftExpense] = React.useState<ExpenseVoucher | null>(null)
  const expenseGuard = React.useRef(false)
  const wagePayeeRef = React.useRef("")
  const expenseTokenRef = React.useRef<string | null>(null)

  // Fresh create on every open, with the old defaults: the fallback
  // empty category and amount, cash, paid, and the first cash-kind account
  // (no fallback to another kind — if none exists the account stays
  // empty and validation names it). Closing without saving discards
  // edits.
  React.useEffect(() => {
    if (!open) return
    setCategoryName("")
    setExpCategoryId("")
    setPayee("")
    setAmount(0)
    setPaymentMethod("cash")
    setDescription("")
    setExpSettlement("paid")
    setExpVendorId("")
    setIsWage(false)
    setWageEmployeeId("")
    wagePayeeRef.current = ""
    setWageDate(new Date().toLocaleDateString("en-CA"))
    const first = cashAccounts.find((a) => a.account_kind === "cash")
    setExpCashAccountId(first ? first.id : "")
    setError("")
    setIsPending(false)
    setShowConfirm(false)
    setDraftExpense(null)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open ])

  const expenseFormError = (): string | null => {
    if (!payee.trim()) return "Payee is required — who was this expense paid to?"
    if (!categoryName.trim()) return "Select or enter an expense category."
    if (!description.trim()) return "A short description is required so the daybook stays auditable."
    if (!isPositive(amount)) return "Expense amount must be greater than zero."
    if (isWage && !wageEmployeeId) return "Select the worker this daily wage is paid to (or add them with + New)."
    if (isWage && !wageDate) return "Select the wage date."
    if (expSettlement === "credit" && !expVendorId) return "A credit expense needs a vendor — the unpaid amount has to be owed to someone."
    if (expSettlement === "paid" && !expCashAccountId) return "Select the cash account this expense is paid from."
    return null
  }

  const expensePayload = () => ({
    categoryName, categoryId: expCategoryId || undefined, payee: payee.trim(), amount, paymentMethod,
    description: description.trim(), settlement: expSettlement,
    vendorId: expSettlement === "credit" ? expVendorId : undefined,
    cashAccountId: expSettlement === "paid" ? expCashAccountId : undefined,
    // Daily wage: the wage date is the expense date, and the payment is
    // also recorded against the worker in the Employee section.
    date: isWage ? wageDate : undefined,
    wageEmployeeId: isWage ? wageEmployeeId : undefined,
    clientToken: submissionToken(expenseTokenRef, "expense"),
  })

  const handleAddExpense = (e: React.FormEvent) => {
    e.preventDefault()
    if (isPending) return
    const validationError = expenseFormError()
    if (validationError) return setError(validationError)
    setError("")
    setDraftExpense({
      id: `exp-${Date.now()}`,
      expense_no: `EXP-2026-${String(recordCount + 1).padStart(3, "0")}`,
      date: new Date().toISOString(),
      category_id: expCategoryId || "",
      category_name: categoryName,
      payee,
      amount,
      payment_method: paymentMethod,
      description,
      status: "posted",
      created_at: new Date().toISOString(),
    })
    setShowConfirm(true)
  }

  const handleConfirmExpense = async () => {
    if (!draftExpense || expenseGuard.current) return
    expenseGuard.current = true
    setIsPending(true)
    try {
      const created = await createExpense(expensePayload())
      if (!created.success || !(created.data as any)?.id) {
        setError(created.error ?? "Could not create the expense.")
        setShowConfirm(false)
        return
      }
      const posted = await postExpense((created.data as any).id)
      if (!posted.success) {
        setError(posted.error ?? "Could not post the expense.")
        setShowConfirm(false)
        return
      }
      const row: any = posted.data ?? created.data
      const wageWorker = employees.find((e: any) => e.id === wageEmployeeId)
      const notice = `${row.expense_no ?? draftExpense.expense_no} posted — ${formatCurrency(amount)} for ${categoryName} (${expSettlement === "credit" ? "credit, unpaid" : paymentMethod}).${isWage ? ` Daily wage recorded for ${wageWorker?.full_name ?? payee} in Employees → Advances.` : ""}`
      const printExpense = { ...draftExpense, ...row, status: "posted", category_name: categoryName, payee, amount, payment_method: paymentMethod, description }
      onClose()
      onPosted(notice, printExpense)
      resetSubmissionToken(expenseTokenRef)
      setDraftExpense(null)
    } finally {
      setIsPending(false)
      expenseGuard.current = false
    }
  }

  const handleSaveExpenseDraft = async () => {
    if (isPending || expenseGuard.current) return
    const validationError = expenseFormError()
    if (validationError) return setError(validationError)
    expenseGuard.current = true
    setIsPending(true)
    try {
      const created = await createExpense(expensePayload())
      if (!created.success || !(created.data as any)?.id) {
        setError(created.error ?? "Could not save the expense draft.")
        return
      }
      const row: any = created.data
      onDraftSaved(`${row.expense_no ?? "Expense"} saved as draft — post it from the expenses table below.${isWage ? " The daily wage is recorded in Employees → Advances; deleting this draft reverses it." : ""}`)
      onClose()
      resetSubmissionToken(expenseTokenRef)
    } finally {
      setIsPending(false)
      expenseGuard.current = false
    }
  }

  const setCategory = (name: string, categoryId: string) => {
    setCategoryName(name)
    setExpCategoryId(categoryId)
    // A wages category means a worker payment — turn the option on
    // (the user can still turn it off for a lump-sum wages expense).
    if (isWageCategoryName(name)) {
      setIsWage(true)
      setExpSettlement("paid")
    }
  }

  const handleWageToggle = (on: boolean) => {
    setIsWage(on)
    if (on) setExpSettlement("paid")
  }

  const handleWageEmployee = (id: string, employee: any | null) => {
    setWageEmployeeId(id)
    // The worker is the payee — fill it in unless a different payee
    // was already typed by hand.
    if (employee && (!payee.trim() || payee.trim() === wagePayeeRef.current
      || employees.some((e: any) => e.full_name === payee.trim()))) {
      wagePayeeRef.current = employee.full_name
      setPayee(employee.full_name)
    }
  }

  if (!open) return null
  return (
    <>
      <Modal
        open={open}
        onClose={showConfirm ? () => {} : onClose}
        title="Record Operational Expense"
        description="Money spent running the godown — fuel, repairs, wages. Posted expenses reduce cash."
        wide
      >
        <form onSubmit={handleAddExpense} className="space-y-4 text-xs">
          {error && (
            <p className="text-xs text-red-600 dark:text-red-400">{error}</p>
          )}
          <ExpenseCategoryField
            id="expense-category"
            categories={expenseCategories}
            value={categoryName}
            onChange={setCategory}
          />

          <DailyWageFields
            idPrefix="expense"
            employees={employees}
            isWage={isWage}
            onToggle={handleWageToggle}
            employeeId={wageEmployeeId}
            onEmployeeChange={handleWageEmployee}
            wageDate={wageDate}
            onWageDateChange={setWageDate}
            amount={amount}
          />

          <Field id="payee-vendor-name" label="Payee / Vendor Name" required>
            <input
              id="payee-vendor-name"
              type="text"
              value={payee}
              onChange={(e) => setPayee(e.target.value)}
              placeholder="e.g. Parco / Electrician"
              className={inputClass}
              required
            />
          </Field>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <Field id="amount-pkr" label="Amount (PKR)" required>
              <input
                id="amount-pkr"
                type="number"
                value={amount}
                onChange={(e) => setAmount(Number(e.target.value))}
                min="1"
                className={`${inputClass} font-mono`}
                required
              />
            </Field>
            <Field id="paid-from" label="Paid From" required>
              <select
                id="paid-from"
                required
                value={paymentMethod}
                onChange={(e) => setPaymentMethod(e.target.value as "cash" | "bank")}
                className={inputClass}
              >
                <option value="cash">Godown Cash Counter</option>
                <option value="bank">Bank Account</option>
              </select>
            </Field>
          </div>

          <Field id="settlement" label="Settlement" required>
            <select
              id="settlement"
              required
              disabled={isWage}
              value={expSettlement}
              onChange={(e) => setExpSettlement(e.target.value as "paid" | "credit")}
              className={inputClass}
            >
              <option value="paid">Paid now (cash out on posting)</option>
              <option value="credit">Credit (unpaid — settle later as a vendor payment)</option>
            </select>
            {isWage && <p className="mt-1 text-[11px] text-muted-foreground">A daily wage is paid to the worker now, so it is always &quot;Paid now&quot;.</p>}
          </Field>
          {expSettlement === "credit" && (
            <Field id="vendor-owed" label="Vendor owed" required>
              <select
                id="vendor-owed"
                title={vendors.find((v: any) => v.id === expVendorId)?.name ?? ""}
                value={expVendorId}
                onChange={(e) => setExpVendorId(e.target.value)}
                className={inputClass}
                required
              >
                <option value="">Select vendor</option>
                {vendors.map((v: any) => (<option key={v.id} value={v.id}>{v.name}</option>))}
              </select>
            </Field>
          )}
          {expSettlement === "paid" && (
            <Field id="cash-account" label="Cash account" required>
              <select
                id="cash-account"
                title={cashAccounts.find((a) => a.id === expCashAccountId) ? `${cashAccounts.find((a) => a.id === expCashAccountId)?.code} — ${cashAccounts.find((a) => a.id === expCashAccountId)?.name}` : ""}
                value={expCashAccountId}
                onChange={(e) => setExpCashAccountId(e.target.value)}
                className={inputClass}
                required
              >
                <option value="">Select account</option>
                {cashAccounts.filter((a) => a.account_kind === paymentMethod && a.is_active !== false).map((a) => (<option key={a.id} value={a.id}>{a.code} — {a.name}</option>))}
              </select>
              {cashAccounts.filter((a) => a.account_kind === paymentMethod && a.is_active !== false).length === 0 && (<p className="mt-1 text-[11px] text-muted-foreground">No {paymentMethod} account yet — create one on the Masters page.</p>)}
            </Field>
          )}

          <Field id="particulars-description" label="Particulars / Description" required>
            <input
              id="particulars-description"
              type="text"
              required
              value={description}
              onChange={(e) => setDescription(e.target.value)}
              placeholder="e.g. 50L diesel for cleaner"
              className={inputClass}
            />
          </Field>


          <div className="flex items-center justify-end gap-3 pt-2">
            <button type="button" onClick={onClose} className={secondaryButtonClass}>
              Cancel
            </button>
            <button
              type="button"
              onClick={handleSaveExpenseDraft}
              disabled={isPending}
              className="px-4 py-2 rounded-lg bg-card border border-border text-xs font-semibold cursor-pointer disabled:opacity-60"
            >
              {isPending ? "Saving…" : "Save as draft"}
            </button>
            <button type="submit" disabled={isPending} className={primaryButtonClass}>
              {isPending ? <SubmitSpinner /> : <CheckCircle2 className="h-4 w-4" />}
              <span>{isPending ? "Posting…" : "Post Expense to Cashbook"}</span>
            </button>
          </div>
        </form>
      </Modal>
      <ConfirmDialog
        open={showConfirm}
        title="Post this expense?"
        description={draftExpense ? `${draftExpense.expense_no}: ${formatCurrency(draftExpense.amount)} to ${draftExpense.payee} for ${draftExpense.category_name} (${expSettlement === "credit" ? "credit, unpaid" : `paid via ${draftExpense.payment_method}`}).${isWage ? " Also recorded against the worker in Employees → Advances." : ""}` : ""}
        confirmLabel="Post Expense to Cashbook"
        pending={isPending}
        onConfirm={handleConfirmExpense}
        onCancel={() => { setShowConfirm(false); setDraftExpense(null) }}
      />
    </>
  )
}
