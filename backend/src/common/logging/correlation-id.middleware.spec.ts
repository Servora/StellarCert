import { ConfigService } from '@nestjs/config';
import { Request, Response } from 'express';
import { CorrelationIdMiddleware } from './correlation-id.middleware';
import { LoggingService, LogContext } from './logging.service';

type RequestWithLogContext = Request & {
  context?: LogContext;
  user?: { id?: string };
};

describe('CorrelationIdMiddleware', () => {
  let loggingService: LoggingService;
  let middleware: CorrelationIdMiddleware;

  beforeEach(() => {
    loggingService = new LoggingService({
      get: jest.fn(),
    } as unknown as ConfigService);
    jest.spyOn(loggingService, 'log').mockImplementation(() => undefined);
    middleware = new CorrelationIdMiddleware(loggingService);
  });

  function createRequest(
    headers: Record<string, string> = {},
  ): RequestWithLogContext {
    return {
      method: 'GET',
      path: '/certificates',
      headers,
    } as unknown as RequestWithLogContext;
  }

  function createResponse(): Response {
    return {
      statusCode: 200,
      setHeader: jest.fn(),
      send: jest.fn().mockReturnValue('sent'),
    } as unknown as Response;
  }

  it('reuses one request context for request and response logs', () => {
    const request = createRequest();
    const response = createResponse();
    const next = jest.fn();
    const createContext = jest.spyOn(loggingService, 'createContext');

    middleware.use(request, response, next);

    expect(createContext).toHaveBeenCalledWith({});
    expect(request.context?.userId).toBeUndefined();
    expect(request.context?.correlationId).toEqual(
      expect.stringMatching(
        /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i,
      ),
    );
    expect(request.context?.requestId).toEqual(
      expect.stringMatching(
        /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i,
      ),
    );
    expect(response.setHeader).toHaveBeenNthCalledWith(
      1,
      'x-correlation-id',
      request.context?.correlationId,
    );
    expect(response.setHeader).toHaveBeenNthCalledWith(
      2,
      'x-request-id',
      request.context?.requestId,
    );
    expect(loggingService.log).not.toHaveBeenCalled();
    expect(next).toHaveBeenCalledTimes(1);

    // Guards run after middleware and attach the authenticated user.
    request.user = { id: 'user-42' };
    request.context!.userId = 'user-42';

    response.send('payload');

    expect(loggingService.log).toHaveBeenCalledTimes(1);
    expect(loggingService.log).toHaveBeenNthCalledWith(
      1,
      'GET /certificates - Response sent with status 200',
      request.context,
    );
    expect(request.context?.userId).toBe('user-42');
  });

  it('passes supplied IDs through the shared context factory', () => {
    const request = createRequest({
      'x-correlation-id': 'correlation-from-client',
      'x-request-id': 'request-from-client',
    });
    const response = createResponse();
    const next = jest.fn();
    const createContext = jest.spyOn(loggingService, 'createContext');

    middleware.use(request, response, next);

    expect(createContext).toHaveBeenCalledWith({
      correlationId: 'correlation-from-client',
      requestId: 'request-from-client',
    });
    expect(request.context).toEqual(
      expect.objectContaining({
        correlationId: 'correlation-from-client',
        requestId: 'request-from-client',
      }),
    );
    expect(response.setHeader).toHaveBeenNthCalledWith(
      1,
      'x-correlation-id',
      'correlation-from-client',
    );
    expect(response.setHeader).toHaveBeenNthCalledWith(
      2,
      'x-request-id',
      'request-from-client',
    );
  });
});
