import { describe, it, expect, vi, beforeEach } from 'vitest';

// ============================================================
// In-memory fake covering the tables the webhook route touches
// (billing_webhook_events, subscriptions, payments, billing_audit_log).
// Real src/lib/billing/{webhook-events,sync}.ts logic runs against it
// unmocked — this exercises the actual idempotency, retry (G3) and
// refund logic, not stubbed-out versions. Mocked at the boundary:
//   - signature verification and the Razorpay REST API (provider)
//   - invoice issuance (src/lib/billing/invoices.ts has its own suite;
//     here it's a fake that is idempotent per payment id, like the
//     real issue_invoice() SQL function).
// The fake honours the same unique keys as the real schema:
//   billing_webhook_events (provider, provider_event_id)
//   payments               (provider, provider_payment_id)  via upsert
// ============================================================

type Row = Record<string, unknown>;

interface FakeState {
  tables: Record<string, Row[]>;
  invoices: Row[];
  /** Inject a DB error for the next matching operation. */
  failNext: { table: string; op: string } | null;
}

let idSeq = 0;

function makeFakeDb(state: FakeState) {
  const rows = (t: string) => (state.tables[t] ??= []);

  function builder(table: string) {
    const filters: [string, unknown][] = [];
    let op: 'select' | 'update' | 'insert' | 'upsert' = 'select';
    let payload: Row = {};
    let conflictCols: string[] = [];

    const matches = (r: Row) => filters.every(([c, v]) => r[c] === v);

    function run(): { data: Row[] | null; error: { code?: string; message: string } | null } {
      if (state.failNext && state.failNext.table === table && state.failNext.op === op) {
        state.failNext = null;
        return { data: null, error: { code: 'XX000', message: `injected ${op} failure on ${table}` } };
      }
      const t = rows(table);
      switch (op) {
        case 'select':
          return { data: t.filter(matches), error: null };
        case 'update': {
          const hit = t.filter(matches);
          for (const r of hit) Object.assign(r, payload);
          return { data: hit, error: null };
        }
        case 'insert': {
          if (
            table === 'billing_webhook_events' &&
            t.some((r) => r.provider === payload.provider && r.provider_event_id === payload.provider_event_id)
          ) {
            return { data: null, error: { code: '23505', message: 'duplicate key' } };
          }
          const row = { id: `${table}-${++idSeq}`, processed_at: null, last_error: null, ...payload };
          t.push(row);
          return { data: [row], error: null };
        }
        case 'upsert': {
          const existing = t.find((r) => conflictCols.every((c) => r[c] === payload[c]));
          if (existing) {
            Object.assign(existing, payload);
            return { data: [existing], error: null };
          }
          const row = { id: `${table}-${++idSeq}`, amount_refunded: 0, refunded_at: null, ...payload };
          t.push(row);
          return { data: [row], error: null };
        }
      }
    }

    const b = {
      select: () => b,
      eq: (c: string, v: unknown) => {
        filters.push([c, v]);
        return b;
      },
      update: (p: Row) => {
        op = 'update';
        payload = p;
        return b;
      },
      insert: (p: Row) => {
        op = 'insert';
        payload = p;
        return b;
      },
      upsert: (p: Row, opts: { onConflict: string }) => {
        op = 'upsert';
        payload = p;
        conflictCols = opts.onConflict.split(',');
        return b;
      },
      maybeSingle: () => {
        const { data, error } = run();
        return Promise.resolve({ data: data?.[0] ?? null, error });
      },
      then: (resolve: (v: unknown) => unknown, reject?: (e: unknown) => unknown) => {
        const { data, error } = run();
        return Promise.resolve({ data, error }).then(resolve, reject);
      },
    };
    return b;
  }

  return { from: (table: string) => builder(table) };
}

const h = vi.hoisted(() => ({
  verifyWebhook: vi.fn(),
  getPayment: vi.fn(),
  issueInvoiceForPayment: vi.fn(),
}));

