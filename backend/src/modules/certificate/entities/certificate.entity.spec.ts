import { Certificate } from './certificate.entity';

describe('Certificate.addVerificationRecord', () => {
  it('increments verificationCount without bound', () => {
    const certificate = new Certificate();
    for (let i = 0; i < Certificate.MAX_VERIFICATION_HISTORY + 10; i++) {
      certificate.addVerificationRecord('verifier', '127.0.0.1', 'agent');
    }
    expect(certificate.verificationCount).toBe(
      Certificate.MAX_VERIFICATION_HISTORY + 10,
    );
  });

  it('caps verificationHistory to the most recent MAX_VERIFICATION_HISTORY entries', () => {
    const certificate = new Certificate();
    for (let i = 0; i < Certificate.MAX_VERIFICATION_HISTORY + 10; i++) {
      certificate.addVerificationRecord(`verifier-${i}`, '127.0.0.1', 'agent');
    }
    const history = certificate.verificationHistory ?? [];
    expect(history).toHaveLength(Certificate.MAX_VERIFICATION_HISTORY);
    expect(history[0].verifiedBy).toBe('verifier-10');
    expect(history[Certificate.MAX_VERIFICATION_HISTORY - 1].verifiedBy).toBe(
      `verifier-${Certificate.MAX_VERIFICATION_HISTORY + 9}`,
    );
  });
});
