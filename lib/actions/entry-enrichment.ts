'use server'

import { revalidatePath } from 'next/cache'
import { createClient } from '@/lib/supabase/server'
import { serverErrorMessage } from '@/lib/friendly-error'
import { BULK_TOO_MANY_MESSAGE, cleanIdList } from '@/lib/validation/ids'
import { getSelectedEvent, isEventMutable } from '@/lib/events/current'
import { requireAdminOrAbove } from '@/lib/export/auth'
import { assertEntryVisible, filterWritableEntryIds } from '@/lib/auth/scope'
import { buildIlikeOrFilter } from '@/lib/postgrest-filter'

// Phase 6 Step 2 (docs/event-scoping-and-review-fixes-plan.md §1.6): past
// events are browsable read-only. Every mutation in this file is gated on
// the currently-selected event still being the current one before it
// touches the database.
const EVENT_READONLY_ERROR = 'This event is read-only — switch to the current event to make changes.'

export interface SaveEntryEnrichmentInput {
  entryId: number
  adminHeadId: number | null
  zoneId: number | null
  remark: string | null
}

export interface EntryActionResult {
  success: boolean
  error?: string
}

// Security audit 2026-10-15: every export below is a public POST endpoint. Each
// write now needs an active admin-or-above (the same floor `entries_update` RLS
// enforces) and an entry whose OWN event is open for this role -- the cookie-based
// isEventMutable() check reflects the caller's chosen event, which can be forged.
const ADMIN_ONLY_MESSAGE = 'Editing entries is an admin action.'
const nullableId = (v: unknown) => v === null || (typeof v === 'number' && Number.isInteger(v) && v > 0)

/**
 * Saves the Hub-owned enrichment fields on `entries` (MASTER-PLAN §3.4,
 * screen inventory row 4 in §5): `admin_head_id`, `zone_id`,
 * `remark`. Never touched by import (§3.6's upsert
 * excludes these columns by construction) — this is the only writer.
 *
 * Uses the session-bound client (`lib/supabase/server.ts`), so
 * `entries_update` RLS (private.is_admin_or_above(), department-scoped via
 * can_see_department(), 20260819000003_role_rbac_v2.sql) is the actual gate
 * — `dept` has no UPDATE access at all under the current model, not even
 * within its own department. A `dept` role's write matches 0 rows under RLS
 * rather than erroring — that is turned into an explicit `error` here for
 * the caller to toast, per the task brief: "surface that as a toast error
 * rather than hiding the fields."
 */
export async function saveEntryEnrichment(
  input: SaveEntryEnrichmentInput
): Promise<EntryActionResult> {
  const { entryId } = input

  if (!Number.isInteger(entryId) || entryId <= 0) {
    return { success: false, error: 'Invalid entry.' }
  }
  if (!nullableId(input.adminHeadId) || !nullableId(input.zoneId)) {
    return { success: false, error: 'Invalid admin head or zone.' }
  }
  if (input.remark !== null && (typeof input.remark !== 'string' || input.remark.length > 5000)) {
    return { success: false, error: 'That remark is too long.' }
  }

  const gate = await requireAdminOrAbove()
  if (!gate.ok) return { success: false, error: ADMIN_ONLY_MESSAGE }
  const scope = await assertEntryVisible(entryId, { role: gate.staff.role, requireWritable: true })
  if (!scope.ok) return { success: false, error: scope.error }

  const supabase = await createClient()

  const selectedEvent = await getSelectedEvent()
  if (!isEventMutable(selectedEvent)) {
    return { success: false, error: EVENT_READONLY_ERROR }
  }

  const { data, error } = await supabase
    .from('entries')
    .update({
      admin_head_id: input.adminHeadId,
      zone_id: input.zoneId,
      remark: input.remark?.trim() || null,
    })
    .eq('id', entryId)
    .select('id')

  if (error) {
    return { success: false, error: serverErrorMessage('entry-enrichment.saveEntryEnrichment', error.message) }
  }

  if (!data || data.length === 0) {
    return {
      success: false,
      error:
        'Nothing was saved. This usually means a dept role (admin or above is required to edit enrichment fields), or the entry is outside your assigned department.',
    }
  }

  revalidatePath(`/entries/${entryId}`)
  revalidatePath('/entries')
  return { success: true }
}

