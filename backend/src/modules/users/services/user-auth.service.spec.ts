import { JwtService } from '@nestjs/jwt';
import { UserAuthService } from './user-auth.service';
import { UserRole, UserStatus } from '../entities/user.entity';

describe('UserAuthService.register token generation (#1304)', () => {
  const ACCESS_SECRET = 'test-access-secret';
  const REFRESH_SECRET = 'test-refresh-secret';

  let service: UserAuthService;
  let userRepository: any;
  let jwtService: JwtService;

  beforeEach(() => {
    userRepository = {
      existsByEmail: jest.fn().mockResolvedValue(false),
      existsByUsername: jest.fn().mockResolvedValue(false),
      existsByStellarPublicKey: jest.fn().mockResolvedValue(false),
      create: jest.fn().mockImplementation((data) =>
        Promise.resolve({
          id: 'user-1',
          email: data.email,
          role: UserRole.USER,
          status: UserStatus.PENDING_VERIFICATION,
        }),
      ),
      update: jest.fn().mockResolvedValue(undefined),
    };

    // Mirrors AuthModule's JwtModule, which is configured with the access
    // secret only.
    jwtService = new JwtService({ secret: ACCESS_SECRET });

    const configValues: Record<string, string> = {
      JWT_ACCESS_SECRET: ACCESS_SECRET,
      JWT_REFRESH_SECRET: REFRESH_SECRET,
      JWT_ACCESS_EXPIRES_IN: '15m',
      JWT_REFRESH_EXPIRES_IN: '7d',
    };
    const configService = {
      get: jest.fn((key: string, fallback?: unknown) => {
        return configValues[key] ?? fallback;
      }),
    } as any;

    service = new UserAuthService(
      userRepository,
      jwtService,
      configService,
      { queueVerificationEmail: jest.fn().mockResolvedValue(undefined) } as any,
      { log: jest.fn(), error: jest.fn(), warn: jest.fn() } as any,
      { log: jest.fn().mockResolvedValue(undefined) } as any,
    );
  });

  it('issues access and refresh tokens that each carry their own jti', async () => {
    const { tokens } = await service.register({
      email: 'new.user@example.com',
      password: 'StrongPass123!',
      firstName: 'New',
      lastName: 'User',
    });

    const accessPayload = jwtService.decode(tokens.accessToken);
    const refreshPayload = jwtService.decode(tokens.refreshToken);

    expect(accessPayload).toHaveProperty('jti');
    expect(refreshPayload).toHaveProperty('jti');
    // Registration mints tokens through this service, not
    // JwtManagementService - without a jti on each one, every freshly
    // registered user's token would be exactly the raw-token-as-cache-key
    // case #1304 closed for login-issued tokens.
    expect(accessPayload.jti).not.toEqual(refreshPayload.jti);
  });

  it('signs the refresh token with JWT_REFRESH_SECRET, not JWT_ACCESS_SECRET', async () => {
    const { tokens } = await service.register({
      email: 'new.user@example.com',
      password: 'StrongPass123!',
      firstName: 'New',
      lastName: 'User',
    });

    // Access token verifies with the access secret.
    expect(() =>
      jwtService.verify(tokens.accessToken, { secret: ACCESS_SECRET }),
    ).not.toThrow();
    expect(() =>
      jwtService.verify(tokens.accessToken, { secret: REFRESH_SECRET }),
    ).toThrow();

    // Refresh token verifies with the refresh secret - the same check
    // JwtManagementService.verifyRefreshToken performs.
    expect(() =>
      jwtService.verify(tokens.refreshToken, { secret: REFRESH_SECRET }),
    ).not.toThrow();
    expect(() =>
      jwtService.verify(tokens.refreshToken, { secret: ACCESS_SECRET }),
    ).toThrow();
  });

  it('stores a refresh token expiry matching the token exp claim', async () => {
    const { tokens } = await service.register({
      email: 'new.user@example.com',
      password: 'StrongPass123!',
      firstName: 'New',
      lastName: 'User',
    });

    const decoded = jwtService.decode(tokens.refreshToken) as { exp: number };
    const updateArg = userRepository.update.mock.calls[0][1];
    expect(updateArg.refreshTokenExpires.getTime()).toBe(decoded.exp * 1000);
  });
});
