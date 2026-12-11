import { Injectable } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource } from 'typeorm';
import { BulkValidateRequestDto } from '../dto/bulk-waste-collection.dto';
import { BarcodeReuseGuard, ReuseViolation } from '../services/barcode-reuse.guard';
import { allocateWeights, MAX_BULK_BARCODES } from '../services/bulk-weight.util';
import { assertBarcodeCount, assertTenantScope, normalizeBarcodes } from '../services/bulk-collection.shared';

export interface BulkBarcodeCheck {
  barcode: string;
  valid: boolean;
  code?: string;
  message?: string;
}

export interface BulkValidationResult {
  /** True only when every barcode is acceptable AND a valid total was supplied: the batch could be saved as shown. */
  canSave: boolean;
  barcodesValid: boolean;
  wasteColor: string | null;
  barcodeCount: number;
  maxBarcodes: number;
  barcodes: BulkBarcodeCheck[];
  totalWeightKg?: string;
  allocations?: { barcode: string; weightKg: string }[];
  weightError?: { code: string; message: string };
}

/**
 * POST /waste-collections/bulk/validate - read only. Nothing is locked or written; the same BarcodeReuseGuard rules are applied
 * in a READ ONLY transaction that is always rolled back. The server alone calculates the allocation preview.
 */
@Injectable()
export class ValidateBulkCollectionUseCase {
  constructor(
    private readonly barcodeReuseGuard: BarcodeReuseGuard,
    @InjectDataSource('transaction')
    private readonly dataSource: DataSource,
  ) {}

  async execute(dto: BulkValidateRequestDto, scopeCompanyId: string | undefined): Promise<BulkValidationResult> {
    assertTenantScope(scopeCompanyId, dto.companyId);
    const barcodes = normalizeBarcodes(dto.barcodes);
    assertBarcodeCount(barcodes);

    const result = await this.barcodeReuseGuard.validateReadOnly(this.dataSource, {
      barcodes,
      companyId: dto.companyId,
      hcfId: dto.hcfId,
      maxBarcodes: MAX_BULK_BARCODES,
    });

    // one entry per scanned barcode, in scan order; a repeated barcode is flagged at its later occurrences
    const byBarcode = new Map<string, ReuseViolation[]>();
    for (const v of result.violations) byBarcode.set(v.barcode, [...(byBarcode.get(v.barcode) || []), v]);
    const seen = new Set<string>();
    const checks: BulkBarcodeCheck[] = barcodes.map((barcode) => {
      const violations = byBarcode.get(barcode) || [];
      const repeated = seen.has(barcode);
      seen.add(barcode);
      const v = repeated ? violations.find((x) => x.code === 'DUPLICATE_IN_REQUEST') : violations.find((x) => x.code !== 'DUPLICATE_IN_REQUEST');
      return v ? { barcode, valid: false, code: v.code, message: v.message } : { barcode, valid: true };
    });

    const out: BulkValidationResult = {
      canSave: false,
      barcodesValid: result.ok,
      wasteColor: result.wasteColor,
      barcodeCount: barcodes.length,
      maxBarcodes: MAX_BULK_BARCODES,
      barcodes: checks,
    };

    const total = dto.totalWeightKg;
    if (total !== undefined && total !== null && !(typeof total === 'string' && total.trim() === '')) {
      try {
        const allocation = allocateWeights(total, barcodes.length);
        out.totalWeightKg = allocation.totalKg;
        if (result.ok) out.allocations = barcodes.map((barcode, i) => ({ barcode, weightKg: allocation.allocationsKg[i] }));
        out.canSave = result.ok;
      } catch (error: any) {
        const body = typeof error?.getResponse === 'function' ? error.getResponse() : {};
        out.weightError = { code: body.code || 'INVALID_WEIGHT', message: body.message || 'Weight is not valid.' };
      }
    } else {
      out.weightError = { code: 'INVALID_WEIGHT', message: 'Weight is required.' };
    }
    return out;
  }
}
