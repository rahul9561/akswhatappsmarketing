// ============================================================
// POST /api/webhooks/razorpay — the ONLY place a subscription is
// ever marked active/past_due/canceled, and the only place a payment
// is ever marked captured/failed. Never trust a frontend "payment
// succeeded" callback for this — Razorpay's Checkout success handler
// only tells the browser the popup closed cleanly; it proves nothing
// server-side. This route is the source of truth.
//
// Mirrors src/app/api/whatsapp/webhook/route.ts's shape: verify
// signature over the exact raw bytes → parse → process. Idempotency
// here is a dedicated ledger table (billing_webhook_events) rather
// than an insert-time ON CONFLICT, because a single delivery can
// touch three tables (subscriptions, payments, invoices) and we need
// one atomic "have I seen this event" gate before any of them, not
// three separate dedupe points that could disagree.
// ============================================================

import { NextResponse } from 'next/server';

import { supabaseAdmin } from '@/lib/billing/admin-client';
import { writeBillingAudit } from '@/lib/billing/audit';
import { issueInvoiceForPayment } from '@/lib/billing/invoices';
import { getPaymentProvider, type PaymentProvider } from '@/lib/billing/provider';
import {
  claimWebhookEvent,
  markWebhookEventFailed,
  markWebhookEventProcessed,
} from '@/lib/billing/webhook-events';
import {
  applyRefund,
  mapRazorpaySubscriptionStatus,
  recordPayment,
  syncSubscriptionFromProvider,
} from '@/lib/billing/sync';

/**
 * G3: a delivery whose processing throws is answered 500 so Razorpay
 * retries it (exponential backoff, up to 24h). Razorpay DISABLES a
 * webhook that keeps failing for 24h, so after this many attempts we
 * close the event with last_error set and ack 200 instead — one poison
 * event must never take down billing webhooks for every company.
 */
const MAX_WEBHOOK_ATTEMPTS = 5;

interface RazorpaySubscriptionEntity {
  id: string;
  status: string;
  current_start?: number | null;
  current_end?: number | null;
}

interface RazorpayPaymentEntity {
  id: string;
  order_id?: string | null;
  amount: number; // paise
  currency: string;
  status: string;
  method?: string | null;
  /** Running total refunded, paise (present on refund.* payloads). */
  amount_refunded?: number;
  refund_status?: 'partial' | 'full' | null;
}

interface RazorpayRefundEntity {
  id: string;
  payment_id: string;
  amount: number; // paise
  currency: string;
  status: string;
}

interface RazorpayWebhookBody {
  entity: 'event';
  event: string;
  created_at: number;
  payload: {
    subscription?: { entity: RazorpaySubscriptionEntity };
    payment?: { entity: RazorpayPaymentEntity };
    refund?: { entity: RazorpayRefundEntity };
  };
}

/**
 * Razorpay webhook payloads carry no dedicated event-id field (verified
 * against their docs — the event is only distinguished by `event` +
 * `payload` + `created_at`). Build a deterministic composite key from
 * the most specific entity id present so retries of the SAME delivery
 * collide (same payment/subscription id, same created_at) while
 * genuinely different events (a renewal next cycle) don't.
 */
function deriveEventId(body: RazorpayWebhookBody): string {
  const entityId =
    body.payload.refund?.entity?.id ??
    body.payload.payment?.entity?.id ??
    body.payload.subscription?.entity?.id ??
    'unknown';
  return `${body.event}:${entityId}:${body.created_at}`;
}

/**
 * Razorpay documents an `x-razorpay-event-id` header, "unique per
 * event", for exactly this purpose (docs: webhooks → validate-test →
 * Idempotency). Prefer it; fall back to the derived key above when it
 * is absent (older deliveries, test tooling). Mixing the two across a
 * deploy is safe: every handler step is idempotent on its own keys.
 */
function resolveEventId(headerValue: string | null, body: RazorpayWebhookBody): string {
  const header = headerValue?.trim();
  if (header && header.length <= 200 && /^[\w.:-]+$/.test(header)) return `evt:${header}`;
  return deriveEventId(body);
}

function paiseToRupees(paise: number): number {
  return Math.round(paise) / 100;
}

