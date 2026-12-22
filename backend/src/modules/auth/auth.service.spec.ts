import { Test, TestingModule } from '@nestjs/testing';
import { UnauthorizedException, ConflictException } from '@nestjs/common';
import {
  AuthService,
  MAX_LOGIN_ATTEMPTS,
  ACCOUNT_LOCKOUT_DURATION_MS,
} from './auth.service';
import { UsersService } from '../users/users.service';
import { JwtService } from '@nestjs/jwt';
import { JwtManagementService } from './services/jwt.service';
import { TwoFactorService } from './services/two-factor.service';
import { UserRepository } from '../users/repositories/user.repository';
import { RegisterDto } from './dto/register.dto';
import { AuthResponseDto } from './dto/auth-response.dto';
import { CreateUserDto } from '../users/dto/create-user.dto';
import * as bcrypt from 'bcryptjs';

jest.mock('bcryptjs', () => ({
  compare: jest.fn(),
  hash: jest.fn(),
}));

describe('AuthService - Registration', () => {
  let authService: AuthService;
  let usersService: jest.Mocked<UsersService>;
  let jwtService: jest.Mocked<JwtService>;
  let jwtManagementService: jest.Mocked<JwtManagementService>;
  let twoFactorService: jest.Mocked<TwoFactorService>;
  let userRepository: jest.Mocked<UserRepository>;

  const mockRegisterDto: RegisterDto = {
    email: 'test@example.com',
    password: 'password123',
    firstName: 'John',
    lastName: 'Doe',
  };

  const mockCreateUserDto: CreateUserDto = {
    email: 'test@example.com',
    password: 'password123',
    firstName: 'John',
    lastName: 'Doe',
  };

  const mockRegistrationResult = {
    user: {
      id: 'user-123',
      email: 'test@example.com',
      firstName: 'John',
      lastName: 'Doe',
      username: null,
      profilePicture: null,
      role: 'USER',
      stellarPublicKey: null,
      isEmailVerified: false,
      createdAt: new Date(),
    },
    tokens: {
      accessToken: 'mock-access-token',
      refreshToken: 'mock-refresh-token',
      expiresIn: 3600,
    },
  };

  beforeEach(async () => {
    (bcrypt.compare as jest.Mock).mockReset();
    (bcrypt.hash as jest.Mock).mockReset().mockResolvedValue('hashed-token');

    const mockUsersService = {
      register: jest.fn(),
      findOneByEmail: jest.fn(),
      findOneById: jest.fn(),
      create: jest.fn(),
    } as any;

    const mockJwtService = {
      sign: jest.fn(),
      verify: jest.fn(),
    } as any;

    const mockJwtManagementService = {
      blacklistToken: jest.fn().mockResolvedValue(undefined),
      isTokenBlacklisted: jest.fn().mockResolvedValue(false),
      recordFailed2faAttempt: jest
        .fn()
        .mockResolvedValue({ attempts: 1, invalidated: false }),
      clear2faAttempts: jest.fn().mockResolvedValue(undefined),
      generateAccessToken: jest.fn().mockResolvedValue('mock-access-token'),
      generateRefreshToken: jest.fn().mockResolvedValue('mock-refresh-token'),
      verifyRefreshToken: jest.fn(),
      refreshAccessToken: jest.fn(),
    } as any;

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        AuthService,
        {
          provide: UsersService,
          useValue: mockUsersService,
        },
        {
          provide: JwtService,
          useValue: mockJwtService,
        },
        {
          provide: JwtManagementService,
          useValue: mockJwtManagementService,
        },
        {
          provide: TwoFactorService,
          useValue: {
            validateLogin: jest.fn(),
          },
        },
        {
          provide: UserRepository,
          useValue: {
            findByEmailWithPassword: jest.fn(),
            findById: jest.fn(),
            update: jest.fn(),
            incrementLoginAttempts: jest.fn(),
            resetLoginAttempts: jest.fn(),
            lockAccount: jest.fn(),
          },
        },
      ],
    }).compile();

    authService = module.get<AuthService>(AuthService);
    usersService = module.get(UsersService);
    jwtService = module.get(JwtService);
    jwtManagementService = module.get(JwtManagementService);
    twoFactorService = module.get(TwoFactorService);
    userRepository = module.get(UserRepository);
  });

  describe('register', () => {
    it('should successfully register a user by delegating to UsersService', async () => {
      usersService.register.mockResolvedValue(mockRegistrationResult as any);

      const result = await authService.register(mockRegisterDto);

      expect(usersService.register).toHaveBeenCalledWith(mockCreateUserDto);
      expect(result).toEqual({
        accessToken: 'mock-access-token',
        refreshToken: 'mock-refresh-token',
        expiresIn: 3600,
        requiresEmailVerification: true,
        user: {
          id: 'user-123',
          email: 'test@example.com',
          firstName: 'John',
          lastName: 'Doe',
          role: 'USER',
          isEmailVerified: false,
        },
      });
    });

    it('should handle UsersService registration errors properly', async () => {
      const conflictError = new ConflictException('Email already registered');
      usersService.register.mockRejectedValue(conflictError);

      await expect(authService.register(mockRegisterDto)).rejects.toThrow(
        ConflictException,
      );
    });

    it('should transform UsersService response to AuthResponseDto format', async () => {
      const registrationResult = {
        user: {
          id: 'user-456',
          email: 'jane@example.com',
          firstName: 'Jane',
          lastName: 'Smith',
          username: 'janesmith',
          profilePicture: 'profile.jpg',
          role: 'USER',
          stellarPublicKey: 'GABC...',
          isEmailVerified: true,
          createdAt: new Date('2024-01-01'),
        },
        tokens: {
          accessToken: 'access-token-456',
          refreshToken: 'refresh-token-456',
          expiresIn: 7200,
        },
      };

      usersService.register.mockResolvedValue(registrationResult as any);

      const result = await authService.register(mockRegisterDto);

      // Verify the transformation includes only the fields expected by AuthResponseDto
      expect(result).toEqual({
        accessToken: 'access-token-456',
        refreshToken: 'refresh-token-456',
        expiresIn: 7200,
        requiresEmailVerification: false,
        user: {
          id: 'user-456',
          email: 'jane@example.com',
          firstName: 'Jane',
          lastName: 'Smith',
          role: 'USER',
          isEmailVerified: true,
        },
      });

      // Ensure no unintended fields are included in the user object
      expect(result.user).not.toHaveProperty('username');
      expect(result.user).not.toHaveProperty('profilePicture');
      expect(result.user).not.toHaveProperty('stellarPublicKey');
      expect(result.user).not.toHaveProperty('createdAt');
    });

    it('should pass all required fields from RegisterDto to CreateUserDto', async () => {
      usersService.register.mockResolvedValue(mockRegistrationResult as any);

      await authService.register(mockRegisterDto);

      expect(usersService.register).toHaveBeenCalledWith(
        expect.objectContaining({
          email: 'test@example.com',
          password: 'password123',
          firstName: 'John',
          lastName: 'Doe',
        }),
      );
    });

    it('should not include optional fields in CreateUserDto when not provided', async () => {
      usersService.register.mockResolvedValue(mockRegistrationResult as any);

      await authService.register(mockRegisterDto);

      const createUserDto = usersService.register.mock.calls[0][0];
      expect(createUserDto).not.toHaveProperty('username');
      expect(createUserDto).not.toHaveProperty('phone');
      expect(createUserDto).not.toHaveProperty('stellarPublicKey');
      expect(createUserDto).not.toHaveProperty('role');
    });
  });

  describe('integration with UsersService', () => {
    it('should ensure AuthService does not duplicate user creation logic', async () => {
      // This test verifies that AuthService no longer implements its own
      // user creation logic and properly delegates to UsersService

      usersService.register.mockResolvedValue(mockRegistrationResult as any);

      await authService.register(mockRegisterDto);

      // Verify that only UsersService.register is called, not individual methods
      expect(usersService.register).toHaveBeenCalledTimes(1);
      expect(usersService.findOneByEmail).not.toHaveBeenCalled();
      expect(usersService.create).not.toHaveBeenCalled();
    });

    it('should maintain the same interface as before refactoring', async () => {
      // Ensure backward compatibility - the method signature and return type
      // should remain the same for existing clients

      usersService.register.mockResolvedValue(mockRegistrationResult as any);

      const result = await authService.register(mockRegisterDto);

      // Verify the return type structure matches AuthResponseDto
      expect(result).toHaveProperty('accessToken');
      expect(result).toHaveProperty('refreshToken');
      expect(result).toHaveProperty('expiresIn');
      expect(result).toHaveProperty('user');

      expect(result.user).toHaveProperty('id');
      expect(result.user).toHaveProperty('email');
      expect(result.user).toHaveProperty('firstName');
      expect(result.user).toHaveProperty('lastName');
    });
  });

  describe('login account lockout (#1465)', () => {
    const email = 'test@example.com';
    const password = 'CorrectP@ss1';

    const makeUser = (overrides: Record<string, any> = {}): any => ({
      id: 'user-123',
      email,
      password: 'hashed-password',
      firstName: 'John',
      lastName: 'Doe',
      role: 'USER',
      status: 'active',
      isActive: true,
      isEmailVerified: true,
      twoFactorEnabled: false,
      tokenVersion: 2,
      loginAttempts: 0,
      lockedUntil: null,
      isLocked() {
        return !!this.lockedUntil && new Date() < this.lockedUntil;
      },
      ...overrides,
    });

    const arrangeUser = (overrides: Record<string, any> = {}): any => {
      const publicUser = makeUser();
      const userWithPassword = makeUser(overrides);
      usersService.findOneByEmail.mockResolvedValue(publicUser);
      userRepository.findByEmailWithPassword.mockResolvedValue(
        userWithPassword,
      );
      return userWithPassword;
    };

    it('mints tokens with the current tokenVersion on successful login', async () => {
      (bcrypt.compare as jest.Mock).mockResolvedValue(true);
      arrangeUser({ loginAttempts: 2, tokenVersion: 4 });

      const result = await authService.login({ email, password });

      expect(userRepository.resetLoginAttempts).toHaveBeenCalledWith(
        'user-123',
      );
      expect(jwtManagementService.generateAccessToken).toHaveBeenCalledWith(
        expect.objectContaining({ sub: 'user-123', ver: 4 }),
      );
      expect(jwtManagementService.generateRefreshToken).toHaveBeenCalledWith(
        expect.objectContaining({ sub: 'user-123', ver: 4 }),
      );
      expect(result.accessToken).toBe('mock-access-token');
    });

    it('increments loginAttempts on a failed password without locking below the threshold', async () => {
      (bcrypt.compare as jest.Mock).mockResolvedValue(false);
      arrangeUser({ loginAttempts: 1 });

      await expect(authService.login({ email, password })).rejects.toThrow(
        'Invalid credentials',
      );

      expect(userRepository.incrementLoginAttempts).toHaveBeenCalledWith(
        'user-123',
      );
      expect(userRepository.lockAccount).not.toHaveBeenCalled();
      expect(userRepository.resetLoginAttempts).not.toHaveBeenCalled();
    });

    it('locks the account once failed attempts reach the threshold', async () => {
      (bcrypt.compare as jest.Mock).mockResolvedValue(false);
      arrangeUser({ loginAttempts: MAX_LOGIN_ATTEMPTS - 1 });
      const before = Date.now();

      await expect(authService.login({ email, password })).rejects.toThrow(
        /temporarily locked/i,
      );

      expect(userRepository.incrementLoginAttempts).toHaveBeenCalledWith(
        'user-123',
      );
      expect(userRepository.lockAccount).toHaveBeenCalledWith(
        'user-123',
        expect.any(Date),
      );
      const lockedUntil = userRepository.lockAccount.mock.calls[0][1];
      expect(lockedUntil.getTime()).toBeGreaterThanOrEqual(
        before + ACCOUNT_LOCKOUT_DURATION_MS,
      );
      expect(lockedUntil.getTime()).toBeLessThanOrEqual(
        Date.now() + ACCOUNT_LOCKOUT_DURATION_MS,
      );
    });

    it('uses the persisted attempt count after incrementing so concurrent failures cannot miss the threshold', async () => {
      (bcrypt.compare as jest.Mock).mockResolvedValue(false);
      arrangeUser({ loginAttempts: 0 });
      userRepository.findById.mockResolvedValue({
        id: 'user-123',
        loginAttempts: MAX_LOGIN_ATTEMPTS,
      } as any);

      await expect(authService.login({ email, password })).rejects.toThrow(
        /temporarily locked/i,
      );

      expect(userRepository.findById).toHaveBeenCalledWith('user-123');
      expect(userRepository.lockAccount).toHaveBeenCalledWith(
        'user-123',
        expect.any(Date),
      );
    });

    it('rejects a locked account without checking the password or extending the lock', async () => {
      (bcrypt.compare as jest.Mock).mockResolvedValue(true);
      arrangeUser({
        loginAttempts: MAX_LOGIN_ATTEMPTS,
        lockedUntil: new Date(Date.now() + 60_000),
      });

      await expect(authService.login({ email, password })).rejects.toThrow(
        /temporarily locked/i,
      );

      expect(bcrypt.compare).not.toHaveBeenCalled();
      expect(userRepository.incrementLoginAttempts).not.toHaveBeenCalled();
      expect(userRepository.lockAccount).not.toHaveBeenCalled();
    });

    it('clears an expired lock before counting the next failed attempt', async () => {
      (bcrypt.compare as jest.Mock).mockResolvedValue(false);
      arrangeUser({
        loginAttempts: MAX_LOGIN_ATTEMPTS,
        lockedUntil: new Date(Date.now() - 60_000),
      });

      await expect(authService.login({ email, password })).rejects.toThrow(
        'Invalid credentials',
      );

      expect(userRepository.resetLoginAttempts).toHaveBeenCalledWith(
        'user-123',
      );
      expect(userRepository.incrementLoginAttempts).toHaveBeenCalledWith(
        'user-123',
      );
      expect(userRepository.lockAccount).not.toHaveBeenCalled();
    });

    it('does not reveal whether an email exists', async () => {
      usersService.findOneByEmail.mockResolvedValue(undefined);

      await expect(authService.login({ email, password })).rejects.toThrow(
        'Invalid credentials',
      );

      expect(userRepository.findByEmailWithPassword).not.toHaveBeenCalled();
      expect(userRepository.incrementLoginAttempts).not.toHaveBeenCalled();
    });
  });

  describe('verifyTwoFactor (#775)', () => {
    const mockPreAuthToken = 'valid-pre-auth-token';
    const mockTotp = '123456';
    const mockPayload = { sub: 'user-123', type: 'pre-auth' };

    beforeEach(() => {
      jwtService.verify.mockReturnValue(mockPayload);
      jwtManagementService.isTokenBlacklisted.mockResolvedValue(false);
      usersService.findOneById = jest.fn().mockResolvedValue({
        id: 'user-123',
        email: 'test@example.com',
        role: 'USER',
        isActive: true,
      });
    });

    it('rejects if pre-auth token is blacklisted / invalidated', async () => {
      jwtManagementService.isTokenBlacklisted.mockResolvedValue(true);

      await expect(
        authService.verifyTwoFactor(mockPreAuthToken, mockTotp),
      ).rejects.toThrow(UnauthorizedException);
    });

    it('records failed attempts and throws if token invalidated after failures', async () => {
      twoFactorService.validateLogin.mockRejectedValue(
        new UnauthorizedException('Invalid 2FA token'),
      );
      jwtManagementService.recordFailed2faAttempt.mockResolvedValue({
        attempts: 3,
        invalidated: true,
      });

      await expect(
        authService.verifyTwoFactor(mockPreAuthToken, 'wrong-totp'),
      ).rejects.toThrow('Too many failed 2FA attempts');

      expect(jwtManagementService.recordFailed2faAttempt).toHaveBeenCalledWith(
        mockPreAuthToken,
        3,
      );
    });

    it('invalidates pre-auth token upon successful login to prevent replay', async () => {
      twoFactorService.validateLogin.mockResolvedValue(undefined);

      const result = await authService.verifyTwoFactor(
        mockPreAuthToken,
        mockTotp,
      );

      expect(result).toHaveProperty('accessToken');
      expect(jwtManagementService.blacklistToken).toHaveBeenCalledWith(
        mockPreAuthToken,
        300,
      );
      expect(jwtManagementService.clear2faAttempts).toHaveBeenCalledWith(
        mockPreAuthToken,
      );
    });

    it('mints post-2FA tokens with the current tokenVersion claim (#1461)', async () => {
      twoFactorService.validateLogin.mockResolvedValue(undefined);
      usersService.findOneById = jest.fn().mockResolvedValue({
        id: 'user-123',
        email: 'test@example.com',
        role: 'USER',
        isActive: true,
        tokenVersion: 4,
        firstName: 'John',
        lastName: 'Doe',
        isEmailVerified: true,
      });

      await authService.verifyTwoFactor(mockPreAuthToken, mockTotp);

      const expectedPayload = {
        email: 'test@example.com',
        sub: 'user-123',
        role: 'USER',
        ver: 4,
      };
      expect(jwtManagementService.generateAccessToken).toHaveBeenCalledWith(
        expectedPayload,
      );
      expect(jwtManagementService.generateRefreshToken).toHaveBeenCalledWith(
        expectedPayload,
      );
    });
  });
});
