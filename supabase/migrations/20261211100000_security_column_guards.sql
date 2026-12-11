-- Security review 2026-12-11 (Secure Coding Standard: Authorization, Mass Assignment).
--
-- 1. Column guards. `authenticated` holds table-wide UPDATE (20260808000026:402), so a
--    signed-in admin calling PostgREST directly with their own token could rewrite any
--    column RLS lets them touch -- e.g. stamp document_extraction.verified_by with
--    someone else's id, or change entries.ubbl_number (the Excel matching key) on an
--    imported row. These BEFORE UPDATE triggers refuse changes to protected columns
--    when the caller is the `authenticated` role.
--
--    Legitimate writers are unaffected:
--      * SECURITY DEFINER functions (verify_document_extraction, delete_source_document,
--        ...) run as their owner, so current_user is not 'authenticated' inside them;
--      * the Excel importer and the OCR worker connect as postgres / service_role;
--      * every app-side session-client update (lib/actions/*) only writes columns that
--        stay open here: entries.is_void/void_note/admin_head_id/zone_id/remark/
--        settles_entry_id/sub_department_id, the manual-only provisional ubbl_number
--        swap, source_document.upload_status/match_status/claimed_by/claimed_at.
--
--    Columns are read through to_jsonb(row) so a column dropped by a later migration
--    simply compares null = null instead of breaking the trigger.
--
-- 2. Closed events. source_document_update and document_page_update had no closed-event
--    predicate (every other write policy got one in 20261015110000), and
--    source_document_update's WITH CHECK was role-only. Both now require the event to
--    be writable (superadmin always, others only the current event -- D5), and the
--    new row must still be visible to the caller.
--
-- Idempotent: create or replace / drop trigger if exists / alter policy.
--
-- Staging: run the same SQL with `public.` -> `staging.` and `private.` ->
-- `staging_private.` (docs/staging.md).

-- ============================================================================
-- 1. Column guards
-- ============================================================================

create or replace function private.guard_locked_columns() returns trigger
language plpgsql set search_path = '' as $$
declare
  v_old jsonb := to_jsonb(old);
  v_new jsonb := to_jsonb(new);
  v_col text;
  v_always text[];
  v_import_owned text[] := '{}';
begin
  -- Only direct API calls by signed-in users are guarded (see header).
  if current_user <> 'authenticated' then
    return new;
  end if;

  if tg_table_name = 'entries' then
    v_always := array['id', 'source', 'event_id', 'import_batch_id', 'created_at', 'created_by'];
    -- Rows that came from the Excel export: the export owns these columns and the
    -- next import would silently fight any in-app edit (two-way integration is
    -- Excel-only). Manual entries stay editable.
    if coalesce(v_old->>'source', '') <> 'manual' then
      v_import_owned := array[
        'ubbl_number', 'main_number', 'type', 'department_id', 'budget_head_id',
        'budget_head_raw', 'invoice_number', 'invoice_date', 'vendor_raw', 'date',
        'amount', 'status_id', 'status_raw'
      ];
    elsif (v_old->>'ubbl_number') is distinct from (v_new->>'ubbl_number')
          and coalesce(v_old->>'ubbl_number', '') not like 'M-%' then
      -- A manual entry's number may only move off its provisional "M-" value
      -- (replaceProvisionalUbblNumber); a real number is never rewritten.
      raise exception 'The entry number of this entry cannot be changed.'
        using errcode = '42501';
    end if;
  elsif tg_table_name = 'document_extraction' then
    -- Verification is recorded only by verify_document_extraction (security definer).
    v_always := array['id', 'source_document_id', 'verified_at', 'verified_by', 'created_at'];
  elsif tg_table_name = 'source_document' then
    v_always := array[
      'id', 'event_id', 'storage_path', 'original_filename', 'uploaded_by',
      'file_hash_sha256', 'created_at'
    ];
  else
    return new;
  end if;

  foreach v_col in array v_always || v_import_owned loop
    if (v_old->v_col) is distinct from (v_new->v_col) then
      raise exception 'The % field of this record cannot be changed from the app.', v_col
        using errcode = '42501';
    end if;
  end loop;

  return new;
end;
$$;

comment on function private.guard_locked_columns() is
  'BEFORE UPDATE guard: refuses changes to protected columns when current_user is authenticated (direct API writes). Definer functions, the importer and the worker are not affected.';

revoke all on function private.guard_locked_columns() from public, anon, authenticated;

drop trigger if exists entries_guard_locked_columns on public.entries;
create trigger entries_guard_locked_columns
  before update on public.entries
  for each row execute function private.guard_locked_columns();

drop trigger if exists document_extraction_guard_locked_columns on public.document_extraction;
create trigger document_extraction_guard_locked_columns
  before update on public.document_extraction
  for each row execute function private.guard_locked_columns();

drop trigger if exists source_document_guard_locked_columns on public.source_document;
create trigger source_document_guard_locked_columns
  before update on public.source_document
  for each row execute function private.guard_locked_columns();

-- ============================================================================
-- 2. Closed-event + visibility predicates on the two remaining update policies
-- ============================================================================

-- source_document_update: final using = 20261005120000, with check = 20260808000026.
-- event_id is a real column here, so the predicate reads it directly (old row in USING,
-- new row in WITH CHECK) instead of looking the row up again.
alter policy source_document_update on public.source_document
  using (
    (select private.is_reviewer_or_admin())
    and (
      (select private.is_superadmin())
      or id = any ((select private.visible_source_document_ids())::bigint[])
    )
    and (select private.event_writable(event_id))
  )
  with check (
    (select private.is_reviewer_or_admin())
    and (
      (select private.is_superadmin())
      or id = any ((select private.visible_source_document_ids())::bigint[])
    )
    and (select private.event_writable(event_id))
  );

-- document_page_update: final using = 20261005120000, with check = 20260808000026.
alter policy document_page_update on public.document_page
  using (
    (select private.is_reviewer_or_admin())
    and (
      (select private.is_superadmin())
      or source_document_id = any ((select private.visible_source_document_ids())::bigint[])
    )
    and (select private.source_document_event_writable(source_document_id))
  )
  with check (
    (select private.is_reviewer_or_admin())
    and (
      (select private.is_superadmin())
      or source_document_id = any ((select private.visible_source_document_ids())::bigint[])
    )
    and (select private.source_document_event_writable(source_document_id))
  );
