/**
 * Dashboard KPI DTOs
 * 
 * Data Transfer Objects for dashboard KPI endpoints.
 * Dashboard APIs are read-only and do not modify business logic.
 */

export class DashboardKpiResponseDto {
  label: string;
  /** null (with `unsupported: true`) means this KPI has no reliable data source: it is NOT a measured zero */
  value: number | string | null;
  /** true when the KPI cannot be calculated from existing data; the endpoint is kept for compatibility */
  unsupported?: boolean;
  trend?: number; // Percentage change (positive or negative)
  format: 'number' | 'currency' | 'percentage';
  unit?: string;
  /** what the number means, for KPIs that are easy to misread (additive; the label stays short) */
  description?: string;
  timestamp?: Date;
}