export interface SetEntryClassificationInput {
  entryId: number
  adminHeadId: number | null
  zoneId: number | null
}

/**
 * Narrow attach-time classification write (import-review-ux-checklist.md
 * 5.11/5.13, import-review-ux-plan.md §8 Z2): sets only `admin_head_id` /
 * `zone_id`. Deliberately NOT `saveEntryEnrichment` above — that function
 * always writes `remark` too, which would silently clear whatever remark
 * the entry already had the moment a reviewer accepts a zone/head
 * suggestion while attaching a document, a screen that never shows or asks
 * about that field. Same
 * session-bound-client RLS gate (`entries_update`,
 * private.is_admin_or_above(), department-scoped) and 0-rows-as-permission-
 * hint convention as the rest of this file.
 */
export async function setEntryClassification(
  input: SetEntryClassificationInput
): Promise<EntryActionResult> {
  const { entryId } = input

  if (!Number.isInteger(entryId) || entryId <= 0) {
    return { success: false, error: 'Invalid entry.' }
  }
  if (!nullableId(input.adminHeadId) || !nullableId(input.zoneId)) {
    return { success: false, error: 'Invalid admin head or zone.' }
  }

  const gate = await requireAdminOrAbove()
  if (!gate.ok) return { success: false, error: ADMIN_ONLY_MESSAGE }
  const scope = await assertEntryVisible(entryId, { role: gate.staff.role, requireWritable: true })
  if (!scope.ok) return { success: false, error: scope.error }

  const supabase = await createClient()

  const selectedEvent = await getSelectedEvent()
  if (!isEventMutable(selectedEvent)) {
    return { success: false, error: EVENT_READONLY_ERROR }
  }

  const { data, error } = await supabase
    .from('entries')
    .update({
      admin_head_id: input.adminHeadId,
      zone_id: input.zoneId,
    })
    .eq('id', entryId)
    .select('id')

  if (error) {
    return { success: false, error: serverErrorMessage('entry-enrichment.setEntryClassification', error.message) }
  }

  if (!data || data.length === 0) {
    return {
      success: false,
      error:
        'Zone/admin head was not saved. This usually means a dept role (admin or above is required to edit enrichment fields), or the entry is outside your assigned department.',
    }
  }

  revalidatePath(`/entries/${entryId}`)
  revalidatePath('/entries')
  return { success: true }
}

export interface BulkSaveEntryEnrichmentInput {
  entryIds: number[]
  // `undefined` (the field simply absent/omitted) = "don't touch this column
  // for the batch". `null` = "clear this column for every selected entry."
  // A specific id = "set this column to that value for every selected entry."
  adminHeadId?: number | null
  zoneId?: number | null
}

export interface BulkEntryActionResult {
  success: boolean
  updatedCount: number
  requestedCount: number
  error?: string
}

/**
 * Bulk-sets the Hub-owned enrichment fields (`admin_head_id`, `zone_id`)
 * across many entries in one action (hub-refinements-plan.md
 * §5/§6: bulk assignment "in addition to" the single-entry form above, which
 * keeps working unchanged). This runs on the session-bound client, so
 * `entries_update` RLS (private.is_admin_or_above(), department-scoped via
 * can_see_department()) is the actual gate, and a row outside the caller's access silently isn't updated
 * rather than erroring. This turns that into a countable partial-success
 * result (`updatedCount < requestedCount`) for the caller to toast.
 *
 * Field semantics deliberately differ from `saveEntryEnrichment` above: that
 * single-entry form always writes every column, because "leave this
 * dropdown at Not set" there is one human's explicit choice for one specific
 * row. Here, a field the caller doesn't include in the input at all means
 * "don't touch this column" for the whole batch — opt-in per field, not
 * all-or-nothing. Forcing every one of N selected entries (which may span
 * several departments/zones already) to the same admin head just because the
 * caller also wanted to bulk-set zone would be a much stronger, more
 * destructive claim than the plan asked for. An explicit `null` is still
 * honoured as "clear this field for all of them" — a deliberate batch clear,
 * distinct from "don't touch it."
 */
