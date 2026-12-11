import { z } from 'zod'

/**
 * Shared input checks for server actions (Secure Coding Standard: API Object
 * Validation, Resource Exhaustion). Every server action is a public POST
 * endpoint, so id lists from the client are capped and type-checked here
 * rather than trusted because the UI only ever sends a page's worth.
 *
 * Plain module on purpose: 'use server' files may only export async
 * functions, so shared schemas and constants live here.
 */

/** Largest bulk selection any action accepts in one call. */
export const MAX_BULK_IDS = 500

export const idSchema = z.number().int().positive().max(Number.MAX_SAFE_INTEGER)

export const BULK_TOO_MANY_MESSAGE = `Select at most ${MAX_BULK_IDS} items at a time.`

/**
 * Valid, de-duplicated positive integer ids from `raw`, or `tooMany` when the
 * caller sent more than `max`. Non-integers are dropped (the existing
 * behaviour of the bulk actions); a non-array counts as empty.
 */
export function cleanIdList(
  raw: unknown,
  max = MAX_BULK_IDS
): { ok: true; ids: number[] } | { ok: false; tooMany: true } {
  if (!Array.isArray(raw)) return { ok: true, ids: [] }
  if (raw.length > max) return { ok: false, tooMany: true }
  const ids = Array.from(new Set(raw.filter((id): id is number => idSchema.safeParse(id).success)))
  return { ok: true, ids }
}
