import { describe, expect, it } from 'vitest';

import {
  computeInvoiceTax,
  determineTaxTreatment,
  paiseToDecimal,
  rateToBasisPoints,
  splitInclusiveTotal,
  TaxConfigurationError,
  toPaise,
  type SellerTaxProfile,
} from './tax';

const MH_SELLER: SellerTaxProfile = { gstRegistered: true, stateCode: '27', gstRate: 18, lutArn: null };
const UNREGISTERED: SellerTaxProfile = { gstRegistered: false, stateCode: '27', gstRate: 18, lutArn: null };

describe('money helpers', () => {
  it('converts rupees to paise without float drift', () => {
    expect(toPaise('999.00')).toBe(99900);
    expect(toPaise(2499)).toBe(249900);
    expect(toPaise('0.1')).toBe(10);
    expect(toPaise(0.07)).toBe(7);
    expect(toPaise('59999.99')).toBe(5999999);
    expect(() => toPaise('12.345')).toThrow();
    expect(() => toPaise('abc')).toThrow();
  });

  it('formats paise as exact 2dp decimals', () => {
    expect(paiseToDecimal(84661)).toBe('846.61');
    expect(paiseToDecimal(5)).toBe('0.05');
    expect(paiseToDecimal(100)).toBe('1.00');
    expect(() => paiseToDecimal(1.5)).toThrow();
  });

  it('accepts only sane GST rates', () => {
    expect(rateToBasisPoints(18)).toBe(1800);
    expect(rateToBasisPoints(2.5)).toBe(250);
    expect(() => rateToBasisPoints(-1)).toThrow(TaxConfigurationError);
    expect(() => rateToBasisPoints(40)).toThrow(TaxConfigurationError);
    expect(() => rateToBasisPoints(18.005)).toThrow(TaxConfigurationError);
  });
});

describe('GST-inclusive back-calculation and rounding', () => {
  it('splits the seeded plan prices exactly (18%)', () => {
    // Expected = round_half_up(total / 1.18) to the paisa.
    expect(splitInclusiveTotal(99900, 1800)).toEqual({ taxablePaise: 84661, taxPaise: 15239 });
    expect(splitInclusiveTotal(249900, 1800)).toEqual({ taxablePaise: 211780, taxPaise: 38120 });
    expect(splitInclusiveTotal(599900, 1800)).toEqual({ taxablePaise: 508390, taxPaise: 91510 });
    expect(splitInclusiveTotal(999900, 1800)).toEqual({ taxablePaise: 847373, taxPaise: 152527 });
  });

  it('rounds exactly-half paise up', () => {
    // 59 paise @ 18%: 59/1.18 = 50.0 exactly → no rounding.
    expect(splitInclusiveTotal(59, 1800)).toEqual({ taxablePaise: 50, taxPaise: 9 });
    // 3 paise @ 50% (synthetic): 3/1.5 = 2.0; 1 paise @ 100% → 0.5 → rounds up to 1.
    expect(splitInclusiveTotal(1, 10000).taxablePaise).toBe(1);
  });

  it('total always equals taxable + CGST + SGST and all parts are non-negative (1 paisa .. ₹1,000)', () => {
    for (let total = 1; total <= 100000; total++) {
      const intra = computeInvoiceTax({
        totalPaise: total,
        treatment: 'gst_intra_state',
        placeOfSupplyStateCode: '27',
        gstRatePercent: 18,
      });
      if (
        intra.taxablePaise + intra.cgstPaise + intra.sgstPaise !== total ||
        intra.cgstPaise < 0 ||
        intra.sgstPaise < 0 ||
        Math.abs(intra.cgstPaise - intra.sgstPaise) > 1
      ) {
        throw new Error(`intra-state split broke at ${total}: ${JSON.stringify(intra)}`);
      }
    }
  });

  it('total always equals taxable + IGST for inter-state', () => {
    for (const total of [1, 99, 99900, 249900, 599900, 123456789]) {
      const inter = computeInvoiceTax({
        totalPaise: total,
        treatment: 'gst_inter_state',
        placeOfSupplyStateCode: '29',
        gstRatePercent: 18,
      });
      expect(inter.taxablePaise + inter.igstPaise).toBe(total);
      expect(inter.cgstPaise + inter.sgstPaise).toBe(0);
    }
  });
});

