import { matchLegacyHcf } from './legacy-barcode.matcher';

const h = (hcfCode: string, hcfId = `id-${hcfCode}`) => ({ hcfId, hcfCode, companyId: 'c1' });

describe('matchLegacyHcf (same rule as the single-scan lookup)', () => {
  it('matches the HCF whose code is a prefix of the barcode', () => {
    expect(matchLegacyHcf('HCF001000042', [h('HCF001'), h('XYZ')])?.hcfCode).toBe('HCF001');
  });
  it('prefers the longest matching code', () => {
    expect(matchLegacyHcf('HCF001000042', [h('HCF'), h('HCF001'), h('HCF0')])?.hcfCode).toBe('HCF001');
  });
  it('returns null when nothing matches or the list is empty', () => {
    expect(matchLegacyHcf('ABC123456', [h('HCF001')])).toBeNull();
    expect(matchLegacyHcf('ABC123456', [])).toBeNull();
  });
  it('is case-sensitive, like startsWith in the lookup', () => {
    expect(matchLegacyHcf('hcf001000042', [h('HCF001')])).toBeNull();
  });
  it('does not mutate the input list', () => {
    const list = [h('A'), h('ABC'), h('AB')];
    matchLegacyHcf('ABCDE', list);
    expect(list.map((x) => x.hcfCode)).toEqual(['A', 'ABC', 'AB']);
  });
});