export async function bulkSaveEntryEnrichment(
  input: BulkSaveEntryEnrichmentInput
): Promise<BulkEntryActionResult> {
  const cleaned = cleanIdList(input?.entryIds)
  if (!cleaned.ok) {
    return { success: false, updatedCount: 0, requestedCount: 0, error: BULK_TOO_MANY_MESSAGE }
  }
  const cleanIds = cleaned.ids
  const requestedCount = cleanIds.length

  if (requestedCount === 0) {
    return { success: false, updatedCount: 0, requestedCount, error: 'No entries selected.' }
  }

  // Only include a column in the patch if the caller actually set it (opt-in
  // per field, see header comment) — `undefined` means "omit", `null` means
  // "clear."
  const patch: Record<string, number | null> = {}
  if (input.adminHeadId !== undefined) {
    if (!nullableId(input.adminHeadId)) return { success: false, updatedCount: 0, requestedCount, error: 'Invalid admin head.' }
    patch.admin_head_id = input.adminHeadId
  }
  if (input.zoneId !== undefined) {
    if (!nullableId(input.zoneId)) return { success: false, updatedCount: 0, requestedCount, error: 'Invalid zone.' }
    patch.zone_id = input.zoneId
  }

  if (Object.keys(patch).length === 0) {
    return { success: false, updatedCount: 0, requestedCount, error: 'Choose at least one field to set or clear.' }
  }

  const gate = await requireAdminOrAbove()
  if (!gate.ok) return { success: false, updatedCount: 0, requestedCount, error: ADMIN_ONLY_MESSAGE }
  const writable = await filterWritableEntryIds(cleanIds, gate.staff.role)
  if (!writable.ok) return { success: false, updatedCount: 0, requestedCount, error: writable.error }
  if (writable.ids.length === 0) {
    return {
      success: false,
      updatedCount: 0,
      requestedCount,
      error: 'No entries were updated. They may belong to a closed event, which only a superadmin can change.',
    }
  }

  const supabase = await createClient()

  const selectedEvent = await getSelectedEvent()
  if (!isEventMutable(selectedEvent)) {
    return { success: false, updatedCount: 0, requestedCount, error: EVENT_READONLY_ERROR }
  }

  const { data, error } = await supabase.from('entries').update(patch).in('id', writable.ids).select('id')

  if (error) {
    return { success: false, updatedCount: 0, requestedCount, error: serverErrorMessage('entry-enrichment.bulkSaveEntryEnrichment', error.message) }
  }

  const updatedCount = data?.length ?? 0

  if (updatedCount === 0) {
    return {
      success: false,
      updatedCount: 0,
      requestedCount,
      error:
        'No entries were updated. This usually means a dept role (admin or above is required to edit enrichment fields), or the entries are outside your assigned department.',
    }
  }

  for (const id of cleanIds) {
    revalidatePath(`/entries/${id}`)
  }
  revalidatePath('/entries')

  if (updatedCount < requestedCount) {
    return {
      success: true,
      updatedCount,
      requestedCount,
      error: `${requestedCount - updatedCount} of ${requestedCount} selected entries could not be updated (permission or department scope).`,
    }
  }

  return { success: true, updatedCount, requestedCount }
}

