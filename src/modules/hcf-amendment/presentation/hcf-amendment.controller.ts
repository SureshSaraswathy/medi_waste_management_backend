import {
  Controller,
  Get,
  Post,
  Put,
  Delete,
  Body,
  Param,
  Query,
  HttpCode,
  HttpStatus,
  UseGuards,
  UseInterceptors,
  Request,
} from '@nestjs/common';
import { CreateHcfAmendmentUseCase } from '../application/use-cases/create-hcf-amendment.use-case';
import { GetHcfAmendmentUseCase } from '../application/use-cases/get-hcf-amendment.use-case';
import { GetAllHcfAmendmentsUseCase } from '../application/use-cases/get-all-hcf-amendments.use-case';
import { UpdateHcfAmendmentUseCase } from '../application/use-cases/update-hcf-amendment.use-case';
import { DeleteHcfAmendmentUseCase } from '../application/use-cases/delete-hcf-amendment.use-case';
import { CreateHcfAmendmentDto } from '../application/dto/create-hcf-amendment.dto';
import { UpdateHcfAmendmentDto } from '../application/dto/update-hcf-amendment.dto';
import { HcfAmendmentResponseDto } from '../application/dto/hcf-amendment-response.dto';
import { RequirePermissions } from '../../auth/decorators/require-permissions.decorator';
import { EntitlementService } from '../../entitlement/application/entitlement.service';
import { TenantOwnershipService } from '../../entitlement/application/tenant-ownership.service';
import { PermissionsGuard } from '../../auth/guards/permissions.guard';
import { JwtAuthGuard } from '../../auth/guards/jwt-auth.guard';
import { AuditLogInterceptor } from '../../user/presentation/interceptors/audit-log.interceptor';

@Controller('hcf-amendments')
@UseGuards(JwtAuthGuard, PermissionsGuard)
@UseInterceptors(AuditLogInterceptor)
export class HcfAmendmentController {
  constructor(
    private readonly createHcfAmendmentUseCase: CreateHcfAmendmentUseCase,
    private readonly getHcfAmendmentUseCase: GetHcfAmendmentUseCase,
    private readonly getAllHcfAmendmentsUseCase: GetAllHcfAmendmentsUseCase,
    private readonly updateHcfAmendmentUseCase: UpdateHcfAmendmentUseCase,
    private readonly deleteHcfAmendmentUseCase: DeleteHcfAmendmentUseCase,
    private readonly entitlements: EntitlementService,
    private readonly ownership: TenantOwnershipService,
  ) {}

  @Post()
  @HttpCode(HttpStatus.CREATED)
  @RequirePermissions('HCF_AMENDMENT_CREATE')
  async create(@Body() createHcfAmendmentDto: CreateHcfAmendmentDto, @Request() req: any) {
    // the HCF the amendment is attached to must be the caller's (an amendment is owned through its HCF)
    await this.assertOwnsHcf(req.user, createHcfAmendmentDto.hcfId, 'POST /hcf-amendments');
    const hcfAmendment = await this.createHcfAmendmentUseCase.execute(
      createHcfAmendmentDto,
      req.user?.userId,
    );
    return {
      success: true,
      data: this.toResponseDto(hcfAmendment),
      message: 'HCF Amendment created successfully',
    };
  }

  @Get()
  @RequirePermissions('HCF_AMENDMENT_VIEW')
  async findAll(@Query('hcfId') hcfId?: string, @Query('activeOnly') activeOnly?: string, @Request() req?: any) {
    if (hcfId) await this.assertOwnsHcf(req?.user, hcfId, 'GET /hcf-amendments');
    const companyId = await this.entitlements.resolveTenant(req?.user, undefined, 'GET /hcf-amendments');
    const hcfAmendments = await this.getAllHcfAmendmentsUseCase.execute(hcfId, activeOnly === 'true', companyId);
    return {
      success: true,
      data: hcfAmendments.map((h) => this.toResponseDto(h)),
      message: 'HCF Amendments retrieved successfully',
    };
  }

  private async assertOwnsHcf(user: any, hcfId: string, route: string): Promise<void> {
    const owners = await this.ownership.ownersOfRefs('hcf', [hcfId]);
    // an unknown HCF is left to the use case (404 / 400 as before); a known one must belong to the caller
    if (owners.has(hcfId)) await this.entitlements.assertOwnsRecord(user, owners.get(hcfId), route, 'hcf');
  }

  @Get(':id')
  @RequirePermissions('HCF_AMENDMENT_VIEW')
  async findOne(@Param('id') id: string) {
    const hcfAmendment = await this.getHcfAmendmentUseCase.execute(id);
    return {
      success: true,
      data: this.toResponseDto(hcfAmendment),
      message: 'HCF Amendment retrieved successfully',
    };
  }

  @Put(':id')
  @RequirePermissions('HCF_AMENDMENT_EDIT')
  async update(
    @Param('id') id: string,
    @Body() updateHcfAmendmentDto: UpdateHcfAmendmentDto,
    @Request() req: any,
  ) {
    const hcfAmendment = await this.updateHcfAmendmentUseCase.execute(
      id,
      updateHcfAmendmentDto,
      req.user?.userId,
    );
    return {
      success: true,
      data: this.toResponseDto(hcfAmendment),
      message: 'HCF Amendment updated successfully',
    };
  }

  @Delete(':id')
  @HttpCode(HttpStatus.NO_CONTENT)
  @RequirePermissions('HCF_AMENDMENT_DELETE')
  async remove(@Param('id') id: string, @Request() req: any) {
    await this.deleteHcfAmendmentUseCase.execute(id, req.user?.userId);
  }

  private toResponseDto(hcfAmendment: any): HcfAmendmentResponseDto {
    return {
      id: hcfAmendment.hcfAmendmentId,
      hcfId: hcfAmendment.hcfId,
      amendmentType: hcfAmendment.amendmentType,
      amendmentDate: hcfAmendment.amendmentDate,
      description: hcfAmendment.description || undefined,
      status: hcfAmendment.amendmentStatus || undefined,
      approvedBy: hcfAmendment.approvedBy || undefined,
      approvedDate: hcfAmendment.approvedDate || undefined,
      createdBy: hcfAmendment.createdBy,
      createdOn: hcfAmendment.createdOn.toISOString(),
      modifiedBy: hcfAmendment.modifiedBy,
      modifiedOn: hcfAmendment.modifiedOn.toISOString(),
    };
  }
}
