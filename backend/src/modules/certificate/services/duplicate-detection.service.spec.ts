import { Test, TestingModule } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { ConfigService } from '@nestjs/config';
import { DuplicateDetectionService } from '../services/duplicate-detection.service';
import { Certificate } from '../entities/certificate.entity';
import { DuplicateDetectionConfig } from '../interfaces/duplicate-detection.interface';
import { LoggingService } from '../../../common/logging/logging.service';

describe('DuplicateDetectionService', () => {
  let service: DuplicateDetectionService;
  let repository: Repository<Certificate>;
  let configService: ConfigService;

  const mockCertificate: Certificate = {
    id: 'cert-1',
    issuerId: 'issuer-1',
    recipientEmail: 'john.doe@example.com',
    recipientName: 'John Doe',
    title: 'JavaScript Fundamentals',
    status: 'active',
    issuedAt: new Date('2024-01-15'),
    expiresAt: new Date('2025-01-15'),
    isDuplicate: false,
    metadata: {},
  } as Certificate;

  const mockRepository = {
    createQueryBuilder: jest.fn(),
  };

  /** Query builder stub matching the chain used by `applyRule`. */
  function makeQueryBuilder(certificates: Array<Partial<Certificate>>) {
    const queryBuilder = {
      select: jest.fn().mockReturnThis(),
      where: jest.fn().mockReturnThis(),
      andWhere: jest.fn().mockReturnThis(),
      orderBy: jest.fn().mockReturnThis(),
      take: jest.fn().mockReturnThis(),
      getMany: jest.fn().mockResolvedValue(certificates),
    };
    mockRepository.createQueryBuilder.mockReturnValue(queryBuilder);
    return queryBuilder;
  }

  function makeConfig(
    overrides: Partial<DuplicateDetectionConfig['rules'][number]> = {},
  ): DuplicateDetectionConfig {
    return {
      enabled: true,
      defaultAction: 'warn',
      rules: [
        {
          id: 'test-rule',
          name: 'Test Rule',
          description: 'Rule used by the test',
          enabled: true,
          action: 'warn',
          threshold: 0.85,
          checkFields: ['recipientEmail', 'title', 'issuerId'],
          fuzzyMatching: true,
          priority: 10,
          ...overrides,
        },
      ],
      allowOverride: true,
      requireAdminApproval: false,
      logDuplicates: true,
    };
  }

  beforeEach(async () => {
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        DuplicateDetectionService,
        {
          provide: getRepositoryToken(Certificate),
          useValue: mockRepository,
        },
        {
          provide: ConfigService,
          useValue: {
            get: jest.fn(),
          },
        },
        {
          provide: LoggingService,
          useValue: {
            log: jest.fn(),
            error: jest.fn(),
            warn: jest.fn(),
          },
        },
      ],
    }).compile();

    service = module.get<DuplicateDetectionService>(DuplicateDetectionService);
    repository = module.get<Repository<Certificate>>(
      getRepositoryToken(Certificate),
    );
    configService = module.get<ConfigService>(ConfigService);
  });

  it('should be defined', () => {
    expect(service).toBeDefined();
  });

  describe('checkForDuplicates', () => {
    it('should return no duplicates when detection is disabled', async () => {
      const config: DuplicateDetectionConfig = {
        enabled: false,
        defaultAction: 'warn',
        rules: [],
        allowOverride: true,
        requireAdminApproval: false,
        logDuplicates: true,
      };

      const result = await service.checkForDuplicates(mockCertificate, config);

      expect(result.isDuplicate).toBe(false);
      expect(result.confidence).toBe(0);
      expect(result.matches).toHaveLength(0);
      expect(result.action).toBe('allow');
    });

    it('should detect exact duplicates', async () => {
      const config: DuplicateDetectionConfig = {
        enabled: true,
        defaultAction: 'warn',
        rules: [
          {
            id: 'exact-match',
            name: 'Exact Match',
            description: 'Detect exact matches',
            enabled: true,
            action: 'block',
            threshold: 1.0,
            checkFields: [
              'recipientEmail',
              'recipientName',
              'title',
              'issuerId',
            ],
            fuzzyMatching: false,
            priority: 100,
          },
        ],
        allowOverride: true,
        requireAdminApproval: false,
        logDuplicates: true,
      };

      makeQueryBuilder([mockCertificate]);

      const result = await service.checkForDuplicates(mockCertificate, config);

      expect(result.isDuplicate).toBe(true);
      expect(result.confidence).toBe(1);
      expect(result.matches).toHaveLength(1);
      expect(result.action).toBe('block');
    });

    it('should detect fuzzy email matches', async () => {
      const config: DuplicateDetectionConfig = {
        enabled: true,
        defaultAction: 'warn',
        rules: [
          {
            id: 'fuzzy-email',
            name: 'Fuzzy Email',
            description: 'Detect similar emails',
            enabled: true,
            action: 'warn',
            threshold: 0.8,
            checkFields: ['recipientEmail', 'title', 'issuerId'],
            fuzzyMatching: true,
            priority: 80,
          },
        ],
        allowOverride: true,
        requireAdminApproval: false,
        logDuplicates: true,
      };

      const similarCertificate = {
        ...mockCertificate,
        id: 'cert-2',
        recipientEmail: 'john.doe@examp1e.com', // Typo in domain
      };

      makeQueryBuilder([similarCertificate]);

      const result = await service.checkForDuplicates(mockCertificate, config);

      expect(result.isDuplicate).toBe(true);
      expect(result.confidence).toBeGreaterThan(0.8);
      expect(result.matches).toHaveLength(1);
      expect(result.action).toBe('warn');
    });

    it('should detect fuzzy name matches', async () => {
      const config: DuplicateDetectionConfig = {
        enabled: true,
        defaultAction: 'warn',
        rules: [
          {
            id: 'fuzzy-name',
            name: 'Fuzzy Name',
            description: 'Detect similar names',
            enabled: true,
            action: 'warn',
            threshold: 0.8,
            checkFields: ['recipientName', 'title', 'issuerId'],
            fuzzyMatching: true,
            priority: 70,
          },
        ],
        allowOverride: true,
        requireAdminApproval: false,
        logDuplicates: true,
      };

      const similarCertificate = {
        ...mockCertificate,
        id: 'cert-3',
        recipientName: 'Jon Doe', // Slight name variation
      };

      makeQueryBuilder([similarCertificate]);

      const result = await service.checkForDuplicates(mockCertificate, config);

      expect(result.isDuplicate).toBe(true);
      expect(result.confidence).toBeGreaterThan(0.8);
      expect(result.matches).toHaveLength(1);
      expect(result.action).toBe('warn');
    });

    it('should respect time windows in rules', async () => {
      const config: DuplicateDetectionConfig = {
        enabled: true,
        defaultAction: 'warn',
        rules: [
          {
            id: 'time-window',
            name: 'Time Window',
            description: 'Check within time window',
            enabled: true,
            action: 'warn',
            threshold: 0.8,
            checkFields: ['recipientEmail', 'title'],
            fuzzyMatching: true,
            timeWindow: 30, // 30 days
            priority: 60,
          },
        ],
        allowOverride: true,
        requireAdminApproval: false,
        logDuplicates: true,
      };

      // The service constrains the query with `certificate.issuedAt >= cutoffDate`
      // for rules with a timeWindow. The mock repository simulates that the old
      // certificate (issued outside the 30-day window) is excluded by the query.
      makeQueryBuilder([]);

      const result = await service.checkForDuplicates(mockCertificate, config);

      // Should not detect duplicates outside time window
      expect(result.isDuplicate).toBe(false);
      expect(result.matches).toHaveLength(0);
    });

    it('selects only the columns needed for comparison', async () => {
      const queryBuilder = makeQueryBuilder([]);

      await service.checkForDuplicates(mockCertificate, makeConfig());

      const selected = queryBuilder.select.mock.calls[0][0] as string[];
      expect(selected).toEqual(
        expect.arrayContaining([
          'certificate.id',
          'certificate.issuerId',
          'certificate.recipientEmail',
          'certificate.recipientName',
          'certificate.title',
          'certificate.issuedAt',
        ]),
      );
    });

    it('bounds each rule query to the most recent candidates', async () => {
      const queryBuilder = makeQueryBuilder([]);

      await service.checkForDuplicates(mockCertificate, makeConfig());

      expect(queryBuilder.orderBy).toHaveBeenCalledWith(
        'certificate.issuedAt',
        'DESC',
      );
      expect(queryBuilder.take).toHaveBeenCalledWith(500);
    });

    it('honours DUPLICATE_DETECTION_MAX_CANDIDATES for the candidate cap', async () => {
      (configService.get as jest.Mock).mockImplementation((key: string) =>
        key === 'DUPLICATE_DETECTION_MAX_CANDIDATES' ? '25' : undefined,
      );
      const queryBuilder = makeQueryBuilder([]);

      await service.checkForDuplicates(mockCertificate, makeConfig());

      expect(queryBuilder.take).toHaveBeenCalledWith(25);
    });

    it('narrows candidates to the issuer when the rule cannot match without issuerId', async () => {
      const queryBuilder = makeQueryBuilder([]);

      await service.checkForDuplicates(
        mockCertificate,
        makeConfig({
          checkFields: ['recipientEmail', 'title', 'issuerId'],
          threshold: 0.85,
        }),
      );

      expect(queryBuilder.andWhere).toHaveBeenCalledWith(
        'certificate.issuerId = :issuerId',
        { issuerId: 'issuer-1' },
      );
    });

    it('does not narrow by issuer when a rule can match on other fields alone', async () => {
      const queryBuilder = makeQueryBuilder([]);

      await service.checkForDuplicates(
        mockCertificate,
        makeConfig({
          checkFields: ['recipientEmail', 'recipientName'],
          threshold: 0.9,
        }),
      );

      expect(queryBuilder.andWhere).not.toHaveBeenCalledWith(
        'certificate.issuerId = :issuerId',
        expect.anything(),
      );
    });

    it('does not narrow by issuer when the threshold is reachable without it', async () => {
      const queryBuilder = makeQueryBuilder([]);

      await service.checkForDuplicates(
        mockCertificate,
        makeConfig({
          checkFields: ['recipientEmail', 'title', 'issuerId'],
          threshold: 0.6,
        }),
      );

      expect(queryBuilder.andWhere).not.toHaveBeenCalledWith(
        'certificate.issuerId = :issuerId',
        expect.anything(),
      );
    });

    it('skips Levenshtein work for candidates that cannot reach the threshold', async () => {
      const hopeless = {
        ...mockCertificate,
        id: 'cert-hopeless',
        recipientName: 'A',
      };
      const plausible = {
        ...mockCertificate,
        id: 'cert-plausible',
        recipientName: 'Jane Doe',
      };
      makeQueryBuilder([hopeless, plausible]);
      const levenshtein = jest.spyOn(service as any, 'levenshteinSimilarity');

      await service.checkForDuplicates(
        mockCertificate,
        makeConfig({
          checkFields: ['recipientName'],
          threshold: 0.9,
          fuzzyMatching: true,
        }),
      );

      // "John Doe" vs "A" is discarded by the length bound without computing
      // the distance; "John Doe" vs "Jane Doe" still gets an exact computation
      // (0.75, below the threshold, so no further match-type work).
      expect(levenshtein).toHaveBeenCalledTimes(1);
    });
  });

  describe('generateDuplicateReport', () => {
    it('should generate duplicate report', async () => {
      const queryBuilder = {
        where: jest.fn().mockReturnThis(),
        andWhere: jest.fn().mockReturnThis(),
        leftJoinAndSelect: jest.fn().mockReturnThis(),
        getMany: jest.fn().mockResolvedValue([mockCertificate]),
      };

      mockRepository.createQueryBuilder.mockReturnValue(queryBuilder);

      const startDate = new Date('2024-01-01');
      const endDate = new Date('2024-12-31');

      const report = await service.generateDuplicateReport(startDate, endDate);

      expect(report.id).toContain('report_');
      expect(report.totalDuplicates).toBe(1);
      expect(report.duplicatesByIssuer).toEqual({ 'issuer-1': 1 });
      expect(report.timeRange.start).toBe(startDate);
      expect(report.timeRange.end).toBe(endDate);
      expect(report.duplicates).toHaveLength(1);
      expect(report.duplicatesByType).toEqual({ fuzzy: 1 });
      expect(report.duplicates[0].matchType).toBe('fuzzy');
    });

    it('should classify duplicates with duplicateOfId as exact and others as fuzzy', async () => {
      const exactDuplicate = {
        ...mockCertificate,
        id: 'cert-exact',
        isDuplicate: true,
        duplicateOfId: 'cert-original',
      };
      const fuzzyDuplicate = {
        ...mockCertificate,
        id: 'cert-fuzzy',
        isDuplicate: true,
        duplicateOfId: undefined,
      };
      const queryBuilder = {
        where: jest.fn().mockReturnThis(),
        andWhere: jest.fn().mockReturnThis(),
        leftJoinAndSelect: jest.fn().mockReturnThis(),
        getMany: jest.fn().mockResolvedValue([exactDuplicate, fuzzyDuplicate]),
      };

      mockRepository.createQueryBuilder.mockReturnValue(queryBuilder);

      const report = await service.generateDuplicateReport(
        new Date('2024-01-01'),
        new Date('2024-12-31'),
      );

      expect(report.totalDuplicates).toBe(2);
      expect(report.duplicatesByType).toEqual({ exact: 1, fuzzy: 1 });
      expect(
        report.duplicates.map((duplicate) => [
          duplicate.certificateId,
          duplicate.matchType,
        ]),
      ).toEqual([
        ['cert-exact', 'exact'],
        ['cert-fuzzy', 'fuzzy'],
      ]);
    });
  });

  describe('createOverrideRequest', () => {
    it('should create override request', () => {
      const request = service.createOverrideRequest(
        'cert-1',
        'Business requirement',
        'user-1',
      );

      expect(request.certificateId).toBe('cert-1');
      expect(request.reason).toBe('Business requirement');
      expect(request.requestedBy).toBe('user-1');
      expect(request.status).toBe('pending');
      expect(request.id).toContain('override_');
    });

    it('uses a UUID for the id and never repeats it, even within one millisecond', () => {
      jest.spyOn(Date, 'now').mockReturnValue(1_700_000_000_000);
      const ids = new Set<string>();
      for (let i = 0; i < 500; i++) {
        ids.add(service.createOverrideRequest('cert-1', 'reason', 'user-1').id);
      }
      jest.restoreAllMocks();

      expect(ids.size).toBe(500);
      for (const id of ids) {
        expect(id).toMatch(
          /^override_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
        );
      }
    });
  });

  describe('approveOverrideRequest', () => {
    it('should approve override request', () => {
      const request = service.approveOverrideRequest('request-1', 'admin-1');

      expect(request.id).toBe('request-1');
      expect(request.approvedBy).toBe('admin-1');
      expect(request.status).toBe('approved');
    });
  });

  describe('fuzzy matching', () => {
    it('should calculate levenshtein similarity correctly', () => {
      // Access private method through prototype for testing
      const serviceInstance = service as any;

      const exactMatch = serviceInstance.levenshteinSimilarity('test', 'test');
      expect(exactMatch).toBe(1);

      const closeMatch = serviceInstance.levenshteinSimilarity('test', 'testt');
      expect(closeMatch).toBeGreaterThanOrEqual(0.8);

      const differentMatch = serviceInstance.levenshteinSimilarity(
        'test',
        'completely',
      );
      expect(differentMatch).toBeLessThan(0.5);

      const emptyMatch = serviceInstance.levenshteinSimilarity('', 'test');
      expect(emptyMatch).toBe(0);
    });

    it('computes exact, symmetric distances with bounded memory', () => {
      const serviceInstance = service as any;

      // Classic kitten -> sitting example: distance 3 out of 7 characters.
      expect(
        serviceInstance.levenshteinSimilarity('kitten', 'sitting'),
      ).toBeCloseTo(1 - 3 / 7);
      expect(
        serviceInstance.levenshteinSimilarity('sitting', 'kitten'),
      ).toBeCloseTo(1 - 3 / 7);
    });

    it('should handle email fuzzy matching', () => {
      const serviceInstance = service as any;

      const sameDomain = serviceInstance.fuzzyMatch(
        'john@domain.com',
        'jon@domain.com',
      );
      expect(sameDomain).toBeGreaterThanOrEqual(0.8);

      const differentDomain = serviceInstance.fuzzyMatch(
        'john@domain.com',
        'john@other.com',
      );
      expect(differentDomain).toBeLessThan(0.8);

      const exactEmail = serviceInstance.fuzzyMatch(
        'john@domain.com',
        'john@domain.com',
      );
      expect(exactEmail).toBe(1);
    });
  });
});
