import {
  Controller,
  Post,
  Body,
  HttpCode,
  HttpStatus,
  UseGuards,
  UseInterceptors,
  Request,
} from '@nestjs/common';
import { CheckBagRangeUseCase } from '../application/use-cases/check-bag-range.use-case';
import { GenerateBagLabelsUseCase } from '../application/use-cases/generate-bag-labels.use-case';
import { BarcodeBagDto } from '../application/dto/barcode-bag.dto';
import { RequirePermissions } from '../../auth/decorators/require-permissions.decorator';
import { PermissionsGuard } from '../../auth/guards/permissions.guard';
import { JwtAuthGuard } from '../../auth/guards/jwt-auth.guard';
import { AuditLogInterceptor } from '../../user/presentation/interceptors/audit-log.interceptor';

/**
 * Generate Bag. Separate from BarcodeLabelController (Generate Labels) so the existing endpoints are untouched.
 * Both routes use the existing BARCODE_LABEL_CREATE permission (generating needs it, and so does checking a range
 * to generate), which also maps both routes to the existing "Generate labels" entitlement feature.
 */
@Controller('barcode-bags')
@UseGuards(JwtAuthGuard, PermissionsGuard)
@UseInterceptors(AuditLogInterceptor)
export class BarcodeBagController {
  constructor(
    private readonly checkBagRangeUseCase: CheckBagRangeUseCase,
    private readonly generateBagLabelsUseCase: GenerateBagLabelsUseCase,
  ) {}

  /** Validate the range and report every barcode that already exists. Writes nothing. */
  @Post('check')
  @HttpCode(HttpStatus.OK)
  @RequirePermissions('BARCODE_LABEL_CREATE')
  async check(@Body() dto: BarcodeBagDto, @Request() req: any) {
    const data = await this.checkBagRangeUseCase.execute(dto, req.user);
    return {
      success: true,
      data,
      message: data.available
        ? `All ${data.count} barcode(s) are available`
        : `${data.duplicateCount} barcode(s) in this range already exist`,
    };
  }

  /** Generate the range into barcode_labels. Re-validates inside a locked transaction; never relies on the UI check. */
  @Post()
  @HttpCode(HttpStatus.CREATED)
  @RequirePermissions('BARCODE_LABEL_CREATE')
  async generate(@Body() dto: BarcodeBagDto, @Request() req: any) {
    const result = await this.generateBagLabelsUseCase.execute(dto, req.user);
    return {
      success: true,
      data: result.labels,
      meta: { lastSequenceBefore: result.lastSequenceBefore, aboveLastSequence: result.aboveLastSequence },
      message: `${result.labels.length} bag barcode label(s) generated successfully`,
    };
  }
}
