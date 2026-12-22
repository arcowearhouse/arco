"use client"

/**
 * Processing type create dialog (POS pattern, create only).
 *
 * Replaces the processing-type slot in Masters' generic "Add a
 * master record" form, where the kind select had to be switched to
 * "Processing type" before the single name field meant anything.
 * Edit renames the type (updateProcessingType); entries that stored
 * the old name as free text keep it. Names are unique (DB
 * constraint), so a duplicate name is caught here instead of only
 * by the server.
 */
import * as React from "react"
import { createProcessingType, updateProcessingType } from "@/app/actions/processing-types"
import { SubmitSpinner } from "@/components/erp-ui"
import {
  Field,
  Modal,
  inputClass,
  primaryButtonClass,
  secondaryButtonClass,
} from "@/components/erp-form"

export interface ProcessingTypeRow {
  id: string
  name: string
}

export function ProcessingTypeFormDialog({
  open,
  onClose,
  processingTypes,
  onSaved,
  processingType,
}: {
  open: boolean
  onClose: () => void
  processingTypes: ProcessingTypeRow[]
  onSaved: (notice: string) => void
  /** null/undefined = creating; a row = editing (rename). */
  processingType?: ProcessingTypeRow | null
}) {
  const [name, setName] = React.useState("")
  const [error, setError] = React.useState("")
  const [pending, setPending] = React.useState(false)

  const guard = React.useRef(false)
  React.useEffect(() => {
    if (open) {
      setName(processingType?.name ?? "")
      setError("")
      setPending(false)
    }
  }, [open, processingType])

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault()
    if (pending || guard.current) return
    if (!name.trim()) return setError("Name is required.")
    if (
      processingTypes.some((t) => t.id !== processingType?.id && t.name.trim().toLowerCase() === name.trim().toLowerCase())
    )
      return setError(`A processing type named "${name.trim()}" already exists. Pick a different name.`)
    guard.current = true
    setPending(true)
    try {
      const res = processingType
        ? await updateProcessingType(processingType.id, name.trim())
        : await createProcessingType(name.trim())
      if (!res.success) {
        setError(res.error ?? "Could not save the processing type.")
        return
      }
      onSaved(processingType ? `"${processingType.name}" renamed to "${name.trim()}". Old entries keep the old name.` : `"${name.trim()}" created.`)
      onClose()
    } finally {
      setPending(false)
      guard.current = false
    }
  }

  if (!open) return null
  return (
    <Modal
      open={open}
      onClose={onClose}
      title={processingType ? `Edit processing type "${processingType.name}"` : "Add processing type"}
      description="When this list is empty, processing type stays a free-text field."
    >
      <form onSubmit={handleSubmit} className="space-y-4 text-xs">
        {error && (
          <p className="text-xs text-red-600 dark:text-red-400">{error}</p>
        )}
        <Field id="pt-name" label="Name" required>
          <input
            id="pt-name"
            type="text"
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder="e.g. Grading"
            className={inputClass}
            required
          />
        </Field>
        <div className="flex items-center justify-end gap-3 pt-2">
          <button type="button" onClick={onClose} className={secondaryButtonClass}>
            Cancel
          </button>
          <button type="submit" disabled={pending} className={primaryButtonClass}>
            {pending ? <SubmitSpinner /> : null}
            <span>{pending ? "Saving…" : processingType ? "Save changes" : "Create processing type"}</span>
          </button>
        </div>
      </form>
    </Modal>
  )
}
