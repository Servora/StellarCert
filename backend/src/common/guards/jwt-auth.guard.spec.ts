import { ExecutionContext } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import { Reflector } from '@nestjs/core';
import { JwtAuthGuard } from './jwt-auth.guard';
import { AuthException } from '../exceptions';
import { ErrorCode } from '../constants/error-codes';

const SECRET = 'test-access-secret';

function createContext(authorization?: string) {
  const request: any = {
    headers: authorization ? { authorization } : {},
  };
  const context = {
    getHandler: () => ({}),
    getClass: () => ({}),
    switchToHttp: () => ({
      getRequest: () => request,
      getResponse: () => ({}),
    }),
  } as unknown as ExecutionContext;
  return { context, request };
}

function createGuard() {
  const jwtService = new JwtService();
  const reflector = {
    getAllAndOverride: jest.fn().mockReturnValue(false),
  } as unknown as Reflector;
  const configService = {
    get: jest.fn((key: string) =>
      key === 'JWT_ACCESS_SECRET' ? SECRET : undefined,
    ),
  } as unknown as ConfigService;
  return {
    guard: new JwtAuthGuard(jwtService, reflector, configService),
    jwtService,
  };
}

describe('JwtAuthGuard token type claim (#1460)', () => {
  it('rejects a 2FA pre-auth token signed with the access secret', async () => {
    const { guard, jwtService } = createGuard();
    const token = jwtService.sign(
      { sub: 'user-1', type: 'pre-auth' },
      { secret: SECRET, expiresIn: '5m' },
    );
    const { context, request } = createContext(`Bearer ${token}`);

    await expect(guard.canActivate(context)).rejects.toThrow(AuthException);
    await expect(guard.canActivate(context)).rejects.toMatchObject({
      response: { errorCode: ErrorCode.TOKEN_INVALID },
    });
    expect(request.user).toBeUndefined();
  });

  it('rejects any token whose type claim is not access', async () => {
    const { guard, jwtService } = createGuard();
    const token = jwtService.sign(
      { sub: 'user-1', email: 'a@b.com', role: 'USER', type: 'refresh' },
      { secret: SECRET, expiresIn: '5m' },
    );
    const { context } = createContext(`Bearer ${token}`);

    await expect(guard.canActivate(context)).rejects.toThrow(
      'Invalid token type',
    );
  });

  it('accepts an access token carrying type "access"', async () => {
    const { guard, jwtService } = createGuard();
    const token = jwtService.sign(
      { sub: 'user-1', email: 'a@b.com', role: 'USER', type: 'access' },
      { secret: SECRET, expiresIn: '5m' },
    );
    const { context, request } = createContext(`Bearer ${token}`);

    await expect(guard.canActivate(context)).resolves.toBe(true);
    expect(request.user).toMatchObject({
      id: 'user-1',
      sub: 'user-1',
      email: 'a@b.com',
      role: 'USER',
    });
  });

  it('still accepts legacy access tokens without a type claim', async () => {
    const { guard, jwtService } = createGuard();
    const token = jwtService.sign(
      { sub: 'user-1', email: 'a@b.com', role: 'USER' },
      { secret: SECRET, expiresIn: '5m' },
    );
    const { context, request } = createContext(`Bearer ${token}`);

    await expect(guard.canActivate(context)).resolves.toBe(true);
    expect(request.user.id).toBe('user-1');
  });
});
