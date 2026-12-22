import { SorobanService } from './soroban.service';

describe('SorobanService.estimateTransactionFee', () => {
  let service: SorobanService;
  let logger: { warn: jest.Mock; error: jest.Mock; log: jest.Mock };
  let server: { getFeeStats: jest.Mock };

  beforeEach(() => {
    logger = { warn: jest.fn(), error: jest.fn(), log: jest.fn() };
    service = new SorobanService({} as any, logger as any);
    server = { getFeeStats: jest.fn() };
    (service as any).server = server;
  });

  it('uses the Soroban inclusion-fee p95 estimate', async () => {
    server.getFeeStats.mockResolvedValue({
      sorobanInclusionFee: { p50: '100', p95: '350' },
      inclusionFee: { p95: '150' },
    });

    await expect(service.estimateTransactionFee()).resolves.toBe('350');
  });

  it('falls back to the standard inclusion fee when Soroban stats are absent', async () => {
    server.getFeeStats.mockResolvedValue({
      inclusionFee: { p50: '180' },
    });

    await expect(service.estimateTransactionFee()).resolves.toBe('180');
  });

  it('never returns less than the 100-stroop network minimum', async () => {
    server.getFeeStats.mockResolvedValue({
      sorobanInclusionFee: { p95: '50' },
    });

    await expect(service.estimateTransactionFee()).resolves.toBe('100');
  });

  it('falls back to 100 stroops and warns when fee stats are unavailable', async () => {
    server.getFeeStats.mockRejectedValue(new Error('rpc unavailable'));

    await expect(service.estimateTransactionFee()).resolves.toBe('100');
    expect(logger.warn).toHaveBeenCalledWith(
      expect.stringContaining('using fallback 100 stroops'),
    );
  });

  it('falls back to 100 stroops and warns when no usable fee is returned', async () => {
    server.getFeeStats.mockResolvedValue({});

    await expect(service.estimateTransactionFee()).resolves.toBe('100');
    expect(logger.warn).toHaveBeenCalledWith(
      expect.stringContaining('no usable inclusion fee'),
    );
  });
});
