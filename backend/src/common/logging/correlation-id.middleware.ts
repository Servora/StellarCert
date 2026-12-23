import { Injectable, NestMiddleware } from '@nestjs/common';
import { Request, Response, NextFunction } from 'express';
import { LoggingService, LogContext } from '../logging/logging.service';

@Injectable()
export class CorrelationIdMiddleware implements NestMiddleware {
  constructor(private loggingService: LoggingService) {}

  use(req: Request, res: Response, next: NextFunction): void {
    const contextOverrides: Partial<LogContext> = {};
    const correlationId = req.headers['x-correlation-id'] as
      | string
      | undefined;
    const requestId = req.headers['x-request-id'] as string | undefined;

    if (correlationId) {
      contextOverrides.correlationId = correlationId;
    }
    if (requestId) {
      contextOverrides.requestId = requestId;
    }

    const userId = (req as any).user?.id;
    if (userId !== undefined) {
      contextOverrides.userId = userId;
    }

    // Keep request data on req.context; LoggingService only creates the context.
    const context = this.loggingService.createContext(contextOverrides);
    const requestCorrelationId = context.correlationId;

    // Store context on request object for later use
    (req as any).context = context;

    // Add correlation ID to response headers
    res.setHeader('x-correlation-id', requestCorrelationId as string);
    res.setHeader('x-request-id', context.requestId as string);

    // The JWT guard fills in context.userId once req.user is authenticated;
    // request start is logged by LoggingInterceptor after guards run.

    // Hook into response to log completion
    const originalSend = res.send.bind(res);
    const loggingService = this.loggingService;
    res.send = function (data: any) {
      loggingService.log(
        `${req.method} ${req.path} - Response sent with status ${res.statusCode}`,
        context,
      );
      return originalSend(data);
    };

    next();
  }
}
