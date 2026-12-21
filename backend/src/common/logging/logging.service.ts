import { Injectable, Logger as NestLogger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { randomUUID as uuidv4 } from 'crypto';

export interface LogContext {
  correlationId?: string;
  userId?: string;
  requestId?: string;
  [key: string]: unknown;
}

@Injectable()
export class LoggingService {
  private readonly logger = new NestLogger(LoggingService.name);

  constructor(private configService: ConfigService) {}

  /**
   * Generate or retrieve correlation ID
   */
  generateCorrelationId(): string {
    return uuidv4();
  }

  /**
   * Create a new context with correlation ID
   */
  createContext(overrides?: Partial<LogContext>): LogContext {
    return {
      correlationId: this.generateCorrelationId(),
      requestId: uuidv4(),
      ...overrides,
    };
  }

  /**
   * Log with context
   */
  log(message: string, context?: LogContext): void {
    const logEntry = this.formatLog('LOG', message, context);
    console.log(logEntry);
  }

  /**
   * Log error with context
   */
  error(message: string, error?: unknown, context?: LogContext): void {
    const logEntry = this.formatLog('ERROR', message, context, error);
    console.error(logEntry);
  }

  /**
   * Log warning with context
   */
  warn(message: string, context?: LogContext): void {
    const logEntry = this.formatLog('WARN', message, context);
    console.warn(logEntry);
  }

  /**
   * Log debug with context
   */
  debug(message: string, context?: LogContext): void {
    if (this.configService.get<string>('NODE_ENV') !== 'production') {
      const logEntry = this.formatLog('DEBUG', message, context);
      console.debug(logEntry);
    }
  }

  /**
   * Format log entry
   */
  private formatLog(
    level: string,
    message: string,
    context?: LogContext,
    error?: unknown,
  ): string {
    const timestamp = new Date().toISOString();
    const correlationId = context?.correlationId || 'N/A';
    const requestId = context?.requestId || 'N/A';
    const userId = context?.userId || 'N/A';

    let errorDetails: Record<string, unknown> | undefined;
    if (error instanceof Error) {
      errorDetails = { message: error.message, stack: error.stack };
    } else if (error) {
      errorDetails = { message: String(error) };
    }

    const logObject = {
      timestamp,
      level,
      message,
      correlationId,
      requestId,
      userId,
      ...(context && { context }),
      ...(errorDetails && { error: errorDetails }),
    };

    return JSON.stringify(logObject);
  }
}
