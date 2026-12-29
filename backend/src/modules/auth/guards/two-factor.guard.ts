import {
  Injectable,
  CanActivate,
  ExecutionContext,
  ForbiddenException,
  Optional,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { DataSource } from 'typeorm';
import { ROLES_KEY } from '../../../common/decorators/roles.decorator';
import { User, UserRole } from '../../users/entities/user.entity';

/**
 * On routes restricted to ISSUER or ADMIN, requires those users to have 2FA
 * enabled. Must run after JwtAuthGuard.
 */
@Injectable()
export class TwoFactorGuard implements CanActivate {
  constructor(
    private readonly reflector: Reflector,
    @Optional() private readonly dataSource?: DataSource,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const roles = this.reflector.getAllAndOverride<UserRole[]>(ROLES_KEY, [
      context.getHandler(),
      context.getClass(),
    ]);
    const isPrivileged = (role: UserRole) =>
      role === UserRole.ISSUER || role === UserRole.ADMIN;

    if (!roles?.some(isPrivileged)) return true;

    const { user } = context.switchToHttp().getRequest();
    if (!user) return false;
    if (!isPrivileged(user.role)) return true;

    const record = await this.dataSource?.getRepository(User).findOne({
      where: { id: user.id },
      select: { id: true, twoFactorEnabled: true },
    });

    if (!record?.twoFactorEnabled) {
      throw new ForbiddenException(
        '2FA must be enabled for issuer and admin accounts',
      );
    }

    return true;
  }
}
