import { Injectable, Logger, NotFoundException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { Certificate } from '../entities/certificate.entity';
import { Verification } from '../entities/verification.entity';
import { PUBLIC_ISSUER_COLUMNS } from '../constants/public-issuer-columns';
import { WebhooksService } from '../../webhooks/webhooks.service';
import { WebhookEvent } from '../../webhooks/entities/webhook-subscription.entity';

@Injectable()
export class CertificateVerificationService {
  private readonly logger = new Logger(CertificateVerificationService.name);

  constructor(
    @InjectRepository(Certificate)
    private readonly certificateRepository: Repository<Certificate>,
    @InjectRepository(Verification)
    private readonly verificationRepository: Repository<Verification>,
    private readonly webhooksService: WebhooksService,
  ) {}

  async findByVerificationCode(verificationCode: string): Promise<Certificate> {
    const certificate = await this.certificateRepository
      .createQueryBuilder('certificate')
      .leftJoin('certificate.issuer', 'issuer')
      .addSelect(PUBLIC_ISSUER_COLUMNS)
      .where('certificate.verificationCode = :verificationCode', {
        verificationCode,
      })
      // Deliberately NOT filtered to status='active'. Verification has to be
      // able to answer "this certificate was revoked" or "this one is frozen";
      // filtering non-active rows out here made every one of them come back as
      // "Certificate not found", which is both wrong and the opposite of what
      // a revocation check is for. The mapper classifies the status instead.
      .getOne();

    if (!certificate) {
      throw new NotFoundException(
        'Certificate not found or invalid verification code',
      );
    }

    return certificate;
  }

  async verifyCertificate(
    verificationCode: string,
    verifiedBy = 'public',
    ipAddress = 'unknown',
    userAgent = 'unknown',
  ): Promise<Certificate> {
    try {
      const certificate = await this.findByVerificationCode(verificationCode);

      certificate.addVerificationRecord(verifiedBy, ipAddress, userAgent);
      await this.certificateRepository.save(certificate);

      // Record successful verification
      await this.verificationRepository.save({
        certificate,
        success: true,
        verifiedAt: new Date(),
      });

      this.logger.log(
        `Certificate verified: ${certificate.id} with code: ${verificationCode}`,
      );

      // Trigger webhook event
      await this.webhooksService.triggerEvent(
        WebhookEvent.CERTIFICATE_VERIFIED,
        certificate.issuerId,
        {
          id: certificate.id,
          verificationCode,
          verifiedAt: new Date(),
          recipientEmail: certificate.recipientEmail,
        },
      );

      return certificate;
    } catch (error) {
      if (error instanceof NotFoundException) {
        try {
          await this.verificationRepository.save({
            certificate: null,
            success: false,
            verifiedAt: new Date(),
          });
        } catch (persistError) {
          this.logger.error(
            `Failed to persist failed verification attempt for code: ${verificationCode}`,
            persistError instanceof Error ? persistError.stack : undefined,
          );
        }
        this.logger.warn(
          `Failed verification attempt with code: ${verificationCode}`,
        );
      }
      throw error;
    }
  }

  async getVerificationHistory(certificateId: string): Promise<Verification[]> {
    return this.verificationRepository.find({
      where: { certificate: { id: certificateId } as any },
      order: { verifiedAt: 'DESC' },
    });
  }
}
