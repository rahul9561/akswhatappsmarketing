// ============================================================
// Invoice service — the ONLY code path that creates new-style
// (043) invoices. Always called with the service-role client.
//
// Guarantees:
//   - Amounts and tax are computed HERE, server-side, from the
//     provider-verified captured amount (never from a request body or
//     a client). Manual invoices take only a GST-inclusive total from
//     a platform admin; the split is still computed here.
//   - Capture is verified with Razorpay (GET /payments/:id) before an
//     invoice is issued for a payment; amount and currency must match
//     the local payments row.
//   - Idempotent per payment: issue_invoice() (SQL) takes an advisory
//     lock on the payment id and returns the existing invoice if any —
//     legacy invoices included, so historical payments are never
//     re-invoiced. A partial unique index backs it up.
//   - Number allocation + insert + audit happen in one DB transaction.
//   - Missing seller settings DEFER issuance (reported, not thrown):
//     the payment stays recorded, and issuePendingInvoices() picks it
//     up once an operator completes /admin/billing/settings.
//
// Error contract: business outcomes are returned; infrastructure
// failures (DB, provider API) are THROWN so the webhook can retry.
// ============================================================

import type { SupabaseClient } from '@supabase/supabase-js';

import { isValidGstin, normalizeGstin } from './gstin';
import type { PaymentProvider } from './provider/types';
import { sellerSettingsIssues, toSellerSnapshot, type SellerSettingsIssue } from './seller-settings';
import {
  computeInvoiceTax,
  determineTaxTreatment,
  paiseToDecimal,
  toPaise,
  type TaxBreakdown,
} from './tax';
import type {
  BuyerSnapshot,
  Invoice,
  InvoiceLineItem,
  InvoiceSource,
  PlatformBillingSettings,
  SellerSnapshot,
} from './types';
import type { BillingActorType } from './audit';

export type IssueInvoiceResult =
  | { status: 'issued'; invoice: Invoice }
  | { status: 'already_invoiced'; invoice: Invoice }
  | { status: 'deferred'; reason: 'seller_settings_incomplete'; issues: SellerSettingsIssue[] }
  | {
      status: 'skipped';
      reason: 'payment_not_found' | 'not_captured' | 'amount_mismatch' | 'capture_unverifiable';
      detail?: string;
    };

export class InvoiceInputError extends Error {
  constructor(message: string, readonly issues?: SellerSettingsIssue[]) {
    super(message);
    this.name = 'InvoiceInputError';
  }
}

/** Upper bound for a single manual invoice (₹1 crore) — a typo guard. */
export const MAX_MANUAL_INVOICE_PAISE = 1_00_00_000_00;

// ------------------------------------------------------------
// Loading
// ------------------------------------------------------------

export async function loadSellerSettings(db: SupabaseClient): Promise<PlatformBillingSettings | null> {
  const { data, error } = await db.from('platform_billing_settings').select('*').eq('id', true).maybeSingle();
  if (error) throw new Error(`[invoices] seller settings load failed: ${error.message}`);
  return (data as PlatformBillingSettings | null) ?? null;
}

export async function loadBuyerSnapshot(db: SupabaseClient, accountId: string): Promise<BuyerSnapshot> {
  const [{ data: account, error: accErr }, { data: details, error: detErr }] = await Promise.all([
    db.from('accounts').select('id, name').eq('id', accountId).maybeSingle(),
    db
      .from('billing_details')
      .select('company_name, billing_email, billing_address, gstin, city, state, state_code, pincode, country')
      .eq('account_id', accountId)
      .maybeSingle(),
  ]);
  if (accErr) throw new Error(`[invoices] account load failed: ${accErr.message}`);
  if (detErr) throw new Error(`[invoices] billing details load failed: ${detErr.message}`);
  if (!account) throw new Error(`[invoices] account ${accountId} not found`);

  const t = (v: unknown) => (typeof v === 'string' && v.trim() ? v.trim() : null);
  const gstin = normalizeGstin(details?.gstin);
  return {
    account_id: accountId,
    name: t(details?.company_name) ?? account.name,
    email: t(details?.billing_email),
    address: t(details?.billing_address),
    city: t(details?.city),
    state: t(details?.state),
    state_code: t(details?.state_code),
    pincode: t(details?.pincode),
    country: (t(details?.country) ?? 'IN').toUpperCase(),
    // Only a VALID GSTIN is printed / used for place of supply. Free
    // text entered before validation existed is ignored, not trusted.
    gstin: gstin && isValidGstin(gstin) ? gstin : null,
  };
}