export async function POST(request: Request) {
  const rawBody = await request.text();
  const signature = request.headers.get('x-razorpay-signature');

  const provider = getPaymentProvider();
  if (!provider.verifyWebhook(rawBody, signature)) {
    console.warn('[razorpay webhook] rejected request with invalid signature');
    return NextResponse.json({ error: 'Invalid signature' }, { status: 401 });
  }

  let body: RazorpayWebhookBody;
  try {
    body = JSON.parse(rawBody);
  } catch {
    return NextResponse.json({ error: 'Invalid JSON' }, { status: 400 });
  }

  const db = supabaseAdmin();
  const eventId = resolveEventId(request.headers.get('x-razorpay-event-id'), body);

  const claim = await claimWebhookEvent(db, {
    provider: 'razorpay',
    providerEventId: eventId,
    eventType: body.event,
    payload: body,
  }).catch((err) => {
    console.error('[razorpay webhook] claim failed:', err);
    return null;
  });

  // A claim failure that ISN'T "already processed" is a DB problem —
  // 500 so Razorpay retries rather than silently dropping the event.
  if (claim === null) {
    return NextResponse.json({ error: 'Internal error' }, { status: 500 });
  }
  if (!claim.isNew) {
    // A prior delivery of this exact event finished processing — ack
    // without reprocessing (no duplicate payment/invoice rows).
    return NextResponse.json({ status: 'already_processed' });
  }

  try {
    await processEvent(db, body, provider);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.error(`[razorpay webhook] processing failed (attempt ${claim.attempts}):`, err);

    if (claim.attempts >= MAX_WEBHOOK_ATTEMPTS) {
      // Give up: close the event (visible via last_error) and ack, so
      // Razorpay doesn't disable the webhook for every company.
      await markWebhookEventProcessed(db, {
        provider: 'razorpay',
        providerEventId: eventId,
        error: `gave up after ${claim.attempts} attempts: ${message}`,
      });
      return NextResponse.json({ status: 'failed_permanently' });
    }

    // G3: leave the event open and answer 500 → Razorpay redelivers,
    // claimWebhookEvent() re-claims it, and we process it again.
    await markWebhookEventFailed(db, { provider: 'razorpay', providerEventId: eventId, error: message });
    return NextResponse.json({ error: 'Processing failed — will retry' }, { status: 500 });
  }

  await markWebhookEventProcessed(db, { provider: 'razorpay', providerEventId: eventId });

  return NextResponse.json({ status: 'received' });
}

/**
 * Invoice a captured payment. Infrastructure errors propagate (→ G3
 * retry); business outcomes are logged. Capture is re-verified with
 * Razorpay inside issueInvoiceForPayment — the webhook's own `status`
 * field is only a hint for whether to try.
 */
async function invoiceCapturedPayment(
  db: ReturnType<typeof supabaseAdmin>,
  provider: PaymentProvider,
  paymentId: string,
) {
  const result = await issueInvoiceForPayment(db, provider, { paymentId, source: 'webhook' });
  switch (result.status) {
    case 'issued':
      console.info('[razorpay webhook] invoice issued:', result.invoice.invoice_number);
      break;
    case 'already_invoiced':
      break;
    case 'deferred':
      console.warn(
        '[razorpay webhook] invoice deferred — seller billing settings incomplete:',
        result.issues.map((i) => i.field).join(', '),
      );
      break;
    case 'skipped':
      console.error('[razorpay webhook] invoice not issued:', result.reason, result.detail ?? '');
      break;
  }
}

