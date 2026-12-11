import { Injectable } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource } from 'typeorm';
import { assertBatchId, batchLikePattern, batchNotFound, BATCH_RECORDS_SQL, BatchSummary, summarizeBatch } from '../services/bulk-collection.shared';

/**
 * GET /waste-collections/bulk/:batchId - the batch with its original and current totals and every record (deleted ones are
 * listed and flagged). A batch of another customer answers exactly like one that does not exist.
 */
@Injectable()
export class GetBulkCollectionUseCase {
  constructor(
    @InjectDataSource('transaction')
    private readonly dataSource: DataSource,
  ) {}

  async execute(batchId: string, scopeCompanyId: string | undefined): Promise<BatchSummary> {
    assertBatchId(batchId);
    const rows: any[] = await this.dataSource.query(BATCH_RECORDS_SQL, [batchLikePattern(batchId)]);
    const summary = summarizeBatch(batchId, rows);
    if (!summary || (scopeCompanyId && summary.companyId !== scopeCompanyId)) {
      throw batchNotFound();
    }
    return summary;
  }
}
