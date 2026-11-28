// ============================================================
// Shared SaaS-billing types. Mirrors the shape of the `plans` /
// `subscriptions` / `payments` / `invoices` tables from migration
// 040_saas_billing.sql — keep in sync if the schema changes.
// ============================================================

export type SubscriptionStatus =
  | 'trialing'
  | 'active'
  | 'past_due'
  | 'paused'
  | 'canceled'
  | 'expired'
  | 'incomplete';

export type BillingCycle = 'monthly' | 'yearly';

export type PaymentStatus =
  | 'created'
  | 'authorized'
  | 'captured'
  | 'failed'
  | 'refunded';

export type InvoiceStatus = 'draft' | 'issued' | 'paid' | 'void' | 'uncollectible';

import type { TaxTreatment } from './tax';
export type { TaxTreatment };

/**
 * The entitlement keys every plan's `limits` JSONB may carry. Missing
 * key or -1 means unlimited. This is the single source of truth for
 * "what can a plan restrict" — add a key here, read it in
 * entitlements.ts, and it's usable everywhere.
 */
export interface PlanLimits {
  max_team_members?: number;
  max_whatsapp_numbers?: number;
  max_contacts?: number;
  max_conversations_per_month?: number;
  max_broadcasts_per_month?: number;
  max_automation_runs_per_month?: number;
  ai_replies_per_month?: number;
  api_requests_per_month?: number;
}

export type PlanLimitKey = keyof PlanLimits;

export interface Plan {
  id: string;
  slug: string;
  name: string;
  description: string | null;
  price_monthly: number;
  price_yearly: number;
  currency: string;
  features: string[];
  limits: PlanLimits;
  provider_plan_id_monthly: string | null;
  provider_plan_id_yearly: string | null;
  is_active: boolean;
  is_public: boolean;
  /** Shows a "Most popular" badge on /pricing. Editorial — at most one
   *  plan should be flagged, not DB-enforced. */
  is_popular: boolean;
  /** Free-trial length (days) for a company's first-ever subscription
   *  to this plan. 0 = no trial. */
  trial_days: number;
  sort_order: number;
  created_at: string;
  updated_at: string;
}

export interface Subscription {
  id: string;
  account_id: string;
  plan_id: string;
  status: SubscriptionStatus;
  billing_cycle: BillingCycle;
  provider: string;
  provider_customer_id: string | null;
  provider_subscription_id: string | null;
  current_period_start: string | null;
  current_period_end: string | null;
  trial_ends_at: string | null;
  cancel_at_period_end: boolean;
  canceled_at: string | null;
  created_at: string;
  updated_at: string;
}

export interface Payment {
  id: string;
  account_id: string;
  subscription_id: string | null;
  provider: string;
  provider_payment_id: string | null;
  provider_order_id: string | null;
  amount: number;
  currency: string;
  status: PaymentStatus;
  method: string | null;
  paid_at: string | null;
  metadata: Record<string, unknown>;
  created_at: string;
  /** 043. Rupees. > 0 while status is still 'captured' = partially refunded. */
  amount_refunded: number;
  refunded_at: string | null;
}

/** UI-facing payment status — derived, never stored. */
export type PaymentDisplayStatus = 'paid' | 'pending' | 'failed' | 'refunded' | 'partially_refunded';

export function paymentDisplayStatus(
  p: Pick<Payment, 'status'> & { amount_refunded?: number | string | null },
): PaymentDisplayStatus {
  switch (p.status) {
    case 'captured':
      return Number(p.amount_refunded ?? 0) > 0 ? 'partially_refunded' : 'paid';
    case 'refunded':
      return 'refunded';
    case 'failed':
      return 'failed';
    default:
      return 'pending'; // created / authorized
  }
}

