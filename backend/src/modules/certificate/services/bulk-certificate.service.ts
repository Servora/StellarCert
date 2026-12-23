import {
  Injectable,
  Logger,
  BadRequestException,
  NotFoundException,
} from '@nestjs/common';
import { randomUUID } from 'crypto';
import { InjectQueue } from '@nestjs/bull';
import type { Queue } from 'bull';
import { parseCsv } from '../../../common/utils/csv-parser.util';
import { MetadataSchemaService } from '../../metadata-schema/services/metadata-schema.service';
import { DuplicateDetectionService } from './duplicate-detection.service';
import { defaultDuplicateDetectionConfig } from '../config/duplicate-detection.config';
import type {
  DuplicateCheckResult,
  DuplicateDetectionConfig,
} from '../interfaces/duplicate-detection.interface';
import { IssueCertificateDto } from '../dto/issue-certificate.dto';
import {
  BulkIssuePreviewDto,
  BulkIssueDryRunResponseDto,
  BulkIssueRowPreview,
} from '../dto/bulk-issue-certificate.dto';
import {
  BULK_CERTIFICATE_QUEUE_NAME,
  BULK_ISSUANCE_ATTEMPTS,
  BULK_ISSUANCE_BACKOFF_DELAY_MS,
  BulkJobType,
  BulkIssuanceJobData,
} from '../processors/bulk-certificate.processor';

/** Most rows one bulk upload may contain. */
export const BULK_ISSUE_MAX_ROWS = 1000;

/** Largest CSV accepted by POST /certificates/bulk, in bytes. */
export const BULK_ISSUE_MAX_FILE_BYTES = 2 * 1024 * 1024;

@Injectable()
export class BulkCertificateService {
  private readonly logger = new Logger(BulkCertificateService.name);

  constructor(
    @InjectQueue(BULK_CERTIFICATE_QUEUE_NAME)
    private readonly bulkQueue: Queue,
    private readonly metadataSchemaService: MetadataSchemaService,
    private readonly duplicateDetectionService: DuplicateDetectionService,
  ) {}

