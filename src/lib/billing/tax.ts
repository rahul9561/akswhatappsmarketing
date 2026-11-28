// ============================================================
// GST computation for SaaS invoices. Pure — no I/O, no floats in the
// money path. All amounts are INTEGER PAISE.
//
// Decisions this module encodes (approved by the product owner):
//   1. Plan prices are GST-INCLUSIVE. The invoice total must equal the
//      captured Razorpay amount exactly, so the taxable value and GST
//      are back-calculated from that total:
//        taxable = round_half_up(total × 100 / (100 + rate))
//        tax     = total − taxable          (never computed separately,
//                                            so nothing can drift)
//   2. Intra-state (place of supply = seller's state) → CGST + SGST at
//      rate/2 each. CGST = round_half_up(taxable × rate/2 %), and
//      SGST = tax − CGST, so any odd paisa lands on SGST and the three
//      components always sum to the captured amount.
//      Inter-state → IGST = the whole tax.
//   3. Seller NOT GST-registered → 'non_gst': no GST at all, the full
//      amount is the invoice value. This is a domestic classification
//      and is never conflated with exports.
//   4. Export under LUT ('export_lut', zero-rated) is NEVER inferred.
//      It is only produced when an admin explicitly requests it on a
//      manual invoice AND the seller is registered with an LUT ARN AND
//      the buyer is outside India. A foreign buyer on the automatic
//      (webhook) path is billed IGST — export *with* payment of tax —
//      which is never an under-collection.
//
// Place of supply (B2B and B2C services, IGST Act s.12(2)):
//   buyer outside India           → '96' (foreign)       → IGST
//   buyer has a valid GSTIN       → GSTIN's state code
//   buyer address has a state     → that state code
//   neither on record             → seller's state (location of the
//                                   supplier, s.12(2)(b)(ii))
// ============================================================

import { FOREIGN_PLACE_OF_SUPPLY, isValidStateCode, stateCodeFromGstin } from './gstin';

export type TaxTreatment = 'gst_intra_state' | 'gst_inter_state' | 'non_gst' | 'export_lut';

export interface SellerTaxProfile {
  gstRegistered: boolean;
  stateCode: string | null;
  /** Percent, e.g. 18. Only meaningful when gstRegistered. */
  gstRate: number;
  lutArn: string | null;
}

export interface BuyerTaxProfile {
  gstin: string | null;
  stateCode: string | null;
  /** ISO-3166 alpha-2; defaults to 'IN' when unknown. */
  country: string | null;
}

export interface TaxBreakdown {
  treatment: TaxTreatment;
  placeOfSupplyStateCode: string | null;
  /** Percent; null for non_gst. */
  gstRate: number | null;
  totalPaise: number;
  /** Value before discount, in TAXABLE-VALUE terms (excl. GST). */
  grossPaise: number;
  /** Discount, in taxable-value terms. grossPaise − discountPaise = taxablePaise. */
  discountPaise: number;
  taxablePaise: number;
  taxPaise: number;
  cgstRate: number;
  cgstPaise: number;
  sgstRate: number;
  sgstPaise: number;
  igstRate: number;
  igstPaise: number;
}

export class TaxConfigurationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'TaxConfigurationError';
  }
}

// ---------------- money helpers ----------------

/** Rupee amount (number or decimal string, ≤2dp) → integer paise. */
export function toPaise(amount: number | string): number {
  const text = typeof amount === 'number' ? amount.toFixed(2) : amount.trim();
  const match = /^(-?)(\d+)(?:\.(\d{1,2}))?$/.exec(text);
  if (!match) throw new Error(`invalid money amount: ${amount}`);
  const [, sign, whole, frac = ''] = match;
  const paise = Number(whole) * 100 + Number(frac.padEnd(2, '0'));
  if (!Number.isSafeInteger(paise)) throw new Error(`money amount out of range: ${amount}`);
  return sign ? -paise : paise;
}

/** Integer paise → exact 2-dp decimal string for NUMERIC(12,2). */
export function paiseToDecimal(paise: number): string {
  assertPaise(paise, 'amount');
  const sign = paise < 0 ? '-' : '';
  const abs = Math.abs(paise);
  return `${sign}${Math.floor(abs / 100)}.${String(abs % 100).padStart(2, '0')}`;
}

function assertPaise(value: number, label: string): void {
  if (!Number.isSafeInteger(value)) throw new Error(`${label} must be integer paise, got ${value}`);
}

/** Percent (e.g. 18 or 2.5) → integer basis points (1800 / 250). */
export function rateToBasisPoints(ratePercent: number): number {
  const bp = Math.round(ratePercent * 100);
  if (!Number.isFinite(ratePercent) || Math.abs(bp - ratePercent * 100) > 1e-6 || bp < 0 || bp > 2800) {
    throw new TaxConfigurationError(`invalid GST rate: ${ratePercent}`);
  }
  return bp;
}

/** round_half_up(numerator / denominator) for non-negative integers. */
function divRoundHalfUp(numerator: bigint, denominator: bigint): bigint {
  return (2n * numerator + denominator) / (2n * denominator);
}

/** Split a GST-inclusive total into taxable value + tax, in paise. */
export function splitInclusiveTotal(
  totalPaise: number,
  rateBp: number,
): { taxablePaise: number; taxPaise: number } {
  assertPaise(totalPaise, 'total');
  if (totalPaise < 0) throw new Error('total must be non-negative');
  const taxable = Number(divRoundHalfUp(BigInt(totalPaise) * 10000n, 10000n + BigInt(rateBp)));
  return { taxablePaise: taxable, taxPaise: totalPaise - taxable };
}

