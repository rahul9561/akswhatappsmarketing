// ============================================================
// GSTIN + GST state-code helpers. Pure — no I/O.
//
// GSTIN layout (15 chars): 2-digit state code · 10-char PAN ·
// entity number · 'Z' (by default) · checksum. We validate structure
// loosely (2 digits + 13 alphanumerics, which also admits the special
// UN-body / NRTP / TDS registrations) and then verify the checksum,
// which is common to every GSTIN category.
// ============================================================

/** GST state / UT codes as used in GSTINs and place-of-supply. */
export const GST_STATE_CODES: Readonly<Record<string, string>> = {
  '01': 'Jammu and Kashmir',
  '02': 'Himachal Pradesh',
  '03': 'Punjab',
  '04': 'Chandigarh',
  '05': 'Uttarakhand',
  '06': 'Haryana',
  '07': 'Delhi',
  '08': 'Rajasthan',
  '09': 'Uttar Pradesh',
  '10': 'Bihar',
  '11': 'Sikkim',
  '12': 'Arunachal Pradesh',
  '13': 'Nagaland',
  '14': 'Manipur',
  '15': 'Mizoram',
  '16': 'Tripura',
  '17': 'Meghalaya',
  '18': 'Assam',
  '19': 'West Bengal',
  '20': 'Jharkhand',
  '21': 'Odisha',
  '22': 'Chhattisgarh',
  '23': 'Madhya Pradesh',
  '24': 'Gujarat',
  '25': 'Daman and Diu',
  '26': 'Dadra and Nagar Haveli and Daman and Diu',
  '27': 'Maharashtra',
  '28': 'Andhra Pradesh (Old)',
  '29': 'Karnataka',
  '30': 'Goa',
  '31': 'Lakshadweep',
  '32': 'Kerala',
  '33': 'Tamil Nadu',
  '34': 'Puducherry',
  '35': 'Andaman and Nicobar Islands',
  '36': 'Telangana',
  '37': 'Andhra Pradesh',
  '38': 'Ladakh',
  '97': 'Other Territory',
  '99': 'Centre Jurisdiction',
};

/** Place-of-supply code the GST portal uses for a foreign recipient. */
export const FOREIGN_PLACE_OF_SUPPLY = '96';

const CHARSET = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ';

export function normalizeGstin(raw: string | null | undefined): string | null {
  if (typeof raw !== 'string') return null;
  const cleaned = raw.replace(/\s+/g, '').toUpperCase();
  return cleaned || null;
}

export function isValidStateCode(code: string | null | undefined): code is string {
  return typeof code === 'string' && Object.prototype.hasOwnProperty.call(GST_STATE_CODES, code);
}

/** The GSTIN checksum character for the first 14 characters. */
export function gstinChecksum(first14: string): string {
  let sum = 0;
  for (let i = 0; i < 14; i++) {
    const value = CHARSET.indexOf(first14[i]);
    if (value < 0) throw new Error('invalid GSTIN character');
    const product = value * (i % 2 === 0 ? 1 : 2);
    sum += Math.floor(product / 36) + (product % 36);
  }
  return CHARSET[(36 - (sum % 36)) % 36];
}

export function isValidGstin(raw: string | null | undefined): boolean {
  const gstin = normalizeGstin(raw);
  if (!gstin || !/^[0-9]{2}[0-9A-Z]{13}$/.test(gstin)) return false;
  if (!isValidStateCode(gstin.slice(0, 2))) return false;
  return gstinChecksum(gstin.slice(0, 14)) === gstin[14];
}

/** State code embedded in a VALID GSTIN, else null. */
export function stateCodeFromGstin(raw: string | null | undefined): string | null {
  return isValidGstin(raw) ? normalizeGstin(raw)!.slice(0, 2) : null;
}
