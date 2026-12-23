import { ExecutionContext } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Reflector } from '@nestjs/core';
import { JwtService } from '@nestjs/jwt';
import { LogContext } from '../logging/logging.service';
import { JwtAuthGuard } from './jwt-auth.guard';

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
      switchToHttp: () => ({
        getRequest: () => request,
      }),
    } as unknown as ExecutionContext;

    await expect(guard.canActivate(executionContext)).resolves.toBe(true);

    expect(request.context.userId).toBe('user-42');
    expect(request.context.correlationId).toBe('corr-1');
  });
});
