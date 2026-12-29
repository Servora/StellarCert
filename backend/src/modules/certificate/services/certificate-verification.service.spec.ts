import { Test, TestingModule } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import { NotFoundException } from '@nestjs/common';
import { CertificateVerificationService } from './certificate-verification.service';
import { Certificate } from '../entities/certificate.entity';
import { Verification } from '../entities/verification.entity';
import { WebhooksService } from '../../webhooks/webhooks.service';
import { WebhookEvent } from '../../webhooks/entities/webhook-subscription.entity';

describe('CertificateVerificationService', () => {
  let service: CertificateVerificationService;
  let certificateRepository: { createQueryBuilder: jest.Mock; save: jest.Mock };
  let verificationRepository: { save: jest.Mock; find: jest.Mock };
  let webhooksService: { triggerEvent: jest.Mock };
  let queryBuilder: {
    leftJoin: jest.Mock;
    addSelect: jest.Mock;
    where: jest.Mock;
    getOne: jest.Mock;
  };

  beforeEach(async () => {
    queryBuilder = {
      leftJoin: jest.fn().mockReturnThis(),
      addSelect: jest.fn().mockReturnThis(),
      where: jest.fn().mockReturnThis(),
      getOne: jest.fn(),
    };

    certificateRepository = {
      createQueryBuilder: jest.fn().mockReturnValue(queryBuilder),
      save: jest.fn().mockImplementation((cert) => Promise.resolve(cert)),
    };

    verificationRepository = {
      save: jest.fn().mockResolvedValue({}),
      find: jest.fn().mockResolvedValue([]),
    };

    webhooksService = {
      triggerEvent: jest.fn().mockResolvedValue(undefined),
    };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        CertificateVerificationService,
        {
          provide: getRepositoryToken(Certificate),
          useValue: certificateRepository,
        },
        {
          provide: getRepositoryToken(Verification),
          useValue: verificationRepository,
        },
        {
          provide: WebhooksService,
          useValue: webhooksService,
        },
      ],
    }).compile();

    service = module.get<CertificateVerificationService>(
      CertificateVerificationService,
    );
  });

  afterEach(() => {
    jest.clearAllMocks();
  });

  it('persists a successful verification and triggers webhook when certificate is found', async () => {
    const certificate = Object.assign(new Certificate(), {
      id: 'cert-1',
      issuerId: 'issuer-1',
      recipientEmail: 'recipient@example.com',
      verificationCode: 'VALID-CODE',
    });

    queryBuilder.getOne.mockResolvedValue(certificate);

    const result = await service.verifyCertificate('VALID-CODE');

    expect(result).toBe(certificate);
    expect(verificationRepository.save).toHaveBeenCalledWith({
      certificate,
      success: true,
      verifiedAt: expect.any(Date),
    });
    expect(webhooksService.triggerEvent).toHaveBeenCalledWith(
      WebhookEvent.CERTIFICATE_VERIFIED,
      'issuer-1',
      expect.objectContaining({
        id: 'cert-1',
        verificationCode: 'VALID-CODE',
        recipientEmail: 'recipient@example.com',
      }),
    );
  });

  it('persists a failed verification row when verification code is not found', async () => {
    queryBuilder.getOne.mockResolvedValue(null);

    await expect(service.verifyCertificate('INVALID-CODE')).rejects.toThrow(
      NotFoundException,
    );

    expect(verificationRepository.save).toHaveBeenCalledTimes(1);
    expect(verificationRepository.save).toHaveBeenCalledWith({
      certificate: null,
      success: false,
      verifiedAt: expect.any(Date),
    });
    expect(webhooksService.triggerEvent).not.toHaveBeenCalled();
  });

  it('still throws NotFoundException if persisting the failed verification fails', async () => {
    queryBuilder.getOne.mockResolvedValue(null);
    verificationRepository.save.mockRejectedValue(new Error('DB write error'));

    await expect(service.verifyCertificate('INVALID-CODE')).rejects.toThrow(
      NotFoundException,
    );

    expect(verificationRepository.save).toHaveBeenCalledWith({
      certificate: null,
      success: false,
      verifiedAt: expect.any(Date),
    });
  });
});
