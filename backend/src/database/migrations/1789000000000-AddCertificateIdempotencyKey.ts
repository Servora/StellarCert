import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Adds `certificates.idempotencyKey`, the durable per-row key used by bulk
 * CSV issuance so a retried or resumed job returns the certificate already
 * issued for a row instead of creating a duplicate.
 *
 * PostgreSQL allows many NULL values in a unique index, so certificates
 * created outside bulk issuance (where the key stays NULL) are unaffected.
 */
export class AddCertificateIdempotencyKey1789000000000 implements MigrationInterface {
  name = 'AddCertificateIdempotencyKey1789000000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `ALTER TABLE "certificates" ADD COLUMN IF NOT EXISTS "idempotencyKey" character varying`,
    );
    await queryRunner.query(
      `CREATE UNIQUE INDEX IF NOT EXISTS "IDX_certificates_idempotency_key" ON "certificates" ("idempotencyKey")`,
    );
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `DROP INDEX IF EXISTS "IDX_certificates_idempotency_key"`,
    );
    await queryRunner.query(
      `ALTER TABLE "certificates" DROP COLUMN IF EXISTS "idempotencyKey"`,
    );
  }
}
