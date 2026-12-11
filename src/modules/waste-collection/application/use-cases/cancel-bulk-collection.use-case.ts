import { ConflictException, Injectable } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource } from 'typeorm';
import { BarcodeReuseGuard } from '../services/barcode-reuse.guard';
import {
  assertBatchId, batchLikePattern, batchNotFound, BATCH_RECORDS_LOCK_SQL, BULK_ERROR, CANCEL_BATCH_SQL, rowsOfBatch,
} from '../services/bulk-collection.shared';

export interface BulkCancelResult {
  batchId: string;
  cancelledCount: number;
  barcodes: string[];
}

/**
 * POST /waste-collections/bulk/:batchId/cancel - soft-deletes every record of a batch in ONE transaction, only if all of its
 * remaining records are still Pending. The barcodes stay permanently unavailable (their labels remain Collected and their
 * collection history is kept). Nothing is changed when the batch is not eligible.
 */
@Injectable()
export class CancelBulkCollectionUseCase {
  constructor(
    private readonly barcodeReuseGuard: BarcodeReuseGuard,
    @InjectDataSource('transaction')
    private readonly dataSource: DataSource,
  ) {}

  async execute(batchId: string, scopeCompanyId: string | undefined, cancelledBy?: string): Promise<BulkCancelResult> {
    assertBatchId(batchId);
    const runner = this.dataSource.createQueryRunner();
    await runner.connect();
    try {
      await runner.startTransaction('READ COMMITTED');
      await this.barcodeReuseGuard.applyTimeouts(runner); // 3 s lock timeout, 15 s statement timeout

      // lock every record of the batch first (fixed order), then decide on what is really there
      const rows = rowsOfBatch(await runner.query(BATCH_RECORDS_LOCK_SQL, [batchLikePattern(batchId)]), batchId);
      if (!rows.length || (scopeCompanyId && rows.some((r) => r.company_id !== scopeCompanyId))) {
        throw batchNotFound();
      }
      const active = rows.filter((r) => !r.is_deleted);
      if (!active.length) {
        throw new ConflictException({ structuredError: true, success: false, code: BULK_ERROR.ALREADY_CANCELLED, message: 'This batch is already cancelled.' });
      }
      const blocking = active.filter((r) => r.status !== 'Pending');
      if (blocking.length) {
        throw new ConflictException({
          structuredError: true,
          success: false,
          code: BULK_ERROR.NOT_CANCELLABLE,
          message: `This batch cannot be cancelled because ${blocking.length} record(s) are no longer Pending (${[...new Set(blocking.map((r) => r.status))].join(', ')}). Nothing was changed.`,
          notPending: blocking.map((r) => ({ barcode: r.barcode, status: r.status })),
        });
      }

      await runner.query(CANCEL_BATCH_SQL, [active.map((r) => r.waste_collection_id), cancelledBy || null]);
      await runner.commitTransaction();
      return { batchId, cancelledCount: active.length, barcodes: active.map((r) => r.barcode) };
    } catch (error) {
      if (runner.isTransactionActive) {
        try {
          await runner.rollbackTransaction();
        } catch {
          // the original error is the one worth reporting
        }
      }
      throw BarcodeReuseGuard.mapDbError(error) ?? error;
    } finally {
      await runner.release();
    }
  }
}
