// ============================================================
// Subscription-state sync helpers — the write side of billing.
//
// Both the checkout route (initial row creation) and the webhook
// handler (every state transition after that) go through these
// functions so "what does an active/past_due/canceled subscription
// row look like" is defined in exactly one place. Always called with
// the service-role admin client (src/lib/billing/admin-client.ts) —
// subscriptions/payments/invoices have no client write RLS policy by
// design (see migration 040's header comment).
// ============================================================

import type { SupabaseClient } from '@supabase/supabase-js';
import type { SubscriptionStatus } from './types';

/** Razorpay subscription `status` → wacrm's SubscriptionStatus enum. */
export function mapRazorpaySubscriptionStatus(razorpayStatus: string): SubscriptionStatus {
  switch (razorpayStatus) {
    case 'created':
      return 'incomplete';
    case 'authenticated':
      // Mandate set up, first charge not yet confirmed — treat as
      // trialing-equivalent "not yet paying but not blocked" state
      // only if the plan has a trial; otherwise this is transient and
      // the next event (activated/charged) supersedes it immediately.
      return 'incomplete';
    case 'active':
      return 'active';
    case 'pending':
      // A renewal charge failed once; Razorpay is retrying.
      return 'past_due';
    case 'halted':
      // Repeated renewal failures — still recoverable if the customer
      // updates payment method, so past_due (grace) rather than a
      // terminal state. An operator can manually mark 'expired' from
      // /admin/billing if it never recovers.
      return 'past_due';
    case 'paused':
      return 'paused';
    case 'cancelled':
      return 'canceled';
    case 'completed':
      // All billing cycles finished (hit total_count) without being
      // canceled — functionally the same as canceled for entitlement
      // purposes.
      return 'expired';
    default:
      return 'incomplete';
  }
}

function unixToIso(seconds: number | null | undefined): string | null {
  return typeof seconds === 'number' ? new Date(seconds * 1000).toISOString() : null;
}

/**
 * Apply a status/period patch to the local subscription row matched
 * by its Razorpay subscription id. Returns the updated row (so the
 * caller has account_id for payment/invoice writes) or null if no
 * local row matches — which happens if a webhook arrives for a
 * subscription id we never stored (shouldn't happen in normal
 * operation; logged and ignored rather than thrown, so one bad event
 * doesn't fail the whole delivery).
 */
export async function syncSubscriptionFromProvider(
  db: SupabaseClient,
  args: {
    providerSubscriptionId: string;
    status: SubscriptionStatus;
    currentPeriodStart?: number | null;
    currentPeriodEnd?: number | null;
    cancelAtPeriodEnd?: boolean;
    canceledNow?: boolean;
    /** Throw on a DATABASE error instead of returning null. Used by the
     *  webhook so a transient failure is retried (G3). "No matching
     *  row" still returns null either way. Default false keeps the
     *  cancel/pause/resume routes' behaviour unchanged. */
    strict?: boolean;
  },
): Promise<{ id: string; account_id: string; plan_id: string } | null> {
  const patch: Record<string, unknown> = { status: args.status };
  if (args.currentPeriodStart !== undefined) {
    patch.current_period_start = unixToIso(args.currentPeriodStart);
  }
  if (args.currentPeriodEnd !== undefined) {
    patch.current_period_end = unixToIso(args.currentPeriodEnd);
  }
  if (args.cancelAtPeriodEnd !== undefined) {
    patch.cancel_at_period_end = args.cancelAtPeriodEnd;
  }
  if (args.canceledNow) {
    patch.canceled_at = new Date().toISOString();
  }

  const { data, error } = await db
    .from('subscriptions')
    .update(patch)
    .eq('provider', 'razorpay')
    .eq('provider_subscription_id', args.providerSubscriptionId)
    .select('id, account_id, plan_id')
    .maybeSingle();

  if (error) {
    console.error('[billing sync] subscription update failed:', error);
    if (args.strict) throw new Error(`[billing sync] subscription update failed: ${error.message}`);
    return null;
  }
  if (!data) {
    console.warn(
      '[billing sync] no local subscription row for provider_subscription_id:',
      args.providerSubscriptionId,
    );
    return null;
  }
  return data;
}

