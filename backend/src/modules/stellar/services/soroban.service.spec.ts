import { Account, Keypair, StrKey } from '@stellar/stellar-sdk';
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

describe('SorobanService issuer signing', () => {
  const contractId = StrKey.encodeContract(Buffer.alloc(32, 7));
  const adminKeypair = Keypair.random();
  const issuerKeypair = Keypair.random();
  const ownerKeypair = Keypair.random();

  function buildService(issuerSecret?: string) {
    const logger = { warn: jest.fn(), error: jest.fn(), log: jest.fn() };
    const config: Record<string, string | undefined> = {
      SOROBAN_RPC_URL: 'https://soroban-testnet.stellar.org',
      STELLAR_NETWORK: 'testnet',
      SOROBAN_ADMIN_SECRET: adminKeypair.secret(),
      STELLAR_ISSUER_SECRET_KEY: issuerSecret,
      CERTIFICATE_CONTRACT_ID: contractId,
    };
    const configService = {
      get: jest.fn((key: string) => config[key]),
    };
    const service = new SorobanService(configService as any, logger as any);
    service.onModuleInit();

    let submitted: any;
    const mockServer = {
      getAccount: jest.fn((publicKey: string) =>
        Promise.resolve(new Account(publicKey, '123')),
      ),
      getFeeStats: jest.fn().mockResolvedValue({
        sorobanInclusionFee: { p95: '100' },
      }),
      sendTransaction: jest.fn((tx: any) => {
        submitted = tx;
        return Promise.resolve({ status: 'PENDING', hash: 'tx-hash' });
      }),
      getTransaction: jest.fn().mockResolvedValue({ status: 'SUCCESS' }),
    };
    (service as any).server = mockServer;

    return {
      service,
      logger,
      mockServer,
      getSubmitted: () => submitted,
    };
  }

  it('signs issuance with the configured issuer key, not the admin key', async () => {
    const { service, mockServer, getSubmitted } = buildService(
      issuerKeypair.secret(),
    );

    const hash = await service.issueCertificate(
      'cert-1',
      issuerKeypair.publicKey(),
      ownerKeypair.publicKey(),
      'metadata-uri',
      1893456000,
    );

    expect(hash).toBe('tx-hash');
    expect(mockServer.getAccount).toHaveBeenCalledWith(
      issuerKeypair.publicKey(),
    );
    const tx = getSubmitted();
    const signature = tx.signatures[0].signature();
    expect(issuerKeypair.verify(tx.hash(), signature)).toBe(true);
    expect(adminKeypair.verify(tx.hash(), signature)).toBe(false);
  });

  it('refuses issuance for an issuer the configured key does not control', async () => {
    const { service, logger, mockServer } = buildService(
      issuerKeypair.secret(),
    );

    // The admin key is configured for admin operations, but it must never be
    // used to sign issuance on behalf of this issuer address.
    const hash = await service.issueCertificate(
      'cert-1',
      adminKeypair.publicKey(),
      ownerKeypair.publicKey(),
      'metadata-uri',
    );

    expect(hash).toBeNull();
    expect(mockServer.getAccount).not.toHaveBeenCalled();
    expect(mockServer.sendTransaction).not.toHaveBeenCalled();
    expect(logger.error).toHaveBeenCalledWith(
      expect.stringContaining('does not match issuer address'),
    );
  });

  it('refuses issuance when no issuer signing key is configured', async () => {
    const { service, logger, mockServer } = buildService(undefined);

    const hash = await service.issueCertificate(
      'cert-1',
      adminKeypair.publicKey(),
      ownerKeypair.publicKey(),
      'metadata-uri',
    );

    expect(hash).toBeNull();
    expect(mockServer.sendTransaction).not.toHaveBeenCalled();
    expect(logger.error).toHaveBeenCalledWith(
      expect.stringContaining('Issuer signing key is not configured'),
    );
  });

  it('signs revocation with the configured issuer key, not the admin key', async () => {
    const { service, mockServer, getSubmitted } = buildService(
      issuerKeypair.secret(),
    );

    const revoked = await service.revokeCertificate(
      'cert-1',
      issuerKeypair.publicKey(),
      'reason',
    );

    expect(revoked).toBe(true);
    expect(mockServer.getAccount).toHaveBeenCalledWith(
      issuerKeypair.publicKey(),
    );
    const tx = getSubmitted();
    const signature = tx.signatures[0].signature();
    expect(issuerKeypair.verify(tx.hash(), signature)).toBe(true);
    expect(adminKeypair.verify(tx.hash(), signature)).toBe(false);
  });

  it('refuses revocation when the issuer address does not match the issuer key', async () => {
    const { service, mockServer } = buildService(issuerKeypair.secret());

    const revoked = await service.revokeCertificate(
      'cert-1',
      adminKeypair.publicKey(),
      'reason',
    );

    expect(revoked).toBe(false);
    expect(mockServer.sendTransaction).not.toHaveBeenCalled();
  });
});
