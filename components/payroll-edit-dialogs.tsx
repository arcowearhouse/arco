"use client"

/**
 * Per-row Edit dialogs for Group C: one advance, one payroll period,
 * one payroll payment. Each opens prefilled from its row, disables
 * while saving, and carries a submission token so the server's cash
 * correction replays instead of double-posting on a retry.
 */
import * as React from "react"
import { submissionToken, resetSubmissionToken } from "@/lib/idempotency"
import {
  updateAdvance,
  updatePayrollPeriod,
  updatePayrollPayment,
} from "@/app/actions/payroll"
import { formatCurrency } from "@/lib/utils"
import { SubmitSpinner } from "@/components/erp-ui"
import {
  Field,
  Modal,
  inputClass,
  primaryButtonClass,
  secondaryButtonClass,
} from "@/components/erp-form"

function DialogButtons({ pending, label, onClose }: { pending: boolean; label: string; onClose: () => void }) {
  return (
    <div className="flex items-center justify-end gap-3 pt-2">
      <button type="button" onClick={onClose} disabled={pending} className={secondaryButtonClass}>
        Cancel
      </button>
      <button type="submit" disabled={pending} className={primaryButtonClass}>
        {pending ? <SubmitSpinner /> : null}
        <span>{pending ? "Saving…" : label}</span>
      </button>
    </div>
  )
}

export function AdvanceEditDialog({
  open, onClose, advance, employeeName, employees, cashAccounts, onSaved,
}: {
  open: boolean
  onClose: () => void
  advance: any | null
  employeeName: string
  employees: any[]
  cashAccounts: any[]
  onSaved: (notice: string) => void
}) {
  const [employeeId, setEmployeeId] = React.useState("")
  const [amount, setAmount] = React.useState("")
  const [date, setDate] = React.useState("")
  const [notes, setNotes] = React.useState("")
  const [accountId, setAccountId] = React.useState("")
  const [error, setError] = React.useState("")
  const [pending, setPending] = React.useState(false)
  const tokenRef = React.useRef<string | null>(null)

  React.useEffect(() => {
    if (open && advance) {
      setEmployeeId(advance.employee_id ?? "")
      setAmount(String(advance.amount ?? ""))
      setDate(String(advance.date ?? "").slice(0, 10))
      setNotes(advance.notes ?? "")
      setAccountId(advance.cash_account_id ?? "")
      setError("")
      setPending(false)
    }
  }, [open, advance])

  if (!open || !advance) return null
  const recovered = Number(advance.recovered_amount || 0)

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault()
    if (pending) return
    if (!(Number(amount) > 0)) return setError("Advance amount must be greater than zero.")
    if (Number(amount) < recovered)
      return setError(`Amount is below the ${formatCurrency(recovered)} already recovered by payroll.`)
    const acct = cashAccounts.find((a: any) => a.id === accountId)
    setPending(true)
    try {
      const res = await updateAdvance({
        id: advance.id,
        employeeId: employeeId || undefined,
        date: date || undefined,
        amount: Number(amount),
        notes: notes.trim() || null,
        cashAccountId: accountId || null,
        account: (acct?.account_kind ?? advance.account ?? "cash") as "cash" | "bank" | "online",
        clientToken: submissionToken(tokenRef, "advedit"),
      })
      if (!res.success) return setError(res.error ?? "Could not edit advance.")
      resetSubmissionToken(tokenRef)
      onSaved("Advance updated — cash entry corrected with it.")
      onClose()
    } finally {
      setPending(false)
    }
  }

  return (
    <Modal open={open} onClose={onClose} title="Edit advance"
      description={`${employeeName} — recovered so far: ${formatCurrency(recovered)}.`}>
      <form onSubmit={handleSubmit} className="space-y-4 text-xs">
        {error && <p className="text-xs text-red-600 dark:text-red-400">{error}</p>}
        <Field id="adv-edit-employee" label="Employee" required>
          <select id="adv-edit-employee" value={employeeId} onChange={(e) => setEmployeeId(e.target.value)} className={inputClass}>
            {employees.map((emp: any) => (
              <option key={emp.id} value={emp.id}>{emp.full_name}</option>
            ))}
          </select>
        </Field>
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
          <Field id="adv-edit-amount" label="Amount" required>
            <input id="adv-edit-amount" type="number" min="0" step="0.01" value={amount}
              onChange={(e) => setAmount(e.target.value)} className={`${inputClass} font-mono`} required />
          </Field>
          <Field id="adv-edit-date" label="Date">
            <input id="adv-edit-date" type="date" value={date}
              onChange={(e) => setDate(e.target.value)} className={`${inputClass} font-mono`} />
          </Field>
        </div>
        <Field id="adv-edit-account" label="Cash account">
          <select id="adv-edit-account" value={accountId} onChange={(e) => setAccountId(e.target.value)} className={inputClass}>
            <option value="">Cash (no specific account)</option>
            {cashAccounts.map((a: any) => (
              <option key={a.id} value={a.id}>{a.name}</option>
            ))}
          </select>
        </Field>
        <Field id="adv-edit-notes" label="Notes">
          <input id="adv-edit-notes" type="text" value={notes}
            onChange={(e) => setNotes(e.target.value)} className={inputClass} />
        </Field>
        <DialogButtons pending={pending} label="Save advance" onClose={onClose} />
      </form>
    </Modal>
  )
}

