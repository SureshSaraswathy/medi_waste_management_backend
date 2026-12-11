import { Inject, Injectable, ServiceUnavailableException } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource, In } from 'typeorm';
import { randomUUID } from 'crypto';
import { BulkCreateRequestDto } from '../dto/bulk-waste-collection.dto';
import { IWasteCollectionRepository, WASTE_COLLECTION_REPOSITORY_TOKEN } from '../../domain/interfaces/waste-collection.repository.interface';
import { WasteCollection } from '../../domain/entities/waste-collection.domain.entity';
import { CollectionStatus, WasteColor } from '../../infrastructure/transaction/waste-collection.entity';
import { BarcodeLabelEntity, BarcodeStatus } from '../../../barcode-label/infrastructure/transaction/barcode-label.entity';
import { BarcodeReuseGuard } from '../services/barcode-reuse.guard';
import { allocateEqually, centsToKg, MAX_BULK_BARCODES, parseWeightToCents } from '../services/bulk-weight.util';
import { assertNoReservedMarkerText, buildBatchMarker, composeNotesWithMarker, generateBatchId } from '../services/bulk-batch-marker.util';
import {
  assertBarcodeCount, assertNoDuplicateBarcodes, assertTenantScope, batchReference, BULK_ERROR, normalizeBarcodes, parseCollectionDate,
} from '../services/bulk-collection.shared';

export interface BulkCreateResult {
  batchId: string;
  batchReference: string;
  companyId: string;
  hcfId: string;
  wasteColor: string;
  collectionDate: string;
  barcodeCount: number;
  totalWeightKg: string;
  status: string;
  records: { id: string; barcode: string; weightKg: string; status: string }[];
}

/**
 * POST /waste-collections/bulk - saves a whole batch or nothing.
 *   1. request structure, weight, barcode count and duplicates are checked BEFORE any transaction;
 *   2. ONE transaction: 3 s lock timeout / 15 s statement timeout, label rows locked FOR UPDATE in sorted order, every rule
 *      re-validated inside the locks (BarcodeReuseGuard), the allocation is calculated by the server (never taken from the
 *      client), one multi-row insert (Pending, the operator's date, the batch marker), the labels set to Collected, commit;
 *   3. any failure rolls everything back: no collection rows, no marker, labels still Active.
 */
@Injectable()
export class CreateBulkCollectionUseCase {
  constructor(
    @Inject(WASTE_COLLECTION_REPOSITORY_TOKEN)
    private readonly wasteCollectionRepository: IWasteCollectionRepository,
    private readonly barcodeReuseGuard: BarcodeReuseGuard,
    @InjectDataSource('transaction')
    private readonly dataSource: DataSource,
  ) {}

  async execute(dto: BulkCreateRequestDto, scopeCompanyId: string | undefined, createdBy?: string): Promise<BulkCreateResult> {
    // ---- 1. before any transaction
    assertTenantScope(scopeCompanyId, dto.companyId);
    const { text: collectionDateText, date: collectionDate } = parseCollectionDate(dto.collectionDate);
    const barcodes = normalizeBarcodes(dto.barcodes);
    assertBarcodeCount(barcodes);
    assertNoDuplicateBarcodes(barcodes);
    const totalCents = parseWeightToCents(dto.totalWeightKg);
    const allocationsCents = allocateEqually(totalCents, barcodes.length); // rejects below 0.01 KG per barcode
    const userNotes = dto.notes ?? null;
    assertNoReservedMarkerText(userNotes);

    // ---- 2. one guarded transaction
    return this.barcodeReuseGuard.runGuarded(
      this.dataSource,
      { barcodes, companyId: dto.companyId, hcfId: dto.hcfId, maxBarcodes: MAX_BULK_BARCODES },
      async ({ manager, labels, wasteColor }) => {
        const batchId = generateBatchId(); // inside the transaction: it exists only if the batch is saved
        const notes = composeNotesWithMarker(userNotes, buildBatchMarker({ batchId, totalCents, count: barcodes.length }));
        const colour = wasteColor as WasteColor;

        const records = labels.map((label, i) =>
          WasteCollection.create({
            wasteCollectionId: randomUUID(),
            barcode: label.barcodeValue,
            collectionDate,
            companyId: dto.companyId,
            hcfId: dto.hcfId,
            wasteColor: colour,
            weightKg: Number(centsToKg(allocationsCents[i])),
            status: CollectionStatus.PENDING,
            notes,
            createdBy: createdBy || null,
          }),
        );
        await this.wasteCollectionRepository.createManyWithin(records, manager);

        const updated = await manager.update(
          BarcodeLabelEntity,
          { barcodeLabelId: In(labels.map((l) => l.barcodeLabelId as string)) },
          { status: BarcodeStatus.COLLECTED, modifiedBy: createdBy || null, modifiedOn: new Date() },
        );
        if (updated?.affected !== labels.length) {
          // never commit a batch whose labels were not all marked: the whole transaction rolls back
          throw new ServiceUnavailableException({
            structuredError: true,
            success: false,
            code: BULK_ERROR.SAVE_INCOMPLETE,
            message: 'The batch could not be completed. Nothing was saved. Please try again.',
          });
        }

        return {
          batchId,
          batchReference: batchReference(batchId, collectionDateText),
          companyId: dto.companyId,
          hcfId: dto.hcfId,
          wasteColor: colour,
          collectionDate: collectionDateText,
          barcodeCount: records.length,
          totalWeightKg: centsToKg(totalCents),
          status: CollectionStatus.PENDING,
          records: records.map((r, i) => ({ id: r.wasteCollectionId, barcode: r.barcode, weightKg: centsToKg(allocationsCents[i]), status: r.status })),
        };
      },
    );
  }
}