  async processCsvBulk(
    csvBuffer: Buffer | string,
    dto: BulkIssuePreviewDto,
    issuerId: string,
  ): Promise<BulkIssueDryRunResponseDto> {
    const csvContent = Buffer.isBuffer(csvBuffer)
      ? csvBuffer.toString('utf-8')
      : csvBuffer;

    const rawRows = parseCsv(csvContent);
    if (!rawRows || rawRows.length === 0) {
      throw new BadRequestException(
        'The uploaded CSV file is empty or contains no data rows',
      );
    }
    // Every row costs a duplicate-detection query now and an issuance later;
    // bound one request so a single upload cannot tie up the queue.
    if (rawRows.length > BULK_ISSUE_MAX_ROWS) {
      throw new BadRequestException(
        `A bulk upload may contain at most ${BULK_ISSUE_MAX_ROWS} rows (got ${rawRows.length}); split the file`,
      );
    }

    let schema: any = null;
    if (dto.metadataSchemaId) {
      schema = await this.metadataSchemaService.findOne(dto.metadataSchemaId);
      if (!schema) {
        throw new NotFoundException(
          `Metadata schema with ID ${dto.metadataSchemaId} not found`,
        );
      }
    }

    const effectiveDuplicateConfig =
      dto.duplicateConfig ?? defaultDuplicateDetectionConfig;

    const preparedRows: Array<{
      recipientEmail: string;
      recipientName: string;
      title: string;
      errors: string[];
      issueDto: IssueCertificateDto;
    }> = [];

    for (let index = 0; index < rawRows.length; index++) {
      const raw = rawRows[index];
      const errors: string[] = [];

      // Extract core fields (case-insensitive key mapping if needed)
      const recipientEmail = (
        raw.recipientEmail ||
        raw.email ||
        raw['Recipient Email'] ||
        ''
      ).trim();
      const recipientName = (
        raw.recipientName ||
        raw.name ||
        raw['Recipient Name'] ||
        ''
      ).trim();
      const title = (
        raw.title ||
        raw['Certificate Title'] ||
        raw['Title'] ||
        ''
      ).trim();
      const description = (raw.description || raw['Description'] || '').trim();
      const courseName = (
        raw.courseName ||
        raw['Course Name'] ||
        raw['Course'] ||
        ''
      ).trim();
      const expiresAt = (
        raw.expiresAt ||
        raw['Expires At'] ||
        raw['Expiry Date'] ||
        ''
      ).trim();
      const recipientStellarAddress = (
        raw.recipientStellarAddress ||
        raw['Recipient Stellar Address'] ||
        ''
      ).trim();

      if (!recipientEmail) {
        errors.push('recipientEmail is required');
      } else if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(recipientEmail)) {
        errors.push('recipientEmail must be a valid email address');
      }

      if (!recipientName) {
        errors.push('recipientName is required');
      }

      if (!title) {
        errors.push('title is required');
      }

      if (expiresAt) {
        const parsedDate = new Date(expiresAt);
        if (isNaN(parsedDate.getTime())) {
          errors.push('expiresAt must be a valid date');
        } else if (parsedDate.getTime() <= Date.now()) {
          errors.push('expiresAt must be a date in the future');
        }
      }

      // Collect schema metadata
      const metadata: Record<string, any> = {};
      if (schema) {
        for (const field of schema.fields || []) {
          const val = raw[field.name];
          if (val !== undefined && val !== '') {
            if (field.type === 'number') {
              metadata[field.name] = Number(val);
            } else if (field.type === 'boolean') {
              metadata[field.name] =
                val.toLowerCase() === 'true' || val === '1';
            } else {
              metadata[field.name] = val;
            }
          }
        }

        // Validate metadata against schema
        const schemaValidation =
          this.metadataSchemaService.validateAgainstSchema(schema, metadata);
        if (schemaValidation && schemaValidation.length > 0) {
          for (const err of schemaValidation) {
            errors.push(`Metadata field "${err.field}": ${err.message}`);
          }
        }
      }

      // Build target DTO
      const issueDto: IssueCertificateDto = {
        issuerId,
        recipientEmail,
        recipientName,
        title,
        ...(description && { description }),
        ...(courseName && { courseName }),
        ...(expiresAt && { expiresAt: new Date(expiresAt).toISOString() }),
        ...(recipientStellarAddress && { recipientStellarAddress }),
        ...(dto.templateId && { templateId: dto.templateId }),
        ...(dto.metadataSchemaId && { metadataSchemaId: dto.metadataSchemaId }),
        ...(Object.keys(metadata).length > 0 && { metadata }),
      };

      preparedRows.push({
        recipientEmail,
        recipientName,
        title,
        errors,
        issueDto,
      });
    }

    const duplicateResults = await this.checkRowsForDuplicates(
      preparedRows.map((row) => row.issueDto),
      effectiveDuplicateConfig,
    );

    const rowPreviews: BulkIssueRowPreview[] = [];
    const validIssuanceRows: Array<{
      dto: IssueCertificateDto;
      overrideReason?: string;
    }> = [];

    let duplicateHits = 0;
    let blockedRows = 0;
    let warningRows = 0;

