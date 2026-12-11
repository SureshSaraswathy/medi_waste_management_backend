/**
 * Dashboard KPI Service
 * 
 * Provides read-only KPI data for dashboard widgets.
 * Dashboard APIs are read-only and do not modify business logic.
 * 
 * IMPORTANT: All queries are SELECT-only. No INSERT, UPDATE, or DELETE operations.
 */

import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { InvoiceEntity, InvoiceStatus } from '../../invoice/infrastructure/transaction/invoice.entity';
import { PaymentEntity, PaymentStatus } from '../../payment/infrastructure/transaction/payment.entity';
import { UserEntity } from '../../user/infrastructure/persistence/user.entity';
import { UserStatus } from '../../user/domain/entities/user.domain.entity';
import { DashboardKpiResponseDto } from '../dto/dashboard-kpi.dto';

@Injectable()
export class DashboardKpiService {
  constructor(
    @InjectRepository(InvoiceEntity, 'transaction')
    private readonly invoiceRepository: Repository<InvoiceEntity>,
    @InjectRepository(PaymentEntity, 'transaction')
    private readonly paymentRepository: Repository<PaymentEntity>,
    @InjectRepository(UserEntity, 'master')
    private readonly userRepository: Repository<UserEntity>,
  ) {}

  /**
   * Get total invoices count
   * READ-ONLY query - does not modify business logic
   */
  async getTotalInvoices(companyId?: string): Promise<DashboardKpiResponseDto> {
    const count = await this.invoiceRepository.count({
      where: { isDeleted: false, ...(companyId ? { companyId } : {}) },
    });

    return {
      label: 'Total Invoices',
      value: count,
      format: 'number',
    };
  }

  /**
   * Get pending invoices count
   * READ-ONLY query - does not modify business logic
   */
  async getPendingInvoices(companyId?: string): Promise<DashboardKpiResponseDto> {
    const count = await this.invoiceRepository.count({
      where: {
        isDeleted: false, ...(companyId ? { companyId } : {}),
        status: InvoiceStatus.DUE,
      },
    });

    // Calculate trend (placeholder - in production, compare with previous period)
    const previousCount = 0; // TODO: Calculate from previous period
    const trend = previousCount > 0 ? ((count - previousCount) / previousCount) * 100 : 0;

    return {
      label: 'Pending Invoices',
      value: count,
      trend: Math.round(trend * 10) / 10,
      format: 'number',
    };
  }

  /**
   * Get total revenue
   * READ-ONLY query - does not modify business logic
   */
  async getTotalRevenue(companyId?: string): Promise<DashboardKpiResponseDto> {
    const result = await this.invoiceRepository
      .createQueryBuilder('invoice')
      .select('COALESCE(SUM(invoice.invoiceValue), 0)', 'total')
      .where('invoice.isDeleted = :isDeleted', { isDeleted: false })
      .andWhere(companyId ? 'invoice.companyId = :companyId' : '1=1', companyId ? { companyId } : {})
      .getRawOne();

    const total = parseFloat(result?.total || '0');

    return {
      label: 'Total Revenue',
      value: total,
      format: 'currency',
      unit: 'INR',
    };
  }

  /**
   * Get pending payments count
   * READ-ONLY query - does not modify business logic
   */
  async getPendingPayments(companyId?: string): Promise<DashboardKpiResponseDto> {
    const count = await this.paymentRepository.count({
      where: {
        isDeleted: false, ...(companyId ? { companyId } : {}),
        status: PaymentStatus.PENDING,
      },
    });

    return {
      label: 'Pending Payments',
      value: count,
      format: 'number',
    };
  }

  /**
   * Get receipts count for today
   * READ-ONLY query - does not modify business logic
   */
  async getReceiptsToday(companyId?: string): Promise<DashboardKpiResponseDto> {
    const today = new Date();
    today.setHours(0, 0, 0, 0);
    const tomorrow = new Date(today);
    tomorrow.setDate(tomorrow.getDate() + 1);

    const count = await this.paymentRepository
      .createQueryBuilder('payment')
      .where('payment.isDeleted = :isDeleted', { isDeleted: false })
      .andWhere(companyId ? 'payment.companyId = :companyId' : '1=1', companyId ? { companyId } : {})
      .andWhere('payment.status = :status', { status: PaymentStatus.COMPLETED })
      .andWhere('payment.paymentDate >= :today', { today })
      .andWhere('payment.paymentDate < :tomorrow', { tomorrow })
      .getCount();

    return {
      label: 'Receipts Today',
      value: count,
      format: 'number',
    };
  }

  /**
   * Active Accounts: the number of user accounts whose STATUS is Active (master database, users table), soft-deleted accounts excluded.
   * It is account status ONLY: it says nothing about who logged in or was recently active (the users table has no login / activity
   * timestamp), and it does not include HCF portal accounts (a separate table). `companyId` limits the count to one customer; the
   * controller passes the caller's own company for every customer and leaves it undefined only for the platform SuperAdmin.
   * (The endpoint keeps its original route, kpi/active-users, so widgets already saved against it keep working.)
   */
  async getActiveAccounts(companyId?: string): Promise<DashboardKpiResponseDto> {
    const qb = this.userRepository
      .createQueryBuilder('account')
      .where('account.isDeleted = :isDeleted', { isDeleted: false })
      .andWhere('account.status = :status', { status: UserStatus.ACTIVE });
    if (companyId) qb.andWhere('account.companyId = :companyId', { companyId });
    return {
      label: 'Active Accounts',
      value: await qb.getCount(),
      format: 'number',
      description: 'Accounts whose status is Active. This is account status, not actual logins or recent activity.',
    };
  }

  /**
   * Errors today: NOT SUPPORTED. The application writes no error log to a database table (only the entitlement shadow log exists),
   * so there is nothing to count. Returns an explicit "unsupported" answer instead of the former hard-coded 0.
   */
  async getErrorsToday(): Promise<DashboardKpiResponseDto> {
    return {
      label: 'Errors Today',
      value: null,
      unsupported: true,
      format: 'number',
    };
  }
}
