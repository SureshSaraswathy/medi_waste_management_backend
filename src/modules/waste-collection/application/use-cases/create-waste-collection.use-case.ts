import { ConflictException, Injectable, Inject } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource } from 'typeorm';
import { IWasteCollectionRepository, WASTE_COLLECTION_REPOSITORY_TOKEN } from '../../domain/interfaces/waste-collection.repository.interface';
import { WasteCollection } from '../../domain/entities/waste-collection.domain.entity';
import { CreateWasteCollectionDto } from '../dto/create-waste-collection.dto';
import { IHcfRepository, HCF_REPOSITORY_TOKEN } from '../../../hcf/domain/interfaces/hcf.repository.interface';
import { matchLegacyHcf } from '../services/legacy-barcode.matcher';
import { BarcodeNotFoundException, DuplicateCollectionException } from '../../domain/exceptions/waste-collection.exceptions';
import { CollectionStatus } from '../../infrastructure/transaction/waste-collection.entity';
import { BarcodeLabelEntity, BarcodeStatus } from '../../../barcode-label/infrastructure/transaction/barcode-label.entity';
import { BarcodeReuseGuard } from '../services/barcode-reuse.guard';
import { assertNoReservedMarkerText } from '../services/bulk-batch-marker.util';
import { randomUUID } from 'crypto';

/**
 * Single-scan collection create.
 *
 * Permanent no-reuse: a barcode that has ANY earlier collection record (any date, soft-deleted included) is refused.
 * The check, the collection insert and the label status update are ONE transaction guarded by BarcodeReuseGuard:
 *   - label-backed barcode: its barcode_labels row is locked FOR UPDATE and validated (Active, same company / HCF / colour);
 *   - legacy barcode (no label row): the existing fallback is kept; the barcode is serialised with an advisory lock.
 * Either everything commits or nothing does: a barcode is never left Collected without its collection record, or vice versa.
 */
@Injectable()
export class CreateWasteCollectionUseCase {
  constructor(
    @Inject(WASTE_COLLECTION_REPOSITORY_TOKEN)
    private readonly wasteCollectionRepository: IWasteCollectionRepository,
    @Inject(HCF_REPOSITORY_TOKEN)
    private readonly hcfRepository: IHcfRepository,
    private readonly barcodeReuseGuard: BarcodeReuseGuard,
    @InjectDataSource('transaction')
    private readonly dataSource: DataSource,
  ) {}

  async execute(createWasteCollectionDto: CreateWasteCollectionDto, createdBy?: string): Promise<WasteCollection> {
    // Only Bulk Collection may create batch markers: reserved marker text in user notes is refused (400).
    assertNoReservedMarkerText(createWasteCollectionDto.notes);

    const collectionDate = new Date(createWasteCollectionDto.collectionDate);

    // Same barcode on the same date: keep the existing, specific message (the guard below also covers every other date).
    const existingCollection = await this.wasteCollectionRepository.findByBarcodeAndDate(
      createWasteCollectionDto.barcode,
      collectionDate,
    );
    if (existingCollection) {
      throw new DuplicateCollectionException(
        createWasteCollectionDto.barcode,
        createWasteCollectionDto.collectionDate,
      );
    }

    return this.barcodeReuseGuard.runGuarded(
      this.dataSource,
      {
        barcodes: [createWasteCollectionDto.barcode],
        companyId: createWasteCollectionDto.companyId,
        hcfId: createWasteCollectionDto.hcfId,
        wasteColor: createWasteCollectionDto.wasteColor,
        maxBarcodes: 1,
        allowLegacyWithoutLabel: true,
      },
      async ({ manager, labels }) => {
        const label = labels[0];
        if (label.legacy) {
          await this.assertLegacyBarcodeBelongsToRequest(label.barcodeValue, createWasteCollectionDto);
        }
        const wasteCollection = WasteCollection.create({
          wasteCollectionId: randomUUID(),
          barcode: label.barcodeValue,
          collectionDate,
          companyId: createWasteCollectionDto.companyId,
          hcfId: createWasteCollectionDto.hcfId,
          wasteColor: createWasteCollectionDto.wasteColor,
          weightKg: createWasteCollectionDto.weightKg,
          status: createWasteCollectionDto.status || CollectionStatus.PENDING,
          routeAssignmentId: createWasteCollectionDto.routeAssignmentId,
          collectedBy: createWasteCollectionDto.collectedBy,
          notes: createWasteCollectionDto.notes,
          createdBy: createdBy || null,
        });
        const saved = await this.wasteCollectionRepository.createWithin(wasteCollection, manager);

        // label-backed barcode: mark the label Collected in the SAME transaction (a legacy barcode has no label to update)
        if (!label.legacy) {
          await manager.update(
            BarcodeLabelEntity,
            { barcodeLabelId: label.barcodeLabelId },
            { status: BarcodeStatus.COLLECTED, modifiedBy: createdBy || null, modifiedOn: new Date() },
          );
        }
        return saved;
      },
    );
  }

  /**
   * Existing legacy rule (same as the barcode lookup): with no label row, the barcode belongs to the HCF whose code is its
   * longest prefix. The request must name that HCF and its company, otherwise the barcode is refused.
   */
  private async assertLegacyBarcodeBelongsToRequest(barcode: string, dto: CreateWasteCollectionDto): Promise<void> {
    const matched = matchLegacyHcf(barcode, await this.hcfRepository.findAll());
    if (!matched) {
      throw new BarcodeNotFoundException(barcode);
    }
    if (matched.hcfId !== dto.hcfId || matched.companyId !== dto.companyId) {
      throw new ConflictException({
        structuredError: true,
        success: false,
        code: 'BARCODE_NOT_ELIGIBLE',
        message: `${barcode}: Barcode belongs to a different HCF or company. Nothing was saved.`,
      });
    }
  }
}