describe('computeInvoiceTax', () => {
  it('intra-state ₹999: CGST 9% + SGST 9%, odd paisa on SGST', () => {
    expect(
      computeInvoiceTax({ totalPaise: 99900, treatment: 'gst_intra_state', placeOfSupplyStateCode: '27', gstRatePercent: 18 }),
    ).toEqual({
      treatment: 'gst_intra_state',
      placeOfSupplyStateCode: '27',
      gstRate: 18,
      totalPaise: 99900,
      grossPaise: 84661,
      discountPaise: 0,
      taxablePaise: 84661,
      taxPaise: 15239,
      cgstRate: 9,
      cgstPaise: 7619,
      sgstRate: 9,
      sgstPaise: 7620,
      igstRate: 0,
      igstPaise: 0,
    });
  });

  it('inter-state ₹2,499: IGST 18%', () => {
    const r = computeInvoiceTax({ totalPaise: 249900, treatment: 'gst_inter_state', placeOfSupplyStateCode: '29', gstRatePercent: 18 });
    expect(r).toMatchObject({ taxablePaise: 211780, igstRate: 18, igstPaise: 38120, cgstPaise: 0, sgstPaise: 0 });
  });

  it('non-GST: no tax, full amount is the invoice value', () => {
    const r = computeInvoiceTax({ totalPaise: 99900, treatment: 'non_gst', placeOfSupplyStateCode: null, gstRatePercent: 18 });
    expect(r).toMatchObject({ gstRate: null, taxablePaise: 99900, taxPaise: 0, cgstPaise: 0, sgstPaise: 0, igstPaise: 0 });
  });

  it('export under LUT: zero-rated', () => {
    const r = computeInvoiceTax({ totalPaise: 99900, treatment: 'export_lut', placeOfSupplyStateCode: '96', gstRatePercent: 18 });
    expect(r).toMatchObject({ gstRate: 0, taxablePaise: 99900, taxPaise: 0, igstPaise: 0 });
  });

  it('rejects zero, negative and fractional totals', () => {
    for (const totalPaise of [0, -100, 10.5]) {
      expect(() =>
        computeInvoiceTax({ totalPaise, treatment: 'gst_intra_state', placeOfSupplyStateCode: '27', gstRatePercent: 18 }),
      ).toThrow();
    }
  });
});

describe('determineTaxTreatment', () => {
  const domesticNoInfo = { gstin: null, stateCode: null, country: 'IN' };

  it('unregistered seller → non_gst, regardless of buyer (never export)', () => {
    expect(determineTaxTreatment({ seller: UNREGISTERED, buyer: domesticNoInfo })).toEqual({
      treatment: 'non_gst',
      placeOfSupplyStateCode: null,
    });
    expect(
      determineTaxTreatment({ seller: UNREGISTERED, buyer: { gstin: null, stateCode: null, country: 'US' } }).treatment,
    ).toBe('non_gst');
  });

  it('buyer GSTIN in the same state → intra-state', () => {
    expect(
      determineTaxTreatment({ seller: MH_SELLER, buyer: { gstin: '27AAPFU0939F1ZV', stateCode: '29', country: 'IN' } }),
    ).toEqual({ treatment: 'gst_intra_state', placeOfSupplyStateCode: '27' });
  });

  it('buyer GSTIN wins over a conflicting address state', () => {
    expect(
      determineTaxTreatment({ seller: MH_SELLER, buyer: { gstin: '29AAGCB7383J1Z4', stateCode: '27', country: 'IN' } }),
    ).toEqual({ treatment: 'gst_inter_state', placeOfSupplyStateCode: '29' });
  });

  it('invalid buyer GSTIN falls back to address state', () => {
    expect(
      determineTaxTreatment({ seller: MH_SELLER, buyer: { gstin: '29AAGCB7383J1Z5', stateCode: '33', country: 'IN' } }),
    ).toEqual({ treatment: 'gst_inter_state', placeOfSupplyStateCode: '33' });
  });

  it('B2C with no address on record → location of supplier (intra-state)', () => {
    expect(determineTaxTreatment({ seller: MH_SELLER, buyer: domesticNoInfo })).toEqual({
      treatment: 'gst_intra_state',
      placeOfSupplyStateCode: '27',
    });
  });

  it('foreign buyer on the automatic path → IGST (export with tax), never auto-LUT', () => {
    const lutSeller = { ...MH_SELLER, lutArn: 'AD270000000000X' };
    expect(
      determineTaxTreatment({ seller: lutSeller, buyer: { gstin: null, stateCode: null, country: 'US' } }),
    ).toEqual({ treatment: 'gst_inter_state', placeOfSupplyStateCode: '96' });
  });

  it('export_lut only when explicitly requested with LUT + foreign buyer', () => {
    const lutSeller = { ...MH_SELLER, lutArn: 'AD270000000000X' };
    expect(
      determineTaxTreatment({ seller: lutSeller, buyer: { gstin: null, stateCode: null, country: 'US' }, requested: 'export_lut' }),
    ).toEqual({ treatment: 'export_lut', placeOfSupplyStateCode: '96' });

    expect(() =>
      determineTaxTreatment({ seller: lutSeller, buyer: domesticNoInfo, requested: 'export_lut' }),
    ).toThrow(TaxConfigurationError);
    expect(() =>
      determineTaxTreatment({ seller: MH_SELLER, buyer: { gstin: null, stateCode: null, country: 'US' }, requested: 'export_lut' }),
    ).toThrow(/LUT ARN/);
    expect(() =>
      determineTaxTreatment({ seller: UNREGISTERED, buyer: { gstin: null, stateCode: null, country: 'US' }, requested: 'export_lut' }),
    ).toThrow(/GST-registered/);
  });

  it('registered seller without a state code is a configuration error', () => {
    expect(() =>
      determineTaxTreatment({ seller: { ...MH_SELLER, stateCode: null }, buyer: domesticNoInfo }),
    ).toThrow(TaxConfigurationError);
  });
});

