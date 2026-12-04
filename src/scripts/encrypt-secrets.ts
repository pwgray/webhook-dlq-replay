/**
 * One-off migration: encrypts any plaintext signing secrets and destination secrets in place.
 * Safe to re-run; rows that are already encrypted are skipped.
 *
 *   DATABASE_URL=... SECRETS_ENCRYPTION_KEY=... npm run encrypt-secrets
 */
import { Pool } from "pg";
import { SecretBox, type SecretPurpose } from "../security/secret-box";

const TARGETS: Array<{ table: string; column: string; purpose: SecretPurpose }> = [
  { table: "ingest_sources", column: "signing_secret", purpose: "ingest_sources.signing_secret" },
  { table: "destinations", column: "hmac_secret", purpose: "destinations.hmac_secret" },
];

export async function encryptExistingSecrets(
  pool: Pool,
  box: SecretBox
): Promise<Record<string, number>> {
  if (!box.encrypts) {
    throw new Error("SECRETS_ENCRYPTION_KEY is not set; nothing would be encrypted.");
  }

  const counts: Record<string, number> = {};
  for (const { table, column, purpose } of TARGETS) {
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const rows = await client.query<{ id: string; secret: string }>(
        `SELECT id::text, ${column} AS secret FROM ${table} WHERE ${column} NOT LIKE 'enc:v1:%' FOR UPDATE`
      );
      for (const row of rows.rows) {
        await client.query(`UPDATE ${table} SET ${column} = $2 WHERE id = $1`, [
          row.id,
          box.seal(row.secret, purpose),
        ]);
      }
      await client.query("COMMIT");
      counts[`${table}.${column}`] = rows.rows.length;
    } catch (err) {
      await client.query("ROLLBACK");
      throw err;
    } finally {
      client.release();
    }
  }
  return counts;
}

if (require.main === module) {
  const databaseUrl = process.env.DATABASE_URL;
  if (!databaseUrl) {
    console.error("DATABASE_URL is required.");
    process.exit(1);
  }
  const pool = new Pool({ connectionString: databaseUrl });
  encryptExistingSecrets(pool, SecretBox.fromEnv())
    .then((counts) => {
      for (const [target, n] of Object.entries(counts)) console.log(`${target}: encrypted ${n} row(s)`);
    })
    .catch((err) => {
      console.error(err instanceof Error ? err.message : err);
      process.exitCode = 1;
    })
    .finally(() => pool.end());
}
