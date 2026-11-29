/**
 * Dashboard Task Service
 * 
 * Provides read-only task and alert data for dashboard widgets.
 * Dashboard APIs are read-only and do not modify business logic.
 * 
 * IMPORTANT: All queries are SELECT-only. No INSERT, UPDATE, or DELETE operations.
 */

import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { InvoiceEntity, InvoiceStatus } from '../../invoice/infrastructure/transaction/invoice.entity';
import { PaymentEntity, PaymentStatus } from '../../payment/infrastructure/transaction/payment.entity';
import { calendarDateToUtcDate, calendarDaysBetween, localCalendarDate, toCalendarDate } from '../utils/calendar-date.util';

export interface DashboardTaskDto {
  id: string;
  title: string;
  description: string;
  priority: 'low' | 'medium' | 'high';
  dueDate?: Date;
  status: string;
  assignee?: string;
}

export interface DashboardAlertDto {
  id: string;
  type: 'warning' | 'error' | 'info';
  title: string;
  message: string;
  timestamp: Date;
  actionUrl?: string;
}

@Injectable()
export class DashboardTaskService {
  constructor(
    @InjectRepository(InvoiceEntity, 'transaction')
    private readonly invoiceRepository: Repository<InvoiceEntity>,
    @InjectRepository(PaymentEntity, 'transaction')
    private readonly paymentRepository: Repository<PaymentEntity>,
  ) {}

  /**
   * Get pending approvals
   * READ-ONLY query - does not modify business logic
   */
  async getPendingApprovals(companyId?: string): Promise<DashboardTaskDto[]> {
    // Query invoices that need approval (status = Generated)
    const invoices = await this.invoiceRepository.find({
      where: {
        isDeleted: false, ...(companyId ? { companyId } : {}),
        status: InvoiceStatus.DUE,
      },
      order: { createdOn: 'DESC' },
      take: 20,
    });

    return invoices.map((invoice) => ({
      id: invoice.invoiceId,
      title: `Approve Invoice ${invoice.invoiceNumber}`,
      description: `Invoice for ${invoice.invoiceValue} INR`,
      priority: 'high' as const,
      dueDate: invoice.dueDate,
      status: 'pending',
      assignee: invoice.createdBy || undefined,
    }));
  }

  /**
   * Get assigned tasks
   * READ-ONLY query - does not modify business logic
   * NOTE: This is a placeholder. In production, query from task/assignment table.
   */
  async getAssignedTasks(userId?: string): Promise<DashboardTaskDto[]> {
    // Placeholder: Return mock data
    // In production, query from task/assignment table
    return [];
  }

  /**
   * Get payment overdue alerts
   * READ-ONLY query - does not modify business logic
   */
  async getPaymentOverdueAlerts(companyId?: string): Promise<DashboardAlertDto[]> {
    // due_date is a PostgreSQL `date`: TypeORM returns a YYYY-MM-DD string. It is compared as a CALENDAR date with today's local
    // calendar date (no time-zone conversion), instead of `string < Date` (always false, so no alert was ever produced).
    const today = localCalendarDate();

    const overdueInvoices = await this.invoiceRepository.find({
      where: {
        isDeleted: false, ...(companyId ? { companyId } : {}),
        status: InvoiceStatus.DUE,
      },
    });

    const alerts: DashboardAlertDto[] = [];

    for (const invoice of overdueInvoices) {
      const due = toCalendarDate(invoice.dueDate);
      if (!due) continue; // no / invalid due date: cannot be overdue
      const daysOverdue = calendarDaysBetween(due, today);
      if (daysOverdue > 0) {

        alerts.push({
          id: `overdue-${invoice.invoiceId}`,
          type: daysOverdue > 30 ? 'error' : 'warning',
          title: `Overdue Invoice: ${invoice.invoiceNumber}`,
          message: `Invoice is ${daysOverdue} days overdue. Amount: ${invoice.balanceAmount} INR`,
          timestamp: calendarDateToUtcDate(due),
          actionUrl: `/finance/invoice-management?invoiceId=${invoice.invoiceId}`,
        });
      }
    }

    return alerts.sort((a, b) => b.timestamp.getTime() - a.timestamp.getTime());
  }

  /**
   * Get compliance expiry alerts
   * READ-ONLY query - does not modify business logic
   * NOTE: This is a placeholder. In production, query from compliance/training certificate table.
   */
  async getComplianceExpiryAlerts(): Promise<DashboardAlertDto[]> {
    // Placeholder: Return mock data
    // In production, query from compliance/training certificate table
    return [];
  }
}
