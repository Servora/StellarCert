
import pg from 'pg';
import { pathToFileURL } from 'node:url';

// Database configuration
const {
  E2E_DB_HOST = 'localhost',
  E2E_DB_PORT = '5433',
  E2E_DB_USER = 'stellarwave_user',
  E2E_DB_PASSWORD = 'stellarwave_password',
  E2E_DB_NAME = 'stellarwave',
} = process.env;

// Precomputed bcryptjs hash (12 rounds) for:
// E2eTest!Passw0rd
const PASSWORD_HASH =
  '$2b$12$YGvFcuYCf5HX2JsLKpu/1O9ascXBLxOjD0GhjpDSe14aGTlq2zD2q';

// E2E test accounts
export const E2E_USERS = {
  issuer: {
    email: 'e2e-issuer@example.test',
    password: 'E2eTest!Passw0rd',
    firstName: 'E2E',
    lastName: 'Issuer',
    role: 'issuer',
  },
  recipient: {
    email: 'e2e-recipient@example.test',
    password: 'E2eTest!Passw0rd',
    firstName: 'E2E',
    lastName: 'Recipient',
    role: 'user',
  },
};

/**
 * Inserts or updates an E2E test user.
 * Safe to execute repeatedly because email is unique.
 */
async function seedUser(client, user) {
  const query = `
    INSERT INTO users (
      email,
      password,
      "firstName",
      "lastName",
      role,
      status,
      "isEmailVerified",
      "isActive"
    )
    VALUES ($1, $2, $3, $4, $5, 'active', true, true)
    ON CONFLICT (email) DO UPDATE SET
      password = EXCLUDED.password,
      role = EXCLUDED.role,
      status = EXCLUDED.status,
      "isEmailVerified" = EXCLUDED."isEmailVerified",
      "isActive" = EXCLUDED."isActive"
  `;

  const values = [
    user.email,
    PASSWORD_HASH,
    user.firstName,
    user.lastName,
    user.role,
  ];

  await client.query(query, values);
}

/**
 * Seeds all E2E test accounts within a single transaction.
 */
export async function seedAll() {
  const client = new pg.Client({
    host: E2E_DB_HOST,
    port: Number(E2E_DB_PORT),
    user: E2E_DB_USER,
    password: E2E_DB_PASSWORD,
    database: E2E_DB_NAME,
  });

  try {
    await client.connect();
    await client.query('BEGIN');

    await seedUser(client, E2E_USERS.issuer);
    await seedUser(client, E2E_USERS.recipient);

    await client.query('COMMIT');

    console.log(
      `Successfully seeded E2E test users: ${
        E2E_USERS.issuer.email
      }, ${E2E_USERS.recipient.email}`,
    );
  } catch (error) {
    try {
      await client.query('ROLLBACK');
    } catch (rollbackError) {
      console.error('Transaction rollback failed:', rollbackError);
    }

    throw new Error('Failed to seed E2E test users.', {
      cause: error,
    });
  } finally {
    await client.end().catch((error) => {
      console.error('Failed to close database connection:', error);
    });
  }
}

// Execute automatically only when this file is run directly.
if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  seedAll().catch((error) => {
    console.error('Seeding failed:', error);
    process.exit(1);
  });
}
