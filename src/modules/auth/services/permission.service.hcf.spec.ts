import { PermissionService } from './permission.service';
import { PermissionsController } from '../../permission/presentation/permissions.controller';
import { AuthController } from '../presentation/auth.controller';

/**
 * HCF portal principals have no role: their fixed permission list is signed into their token at HCF login. GET /auth/permissions and
 * GET /permissions/me must return that signed list (they used to read the role and answer [], which sent HCF users to Not Authorized).
 * Everybody else keeps being resolved from the role exactly as before.
 */
describe('PermissionService.loadPermissionsForPrincipal (HCF principals)', () => {
  const HCF_PERMS = ['HCF_PROFILE_VIEW', 'HCF_PROFILE_EDIT', 'HCF_INVOICE_VIEW', 'HCF_PAYMENT_VIEW', 'HCF_WASTE_ENTRY_CREATE', 'HCF_WASTE_ENTRY_VIEW'];
  const build = (roleCodes: string[] = []) => {
    const rolePermissionRepo = { find: jest.fn().mockResolvedValue(roleCodes.map((c) => ({ permission: { permissionCode: c } }))) };
    const config = { get: (k: string) => (k === 'app' ? { superAdmin: {} } : undefined) };
    const service = new PermissionService(rolePermissionRepo as any, {} as any, {} as any, config as any);
    return { service, rolePermissionRepo };
  };
  const hcf = { userId: 'hcf-1', userName: 'HCF001', companyId: 'c-1', userRoleId: null, userType: 'HCF', channel: 'HCF_PORTAL', permissions: HCF_PERMS };

  it('returns the signed token permissions for an HCF principal and never reads a role', async () => {
    const { service, rolePermissionRepo } = build(['SOMETHING_ELSE']);
    expect(await service.loadPermissionsForPrincipal(hcf)).toEqual(HCF_PERMS);
    expect(rolePermissionRepo.find).not.toHaveBeenCalled();
  });

  it('an HCF token without a usable permission list gets an empty list (nothing is invented)', async () => {
    const { service } = build();
    expect(await service.loadPermissionsForPrincipal({ ...hcf, permissions: undefined })).toEqual([]);
    expect(await service.loadPermissionsForPrincipal({ ...hcf, permissions: 'HCF_PROFILE_VIEW' })).toEqual([]);
    expect(await service.loadPermissionsForPrincipal({ ...hcf, permissions: [1, null, '', 'HCF_PROFILE_VIEW'] })).toEqual(['HCF_PROFILE_VIEW']);
  });

  it('a customer user is resolved from its ROLE, whatever a "permissions" claim in its token says', async () => {
    const { service, rolePermissionRepo } = build(['INVOICE_VIEW']);
    const customer = { userId: 'u1', userName: 'cust', companyId: 'c-1', userRoleId: 'role-1', userType: 'USER', permissions: ['*', 'ROLE_PERMISSIONS_MANAGE'] };
    expect(await service.loadPermissionsForPrincipal(customer)).toEqual(['INVOICE_VIEW']);
    expect(rolePermissionRepo.find).toHaveBeenCalledWith({ where: { roleId: 'role-1' }, relations: ['permission'] });
  });

  it('the older roleId claim still works, and a user without any role gets []', async () => {
    const { service } = build(['COMPANY_VIEW']);
    expect(await service.loadPermissionsForPrincipal({ userId: 'u1', companyId: 'c-1', roleId: 'role-9' })).toEqual(['COMPANY_VIEW']);
    expect(await service.loadPermissionsForPrincipal({ userId: 'u1', companyId: 'c-1' })).toEqual([]);
  });

  it('the platform SuperAdmin identity is still resolved to the wildcard', async () => {
    const { service } = build();
    const superU = { userId: '00000000-0000-0000-0000-000000000001', userName: 'superadmin', email: 'superadmin@medi-waste.io', companyId: '00000000-0000-0000-0000-000000000000' };
    expect(await service.loadPermissionsForPrincipal(superU)).toEqual(['*']);
  });

  it('a customer user that is merely called superadmin is NOT given the wildcard', async () => {
    const { service } = build(['INVOICE_VIEW']);
    expect(await service.loadPermissionsForPrincipal({ userId: 'u9', userName: 'superadmin', email: 'superadmin@medi-waste.io', companyId: 'c-1', userRoleId: 'role-1' })).toEqual(['INVOICE_VIEW']);
  });

  describe('the two endpoints answer with the same list', () => {
    const { service } = build(['INVOICE_VIEW']);
    it('GET /auth/permissions for an HCF principal', async () => {
      const ctl: any = Object.create(AuthController.prototype);
      ctl.permissionService = service;
      ctl.superAdminConfig = {};
      const r = await ctl.getUserPermissions({ user: hcf });
      expect(r.data.permissions).toEqual(HCF_PERMS);
      expect(r.data.isSuperAdmin).toBe(false);
    });
    it('GET /permissions/me for an HCF principal', async () => {
      const ctl: any = Object.create(PermissionsController.prototype);
      ctl.permissionService = service;
      expect((await ctl.me({ user: hcf })).data).toEqual(HCF_PERMS);
    });
    it('both still answer a customer user from its role', async () => {
      const a: any = Object.create(AuthController.prototype); a.permissionService = service; a.superAdminConfig = {};
      const p: any = Object.create(PermissionsController.prototype); p.permissionService = service;
      const customer = { userId: 'u1', userName: 'cust', companyId: 'c-1', userRoleId: 'role-1', userType: 'USER' };
      expect((await a.getUserPermissions({ user: customer })).data.permissions).toEqual(['INVOICE_VIEW']);
      expect((await p.me({ user: customer })).data).toEqual(['INVOICE_VIEW']);
    });
  });
});
