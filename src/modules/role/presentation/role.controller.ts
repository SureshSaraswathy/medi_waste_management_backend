import {
  Controller,
  Get,
  Post,
  Put,
  Delete,
  Body,
  Param,
  Query,
  HttpCode,
  HttpStatus,
  UseGuards,
  UseInterceptors,
  Request,
  ForbiddenException,
} from '@nestjs/common';
import { CreateRoleUseCase } from '../application/use-cases/create-role.use-case';
import { GetRoleUseCase } from '../application/use-cases/get-role.use-case';
import { GetAllRolesUseCase } from '../application/use-cases/get-all-roles.use-case';
import { UpdateRoleUseCase } from '../application/use-cases/update-role.use-case';
import { DeleteRoleUseCase } from '../application/use-cases/delete-role.use-case';
import { CreateRoleDto } from '../application/dto/create-role.dto';
import { UpdateRoleDto } from '../application/dto/update-role.dto';
import { RoleResponseDto } from '../application/dto/role-response.dto';
import { RequirePermissions } from '../../auth/decorators/require-permissions.decorator';
import { PermissionsGuard } from '../../auth/guards/permissions.guard';
import { JwtAuthGuard } from '../../auth/guards/jwt-auth.guard';
import { AuditLogInterceptor } from '../../user/presentation/interceptors/audit-log.interceptor';
import { EntitlementService } from '../../entitlement/application/entitlement.service';
import { RoleNotFoundException } from '../domain/exceptions/role.exceptions';

@Controller('roles')
@UseGuards(JwtAuthGuard, PermissionsGuard)
@UseInterceptors(AuditLogInterceptor)
export class RoleController {
  constructor(
    private readonly createRoleUseCase: CreateRoleUseCase,
    private readonly getRoleUseCase: GetRoleUseCase,
    private readonly getAllRolesUseCase: GetAllRolesUseCase,
    private readonly updateRoleUseCase: UpdateRoleUseCase,
    private readonly deleteRoleUseCase: DeleteRoleUseCase,
    private readonly entitlements: EntitlementService,
  ) {}

  /**
   * Tenant boundary for every role endpoint, independent of the rollout modes (EntitlementInterceptor only enforces tenancy in
   * SHADOW / ENFORCE, so with tenant_mode OFF a customer could otherwise list, read, change or delete another customer's roles).
   * `customerScope` is the caller's own company from the signed token, or undefined for platform administrators (not limited).
   * A foreign role id is reported exactly like a missing one (404); a foreign company id in a list / create request is refused (403).
   */
  private assertRoleInScope(role: { roleId?: string; companyId?: string }, id: string, req: any): void {
    const scope = this.entitlements.customerScope(req?.user);
    if (scope && String(role.companyId) !== scope) throw new RoleNotFoundException(id);
  }

  /** For update / delete: read the role first only when the caller is limited to one company (platform administrators: unchanged flow). */
  private async assertOwnRole(id: string, req: any): Promise<void> {
    if (!this.entitlements.customerScope(req?.user)) return;
    this.assertRoleInScope(await this.getRoleUseCase.execute(id), id, req);
  }

  @Post()
  @HttpCode(HttpStatus.CREATED)
  @RequirePermissions('ROLE_CREATE')
  async create(@Body() createRoleDto: CreateRoleDto, @Request() req: any) {
    const scope = this.entitlements.customerScope(req?.user);
    if (scope) {
      if (createRoleDto.companyId && String(createRoleDto.companyId) !== scope) throw new ForbiddenException('You can only create roles for your own company.');
      createRoleDto.companyId = scope;
    }
    const role = await this.createRoleUseCase.execute(
      createRoleDto,
      req.user?.userId,
    );
    return {
      success: true,
      data: this.toResponseDto(role),
      message: 'Role created successfully',
    };
  }

  @Get()
  @RequirePermissions('ROLE_VIEW')
  async findAll(
    @Query('companyId') companyId?: string,
    @Query('activeOnly') activeOnly?: string,
    @Request() req?: any,
  ) {
    // Roles are company-specific in this project.
    // If client doesn't pass companyId, default to the authenticated user's companyId (additive, non-breaking).
    // A customer is always limited to its own company; only platform administrators may name another one.
    const scope = this.entitlements.customerScope(req?.user);
    if (scope && companyId && String(companyId) !== scope) throw new ForbiddenException('You can only list roles of your own company.');
    const effectiveCompanyId = scope ?? (companyId || req?.user?.companyId);
    const roles = await this.getAllRolesUseCase.execute(effectiveCompanyId, activeOnly === 'true');
    return {
      success: true,
      data: roles.map((r) => this.toResponseDto(r)),
      message: 'Roles retrieved successfully',
    };
  }

  @Get(':id')
  @RequirePermissions('ROLE_VIEW')
  async findOne(@Param('id') id: string, @Request() req: any) {
    const role = await this.getRoleUseCase.execute(id);
    this.assertRoleInScope(role, id, req);
    return {
      success: true,
      data: this.toResponseDto(role),
      message: 'Role retrieved successfully',
    };
  }

  @Put(':id')
  @RequirePermissions('ROLE_EDIT')
  async update(
    @Param('id') id: string,
    @Body() updateRoleDto: UpdateRoleDto,
    @Request() req: any,
  ) {
    await this.assertOwnRole(id, req);
    const role = await this.updateRoleUseCase.execute(
      id,
      updateRoleDto,
      req.user?.userId,
    );
    return {
      success: true,
      data: this.toResponseDto(role),
      message: 'Role updated successfully',
    };
  }

  @Delete(':id')
  @HttpCode(HttpStatus.NO_CONTENT)
  @RequirePermissions('ROLE_DELETE')
  async remove(@Param('id') id: string, @Request() req: any) {
    await this.assertOwnRole(id, req);
    await this.deleteRoleUseCase.execute(id);
  }

  /**
   * Map domain entity to response DTO
   */
  private toResponseDto(role: any): RoleResponseDto {
    return {
      roleId: role.roleId,
      companyId: role.companyId,
      roleName: role.roleName,
      roleDescription: role.roleDescription,
      landingPage: role.landingPage,
      accessLevel: role.accessLevel,
      status: role.status,
      createdBy: role.createdBy,
      createdOn: role.createdOn.toISOString(),
      modifiedBy: role.modifiedBy,
      modifiedOn: role.modifiedOn.toISOString(),
    };
  }
}