export function PayrollPeriodEditDialog({
  open, onClose, period, employeeName, onSaved,
}: {
  open: boolean
  onClose: () => void
  period: any | null
  employeeName: string
  onSaved: (notice: string) => void
}) {
  const [bonus, setBonus] = React.useState("")
  const [deductions, setDeductions] = React.useState("")
  const [previousBalance, setPreviousBalance] = React.useState("")
  const [notes, setNotes] = React.useState("")
  const [error, setError] = React.useState("")
  const [pending, setPending] = React.useState(false)

  React.useEffect(() => {
    if (open && period) {
      setBonus(String(period.bonus ?? 0))
      setDeductions(String(period.deductions ?? 0))
      setPreviousBalance(String(period.previous_balance ?? 0))
      setNotes(period.notes ?? "")
      setError("")
      setPending(false)
    }
  }, [open, period])

  if (!open || !period) return null
  const netPreview = Math.max(0,
    Number(period.base_pay || 0) + Number(period.overtime_pay || 0) + (Number(bonus) || 0)
    - Number(period.advance_recovery || 0) - (Number(deductions) || 0)
    + (Number(previousBalance) || 0) + Number(period.adjustment_amount || 0))

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault()
    if (pending) return
    if (!(Number(bonus) >= 0) || !(Number(deductions) >= 0))
      return setError("Bonus and deductions must be zero or more.")
    if (netPreview < Number(period.paid_amount || 0))
      return setError(`Net payable (${formatCurrency(netPreview)}) would drop below amounts already paid (${formatCurrency(Number(period.paid_amount || 0))}). Edit or delete a payment first.`)
    setPending(true)
    try {
      const res = await updatePayrollPeriod({
        id: period.id,
        bonus: Number(bonus),
        deductions: Number(deductions),
        previousBalance: Number(previousBalance) || 0,
        notes: notes.trim() || null,
      })
      if (!res.success) return setError(res.error ?? "Could not edit payroll.")
      onSaved("Payroll updated — net, balance and status recomputed.")
      onClose()
    } finally {
      setPending(false)
    }
  }

  return (
    <Modal open={open} onClose={onClose} title="Edit payroll"
      description={`${employeeName} — ${period.month}/${period.year} (${period.status}). Base ${formatCurrency(Number(period.base_pay || 0))} + overtime ${formatCurrency(Number(period.overtime_pay || 0))} − advance recovery ${formatCurrency(Number(period.advance_recovery || 0))} stay as run.`}>
      <form onSubmit={handleSubmit} className="space-y-4 text-xs">
        {error && <p className="text-xs text-red-600 dark:text-red-400">{error}</p>}
        <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
          <Field id="period-edit-bonus" label="Bonus">
            <input id="period-edit-bonus" type="number" min="0" step="0.01" value={bonus}
              onChange={(e) => setBonus(e.target.value)} className={`${inputClass} font-mono`} />
          </Field>
          <Field id="period-edit-deductions" label="Deductions">
            <input id="period-edit-deductions" type="number" min="0" step="0.01" value={deductions}
              onChange={(e) => setDeductions(e.target.value)} className={`${inputClass} font-mono`} />
          </Field>
          <Field id="period-edit-prev" label="Previous balance">
            <input id="period-edit-prev" type="number" step="0.01" value={previousBalance}
              onChange={(e) => setPreviousBalance(e.target.value)} className={`${inputClass} font-mono`} />
          </Field>
        </div>
        <Field id="period-edit-notes" label="Notes">
          <input id="period-edit-notes" type="text" value={notes}
            onChange={(e) => setNotes(e.target.value)} className={inputClass} />
        </Field>
        <p className="text-[11px] text-muted-foreground">
          Net payable after edit: <strong className="text-foreground">{formatCurrency(netPreview)}</strong>
          {" "}· already paid {formatCurrency(Number(period.paid_amount || 0))}
        </p>
        <DialogButtons pending={pending} label="Save payroll" onClose={onClose} />
      </form>
    </Modal>
  )
}

