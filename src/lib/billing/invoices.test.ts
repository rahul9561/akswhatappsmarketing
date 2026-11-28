import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { SupabaseClient } from '@supabase/supabase-js';

import {
  createManualInvoice,
  InvoiceInputError,
  issueInvoiceForPayment,
  issuePendingInvoices,
  voidInvoice,
} from './invoices';
import { sellerSettingsIssues } from './seller-settings';
import type { ProviderPayment } from './provider/types';
import type { PlatformBillingSettings } from './types';

// ------------------------------------------------------------
// Minimal chainable Supabase fake: in-memory tables + an rpc() spy.
// issue_invoice() is simulated as idempotent-per-payment; its real
// SQL behaviour (locking, numbering, CHECKs) is covered by
// supabase/tests/billing_invoices/run.sh against real Postgres.
// ------------------------------------------------------------
type Row = Record<string, unknown>;

function fakeDb(tables: Record<string, Row[]>) {
  const rpc = vi.fn(async (name: string, args: Row) => {
    if (name === 'issue_invoice') {
      const existing = (tables.invoices ??= []).find((i) => args.p_payment_id && i.payment_id === args.p_payment_id);
      if (existing) return { data: { created: false, invoice: existing }, error: null };
      const invoice = { id: `inv-${tables.invoices.length + 1}`, invoice_number: 'WACRM/26-27/00001', payment_id: args.p_payment_id, ...args };
      tables.invoices.push(invoice);
      return { data: { created: true, invoice }, error: null };
    }
    if (name === 'void_invoice') return { data: { id: args.p_invoice_id, status: 'void' }, error: null };
    throw new Error(`unexpected rpc ${name}`);
  });

  function from(table: string) {
    const filters: [string, string, unknown][] = [];
    let range: [number, number] | null = null;
    const exec = () => {
      let rows = (tables[table] ?? []).filter((r) =>
        filters.every(([op, c, v]) => (op === 'eq' ? r[c] === v : (v as unknown[]).includes(r[c]))),
      );
      if (range) rows = rows.slice(range[0], range[1] + 1);
      return rows;
    };
    const b = {
      select: () => b,
      order: () => b,
      limit: () => b,
      eq: (c: string, v: unknown) => (filters.push(['eq', c, v]), b),
      in: (c: string, v: unknown[]) => (filters.push(['in', c, v]), b),
      range: (a: number, z: number) => ((range = [a, z]), b),
      maybeSingle: () => Promise.resolve({ data: exec()[0] ?? null, error: null }),
      then: (res: (v: unknown) => unknown) => Promise.resolve({ data: exec(), error: null }).then(res),
    };
    return b;
  }
  return { db: { from, rpc } as unknown as SupabaseClient, rpc };
}

const SELLER_MH: PlatformBillingSettings = {
  legal_name: 'Example Platform Pvt Ltd',
  trade_name: 'WACRM',
  gst_registered: true,
  gstin: '27AAPFU0939F1ZV',
  pan: 'AAPFU0939F',
  address_line1: '1 Example Road',
  address_line2: null,
  city: 'Mumbai',
  state: 'Maharashtra',
  state_code: '27',
  pincode: '400001',
  country: 'IN',
  email: 'billing@example.com',
  phone: null,
  sac_code: '998315',
  gst_rate: 18,
  invoice_prefix: 'WACRM',
  lut_arn: null,
  invoice_footer: null,
};

function baseTables(overrides: { settings?: PlatformBillingSettings | null; details?: Row | null } = {}) {
  const settings = overrides.settings === undefined ? SELLER_MH : overrides.settings;
  return {
    payments: [
      {
        id: 'p1',
        account_id: 'acct-1',
        subscription_id: 'sub-1',
        provider_payment_id: 'pay_1',
        amount: 2499,
        currency: 'INR',
        status: 'captured',
        created_at: '2026-11-01T00:00:00Z',
      },
    ],
    invoices: [] as Row[],
    platform_billing_settings: settings ? [{ id: true, ...settings }] : [],
    accounts: [{ id: 'acct-1', name: 'Acme Workspace' }],
    billing_details:
      overrides.details === null
        ? []
        : [{ account_id: 'acct-1', company_name: 'Acme Pvt Ltd', billing_email: 'ap@acme.test', country: 'IN', ...(overrides.details ?? {}) }],
    subscriptions: [{ id: 'sub-1', plan_id: 'plan-b', billing_cycle: 'monthly', current_period_start: '2026-11-01T00:00:00Z', current_period_end: '2026-12-01T00:00:00Z' }],
    plans: [{ id: 'plan-b', name: 'Business' }],
  } as Record<string, Row[]>;
}

