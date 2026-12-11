import { IsUUID, IsString, IsEnum } from 'class-validator';
import { BarcodeType, ColorBlock } from '../../infrastructure/transaction/barcode-label.entity';

/**
 * Request for the Generate Bag feature (used by both the availability check and the generation).
 * The start / end barcodes are strings because they are typed or scanned; they are parsed and range-checked by the
 * use cases (digits only, at most 13 characters, fits the integer sequence column).
 */
export class BarcodeBagDto {
  @IsUUID()
  companyId: string;

  @IsUUID()
  hcfId: string;

  @IsString()
  startBarcode: string;

  @IsString()
  endBarcode: string;

  @IsEnum(BarcodeType)
  barcodeType: BarcodeType;

  @IsEnum(ColorBlock)
  colorBlock: ColorBlock;
}
