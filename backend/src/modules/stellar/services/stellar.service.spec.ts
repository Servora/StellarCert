import { StellarService } from './stellar.service';

describe('StellarService.verifyTransaction', () => {
  let service: StellarService;
  let logger: { warn: jest.Mock; error: jest.Mock; log: jest.Mock };
  let transactionCall: jest.Mock;

  beforeEach(() => {
    logger = { warn: jest.fn(), error: jest.fn(), log: jest.fn() };
    service = new StellarService({} as any, logger as any);
    transactionCall = jest.fn();
    (service as any).server = {
      transactions: jest.fn(() => ({
        transaction: jest.fn(() => ({
          call: transactionCall,
        })),
      })),
    };
  });

  it('reports a failed Horizon transaction as unsuccessful', async () => {
    transactionCall.mockResolvedValue({
      hash: 'failed-hash',
      successful: false,
      ledger_attr: 42,
    });

    await expect(service.verifyTransaction('failed-hash')).resolves.toEqual({
      hash: 'failed-hash',
      successful: false,
      ledger: 42,
    });
  });

  it('reports a successful Horizon transaction as successful', async () => {
    transactionCall.mockResolvedValue({
      hash: 'successful-hash',
      successful: true,
      ledger_attr: 43,
    });

    await expect(service.verifyTransaction('successful-hash')).resolves.toEqual(
      {
        hash: 'successful-hash',
        successful: true,
        ledger: 43,
      },
    );
  });

  it('only reports success when Horizon explicitly marks it successful', async () => {
    transactionCall.mockResolvedValue({
      hash: 'missing-flag-hash',
      ledger_attr: 44,
    });

    await expect(
      service.verifyTransaction('missing-flag-hash'),
    ).resolves.toEqual({
      hash: 'missing-flag-hash',
      successful: false,
      ledger: 44,
    });
  });

  it('returns an unsuccessful result with the error when Horizon lookup fails', async () => {
    transactionCall.mockRejectedValue(new Error('Transaction not found'));

    await expect(service.verifyTransaction('missing-hash')).resolves.toEqual({
      hash: 'missing-hash',
      successful: false,
      error: 'Transaction not found',
    });
    expect(logger.error).toHaveBeenCalledWith(
      'Failed to verify transaction missing-hash: Transaction not found',
    );
  });
});
