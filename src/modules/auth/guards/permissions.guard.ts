import {
  Injectable,
  CanActivate,
  ExecutionContext,
  ForbiddenException,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { ConfigService } from '@nestjs/config';
import { PERMISSIONS_KEY } from '../decorators/require-permissions.decorator';
import { isSuperAdminUser } from '../../entitlement/domain/entitlement.rules';

@Injectable()
export class PermissionsGuard implements CanActivate {
  constructor(
    private reflector: Reflector,
    private configService: ConfigService,
  ) {}

  /**
   * Application Team SuperAdmin: the designated identity on a system-company token (the ONE platform rule, shared with
   * the entitlement layer). Role names in a token and customer users called "superadmin" never qualify. The wildcard
   * permission '*' is handled separately below as ordinary RBAC.
   */
  private isSuperAdmin(user: any): boolean {
    if (!user) return false;
    return isSuperAdminUser(user, this.configService.get('app')?.superAdmin || {});
  }

  canActivate(context: ExecutionContext): boolean {
    const requiredPermissions = this.reflector.getAllAndOverride<string[]>(
      PERMISSIONS_KEY,
      [context.getHandler(), context.getClass()],
    );

    if (!requiredPermissions || requiredPermissions.length === 0) {
      // No permissions required, allow access
      return true;
    }

    const request = context.switchToHttp().getRequest();
    const user = request.user;

    if (!user) {
      throw new ForbiddenException('User not authenticated');
    }

    // SUPER_ADMIN bypass - check first before any permission validation
    if (this.isSuperAdmin(user)) {
      return true;
    }
    
    // Get user permissions from JWT or session
    const userPermissions: string[] = user.permissions || [];

    // Check if user has wildcard permission (SUPER_ADMIN)
    if (userPermissions.includes('*')) {
      return true;
    }

    // Check if user has all required permissions
    const hasAllPermissions = requiredPermissions.every((permission) =>
      userPermissions.includes(permission),
    );

    if (!hasAllPermissions) {
      throw new ForbiddenException(
        `Unauthorized: Missing required permissions: ${requiredPermissions.join(', ')}`,
      );
    }

    return true;
  }
}
