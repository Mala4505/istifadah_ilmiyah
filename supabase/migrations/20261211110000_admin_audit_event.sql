-- Security review 2026-12-11 (Secure Coding Standard: Security Logging).
--
-- Append-only audit trail of administrative actions and access-control denials:
-- staff account creation, password resets, role / active / department changes,
-- vendor merges and renames, budget edits, event creation, scrape tokens, document deletion, and
-- every time a signed-in user is refused an admin- or superadmin-only action.
--
-- Written only by the server through the service-role client (lib/audit.ts), so a
-- browser token can neither forge nor erase a row: RLS is on, the only policy is a
-- superadmin SELECT, and insert/update/delete are revoked from anon/authenticated.
-- Same pattern as auth_login_attempt (20260810000002) and api_request_log
-- (20260810000003).
--
-- Staging: run the same SQL with `public.` -> `staging.` and `private.` ->
-- `staging_private.` (docs/staging.md).

create table if not exists public.admin_audit_event (
  id          bigint generated always as identity primary key,
  occurred_at timestamptz not null default now(),
  actor_id    uuid references auth.users (id) on delete set null,
  action      text not null,
  outcome     text not null default 'ok' check (outcome in ('ok', 'denied', 'failed')),
  target_type text,
  target_id   text,
  details     jsonb not null default '{}'::jsonb,
  ip          inet
);

comment on table public.admin_audit_event is
  'Append-only audit trail of admin actions and access denials. Written by the service role (lib/audit.ts); superadmin read-only.';

create index if not exists admin_audit_event_occurred_at_idx on public.admin_audit_event (occurred_at desc);
create index if not exists admin_audit_event_actor_idx on public.admin_audit_event (actor_id, occurred_at desc)
  where actor_id is not null;
create index if not exists admin_audit_event_denied_idx on public.admin_audit_event (occurred_at desc)
  where outcome = 'denied';

alter table public.admin_audit_event enable row level security;
alter table public.admin_audit_event force row level security;

drop policy if exists admin_audit_event_select_superadmin on public.admin_audit_event;
create policy admin_audit_event_select_superadmin on public.admin_audit_event for select to authenticated
  using ((select private.is_superadmin()));

revoke all on table public.admin_audit_event from anon, authenticated, public;
grant select on public.admin_audit_event to authenticated;