// ---------------- classification ----------------

export function determineTaxTreatment(args: {
  seller: SellerTaxProfile;
  buyer: BuyerTaxProfile;
  /** Only 'export_lut' may be requested, and only by a manual invoice. */
  requested?: 'export_lut' | null;
}): { treatment: TaxTreatment; placeOfSupplyStateCode: string | null } {
  const { seller, buyer, requested } = args;
  const buyerCountry = (buyer.country || 'IN').toUpperCase();

  if (requested === 'export_lut') {
    if (!seller.gstRegistered) {
      throw new TaxConfigurationError('Export under LUT requires a GST-registered seller');
    }
    if (!seller.lutArn) {
      throw new TaxConfigurationError('Export under LUT requires the seller LUT ARN to be configured');
    }
    if (buyerCountry === 'IN') {
      throw new TaxConfigurationError('Export under LUT requires a buyer outside India');
    }
    return { treatment: 'export_lut', placeOfSupplyStateCode: FOREIGN_PLACE_OF_SUPPLY };
  }

  if (!seller.gstRegistered) {
    return { treatment: 'non_gst', placeOfSupplyStateCode: null };
  }

  if (!isValidStateCode(seller.stateCode)) {
    throw new TaxConfigurationError('Seller state code is required for a GST-registered seller');
  }

  if (buyerCountry !== 'IN') {
    return { treatment: 'gst_inter_state', placeOfSupplyStateCode: FOREIGN_PLACE_OF_SUPPLY };
  }

  const placeOfSupply =
    stateCodeFromGstin(buyer.gstin) ??
    (isValidStateCode(buyer.stateCode) ? buyer.stateCode : null) ??
    seller.stateCode;

  return {
    treatment: placeOfSupply === seller.stateCode ? 'gst_intra_state' : 'gst_inter_state',
    placeOfSupplyStateCode: placeOfSupply,
  };
}

// ---------------- computation ----------------

/**
 * Discounts (no coupon feature yet — always zero today).
 *
 * `grossTotalPaise` is the GST-INCLUSIVE original price (e.g. the
 * plan's list price); `totalPaise` is what was actually captured.
 * Under GST a discount shown on the invoice reduces the taxable
 * value, so both are converted to taxable-value terms with the SAME
 * rounding, and the discount is their difference:
 *
 *   gross    = round_half_up(grossTotal / (1 + r))
 *   taxable  = round_half_up(total / (1 + r))
 *   discount = gross − taxable              (exact, never negative:
 *                                            the rounding is monotone)
 *   total    = taxable + tax                (exact — see split above)
 *
 * So `gross − discount = taxable` and `taxable + tax = captured`
 * both hold to the paisa. Omitting grossTotalPaise means no discount.
 */
export function computeInvoiceTax(args: {
  totalPaise: number;
  treatment: TaxTreatment;
  placeOfSupplyStateCode: string | null;
  gstRatePercent: number;
  grossTotalPaise?: number;
}): TaxBreakdown {
  const { totalPaise, treatment, placeOfSupplyStateCode } = args;
  assertPaise(totalPaise, 'total');
  if (totalPaise <= 0) throw new Error('invoice total must be positive');
  const grossTotalPaise = args.grossTotalPaise ?? totalPaise;
  assertPaise(grossTotalPaise, 'gross total');
  if (grossTotalPaise < totalPaise) {
    throw new Error('original price cannot be lower than the amount paid');
  }

  if (treatment === 'non_gst' || treatment === 'export_lut') {
    return {
      treatment,
      placeOfSupplyStateCode,
      gstRate: treatment === 'export_lut' ? 0 : null,
      totalPaise,
      grossPaise: grossTotalPaise,
      discountPaise: grossTotalPaise - totalPaise,
      taxablePaise: totalPaise,
      taxPaise: 0,
      cgstRate: 0,
      cgstPaise: 0,
      sgstRate: 0,
      sgstPaise: 0,
      igstRate: 0,
      igstPaise: 0,
    };
  }

  const rateBp = rateToBasisPoints(args.gstRatePercent);
  const { taxablePaise, taxPaise } = splitInclusiveTotal(totalPaise, rateBp);
  const grossPaise = splitInclusiveTotal(grossTotalPaise, rateBp).taxablePaise;
  const discountPaise = grossPaise - taxablePaise;
  const ratePercent = rateBp / 100;

  if (treatment === 'gst_intra_state') {
    const halfBp = rateBp / 2; // may be x.5 bp for odd rates; BigInt maths below handles it
    const cgstPaise = Number(
      divRoundHalfUp(BigInt(taxablePaise) * BigInt(rateBp), 20000n),
    );
    return {
      treatment,
      placeOfSupplyStateCode,
      gstRate: ratePercent,
      totalPaise,
      grossPaise,
      discountPaise,
      taxablePaise,
      taxPaise,
      cgstRate: halfBp / 100,
      cgstPaise,
      sgstRate: halfBp / 100,
      sgstPaise: taxPaise - cgstPaise,
      igstRate: 0,
      igstPaise: 0,
    };
  }

  return {
    treatment,
    placeOfSupplyStateCode,
    gstRate: ratePercent,
    totalPaise,
    grossPaise,
    discountPaise,
    taxablePaise,
    taxPaise,
    cgstRate: 0,
    cgstPaise: 0,
    sgstRate: 0,
    sgstPaise: 0,
    igstRate: ratePercent,
    igstPaise: taxPaise,
  };
}
