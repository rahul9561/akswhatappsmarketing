// ============================================================
// billing_audit_log writer (migration 043). The table is
// append-only (a trigger rejects UPDATE/DELETE) and has no client
// RLS policies — always called with the service-role client.
//
// Invoice issue/void are audited INSIDE the issue_invoice() /
// void_invoice() SQL functions, atomically with the change. This
// helper covers everything else (settings edits, refunds, backfills).
// ============================================================

import type { SupabaseClient } from '@supabase/supabase-js';

export type BillingActorType = 'platform_admin' | 'system' | 'webhook';

export interface BillingAuditEntry {
  actorUserId?: string | null;
  actorType: BillingActorType;
  action: string;
  entityType: string;
  entityId?: string | null;
  accountId?: string | null;
  before?: unknown;
  after?: unknown;
  reason?: string | null;
}

/** Throws on failure — an unaudited financial change should surface. */
export async function writeBillingAudit(db: SupabaseClient, entry: BillingAuditEntry): Promise<void> {
  const { error } = await db.from('billing_audit_log').insert({
    actor_user_id: entry.actorUserId ?? null,
    actor_type: entry.actorType,
    action: entry.action,
    entity_type: entry.entityType,
    entity_id: entry.entityId ?? null,
    account_id: entry.accountId ?? null,
    before: entry.before ?? null,
    after: entry.after ?? null,
    reason: entry.reason ?? null,
  });
  if (error) {
    throw new Error(`[billing audit] insert failed: ${error.message}`);
  }
}
