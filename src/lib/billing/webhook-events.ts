// ============================================================
// Idempotency + retry bookkeeping for inbound payment-provider
// webhooks.
//
// Razorpay (like Meta, like every webhook sender) delivers
// at-least-once and retries any non-2xx for 24 hours.
// `billing_webhook_events` has UNIQUE(provider, provider_event_id).
//
// Lifecycle of a row (G3, migration 043):
//   claimed     processed_at NULL, attempts = 1
//   failed      processed_at NULL, last_error set → the provider's
//               next delivery RE-CLAIMS it (attempts + 1) and retries
//   processed   processed_at set → every later delivery is a no-op
//
// Before 043, a claimed event was never retried even if processing
// threw, so a transient DB/API error silently lost the payment's
// invoice. Every handler step is idempotent (subscription sync,
// payment upsert, invoice issue keyed on payment id, refund
// high-water mark), so re-running a partially-applied event is safe.
// ============================================================

import type { SupabaseClient } from '@supabase/supabase-js';

export interface WebhookClaim {
  /** true → caller must process the event (first delivery OR retry). */
  isNew: boolean;
  /** Delivery attempts including this one. */
  attempts: number;
}

/**
 * Record this event, or detect a prior delivery. Returns
 * `{ isNew: false }` only when a prior delivery finished processing.
 */
export async function claimWebhookEvent(
  db: SupabaseClient,
  args: { provider: string; providerEventId: string; eventType: string; payload: unknown },
): Promise<WebhookClaim> {
  const now = new Date().toISOString();
  const { error } = await db.from('billing_webhook_events').insert({
    provider: args.provider,
    provider_event_id: args.providerEventId,
    event_type: args.eventType,
    payload: args.payload,
    attempts: 1,
    last_attempt_at: now,
  });

  if (!error) return { isNew: true, attempts: 1 };

  // Any error other than unique_violation is a real failure — surface
  // it so the route can 500 and let the provider retry.
  if (error.code !== '23505') {
    throw new Error(`[billing webhook] claim failed: ${error.message}`);
  }

  const { data: existing, error: readErr } = await db
    .from('billing_webhook_events')
    .select('processed_at, attempts')
    .eq('provider', args.provider)
    .eq('provider_event_id', args.providerEventId)
    .maybeSingle();
  if (readErr || !existing) {
    throw new Error(`[billing webhook] claim re-read failed: ${readErr?.message ?? 'row vanished'}`);
  }

  if (existing.processed_at) return { isNew: false, attempts: existing.attempts ?? 1 };

  // Claimed by an earlier delivery that did not finish → retry it.
  const attempts = (existing.attempts ?? 1) + 1;
  const { error: bumpErr } = await db
    .from('billing_webhook_events')
    .update({ attempts, last_attempt_at: now })
    .eq('provider', args.provider)
    .eq('provider_event_id', args.providerEventId);
  if (bumpErr) {
    throw new Error(`[billing webhook] attempt bump failed: ${bumpErr.message}`);
  }
  return { isNew: true, attempts };
}

/** Close the event. `error` is recorded when we give up after the
 *  retry cap (the event is then closed but visibly failed). */
export async function markWebhookEventProcessed(
  db: SupabaseClient,
  args: { provider: string; providerEventId: string; error?: string },
): Promise<void> {
  const patch: Record<string, unknown> = { processed_at: new Date().toISOString() };
  if (args.error !== undefined) patch.last_error = args.error.slice(0, 2000);
  const { error } = await db
    .from('billing_webhook_events')
    .update(patch)
    .eq('provider', args.provider)
    .eq('provider_event_id', args.providerEventId);
  if (error) {
    console.error('[billing webhook] mark-processed failed:', error);
  }
}

/** Leave the event open for retry, recording why it failed. */
export async function markWebhookEventFailed(
  db: SupabaseClient,
  args: { provider: string; providerEventId: string; error: string },
): Promise<void> {
  const { error } = await db
    .from('billing_webhook_events')
    .update({ last_error: args.error.slice(0, 2000), last_attempt_at: new Date().toISOString() })
    .eq('provider', args.provider)
    .eq('provider_event_id', args.providerEventId);
  if (error) {
    console.error('[billing webhook] mark-failed failed:', error);
  }
}