export function PayrollPaymentEditDialog({
  open, onClose, payment, period, employeeName, cashAccounts, onSaved,
}: {
  open: boolean
  onClose: () => void
  payment: any | null
  period: any | null
  employeeName: string
  cashAccounts: any[]
  onSaved: (notice: string) => void
}) {
  const [amount, setAmount] = React.useState("")
  const [date, setDate] = React.useState("")
  const [method, setMethod] = React.useState("cash")
  const [accountId, setAccountId] = React.useState("")
  const [ref, setRef] = React.useState("")
  const [error, setError] = React.useState("")
  const [pending, setPending] = React.useState(false)
  const tokenRef = React.useRef<string | null>(null)

  React.useEffect(() => {
    if (open && payment) {
      setAmount(String(payment.amount ?? ""))
      setDate(String(payment.date ?? "").slice(0, 10))
      setMethod(payment.payment_method ?? "cash")
      setAccountId(payment.cash_account_id ?? "")
      setRef(payment.reference_no ?? "")
      setError("")
      setPending(false)
    }
  }, [open, payment])

  if (!open || !payment) return null

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault()
    if (pending) return
    if (!(Number(amount) > 0)) return setError("Payment amount must be greater than zero.")
    const acct = cashAccounts.find((a: any) => a.id === accountId)
    setPending(true)
    try {
      const res = await updatePayrollPayment({
        id: payment.id,
        amount: Number(amount),
        date: date || undefined,
        paymentMethod: method,
        cashAccountId: accountId || null,
        account: (acct?.account_kind ?? payment.account ?? "cash") as "cash" | "bank" | "online",
        referenceNo: ref.trim() || null,
        clientToken: submissionToken(tokenRef, "payedit"),
      })
      if (!res.success) return setError(res.error ?? "Could not edit payment.")
      resetSubmissionToken(tokenRef)
      onSaved("Payment updated — cash entry and period balance corrected with it.")
      onClose()
    } finally {
      setPending(false)
    }
  }

  return (
    <Modal open={open} onClose={onClose} title="Edit payroll payment"
      description={`${employeeName}${period ? ` — ${period.month}/${period.year}` : ""}.`}>
      <form onSubmit={handleSubmit} className="space-y-4 text-xs">
        {error && <p className="text-xs text-red-600 dark:text-red-400">{error}</p>}
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
          <Field id="pay-edit-amount" label="Amount" required>
            <input id="pay-edit-amount" type="number" min="0" step="0.01" value={amount}
              onChange={(e) => setAmount(e.target.value)} className={`${inputClass} font-mono`} required />
          </Field>
          <Field id="pay-edit-date" label="Date">
            <input id="pay-edit-date" type="date" value={date}
              onChange={(e) => setDate(e.target.value)} className={`${inputClass} font-mono`} />
          </Field>
        </div>
        <Field id="pay-edit-account" label="Cash account">
          <select id="pay-edit-account" value={accountId} onChange={(e) => setAccountId(e.target.value)} className={inputClass}>
            <option value="">Cash (no specific account)</option>
            {cashAccounts.map((a: any) => (
              <option key={a.id} value={a.id}>{a.name}</option>
            ))}
          </select>
        </Field>
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
          <Field id="pay-edit-method" label="Method">
            <select id="pay-edit-method" value={method} onChange={(e) => setMethod(e.target.value)} className={inputClass}>
              <option value="cash">Cash</option>
              <option value="bank">Bank transfer</option>
              <option value="cheque">Cheque</option>
              <option value="online">Online</option>
            </select>
          </Field>
          <Field id="pay-edit-ref" label="Reference">
            <input id="pay-edit-ref" type="text" value={ref}
              onChange={(e) => setRef(e.target.value)} className={inputClass} />
          </Field>
        </div>
        <DialogButtons pending={pending} label="Save payment" onClose={onClose} />
      </form>
    </Modal>
  )
}