const captured = (over: Partial<ProviderPayment> = {}): ProviderPayment => ({
  id: 'pay_1',
  status: 'captured',
  captured: true,
  amount: 249900,
  currency: 'INR',
  amountRefunded: 0,
  method: 'upi',
  createdAt: 1,
  ...over,
});

let getPayment: ReturnType<typeof vi.fn>;
beforeEach(() => {
  getPayment = vi.fn(async () => captured());
});

describe('issueInvoiceForPayment', () => {
  it('intra-state GST: verifies capture, splits ₹2,499 into taxable + CGST + SGST', async () => {
    const { db, rpc } = fakeDb(baseTables({ details: { state_code: '27', state: 'Maharashtra' } }));
    const r = await issueInvoiceForPayment(db, { getPayment }, { paymentId: 'p1', source: 'webhook' });

    expect(r.status).toBe('issued');
    expect(getPayment).toHaveBeenCalledWith('pay_1');
    const args = rpc.mock.calls[0][1];
    expect(args).toMatchObject({
      p_account_id: 'acct-1',
      p_payment_id: 'p1',
      p_status: 'paid',
      p_tax_treatment: 'gst_intra_state',
      p_place_of_supply_state_code: '27',
      p_taxable_amount: '2117.80',
      p_cgst_rate: 9,
      p_cgst_amount: '190.60',
      p_sgst_rate: 9,
      p_sgst_amount: '190.60',
      p_igst_amount: '0.00',
      p_total: '2499.00',
      p_source: 'webhook',
      p_actor_type: 'webhook',
      // No coupons: gross == taxable, discount 0.
      p_gross_amount: '2117.80',
      p_discount_amount: '0.00',
    });
    expect(args.p_seller_snapshot).toMatchObject({ legal_name: 'Example Platform Pvt Ltd', gstin: '27AAPFU0939F1ZV', sac_code: '998315' });
    expect(args.p_buyer_snapshot).toMatchObject({ name: 'Acme Pvt Ltd', email: 'ap@acme.test', state_code: '27' });
    expect(args.p_line_items).toEqual([
      expect.objectContaining({
        description: 'Business plan — Monthly subscription',
        unit_price: '2117.80',
        gross_amount: '2117.80',
        discount_amount: '0.00',
        amount: '2117.80',
        sac_code: '998315',
        quantity: 1,
      }),
    ]);
  });

  it('inter-state GST when the buyer GSTIN is from another state', async () => {
    const { db, rpc } = fakeDb(baseTables({ details: { gstin: '29AAGCB7383J1Z4', state_code: '27' } }));
    await issueInvoiceForPayment(db, { getPayment }, { paymentId: 'p1', source: 'webhook' });
    expect(rpc.mock.calls[0][1]).toMatchObject({
      p_tax_treatment: 'gst_inter_state',
      p_place_of_supply_state_code: '29',
      p_igst_rate: 18,
      p_igst_amount: '381.20',
      p_cgst_amount: '0.00',
      p_sgst_amount: '0.00',
    });
    expect((rpc.mock.calls[0][1].p_buyer_snapshot as Row).gstin).toBe('29AAGCB7383J1Z4');
  });

  it('ignores an invalid free-text GSTIN on the buyer (never printed, never used)', async () => {
    const { db, rpc } = fakeDb(baseTables({ details: { gstin: 'not-a-gstin', state_code: '33' } }));
    await issueInvoiceForPayment(db, { getPayment }, { paymentId: 'p1', source: 'webhook' });
    const args = rpc.mock.calls[0][1];
    expect((args.p_buyer_snapshot as Row).gstin).toBeNull();
    expect(args.p_place_of_supply_state_code).toBe('33');
  });

  it('non-GST: unregistered seller charges no GST; total is the invoice value', async () => {
    const { db, rpc } = fakeDb(baseTables({ settings: { ...SELLER_MH, gst_registered: false, gstin: null, sac_code: null } }));
    await issueInvoiceForPayment(db, { getPayment }, { paymentId: 'p1', source: 'webhook' });
    expect(rpc.mock.calls[0][1]).toMatchObject({
      p_tax_treatment: 'non_gst',
      p_gst_rate: null,
      p_taxable_amount: '2499.00',
      p_cgst_amount: '0.00',
      p_sgst_amount: '0.00',
      p_igst_amount: '0.00',
      p_total: '2499.00',
    });
    expect((rpc.mock.calls[0][1].p_seller_snapshot as Row).gstin).toBeNull();
  });

  it('defers (does not throw, does not invoice) when seller settings are missing, listing exact fields', async () => {
    const { db, rpc } = fakeDb(baseTables({ settings: null }));
    const r = await issueInvoiceForPayment(db, { getPayment }, { paymentId: 'p1', source: 'webhook' });
    expect(r.status).toBe('deferred');
    if (r.status !== 'deferred') return;
    expect(r.issues.map((i) => i.field)).toEqual(['legal_name', 'address_line1', 'city', 'state', 'pincode', 'state_code']);
    expect(rpc).not.toHaveBeenCalled();
  });

  it('skips when Razorpay says the payment is not captured', async () => {
    getPayment.mockResolvedValueOnce(captured({ captured: false, status: 'authorized' }));
    const { db, rpc } = fakeDb(baseTables());
    const r = await issueInvoiceForPayment(db, { getPayment }, { paymentId: 'p1', source: 'webhook' });
    expect(r).toMatchObject({ status: 'skipped', reason: 'not_captured' });
    expect(rpc).not.toHaveBeenCalled();
  });

  it('skips when the provider amount or currency differs from the local payment', async () => {
    for (const over of [{ amount: 249901 }, { currency: 'USD' }]) {
      getPayment.mockResolvedValueOnce(captured(over));
      const { db, rpc } = fakeDb(baseTables());
      const r = await issueInvoiceForPayment(db, { getPayment }, { paymentId: 'p1', source: 'webhook' });
      expect(r).toMatchObject({ status: 'skipped', reason: 'amount_mismatch' });
      expect(rpc).not.toHaveBeenCalled();
    }
  });

  it('propagates a provider API failure (so the webhook retries)', async () => {
    getPayment.mockRejectedValueOnce(new Error('Razorpay API error (503)'));
    const { db } = fakeDb(baseTables());
    await expect(issueInvoiceForPayment(db, { getPayment }, { paymentId: 'p1', source: 'webhook' })).rejects.toThrow(/503/);
  });

  it('refuses without capture verification capability', async () => {
    const { db, rpc } = fakeDb(baseTables());
    const r = await issueInvoiceForPayment(db, {}, { paymentId: 'p1', source: 'webhook' });
    expect(r).toMatchObject({ status: 'skipped', reason: 'capture_unverifiable' });
    expect(rpc).not.toHaveBeenCalled();
  });

  it('is idempotent: an already-invoiced payment (legacy included) short-circuits before the provider call', async () => {
    const tables = baseTables();
    tables.invoices.push({ id: 'legacy-1', payment_id: 'p1', invoice_number: 'INV-202601-ABCD1234', created_at: '2026-01-01' });
    const { db, rpc } = fakeDb(tables);
    const r = await issueInvoiceForPayment(db, { getPayment }, { paymentId: 'p1', source: 'webhook' });
    expect(r.status).toBe('already_invoiced');
    expect(getPayment).not.toHaveBeenCalled();
    expect(rpc).not.toHaveBeenCalled();
  });

  it('second call for the same payment returns the first invoice', async () => {
    const { db } = fakeDb(baseTables());
    const a = await issueInvoiceForPayment(db, { getPayment }, { paymentId: 'p1', source: 'webhook' });
    const b = await issueInvoiceForPayment(db, { getPayment }, { paymentId: 'p1', source: 'backfill' });
    expect(a.status).toBe('issued');
    expect(b.status).toBe('already_invoiced');
  });
});