async function loadExistingInvoiceForPayment(db: SupabaseClient, paymentId: string): Promise<Invoice | null> {
  const { data, error } = await db
    .from('invoices')
    .select('*')
    .eq('payment_id', paymentId)
    .order('created_at', { ascending: true })
    .limit(1)
    .maybeSingle();
  if (error) throw new Error(`[invoices] existing invoice lookup failed: ${error.message}`);
  return (data as Invoice | null) ?? null;
}

async function describeSubscription(
  db: SupabaseClient,
  subscriptionId: string | null,
): Promise<{ description: string; periodStart: string | null; periodEnd: string | null }> {
  const fallback = { description: 'WhatsApp CRM subscription', periodStart: null, periodEnd: null };
  if (!subscriptionId) return fallback;

  const { data: sub, error } = await db
    .from('subscriptions')
    .select('plan_id, billing_cycle, current_period_start, current_period_end')
    .eq('id', subscriptionId)
    .maybeSingle();
  if (error) throw new Error(`[invoices] subscription load failed: ${error.message}`);
  if (!sub) return fallback;

  const { data: plan, error: planErr } = await db.from('plans').select('name').eq('id', sub.plan_id).maybeSingle();
  if (planErr) throw new Error(`[invoices] plan load failed: ${planErr.message}`);

  const cycle = sub.billing_cycle === 'yearly' ? 'Yearly' : 'Monthly';
  return {
    description: `${plan?.name ?? 'WhatsApp CRM'} plan — ${cycle} subscription`,
    periodStart: sub.current_period_start ?? null,
    periodEnd: sub.current_period_end ?? null,
  };
}

// ------------------------------------------------------------
// Pure assembly (exported for tests)
// ------------------------------------------------------------

/** One line carrying the invoice's whole value. Its gross / discount /
 *  amount equal the invoice header's — the DB constraint
 *  invoices_gst_consistency sums line items and enforces exactly that. */
export function buildLineItem(args: {
  description: string;
  sacCode: string | null;
  tax: Pick<TaxBreakdown, 'grossPaise' | 'discountPaise' | 'taxablePaise'>;
  periodStart?: string | null;
  periodEnd?: string | null;
}): InvoiceLineItem {
  const gross = paiseToDecimal(args.tax.grossPaise);
  return {
    description: args.description,
    sac_code: args.sacCode,
    quantity: 1,
    unit_price: gross,
    gross_amount: gross,
    discount_amount: paiseToDecimal(args.tax.discountPaise),
    amount: paiseToDecimal(args.tax.taxablePaise),
    period_start: args.periodStart ?? null,
    period_end: args.periodEnd ?? null,
  };
}

