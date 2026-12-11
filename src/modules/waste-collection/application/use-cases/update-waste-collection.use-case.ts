import { Injectable, Inject } from '@nestjs/common';
import { IWasteCollectionRepository, WASTE_COLLECTION_REPOSITORY_TOKEN } from '../../domain/interfaces/waste-collection.repository.interface';
import { WasteCollection } from '../../domain/entities/waste-collection.domain.entity';
import { UpdateWasteCollectionDto } from '../dto/update-waste-collection.dto';
import { WasteCollectionNotFoundException, WasteCollectionReadOnlyException } from '../../domain/exceptions/waste-collection.exceptions';
import { CollectionStatus } from '../../infrastructure/transaction/waste-collection.entity';
import { centsToKg, parseWeightToCents } from '../services/bulk-weight.util';
import { assertNoReservedMarkerText, notesForUpdate } from '../services/bulk-batch-marker.util';

@Injectable()
export class UpdateWasteCollectionUseCase {
  constructor(
    @Inject(WASTE_COLLECTION_REPOSITORY_TOKEN)
    private readonly wasteCollectionRepository: IWasteCollectionRepository,
  ) {}

  async execute(
    wasteCollectionId: string,
    updateWasteCollectionDto: UpdateWasteCollectionDto,
    modifiedBy?: string,
  ): Promise<WasteCollection> {
    // Edit weight rule: at least 0.01 KG, at most 2 decimals; empty / zero / negative / invalid are refused, never rounded.
    // (A request that does not send a weight at all, e.g. a status-only change, is unaffected.)
    if (updateWasteCollectionDto.weightKg !== undefined) {
      updateWasteCollectionDto.weightKg = Number(centsToKg(parseWeightToCents(updateWasteCollectionDto.weightKg)));
    }

    // Notes are USER text only: reserved batch-marker text is refused (400) before anything is read or written.
    assertNoReservedMarkerText(updateWasteCollectionDto.notes);

    const wasteCollection = await this.wasteCollectionRepository.findById(wasteCollectionId);
    if (!wasteCollection) {
      throw new WasteCollectionNotFoundException(wasteCollectionId);
    }

    // Check if collection can be edited
    if (!wasteCollection.canEdit()) {
      throw new WasteCollectionReadOnlyException(wasteCollection.status);
    }

    // A record that belongs to a Bulk Collection batch keeps its original system marker, whatever the user text becomes.
    if (updateWasteCollectionDto.notes !== undefined) {
      updateWasteCollectionDto.notes = notesForUpdate(wasteCollection.notes, updateWasteCollectionDto.notes);
    }

    // If status is being changed to COLLECTED and weight is provided, mark as collected
    if (updateWasteCollectionDto.status === CollectionStatus.COLLECTED && updateWasteCollectionDto.weightKg) {
      wasteCollection.markAsCollected(
        updateWasteCollectionDto.collectedBy || modifiedBy || '',
        updateWasteCollectionDto.weightKg,
      );
    } else {
      wasteCollection.update({
        weightKg: updateWasteCollectionDto.weightKg,
        status: updateWasteCollectionDto.status,
        collectedBy: updateWasteCollectionDto.collectedBy,
        notes: updateWasteCollectionDto.notes,
        modifiedBy: modifiedBy || null,
      });
    }

    return this.wasteCollectionRepository.update(wasteCollectionId, wasteCollection);
  }
}