describe('issuePendingInvoices', () => {
  it('invoices only captured payments without an invoice', async () => {
    const tables = baseTables();
    tables.payments.push(
      { id: 'p2', account_id: 'acct-1', subscription_id: null, provider_payment_id: 'pay_2', amount: 999, currency: 'INR', status: 'captured' },
      { id: 'p3', account_id: 'acct-1', subscription_id: null, provider_payment_id: 'pay_3', amount: 999, currency: 'INR', status: 'failed' },
    );
    tables.invoices.push({ id: 'old', payment_id: 'p1' });
    getPayment.mockResolvedValue(captured({ id: 'pay_2', amount: 99900 }));
    const { db, rpc } = fakeDb(tables);

    const out = await issuePendingInvoices(db, { getPayment }, { actorUserId: 'admin-1' });
    expect(out.results.map((r) => [r.paymentId, r.result.status])).toEqual([['p2', 'issued']]);
    expect(rpc.mock.calls[0][1]).toMatchObject({ p_source: 'backfill', p_actor_type: 'platform_admin', p_created_by: 'admin-1' });
  });
});

describe('createManualInvoice', () => {
  const base = {
    accountId: 'acct-1',
    description: 'Onboarding & setup services',
    totalPaise: 1180000,
    status: 'issued' as const,
    exportUnderLut: false,
    notes: null,
    reason: 'Offline bank transfer, ref UTR123',
    actorUserId: 'admin-1',
  };

  it('computes tax server-side from the inclusive total and audits with the reason', async () => {
    const { db, rpc } = fakeDb(baseTables());
    await createManualInvoice(db, base);
    expect(rpc.mock.calls[0][1]).toMatchObject({
      p_payment_id: null,
      p_source: 'manual',
      p_status: 'issued',
      p_taxable_amount: '10000.00',
      p_cgst_amount: '900.00',
      p_sgst_amount: '900.00',
      p_total: '11800.00',
      p_gross_amount: '10000.00',
      p_discount_amount: '0.00',
      p_actor_type: 'platform_admin',
      p_created_by: 'admin-1',
      p_audit_reason: 'Offline bank transfer, ref UTR123',
    });
  });

  it('rejects bad input', async () => {
    const { db } = fakeDb(baseTables());
    await expect(createManualInvoice(db, { ...base, totalPaise: 0 })).rejects.toBeInstanceOf(InvoiceInputError);
    await expect(createManualInvoice(db, { ...base, totalPaise: 10.5 })).rejects.toBeInstanceOf(InvoiceInputError);
    await expect(createManualInvoice(db, { ...base, totalPaise: 1e12 })).rejects.toBeInstanceOf(InvoiceInputError);
    await expect(createManualInvoice(db, { ...base, description: '  ' })).rejects.toBeInstanceOf(InvoiceInputError);
    await expect(createManualInvoice(db, { ...base, reason: '' })).rejects.toThrow(/reason/);
  });

  it('refuses when seller settings are incomplete, returning the issues', async () => {
    const { db } = fakeDb(baseTables({ settings: null }));
    const err = await createManualInvoice(db, base).catch((e) => e);
    expect(err).toBeInstanceOf(InvoiceInputError);
    expect((err as InvoiceInputError).issues?.length).toBeGreaterThan(0);
  });

  it('export under LUT only for a foreign buyer with an LUT ARN configured', async () => {
    const domestic = fakeDb(baseTables({ settings: { ...SELLER_MH, lut_arn: 'AD2711230000000' } }));
    await expect(createManualInvoice(domestic.db, { ...base, exportUnderLut: true })).rejects.toThrow(/outside India/);

    const noLut = fakeDb(baseTables({ details: { country: 'US' } }));
    await expect(createManualInvoice(noLut.db, { ...base, exportUnderLut: true })).rejects.toThrow(/LUT ARN/);

    const ok = fakeDb(baseTables({ settings: { ...SELLER_MH, lut_arn: 'AD2711230000000' }, details: { country: 'US' } }));
    await createManualInvoice(ok.db, { ...base, exportUnderLut: true });
    expect(ok.rpc.mock.calls[0][1]).toMatchObject({
      p_tax_treatment: 'export_lut',
      p_place_of_supply_state_code: '96',
      p_taxable_amount: '11800.00',
      p_igst_amount: '0.00',
      p_total: '11800.00',
    });
  });
});

