import { Type } from 'class-transformer';
import { IsIn, IsInt, IsOptional, IsString, IsUUID, Matches, Max, MaxLength, Min } from 'class-validator';

export const BULK_BATCH_STATUSES = ['Pending', 'Collected', 'Partly Collected', 'Cancelled'] as const;
export type BulkBatchStatus = (typeof BULK_BATCH_STATUSES)[number];

/** Query string of GET /waste-collections/bulk. Every field is optional; the use case applies defaults and the real checks. */
export class ListBulkBatchesQueryDto {
  /** YYYY-MM-DD, inclusive. */
  @IsOptional()
  @Matches(/^\d{4}-\d{2}-\d{2}$/, { message: 'fromDate must be a date in the form YYYY-MM-DD' })
  fromDate?: string;

  @IsOptional()
  @Matches(/^\d{4}-\d{2}-\d{2}$/, { message: 'toDate must be a date in the form YYYY-MM-DD' })
  toDate?: string;

  @IsOptional()
  @IsUUID()
  companyId?: string;

  @IsOptional()
  @IsUUID()
  hcfId?: string;

  @IsOptional()
  @IsIn(BULK_BATCH_STATUSES as unknown as string[], { message: `status must be one of: ${BULK_BATCH_STATUSES.join(', ')}` })
  status?: BulkBatchStatus;

  /** Batch reference, barcode, company name / code or HCF name / code. */
  @IsOptional()
  @IsString()
  @MaxLength(100)
  search?: string;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(100000)
  page?: number;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(100)
  limit?: number;
}
