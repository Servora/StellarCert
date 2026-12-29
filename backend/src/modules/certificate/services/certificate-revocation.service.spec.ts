import { ConflictException } from '@nestjs/common';
import { CertificateRevocationService } from './certificate-revocation.service';
import { WebhookEvent } from '../../webhooks/entities/webhook-subscription.entity';
import { CertificateStatus } from '../constants/certificate-status.enum';

describe('CertificateRevocationService', () => {
  let service: CertificateRevocationService;
  let certificateRepository: {
    findOne: jest.Mock;
    save: jest.Mock;
  };
  let webhooksService: { triggerEvent: jest.Mock };

  beforeEach(() => {
    certificateRepository = {
      findOne: jest.fn(),
      save: jest.fn((entity) => Promise.resolve(entity)),
    };
    webhooksService = {
      triggerEvent: jest.fn().mockResolvedValue(undefined),
    };
    service = new CertificateRevocationService(
      certificateRepository as any,
      webhooksService as any,
    );
  });

  it('fires certificate.frozen (not revoked) when freezing', async () => {
    certificateRepository.findOne.mockResolvedValue({
      id: 'cert-1',
      issuerId: 'issuer-1',
      status: CertificateStatus.ACTIVE,
      metadata: {},
    });

    const saved = await service.freeze('cert-1', 'investigation', 7);

    expect(saved.status).toBe(CertificateStatus.FROZEN);
    expect(webhooksService.triggerEvent).toHaveBeenCalledTimes(1);
    expect(webhooksService.triggerEvent).toHaveBeenCalledWith(
      WebhookEvent.CERTIFICATE_FROZEN,
      'issuer-1',
      expect.objectContaining({
        id: 'cert-1',
        status: CertificateStatus.FROZEN,
        freezeReason: 'investigation',
        freezeDurationDays: 7,
        frozenAt: expect.any(Date),
        unfreezeAt: expect.any(Date),
      }),
    );
    expect(webhooksService.triggerEvent).not.toHaveBeenCalledWith(
      WebhookEvent.CERTIFICATE_REVOKED,
      expect.anything(),
      expect.anything(),
    );
  });

  it('fires certificate.unfrozen (not issued) when unfreezing', async () => {
    certificateRepository.findOne.mockResolvedValue({
      id: 'cert-1',
      issuerId: 'issuer-1',
      status: CertificateStatus.FROZEN,
      metadata: {},
    });

    const saved = await service.unfreeze('cert-1', 'resolved');

    expect(saved.status).toBe(CertificateStatus.ACTIVE);
    expect(webhooksService.triggerEvent).toHaveBeenCalledTimes(1);
    expect(webhooksService.triggerEvent).toHaveBeenCalledWith(
      WebhookEvent.CERTIFICATE_UNFROZEN,
      'issuer-1',
      expect.objectContaining({
        id: 'cert-1',
        status: CertificateStatus.ACTIVE,
        unfreezeReason: 'resolved',
        unfrozenAt: expect.any(Date),
      }),
    );
    expect(webhooksService.triggerEvent).not.toHaveBeenCalledWith(
      WebhookEvent.CERTIFICATE_ISSUED,
      expect.anything(),
      expect.anything(),
    );
  });

  it('revokes an active certificate', async () => {
    certificateRepository.findOne.mockResolvedValue({
      id: 'cert-1',
      issuerId: 'issuer-1',
      status: CertificateStatus.ACTIVE,
      metadata: {},
    });

    const saved = await service.revoke('cert-1', 'policy violation');

    expect(saved.status).toBe(CertificateStatus.REVOKED);
    expect(saved.metadata).toEqual(
      expect.objectContaining({
        revocationReason: 'policy violation',
        revokedAt: expect.any(Date),
      }),
    );
    expect(webhooksService.triggerEvent).toHaveBeenCalledTimes(1);
    expect(webhooksService.triggerEvent).toHaveBeenCalledWith(
      WebhookEvent.CERTIFICATE_REVOKED,
      'issuer-1',
      expect.objectContaining({
        id: 'cert-1',
        status: CertificateStatus.REVOKED,
        revocationReason: 'policy violation',
        revokedAt: expect.any(Date),
      }),
    );
  });

  it('rejects revoking a frozen certificate', async () => {
    certificateRepository.findOne.mockResolvedValue({
      id: 'cert-1',
      issuerId: 'issuer-1',
      status: CertificateStatus.FROZEN,
      metadata: { freezeReason: 'investigation' },
    });

    await expect(
      service.revoke('cert-1', 'policy violation'),
    ).rejects.toBeInstanceOf(ConflictException);

    expect(certificateRepository.save).not.toHaveBeenCalled();
    expect(webhooksService.triggerEvent).not.toHaveBeenCalled();
  });

  it('rejects revoking an already revoked certificate', async () => {
    certificateRepository.findOne.mockResolvedValue({
      id: 'cert-1',
      issuerId: 'issuer-1',
      status: CertificateStatus.REVOKED,
      metadata: {
        revocationReason: 'original reason',
        revokedAt: new Date('2026-10-21T12:00:00.000Z'),
      },
    });

    await expect(
      service.revoke('cert-1', 'replacement reason'),
    ).rejects.toBeInstanceOf(ConflictException);

    expect(certificateRepository.save).not.toHaveBeenCalled();
    expect(webhooksService.triggerEvent).not.toHaveBeenCalled();
  });
});
