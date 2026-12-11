import { NextResponse, type NextRequest } from 'next/server'
import { createHash } from 'node:crypto'
import * as XLSX from 'xlsx'
import { createClient, getAuthUser } from '@/lib/supabase/server'
import { EventNotMutableError, runImport } from '@/lib/import/run-import'
import { getSelectedEventId } from '@/lib/events/current'
import { withApiLogging } from '@/lib/api-log'
import { isAdminOrAbove } from '@/lib/auth/roles'
import { declaredLengthExceeds, originProblem } from '@/lib/http-guards'
import { publicEnv } from '@/lib/env'
import { logRawError } from '@/lib/friendly-error'
import { spreadsheetFileProblem } from '@/lib/import/spreadsheet-guard'

export const runtime = 'nodejs'
// A commit is one Postgres transaction (see lib/import/run-import.ts's header
// comment) doing budget-head/vendor/status resolution, an entries upsert, and
// a row-log write per row — roughly half a dozen round trips per row over the
// session pooler. A few hundred rows at tens of ms each stays well under a
// minute, but a large workbook (thousands of rows) can run past that. The
// ingest route's 60s fits a single document; this is a bulk multi-row
// operation, so it gets a more generous ceiling. 180s stays comfortably
// under Vercel Pro's 300s cap (so a genuine runaway still fails loud rather
// than silently hitting a platform-wide limit first) while giving several
// times the ingest route's budget for the larger unit of work.
export const maxDuration = 180

/** Largest workbook accepted, checked before the file is read into memory. */
const MAX_IMPORT_FILE_BYTES = 10 * 1024 * 1024
const TOO_BIG_MESSAGE = 'That file is too large (the limit is 10 MB). Please split it or remove unused sheets.'
/** Rows parsed per sheet. Far above any real workbook; stops a crafted sheet from expanding without bound. */
const MAX_SHEET_ROWS = 100_000

/**
 * Import endpoint (MASTER-PLAN §10, §3.6, §4.4c). Accepts a multipart file
 * upload, parses it with `xlsx`, and hands it to lib/import/run-import.ts.
 *
 * Auth: MASTER-PLAN §4.4c's roles table lists "Run an import (dry-run OR
 * commit)" as admin-only — not just commit. The task brief left dry-run
 * looser as a judgment call; this route follows §4.4c's stricter, spec-
 * written rule instead, since nothing about a dry run needs to be more
 * permissive here (it still touches the live database inside a
 * transaction, even though it rolls back) and consistency with the rest of
 * the app's role model is worth more than the extra convenience.
 *
 * The role check itself is read through the request's SESSION-bound client
 * (@/lib/supabase/server — cookie-scoped, subject to RLS) so an
 * unauthenticated or non-admin caller can never reach the write path. Only
 * once that check passes does the actual import run, which needs to cross
 * department boundaries and therefore uses a direct, secret-keyed Postgres
 * connection (see the transaction-control comment at the top of
 * lib/import/run-import.ts) rather than the session client.
 */
async function handlePOST(request: NextRequest) {
  const supabase = await createClient()
  const user = await getAuthUser(supabase)

  if (!user) {
    return NextResponse.json({ error: 'Not authenticated.' }, { status: 401 })
  }

  const { data: profile, error: profileError } = await supabase
    .from('staff_profile')
    .select('role, is_active')
    .eq('id', user.id)
    .maybeSingle()

  if (profileError) {
    return NextResponse.json({ error: 'Could not verify staff role.' }, { status: 500 })
  }
  if (!profile || !profile.is_active || !isAdminOrAbove(profile.role)) {
    return NextResponse.json(
      { error: 'Only an active admin may run an import.' },
      { status: 403 }
    )
  }

  // Cookie-authenticated: same-origin only (security-audit-fix-plan.md 4.3).
  const crossSite = originProblem(request.headers, publicEnv.NEXT_PUBLIC_SITE_URL)
  if (crossSite) return NextResponse.json({ error: crossSite.error }, { status: crossSite.status })
  // Refuse an oversize body before buffering it (the file itself is re-checked below).
  if (declaredLengthExceeds(request.headers, MAX_IMPORT_FILE_BYTES + 1024 * 1024)) {
    return NextResponse.json({ error: TOO_BIG_MESSAGE }, { status: 413 })
  }

  let formData: FormData
  try {
    formData = await request.formData()
  } catch {
    return NextResponse.json({ error: 'Expected multipart/form-data.' }, { status: 400 })
  }

  const file = formData.get('file')
  const mode = formData.get('mode')
  const sourceSystemField = formData.get('source_system')

  if (!(file instanceof File)) {
    return NextResponse.json({ error: 'Missing "file".' }, { status: 400 })
  }
  if (mode !== 'dry_run' && mode !== 'commit') {
    return NextResponse.json({ error: '"mode" must be "dry_run" or "commit".' }, { status: 400 })
  }
  // Param exists per MASTER-PLAN §3.6 for the day Audit-side import is wired;
  // hardcoded to 'departmental' today — Audit parsing is cut (§12).
  const sourceSystem = sourceSystemField === 'audit' ? 'audit' : 'departmental'
  if (sourceSystem !== 'departmental') {
    return NextResponse.json(
      { error: 'Importing the Audit side by file isn’t available yet — use the Portal Reader instead.' },
      { status: 400 }
    )
  }

  if (file.size > MAX_IMPORT_FILE_BYTES) {
    return NextResponse.json({ error: TOO_BIG_MESSAGE }, { status: 413 })
  }

  const arrayBuffer = await file.arrayBuffer()
  const buffer = Buffer.from(arrayBuffer)
  const typeProblem = spreadsheetFileProblem(file.name, buffer)
  if (typeProblem) {
    return NextResponse.json({ error: typeProblem }, { status: 415 })
  }
  const fileHashSha256 = createHash('sha256').update(buffer).digest('hex')

  let workbook: XLSX.WorkBook
  try {
    workbook = XLSX.read(buffer, { type: 'buffer', sheetRows: MAX_SHEET_ROWS })
  } catch {
    return NextResponse.json(
      { error: 'Could not parse the uploaded file as an Excel workbook.' },
      { status: 400 }
    )
  }

  try {
    const result = await runImport({
      workbook,
      filename: file.name,
      fileHashSha256,
      mode,
      sourceSystem,
      importedBy: user.id,
    })

    // Always 200: `result` is a well-formed ImportResult whether the batch
    // completed or failed -- a failure here is a business outcome (a bad row,
    // a data conflict) already explained in `result.errorMessage`/`rowLog`,
    // not a broken request. Returning 500 for it used to make the frontend
    // (components/import/import-workspace.tsx) treat `res.ok === false` and
    // discard that whole body for a bare "Commit failed." toast, hiding the
    // real reason. 5xx is reserved for the catch block below, where there
    // really is no structured result to show.
    return NextResponse.json(result, { status: 200 })
  } catch (error) {
    // Phase 6 Step 2 §1.6: a past/non-current event is read-only -- no new
    // imports. runImport blocks this itself (lib/import/run-import.ts's
    // resolveMutableEventId), before writing any row; this just gives that
    // specific, already-human-readable rejection its own status code
    // (409, not the generic 500 every other import failure gets) rather
    // than a route-level re-implementation of the same check.
    if (error instanceof EventNotMutableError) {
      return NextResponse.json({ error: error.message }, { status: 409 })
    }
    logRawError('import import', error instanceof Error ? error.message : String(error))
    return NextResponse.json({ error: 'The import didn’t finish. Please try again.' }, { status: 500 })
  }
}

