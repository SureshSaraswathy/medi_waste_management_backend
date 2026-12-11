/**
 * The existing legacy barcode rule of the single-scan lookup (LookupBarcodeUseCase), kept as ONE pure function so the create
 * path can apply exactly the same rule on the server: a barcode that has no barcode_labels row belongs to the HCF whose
 * code is the LONGEST prefix of the barcode. Nothing here is new: it mirrors lookup-barcode.use-case.ts line for line.
 */
export interface LegacyHcfCandidate {
  hcfId: string;
  hcfCode: string;
  companyId: string;
}

export function matchLegacyHcf<T extends LegacyHcfCandidate>(barcode: string, hcfs: T[]): T | null {
  const sorted = hcfs
    .map((hcf) => ({ hcf, length: hcf.hcfCode.length }))
    .sort((a, b) => b.length - a.length); // longest code first = most specific match
  for (const candidate of sorted) {
    if (barcode.startsWith(candidate.hcf.hcfCode)) {
      return candidate.hcf;
    }
  }
  return null;
}
