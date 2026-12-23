import { ConflictException } from '@nestjs/common';
import { Repository } from 'typeorm';
import { CryptoUtils } from '../../../common/utils/crypto.utils';
import { Certificate } from '../entities/certificate.entity';

const MAX_GENERATION_ATTEMPTS = 10;

type CertificateLookup = Pick<Repository<Certificate>, 'findOne'>;

export async function generateUniqueVerificationCode(
  certificateRepository: CertificateLookup,
): Promise<string> {
  for (let attempt = 0; attempt < MAX_GENERATION_ATTEMPTS; attempt++) {
    const code = CryptoUtils.generateAlphanumericCode(8);
    const exists = await certificateRepository.findOne({
      where: { verificationCode: code },
      select: ['id'],
    });
    if (!exists) return code;
  }
  throw new ConflictException(
    'Failed to generate a unique verification code after multiple attempts',
  );
}

export async function generateUniqueCertificateId(
  certificateRepository: CertificateLookup,
): Promise<string> {
  const year = new Date().getFullYear();
  for (let attempt = 0; attempt < MAX_GENERATION_ATTEMPTS; attempt++) {
    const suffix = CryptoUtils.generateAlphanumericCode(8);
    const certificateId = `CERT-${year}-${suffix}`;
    const exists = await certificateRepository.findOne({
      where: { certificateId },
      select: ['id'],
    });
    if (!exists) return certificateId;
  }
  throw new ConflictException(
    'Failed to generate a unique certificate ID after multiple attempts',
  );
}