/** Map a computed breakdown + snapshots onto issue_invoice()'s args. */
export function toIssueInvoiceArgs(args: {
  accountId: string;
  subscriptionId: string | null;
  paymentId: string | null;
  currency: string;
  status: 'issued' | 'paid';
  tax: TaxBreakdown;
  seller: SellerSnapshot;
  buyer: BuyerSnapshot;
  lineItems: InvoiceLineItem[];
  source: InvoiceSource;
  createdBy: string | null;
  notes: string | null;
  actorType: BillingActorType;
  auditReason: string | null;
}): Record<string, unknown> {
  const { tax } = args;
  return {
    p_account_id: args.accountId,
    p_subscription_id: args.subscriptionId,
    p_payment_id: args.paymentId,
    p_currency: args.currency,
    p_status: args.status,
    p_tax_treatment: tax.treatment,
    p_place_of_supply_state_code: tax.placeOfSupplyStateCode,
    p_gst_rate: tax.gstRate,
    p_taxable_amount: paiseToDecimal(tax.taxablePaise),
    p_cgst_rate: tax.cgstRate,
    p_cgst_amount: paiseToDecimal(tax.cgstPaise),
    p_sgst_rate: tax.sgstRate,
    p_sgst_amount: paiseToDecimal(tax.sgstPaise),
    p_igst_rate: tax.igstRate,
    p_igst_amount: paiseToDecimal(tax.igstPaise),
    p_total: paiseToDecimal(tax.totalPaise),
    p_seller_snapshot: args.seller,
    p_buyer_snapshot: args.buyer,
    p_line_items: args.lineItems,
    p_source: args.source,
    p_created_by: args.createdBy,
    p_notes: args.notes,
    p_actor_type: args.actorType,
    p_audit_reason: args.auditReason,
    p_gross_amount: paiseToDecimal(tax.grossPaise),
    p_discount_amount: paiseToDecimal(tax.discountPaise),
  };
}

async function callIssueInvoice(
  db: SupabaseClient,
  rpcArgs: Record<string, unknown>,
): Promise<{ created: boolean; invoice: Invoice }> {
  const { data, error } = await db.rpc('issue_invoice', rpcArgs);
  if (error) throw new Error(`[invoices] issue_invoice failed: ${error.message}`);
  const result = data as { created?: boolean; invoice?: Invoice } | null;
  if (!result?.invoice) throw new Error('[invoices] issue_invoice returned no invoice');
  return { created: !!result.created, invoice: result.invoice };
}

// ------------------------------------------------------------
// Automatic issuance (webhook / backfill)
// ------------------------------------------------------------

