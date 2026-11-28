import { describe, expect, it } from 'vitest';

import { gstinChecksum, isValidGstin, isValidStateCode, normalizeGstin, stateCodeFromGstin } from './gstin';

// Publicly published GSTINs whose checksum is known-good.
const VALID = ['27AAPFU0939F1ZV', '29AAGCB7383J1Z4', '33AAACH7409R1Z8'];

describe('gstin', () => {
  it('accepts valid GSTINs and computes their checksum', () => {
    for (const g of VALID) {
      expect(isValidGstin(g)).toBe(true);
      expect(gstinChecksum(g.slice(0, 14))).toBe(g[14]);
    }
  });

  it('normalises case and whitespace', () => {
    expect(normalizeGstin(' 27aapfu0939f1zv ')).toBe('27AAPFU0939F1ZV');
    expect(isValidGstin('27aapfu 0939f1zv')).toBe(true);
    expect(normalizeGstin('   ')).toBeNull();
    expect(normalizeGstin(null)).toBeNull();
  });

  it('rejects a wrong checksum, wrong length, and unknown state code', () => {
    expect(isValidGstin('27AAPFU0939F1ZA')).toBe(false);
    expect(isValidGstin('27AAPFU0939F1Z')).toBe(false);
    expect(isValidGstin('50AAPFU0939F1ZV')).toBe(false);
    expect(isValidGstin('')).toBe(false);
  });

  it('extracts the state code only from a valid GSTIN', () => {
    expect(stateCodeFromGstin('29AAGCB7383J1Z4')).toBe('29');
    expect(stateCodeFromGstin('29AAGCB7383J1Z5')).toBeNull();
  });

  it('knows the GST state codes', () => {
    expect(isValidStateCode('27')).toBe(true);
    expect(isValidStateCode('38')).toBe(true);
    expect(isValidStateCode('96')).toBe(false); // foreign is a place-of-supply code, not a state
    expect(isValidStateCode('7')).toBe(false);
  });
});
