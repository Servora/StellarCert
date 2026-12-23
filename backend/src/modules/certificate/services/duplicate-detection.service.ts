import { Injectable, Inject } from '@nestjs/common';
import { randomUUID } from 'crypto';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { ConfigService } from '@nestjs/config';
import { Certificate } from '../entities/certificate.entity';
import {
  DuplicateCheckResult,
  DuplicateMatch,
  DuplicateRule,
  DuplicateDetectionConfig,
  OverrideRequest,
} from '../interfaces/duplicate-detection.interface';
import { LoggingService } from '../../../common/logging/logging.service';

/** Columns the duplicate checks actually read from each candidate row. */
const CANDIDATE_COLUMNS = [
  'certificate.id',
  'certificate.issuerId',
  'certificate.recipientEmail',
  'certificate.recipientName',
  'certificate.title',
  'certificate.issuedAt',
];

/** Default hard cap on candidates loaded per rule when none is configured. */
const DEFAULT_MAX_CANDIDATES = 500;

interface RuleCandidateSet {
  rule: DuplicateRule;
  candidates: Certificate[];
}

@Injectable()
export class DuplicateDetectionService {
  constructor(
    @InjectRepository(Certificate)
    private readonly certificateRepository: Repository<Certificate>,
    private readonly configService: ConfigService,
    private readonly logger: LoggingService,
  ) {}

  async checkForDuplicates(
    certificateData: Partial<Certificate>,
    config: DuplicateDetectionConfig,
  ): Promise<DuplicateCheckResult> {
    if (!config.enabled) {
      return this.disabledResult();
    }

    // Apply environment-based configuration overrides
    const effectiveConfig = this.applyEnvironmentConfig(config);

    const candidateSets: RuleCandidateSet[] = [];
    for (const rule of effectiveConfig.rules.filter((r) => r.enabled)) {
      const candidates = await this.loadCandidates([certificateData], rule);
      candidateSets.push({ rule, candidates });
    }

    return this.evaluateWithCandidates(
      certificateData,
      effectiveConfig,
      candidateSets,
    );
  }

  /**
   * Check many certificates against the same rule configuration while loading
   * the candidate pool at most once per enabled rule instead of once per row.
   */
  async checkForDuplicatesBatch(
    certificatesData: Partial<Certificate>[],
    config: DuplicateDetectionConfig,
  ): Promise<DuplicateCheckResult[]> {
    if (certificatesData.length === 0) {
      return [];
    }
    if (!config.enabled) {
      return certificatesData.map(() => this.disabledResult());
    }

    const effectiveConfig = this.applyEnvironmentConfig(config);

    const candidateSets: RuleCandidateSet[] = [];
    for (const rule of effectiveConfig.rules.filter((r) => r.enabled)) {
      const candidates = await this.loadCandidates(certificatesData, rule);
      candidateSets.push({ rule, candidates });
    }

    return certificatesData.map((certificateData) =>
      this.evaluateWithCandidates(
        certificateData,
        effectiveConfig,
        candidateSets,
      ),
    );
  }

  private disabledResult(): DuplicateCheckResult {
    return {
      isDuplicate: false,
      confidence: 0,
      matches: [],
      action: 'allow',
    };
  }

  private evaluateWithCandidates(
    certificateData: Partial<Certificate>,
    effectiveConfig: DuplicateDetectionConfig,
    candidateSets: RuleCandidateSet[],
  ): DuplicateCheckResult {
    const matches: DuplicateMatch[] = [];
    let maxConfidence = 0;

    for (const { rule, candidates } of candidateSets) {
      const ruleMatches = this.matchCandidates(
        certificateData,
        rule,
        candidates,
      );
      matches.push(...ruleMatches);

      if (ruleMatches.length > 0) {
        const ruleConfidence = Math.max(
          ...ruleMatches.map((m) => m.similarityScore),
        );
        maxConfidence = Math.max(maxConfidence, ruleConfidence);
      }
    }

    // Use configured threshold or default to 0.7
    const threshold =
      this.configService.get<number>('DUPLICATE_DETECTION_THRESHOLD') ?? 0.7;
    const isDuplicate = matches.length > 0 && maxConfidence >= threshold;
    let action: 'block' | 'warn' | 'allow' = effectiveConfig.defaultAction;

    if (isDuplicate) {
      const highestPriorityRule = effectiveConfig.rules
        .filter((r) => r.enabled)
        .sort((a, b) => b.priority - a.priority)[0];

      action = highestPriorityRule?.action || effectiveConfig.defaultAction;
    }

    return {
      isDuplicate,
      confidence: maxConfidence,
      matches,
      action,
      message: this.generateDuplicateMessage(matches, action),
    };
  }

