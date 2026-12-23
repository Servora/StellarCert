import { ConflictException } from '@nestjs/common';
import { CryptoUtils } from '../../../common/utils/crypto.utils';
import {
  generateUniqueCertificateId,
  generateUniqueVerificationCode,
} from './certificate-identifiers';

describe('certificate identifier generation', () => {
  const repository = { findOne: jest.fn() };
  let codeSpy: jest.SpyInstance;

  beforeEach(() => {
    jest.clearAllMocks();
    codeSpy = jest.spyOn(CryptoUtils, 'generateAlphanumericCode');
  });

  afterEach(() => {
    codeSpy.mockRestore();
  });

  describe('generateUniqueVerificationCode', () => {
    it('returns the first generated code that is not already stored', async () => {
      codeSpy.mockReturnValue('AB12CD34');
      repository.findOne.mockResolvedValue(null);

      await expect(
        generateUniqueVerificationCode(repository as never),
      ).resolves.toBe('AB12CD34');
      expect(repository.findOne).toHaveBeenCalledWith({
        where: { verificationCode: 'AB12CD34' },
        select: ['id'],
      });
    });

    it('retries when the generated code collides', async () => {
      codeSpy.mockReturnValueOnce('AAAAAAAA').mockReturnValueOnce('BBBBBBBB');
      repository.findOne
        .mockResolvedValueOnce({ id: 'existing' })
        .mockResolvedValueOnce(null);

      await expect(
        generateUniqueVerificationCode(repository as never),
      ).resolves.toBe('BBBBBBBB');
      expect(repository.findOne).toHaveBeenCalledTimes(2);
    });

    it('throws ConflictException after 10 collisions', async () => {
      codeSpy.mockReturnValue('AAAAAAAA');
      repository.findOne.mockResolvedValue({ id: 'existing' });

      await expect(
        generateUniqueVerificationCode(repository as never),
      ).rejects.toThrow(ConflictException);
      expect(repository.findOne).toHaveBeenCalledTimes(10);
    });
  });

  describe('generateUniqueCertificateId', () => {
    it('returns a unique CERT-<year>-<suffix> id', async () => {
      codeSpy.mockReturnValue('AB12CD34');
      repository.findOne.mockResolvedValue(null);

      const id = await generateUniqueCertificateId(repository as never);

      expect(id).toBe(`CERT-${new Date().getFullYear()}-AB12CD34`);
      expect(repository.findOne).toHaveBeenCalledWith({
        where: { certificateId: id },
        select: ['id'],
      });
    });

    it('retries when the generated id collides', async () => {
      codeSpy.mockReturnValueOnce('AAAAAAAA').mockReturnValueOnce('BBBBBBBB');
      repository.findOne
        .mockResolvedValueOnce({ id: 'existing' })
        .mockResolvedValueOnce(null);

      await expect(
        generateUniqueCertificateId(repository as never),
      ).resolves.toBe(`CERT-${new Date().getFullYear()}-BBBBBBBB`);
      expect(repository.findOne).toHaveBeenCalledTimes(2);
    });

    it('throws ConflictException after 10 collisions', async () => {
      codeSpy.mockReturnValue('AAAAAAAA');
      repository.findOne.mockResolvedValue({ id: 'existing' });

      await expect(
        generateUniqueCertificateId(repository as never),
      ).rejects.toThrow(ConflictException);
      expect(repository.findOne).toHaveBeenCalledTimes(10);
    });
  });
});