/**
 * Idempotent payment upsert, keyed on (provider, provider_payment_id)
 * — the unique index migration 040 adds. A webhook retry that carries
 * the same payment id updates the existing row instead of inserting a
 * duplicate.
 */
export async function recordPayment(
  db: SupabaseClient,
  args: {
    accountId: string;
    subscriptionId: string | null;
    providerPaymentId: string;
    providerOrderId?: string | null;
    amount: number; // major units (rupees), already divided from paise
    currency: string;
    status: 'created' | 'authorized' | 'captured' | 'failed' | 'refunded';
    method?: string | null;
    paidAt?: string | null;
    metadata?: Record<string, unknown>;
  },
): Promise<{ id: string } | null> {
  const { data, error } = await db
    .from('payments')
    .upsert(
      {
        account_id: args.accountId,
        subscription_id: args.subscriptionId,
        provider: 'razorpay',
        provider_payment_id: args.providerPaymentId,
        provider_order_id: args.providerOrderId ?? null,
        amount: args.amount,
        currency: args.currency,
        status: args.status,
        method: args.method ?? null,
        paid_at: args.paidAt ?? null,
        metadata: args.metadata ?? {},
      },
      { onConflict: 'provider,provider_payment_id' },
    )
    .select('id')
    .maybeSingle();

  if (error) {
    console.error('[billing sync] payment upsert failed:', error);
    return null;
  }
  return data;
}

// ------------------------------------------------------------
// Refunds (refund.processed webhook). The NEW-style invoice is never
// touched — issued invoices are immutable; a refund after invoicing
// is a credit-note matter (not implemented yet, see docs/billing.md).
// ------------------------------------------------------------

export type ApplyRefundResult =
  | { status: 'updated'; paymentId: string; accountId: string; fullyRefunded: boolean; amountRefundedPaise: number }
  | { status: 'unchanged'; paymentId: string }
  | { status: 'not_found' };

/**
 * Record a processed refund against the local payments row.
 *
 * `cumulativeRefundedPaise` is the payment entity's `amount_refunded`
 * (Razorpay sends the running total), so this is idempotent and safe
 * out of order: the stored value only ever increases, and a replay or
 * an older event is a no-op. Full refund → status 'refunded'; partial
 * keeps the existing status with amount_refunded > 0.
 */
export async function applyRefund(
  db: SupabaseClient,
  args: { providerPaymentId: string; cumulativeRefundedPaise: number },
): Promise<ApplyRefundResult> {
  if (!Number.isSafeInteger(args.cumulativeRefundedPaise) || args.cumulativeRefundedPaise < 0) {
    throw new Error(`[billing sync] invalid refunded amount: ${args.cumulativeRefundedPaise}`);
  }

  const { data: payment, error } = await db
    .from('payments')
    .select('id, account_id, amount, amount_refunded, status')
    .eq('provider', 'razorpay')
    .eq('provider_payment_id', args.providerPaymentId)
    .maybeSingle();
  if (error) throw new Error(`[billing sync] refund payment lookup failed: ${error.message}`);
  if (!payment) return { status: 'not_found' };

  const amountPaise = Math.round(Number(payment.amount) * 100);
  const existingPaise = Math.round(Number(payment.amount_refunded ?? 0) * 100);
  const nextPaise = Math.min(Math.max(existingPaise, args.cumulativeRefundedPaise), amountPaise);
  if (nextPaise === existingPaise) return { status: 'unchanged', paymentId: payment.id };

  const fullyRefunded = nextPaise >= amountPaise;
  const patch: Record<string, unknown> = {
    amount_refunded: (nextPaise / 100).toFixed(2),
    refunded_at: new Date().toISOString(),
  };
  if (fullyRefunded) patch.status = 'refunded';

  const { error: updErr } = await db.from('payments').update(patch).eq('id', payment.id);
  if (updErr) throw new Error(`[billing sync] refund update failed: ${updErr.message}`);

  return {
    status: 'updated',
    paymentId: payment.id,
    accountId: payment.account_id,
    fullyRefunded,
    amountRefundedPaise: nextPaise,
  };
}