describe('discounts (gross − discount = taxable; taxable + tax = captured)', () => {
  it('defaults to zero discount: gross equals taxable', () => {
    const r = computeInvoiceTax({ totalPaise: 99900, treatment: 'gst_intra_state', placeOfSupplyStateCode: '27', gstRatePercent: 18 });
    expect(r).toMatchObject({ grossPaise: 84661, discountPaise: 0, taxablePaise: 84661 });
  });

  it('GST: ₹2,499 list price paid at ₹1,999 → discount reduces the taxable value', () => {
    const r = computeInvoiceTax({
      totalPaise: 199900,
      grossTotalPaise: 249900,
      treatment: 'gst_intra_state',
      placeOfSupplyStateCode: '27',
      gstRatePercent: 18,
    });
    // gross 2499/1.18 = 2117.7966 → 2117.80; taxable 1999/1.18 = 1694.0678 → 1694.07
    expect(r).toMatchObject({
      grossPaise: 211780,
      discountPaise: 42373,
      taxablePaise: 169407,
      taxPaise: 30493,
      cgstPaise: 15247, // 1694.07 × 9% = 152.466 → 152.47
      sgstPaise: 15246,
      totalPaise: 199900,
    });
  });

  it('non-GST: discount is the plain difference', () => {
    const r = computeInvoiceTax({
      totalPaise: 199900,
      grossTotalPaise: 249900,
      treatment: 'non_gst',
      placeOfSupplyStateCode: null,
      gstRatePercent: 18,
    });
    expect(r).toMatchObject({ grossPaise: 249900, discountPaise: 50000, taxablePaise: 199900, taxPaise: 0 });
  });

  it('reconciles exactly for every discount combination (intra + inter, several rates)', () => {
    for (const rate of [5, 12, 18, 28]) {
      for (let total = 1; total <= 3000; total += 7) {
        for (const extra of [0, 1, 2, 99, 1234]) {
          for (const treatment of ['gst_intra_state', 'gst_inter_state'] as const) {
            const r = computeInvoiceTax({
              totalPaise: total,
              grossTotalPaise: total + extra,
              treatment,
              placeOfSupplyStateCode: '27',
              gstRatePercent: rate,
            });
            const ok =
              r.discountPaise >= 0 &&
              r.grossPaise - r.discountPaise === r.taxablePaise &&
              r.taxablePaise + r.cgstPaise + r.sgstPaise + r.igstPaise === total &&
              (extra > 0 || r.discountPaise === 0);
            if (!ok) throw new Error(`reconciliation broke: ${JSON.stringify({ rate, total, extra, r })}`);
          }
        }
      }
    }
  });

  it('rejects an original price below the amount paid', () => {
    expect(() =>
      computeInvoiceTax({ totalPaise: 99900, grossTotalPaise: 99899, treatment: 'gst_intra_state', placeOfSupplyStateCode: '27', gstRatePercent: 18 }),
    ).toThrow(/original price/);
  });
});