vi.mock('@/lib/billing/provider', () => ({
  getPaymentProvider: () => ({ name: 'razorpay', verifyWebhook: h.verifyWebhook, getPayment: h.getPayment }),
}));

vi.mock('@/lib/billing/invoices', () => ({
  issueInvoiceForPayment: h.issueInvoiceForPayment,
}));

let fakeState: FakeState;
vi.mock('@/lib/billing/admin-client', () => ({
  supabaseAdmin: () => makeFakeDb(fakeState),
}));

const { POST } = await import('./route');

function req(body: unknown, opts: { signature?: string; eventId?: string } = {}): Request {
  const headers: Record<string, string> = { 'x-razorpay-signature': opts.signature ?? 'sig' };
  if (opts.eventId) headers['x-razorpay-event-id'] = opts.eventId;
  return new Request('https://crm.example.com/api/webhooks/razorpay', {
    method: 'POST',
    headers,
    body: JSON.stringify(body),
  });
}

const PAYMENT_1 = { id: 'pay_test1', order_id: 'order_1', amount: 249900, currency: 'INR', status: 'captured', method: 'card' };

const SUBSCRIPTION_ACTIVATED = {
  entity: 'event',
  event: 'subscription.activated',
  created_at: 1700000000,
  payload: {
    subscription: { entity: { id: 'sub_test1', status: 'active', current_start: 1700000000, current_end: 1702592000 } },
    payment: { entity: PAYMENT_1 },
  },
};

// Razorpay fires subscription.charged for the SAME first payment that
// subscription.activated can also carry (pre-043 bug G1).
const SUBSCRIPTION_CHARGED_SAME_PAYMENT = {
  ...SUBSCRIPTION_ACTIVATED,
  event: 'subscription.charged',
  created_at: 1700000005,
};

function refundEvent(cumulativePaise: number, createdAt: number, refundId = 'rfnd_1') {
  return {
    entity: 'event',
    event: 'refund.processed',
    created_at: createdAt,
    payload: {
      refund: { entity: { id: refundId, payment_id: 'pay_test1', amount: 50000, currency: 'INR', status: 'processed' } },
      payment: {
        entity: {
          ...PAYMENT_1,
          amount_refunded: cumulativePaise,
          refund_status: cumulativePaise >= 249900 ? 'full' : 'partial',
        },
      },
    },
  };
}

const events = () => fakeState.tables.billing_webhook_events ?? [];
const payments = () => fakeState.tables.payments ?? [];
const audit = () => fakeState.tables.billing_audit_log ?? [];
const subscription = () => fakeState.tables.subscriptions.find((s) => s.provider_subscription_id === 'sub_test1');

beforeEach(() => {
  h.verifyWebhook.mockReset();
  h.getPayment.mockReset();
  h.issueInvoiceForPayment.mockReset();
  idSeq = 0;
  fakeState = {
    tables: {
      subscriptions: [
        {
          id: 'local-sub-1',
          account_id: 'acct-1',
          plan_id: 'plan-1',
          status: 'incomplete',
          provider: 'razorpay',
          provider_subscription_id: 'sub_test1',
        },
      ],
    },
    invoices: [],
    failNext: null,
  };
  // Behaves like issue_invoice(): one invoice per payment id, ever.
  h.issueInvoiceForPayment.mockImplementation(async (_db: unknown, _p: unknown, args: { paymentId: string }) => {
    const existing = fakeState.invoices.find((i) => i.payment_id === args.paymentId);
    if (existing) return { status: 'already_invoiced', invoice: existing };
    const invoice = { id: `inv-${fakeState.invoices.length + 1}`, payment_id: args.paymentId, invoice_number: 'WACRM/26-27/00001' };
    fakeState.invoices.push(invoice);
    return { status: 'issued', invoice };
  });
});