export async function issueInvoiceForPayment(
  db: SupabaseClient,
  provider: Pick<PaymentProvider, 'getPayment'>,
  args: { paymentId: string; source: 'webhook' | 'backfill'; actorType?: BillingActorType; actorUserId?: string | null },
): Promise<IssueInvoiceResult> {
  const { data: payment, error } = await db
    .from('payments')
    .select('id, account_id, subscription_id, provider_payment_id, amount, currency, status')
    .eq('id', args.paymentId)
    .maybeSingle();
  if (error) throw new Error(`[invoices] payment load failed: ${error.message}`);
  if (!payment || !payment.provider_payment_id) {
    return { status: 'skipped', reason: 'payment_not_found' };
  }

  // Cheap idempotency short-circuit before calling the provider API.
  // issue_invoice() re-checks under a lock, so this is an optimisation,
  // not the guarantee.
  const existing = await loadExistingInvoiceForPayment(db, payment.id);
  if (existing) return { status: 'already_invoiced', invoice: existing };

  if (!provider.getPayment) {
    return {
      status: 'skipped',
      reason: 'capture_unverifiable',
      detail: 'payment provider cannot fetch payments',
    };
  }

  // Throws on API/network failure → webhook retries.
  const remote = await provider.getPayment(payment.provider_payment_id);
  if (!remote.captured) {
    return { status: 'skipped', reason: 'not_captured', detail: `provider status ${remote.status}` };
  }
  const localPaise = toPaise(String(payment.amount));
  if (remote.amount !== localPaise || remote.currency !== payment.currency) {
    return {
      status: 'skipped',
      reason: 'amount_mismatch',
      detail: `provider ${remote.amount} ${remote.currency} vs local ${localPaise} ${payment.currency}`,
    };
  }

  const settings = await loadSellerSettings(db);
  const issues = sellerSettingsIssues(settings);
  if (issues.length > 0) {
    return { status: 'deferred', reason: 'seller_settings_incomplete', issues };
  }
  const seller = toSellerSnapshot(settings!);
  const buyer = await loadBuyerSnapshot(db, payment.account_id);

  const { treatment, placeOfSupplyStateCode } = determineTaxTreatment({
    seller: {
      gstRegistered: seller.gst_registered,
      stateCode: seller.state_code,
      gstRate: Number(settings!.gst_rate),
      lutArn: seller.lut_arn,
    },
    buyer: { gstin: buyer.gstin, stateCode: buyer.state_code, country: buyer.country },
  });
  const tax = computeInvoiceTax({
    totalPaise: remote.amount, // provider-verified, == local payment amount
    // No coupon feature yet: gross == captured, discount 0. A future
    // coupon/offer flow passes the plan list price as grossTotalPaise.
    treatment,
    placeOfSupplyStateCode,
    gstRatePercent: Number(settings!.gst_rate),
  });

  const sub = await describeSubscription(db, payment.subscription_id);
  const result = await callIssueInvoice(
    db,
    toIssueInvoiceArgs({
      accountId: payment.account_id,
      subscriptionId: payment.subscription_id,
      paymentId: payment.id,
      currency: payment.currency,
      status: 'paid',
      tax,
      seller,
      buyer,
      lineItems: [
        buildLineItem({
          description: sub.description,
          sacCode: seller.sac_code,
          tax,
          periodStart: sub.periodStart,
          periodEnd: sub.periodEnd,
        }),
      ],
      source: args.source,
      createdBy: args.actorUserId ?? null,
      notes: null,
      actorType: args.actorType ?? (args.source === 'webhook' ? 'webhook' : 'system'),
      auditReason: null,
    }),
  );

  return result.created
    ? { status: 'issued', invoice: result.invoice }
    : { status: 'already_invoiced', invoice: result.invoice };
}

/**
 * Issue invoices for captured payments that have none — e.g. payments
 * captured while seller settings were incomplete. Idempotent; safe to
 * run repeatedly. Sequential on purpose (numbers follow payment order).
 */
export async function issuePendingInvoices(
  db: SupabaseClient,
  provider: Pick<PaymentProvider, 'getPayment'>,
  args: { actorUserId: string | null; limit?: number },
): Promise<{ attempted: number; results: { paymentId: string; result: IssueInvoiceResult }[] }> {
  const limit = Math.min(Math.max(args.limit ?? 50, 1), 200);

  // Page through captured payments oldest-first in chunks of 100 (keeps
  // each `.in(...)` URL short) until `limit` uninvoiced ones are found.
  const CHUNK = 100;
  const pending: string[] = [];
  for (let offset = 0; pending.length < limit && offset < 10_000; offset += CHUNK) {
    const { data: captured, error } = await db
      .from('payments')
      .select('id')
      .eq('status', 'captured')
      .order('created_at', { ascending: true })
      .range(offset, offset + CHUNK - 1);
    if (error) throw new Error(`[invoices] captured payments load failed: ${error.message}`);
    const ids = (captured ?? []).map((p: { id: string }) => p.id);
    if (ids.length === 0) break;

    const { data: invoiced, error: invErr } = await db.from('invoices').select('payment_id').in('payment_id', ids);
    if (invErr) throw new Error(`[invoices] invoiced payments load failed: ${invErr.message}`);
    const done = new Set((invoiced ?? []).map((r: { payment_id: string | null }) => r.payment_id));
    for (const id of ids) {
      if (!done.has(id) && pending.length < limit) pending.push(id);
    }
    if (ids.length < CHUNK) break;
  }
  if (pending.length === 0) return { attempted: 0, results: [] };

  const results: { paymentId: string; result: IssueInvoiceResult }[] = [];
  for (const paymentId of pending) {
    const result = await issueInvoiceForPayment(db, provider, {
      paymentId,
      source: 'backfill',
      actorType: args.actorUserId ? 'platform_admin' : 'system',
      actorUserId: args.actorUserId,
    });
    results.push({ paymentId, result });
    // Settings incomplete applies to every payment — stop early.
    if (result.status === 'deferred') break;
  }
  return { attempted: results.length, results };
}

