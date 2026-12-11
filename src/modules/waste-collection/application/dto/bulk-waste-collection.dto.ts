import { Allow, IsArray, IsDefined, IsOptional, IsString, IsUUID } from 'class-validator';

/**
 * Bulk Waste Collection requests. The weight is kept as sent (string or number) and validated by bulk-weight.util: it must
 * never be converted or rounded before that. The server derives every allocation itself; no per-barcode weight is accepted.
 */
export class BulkValidateRequestDto {
  @IsUUID()
  companyId: string;

  @IsUUID()
  hcfId: string;

  /** Scan order matters: the first valid barcode fixes the batch colour and receives any extra cent. */
  @IsArray()
  @IsString({ each: true })
  barcodes: string[];

  /** Optional for validation: when present the allocation preview is returned. */
  @IsOptional()
  @Allow()
  totalWeightKg?: string | number | null;

  @IsOptional()
  @IsString()
  collectionDate?: string;
}

export class BulkCreateRequestDto {
  @IsUUID()
  companyId: string;

  @IsUUID()
  hcfId: string;

  /** The collection date chosen by the operator, YYYY-MM-DD; used for every record of the batch. */
  @IsDefined()
  @IsString()
  collectionDate: string;

  @IsArray()
  @IsString({ each: true })
  barcodes: string[];

  @IsDefined()
  @Allow()
  totalWeightKg: string | number;

  /** Optional free text for the records. It may not contain the reserved "BULK:" marker text. */
  @IsOptional()
  @IsString()
  notes?: string | null;
}
