import { Injectable, Logger } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource } from 'typeorm';
import { EndpointMapRow } from '../infrastructure/entitlement.repository';

const IDENT = /^[a-zA-Z_][a-zA-Z0-9_]*$/;

/**
 * Company-owned records that a request body may point at. `table` / `pk` / `company_id` are the same ownership relations the
 * endpoint map uses for the record's own routes (OWNERSHIP in scripts/entitlements/build-seed.js); a foreign id in a body
 * would otherwise attach the caller's new record to another customer's HCF / route / vehicle / user / role ...
 */
export type BodyRefKind = 'hcf' | 'route' | 'fleet' | 'equipment' | 'frequency' | 'role' | 'user' | 'contract' | 'invoice' | 'payment' | 'route-assignment';
export const BODY_REF_SOURCES: Record<BodyRefKind, { db: 'master' | 'transaction'; table: string; pk: string }> = {
  hcf: { db: 'master', table: 'hcfs', pk: 'hcf_id' },
  route: { db: 'master', table: 'routes', pk: 'route_id' },
  fleet: { db: 'master', table: 'fleets', pk: 'fleet_id' },
  equipment: { db: 'master', table: 'equipment_master', pk: 'equipment_id' },
  frequency: { db: 'master', table: 'frequencies', pk: 'frequency_id' },
  role: { db: 'master', table: 'roles', pk: 'role_id' },
  user: { db: 'master', table: 'users', pk: 'user_id' },
  contract: { db: 'transaction', table: 'contracts', pk: 'contract_id' },
  invoice: { db: 'transaction', table: 'invoices', pk: 'invoice_id' },
  payment: { db: 'transaction', table: 'payments', pk: 'payment_id' },
  'route-assignment': { db: 'transaction', table: 'route_assignments', pk: 'route_assignment_id' },
};
/**
 * Body fields that always name a record of the kind shown (a unique meaning per field name; `userId` is deliberately absent
 * because it is also used for HCF accounts). Arrays are accepted. Reference data without a company (area, state, district,
 * agreement template, PCB zone ...) is shared by design and not listed.
 */
export const BODY_REF_FIELDS: Record<string, BodyRefKind> = {
  hcfId: 'hcf', hcfIds: 'hcf', routeId: 'route', vehicleId: 'fleet', fleetId: 'fleet', equipmentId: 'equipment', frequencyId: 'frequency',
  userRoleId: 'role', roleId: 'role', driverId: 'user', pickerId: 'user', supervisorId: 'user', contractId: 'contract',
  invoiceId: 'invoice', invoiceIds: 'invoice', paymentId: 'payment', routeAssignmentId: 'route-assignment',
};

/**
 * Looks up which company owns the record addressed by a request (GET/PUT/PATCH/DELETE on /:id).
 * The lookup rules come from endpoint_feature_map (table, key, database), never from the request.
 *
 * Returns the owning company id, null when the row exists but has no company, or undefined when the
 * record does not exist / the id is malformed (the controller then answers 404 or 400 as it does today).
 */
@Injectable()
export class TenantOwnershipService {
  private readonly logger = new Logger(TenantOwnershipService.name);
  private readonly sources: Record<string, DataSource>;

  constructor(
    @InjectDataSource('master') master: DataSource,
    @InjectDataSource('transaction') transaction: DataSource,
  ) {
    this.sources = { master, transaction };
  }

  private readonly hcfCache = new Map<string, { at: number; value: boolean }>();

  /** Company that owns a vehicle (master fleets.company_id). null = fleet without company, undefined = unknown vehicle. */
  async fleetCompany(vehicleId: string): Promise<string | null | undefined> {
    try {
      const r = await this.sources.master.query('SELECT company_id FROM fleets WHERE fleet_id = $1 LIMIT 1', [vehicleId]);
      return r[0] ? r[0].company_id ?? null : undefined;
    } catch (err: any) {
      this.logger.debug(`fleet lookup skipped: ${err?.message}`);
      return undefined; // malformed id: the controller answers as it does today
    }
  }