  /**
   * Apply environment variable configuration overrides to the detection config
   */
  private applyEnvironmentConfig(
    config: DuplicateDetectionConfig,
  ): DuplicateDetectionConfig {
    const envThreshold = this.configService.get<number>(
      'DUPLICATE_DETECTION_THRESHOLD',
    );
    const envFuzzyMatching = this.configService.get<boolean>(
      'DUPLICATE_DETECTION_FUZZY_MATCHING',
    );
    const envTimeWindow = this.configService.get<number>(
      'DUPLICATE_DETECTION_TIME_WINDOW_DAYS',
    );

    // Create a deep copy of the config
    const effectiveConfig = JSON.parse(
      JSON.stringify(config),
    ) as DuplicateDetectionConfig;

    // Apply environment overrides to all rules
    effectiveConfig.rules = effectiveConfig.rules.map((rule) => ({
      ...rule,
      threshold: envThreshold ?? rule.threshold,
      fuzzyMatching: envFuzzyMatching ?? rule.fuzzyMatching,
      timeWindow: envTimeWindow ?? rule.timeWindow,
    }));

    return effectiveConfig;
  }

  /**
   * Hard cap on how many certificate rows a single rule evaluation will load
   * and compare. Configurable via `DUPLICATE_DETECTION_MAX_CANDIDATES`.
   */
  private get maxCandidatesPerRule(): number {
    const configured = Number(
      this.configService.get('DUPLICATE_DETECTION_MAX_CANDIDATES'),
    );
    return Number.isFinite(configured) && configured > 0
      ? Math.floor(configured)
      : DEFAULT_MAX_CANDIDATES;
  }

  private async loadCandidates(
    certificatesData: Partial<Certificate>[],
    rule: DuplicateRule,
  ): Promise<Certificate[]> {
    const checkFields = rule.checkFields;
    const queryBuilder = this.certificateRepository
      .createQueryBuilder('certificate')
      .select(CANDIDATE_COLUMNS)
      .where('certificate.status != :status', { status: 'revoked' });

    if (rule.timeWindow) {
      const cutoffDate = new Date();
      cutoffDate.setDate(cutoffDate.getDate() - rule.timeWindow);
      queryBuilder.andWhere('certificate.issuedAt >= :cutoffDate', {
        cutoffDate,
      });
    }

    // Narrow to the issuer when the rule provably cannot reach its threshold
    // without issuerId matching: with n checked fields the best average when
    // issuerId scores 0 is (n - 1) / n. issuerId is an indexed column, so this
    // keeps the scan proportional to one issuer's certificates instead of the
    // whole table. A batch only narrows when every row shares one issuer, so
    // no row loses candidates it could otherwise match.
    const issuerId = this.sharedIssuerId(certificatesData);
    if (
      issuerId &&
      checkFields.includes('issuerId') &&
      rule.threshold > (checkFields.length - 1) / checkFields.length
    ) {
      queryBuilder.andWhere('certificate.issuerId = :issuerId', {
        issuerId,
      });
    }

    // Bound the work: most recent candidates first, never the whole table.
    return queryBuilder
      .orderBy('certificate.issuedAt', 'DESC')
      .take(this.maxCandidatesPerRule)
      .getMany();
  }

  private sharedIssuerId(
    certificatesData: Partial<Certificate>[],
  ): string | undefined {
    if (certificatesData.length === 0) return undefined;
    const issuerId = certificatesData[0].issuerId;
    if (!issuerId) return undefined;
    return certificatesData.every((data) => data.issuerId === issuerId)
      ? issuerId
      : undefined;
  }

  private matchCandidates(
    certificateData: Partial<Certificate>,
    rule: DuplicateRule,
    certificates: Certificate[],
  ): DuplicateMatch[] {
    const matches: DuplicateMatch[] = [];

    for (const cert of certificates) {
      const similarityScore = this.calculateSimilarity(
        certificateData,
        cert,
        rule,
      );

      if (similarityScore >= rule.threshold) {
        matches.push({
          certificateId: cert.id,
          issuerId: cert.issuerId,
          recipientEmail: cert.recipientEmail,
          recipientName: cert.recipientName,
          title: cert.title,
          issuedAt: cert.issuedAt,
          similarityScore,
          matchType: this.getMatchType(certificateData, cert, rule),
        });
      }
    }

    return matches;
  }

