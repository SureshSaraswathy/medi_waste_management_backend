/**
 * Dashboard Table Service
 * 
 * Provides read-only table data for dashboard widgets.
 * Dashboard APIs are read-only and do not modify business logic.
 * 
 * IMPORTANT: All queries are SELECT-only. No INSERT, UPDATE, or DELETE operations.
 */

import { Injectable, Logger } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository, IsNull } from 'typeorm';
import { InvoiceEntity } from '../../invoice/infrastructure/transaction/invoice.entity';
import { PaymentEntity } from '../../payment/infrastructure/transaction/payment.entity';
import { DashboardTableResponseDto } from '../dto/dashboard-table.dto';
import { formatCalendarDate } from '../utils/calendar-date.util';

@Injectable()
export class DashboardTableService {
  private readonly logger = new Logger(DashboardTableService.name);

  constructor(
    @InjectRepository(InvoiceEntity, 'transaction')
    private readonly invoiceRepository: Repository<InvoiceEntity>,
    @InjectRepository(PaymentEntity, 'transaction')
    private readonly paymentRepository: Repository<PaymentEntity>,
  ) {}

  /**
   * A `date` column (invoice date, payment date) as the dashboard cell: `YYYY-MM-DD`, or '-' when there is no value.
   * TypeORM hydrates PostgreSQL `date` to a string, so no Date method may be called on it (see calendar-date.util.ts). A value
   * that is present but not a valid date is shown as '-' AND logged, so it is never mistaken for "no value".
   */
  private dateCell(value: unknown, what: string, id: string | undefined): string {
    const formatted = formatCalendarDate(value);
    if (formatted) return formatted;
    if (value !== null && value !== undefined && value !== '') {
      this.logger.warn(`Unexpected ${what} date value (${typeof value}) on record ${id || '?'}; shown as "-"`);
    }
    return '-';
  }

  /**
   * Get recent invoices
   * READ-ONLY query - does not modify business logic
   */
  async getRecentInvoices(limit: number = 10, companyId?: string): Promise<DashboardTableResponseDto> {
    let invoices: InvoiceEntity[];
    try {
      invoices = await this.invoiceRepository.find({
        where: { isDeleted: false, ...(companyId ? { companyId } : {}) },
        order: { createdOn: 'DESC' },
        take: limit,
      });
    } catch (error) {
      console.error('[DashboardTableService] Error fetching recent invoices:', error);
      // A failing QUERY still returns an empty result instead of a 500 (unchanged). Mapping errors below are NOT swallowed.
      return {
        columns: ['Invoice Number', 'Date', 'HCF', 'Amount', 'Status'],
        rows: [],
        total: 0,
      };
    }

    const columns = ['Invoice Number', 'Date', 'HCF', 'Amount', 'Status'];
    const rows = invoices.map((invoice) => ({
      'Invoice Number': invoice.invoiceNumber || '-',
      'Date': this.dateCell(invoice.invoiceDate, 'invoice', invoice.invoiceId),
      'HCF': invoice.hcfId || '-', // TODO: Join with HCF table to get name
      'Amount': invoice.invoiceValue || 0,
      'Status': invoice.status || '-',
    }));

    return {
      columns,
      rows,
      total: invoices.length,
    };
  }

  /**
   * Get recent payments
   * READ-ONLY query - does not modify business logic
   */
  async getRecentPayments(limit: number = 10, companyId?: string): Promise<DashboardTableResponseDto> {
    let payments: PaymentEntity[];
    try {
      payments = await this.paymentRepository.find({
        where: { isDeleted: false, ...(companyId ? { companyId } : {}) },
        order: { createdOn: 'DESC' },
        take: limit,
      });
    } catch (error) {
      console.error('[DashboardTableService] Error fetching recent payments:', error);
      // A failing QUERY still returns an empty result instead of a 500 (unchanged). Mapping errors below are NOT swallowed.
      return {
        columns: ['Payment Date', 'Amount', 'Mode', 'Reference', 'Status'],
        rows: [],
        total: 0,
      };
    }

    const columns = ['Payment Date', 'Amount', 'Mode', 'Reference', 'Status'];
    const rows = payments.map((payment) => ({
      'Payment Date': this.dateCell(payment.paymentDate, 'payment', payment.paymentId),
      'Amount': payment.paymentAmount || 0,
      'Mode': payment.paymentMode || '-',
      'Reference': payment.referenceNumber || '-',
      'Status': payment.status || '-',
    }));

    return {
      columns,
      rows,
      total: payments.length,
    };
  }

  /**
   * Get pending receipts
   * READ-ONLY query - does not modify business logic
   */
  async getPendingReceipts(limit: number = 10, companyId?: string): Promise<DashboardTableResponseDto> {
    let payments: PaymentEntity[];
    try {
      payments = await this.paymentRepository.find({
        where: {
          isDeleted: false, ...(companyId ? { companyId } : {}),
          receiptId: IsNull(), // Payments without receipts
        },
        order: { paymentDate: 'DESC' },
        take: limit,
      });
    } catch (error) {
      console.error('[DashboardTableService] Error fetching pending receipts:', error);
      // A failing QUERY still returns an empty result instead of a 500 (unchanged). Mapping errors below are NOT swallowed.
      return {
        columns: ['Payment Date', 'Amount', 'Mode', 'Company'],
        rows: [],
        total: 0,
      };
    }

    const columns = ['Payment Date', 'Amount', 'Mode', 'Company'];
    const rows = payments.map((payment) => ({
      'Payment Date': this.dateCell(payment.paymentDate, 'payment', payment.paymentId),
      'Amount': payment.paymentAmount || 0,
      'Mode': payment.paymentMode || '-',
      'Company': payment.companyId || '-', // TODO: Join with company table to get name
    }));

    return {
      columns,
      rows,
      total: payments.length,
    };
  }

  /**
   * Get audit logs
   * READ-ONLY query - does not modify business logic
   * NOTE: This is a placeholder. In production, query from audit log table.
   */
  async getAuditLogs(limit: number = 10): Promise<DashboardTableResponseDto> {
    // Placeholder: Return mock data
    // In production, query from audit log table
    const columns = ['Date', 'User', 'Action', 'Entity', 'Status'];
    const rows: Array<Record<string, any>> = [];

    return {
      columns,
      rows,
      total: 0,
    };
  }

  /**
   * Get assigned trips
   * READ-ONLY query - does not modify business logic
   * NOTE: This is a placeholder. In production, query from route assignment or waste collection table.
   */
  async getAssignedTrips(limit: number = 10): Promise<DashboardTableResponseDto> {
    // Placeholder: Return mock data
    // In production, query from route assignment or waste collection table
    const columns = ['Date', 'Route', 'Vehicle', 'Driver', 'Status'];
    const rows: Array<Record<string, any>> = [];

    return {
      columns,
      rows,
      total: 0,
    };
  }
}