/**
 * Sets or clears `entries.settles_entry_id` — the advance-settlement link
 * (§3.4: "this invoice settles that advance"; §5 row 4: "the
 * advance-settlement picker lives here"). Same RLS gate as
 * `saveEntryEnrichment` above; kept as a separate action because the
 * picker (components/entries/detail/advance-settlement-picker.tsx) saves
 * independently of the rest of the enrichment form.
 */
export async function setSettlesEntry(
  entryId: number,
  settlesEntryId: number | null
): Promise<EntryActionResult> {
  if (!Number.isInteger(entryId) || entryId <= 0) {
    return { success: false, error: 'Invalid entry.' }
  }
  if (settlesEntryId !== null && (!Number.isInteger(settlesEntryId) || settlesEntryId <= 0)) {
    return { success: false, error: 'Invalid advance entry.' }
  }
  if (settlesEntryId === entryId) {
    return { success: false, error: 'An entry cannot settle itself.' }
  }

  const gate = await requireAdminOrAbove()
  if (!gate.ok) return { success: false, error: ADMIN_ONLY_MESSAGE }
  const scope = await assertEntryVisible(entryId, { role: gate.staff.role, requireWritable: true })
  if (!scope.ok) return { success: false, error: scope.error }

  // Security audit 3.8 (L3): the advance being settled must be a visible
  // advance_payment entry in the SAME event as this entry.
  if (settlesEntryId !== null) {
    const target = await assertEntryVisible(settlesEntryId, { eventId: scope.entry.eventId ?? undefined })
    if (!target.ok || target.entry.type !== 'advance_payment') {
      return { success: false, error: 'Pick an advance payment from the same event.' }
    }
  }

  const supabase = await createClient()

  const selectedEvent = await getSelectedEvent()
  if (!isEventMutable(selectedEvent)) {
    return { success: false, error: EVENT_READONLY_ERROR }
  }

  const { data, error } = await supabase
    .from('entries')
    .update({ settles_entry_id: settlesEntryId })
    .eq('id', entryId)
    .select('id')

  if (error) {
    return { success: false, error: serverErrorMessage('entry-enrichment.setSettlesEntry', error.message) }
  }
  if (!data || data.length === 0) {
    return {
      success: false,
      error:
        'Nothing was saved. This usually means a dept role (admin or above is required), or the entry is outside your assigned department.',
    }
  }

  revalidatePath(`/entries/${entryId}`)
  return { success: true }
}

export interface AdvancePaymentSearchResult {
  id: number
  ubbl_number: string
  main_number: string | null
  vendor_display_name: string | null
  vendor_raw: string | null
  amount: number | null
  date: string | null
}

/**
 * Search among `type = 'advance_payment'` entries by UBBL number or vendor,
 * for the advance-settlement picker (§5 row 4). Reads `v_entry_enriched`
 * (§10.2) — a `security_invoker` view, so RLS on the underlying `entries`
 * table still scopes results to departments the caller can see (§4.4).
 */
export async function searchAdvancePaymentEntries(
  query: string,
  departmentId: number | null
): Promise<AdvancePaymentSearchResult[]> {
  const supabase = await createClient()
  const term = (typeof query === 'string' ? query : '').trim()

  let request = supabase
    .from('v_entry_enriched')
    .select('id, ubbl_number, main_number, vendor_display_name, vendor_raw, amount, date')
    .eq('type', 'advance_payment')
    .eq('is_void', false)
    .order('date', { ascending: false })
    .limit(20)

  if (departmentId !== null) {
    request = request.eq('department_id', departmentId)
  }

  if (term) {
    // Security audit 5.3 (L20): quote the typed term so it cannot add conditions
    // to the PostgREST .or() filter string (lib/postgrest-filter.ts).
    request = request.or(buildIlikeOrFilter(['ubbl_number', 'vendor_display_name', 'vendor_raw'], term))
  }

  const { data, error } = await request

  if (error || !data) {
    return []
  }
  return data as AdvancePaymentSearchResult[]
}
