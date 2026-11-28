// ============================================================
// Seller (platform operator) settings — validation + snapshotting.
// Pure. The row lives in platform_billing_settings (migration 043);
// nothing here invents a value: a missing field is reported, never
// defaulted, so an invoice is never issued with made-up seller data.
// ============================================================

import { isValidGstin, isValidStateCode, normalizeGstin } from './gstin';
import { rateToBasisPoints } from './tax';
import type { PlatformBillingSettings, SellerSnapshot } from './types';

export interface SellerSettingsIssue {
  field: keyof PlatformBillingSettings;
  message: string;
}

const blank = (v: string | null | undefined) => !v || !v.trim();

/**
 * Everything that must be fixed before an invoice can be issued.
 * Empty array = ready. `null` settings (no row yet) reports every
 * always-required field.
 */
export function sellerSettingsIssues(s: PlatformBillingSettings | null): SellerSettingsIssue[] {
  const issues: SellerSettingsIssue[] = [];
  const req = (field: keyof PlatformBillingSettings, label: string) => {
    const value = s?.[field];
    if (typeof value !== 'string' || blank(value)) issues.push({ field, message: `${label} is required` });
  };

  req('legal_name', 'Legal business name');
  req('address_line1', 'Address line 1');
  req('city', 'City');
  req('state', 'State');
  req('pincode', 'PIN code');

  if (!s || blank(s.state_code)) {
    issues.push({ field: 'state_code', message: 'GST state code is required' });
  } else if (!isValidStateCode(s.state_code)) {
    issues.push({ field: 'state_code', message: `Unknown GST state code "${s.state_code}"` });
  }

  if (s && !/^[A-Z0-9-]{1,10}$/.test(s.invoice_prefix ?? '')) {
    issues.push({ field: 'invoice_prefix', message: 'Invoice prefix must be 1–10 of A–Z, 0–9, -' });
  }

  if (s?.gst_registered) {
    if (blank(s.gstin)) {
      issues.push({ field: 'gstin', message: 'GSTIN is required for a GST-registered seller' });
    } else if (!isValidGstin(s.gstin)) {
      issues.push({ field: 'gstin', message: 'GSTIN is not valid (format or checksum)' });
    } else if (isValidStateCode(s.state_code) && normalizeGstin(s.gstin)!.slice(0, 2) !== s.state_code) {
      issues.push({ field: 'state_code', message: 'State code does not match the GSTIN' });
    }
    if (blank(s.sac_code)) {
      issues.push({ field: 'sac_code', message: 'SAC code is required on GST invoices' });
    }
    try {
      rateToBasisPoints(Number(s.gst_rate));
    } catch {
      issues.push({ field: 'gst_rate', message: 'GST rate must be between 0 and 28' });
    }
  }

  return issues;
}

/** Freeze the settings into the invoice's seller_snapshot. Call only
 *  after sellerSettingsIssues() returned []. */
export function toSellerSnapshot(s: PlatformBillingSettings): SellerSnapshot {
  const t = (v: string | null) => (v && v.trim() ? v.trim() : null);
  return {
    legal_name: s.legal_name!.trim(),
    trade_name: t(s.trade_name),
    gst_registered: s.gst_registered,
    gstin: s.gst_registered ? normalizeGstin(s.gstin) : null,
    pan: t(s.pan),
    address_line1: s.address_line1!.trim(),
    address_line2: t(s.address_line2),
    city: s.city!.trim(),
    state: s.state!.trim(),
    state_code: s.state_code!,
    pincode: s.pincode!.trim(),
    country: s.country || 'IN',
    email: t(s.email),
    phone: t(s.phone),
    sac_code: t(s.sac_code),
    lut_arn: s.gst_registered ? t(s.lut_arn) : null,
    invoice_prefix: s.invoice_prefix,
    invoice_footer: t(s.invoice_footer),
  };
}