  /**
   * Owning company of each EXISTING record named by `ids` (one query). A record that does not exist is simply absent from the
   * result (the controller answers 404 / 400 as it does today); a malformed id or a transient error decides nothing.
   */
  async ownersOfRefs(kind: BodyRefKind, ids: string[]): Promise<Map<string, string | null>> {
    const out = new Map<string, string | null>();
    const src = BODY_REF_SOURCES[kind];
    const list = [...new Set(ids.filter((x) => typeof x === 'string' && x))].slice(0, 500);
    if (!src || !list.length) return out;
    try {
      const r = await this.sources[src.db].query(`SELECT "${src.pk}" AS id, company_id FROM "${src.table}" WHERE "${src.pk}" = ANY($1::uuid[])`, [list]);
      for (const x of r) out.set(String(x.id), x.company_id ?? null);
    } catch (err: any) {
      this.logger.debug(`ownership lookup skipped for ${src.table}: ${err?.message}`);
    }
    return out;
  }

  /** Vehicles (fleet ids) that belong to a company, for scoping tables that only reference a vehicle. */
  async fleetIdsOf(companyId: string): Promise<string[]> {
    try {
      const r = await this.sources.master.query('SELECT fleet_id FROM fleets WHERE company_id = $1', [companyId]);
      return r.map((x: any) => String(x.fleet_id));
    } catch (err: any) {
      this.logger.debug(`fleet list lookup skipped: ${err?.message}`);
      return [];
    }
  }

  /** Vehicle ids -> owning company, for filtering lists (one query). */
  async fleetCompanies(vehicleIds: string[]): Promise<Map<string, string | null>> {
    const out = new Map<string, string | null>();
    const ids = [...new Set(vehicleIds.filter(Boolean))];
    if (!ids.length) return out;
    try {
      const r = await this.sources.master.query('SELECT fleet_id, company_id FROM fleets WHERE fleet_id = ANY($1::uuid[])', [ids]);
      for (const x of r) out.set(x.fleet_id, x.company_id ?? null);
    } catch (err: any) {
      this.logger.debug(`fleet batch lookup skipped: ${err?.message}`);
    }
    return out;
  }

  /** True when the authenticated principal is an HCF (portal) account, independent of any token claim. Cached 60 s. */
  async isHcfPrincipal(userId: string): Promise<boolean> {
    const hit = this.hcfCache.get(userId);
    if (hit && Date.now() - hit.at < 60000) return hit.value;
    let value = false;
    try {
      const r = await this.sources.master.query('SELECT 1 FROM hcfs WHERE hcf_id = $1 LIMIT 1', [userId]);
      value = r.length > 0;
    } catch {
      value = false; // not a uuid: not an HCF
    }
    if (this.hcfCache.size > 5000) this.hcfCache.clear();
    this.hcfCache.set(userId, { at: Date.now(), value });
    return value;
  }

  async ownerOf(row: EndpointMapRow, paramValue: string): Promise<string | null | undefined> {
    const ds = row.tenantDb ? this.sources[row.tenantDb] : undefined;
    if (!ds) return undefined;
    try {
      if (row.tenantMode === 'VIA_FLEET' && row.tenantTable && row.tenantPk && IDENT.test(row.tenantTable) && IDENT.test(row.tenantPk)) {
        const r = await ds.query(`SELECT vehicle_id FROM "${row.tenantTable}" WHERE "${row.tenantPk}" = $1 LIMIT 1`, [paramValue]);
        if (!r[0]) return undefined;
        return this.fleetCompany(r[0].vehicle_id);
      }
      if (row.tenantMode === 'VIA' && row.tenantViaSql) {
        const r = await ds.query(row.tenantViaSql, [paramValue]);
        return r[0] ? r[0].company_id ?? null : undefined;
      }
      if ((row.tenantMode === 'DIRECT' || row.tenantMode === 'DIRECT_STRICT') && row.tenantTable && row.tenantPk && IDENT.test(row.tenantTable) && IDENT.test(row.tenantPk)) {
        const r = await ds.query(`SELECT company_id FROM "${row.tenantTable}" WHERE "${row.tenantPk}" = $1 LIMIT 1`, [paramValue]);
        return r[0] ? r[0].company_id ?? null : undefined;
      }
    } catch (err: any) {
      // malformed id (e.g. not a uuid) or a transient error: do not decide here, the controller handles it
      this.logger.debug(`ownership lookup skipped for ${row.tenantTable}: ${err?.message}`);
    }
    return undefined;
  }
}