  private calculateSimilarity(
    newData: Partial<Certificate>,
    existingCert: Certificate,
    rule: DuplicateRule,
  ): number {
    let totalScore = 0;
    let fieldCount = 0;
    const fuzzyPairs: Array<{ newValue: string; existingValue: string }> = [];

    for (const field of rule.checkFields) {
      const newValue = newData[field];
      const existingValue = existingCert[field];

      if (newValue && existingValue) {
        fieldCount++;
        if (rule.fuzzyMatching) {
          fuzzyPairs.push({
            newValue: newValue.toString(),
            existingValue: existingValue.toString(),
          });
        } else {
          totalScore +=
            newValue.toString().toLowerCase() ===
            existingValue.toString().toLowerCase()
              ? 1
              : 0;
        }
      }
    }

    if (fieldCount === 0) return 0;

    // Cheap optimistic bound before any Levenshtein work: the best possible
    // average score for the fuzzy fields. When even that cannot reach the
    // rule threshold the candidate is discarded without running the O(n*m)
    // distance computations.
    const optimisticTotal = fuzzyPairs.reduce(
      (sum, pair) =>
        sum + this.fuzzyMatchUpperBound(pair.newValue, pair.existingValue),
      totalScore,
    );
    if (optimisticTotal / fieldCount < rule.threshold) return 0;

    for (const pair of fuzzyPairs) {
      totalScore += this.fuzzyMatch(pair.newValue, pair.existingValue);
    }

    return totalScore / fieldCount;
  }

  /**
   * Upper bound of {@link fuzzyMatch} without running Levenshtein:
   * similarity can never exceed `1 - lengthDifference / maxLength`.
   */
  private fuzzyMatchUpperBound(str1: string, str2: string): number {
    const s1 = str1.toLowerCase().trim();
    const s2 = str2.toLowerCase().trim();

    if (s1 === s2) return 1;

    if (s1.includes('@') && s2.includes('@')) {
      const email1 = s1.split('@');
      const email2 = s2.split('@');
      if (email1[1] === email2[1]) {
        return this.levenshteinUpperBound(email1[0], email2[0]) * 0.8 + 0.2;
      }
    }

    return this.levenshteinUpperBound(s1, s2);
  }

  private levenshteinUpperBound(str1: string, str2: string): number {
    const maxLength = Math.max(str1.length, str2.length);
    if (maxLength === 0) return 1;
    return 1 - Math.abs(str1.length - str2.length) / maxLength;
  }

  private fuzzyMatch(str1: string, str2: string): number {
    const s1 = str1.toLowerCase().trim();
    const s2 = str2.toLowerCase().trim();

    if (s1 === s2) return 1;

    // Email similarity
    if (s1.includes('@') && s2.includes('@')) {
      const email1 = s1.split('@');
      const email2 = s2.split('@');

      if (email1[1] === email2[1]) {
        // Same domain
        const localSimilarity = this.levenshteinSimilarity(
          email1[0],
          email2[0],
        );
        return localSimilarity * 0.8 + 0.2; // Boost for same domain
      }
    }

    // Name similarity
    if (!s1.includes('@') && !s2.includes('@')) {
      return this.levenshteinSimilarity(s1, s2);
    }

    // General string similarity
    return this.levenshteinSimilarity(s1, s2);
  }

  private levenshteinSimilarity(str1: string, str2: string): number {
    const len1 = str1.length;
    const len2 = str2.length;

    if (len1 === 0) return len2 === 0 ? 1 : 0;
    if (len2 === 0) return 0;

    // Two-row dynamic programming keeps memory at O(min(len1, len2))
    // instead of allocating the full len1 x len2 matrix.
    let previous = new Array<number>(len2 + 1);
    let current = new Array<number>(len2 + 1);

    for (let i = 0; i <= len2; i++) {
      previous[i] = i;
    }

    for (let j = 1; j <= len1; j++) {
      current[0] = j;
      for (let i = 1; i <= len2; i++) {
        const cost = str2.charAt(i - 1) === str1.charAt(j - 1) ? 0 : 1;
        current[i] = Math.min(
          previous[i - 1] + cost,
          current[i - 1] + 1,
          previous[i] + 1,
        );
      }
      [previous, current] = [current, previous];
    }

    const distance = previous[len2];
    const maxLength = Math.max(len1, len2);
    return 1 - distance / maxLength;
  }

