import { readFileSync } from 'fs';
import { join } from 'path';

const repoRoot = join(__dirname, '..', '..', '..');

function read(relativePath: string): string {
  return readFileSync(join(repoRoot, relativePath), 'utf-8');
}

/** Extracts every assignment key, including commented-out examples. */
function envExampleKeys(content: string): string[] {
  const keys = new Set<string>();
  for (const line of content.split(/\r?\n/)) {
    const match = /^\s*#?\s*([A-Z][A-Z0-9_]*)\s*=/.exec(line);
    if (match) {
      keys.add(match[1]);
    }
  }
  return [...keys];
}

/** Reads the backend service's `environment:` mapping from the compose file. */
function backendComposeEnvironment(): Record<string, string> {
  const lines = read('docker-compose.yml').split(/\r?\n/);
  const environment: Record<string, string> = {};
  let inBackend = false;
  let inEnvironment = false;

  for (const line of lines) {
    if (/^ {2}\S/.test(line)) {
      inBackend = /^ {2}backend:\s*$/.test(line);
      inEnvironment = false;
      continue;
    }
    if (!inBackend) {
      continue;
    }
    if (/^ {4}environment:\s*$/.test(line)) {
      inEnvironment = true;
      continue;
    }
    if (inEnvironment && /^ {4}\S/.test(line)) {
      inEnvironment = false;
      continue;
    }
    if (!inEnvironment) {
      continue;
    }
    const match = /^ {6}([A-Z][A-Z0-9_]*):\s*(.*)$/.exec(line);
    if (match) {
      environment[match[1]] = match[2].trim();
    }
  }

  return environment;
}

describe('docker-compose backend environment', () => {
  const composeEnv = backendComposeEnvironment();

  it('forwards every variable documented in backend/.env.example', () => {
    const documented = envExampleKeys(read('backend/.env.example'));
    expect(documented.length).toBeGreaterThan(0);

    const missing = documented.filter((key) => !(key in composeEnv));
    expect(missing).toEqual([]);
  });

  it.each([
    'SWAGGER_ENABLED',
    'TRUST_PROXY',
    'DB_SSL',
    'DB_SSL_CA',
    'TYPEORM_SYNCHRONIZE',
    'JWT_ACCESS_EXPIRES_IN',
    'JWT_REFRESH_EXPIRES_IN',
    'STELLAR_ANCHORING_ENABLED',
    'ENABLE_SENTRY',
    'EMAIL_SERVICE',
    'EMAIL_HOST',
    'EMAIL_PORT',
    'EMAIL_USERNAME',
    'EMAIL_PASSWORD',
    'EMAIL_FROM',
    'SENDGRID_API_KEY',
    'BULL_BOARD_ENABLED',
    'BULL_BOARD_USERNAME',
    'BULL_BOARD_PASSWORD',
    'AUDIT_RETENTION_DAYS',
    'DUPLICATE_DETECTION_THRESHOLD',
    'DUPLICATE_DETECTION_FUZZY_MATCHING',
    'DUPLICATE_DETECTION_TIME_WINDOW_DAYS',
    'DUPLICATE_DETECTION_EMAIL_WEIGHT',
    'DUPLICATE_DETECTION_NAME_WEIGHT',
    'DUPLICATE_DETECTION_TITLE_WEIGHT',
  ])('passes %s through from .env', (key) => {
    expect(composeEnv[key]).toBeDefined();
    expect(composeEnv[key].startsWith(`\${${key}:-`)).toBe(true);
    expect(composeEnv[key].endsWith('}')).toBe(true);
  });

  it('documents every forwarded optional setting in the root .env.example', () => {
    const rootExample = envExampleKeys(read('.env.example'));
    for (const key of [
      'SWAGGER_ENABLED',
      'TRUST_PROXY',
      'DB_SSL',
      'DB_SSL_CA',
      'TYPEORM_SYNCHRONIZE',
      'JWT_ACCESS_EXPIRES_IN',
      'JWT_REFRESH_EXPIRES_IN',
      'STELLAR_ANCHORING_ENABLED',
      'ENABLE_SENTRY',
      'EMAIL_SERVICE',
      'EMAIL_HOST',
      'EMAIL_PORT',
      'EMAIL_USERNAME',
      'EMAIL_PASSWORD',
      'EMAIL_FROM',
      'SENDGRID_API_KEY',
      'BULL_BOARD_ENABLED',
      'BULL_BOARD_USERNAME',
      'BULL_BOARD_PASSWORD',
      'AUDIT_RETENTION_DAYS',
      'DUPLICATE_DETECTION_THRESHOLD',
      'DUPLICATE_DETECTION_FUZZY_MATCHING',
      'DUPLICATE_DETECTION_TIME_WINDOW_DAYS',
      'DUPLICATE_DETECTION_EMAIL_WEIGHT',
      'DUPLICATE_DETECTION_NAME_WEIGHT',
      'DUPLICATE_DETECTION_TITLE_WEIGHT',
    ]) {
      expect(rootExample).toContain(key);
    }
  });
});
