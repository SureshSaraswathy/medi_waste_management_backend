import { WasteCollection } from '../entities/waste-collection.domain.entity';

export const WASTE_COLLECTION_REPOSITORY_TOKEN = 'WASTE_COLLECTION_REPOSITORY';

export interface IWasteCollectionRepository {
  create(wasteCollection: WasteCollection): Promise<WasteCollection>;
  /** Insert inside an already-open transaction (the caller commits or rolls back). `transactionManager` is the TypeORM EntityManager of that transaction. */
  createWithin(wasteCollection: WasteCollection, transactionManager: unknown): Promise<WasteCollection>;
  /** One multi-row insert inside an already-open transaction (Bulk Collection). */
  createManyWithin(wasteCollections: WasteCollection[], transactionManager: unknown): Promise<void>;
  findById(wasteCollectionId: string): Promise<WasteCollection | null>;
  findAll(): Promise<WasteCollection[]>;
  findByBarcodeAndDate(barcode: string, date: Date): Promise<WasteCollection | null>;
  findByDateRange(startDate: Date, endDate: Date): Promise<WasteCollection[]>;
  findByDate(date: Date): Promise<WasteCollection[]>;
  findByHcf(hcfId: string, startDate?: Date, endDate?: Date): Promise<WasteCollection[]>;
  findByCompany(companyId: string, startDate?: Date, endDate?: Date): Promise<WasteCollection[]>;
  findByStatus(status: string): Promise<WasteCollection[]>;
  findByRouteAssignment(routeAssignmentId: string): Promise<WasteCollection[]>;
  update(wasteCollectionId: string, wasteCollection: WasteCollection): Promise<WasteCollection>;
  softDelete(wasteCollectionId: string): Promise<void>;
}
