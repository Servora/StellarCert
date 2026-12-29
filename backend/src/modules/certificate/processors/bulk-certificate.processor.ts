import { HttpException, Injectable, Logger } from '@nestjs/common';
import { Process, Processor } from '@nestjs/bull';
import type { Job } from 'bull';
import { CertificateService } from '../certificate.service';
import { IssueCertificateDto } from '../dto/issue-certificate.dto';
import { NotificationsGateway } from '../../notifications/notifications.gateway';

export const BULK_CERTIFICATE_QUEUE_NAME = 'bulk-certificate-issuance-queue';

/** How many times a bulk job is tried before it is left failed. */
export const BULK_ISSUANCE_ATTEMPTS = 3;

/** First retry delay; Bull doubles it on each further attempt. */
export const BULK_ISSUANCE_BACKOFF_DELAY_MS = 5000;

/** How long per-row checkpoint data is kept in Redis. */
export const BULK_ISSUANCE_CHECKPOINT_TTL_SECONDS = 7 * 24 * 60 * 60;

export enum BulkJobType {
  PROCESS_BULK_ISSUANCE = 'process-bulk-issuance',
}

export interface BulkIssuanceRow {
  dto: IssueCertificateDto;
  overrideReason?: string;
  /** Stable key that makes re-running this row safe. */
  idempotencyKey?: string;
}

export interface BulkIssuanceJobData {
  issuerId: string;
  rows: BulkIssuanceRow[];
  /** Stable id shared by retries and resumes of the same upload. */
  checkpointId?: string;
}

export interface BulkIssuanceProgressPayload {
  jobId: string | number;
  total: number;
  current: number;
  progress: number;
  successful: number;
  failed: number;
  status: 'processing' | 'completed' | 'failed';
  currentCertificateId?: string;
  error?: string;
}

type RowStatus = 'completed' | 'failed';

interface RowCheckpoint {
  status: RowStatus;
  certificateId?: string;
  error?: string;
}

type CheckpointRedis = {
  hgetall(key: string): Promise<Record<string, string>>;
  hset(key: string, field: string, value: string): Promise<unknown>;
  del(key: string): Promise<unknown>;
  expire(key: string, seconds: number): Promise<unknown>;
};

@Processor(BULK_CERTIFICATE_QUEUE_NAME)
@Injectable()
export class BulkCertificateProcessor {
  private readonly logger = new Logger(BulkCertificateProcessor.name);
  /** Fallback used when the job has no Redis client (for example tests). */
  private readonly localCheckpoints = new Map<
    string,
    Record<number, RowCheckpoint>
  >();

  constructor(
    private readonly certificateService: CertificateService,
    private readonly notificationsGateway: NotificationsGateway,
  ) {}

  @Process(BulkJobType.PROCESS_BULK_ISSUANCE)
  async handleBulkIssuance(job: Job<BulkIssuanceJobData>): Promise<void> {
    const { issuerId, rows, checkpointId } = job.data;
    const total = rows.length;
    const checkpointKey = checkpointId || String(job.id);
    const maxAttempts = job.opts?.attempts ?? 1;
    const attemptNumber = (job.attemptsMade ?? 0) + 1;

    const priorResults = await this.loadCheckpoints(job, checkpointKey);

    let successful = 0;
    let failed = 0;
    let retryableFailed = 0;

    this.logger.log(
      `Starting bulk issuance job ${job.id} for issuer ${issuerId} with ${total} certificates (attempt ${attemptNumber}/${maxAttempts})`,
    );

    // Emit initial progress
    this.emitProgress(issuerId, {
      jobId: job.id,
      total,
      current: 0,
      progress: 0,
      successful: 0,
      failed: 0,
      status: 'processing',
    });

    for (let i = 0; i < rows.length; i++) {
      const row = rows[i];
      const prior = priorResults[i];

      // A row that already succeeded on an earlier attempt must not be
      // issued again; just carry its result into the counters and progress.
      if (prior?.status === 'completed') {
        successful++;
        await job.progress(Math.round(((i + 1) / total) * 100));
        this.emitProgress(issuerId, {
          jobId: job.id,
          total,
          current: i + 1,
          progress: Math.round(((i + 1) / total) * 100),
          successful,
          failed,
          status: 'processing',
          currentCertificateId: prior.certificateId,
        });
        continue;
      }

      const idempotencyKey = row.idempotencyKey || `${checkpointKey}:${i}`;
      try {
        // issue() takes the duplicate-override reason from the DTO; passing
        // it as an extra argument was silently dropped, so rows the issuer
        // had approved despite a duplicate warning were blocked again here.
        const cert = await this.certificateService.issue(
          { ...row.dto, overrideReason: row.overrideReason } as typeof row.dto,
          issuerId,
          'bulk-issuance',
          'Bulk Issuance Job',
          idempotencyKey,
        );
        successful++;
        const certificateId = cert.certificateId || cert.id;
        await this.saveCheckpoint(job, checkpointKey, i, {
          status: 'completed',
          certificateId,
        });

        await job.progress(Math.round(((i + 1) / total) * 100));

        this.emitProgress(issuerId, {
          jobId: job.id,
          total,
          current: i + 1,
          progress: Math.round(((i + 1) / total) * 100),
          successful,
          failed,
          status: 'processing',
          currentCertificateId: certificateId,
        });
      } catch (err) {
        failed++;
        if (this.isRetryableError(err)) {
          retryableFailed++;
        }
        this.logger.error(
          `Failed to issue row ${i + 1} in job ${job.id}: ${err.message}`,
          err.stack,
        );
        await this.saveCheckpoint(job, checkpointKey, i, {
          status: 'failed',
          error: err.message,
        });

        await job.progress(Math.round(((i + 1) / total) * 100));

        this.emitProgress(issuerId, {
          jobId: job.id,
          total,
          current: i + 1,
          progress: Math.round(((i + 1) / total) * 100),
          successful,
          failed,
          status: 'processing',
          error: err.message,
        });
      }
    }

    // If a transient failure left rows unfinished and Bull allows another
    // attempt, fail the job so Bull retries it after the backoff delay. The
    // checkpoint above makes that retry resume only the unfinished rows.
    if (retryableFailed > 0 && attemptNumber < maxAttempts) {
      this.logger.warn(
        `Bulk issuance job ${job.id} has ${retryableFailed} retryable failed row(s); scheduling retry after attempt ${attemptNumber}/${maxAttempts}`,
      );
      this.emitProgress(issuerId, {
        jobId: job.id,
        total,
        current: total,
        progress: Math.round((total / Math.max(total, 1)) * 100),
        successful,
        failed,
        status: 'processing',
        error: `${retryableFailed} row(s) failed and will be retried`,
      });
      throw new Error(
        `Bulk issuance job ${job.id} has ${retryableFailed} retryable failed row(s) after attempt ${attemptNumber}/${maxAttempts}`,
      );
    }

    if (failed === 0) {
      await this.clearCheckpoints(job, checkpointKey);
    }

    this.emitProgress(issuerId, {
      jobId: job.id,
      total,
      current: total,
      progress: 100,
      successful,
      failed,
      status: 'completed',
      ...(failed > 0 ? { error: `${failed} row(s) failed` } : {}),
    });

    this.logger.log(
      `Completed bulk issuance job ${job.id}: ${successful} succeeded, ${failed} failed`,
    );
  }

