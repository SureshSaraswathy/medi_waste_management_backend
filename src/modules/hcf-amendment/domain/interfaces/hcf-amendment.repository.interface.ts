import { IBaseMasterRepository } from '../../../../common/base/master-data.repository.interface';
import { HcfAmendment } from '../entities/hcf-amendment.domain.entity';

export const HCF_AMENDMENT_REPOSITORY_TOKEN = 'HCF_AMENDMENT_REPOSITORY';

export interface IHcfAmendmentRepository extends IBaseMasterRepository<HcfAmendment> {
  findByHcf(hcfId: string): Promise<HcfAmendment[]>;
  /** Amendments of the HCFs of one company (an amendment is owned through its HCF). */
  findForCompany(companyId: string, filters?: { hcfId?: string; activeOnly?: boolean }): Promise<HcfAmendment[]>;
}