  private getMatchType(
    newData: Partial<Certificate>,
    existingCert: Certificate,
    rule: DuplicateRule,
  ): 'exact' | 'fuzzy_email' | 'fuzzy_name' | 'fuzzy_title' {
    if (!rule.fuzzyMatching) return 'exact';

    const emailMatch = this.fuzzyMatch(
      newData.recipientEmail || '',
      existingCert.recipientEmail,
    );
    const nameMatch = this.fuzzyMatch(
      newData.recipientName || '',
      existingCert.recipientName,
    );
    const titleMatch = this.fuzzyMatch(newData.title || '', existingCert.title);

    if (emailMatch >= 0.9) return 'fuzzy_email';
    if (nameMatch >= 0.9) return 'fuzzy_name';
    if (titleMatch >= 0.9) return 'fuzzy_title';

    return 'exact';
  }

  private generateDuplicateMessage(
    matches: DuplicateMatch[],
    action: 'block' | 'warn' | 'allow',
  ): string {
    const count = matches.length;
    if (count === 0) {
      return '';
    }
    const highestMatch = matches.reduce((prev, current) =>
      prev.similarityScore > current.similarityScore ? prev : current,
    );

    switch (action) {
      case 'block':
        return `Certificate issuance blocked: Found ${count} potential duplicate(s) with up to ${Math.round(highestMatch.similarityScore * 100)}% similarity.`;
      case 'warn':
        return `Warning: Found ${count} potential duplicate(s) with up to ${Math.round(highestMatch.similarityScore * 100)}% similarity. Proceed with caution.`;
      default:
        return '';
    }
  }

  async generateDuplicateReport(startDate: Date, endDate: Date): Promise<any> {
    const duplicates = await this.certificateRepository
      .createQueryBuilder('certificate')
      .where('certificate.isDuplicate = :isDuplicate', { isDuplicate: true })
      .andWhere('certificate.issuedAt BETWEEN :startDate AND :endDate', {
        startDate,
        endDate,
      })
      .leftJoinAndSelect('certificate.issuer', 'issuer')
      .getMany();

    const duplicatesByIssuer = duplicates.reduce(
      (acc: Record<string, number>, cert) => {
        acc[cert.issuerId] = (acc[cert.issuerId] || 0) + 1;
        return acc;
      },
      {},
    );

    const duplicatesByType = duplicates.reduce(
      (acc: Record<string, number>, cert) => {
        const type = cert.duplicateOfId ? 'exact' : 'fuzzy';
        acc[type] = (acc[type] || 0) + 1;
        return acc;
      },
      {},
    );

    return {
      id: `report_${Date.now()}`,
      totalDuplicates: duplicates.length,
      duplicatesByIssuer,
      duplicatesByType,
      timeRange: { start: startDate, end: endDate },
      generatedAt: new Date(),
      duplicates: duplicates.map((cert) => ({
        certificateId: cert.id,
        issuerId: cert.issuerId,
        recipientEmail: cert.recipientEmail,
        recipientName: cert.recipientName,
        title: cert.title,
        issuedAt: cert.issuedAt,
        similarityScore: 1,
        matchType: cert.duplicateOfId ? 'exact' : 'fuzzy',
      })),
    };
  }

  createOverrideRequest(
    certificateId: string,
    reason: string,
    requestedBy: string,
  ): OverrideRequest {
    const request: OverrideRequest = {
      id: `override_${randomUUID()}`,
      certificateId,
      reason,
      requestedBy,
      status: 'pending',
      createdAt: new Date(),
    };

    // In a real implementation, you would save this to a database
    this.logger.log(
      `Override request created for certificate ${certificateId}`,
    );

    return request;
  }

  approveOverrideRequest(
    requestId: string,
    approvedBy: string,
  ): OverrideRequest {
    // In a real implementation, you would update the request in the database
    this.logger.log(`Override request ${requestId} approved by ${approvedBy}`);

    return {
      id: requestId,
      certificateId: '',
      reason: '',
      requestedBy: '',
      approvedBy,
      status: 'approved',
      createdAt: new Date(),
      reviewedAt: new Date(),
    };
  }
}
