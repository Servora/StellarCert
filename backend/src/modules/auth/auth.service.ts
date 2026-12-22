import {
  Injectable,
  Logger,
  UnauthorizedException,
  ForbiddenException,
} from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { UsersService } from '../users/users.service';
import { UserRepository } from '../users/repositories/user.repository';
import { LoginDto } from './dto/login.dto';
import { RegisterDto } from './dto/register.dto';
import { AuthResponseDto } from './dto/auth-response.dto';
import { LogoutDto } from './dto/logout.dto';
import { LogoutResponseDto } from './dto/logout-response.dto';
import { JwtManagementService } from './services/jwt.service';
import { TwoFactorService } from './services/two-factor.service';
import { UserStatus } from '../users/entities/user.entity';
import * as bcrypt from 'bcryptjs';
import { tokenLifetimeSeconds } from './utils/token-lifetime';

/** Failed password attempts allowed before an account is temporarily locked. */
export const MAX_LOGIN_ATTEMPTS = 5;
/** How long a password-triggered lockout lasts. */
export const ACCOUNT_LOCKOUT_DURATION_MS = 15 * 60 * 1000;
const ACCOUNT_LOCKED_MESSAGE =
  'Too many failed login attempts. Account temporarily locked. Please try again later.';

@Injectable()
export class AuthService {
  private readonly logger = new Logger(AuthService.name);

  constructor(
    private readonly usersService: UsersService,
    private readonly jwtService: JwtService,
    private readonly jwtManagementService: JwtManagementService,
    private readonly twoFactorService: TwoFactorService,
    private readonly userRepository: UserRepository,
  ) {}

  async validateUser(email: string, pass: string): Promise<any> {
    const user = await this.usersService.findOneByEmail(email);
    if (!user) {
      return null;
    }

    // Need to get user with password for comparison
    const userWithPassword =
      await this.userRepository.findByEmailWithPassword(email);
    if (!userWithPassword) {
      return null;
    }

    const isLocked = userWithPassword.isLocked();
    if (isLocked) {
      throw new UnauthorizedException(ACCOUNT_LOCKED_MESSAGE);
    }

    // An expired lock must not count towards the next lockout window.
    if (userWithPassword.lockedUntil && !isLocked) {
      await this.userRepository.resetLoginAttempts(userWithPassword.id);
      userWithPassword.loginAttempts = 0;
      userWithPassword.lockedUntil = null;
    }

    if (await bcrypt.compare(pass, userWithPassword.password)) {
      if (
        (userWithPassword.loginAttempts ?? 0) > 0 ||
        userWithPassword.lockedUntil
      ) {
        await this.userRepository.resetLoginAttempts(userWithPassword.id);
      }
      const { password, ...result } = userWithPassword;
      return result;
    }

    await this.userRepository.incrementLoginAttempts(userWithPassword.id);
    // Prefer the persisted counter after the atomic increment so concurrent
    // failed attempts from different IPs cannot all reason from a stale value.
    const refreshedUser = await this.userRepository.findById?.(
      userWithPassword.id,
    );
    const failedAttempts =
      refreshedUser?.loginAttempts ?? (userWithPassword.loginAttempts ?? 0) + 1;
    if (failedAttempts >= MAX_LOGIN_ATTEMPTS) {
      await this.userRepository.lockAccount(
        userWithPassword.id,
        new Date(Date.now() + ACCOUNT_LOCKOUT_DURATION_MS),
      );
      throw new UnauthorizedException(ACCOUNT_LOCKED_MESSAGE);
    }

    return null;
  }

