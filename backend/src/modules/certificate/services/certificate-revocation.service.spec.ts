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
});
