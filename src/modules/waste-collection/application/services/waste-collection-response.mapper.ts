import { WasteCollectionResponseDto } from '../dto/waste-collection-response.dto';
import { batchFieldsOf, publicNotesOf } from './bulk-batch-marker.util';

/**
 * The ONE place that turns a waste collection into an API response (list, get, create, update, collect).
 * `notes` is the user's text only. A record that belongs to a Bulk Collection batch also carries three read-only fields
 * (batchId, batchTotal, batchCount); any other record has none of them, so its response is exactly what it was before.
 * The raw system marker never leaves the server.
 */
export function toWasteCollectionResponse(wasteCollection: any): WasteCollectionResponseDto {
  if (!wasteCollection) {
    throw new Error('WasteCollection is null or undefined');
  }

  const formatDateTime = (date: any): string => {
    if (!date) return new Date().toISOString();
    if (date instanceof Date) {
      return date.toISOString();
    }
    if (typeof date === 'string') {
      const parsed = new Date(date);
      if (isNaN(parsed.getTime())) {
        return new Date().toISOString();
      }
      return parsed.toISOString();
    }
    return new Date().toISOString();
  };

  const formatDate = (date: any): string => {
    if (!date) return new Date().toISOString().split('T')[0];
    if (date instanceof Date) {
      return date.toISOString().split('T')[0];
    }
    if (typeof date === 'string') {
      const parsed = new Date(date);
      if (isNaN(parsed.getTime())) {
        return new Date().toISOString().split('T')[0];
      }
      return parsed.toISOString().split('T')[0];
    }
    return new Date().toISOString().split('T')[0];
  };

  const wasteCollectionId = wasteCollection.id || wasteCollection.wasteCollectionId;
  if (!wasteCollectionId) {
    console.error('[WasteCollectionController] WasteCollection missing id:', wasteCollection);
    throw new Error('WasteCollection missing id property');
  }

  const batch = batchFieldsOf(wasteCollection.notes);

  return {
    id: wasteCollectionId,
    barcode: wasteCollection.barcode || '',
    collectionDate: formatDate(wasteCollection.collectionDate),
    companyId: wasteCollection.companyId || '',
    hcfId: wasteCollection.hcfId || '',
    wasteColor: wasteCollection.wasteColor || 'Yellow',
    weightKg: wasteCollection.weightKg || undefined,
    status: wasteCollection.status || 'Pending',
    routeAssignmentId: wasteCollection.routeAssignmentId || undefined,
    collectedBy: wasteCollection.collectedBy || undefined,
    collectedAt: wasteCollection.collectedAt ? formatDateTime(wasteCollection.collectedAt) : undefined,
    notes: publicNotesOf(wasteCollection.notes) || undefined,
    ...(batch ? { batchId: batch.batchId, batchTotal: batch.batchTotal, batchCount: batch.batchCount } : {}),
    createdBy: wasteCollection.createdBy || undefined,
    createdOn: formatDateTime(wasteCollection.createdOn),
    modifiedBy: wasteCollection.modifiedBy || undefined,
    modifiedOn: formatDateTime(wasteCollection.modifiedOn),
  };
}
