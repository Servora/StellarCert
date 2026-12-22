import { ConfigService } from '@nestjs/config';
import { LoggingService, LogContext } from './logging.service';

describe('LoggingService request context', () => {
  let service: LoggingService;

  beforeEach(() => {
    service = new LoggingService({
      get: jest.fn(),
    } as unknown as ConfigService);
  });

  describe('createContext', () => {
    it('creates unique IDs for each request context', () => {
      const first = service.createContext();
      const second = service.createContext();
      const uuidPattern =
        /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

      expect(first.correlationId).toEqual(expect.stringMatching(uuidPattern));
      expect(first.requestId).toEqual(expect.stringMatching(uuidPattern));
      expect(second.correlationId).toEqual(expect.stringMatching(uuidPattern));
      expect(second.requestId).toEqual(expect.stringMatching(uuidPattern));
      expect(first.correlationId).not.toBe(second.correlationId);
      expect(first.requestId).not.toBe(second.requestId);
      expect(first).not.toBe(second);
    });

    it('preserves supplied IDs and metadata without mutating overrides', () => {
      const overrides: Partial<LogContext> = {
        correlationId: 'correlation-from-client',
        requestId: 'request-from-client',
        userId: 'user-42',
        source: 'api',
      };

      const context = service.createContext(overrides);

      expect(context).toEqual({
        correlationId: 'correlation-from-client',
        requestId: 'request-from-client',
        userId: 'user-42',
        source: 'api',
      });
      expect(context).not.toBe(overrides);
      expect(overrides).toEqual({
        correlationId: 'correlation-from-client',
        requestId: 'request-from-client',
        userId: 'user-42',
        source: 'api',
      });
    });
  });
});