/**
 * GET /api/import — batch history, or one batch's row log via ?batchId=.
 * Read-only, so this stays on the session-bound client and relies on
 * import_batch/import_row_log's staff-wide RLS select policies rather than
 * reaching for the admin client at all.
 */
async function handleGET(request: NextRequest) {
  const supabase = await createClient()
  const user = await getAuthUser(supabase)

  if (!user) {
    return NextResponse.json({ error: 'Not authenticated.' }, { status: 401 })
  }

  // Phase 6 event scoping: import_batch carries a NOT-NULL, indexed
  // event_id (20260822000005_event_scoping.sql) and every batch is written
  // with it (lib/import/run-import.ts), but this route never filtered by
  // it. Invisible today since only one event exists; the day a second
  // event is created, this would silently mix every year's batches
  // together in the /import history list. Scoped to the selected event the
  // same way the dashboard's import_batch tile already is
  // (app/(app)/page.tsx's loadDashboardData). selectedEventId is null only
  // if no event row exists at all (should never happen once the Phase 6
  // backfill has run) -- short-circuit to an empty result rather than pass
  // null into .eq(), matching app/(app)/documents/page.tsx and
  // app/(app)/entries/[id]/page.tsx's convention for that edge case.
  const selectedEventId = await getSelectedEventId()

  const batchIdParam = request.nextUrl.searchParams.get('batchId')

  if (batchIdParam) {
    const batchId = Number(batchIdParam)
    if (!Number.isFinite(batchId)) {
      return NextResponse.json({ error: 'Invalid batchId.' }, { status: 400 })
    }
    if (selectedEventId === null) {
      return NextResponse.json({ error: 'Batch not found.' }, { status: 404 })
    }

    const [{ data: batch, error: batchError }, { data: rows, error: rowsError }] = await Promise.all([
      supabase.from('import_batch').select('*').eq('id', batchId).maybeSingle(),
      supabase
        .from('import_row_log')
        .select('*')
        .eq('import_batch_id', batchId)
        .order('row_number', { ascending: true }),
    ])

    if (batchError || rowsError) {
      return NextResponse.json({ error: 'Could not load batch detail.' }, { status: 500 })
    }
    // A batch belonging to a different event than the one currently
    // selected is treated the same as a nonexistent batch -- past events
    // stay browsable on their own pages, not leakable by guessing a
    // batchId across the boundary (see the event-scoping doc's read-only
    // past-event rule referenced throughout this codebase's other routes).
    if (!batch || batch.event_id !== selectedEventId) {
      return NextResponse.json({ error: 'Batch not found.' }, { status: 404 })
    }

    return NextResponse.json({ batch, rows: rows ?? [] })
  }

  if (selectedEventId === null) {
    return NextResponse.json({ batches: [] })
  }

  // Dry runs never keep their per-row detail (see lib/import/run-import.ts's
  // rollback comment) — showing them here would just be an entry that always
  // opens to "No rows to show." History is for what actually happened.
  const { data: batches, error } = await supabase
    .from('import_batch')
    .select('*')
    .eq('mode', 'commit')
    .eq('event_id', selectedEventId)
    .order('started_at', { ascending: false })
    .limit(50)

  if (error) {
    return NextResponse.json({ error: 'Could not load import batch history.' }, { status: 500 })
  }

  return NextResponse.json({ batches: batches ?? [] })
}

export const POST = withApiLogging('/api/import', handlePOST)
export const GET = withApiLogging('/api/import', handleGET)
