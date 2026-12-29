import { ExecutionContext } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Reflector } from '@nestjs/core';
import { JwtService } from '@nestjs/jwt';
import { LogContext } from '../logging/logging.service';
import { JwtAuthGuard } from './jwt-auth.guard';
import { AuthException } from '../exceptions';
import { ErrorCode } from '../constants/error-codes';

describe('JwtAuthGuard request log context', () => {
  it('attaches the authenticated userId to the log context', async () => {
    const jwtService = {
      verify: jest.fn().mockReturnValue({
        sub: 'user-42',
        email: 'user@example.com',
        role: 'user',
      }),
    } as unknown as JwtService;
    const reflector = {
      getAllAndOverride: jest.fn().mockReturnValue(false),
    } as unknown as Reflector;
    const configService = {
      get: jest.fn().mockReturnValue('secret'),
    } as unknown as ConfigService;
    const guard = new JwtAuthGuard(jwtService, reflector, configService);

    const request = {
      headers: { authorization: 'Bearer token' },
      context: { correlationId: 'corr-1' } as LogContext,
    };
    const executionContext = {
      getHandler: () => ({}),
      getClass: () => ({}),
      switchToHttp: () => ({
        getRequest: () => request,
      }),
    } as unknown as ExecutionContext;

    await expect(guard.canActivate(executionContext)).resolves.toBe(true);

    expect(request.context.userId).toBe('user-42');
    expect(request.context.correlationId).toBe('corr-1');
  });
});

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