describe('voidInvoice', () => {
  it('requires a reason', async () => {
    const { db, rpc } = fakeDb(baseTables());
    await expect(voidInvoice(db, { invoiceId: 'i1', reason: ' ', actorUserId: 'a' })).rejects.toBeInstanceOf(InvoiceInputError);
    expect(rpc).not.toHaveBeenCalled();
    await voidInvoice(db, { invoiceId: 'i1', reason: 'Wrong buyer', actorUserId: 'a' });
    expect(rpc).toHaveBeenCalledWith('void_invoice', { p_invoice_id: 'i1', p_reason: 'Wrong buyer', p_actor_user_id: 'a' });
  });
});

describe('sellerSettingsIssues', () => {
  it('a complete registered seller has no issues', () => {
    expect(sellerSettingsIssues(SELLER_MH)).toEqual([]);
  });

  it('registered seller needs a valid GSTIN matching the state, and a SAC code', () => {
    const fields = (s: PlatformBillingSettings) => sellerSettingsIssues(s).map((i) => i.field);
    expect(fields({ ...SELLER_MH, gstin: null })).toContain('gstin');
    expect(fields({ ...SELLER_MH, gstin: '27AAPFU0939F1ZA' })).toContain('gstin');
    expect(fields({ ...SELLER_MH, state_code: '29' })).toContain('state_code');
    expect(fields({ ...SELLER_MH, sac_code: '' })).toContain('sac_code');
  });

  it('unregistered seller does not need GSTIN or SAC', () => {
    expect(sellerSettingsIssues({ ...SELLER_MH, gst_registered: false, gstin: null, sac_code: null })).toEqual([]);
  });
});