export interface Invoice {
  id: string;
  account_id: string;
  subscription_id: string | null;
  payment_id: string | null;
  invoice_number: string;
  provider_invoice_id: string | null;
  amount: number;
  tax: number;
  total: number;
  currency: string;
  status: InvoiceStatus;
  invoice_url: string | null;
  invoice_pdf_url: string | null;
  issued_at: string | null;
  created_at: string;
  // ---- 043 columns. All NULL on legacy (pre-043) invoices — use
  // isLegacyInvoice() rather than probing individual fields. ----
  tax_treatment: TaxTreatment | null;
  /** Pre-discount value in taxable-value terms; NULL on legacy rows.
   *  For new invoices: gross_amount − discount_amount = amount (taxable). */
  gross_amount: number | null;
  /** Always 0 today (no coupons). 0 on legacy rows too. */
  discount_amount: number;
  financial_year: string | null;
  sequence_number: number | null;
  place_of_supply_state_code: string | null;
  gst_rate: number | null;
  cgst_rate: number | null;
  cgst_amount: number | null;
  sgst_rate: number | null;
  sgst_amount: number | null;
  igst_rate: number | null;
  igst_amount: number | null;
  seller_snapshot: SellerSnapshot | null;
  buyer_snapshot: BuyerSnapshot | null;
  line_items: InvoiceLineItem[] | null;
  source: InvoiceSource | null;
  created_by: string | null;
  notes: string | null;
  voided_at: string | null;
  void_reason: string | null;
  voided_by: string | null;
}

export type InvoiceSource = 'webhook' | 'manual' | 'backfill';

export function isLegacyInvoice(inv: Pick<Invoice, 'tax_treatment'>): boolean {
  return inv.tax_treatment === null;
}

/** Frozen copy of the seller (platform operator) at issue time. */
export interface SellerSnapshot {
  legal_name: string;
  trade_name: string | null;
  gst_registered: boolean;
  gstin: string | null;
  pan: string | null;
  address_line1: string;
  address_line2: string | null;
  city: string;
  state: string;
  state_code: string;
  pincode: string;
  country: string;
  email: string | null;
  phone: string | null;
  sac_code: string | null;
  lut_arn: string | null;
  invoice_prefix: string;
  invoice_footer: string | null;
}

/** Frozen copy of the buyer (customer company) at issue time. */
export interface BuyerSnapshot {
  account_id: string;
  name: string;
  email: string | null;
  address: string | null;
  city: string | null;
  state: string | null;
  state_code: string | null;
  pincode: string | null;
  country: string;
  gstin: string | null;
}

export interface InvoiceLineItem {
  description: string;
  sac_code: string | null;
  quantity: number;
  /** Pre-discount value per unit (excl. GST), rupees, 2dp string. */
  unit_price: string;
  /** Pre-discount line value (excl. GST) = unit_price × quantity. */
  gross_amount: string;
  /** Discount on the line (excl. GST). "0.00" until coupons exist. */
  discount_amount: string;
  /** Taxable value of the line = gross_amount − discount_amount. */
  amount: string;
  period_start?: string | null;
  period_end?: string | null;
}

/** Seller details row — platform_billing_settings (043). */
export interface PlatformBillingSettings {
  legal_name: string | null;
  trade_name: string | null;
  gst_registered: boolean;
  gstin: string | null;
  pan: string | null;
  address_line1: string | null;
  address_line2: string | null;
  city: string | null;
  state: string | null;
  state_code: string | null;
  pincode: string | null;
  country: string;
  email: string | null;
  phone: string | null;
  sac_code: string | null;
  gst_rate: number;
  invoice_prefix: string;
  lut_arn: string | null;
  invoice_footer: string | null;
  updated_at?: string;
}

export interface BillingDetails {
  account_id: string;
  company_name: string | null;
  billing_email: string | null;
  billing_address: string | null;
  gstin: string | null;
  tax_id: string | null;
  // 043 — structured address, drives GST place of supply.
  city: string | null;
  state: string | null;
  state_code: string | null;
  pincode: string | null;
  country: string;
  created_at: string;
  updated_at: string;
}

/** Statuses that count as "the company currently has full access". */
export const ENTITLED_STATUSES: readonly SubscriptionStatus[] = [
  'trialing',
  'active',
  'past_due', // grace period — see entitlements.ts
];