  async login(
    loginDto: LoginDto,
  ): Promise<
    AuthResponseDto & { requires2FA?: boolean; preAuthToken?: string }
  > {
    const user = await this.validateUser(loginDto.email, loginDto.password);
    if (!user) {
      throw new UnauthorizedException('Invalid credentials');
    }

    if (user.status === UserStatus.SUSPENDED) {
      throw new ForbiddenException('Account is suspended');
    }

    if (!user.isActive) {
      throw new ForbiddenException('Account is deactivated');
    }

    // If 2FA is enabled, issue a short-lived pre-auth token instead of a full access token
    if (user.twoFactorEnabled) {
      const preAuthToken = this.jwtService.sign(
        { sub: user.id, type: 'pre-auth' },
        { expiresIn: '5m' },
      );
      return { requires2FA: true, preAuthToken } as any;
    }

    const payload = {
      email: user.email,
      sub: user.id,
      role: user.role,
      ver: user.tokenVersion ?? 0,
    };
    const accessToken =
      await this.jwtManagementService.generateAccessToken(payload);
    const refreshToken =
      await this.jwtManagementService.generateRefreshToken(payload);

    // Update the refresh token in the database
    const hashedRefreshToken = await bcrypt.hash(refreshToken, 12);
    await this.userRepository.update(user.id, {
      refreshToken: hashedRefreshToken,
    });

    return {
      accessToken,
      refreshToken,
      expiresIn: tokenLifetimeSeconds(accessToken),
      user: {
        id: user.id,
        email: user.email,
        firstName: user.firstName,
        lastName: user.lastName,
        role: user.role,
        isEmailVerified: user.isEmailVerified ?? user.emailVerified ?? false,
      },
    };
  }

  async verifyTwoFactor(
    preAuthToken: string,
    token: string,
  ): Promise<AuthResponseDto> {
    let payload: any;
    try {
      payload = this.jwtService.verify(preAuthToken);
    } catch {
      throw new UnauthorizedException('Invalid or expired pre-auth token');
    }

    if (payload.type !== 'pre-auth') {
      throw new UnauthorizedException('Invalid token type');
    }

    if (this.jwtManagementService?.isTokenBlacklisted) {
      const isBlacklisted =
        await this.jwtManagementService.isTokenBlacklisted(preAuthToken);
      if (isBlacklisted) {
        throw new UnauthorizedException('Invalid or expired pre-auth token');
      }
    }

    try {
      await this.twoFactorService.validateLogin(payload.sub, token);
    } catch (err) {
      if (this.jwtManagementService?.recordFailed2faAttempt) {
        const { invalidated } =
          await this.jwtManagementService.recordFailed2faAttempt(
            preAuthToken,
            3,
          );
        if (invalidated) {
          throw new UnauthorizedException(
            'Too many failed 2FA attempts. Pre-auth token has been invalidated.',
          );
        }
      }
      throw err;
    }

    // Invalidate pre-auth token so it cannot be reused
    if (this.jwtManagementService?.blacklistToken) {
      await this.jwtManagementService.blacklistToken(preAuthToken, 5 * 60);
    }
    if (this.jwtManagementService?.clear2faAttempts) {
      await this.jwtManagementService.clear2faAttempts(preAuthToken);
    }

    const user = await this.usersService.findOneById(payload.sub);
    if (!user || !user.isActive) {
      throw new UnauthorizedException('User not found or inactive');
    }

    const payloadForToken = {
      email: user.email,
      sub: user.id,
      role: user.role,
      ver: user.tokenVersion ?? 0,
    };
    const accessToken =
      await this.jwtManagementService.generateAccessToken(payloadForToken);
    const refreshToken =
      await this.jwtManagementService.generateRefreshToken(payloadForToken);

    // Update the refresh token in the database
    const hashedRefreshToken = await bcrypt.hash(refreshToken, 12);
    await this.userRepository.update(user.id, {
      refreshToken: hashedRefreshToken,
    });

    return {
      accessToken,
      refreshToken,
      expiresIn: tokenLifetimeSeconds(accessToken),
      user: {
        id: user.id,
        email: user.email,
        firstName: user.firstName,
        lastName: user.lastName,
        role: user.role,
        isEmailVerified: user.isEmailVerified ?? false,
      },
    };
  }

