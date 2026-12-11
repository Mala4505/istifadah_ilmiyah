import 'server-only'

import * as Sentry from '@sentry/nextjs'
import { headers } from 'next/headers'
import { createAdminClient } from '@/lib/supabase/admin'
import { clientIpFromHeaders } from '@/lib/http-guards'

/**
 * Admin audit trail (Secure Coding Standard, Security Logging): one
 * public.admin_audit_event row per administrative action or access denial,
 * with who, what, on which record, from which IP, and when.
 * Migration: supabase/migrations/20261211110000_admin_audit_event.sql.
 *
 * Written through the service-role client so the row exists regardless of the
 * caller's RLS context, and best-effort: a failure to log is reported to
 * Sentry but never fails the action being logged.
 *
 * `details` must never carry passwords, tokens or other secrets -- record
 * what changed (role, flags, ids), not credential values.
 */
export interface AdminAuditInput {
  actorId: string | null
  action: string
  outcome?: 'ok' | 'denied' | 'failed'
  targetType?: string
  targetId?: string | number | null
  details?: Record<string, unknown>
}

async function requestIp(): Promise<string | null> {
  try {
    return clientIpFromHeaders(await headers())
  } catch {
    // Called outside a request (worker, script): no IP to record.
    return null
  }
}

export async function recordAdminAudit(input: AdminAuditInput): Promise<void> {
  try {
    const { error } = await createAdminClient()
      .from('admin_audit_event')
      .insert({
        actor_id: input.actorId,
        action: input.action,
        outcome: input.outcome ?? 'ok',
        target_type: input.targetType ?? null,
        target_id: input.targetId === undefined || input.targetId === null ? null : String(input.targetId),
        details: input.details ?? {},
        ip: await requestIp(),
      })
    if (error) throw new Error(error.message)
  } catch (err) {
    console.error('[audit] could not record admin audit event:', input.action, err)
    Sentry.captureException(err, { tags: { audit_action: input.action } })
  }

  // Denials also go to Sentry as a warning so an alert rule ("more than N
  // access_denied events in 10 minutes") can page someone.
  if (input.outcome === 'denied') {
    Sentry.captureMessage('access_denied', {
      level: 'warning',
      tags: { audit_action: input.action },
      extra: { actorId: input.actorId, targetType: input.targetType, targetId: input.targetId },
    })
  }
}