    for (let index = 0; index < preparedRows.length; index++) {
      const { recipientEmail, recipientName, title, issueDto } =
        preparedRows[index];
      const errors = [...preparedRows[index].errors];
      let duplicateResult: any = undefined;
      const dupCheck = duplicateResults[index];

      if (dupCheck) {
        if (dupCheck.isDuplicate) {
          duplicateHits++;
          if (dupCheck.action === 'block') {
            blockedRows++;
            errors.push(
              'Certificate duplicate detection rule blocked this row',
            );
          } else if (dupCheck.action === 'warn') {
            warningRows++;
            if (!dto.overrideReason) {
              errors.push(
                'Certificate duplicate warning: override reason required',
              );
            }
          }
        }

        duplicateResult = {
          isDuplicate: dupCheck.isDuplicate,
          action: dupCheck.action,
          confidence: dupCheck.confidence,
          matches: (dupCheck.matches || []).map((m) => ({
            certificateId: m.certificateId,
            similarityScore: m.similarityScore,
            matchType: m.matchType,
            title: m.title,
            recipientEmail: m.recipientEmail,
          })),
          message: dupCheck.message,
        };
      }

      const isValid = errors.length === 0;

      rowPreviews.push({
        rowIndex: index + 1,
        recipientEmail,
        recipientName,
        title,
        isValid,
        validationErrors: errors,
        duplicateCheck: duplicateResult,
      });

      if (isValid) {
        validIssuanceRows.push({
          dto: issueDto,
          overrideReason: dto.overrideReason,
        });
      }
    }

    const totalRows = rowPreviews.length;
    const validRows = validIssuanceRows.length;
    const invalidRows = totalRows - validRows;
    const canQueue = validRows > 0;

    let queuedJobId: string | undefined = undefined;

    // Queue issuance job as Bull job if there are valid rows
    if (canQueue) {
      // The checkpoint id is shared by every retry/resume of this upload, and
      // each row gets a deterministic idempotency key derived from it so a
      // re-run returns the existing certificate instead of issuing a second.
      const checkpointId = randomUUID();
      const jobData: BulkIssuanceJobData = {
        issuerId,
        checkpointId,
        rows: validIssuanceRows.map((row, index) => ({
          ...row,
          idempotencyKey: `bulk:${checkpointId}:${index}`,
        })),
      };

      const job = await this.bulkQueue.add(
        BulkJobType.PROCESS_BULK_ISSUANCE,
        jobData,
        {
          attempts: BULK_ISSUANCE_ATTEMPTS,
          backoff: {
            type: 'exponential',
            delay: BULK_ISSUANCE_BACKOFF_DELAY_MS,
          },
          removeOnComplete: true,
          removeOnFail: false,
        },
      );

      queuedJobId = String(job.id);
      this.logger.log(
        `Queued bulk issuance job ${job.id} for ${validRows} certificates`,
      );
    }

    return {
      totalRows,
      validRows,
      invalidRows,
      duplicateHits,
      blockedRows,
      warningRows,
      schemaId: schema?.id,
      schemaVersion: schema?.version,
      rows: rowPreviews,
      jobId: queuedJobId,
      canQueue,
    };
  }

  private async checkRowsForDuplicates(
    rows: IssueCertificateDto[],
    config: DuplicateDetectionConfig,
  ): Promise<Array<DuplicateCheckResult | undefined>> {
    if (rows.length === 0) {
      return [];
    }

    if (
      typeof this.duplicateDetectionService.checkForDuplicatesBatch ===
      'function'
    ) {
      try {
        const results =
          await this.duplicateDetectionService.checkForDuplicatesBatch(
            rows as any,
            config,
          );
        if (Array.isArray(results)) {
          return rows.map((_, index) => results[index]);
        }
      } catch (dupErr) {
        this.logger.warn(
          `Duplicate check batch error: ${dupErr.message}`,
        );
        return rows.map(() => undefined);
      }
    }

    const results: Array<DuplicateCheckResult | undefined> = [];
    for (let index = 0; index < rows.length; index++) {
      try {
        results.push(
          await this.duplicateDetectionService.checkForDuplicates(
            rows[index] as any,
            config,
          ),
        );
      } catch (dupErr) {
        this.logger.warn(
          `Duplicate check error on row ${index + 1}: ${dupErr.message}`,
        );
        results.push(undefined);
      }
    }
    return results;
  }
}
