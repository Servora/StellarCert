import { Test, TestingModule } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import { DataSource } from 'typeorm';
import { CertificateIssuanceService } from './certificate-issuance.service';
import { DuplicateDetectionService } from './duplicate-detection.service';
import { Certificate } from '../entities/certificate.entity';
import { WebhooksService } from '../../webhooks/webhooks.service';
import { MetadataSchemaService } from '../../metadata-schema/services/metadata-schema.service';

describe('CertificateIssuanceService', () => {
  let service: CertificateIssuanceService;
  const certificateRepository = { findOne: jest.fn() };
  const duplicateDetectionService = { checkForDuplicates: jest.fn() };
  const webhooksService = { triggerEvent: jest.fn() };
  const metadataSchemaService = { validate: jest.fn() };
  const dataSource = { createQueryRunner: jest.fn() };

  beforeEach(async () => {
    jest.clearAllMocks();

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        CertificateIssuanceService,
        {
          provide: getRepositoryToken(Certificate),
          useValue: certificateRepository,
        },
        {
          provide: DuplicateDetectionService,
          useValue: duplicateDetectionService,
        },
        { provide: WebhooksService, useValue: webhooksService },
        {
          provide: MetadataSchemaService,
          useValue: metadataSchemaService,
        },
        { provide: DataSource, useValue: dataSource },
      ],
    }).compile();

    service = module.get<CertificateIssuanceService>(CertificateIssuanceService);
  });

  it('stores the best matching certificate id on an overridden duplicate', async () => {
    duplicateDetectionService.checkForDuplicates.mockResolvedValueOnce({
      isDuplicate: true,
      confidence: 0.97,
      action: 'warn',
      matches: [
        {
          certificateId: 'cert-lower',
          similarityScore: 0.85,
          matchType: 'fuzzy_name',
        },
        {
          certificateId: 'cert-best',
          similarityScore: 1,
          matchType: 'exact',
        },
      ],
    });
    certificateRepository.findOne.mockResolvedValue(null);
    const manager = {
      create: jest.fn((_entity, data) => ({ ...data })),
      save: jest.fn(async (entity) => {
        if (!entity.id) entity.id = 'cert-new';
        return entity;
      }),
    };
    const queryRunner = {
      connect: jest.fn(),
      startTransaction: jest.fn(),
      commitTransaction: jest.fn(),
      rollbackTransaction: jest.fn(),
      release: jest.fn(),
      manager,
    };
    dataSource.createQueryRunner.mockReturnValue(queryRunner);

    const result = await service.issue(
      {
        issuerId: 'issuer-1',
        recipientEmail: 'john.doe@example.com',
        recipientName: 'John Doe',
        title: 'JavaScript Fundamentals',
      } as any,
      {
        enabled: true,
        defaultAction: 'warn',
        allowOverride: true,
        requireAdminApproval: false,
        logDuplicates: true,
        rules: [],
      },
      'Approved re-issuance',
    );

    expect(result.isDuplicate).toBe(true);
    expect(result.overrideReason).toBe('Approved re-issuance');
    expect(result.duplicateOfId).toBe('cert-best');
    expect(manager.save).toHaveBeenCalledTimes(2);
  });
});
