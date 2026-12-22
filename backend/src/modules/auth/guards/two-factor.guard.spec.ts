import { ForbiddenException } from '@nestjs/common';
import { UserRole } from '../../users/entities/user.entity';
import { TwoFactorGuard } from './two-factor.guard';

const run = (roles: UserRole[] | undefined, role: UserRole, enabled = false) => {
  const reflector = { getAllAndOverride: () => roles };
  const dataSource = {
    getRepository: () => ({
      findOne: async () => ({ twoFactorEnabled: enabled }),
    }),
  };
  const context = {
    getHandler: () => null,
    getClass: () => null,
    switchToHttp: () => ({ getRequest: () => ({ user: { id: '1', role } }) }),
  };
  return new TwoFactorGuard(
    reflector as never,
    dataSource as never,
  ).canActivate(context as never);
};

describe('TwoFactorGuard', () => {
  it.each([UserRole.ADMIN, UserRole.ISSUER])(
    'blocks %s without 2FA',
    async (role) => {
      await expect(run([role], role)).rejects.toThrow(ForbiddenException);
    },
  );

  it('allows an admin with 2FA', async () => {
    await expect(run([UserRole.ADMIN], UserRole.ADMIN, true)).resolves.toBe(true);
  });

  it('ignores routes without @Roles', async () => {
    await expect(run(undefined, UserRole.ADMIN)).resolves.toBe(true);
  });

  it('ignores other roles', async () => {
    await expect(
      run([UserRole.ADMIN, UserRole.USER], UserRole.USER),
    ).resolves.toBe(true);
  });
});
