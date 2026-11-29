import {
  Controller,
  Get,
  Post,
  Put,
  Delete,
  Body,
  Param,
  Query,
  UseGuards,
  UseInterceptors,
  Request,
  UploadedFile,
  HttpCode,
  HttpStatus,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { CreateFinBalanceUseCase } from '../application/use-cases/create-fin-balance.use-case';
import { UpdateFinBalanceUseCase } from '../application/use-cases/update-fin-balance.use-case';
import { BulkUploadFinBalanceUseCase } from '../application/use-cases/bulk-upload-fin-balance.use-case';
import { ExcelParserService } from '../application/services/excel-parser.service';
import { CreateFinBalanceDto } from '../application/dto/create-fin-balance.dto';
import { UpdateFinBalanceDto } from '../application/dto/update-fin-balance.dto';
import { FinBalanceResponseDto } from '../application/dto/fin-balance-response.dto';
import { RequirePermissions } from '../../auth/decorators/require-permissions.decorator';
import { PermissionsGuard } from '../../auth/guards/permissions.guard';
import { JwtAuthGuard } from '../../auth/guards/jwt-auth.guard';
import { AuditLogInterceptor } from '../../user/presentation/interceptors/audit-log.interceptor';
import { IFinBalanceRepository, FIN_BALANCE_REPOSITORY_TOKEN } from '../domain/interfaces/fin-balance.repository.interface';
import { Inject } from '@nestjs/common';
import { EntitlementService } from '../../entitlement/application/entitlement.service';
import { ICompanyRepository, COMPANY_REPOSITORY_TOKEN } from '../../company/domain/interfaces/company.repository.interface';
import { IHcfRepository, HCF_REPOSITORY_TOKEN } from '../../hcf/domain/interfaces/hcf.repository.interface';

@Controller('fin-balance')
@UseGuards(JwtAuthGuard, PermissionsGuard)
@UseInterceptors(AuditLogInterceptor)
export class FinBalanceController {
  constructor(
    @Inject(FIN_BALANCE_REPOSITORY_TOKEN)
    private readonly finBalanceRepository: IFinBalanceRepository,
    @Inject(COMPANY_REPOSITORY_TOKEN)
    private readonly companyRepository: ICompanyRepository,
    @Inject(HCF_REPOSITORY_TOKEN)
    private readonly hcfRepository: IHcfRepository,
    private readonly createFinBalanceUseCase: CreateFinBalanceUseCase,
    private readonly updateFinBalanceUseCase: UpdateFinBalanceUseCase,
    private readonly bulkUploadFinBalanceUseCase: BulkUploadFinBalanceUseCase,
    private readonly excelParserService: ExcelParserService,
    private readonly entitlements: EntitlementService,
  ) {}

  @Post()
  @HttpCode(HttpStatus.CREATED)
  @RequirePermissions('INVOICE_CREATE')
  async create(@Body() createDto: CreateFinBalanceDto, @Request() req: any) {
    const finBalance = await this.createFinBalanceUseCase.execute(
      createDto,
      req.user?.userId,
    );
    return {
      success: true,
      data: await this.toResponseDto(finBalance),
    };
  }

  @Put(':id')
  @RequirePermissions('INVOICE_CREATE')
  async update(
    @Param('id') id: string,
    @Body() updateDto: UpdateFinBalanceDto,
    @Request() req: any,
  ) {
    const finBalance = await this.updateFinBalanceUseCase.execute(
      id,
      updateDto,
      req.user?.userId,
    );
    return {
      success: true,
      data: await this.toResponseDto(finBalance),
    };
  }

  @Delete(':id')
  @HttpCode(HttpStatus.NO_CONTENT)
  @RequirePermissions('INVOICE_CREATE')
  async delete(@Param('id') id: string, @Request() req: any) {
    await this.finBalanceRepository.delete(id, req.user?.userId);
    return { success: true };
  }

  @Get()
  @RequirePermissions('INVOICE_VIEW')
  async findAll(@Query('companyId') companyId?: string) {
    const balances = companyId
      ? await this.finBalanceRepository.findByCompany(companyId)
      : await this.finBalanceRepository.findAll();

    const response = await Promise.all(
      balances.map(b => this.toResponseDto(b))
    );

    return {
      success: true,
      data: response,
    };
  }

  @Get(':id')
  @RequirePermissions('INVOICE_VIEW')
  async findOne(@Param('id') id: string) {
    const finBalance = await this.finBalanceRepository.findById(id);
    if (!finBalance) {
      throw new Error('Financial balance not found');
    }
    return {
      success: true,
      data: await this.toResponseDto(finBalance),
    };
  }

  /**
   * Preview Excel upload - returns inserts and updates without saving
   */
  @Post('bulk-upload/preview')
  @RequirePermissions('INVOICE_CREATE')
  @UseInterceptors(FileInterceptor('file'))
  async previewBulkUpload(
    @UploadedFile() file: { buffer: Buffer; originalname: string; mimetype: string } | undefined,
    @Request() req: any,
  ) {
    if (!file) {
      throw new Error('Excel file is required');
    }

    // Parse Excel
    const rows = this.excelParserService.parseFinBalanceExcel(file.buffer);

    // Get company and HCF code mappings
    // a customer can only upload for its own company: in ENFORCE other companies / HCFs are simply unknown codes (validation errors).
    // The HCF map is keyed by code, so it must not span companies either.
    const ownCompanyId = await this.entitlements.resolveTenant(req.user, undefined, 'POST /fin-balance/bulk-upload/preview');
    const allCompanies = await this.companyRepository.findAll();
    const allHcfs = await this.hcfRepository.findAll();
    const enforceScope = ownCompanyId && !this.entitlements.isPlatformAdmin(req.user) ? ownCompanyId : undefined;
    const companies = enforceScope ? allCompanies.filter((c) => c.companyId === enforceScope) : allCompanies;
    const hcfs = enforceScope ? allHcfs.filter((h) => h.companyId === enforceScope) : allHcfs;

    const companyCodeMap = new Map<string, string>();
    companies.forEach(c => {
      companyCodeMap.set(c.companyCode, c.companyId);
    });

    const hcfCodeMap = new Map<string, string>();
    hcfs.forEach(h => {
      hcfCodeMap.set(h.hcfCode, h.hcfId);
    });

    // Map Excel rows to DTOs
    const { valid, errors } = await this.excelParserService.mapExcelRowsToDto(
      rows,
      companyCodeMap,
      hcfCodeMap,
    );

    // SHADOW / OFF: record (SHADOW) uploads that reach other companies; ENFORCE cannot get here with a foreign company
    for (const companyId of new Set(valid.map((r: any) => r.companyId))) {
      await this.entitlements.assertOwnsRecord(req.user, companyId as string, 'POST /fin-balance/bulk-upload/preview', 'company');
    }

    // Preview (identify inserts vs updates)
    const preview = await this.bulkUploadFinBalanceUseCase.preview(valid);

    return {
      success: true,
      data: {
        ...preview,
        parseErrors: errors,
      },
    };
  }

  /**
   * Execute bulk upload - saves inserts and updates
   */
  @Post('bulk-upload/execute')
  @HttpCode(HttpStatus.CREATED)
  @RequirePermissions('INVOICE_CREATE')
  async executeBulkUpload(
    @Body() body: { preview: any },
    @Request() req: any,
  ) {
    // The preview comes back from the client, so nothing in it is trusted: every company, HCF and existing balance it names
    // must belong to the caller. A refusal happens before anything is written (no partial changes).
    const route = 'POST /fin-balance/bulk-upload/execute';
    const hcfOwner = new Map<string, string | null>();
    const checkCompanyAndHcf = async (companyId: string, hcfId: string) => {
      await this.entitlements.assertOwnsRecord(req.user, companyId, route, 'company');
      if (!hcfOwner.has(hcfId)) {
        const hcf = await this.hcfRepository.findById(hcfId);
        hcfOwner.set(hcfId, hcf ? hcf.companyId : null);
      }
      // the HCF must be one of that company's HCFs (own company + foreign HCF is also a foreign record)
      await this.entitlements.assertOwnsRecord(req.user, hcfOwner.get(hcfId) === companyId ? companyId : null, route, 'hcf');
    };
    for (const record of body?.preview?.inserts || []) await checkCompanyAndHcf(record.companyId, record.hcfId);
    for (const update of body?.preview?.updates || []) {
      const existing = await this.finBalanceRepository.findById(update.finBalanceId);
      if (existing) await this.entitlements.assertOwnsRecord(req.user, existing.companyId, route, 'balance');
      if (update.data) await checkCompanyAndHcf(update.data.companyId, update.data.hcfId);
    }

    const result = await this.bulkUploadFinBalanceUseCase.execute(
      body.preview,
      req.user?.userId,
    );

    const created = await Promise.all(
      result.created.map(b => this.toResponseDto(b))
    );
    const updated = await Promise.all(
      result.updated.map(b => this.toResponseDto(b))
    );

    return {
      success: true,
      data: {
        created,
        updated,
      },
    };
  }

  private async toResponseDto(finBalance: any): Promise<FinBalanceResponseDto> {
    const company = await this.companyRepository.findById(finBalance.companyId);
    const hcf = await this.hcfRepository.findById(finBalance.hcfId);

    return {
      finBalanceId: finBalance.finBalanceId,
      companyId: finBalance.companyId,
      companyName: company?.companyName,
      companyCode: company?.companyCode,
      hcfId: finBalance.hcfId,
      hcfCode: hcf?.hcfCode,
      hcfName: hcf?.hcfName,
      openingBalance: finBalance.openingBalance,
      currentBalance: finBalance.currentBalance,
      isManual: finBalance.isManual,
      notes: finBalance.notes,
      createdBy: finBalance.createdBy,
      createdOn: finBalance.createdOn.toISOString(),
      modifiedBy: finBalance.modifiedBy,
      modifiedOn: finBalance.modifiedOn.toISOString(),
    };
  }
}
