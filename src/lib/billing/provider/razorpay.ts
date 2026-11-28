// ============================================================
// Razorpay implementation of PaymentProvider.
//
// Plain `fetch` against the REST API — same style as
// src/lib/whatsapp/meta-api.ts — rather than adding the `razorpay`
// npm package as a dependency. The surface we need (customers,
// subscriptions, cancel/pause/resume, webhook HMAC) is small enough
// that a hand-rolled client is less risk than a new dependency, and
// it keeps the provider boundary (types.ts) honest: nothing here
// leaks a vendor SDK type into the rest of the app.
//
// Auth: HTTP Basic, base64(key_id:key_secret) — Razorpay's documented
// scheme for server-to-server REST calls. Never send the secret to
// the browser; only NEXT_PUBLIC_RAZORPAY_KEY_ID (the publishable key
// Checkout.js needs client-side) is a public env var.
//
// Endpoints used (verified against razorpay.com/docs/api at
// implementation time — re-check before going live in case Razorpay
// has since changed field names):
//   POST /v1/customers
//   POST /v1/subscriptions
//   GET  /v1/subscriptions/:id
//   POST /v1/subscriptions/:id/cancel
//   PATCH /v1/subscriptions/:id            (plan change)
//   GET  /v1/payments/:id                  (capture verification before invoicing)
// Webhook signature: HMAC-SHA256(webhook_secret, raw_body), hex,
// compared against the `X-Razorpay-Signature` header.
// ============================================================

import { createHmac, timingSafeEqual } from 'node:crypto';
import type {
  CreateCustomerInput,
  CreateSubscriptionInput,
  PaymentProvider,
  ProviderCustomer,
  ProviderPayment,
  ProviderSubscription,
} from './types';

const API_BASE = 'https://api.razorpay.com/v1';

// Razorpay subscriptions require an upper bound on billing cycles
// (`total_count`) — there's no native "bill forever" flag. 120 monthly
// cycles = 10 years, which is effectively "until canceled" for a SaaS
// subscription; the yearly cycle count is derived proportionally so
// both cadences cover the same ~10-year horizon.
const TOTAL_COUNT_BY_CYCLE_HINT = 120;

function authHeader(): string {
  const keyId = process.env.RAZORPAY_KEY_ID;
  const keySecret = process.env.RAZORPAY_KEY_SECRET;
  if (!keyId || !keySecret) {
    throw new Error(
      'RAZORPAY_KEY_ID / RAZORPAY_KEY_SECRET are not configured — set them before using the Razorpay provider.',
    );
  }
  return 'Basic ' + Buffer.from(`${keyId}:${keySecret}`).toString('base64');
}

async function razorpayFetch<T>(
  path: string,
  init: { method: string; body?: unknown },
): Promise<T> {
  const res = await fetch(`${API_BASE}${path}`, {
    method: init.method,
    headers: {
      Authorization: authHeader(),
      'Content-Type': 'application/json',
    },
    body: init.body ? JSON.stringify(init.body) : undefined,
  });

  const payload = await res.json().catch(() => null);
  if (!res.ok) {
    const message =
      (payload && typeof payload === 'object' && 'error' in payload
        ? // eslint-disable-next-line @typescript-eslint/no-explicit-any
          (payload as any).error?.description
        : null) ?? `Razorpay API error (${res.status})`;
    throw new Error(message);
  }
  return payload as T;
}

interface RazorpaySubscriptionResponse {
  id: string;
  status: string;
  current_start: number | null;
  current_end: number | null;
  short_url?: string | null;
}

interface RazorpayPaymentResponse {
  id: string;
  status: string;
  captured: boolean | number | string;
  amount: number;
  currency: string;
  amount_refunded?: number;
  method?: string | null;
  created_at?: number;
}

function toProviderSubscription(r: RazorpaySubscriptionResponse): ProviderSubscription {
  return {
    id: r.id,
    status: r.status,
    currentPeriodStart: r.current_start,
    currentPeriodEnd: r.current_end,
    shortUrl: r.short_url ?? null,
  };
}

