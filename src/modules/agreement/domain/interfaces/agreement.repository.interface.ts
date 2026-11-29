import { Agreement } from '../entities/agreement.domain.entity';

export const AGREEMENT_REPOSITORY_TOKEN = 'AGREEMENT_REPOSITORY';

export interface IAgreementRepository {
  /** `companyId` limits the result to agreements whose contract belongs to that company. */
  findAll(contractId?: string, status?: string, companyId?: string): Promise<Agreement[]>;
  /** Company that owns a contract / an agreement (through its contract); null when unknown. */
  getContractCompanyId(contractId: string): Promise<string | null>;
  getAgreementCompanyId(agreementId: string): Promise<string | null>;
  findOne(id: string): Promise<Agreement | null>;
  create(agreement: Agreement): Promise<Agreement>;
  update(agreement: Agreement): Promise<Agreement>;
  delete(id: string, modifiedBy?: string | null): Promise<void>;
}