// ------------------------------------------------------------
// Manual invoices (platform admin)
// ------------------------------------------------------------

export async function createManualInvoice(
  db: SupabaseClient,
  args: {
    accountId: string;
    description: string;
    /** GST-inclusive total, paise. The only amount an admin supplies. */
    totalPaise: number;
    status: 'issued' | 'paid';
    exportUnderLut: boolean;
    notes: string | null;
    reason: string;
    actorUserId: string;
  },
): Promise<Invoice> {
  const description = args.description.trim();
  if (!description || description.length > 300) {
    throw new InvoiceInputError('Description is required (max 300 characters)');
  }
  if (!Number.isSafeInteger(args.totalPaise) || args.totalPaise <= 0 || args.totalPaise > MAX_MANUAL_INVOICE_PAISE) {
    throw new InvoiceInputError('Total must be a positive amount up to ₹1,00,00,000');
  }
  const reason = args.reason.trim();
  if (!reason) throw new InvoiceInputError('A reason is required for a manual invoice (audit trail)');

  const settings = await loadSellerSettings(db);
  const issues = sellerSettingsIssues(settings);
  if (issues.length > 0) {
    throw new InvoiceInputError('Seller billing settings are incomplete', issues);
  }
  const seller = toSellerSnapshot(settings!);
  const buyer = await loadBuyerSnapshot(db, args.accountId);

  let classification;
  try {
    classification = determineTaxTreatment({
      seller: {
        gstRegistered: seller.gst_registered,
        stateCode: seller.state_code,
        gstRate: Number(settings!.gst_rate),
        lutArn: seller.lut_arn,
      },
      buyer: { gstin: buyer.gstin, stateCode: buyer.state_code, country: buyer.country },
      requested: args.exportUnderLut ? 'export_lut' : null,
    });
  } catch (err) {
    throw new InvoiceInputError(err instanceof Error ? err.message : 'Invalid tax configuration');
  }

  const tax = computeInvoiceTax({
    totalPaise: args.totalPaise,
    treatment: classification.treatment,
    placeOfSupplyStateCode: classification.placeOfSupplyStateCode,
    gstRatePercent: Number(settings!.gst_rate),
  });

  const { invoice } = await callIssueInvoice(
    db,
    toIssueInvoiceArgs({
      accountId: args.accountId,
      subscriptionId: null,
      paymentId: null,
      currency: 'INR',
      status: args.status,
      tax,
      seller,
      buyer,
      lineItems: [buildLineItem({ description, sacCode: seller.sac_code, tax })],
      source: 'manual',
      createdBy: args.actorUserId,
      notes: args.notes?.trim() || null,
      actorType: 'platform_admin',
      auditReason: reason,
    }),
  );
  return invoice;
}

export async function voidInvoice(
  db: SupabaseClient,
  args: { invoiceId: string; reason: string; actorUserId: string },
): Promise<Invoice> {
  const reason = args.reason.trim();
  if (!reason) throw new InvoiceInputError('A reason is required to void an invoice');
  const { data, error } = await db.rpc('void_invoice', {
    p_invoice_id: args.invoiceId,
    p_reason: reason,
    p_actor_user_id: args.actorUserId,
  });
  if (error) {
    // P0001 = the immutability trigger / validation (e.g. already void).
    if (error.code === 'P0001' || error.code === 'P0002') throw new InvoiceInputError(error.message);
    throw new Error(`[invoices] void_invoice failed: ${error.message}`);
  }
  return data as Invoice;
}