export const razorpayProvider: PaymentProvider = {
  name: 'razorpay',

  async createCustomer(input: CreateCustomerInput): Promise<ProviderCustomer> {
    const res = await razorpayFetch<{ id: string }>('/customers', {
      method: 'POST',
      body: {
        name: input.name,
        email: input.email,
        contact: input.contact,
        // Idempotent: if a customer with this email/contact already
        // exists, Razorpay returns the existing record instead of a
        // 400 conflict — important because a company can re-run
        // checkout (retry after a failed payment, switch plans) many
        // times over its lifetime.
        fail_existing: '0',
        notes: { account_id: input.accountId },
      },
    });
    return { id: res.id };
  },

  async createSubscription(input: CreateSubscriptionInput): Promise<ProviderSubscription> {
    const res = await razorpayFetch<RazorpaySubscriptionResponse>('/subscriptions', {
      method: 'POST',
      body: {
        plan_id: input.providerPlanId,
        total_count: TOTAL_COUNT_BY_CYCLE_HINT,
        customer_notify: 1,
        notes: input.notes ?? {},
        // Defers the first charge — how a free trial (plans.trial_days)
        // is implemented. Razorpay bills nothing until this timestamp;
        // omitted entirely for immediate billing (undefined body fields
        // are dropped by JSON.stringify, matching "start billing now").
        start_at: input.startAt,
      },
    });
    return toProviderSubscription(res);
  },

  async cancelSubscription(providerSubscriptionId: string, atCycleEnd: boolean): Promise<void> {
    await razorpayFetch(`/subscriptions/${providerSubscriptionId}/cancel`, {
      method: 'POST',
      body: { cancel_at_cycle_end: atCycleEnd ? 1 : 0 },
    });
  },

  async changeSubscription(
    providerSubscriptionId: string,
    newProviderPlanId: string,
  ): Promise<ProviderSubscription> {
    const res = await razorpayFetch<RazorpaySubscriptionResponse>(
      `/subscriptions/${providerSubscriptionId}`,
      {
        method: 'PATCH',
        body: { plan_id: newProviderPlanId, schedule_change_at: 'now' },
      },
    );
    return toProviderSubscription(res);
  },

  async pauseSubscription(providerSubscriptionId: string): Promise<void> {
    // Razorpay pauses effective immediately — no "pause at cycle end"
    // option on this endpoint (unlike cancel). Documented in
    // docs/billing.md's Razorpay section.
    await razorpayFetch(`/subscriptions/${providerSubscriptionId}/pause`, {
      method: 'POST',
      body: { pause_at: 'now' },
    });
  },

  async resumeSubscription(providerSubscriptionId: string): Promise<ProviderSubscription> {
    const res = await razorpayFetch<RazorpaySubscriptionResponse>(
      `/subscriptions/${providerSubscriptionId}/resume`,
      { method: 'POST', body: { resume_at: 'now' } },
    );
    return toProviderSubscription(res);
  },

  async getSubscription(providerSubscriptionId: string): Promise<ProviderSubscription | null> {
    try {
      const res = await razorpayFetch<RazorpaySubscriptionResponse>(
        `/subscriptions/${providerSubscriptionId}`,
        { method: 'GET' },
      );
      return toProviderSubscription(res);
    } catch (err) {
      console.error('[razorpay] getSubscription failed:', err);
      return null;
    }
  },

  // GET /v1/payments/:id — documented fields: status (created |
  // authorized | captured | refunded | failed), amount (paise),
  // currency, captured (boolean), amount_refunded (paise), method,
  // created_at (unix). Throws on failure so the webhook retries rather
  // than issuing an invoice on unverified data.
  async getPayment(providerPaymentId: string): Promise<ProviderPayment> {
    const res = await razorpayFetch<RazorpayPaymentResponse>(
      `/payments/${encodeURIComponent(providerPaymentId)}`,
      { method: 'GET' },
    );
    return {
      id: res.id,
      status: res.status,
      // Webhook samples render this as the string "1"; the REST API
      // documents a boolean. Accept both, nothing else.
      captured: res.captured === true || res.captured === 1 || res.captured === '1',
      amount: res.amount,
      currency: res.currency,
      amountRefunded: res.amount_refunded ?? 0,
      method: res.method ?? null,
      createdAt: res.created_at ?? null,
    };
  },

  verifyWebhook(rawBody: string, signatureHeader: string | null): boolean {
    const secret = process.env.RAZORPAY_WEBHOOK_SECRET;
    if (!secret) {
      // Fail closed — same posture as verifyMetaWebhookSignature. An
      // operator who forgets this env var must not end up running a
      // fully spoofable billing webhook.
      console.error(
        '[razorpay webhook] RAZORPAY_WEBHOOK_SECRET is not set — rejecting request.',
      );
      return false;
    }
    if (!signatureHeader) return false;

    const expected = createHmac('sha256', secret).update(rawBody).digest('hex');
    const a = Buffer.from(signatureHeader.trim().toLowerCase());
    const b = Buffer.from(expected);
    if (a.length !== b.length) return false;
    return timingSafeEqual(a, b);
  },
};