describe('POST /api/webhooks/razorpay', () => {
  // ---------------- pre-existing behaviour ----------------

  it('rejects a request with an invalid signature before touching the database', async () => {
    h.verifyWebhook.mockReturnValue(false);
    const res = await POST(req(SUBSCRIPTION_ACTIVATED));
    expect(res.status).toBe(401);
    expect(events()).toHaveLength(0);
    expect(payments()).toHaveLength(0);
  });

  it('activates the subscription and records exactly one payment + invoice on first delivery', async () => {
    h.verifyWebhook.mockReturnValue(true);
    const res = await POST(req(SUBSCRIPTION_ACTIVATED));
    expect(res.status).toBe(200);

    expect(subscription()?.status).toBe('active');
    expect(payments()).toHaveLength(1);
    expect(payments()[0]).toMatchObject({
      account_id: 'acct-1',
      provider_payment_id: 'pay_test1',
      amount: 2499, // paise → rupees
      status: 'captured',
    });
    expect(fakeState.invoices).toHaveLength(1);
    expect(h.issueInvoiceForPayment).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      { paymentId: payments()[0].id, source: 'webhook' },
    );
    expect(events()[0].processed_at).not.toBeNull();
  });

  it('is idempotent — replaying the identical event does not create duplicate payments/invoices', async () => {
    h.verifyWebhook.mockReturnValue(true);
    await POST(req(SUBSCRIPTION_ACTIVATED));
    const secondRes = await POST(req(SUBSCRIPTION_ACTIVATED)); // exact same payload → same derived event id

    expect(secondRes.status).toBe(200);
    expect(await secondRes.json()).toEqual({ status: 'already_processed' });
    expect(payments()).toHaveLength(1);
    expect(fakeState.invoices).toHaveLength(1);
    expect(h.issueInvoiceForPayment).toHaveBeenCalledTimes(1);
  });

  it('treats a DIFFERENT event (different created_at) as genuinely new, not a replay', async () => {
    h.verifyWebhook.mockReturnValue(true);
    await POST(req(SUBSCRIPTION_ACTIVATED));
    const renewal = {
      ...SUBSCRIPTION_ACTIVATED,
      event: 'subscription.charged',
      created_at: 1702600000,
      payload: {
        subscription: SUBSCRIPTION_ACTIVATED.payload.subscription,
        payment: { entity: { ...PAYMENT_1, id: 'pay_test2' } },
      },
    };
    await POST(req(renewal));
    expect(payments()).toHaveLength(2);
    expect(fakeState.invoices).toHaveLength(2);
  });

  it('ignores an unknown event type without erroring', async () => {
    h.verifyWebhook.mockReturnValue(true);
    const res = await POST(req({ entity: 'event', event: 'some.future.event', created_at: 1, payload: {} }));
    expect(res.status).toBe(200);
  });

  // ---------------- invoicing rules ----------------

  it('G1 regression: activated + charged carrying the same payment yield ONE payment and ONE invoice', async () => {
    h.verifyWebhook.mockReturnValue(true);
    await POST(req(SUBSCRIPTION_ACTIVATED));
    const res = await POST(req(SUBSCRIPTION_CHARGED_SAME_PAYMENT));

    expect(res.status).toBe(200);
    expect(events()).toHaveLength(2); // genuinely different events…
    expect(payments()).toHaveLength(1); // …same payment, upserted
    expect(fakeState.invoices).toHaveLength(1); // …invoiced once
  });

  it('does not invoice a payment that is only authorized (not captured)', async () => {
    h.verifyWebhook.mockReturnValue(true);
    const authorizedOnly = {
      ...SUBSCRIPTION_ACTIVATED,
      payload: { ...SUBSCRIPTION_ACTIVATED.payload, payment: { entity: { ...PAYMENT_1, status: 'authorized' } } },
    };
    const res = await POST(req(authorizedOnly));
    expect(res.status).toBe(200);
    expect(payments()[0].status).toBe('authorized');
    expect(h.issueInvoiceForPayment).not.toHaveBeenCalled();
  });

  it('acks and closes the event when invoicing is deferred (seller settings incomplete)', async () => {
    h.verifyWebhook.mockReturnValue(true);
    h.issueInvoiceForPayment.mockResolvedValueOnce({
      status: 'deferred',
      reason: 'seller_settings_incomplete',
      issues: [{ field: 'legal_name', message: 'Legal business name is required' }],
    });
    const res = await POST(req(SUBSCRIPTION_ACTIVATED));
    expect(res.status).toBe(200);
    expect(payments()).toHaveLength(1); // payment still recorded
    expect(events()[0].processed_at).not.toBeNull();
  });

  // ---------------- event id ----------------

  it('dedupes on the x-razorpay-event-id header when present', async () => {
    h.verifyWebhook.mockReturnValue(true);
    await POST(req(SUBSCRIPTION_ACTIVATED, { eventId: 'evt_abc123' }));
    // Same event id, different body timestamp → still the same event.
    const res = await POST(req({ ...SUBSCRIPTION_ACTIVATED, created_at: 1700009999 }, { eventId: 'evt_abc123' }));
    expect(await res.json()).toEqual({ status: 'already_processed' });
    expect(events()).toHaveLength(1);
    expect(events()[0].provider_event_id).toBe('evt:evt_abc123');
  });

  it('falls back to the derived key for a malformed event-id header', async () => {
    h.verifyWebhook.mockReturnValue(true);
    await POST(req(SUBSCRIPTION_ACTIVATED, { eventId: 'bad id with spaces' }));
    expect(events()[0].provider_event_id).toBe('subscription.activated:pay_test1:1700000000');
  });

  // ---------------- G3 retry ----------------

  it('G3: a transient invoicing failure returns 500, keeps the event open, and succeeds on redelivery', async () => {
    h.verifyWebhook.mockReturnValue(true);
    h.issueInvoiceForPayment.mockRejectedValueOnce(new Error('connection reset'));

    const first = await POST(req(SUBSCRIPTION_ACTIVATED));
    expect(first.status).toBe(500);
    expect(events()[0]).toMatchObject({ processed_at: null, last_error: 'connection reset', attempts: 1 });
    expect(fakeState.invoices).toHaveLength(0);

    const second = await POST(req(SUBSCRIPTION_ACTIVATED)); // Razorpay's retry
    expect(second.status).toBe(200);
    expect(events()[0].attempts).toBe(2);
    expect(events()[0].processed_at).not.toBeNull();
    expect(payments()).toHaveLength(1); // re-run was idempotent
    expect(fakeState.invoices).toHaveLength(1);
  });

  it('G3: a DB error while syncing the subscription is retried, not swallowed', async () => {
    h.verifyWebhook.mockReturnValue(true);
    fakeState.failNext = { table: 'subscriptions', op: 'update' };
    const first = await POST(req(SUBSCRIPTION_ACTIVATED));
    expect(first.status).toBe(500);
    expect(payments()).toHaveLength(0);

    const second = await POST(req(SUBSCRIPTION_ACTIVATED));
    expect(second.status).toBe(200);
    expect(subscription()?.status).toBe('active');
    expect(fakeState.invoices).toHaveLength(1);
  });

  it('G3: a DB error while recording the payment is retried', async () => {
    h.verifyWebhook.mockReturnValue(true);
    fakeState.failNext = { table: 'payments', op: 'upsert' };
    expect((await POST(req(SUBSCRIPTION_ACTIVATED))).status).toBe(500);
    expect((await POST(req(SUBSCRIPTION_ACTIVATED))).status).toBe(200);
    expect(payments()).toHaveLength(1);
    expect(fakeState.invoices).toHaveLength(1);
  });

  it('G3: gives up after 5 attempts with 200 so Razorpay never disables the webhook', async () => {
    h.verifyWebhook.mockReturnValue(true);
    h.issueInvoiceForPayment.mockRejectedValue(new Error('still broken'));

    const statuses: number[] = [];
    for (let i = 0; i < 5; i++) statuses.push((await POST(req(SUBSCRIPTION_ACTIVATED))).status);
    expect(statuses).toEqual([500, 500, 500, 500, 200]);
    expect(events()[0].processed_at).not.toBeNull();
    expect(events()[0].last_error).toMatch(/gave up after 5 attempts: still broken/);

    const sixth = await POST(req(SUBSCRIPTION_ACTIVATED));
    expect(await sixth.json()).toEqual({ status: 'already_processed' });
  });

  it('a claim DB failure (not a duplicate) still 500s so the provider retries', async () => {
    h.verifyWebhook.mockReturnValue(true);
    fakeState.failNext = { table: 'billing_webhook_events', op: 'insert' };
    const res = await POST(req(SUBSCRIPTION_ACTIVATED));
    expect(res.status).toBe(500);
    expect(payments()).toHaveLength(0);
  });

  // ---------------- refunds ----------------

  it('partial refund: records amount_refunded, keeps status captured, audits', async () => {
    h.verifyWebhook.mockReturnValue(true);
    await POST(req(SUBSCRIPTION_ACTIVATED));
    const res = await POST(req(refundEvent(50000, 1700100000)));

    expect(res.status).toBe(200);
    expect(payments()[0]).toMatchObject({ status: 'captured', amount_refunded: '500.00' });
    expect(audit()).toHaveLength(1);
    expect(audit()[0]).toMatchObject({ action: 'payment.partially_refunded', actor_type: 'webhook', account_id: 'acct-1' });
    // The issued invoice is never touched by a refund.
    expect(h.issueInvoiceForPayment).toHaveBeenCalledTimes(1);
  });

  it('full refund (cumulative) marks the payment refunded', async () => {
    h.verifyWebhook.mockReturnValue(true);
    await POST(req(SUBSCRIPTION_ACTIVATED));
    await POST(req(refundEvent(50000, 1700100000, 'rfnd_1')));
    await POST(req(refundEvent(249900, 1700200000, 'rfnd_2')));

    expect(payments()[0]).toMatchObject({ status: 'refunded', amount_refunded: '2499.00' });
    expect(audit().map((a) => a.action)).toEqual(['payment.partially_refunded', 'payment.refunded']);
  });

  it('refunds are idempotent and order-safe (replay / older event never lowers the total)', async () => {
    h.verifyWebhook.mockReturnValue(true);
    await POST(req(SUBSCRIPTION_ACTIVATED));
    await POST(req(refundEvent(100000, 1700200000, 'rfnd_2')));
    // Older, smaller running total delivered late (different event id).
    await POST(req(refundEvent(50000, 1700100000, 'rfnd_1')));

    expect(payments()[0]).toMatchObject({ status: 'captured', amount_refunded: '1000.00' });
    expect(audit()).toHaveLength(1);
  });

  it('refund without a payment entity reads the running total from Razorpay', async () => {
    h.verifyWebhook.mockReturnValue(true);
    await POST(req(SUBSCRIPTION_ACTIVATED));
    h.getPayment.mockResolvedValueOnce({ id: 'pay_test1', status: 'refunded', captured: true, amount: 249900, currency: 'INR', amountRefunded: 249900, method: 'card', createdAt: 1 });
    const evt = refundEvent(0, 1700300000);
    const res = await POST(req({ ...evt, payload: { refund: evt.payload.refund } }));

    expect(res.status).toBe(200);
    expect(h.getPayment).toHaveBeenCalledWith('pay_test1');
    expect(payments()[0].status).toBe('refunded');
  });

  it('refund for an untracked payment is acknowledged without changes', async () => {
    h.verifyWebhook.mockReturnValue(true);
    const res = await POST(req(refundEvent(50000, 1700100000)));
    expect(res.status).toBe(200);
    expect(payments()).toHaveLength(0);
    expect(audit()).toHaveLength(0);
  });

  it('refund.created / refund.failed move no money', async () => {
    h.verifyWebhook.mockReturnValue(true);
    await POST(req(SUBSCRIPTION_ACTIVATED));
    for (const event of ['refund.created', 'refund.failed']) {
      const res = await POST(req({ ...refundEvent(50000, 1700100000), event }));
      expect(res.status).toBe(200);
    }
    expect(payments()[0]).toMatchObject({ status: 'captured', amount_refunded: 0 });
  });
});
