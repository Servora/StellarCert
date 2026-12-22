import { Test, TestingModule } from '@nestjs/testing';
import { VersionService } from './version.service';
import {
  ApiVersion,
  CURRENT_VERSION,
  SUPPORTED_VERSIONS,
} from '../version.enum';

describe('VersionService', () => {
  let service: VersionService;

  beforeEach(async () => {
    const module: TestingModule = await Test.createTestingModule({
      providers: [VersionService],
    }).compile();

    service = module.get<VersionService>(VersionService);
  });

  it('should be defined', () => {
    expect(service).toBeDefined();
  });

  describe('getVersionInfo', () => {
    it('should return current version and supported versions', () => {
      const result = service.getVersionInfo();

      expect(result).toHaveProperty('currentVersion');
      expect(result).toHaveProperty('supportedVersions');
      expect(result).toHaveProperty('versions');
      expect(result.currentVersion).toBe(CURRENT_VERSION);
      expect(result.supportedVersions).toEqual(SUPPORTED_VERSIONS);
    });

    it('should return version details for each supported version', () => {
      const result = service.getVersionInfo();

      expect(result.versions).toHaveLength(SUPPORTED_VERSIONS.length);
      result.versions.forEach((version) => {
        expect(version).toHaveProperty('version');
        expect(version).toHaveProperty('deprecated');
        expect(SUPPORTED_VERSIONS).toContain(version.version);
      });
    });
  });

  describe('getMigrationGuide', () => {
    it('does not fabricate a guide for the unshipped v2', () => {
      const result = service.getMigrationGuide(ApiVersion.V1, ApiVersion.V2);

      expect(result.fromVersion).toBe(ApiVersion.V1);
      expect(result.toVersion).toBe(ApiVersion.V2);
      expect(result.breakingChanges).toEqual([]);
      expect(result.newFeatures).toEqual([]);
      expect(result.migrationSteps).toContain(
        'No migration guide available for this version pair',
      );
      for (const fabricated of [
        'API key',
        'Batch certificate operations',
        'ISO 8601',
        'Webhook support',
      ]) {
        expect(JSON.stringify(result)).not.toContain(fabricated);
      }
    });

    it('does not fabricate a guide for an unknown target version', () => {
      const result = service.getMigrationGuide(
        ApiVersion.V1,
        '999' as ApiVersion,
      );

      expect(result.breakingChanges).toEqual([]);
      expect(result.newFeatures).toEqual([]);
      expect(result.migrationSteps).toContain(
        'No migration guide available for this version pair',
      );
    });

    it('should return default guide for unknown version pairs', () => {
      const result = service.getMigrationGuide(ApiVersion.V2, ApiVersion.V1);

      expect(result.migrationSteps).toContain(
        'No migration guide available for this version pair',
      );
    });
  });

  describe('isVersionSupported', () => {
    it('should return true for supported versions', () => {
      SUPPORTED_VERSIONS.forEach((version) => {
        expect(service.isVersionSupported(version)).toBe(true);
      });
    });

    it('should return false for unsupported versions', () => {
      expect(service.isVersionSupported('999')).toBe(false);
      expect(service.isVersionSupported('invalid')).toBe(false);
    });
  });

  describe('isVersionDeprecated', () => {
    it('should return false for current version', () => {
      expect(service.isVersionDeprecated(CURRENT_VERSION)).toBe(false);
    });

    it('should return false for non-deprecated versions', () => {
      expect(service.isVersionDeprecated(ApiVersion.V1)).toBe(false);
    });
  });
});
