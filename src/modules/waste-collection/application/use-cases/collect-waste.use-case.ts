import { Injectable, Inject } from '@nestjs/common';
import { IWasteCollectionRepository, WASTE_COLLECTION_REPOSITORY_TOKEN } from '../../domain/interfaces/waste-collection.repository.interface';
import { WasteCollection } from '../../domain/entities/waste-collection.domain.entity';
import { WasteCollectionNotFoundException, WasteCollectionReadOnlyException } from '../../domain/exceptions/waste-collection.exceptions';
import { CollectionStatus } from '../../infrastructure/transaction/waste-collection.entity';
import { centsToKg, parseWeightToCents } from '../services/bulk-weight.util';

@Injectable()
export class CollectWasteUseCase {
  constructor(
    @Inject(WASTE_COLLECTION_REPOSITORY_TOKEN)
    private readonly wasteCollectionRepository: IWasteCollectionRepository,
  ) {}

  async execute(
    wasteCollectionId: string,
    weightKg: number,
    collectedBy: string,
  ): Promise<WasteCollection> {
    // Same weight rule as Edit: this endpoint is what the Edit Waste Collection screen calls.
    const validWeightKg = Number(centsToKg(parseWeightToCents(weightKg)));

    const wasteCollection = await this.wasteCollectionRepository.findById(wasteCollectionId);
    if (!wasteCollection) {
      throw new WasteCollectionNotFoundException(wasteCollectionId);
    }

    // Check if collection can be edited
    if (!wasteCollection.canEdit()) {
      throw new WasteCollectionReadOnlyException(wasteCollection.status);
    }

    // Mark as collected with weight
    wasteCollection.markAsCollected(collectedBy, validWeightKg);

    return this.wasteCollectionRepository.update(wasteCollectionId, wasteCollection);
  }
}
