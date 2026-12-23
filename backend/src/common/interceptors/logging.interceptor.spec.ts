import { CallHandler, ExecutionContext } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { firstValueFrom, of } from 'rxjs';
import { LogContext, LoggingService } from '../logging/logging.service';
import { LoggingInterceptor } from './logging.interceptor';

describe('LoggingInterceptor', () => {
  it('logs request start with the authenticated userId', async () => {
    const loggingService = new LoggingService({
      get: jest.fn(),
    } as unknown as ConfigService);
    const log = jest
      .spyOn(loggingService, 'log')
      .mockImplementation(() => undefined);
    const interceptor = new LoggingInterceptor(loggingService);

    const requestContext: LogContext = {
      correlationId: 'corr-1',
      requestId: 'req-1',
      userId: 'user-42',
    };
    const request = {
      method: 'GET',
      url: '/certificates',
      path: '/certificates',
      context: requestContext,
      body: undefined,
      query: {},
      params: {},
    };
    const response = { statusCode: 200 };
    const executionContext = {
      switchToHttp: () => ({
        getRequest: () => request,
        getResponse: () => response,
      }),
    } as unknown as ExecutionContext;
    const next: CallHandler = { handle: () => of({ ok: true }) };

    await firstValueFrom(interceptor.intercept(executionContext, next));

    expect(log).toHaveBeenNthCalledWith(
      1,
      'GET /certificates - Request started',
      requestContext,
    );
    expect(log.mock.calls[0][1]).toEqual(
      expect.objectContaining({ userId: 'user-42' }),
    );
  });
});