  private isRetryableError(err: unknown): boolean {
    if (err instanceof HttpException) {
      return err.getStatus() >= 500;
    }
    return true;
  }

  private getCheckpointRedis(job: Job): CheckpointRedis | undefined {
    const client = (job as any).queue?.client;
    if (
      client &&
      typeof client.hgetall === 'function' &&
      typeof client.hset === 'function'
    ) {
      return client as CheckpointRedis;
    }
    return undefined;
  }

  private checkpointRedisKey(checkpointKey: string): string {
    return `bulk-issuance:checkpoint:${checkpointKey}`;
  }

  private async loadCheckpoints(
    job: Job,
    checkpointKey: string,
  ): Promise<Record<number, RowCheckpoint>> {
    const redis = this.getCheckpointRedis(job);
    if (redis) {
      try {
        const raw = await redis.hgetall(this.checkpointRedisKey(checkpointKey));
        const parsed: Record<number, RowCheckpoint> = {};
        for (const [field, value] of Object.entries(raw || {})) {
          const index = Number(field);
          if (!Number.isInteger(index)) continue;
          try {
            parsed[index] = JSON.parse(value) as RowCheckpoint;
          } catch {
            // Ignore a corrupted checkpoint entry; idempotency handles it.
          }
        }
        return parsed;
      } catch (err) {
        this.logger.warn(
          `Failed to load bulk issuance checkpoint ${checkpointKey} from Redis: ${err.message}`,
        );
      }
    }
    return { ...(this.localCheckpoints.get(checkpointKey) ?? {}) };
  }

  private async saveCheckpoint(
    job: Job,
    checkpointKey: string,
    index: number,
    entry: RowCheckpoint,
  ): Promise<void> {
    const local = this.localCheckpoints.get(checkpointKey) ?? {};
    local[index] = entry;
    this.localCheckpoints.set(checkpointKey, local);

    const redis = this.getCheckpointRedis(job);
    if (!redis) return;
    try {
      const key = this.checkpointRedisKey(checkpointKey);
      await redis.hset(key, String(index), JSON.stringify(entry));
      await redis.expire(key, BULK_ISSUANCE_CHECKPOINT_TTL_SECONDS);
    } catch (err) {
      // The certificate carries its own idempotency key, so losing the
      // checkpoint cannot cause a duplicate even if Redis is unavailable.
      this.logger.warn(
        `Failed to save bulk issuance checkpoint ${checkpointKey} to Redis: ${err.message}`,
      );
    }
  }

  private async clearCheckpoints(
    job: Job,
    checkpointKey: string,
  ): Promise<void> {
    this.localCheckpoints.delete(checkpointKey);
    const redis = this.getCheckpointRedis(job);
    if (!redis) return;
    try {
      await redis.del(this.checkpointRedisKey(checkpointKey));
    } catch (err) {
      this.logger.warn(
        `Failed to clear bulk issuance checkpoint ${checkpointKey} from Redis: ${err.message}`,
      );
    }
  }

  private emitProgress(
    issuerId: string,
    payload: BulkIssuanceProgressPayload,
  ): void {
    try {
      this.notificationsGateway.server
        ?.to(`user_${issuerId}`)
        ?.emit('bulkIssuanceProgress', payload);
    } catch (e) {
      this.logger.warn(
        `Failed to emit socket progress for issuer ${issuerId}: ${e.message}`,
      );
    }
  }
}
