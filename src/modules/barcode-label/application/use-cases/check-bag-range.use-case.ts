import { Injectable, Inject, BadRequestException } from '@nestjs/common';
import { DataSource } from 'typeorm';
import { InjectDataSource } from '@nestjs/typeorm';
import { IHcfRepository, HCF_REPOSITORY_TOKEN } from '../../../hcf/domain/interfaces/hcf.repository.interface';
import { ICompanyRepository, COMPANY_REPOSITORY_TOKEN } from '../../../company/domain/interfaces/company.repository.interface';
import { EntitlementService } from '../../../entitlement/application/entitlement.service';
import { InvalidHcfException, InvalidCompanyException } from '../../domain/exceptions/barcode-label.exceptions';
import { BarcodeBagDto } from '../dto/barcode-bag.dto';
import {
  BagDuplicate,
  BagRange,
  buildBagRange,
  findRangeDuplicates,
  getLastSequence,
  toBarcodeValue,
} from '../services/bag-range.util';

export interface BagCheckResult {
  available: boolean;
  startBarcode: string;
  endBarcode: string;
  count: number;
  duplicateCount: number;
  duplicates: BagDuplicate[];
  /** The lowest-numbered conflicting barcode (with whether it is the start, the end or inside the range), or null. */
  firstConflict: BagDuplicate | null;
  /** Highest sequence number Generate Labels has used (same definition Generate Labels uses). */
  lastSequence: number;
  /** True when the range ends above lastSequence: the next Generate Labels run will continue after this range. */
  aboveLastSequence: boolean;
}

/**
 * Read-only availability check for Generate Bag. Never writes. Generation re-runs the same check inside a locked transaction.
 */
@Injectable()
export class CheckBagRangeUseCase {
  constructor(
    @InjectDataSource('transaction')
    private readonly dataSource: DataSource,
    @Inject(HCF_REPOSITORY_TOKEN)
    private readonly hcfRepository: IHcfRepository,
    @Inject(COMPANY_REPOSITORY_TOKEN)
    private readonly companyRepository: ICompanyRepository,
    private readonly entitlements: EntitlementService,
  ) {}

  /** Validate company / HCF ownership and the requested range. Shared with the generation use case. */
  async validateRequest(dto: BarcodeBagDto, user: any, route: string): Promise<{ range: BagRange; hcf: any; company: any }> {
    // Tenant rule used everywhere else: a customer can only act for its own company (ENFORCE), the platform admin for any.
    await this.entitlements.resolveTenant(user, dto.companyId, route);

    const range = buildBagRange(dto.startBarcode, dto.endBarcode);

    const company = await this.companyRepository.findById(dto.companyId);
    if (!company) throw new InvalidCompanyException(dto.companyId);

    const hcf = await this.hcfRepository.findById(dto.hcfId);
    if (!hcf) throw new InvalidHcfException(dto.hcfId);
    if (hcf.companyId !== company.companyId) {
      throw new BadRequestException('The selected HCF does not belong to the selected company.');
    }
    return { range, hcf, company };
  }

  async execute(dto: BarcodeBagDto, user: any): Promise<BagCheckResult> {
    const { range } = await this.validateRequest(dto, user, 'POST /barcode-bags/check');

    const { duplicates, total } = await findRangeDuplicates(this.dataSource, range);
    const lastSequence = await getLastSequence(this.dataSource);

    return {
      available: total === 0,
      startBarcode: toBarcodeValue(range.startSequence),
      endBarcode: toBarcodeValue(range.endSequence),
      count: range.count,
      duplicateCount: total,
      duplicates,
      firstConflict: duplicates[0] ?? null,
      lastSequence,
      aboveLastSequence: range.endSequence > lastSequence,
    };
  }
}