  async register(registerDto: RegisterDto): Promise<AuthResponseDto> {
    // Delegate to UsersService for proper registration logic
    const registrationResult = await this.usersService.register({
      email: registerDto.email,
      password: registerDto.password,
      firstName: registerDto.firstName,
      lastName: registerDto.lastName,
    });

    const { user, tokens } = registrationResult;

    // Return in the format expected by AuthResponseDto
    return {
      accessToken: tokens.accessToken,
      refreshToken: tokens.refreshToken,
      expiresIn: tokens.expiresIn,
      requiresEmailVerification: !user.isEmailVerified,
      user: {
        id: user.id,
        email: user.email,
        firstName: user.firstName,
        lastName: user.lastName,
        role: user.role,
        isEmailVerified: user.isEmailVerified ?? false,
      },
    };
  }

  async logout(user: any, logoutDto: LogoutDto): Promise<LogoutResponseDto> {
    // Blacklist access token
    if (logoutDto.accessToken) {
      await this.jwtManagementService.blacklistToken(logoutDto.accessToken);
    }

    // Clear the stored refresh token. This has to be null, not undefined:
    // TypeORM's update() skips undefined fields entirely, so the previous
    // version wrote nothing at all and the refresh cookie kept minting new
    // access tokens after logout - the session never actually ended.
    await this.userRepository.update(user.id, {
      refreshToken: null,
    });

    return {
      message: 'Successfully logged out',
      success: true,
    };
  }

  async refreshTokens(refreshToken: string): Promise<AuthResponseDto> {
    try {
      // Verify the refresh token
      const payload =
        await this.jwtManagementService.verifyRefreshToken(refreshToken);

      // Check if user still exists and is active. `refreshToken` is
      // select:false on the entity, so load it explicitly for this check.
      const user = await this.userRepository.findByIdWithRefreshToken(
        payload.sub,
      );
      if (!user || !user.isActive) {
        throw new UnauthorizedException('User not found or inactive');
      }

      // "Sign out everywhere" bumps tokenVersion; refresh tokens minted before
      // that carry the older `ver` and must not mint new access tokens (#1184).
      if ((payload.ver ?? 0) < (user.tokenVersion ?? 0)) {
        throw new UnauthorizedException('Refresh token has been revoked');
      }

      // Verify that the refresh token in the DB matches the one provided
      if (!user.refreshToken) {
        throw new UnauthorizedException('Invalid refresh token');
      }

      const matches = await bcrypt.compare(refreshToken, user.refreshToken);
      if (!matches) {
        throw new UnauthorizedException('Invalid refresh token');
      }

      // Generate new tokens
      const tokens =
        await this.jwtManagementService.refreshAccessToken(refreshToken);

      // Update the refresh token in the database
      const hashedRefreshToken = await bcrypt.hash(tokens.refreshToken, 12);
      await this.userRepository.update(user.id, {
        refreshToken: hashedRefreshToken,
      });

      return {
        accessToken: tokens.accessToken,
        refreshToken: tokens.refreshToken,
        expiresIn: tokenLifetimeSeconds(tokens.accessToken),
        user: {
          id: user.id,
          email: user.email,
          firstName: user.firstName,
          lastName: user.lastName,
          role: user.role,
          isEmailVerified: user.isEmailVerified ?? false,
        },
      };
    } catch (error) {
      // Re-raise the specific reasons untouched; a blanket rewrite here used to
      // turn every internal fault - a bad secret, a Redis outage during the
      // blacklist check - into an indistinguishable 401, which made a broken
      // refresh path impossible to diagnose from the outside.
      if (error instanceof UnauthorizedException) {
        throw error;
      }
      this.logger.warn(
        `Refresh token rejected: ${error instanceof Error ? error.message : String(error)}`,
      );
      throw new UnauthorizedException('Invalid or expired refresh token');
    }
  }
}
