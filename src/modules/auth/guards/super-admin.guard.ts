import { CanActivate, ExecutionContext, ForbiddenException, Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { isSuperAdminUser } from '../../entitlement/domain/entitlement.rules';

/**
 * Allows only the SuperAdmin identity. Unlike a permission check, a role holding a normal permission set cannot pass
 * this guard. The SuperAdmin user id always passes; the username / e-mail form (as accepted by PermissionsGuard) only
 * counts for a token of the system company, because a user name is unique only WITHIN a customer: a customer user who
 * happens to be called "superadmin" must not be able to change application branding.
 */
/** Company id carried by SuperAdmin tokens (see LoginUseCase). */
const SYSTEM_COMPANY_ID = '00000000-0000-0000-0000-000000000000';

/**
 * THE rule for "designated SuperAdmin" (identity AND system-company context; a wildcard permission or a role name never
 * qualifies). It is the same function the entitlement layer and PermissionsGuard use, so the UI and every API agree.
 */
export function isDesignatedSuperAdmin(user: any, cfg: { userId?: string; email?: string; username?: string } = {}): boolean {
  return isSuperAdminUser(user, cfg);
}

@Injectable()
export class SuperAdminGuard implements CanActivate {
  constructor(private readonly configService: ConfigService) {}

  canActivate(context: ExecutionContext): boolean {
    const user = context.switchToHttp().getRequest().user;
    if (!user) throw new ForbiddenException('User not authenticated');
    if (!isDesignatedSuperAdmin(user, this.configService.get('app')?.superAdmin || {})) {
      throw new ForbiddenException('Only SuperAdmin can manage application branding');
    }
    return true;
  }
}
