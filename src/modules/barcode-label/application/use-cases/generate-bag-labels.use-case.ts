import { Injectable } from '@nestjs/common';
import { DataSource } from 'typeorm';
import { InjectDataSource } from '@nestjs/typeorm';
import { randomUUID } from 'crypto';
import { BarcodeLabelEntity, BarcodeStatus } from '../../infrastructure/transaction/barcode-label.entity';
import { BarcodeBagDto } from '../dto/barcode-bag.dto';
import { CheckBagRangeUseCase } from './check-bag-range.use-case';
import {
  BAG_GENERATION_LOCK_KEY,
  BAG_LOCK_TIMEOUT_MS,
  BAG_STATEMENT_TIMEOUT_MS,
  duplicateConflict,
  findRangeDuplicates,
  getLastSequence,
  mapGenerationDbError,
  toBarcodeValue,
} from '../services/bag-range.util';

export interface BagLabelResult {
  id: string;
  hcfCode: string;
  hcfId: string;
  hcfName: string;
  companyId: string;
  sequenceNumber: number;
  barcodeValue: string;
  barcodeType: string;
  colorBlock: string;
  status: string;
  createdBy: string | null;
  createdOn: string;
}

/**
 * Generate Bag: creates the requested barcode range in the existing barcode_labels table.
 * Independent of GenerateBarcodeLabelsUseCase (which keeps using MAX(sequence)+1 unchanged).
 *
 * Fail-fast interlock:
 *  1. Fast pre-check of the WHOLE range, outside any lock and any transaction. An existing start, end or intermediate
 *     barcode stops the request immediately (409 BARCODE_ALREADY_EXISTS) without ever waiting for the lock.
 *  2. ONE transaction. SET LOCAL lock_timeout / statement_timeout bound every wait (transaction scoped: nothing leaks into
 *     the shared connection pool).
 *  3. Global transaction-level advisory lock. If another Generate Bag run holds it longer than the lock timeout the
 *     request stops with 409 GENERATION_IN_PROGRESS instead of waiting indefinitely.
 *  4. The WHOLE range is checked again inside the lock, so a run that finished meanwhile is seen.
 *  5. One multi-row INSERT, then COMMIT. Any error rolls back the entire batch: a partial range is never saved.
 * The existing uniqueness protection on barcode_value stays in place as the final guard (reported as BARCODE_CONFLICT),
 * which is also what decides a race with Generate Labels (that feature does not take this lock).
 */
@Injectable()
export class GenerateBagLabelsUseCase {
  constructor(
    @InjectDataSource('transaction')
    private readonly dataSource: DataSource,
    private readonly checkUseCase: CheckBagRangeUseCase,
  ) {}

  async execute(dto: BarcodeBagDto, user: any): Promise<{ labels: BagLabelResult[]; lastSequenceBefore: number; aboveLastSequence: boolean }> {
    const { range, hcf, company } = await this.checkUseCase.validateRequest(dto, user, 'POST /barcode-bags');
    const createdBy: string | null = user?.userId || null;

    // 1. Fail fast: do not queue for the lock when the answer is already "no".
    const early = await findRangeDuplicates(this.dataSource, range);
    if (early.total > 0) {
      throw duplicateConflict(early.duplicates, early.total);
    }

    const queryRunner = this.dataSource.createQueryRunner();
    await queryRunner.connect();
    try {
      await queryRunner.startTransaction();
      try {
        // 2. Bounded waiting. SET LOCAL cannot take bind parameters; the values are numeric constants.
        await queryRunner.query(`SET LOCAL lock_timeout = ${Math.trunc(BAG_LOCK_TIMEOUT_MS)}`);
        await queryRunner.query(`SET LOCAL statement_timeout = ${Math.trunc(BAG_STATEMENT_TIMEOUT_MS)}`);

        // 3. Global transaction-level lock (released automatically on COMMIT / ROLLBACK / connection loss).
        await queryRunner.query('SELECT pg_advisory_xact_lock($1)', [BAG_GENERATION_LOCK_KEY]);

        // 4. Re-check the complete range now that no other Generate Bag run can interleave.
        const locked = await findRangeDuplicates(queryRunner, range);
        if (locked.total > 0) {
          throw duplicateConflict(locked.duplicates, locked.total, true);
        }
        const lastSequenceBefore = await getLastSequence(queryRunner);

        // 5. Build every row, then insert them in ONE statement.
        const now = new Date();
        const entities: BarcodeLabelEntity[] = [];
        for (let seq = range.startSequence; seq <= range.endSequence; seq++) {
          const entity = new BarcodeLabelEntity();
          entity.barcodeLabelId = randomUUID();
          entity.hcfCode = hcf.hcfCode;
          entity.hcfId = hcf.hcfId;
          entity.companyId = company.companyId;
          entity.sequenceNumber = seq;
          entity.barcodeValue = toBarcodeValue(seq);
          entity.barcodeType = dto.barcodeType;
          entity.colorBlock = dto.colorBlock;
          entity.status = BarcodeStatus.ACTIVE;
          entity.createdBy = createdBy;
          entity.createdOn = now;
          entity.modifiedBy = null;
          entity.modifiedOn = now;
          entity.isDeleted = false;
          entities.push(entity);
        }
        await queryRunner.manager.insert(BarcodeLabelEntity, entities);
        await queryRunner.commitTransaction();

        return {
          lastSequenceBefore,
          aboveLastSequence: range.endSequence > lastSequenceBefore,
          labels: entities.map((e) => ({
            id: e.barcodeLabelId,
            hcfCode: e.hcfCode,
            hcfId: e.hcfId,
            hcfName: hcf.hcfName,
            companyId: e.companyId,
            sequenceNumber: e.sequenceNumber,
            barcodeValue: e.barcodeValue,
            barcodeType: e.barcodeType,
            colorBlock: e.colorBlock,
            status: e.status,
            createdBy: e.createdBy,
            createdOn: now.toISOString(),
          })),
        };
      } catch (error: any) {
        // Roll back the ENTIRE batch. A failed statement leaves the transaction aborted, so rollback is mandatory.
        if (queryRunner.isTransactionActive) {
          try {
            await queryRunner.rollbackTransaction();
          } catch {
            /* the connection is released below; the server aborts an open transaction when the connection ends */
          }
        }
        throw mapGenerationDbError(error) ?? error;
      }
    } finally {
      await queryRunner.release();
    }
  }
}
