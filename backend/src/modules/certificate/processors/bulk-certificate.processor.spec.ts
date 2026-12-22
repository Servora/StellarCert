import { ConflictException } from '@nestjs/common';
import { BulkCertificateProcessor } from './bulk-certificate.processor';

function createFakeCheckpointRedis() {
  const hashes = new Map<string, Map<string, string>>();
  return {
    hashes,
    redis: {
      hgetall: jest.fn((key: string) =>
        Promise.resolve(Object.fromEntries(hashes.get(key) ?? [])),
      ),
      hset: jest.fn((key: string, field: string, value: string) => {
        const hash = hashes.get(key) ?? new Map<string, string>();
        hash.set(field, value);
        hashes.set(key, hash);
        return Promise.resolve(1);
      }),
      del: jest.fn((key: string) =>
        Promise.resolve(hashes.delete(key) ? 1 : 0),
      ),
      expire: jest.fn(() => Promise.resolve(1)),
    },
  };
}

describe('BulkCertificateProcessor', () => {
  let processor: BulkCertificateProcessor;
  let mockCertificateService: any;
  let mockNotificationsGateway: any;
  let mockServer: any;

  beforeEach(() => {
    mockCertificateService = {
      issue: jest
        .fn()
        .mockResolvedValue({ id: 'cert-1', certificateId: 'CERT-2026-001' }),
    };
    mockServer = {
      to: jest.fn().mockReturnThis(),
      emit: jest.fn(),
    };
    mockNotificationsGateway = {
      server: mockServer,
    };

    processor = new BulkCertificateProcessor(
      mockCertificateService,
      mockNotificationsGateway,
    );
  });

  it('processes each certificate row and emits progress over socket', async () => {
    const job = {
      id: 'job-101',
      data: {
        issuerId: 'issuer-1',
        rows: [
          {
            dto: {
              recipientEmail: 'a@example.com',
              recipientName: 'Alice',
              title: 'Course 1',
            },
          },
          {
            dto: {
              recipientEmail: 'b@example.com',
              recipientName: 'Bob',
              title: 'Course 2',
            },
          },
        ],
      },
      progress: jest.fn().mockResolvedValue(true),
    };

    await processor.handleBulkIssuance(job as any);

    expect(mockCertificateService.issue).toHaveBeenCalledTimes(2);
    expect(job.progress).toHaveBeenCalledWith(50);
    expect(job.progress).toHaveBeenCalledWith(100);

    expect(mockServer.to).toHaveBeenCalledWith('user_issuer-1');
    expect(mockServer.emit).toHaveBeenCalledWith(
      'bulkIssuanceProgress',
      expect.objectContaining({
        jobId: 'job-101',
        total: 2,
        current: 2,
        progress: 100,
        successful: 2,
        failed: 0,
        status: 'completed',
      }),
    );
  });

  it('handles errors on a single row, continues processing and emits failed progress count', async () => {
    mockCertificateService.issue
      .mockRejectedValueOnce(new Error('Stellar error'))
      .mockResolvedValueOnce({ id: 'cert-2', certificateId: 'CERT-2026-002' });

    const job = {
      id: 'job-102',
      data: {
        issuerId: 'issuer-2',
        rows: [
          {
            dto: {
              recipientEmail: 'fail@example.com',
              recipientName: 'Fails',
              title: 'Fail Cert',
            },
          },
          {
            dto: {
              recipientEmail: 'ok@example.com',
              recipientName: 'Ok',
              title: 'Ok Cert',
            },
          },
        ],
      },
      progress: jest.fn().mockResolvedValue(true),
    };

    await processor.handleBulkIssuance(job as any);

    expect(mockCertificateService.issue).toHaveBeenCalledTimes(2);
    expect(mockServer.emit).toHaveBeenLastCalledWith(
      'bulkIssuanceProgress',
      expect.objectContaining({
        jobId: 'job-102',
        total: 2,
        current: 2,
        progress: 100,
        successful: 1,
        failed: 1,
        status: 'completed',
      }),
    );
  });

  it('retries only unfinished rows on a later attempt using the persisted checkpoint', async () => {
    const { redis } = createFakeCheckpointRedis();
    const failingIssue = jest
      .fn()
      .mockRejectedValueOnce(new Error('Temporary Stellar error'))
      .mockResolvedValueOnce({ id: 'cert-2', certificateId: 'CERT-2026-002' })
      .mockResolvedValueOnce({ id: 'cert-1', certificateId: 'CERT-2026-001' });
    mockCertificateService.issue = failingIssue;

    const baseJob = {
      id: 'job-103',
      opts: { attempts: 3 },
      queue: { client: redis },
      data: {
        issuerId: 'issuer-3',
        checkpointId: 'checkpoint-103',
        rows: [
          {
            dto: {
              recipientEmail: 'a@example.com',
              recipientName: 'Alice',
              title: 'Course 1',
            },
            idempotencyKey: 'bulk:checkpoint-103:0',
          },
          {
            dto: {
              recipientEmail: 'b@example.com',
              recipientName: 'Bob',
              title: 'Course 2',
            },
            idempotencyKey: 'bulk:checkpoint-103:1',
          },
        ],
      },
      progress: jest.fn().mockResolvedValue(true),
    };

    // First attempt: row 1 fails transiently, so the job is failed to trigger
    // Bull's retry; row 2 succeeded and is written to the checkpoint.
    await expect(
      processor.handleBulkIssuance({ ...baseJob, attemptsMade: 0 } as any),
    ).rejects.toThrow(/retryable failed row/);

    expect(failingIssue).toHaveBeenCalledTimes(2);
    expect(redis.hset).toHaveBeenCalledWith(
      expect.any(String),
      '1',
      expect.stringContaining('"status":"completed"'),
    );

    // Retry attempt: row 2 is skipped and only row 1 is issued again.
    await processor.handleBulkIssuance({
      ...baseJob,
      attemptsMade: 1,
      progress: jest.fn().mockResolvedValue(true),
    } as any);

    expect(failingIssue).toHaveBeenCalledTimes(3);
    expect(failingIssue).toHaveBeenLastCalledWith(
      expect.objectContaining({ recipientEmail: 'a@example.com' }),
      'issuer-3',
      'bulk-issuance',
      'Bulk Issuance Job',
      'bulk:checkpoint-103:0',
    );
    expect(mockServer.emit).toHaveBeenLastCalledWith(
      'bulkIssuanceProgress',
      expect.objectContaining({
        jobId: 'job-103',
        total: 2,
        successful: 2,
        failed: 0,
        status: 'completed',
      }),
    );
  });

  it('does not retry permanent 4xx row failures', async () => {
    mockCertificateService.issue.mockRejectedValueOnce(
      new ConflictException('Duplicate certificate'),
    );

    const job = {
      id: 'job-104',
      opts: { attempts: 3 },
      attemptsMade: 0,
      data: {
        issuerId: 'issuer-4',
        rows: [
          {
            dto: {
              recipientEmail: 'dup@example.com',
              recipientName: 'Dup',
              title: 'Duplicate Cert',
            },
          },
        ],
      },
      progress: jest.fn().mockResolvedValue(true),
    };

    await expect(
      processor.handleBulkIssuance(job as any),
    ).resolves.toBeUndefined();
    expect(mockCertificateService.issue).toHaveBeenCalledTimes(1);
    expect(mockServer.emit).toHaveBeenLastCalledWith(
      'bulkIssuanceProgress',
      expect.objectContaining({ successful: 0, failed: 1 }),
    );
  });
});
