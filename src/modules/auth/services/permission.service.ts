import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { UserPayload } from '../interfaces/user-payload.interface';
import { RolePermissionEntity } from '../../permission/infrastructure/persistence/role-permission.entity';
import { PermissionEntity } from '../../permission/infrastructure/persistence/permission.entity';
import { UserEntity } from '../../user/infrastructure/persistence/user.entity';
import { ConfigService } from '@nestjs/config';
import { isSuperAdminUser } from '../../entitlement/domain/entitlement.rules';

/**
 * Permission Service
 * 
 * Loads user permissions based on their role from the database.
 * Supports SUPER_ADMIN bypass and caching for performance.
 */
@Injectable()
export class PermissionService {
  private permissionCache: Map<string, string[]> = new Map();
  private readonly cacheTTL: number = 5 * 60 * 1000; // 5 minutes
  private cacheTimestamps: Map<string, number> = new Map();

  constructor(
    @InjectRepository(RolePermissionEntity, 'master')
    private readonly rolePermissionRepository: Repository<RolePermissionEntity>,
    @InjectRepository(PermissionEntity, 'master')
    private readonly permissionRepository: Repository<PermissionEntity>,
    @InjectRepository(UserEntity, 'master')
    private readonly userRepository: Repository<UserEntity>,
    private readonly configService: ConfigService,
  ) {}

  /**
   * Is this the Application Team SuperAdmin? Uses the ONE platform rule (designated identity AND the system-company
   * context). A customer user called "superadmin" or holding the SuperAdmin e-mail carries a customer company id and is
   * NOT the SuperAdmin, so it never receives the platform wildcard from this method.
   */
  private isSuperAdmin(userId: string, email?: string, userName?: string, companyId?: string | null): boolean {
    const superAdminConfig = this.configService.get('app')?.superAdmin || {};
    return isSuperAdminUser({ userId, email, userName, companyId }, superAdminConfig);
  }

  /**
   * Permissions of the authenticated principal (what GET /auth/permissions and GET /permissions/me answer).
   * An HCF portal principal has NO role: its fixed permission list is signed into its token when it logs in (userType 'HCF', issued only by the
   * HCF login), so that signed list is returned. Reading the role gave an empty list, which sent every HCF user to Not Authorized.
   * Every other principal (customer users, the platform SuperAdmin) is resolved exactly as before.
   */
  async loadPermissionsForPrincipal(user: any): Promise<string[]> {
    if (user?.userType === 'HCF') {
      return Array.isArray(user.permissions) ? user.permissions.filter((p: unknown): p is string => typeof p === 'string' && p.length > 0) : [];
    }
    // Tokens in this codebase use `userRoleId`; some older payloads use `roleId`.
    const roleId: string | null = user?.userRoleId ?? user?.roleId ?? null;
    return this.loadUserPermissions(user?.userId, roleId, user?.email, user?.userName, user?.companyId);
  }

  /**
   * Load permissions for a user based on their role
   * This should be called after successful authentication
   */
  async loadUserPermissions(userId: string, roleId: string | null, email?: string, userName?: string, companyId?: string | null): Promise<string[]> {
    // The Application Team SuperAdmin (identity + system company) gets all permissions
    if (this.isSuperAdmin(userId, email, userName, companyId)) {
      return ['*']; // Wildcard means all permissions
    }

    if (!roleId) {
      return [];
    }

    // Check cache first
    const cacheKey = `${userId}:${roleId}`;
    const cached = this.permissionCache.get(cacheKey);
    const cacheTime = this.cacheTimestamps.get(cacheKey);
    
    if (cached && cacheTime && (Date.now() - cacheTime) < this.cacheTTL) {
      return cached;
    }

    try {
      // Load permissions from database
      const rolePermissions = await this.rolePermissionRepository.find({
        where: { roleId },
        relations: ['permission'],
      });

      const permissionCodes = rolePermissions
        .map(rp => rp.permission?.permissionCode)
        .filter((code): code is string => !!code);

      // Cache the permissions
      this.permissionCache.set(cacheKey, permissionCodes);
      this.cacheTimestamps.set(cacheKey, Date.now());
      
      return permissionCodes;
    } catch (error) {
      console.error('Error loading user permissions:', error);
      return [];
    }
  }

  /**
   * Build user payload with permissions for JWT
   */
  async buildUserPayload(
    userId: string,
    companyId: string,
    userName: string,
    roleId?: string | null,
    email?: string,
  ): Promise<UserPayload> {
    const permissions = roleId
      ? await this.loadUserPermissions(userId, roleId, email, userName, companyId)
      : [];

    return {
      userId,
      companyId,
      userName,
      permissions,
      roleId: roleId || undefined,
    };
  }

  /**
   * Get all available permissions (for menu configuration)
   */
  async getAllPermissions(): Promise<PermissionEntity[]> {
    return this.permissionRepository.find({
      where: { isActive: true },
      order: { moduleName: 'ASC', permissionName: 'ASC' },
    });
  }

  /**
   * Check if user has a specific permission
   */
  hasPermission(userPermissions: string[], requiredPermission: string): boolean {
    // SUPER_ADMIN has all permissions
    if (userPermissions.includes('*')) {
      return true;
    }
    return userPermissions.includes(requiredPermission);
  }

  /**
   * Clear permission cache for a user (call after role/permission changes)
   */
  clearUserCache(userId: string, roleId?: string): void {
    if (roleId) {
      this.permissionCache.delete(`${userId}:${roleId}`);
    } else {
      // Clear all entries for this user
      for (const key of this.permissionCache.keys()) {
        if (key.startsWith(`${userId}:`)) {
          this.permissionCache.delete(key);
        }
      }
    }
  }

  /**
   * Clear cached permissions for all users of a given role.
   * Call this after updating role_permissions mappings.
   */
  clearRoleCache(roleId: string): void {
    for (const key of this.permissionCache.keys()) {
      if (key.endsWith(`:${roleId}`)) {
        this.permissionCache.delete(key);
        this.cacheTimestamps.delete(key);
      }
    }
  }
}
