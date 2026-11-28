// Emits CSV rows produced by the REAL src/lib/billing/tax.ts so the
// SQL suite can prove migration 043's CHECK constraints accept every
// split the application can generate (and nothing about rounding was
// assumed). Usage: npx tsx gen-tax-fixtures.ts > fixtures.csv
import { computeInvoiceTax, paiseToDecimal, type TaxTreatment } from '../../../src/lib/billing/tax';

const out: string[] = [];
function emit(totalPaise: number, treatment: TaxTreatment, rate: number, grossTotalPaise?: number) {
  const t = computeInvoiceTax({ totalPaise, treatment, placeOfSupplyStateCode: '27', gstRatePercent: rate, grossTotalPaise });
  const lineItems = JSON.stringify([
    {
      description: 'Plan',
      quantity: 1,
      unit_price: paiseToDecimal(t.grossPaise),
      gross_amount: paiseToDecimal(t.grossPaise),
      discount_amount: paiseToDecimal(t.discountPaise),
      amount: paiseToDecimal(t.taxablePaise),
    },
  ]);
  out.push(
    [
      t.treatment,
      t.gstRate ?? '',
      t.cgstRate,
      paiseToDecimal(t.cgstPaise),
      t.sgstRate,
      paiseToDecimal(t.sgstPaise),
      t.igstRate,
      paiseToDecimal(t.igstPaise),
      paiseToDecimal(t.taxablePaise),
      paiseToDecimal(t.taxPaise),
      paiseToDecimal(t.totalPaise),
      paiseToDecimal(t.grossPaise),
      paiseToDecimal(t.discountPaise),
      '"' + lineItems.replace(/"/g, '""') + '"',
    ].join(','),
  );
}

// Every amount from 1 paisa to ₹1,000 at 18% (the SaaS rate).
for (let p = 1; p <= 100_000; p++) {
  emit(p, 'gst_intra_state', 18);
  emit(p, 'gst_inter_state', 18);
}
// Other rates, incl. 0.25% whose half-rate needs 3 decimals.
for (const rate of [0, 0.25, 3, 5, 12, 28]) {
  for (let p = 1; p <= 20_000; p++) {
    emit(p, 'gst_intra_state', rate);
    emit(p, 'gst_inter_state', rate);
  }
}
// Real plan prices and large amounts up to ₹1 crore.
for (const p of [99_900, 249_900, 599_900, 999_900, 2_499_900, 5_999_900, 99_999_999, 1_00_00_000_00]) {
  for (const rate of [5, 12, 18, 28]) {
    emit(p, 'gst_intra_state', rate);
    emit(p, 'gst_inter_state', rate);
  }
  emit(p, 'non_gst', 18);
  emit(p, 'export_lut', 18);
}
// Discounts: list price above the captured amount, every treatment.
for (const rate of [5, 12, 18, 28]) {
  for (let p = 1; p <= 20_000; p += 3) {
    for (const extra of [1, 7, 500, 50_000]) {
      emit(p, 'gst_intra_state', rate, p + extra);
      emit(p, 'gst_inter_state', rate, p + extra);
    }
  }
}
for (const p of [99_900, 199_900, 249_900]) {
  emit(p, 'non_gst', 18, 249_900);
  emit(p, 'export_lut', 18, 249_900);
}
process.stdout.write(out.join('\n') + '\n');
