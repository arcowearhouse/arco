"use client"

/**
 * Generic Edit dialog for one entry row (draft or posted).
 *
 * Posted entries are never edited in place: saving creates a corrected
 * entry and reverses the original with the mandatory reason typed here,
 * so every ledger effect (cash, party, stock, payables/receivables) is
 * reversed and re-posted. Draft entries save in place. The dialog only
 * collects field values + reason; the page owns the server action,
 * the duplicate-guard token and the pending state, and disables Save
 * while a save is in flight so a triple-click cannot create three
 * corrected entries.
 */

import * as React from "react"

export type PostedEditField = {
  key: string
  label: string
  type?: "text" | "number" | "date" | "select" | "textarea"
  options?: { value: string; label: string }[]
  required?: boolean
  min?: number
  step?: string
  placeholder?: string
  /** Shown under the field, e.g. "Lines are preserved". */
  hint?: string
}

export type PostedEditValues = Record<string, string>

const inputCls =
  "w-full px-2.5 py-2 rounded-lg bg-background border border-border text-foreground"

export function PostedEditDialog(props: {
  open: boolean
  title: string
  /** What saving does, in plain words (corrected entry + reversal, or draft save). */
  description: string
  fields: PostedEditField[]
  initial: PostedEditValues
  /** Posted corrections need a reason; draft edits do not. */
  requireReason?: boolean
  reasonLabel?: string
  saveLabel?: string
  pending: boolean
  error?: string
  onClose: () => void
  onSave: (values: PostedEditValues, reason: string) => void | Promise<void>
}) {
  const { open, fields, initial } = props
  const [values, setValues] = React.useState<PostedEditValues>(initial)
  const [reason, setReason] = React.useState("")
  const [localError, setLocalError] = React.useState("")

  // Re-seed every time the dialog opens for a (possibly different) row.
  const seedKey = open ? JSON.stringify(initial) : ""
  const seededRef = React.useRef("")
  React.useEffect(() => {
    if (open && seededRef.current !== seedKey) {
      seededRef.current = seedKey
      setValues(initial)
      setReason("")
      setLocalError("")
    }
    if (!open) seededRef.current = ""
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, seedKey])

  if (!open) return null

  const handleSave = () => {
    if (props.pending) return
    for (const f of fields) {
      const v = (values[f.key] ?? "").trim()
      if (f.required && !v) {
        setLocalError(`${f.label} is required.`)
        return
      }
      if (f.type === "number" && v && !Number.isFinite(Number(v))) {
        setLocalError(`${f.label} must be a number.`)
        return
      }
    }
    if (props.requireReason && !reason.trim()) {
      setLocalError("A reason is required — it is recorded on the reversal of the original entry.")
      return
    }
    setLocalError("")
    void props.onSave(values, reason.trim())
  }

  return (
    <div className="fixed inset-0 z-[100] flex overflow-y-auto p-4 bg-black/60">
      <div className="expensive-card m-auto w-full max-w-md p-6 bg-card border border-border shadow-md rounded-md space-y-4 max-h-[90dvh] overflow-y-auto">
        <div className="flex items-center justify-between pb-3 border-b border-border">
          <h3 className="text-sm font-bold text-foreground">{props.title}</h3>
          <button
            type="button"
            onClick={props.onClose}
            disabled={props.pending}
            className="text-muted-foreground hover:text-foreground text-sm font-bold cursor-pointer disabled:opacity-50"
            aria-label="Close"
          >
            ✕
          </button>
        </div>
        <p className="text-xs text-muted-foreground">{props.description}</p>
        <div className="space-y-3 text-xs">
          {fields.map((f) => (
            <div key={f.key}>
              <label className="block font-medium text-foreground mb-1" htmlFor={`posted-edit-${f.key}`}>
                {f.label}{f.required ? " *" : ""}
              </label>
              {f.type === "select" ? (
                <select
                  id={`posted-edit-${f.key}`}
                  value={values[f.key] ?? ""}
                  onChange={(e) => setValues((v) => ({ ...v, [f.key]: e.target.value }))}
                  className={inputCls}
                >
                  {(f.options ?? []).map((o) => (
                    <option key={o.value} value={o.value}>{o.label}</option>
                  ))}
                </select>
              ) : f.type === "textarea" ? (
                <textarea
                  id={`posted-edit-${f.key}`}
                  value={values[f.key] ?? ""}
                  onChange={(e) => setValues((v) => ({ ...v, [f.key]: e.target.value }))}
                  placeholder={f.placeholder}
                  rows={2}
                  className={inputCls}
                />
              ) : (
                <input
                  id={`posted-edit-${f.key}`}
                  type={f.type ?? "text"}
                  value={values[f.key] ?? ""}
                  onChange={(e) => setValues((v) => ({ ...v, [f.key]: e.target.value }))}
                  placeholder={f.placeholder}
                  min={f.min}
                  step={f.step ?? (f.type === "number" ? "any" : undefined)}
                  className={`${inputCls}${f.type === "number" ? " font-mono" : ""}`}
                />
              )}
              {f.hint && <p className="mt-1 text-[11px] text-muted-foreground">{f.hint}</p>}
            </div>
          ))}
          {props.requireReason && (
            <div>
              <label className="block font-medium text-foreground mb-1" htmlFor="posted-edit-reason">
                {props.reasonLabel ?? "Reason for correction"} *
              </label>
              <input
                id="posted-edit-reason"
                value={reason}
                onChange={(e) => setReason(e.target.value)}
                placeholder="Why is this entry being corrected?"
                className={inputCls}
              />
            </div>
          )}
          {(localError || props.error) && (
            <p className="text-red-600 dark:text-red-400 font-medium">{localError || props.error}</p>
          )}
        </div>
        <div className="flex items-center justify-end gap-3 pt-2">
          <button
            type="button"
            onClick={props.onClose}
            disabled={props.pending}
            className="px-4 py-2 rounded-lg bg-muted text-muted-foreground text-xs font-semibold cursor-pointer disabled:opacity-50"
          >
            Cancel
          </button>
          <button
            type="button"
            onClick={handleSave}
            disabled={props.pending}
            className="px-4 py-2 rounded-lg bg-emerald-600 hover:bg-emerald-500 text-white text-xs font-bold cursor-pointer disabled:opacity-60"
          >
            {props.pending ? "Saving…" : (props.saveLabel ?? "Save correction")}
          </button>
        </div>
      </div>
    </div>
  )
}