async function processEvent(
  db: ReturnType<typeof supabaseAdmin>,
  body: RazorpayWebhookBody,
  provider: PaymentProvider,
) {
  const sub = body.payload.subscription?.entity;
  const payment = body.payload.payment?.entity;

  switch (body.event) {
    case 'subscription.authenticated': {
      // Fires once the customer completes mandate setup at Checkout.
      // For an IMMEDIATE-billing subscription this is quickly followed
      // by subscription.activated/charged (which supersede this). For
      // a DEFERRED-start (trial) subscription, this is the confirmation
      // that the trial is genuinely active — no charge happens until
      // the plan's trial_days elapse (Razorpay's start_at, set at
      // checkout time — see /api/billing/checkout).
      if (!sub) break;
      const { data: row } = await db
        .from('subscriptions')
        .select('trial_ends_at')
        .eq('provider', 'razorpay')
        .eq('provider_subscription_id', sub.id)
        .maybeSingle();
      const stillTrialing =
        !!row?.trial_ends_at && new Date(row.trial_ends_at).getTime() > Date.now();
      await syncSubscriptionFromProvider(db, {
        providerSubscriptionId: sub.id,
        strict: true,
        status: stillTrialing ? 'trialing' : 'incomplete',
      });
      break;
    }

    case 'subscription.activated':
    case 'subscription.charged': {
      if (!sub) break;
      const status = mapRazorpaySubscriptionStatus(sub.status);
      const row = await syncSubscriptionFromProvider(db, {
        providerSubscriptionId: sub.id,
        strict: true,
        status,
        currentPeriodStart: sub.current_start,
        currentPeriodEnd: sub.current_end,
      });
      if (row && payment) {
        const paymentRow = await recordPayment(db, {
          accountId: row.account_id,
          subscriptionId: row.id,
          providerPaymentId: payment.id,
          providerOrderId: payment.order_id,
          amount: paiseToRupees(payment.amount),
          currency: payment.currency,
          status: payment.status === 'captured' ? 'captured' : 'authorized',
          method: payment.method,
          paidAt: new Date().toISOString(),
        });
        // recordPayment logs + returns null on a DB error; for the
        // webhook that must be retried, not silently dropped (G3).
        if (!paymentRow) throw new Error(`payment upsert failed for ${payment.id}`);
        // Invoice ONLY a captured payment. Both subscription.activated
        // and subscription.charged can carry the same payment —
        // issuance is idempotent on the payment id, so the second is a
        // no-op instead of a duplicate invoice (pre-043 bug G1).
        if (payment.status === 'captured') {
          await invoiceCapturedPayment(db, provider, paymentRow.id);
        }
      }
      break;
    }

    case 'subscription.pending':
    case 'subscription.halted': {
      if (!sub) break;
      await syncSubscriptionFromProvider(db, {
        providerSubscriptionId: sub.id,
        strict: true,
        status: mapRazorpaySubscriptionStatus(sub.status),
      });
      break;
    }

    case 'subscription.paused': {
      if (!sub) break;
      await syncSubscriptionFromProvider(db, {
        providerSubscriptionId: sub.id,
        strict: true,
        status: 'paused',
      });
      break;
    }

    case 'subscription.resumed': {
      if (!sub) break;
      await syncSubscriptionFromProvider(db, {
        providerSubscriptionId: sub.id,
        strict: true,
        status: 'active',
      });
      break;
    }

    case 'subscription.cancelled': {
      if (!sub) break;
      await syncSubscriptionFromProvider(db, {
        providerSubscriptionId: sub.id,
        strict: true,
        status: 'canceled',
        canceledNow: true,
      });
      break;
    }

    case 'subscription.completed': {
      if (!sub) break;
      await syncSubscriptionFromProvider(db, {
        providerSubscriptionId: sub.id,
        strict: true,
        status: 'expired',
      });
      break;
    }

    case 'payment.failed': {
      // Standalone payment-failure notification. If it's tied to a
      // subscription we already track, mirror the failure onto the
      // payments table; the subscription's own status transition is
      // driven by subscription.pending/halted above, not this event,
      // since Razorpay fires both for the same underlying failure and
      // we don't want to guess the subscription's new status from a
      // bare payment event.
      if (!payment) break;
      // Resolve account via the subscription this payment belongs to,
      // if Razorpay included one; otherwise there's nothing to key the
      // row on and we skip (a standalone one-off payment failure with
      // no subscription context isn't part of this billing model).
      if (!sub) break;
      const row = await syncSubscriptionFromProvider(db, {
        providerSubscriptionId: sub.id,
        strict: true,
        status: mapRazorpaySubscriptionStatus(sub.status),
      });
      if (row) {
        const failedRow = await recordPayment(db, {
          accountId: row.account_id,
          subscriptionId: row.id,
          providerPaymentId: payment.id,
          providerOrderId: payment.order_id,
          amount: paiseToRupees(payment.amount),
          currency: payment.currency,
          status: 'failed',
        });
        if (!failedRow) throw new Error(`failed-payment upsert failed for ${payment.id}`);
      }
      break;
    }

    case 'refund.processed': {
      // Payload: payload.refund.entity + payload.payment.entity, where
      // the payment's amount_refunded is the running total (Razorpay
      // refunds webhook docs). Issued invoices are NOT modified.
      const refund = body.payload.refund?.entity;
      const providerPaymentId = refund?.payment_id ?? payment?.id;
      if (!providerPaymentId) break;

      let cumulative = payment?.amount_refunded;
      if (typeof cumulative !== 'number') {
        // Payment entity missing from the payload — read the
        // authoritative running total from Razorpay rather than
        // summing refund amounts (which would double-count retries).
        if (!provider.getPayment) throw new Error('cannot resolve refunded amount: provider.getPayment unavailable');
        cumulative = (await provider.getPayment(providerPaymentId)).amountRefunded;
      }

      const result = await applyRefund(db, { providerPaymentId, cumulativeRefundedPaise: cumulative });
      if (result.status === 'not_found') {
        console.info('[razorpay webhook] refund for an untracked payment:', providerPaymentId);
      } else if (result.status === 'updated') {
        await writeBillingAudit(db, {
          actorType: 'webhook',
          action: result.fullyRefunded ? 'payment.refunded' : 'payment.partially_refunded',
          entityType: 'payment',
          entityId: result.paymentId,
          accountId: result.accountId,
          after: {
            provider_payment_id: providerPaymentId,
            provider_refund_id: refund?.id ?? null,
            amount_refunded: (result.amountRefundedPaise / 100).toFixed(2),
          },
        });
      }
      break;
    }

    case 'refund.created':
    case 'refund.failed':
      // Initiated / failed refunds move no money — only refund.processed
      // changes the payment. Acknowledged without changes.
      break;

    default:
      // Unhandled event type — ack and ignore. Logged so new event
      // types Razorpay adds are visible without breaking delivery.
      console.info('[razorpay webhook] unhandled event type:', body.event);
  }
}
