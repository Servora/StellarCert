import { Injectable } from '@nestjs/common';
import {
  ApiVersion,
  CURRENT_VERSION,
  SUPPORTED_VERSIONS,
  DEPRECATED_VERSIONS,
} from '../version.enum';
import {
  ApiVersionsResponseDto,
  MigrationGuideDto,
  VersionInfoDto,
} from '../dto/version-info.dto';

@Injectable()
export class VersionService {
  /**
   * Get information about all API versions
   */
  getVersionInfo(): ApiVersionsResponseDto {
    const versions: VersionInfoDto[] = SUPPORTED_VERSIONS.map((version) => ({
      version,
      deprecated: DEPRECATED_VERSIONS.includes(version),
      sunsetDate: this.getSunsetDate(version),
      recommendedVersion: DEPRECATED_VERSIONS.includes(version)
        ? CURRENT_VERSION
        : undefined,
    }));

    return {
      currentVersion: CURRENT_VERSION,
      supportedVersions: SUPPORTED_VERSIONS,
      versions,
    };
  }

  /**
   * Get the published migration guide for a version pair.
   *
   * Only guides for versions that actually shipped may be returned. V2 is an
   * enum placeholder and is not in SUPPORTED_VERSIONS, so a "1-2" guide would
   * describe changes that do not exist and mislead third-party integrators.
   */
  getMigrationGuide(
    fromVersion: ApiVersion,
    toVersion: ApiVersion,
  ): MigrationGuideDto {
    const unavailable = (message: string): MigrationGuideDto => ({
      fromVersion,
      toVersion,
      breakingChanges: [],
      newFeatures: [],
      migrationSteps: [message],
    });

    if (
      !this.isVersionSupported(fromVersion) ||
      !this.isVersionSupported(toVersion)
    ) {
      return unavailable('No migration guide available for this version pair');
    }

    // Published guides would be keyed here, e.g. '1-2'. None have shipped yet.
    const guides: Record<string, MigrationGuideDto> = {};
    return (
      guides[`${fromVersion}-${toVersion}`] ??
      unavailable('No migration guide available for this version pair')
    );
  }

  /**
   * Check if a version is supported
   */
  isVersionSupported(version: string): boolean {
    return SUPPORTED_VERSIONS.includes(version as ApiVersion);
  }

  /**
   * Check if a version is deprecated
   */
  isVersionDeprecated(version: string): boolean {
    return DEPRECATED_VERSIONS.includes(version as ApiVersion);
  }

  /**
   * Get sunset date for a deprecated version
   */
  private getSunsetDate(version: ApiVersion): string | undefined {
    // This would typically come from configuration
    const sunsetDates: Partial<Record<ApiVersion, string>> = {
      // Example: [ApiVersion.V1]: '2025-12-31',
    };

    return sunsetDates[version];
  }
}
