/**
 * Encrypts plaintext secrets, and re-encrypts secrets sealed with a previous key, so every
 * stored secret ends up under SECRETS_ENCRYPTION_KEY. Safe to re-run; anything already on
 * the current key is skipped. Works in batches, so the app can keep running meanwhile.
 *
 *   DATABASE_URL=... SECRETS_ENCRYPTION_KEY=<new> SECRETS_ENCRYPTION_PREVIOUS_KEYS=<old> \
 *     npm run encrypt-secrets
 */
import { Pool } from "pg";
import { SecretBox, type SecretPurpose } from "../security/secret-box";

const TARGETS: Array<{ table: string; column: string; purpose: SecretPurpose }> = [
  { table: "ingest_sources", column: "signing_secret", purpose: "ingest_sources.signing_secret" },
  { table: "destinations", column: "hmac_secret", purpose: "destinations.hmac_secret" },
];

const BATCH_SIZE = 500;

export async function encryptExistingSecrets(
  pool: Pool,
  box: SecretBox,
  batchSize = BATCH_SIZE
): Promise<Record<string, number>> {
  if (!box.encrypts) {
    throw new Error("SECRETS_ENCRYPTION_KEY is not set; nothing would be encrypted.");
  }

  const counts: Record<string, number> = {};
  for (const { table, column, purpose } of TARGETS) {
    let resealed = 0;
    let lastId = "0";

    for (;;) {
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        const batch = await client.query<{ id: string; secret: string }>(
          `SELECT id::text, ${column} AS secret FROM ${table}
           WHERE id > $1 ORDER BY id LIMIT $2 FOR UPDATE`,
          [lastId, batchSize]
        );
        for (const row of batch.rows) {
          if (!box.needsReseal(row.secret)) continue;
          // open() handles plaintext and any known key; seal() always uses the current key.
          const plaintext = box.open(row.secret, purpose);
          await client.query(`UPDATE ${table} SET ${column} = $2 WHERE id = $1`, [
            row.id,
            box.seal(plaintext, purpose),
          ]);
          resealed++;
        }
        await client.query("COMMIT");

        if (batch.rows.length < batchSize) break;
        lastId = batch.rows[batch.rows.length - 1].id;
      } catch (err) {
        await client.query("ROLLBACK");
        throw err;
      } finally {
        client.release();
      }
    }
    counts[`${table}.${column}`] = resealed;
  }
  return counts;
}

/** How many stored secrets are not yet on the current key (0 means previous keys can go). */
export async function countSecretsNeedingReseal(
  pool: Pool,
  box: SecretBox
): Promise<Record<string, number>> {
  const counts: Record<string, number> = {};
  for (const { table, column } of TARGETS) {
    const res = await pool.query<{ secret: string }>(`SELECT ${column} AS secret FROM ${table}`);
    counts[`${table}.${column}`] = res.rows.filter((r) => box.needsReseal(r.secret)).length;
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
  const box = SecretBox.fromEnv();
  encryptExistingSecrets(pool, box)
    .then(async (counts) => {
      for (const [target, n] of Object.entries(counts)) console.log(`${target}: re-encrypted ${n} row(s)`);
      const remaining = await countSecretsNeedingReseal(pool, box);
      const left = Object.values(remaining).reduce((a, b) => a + b, 0);
      console.log(
        left === 0
          ? `All secrets are on key ${box.currentKeyId}. SECRETS_ENCRYPTION_PREVIOUS_KEYS can now be removed.`
          : `${left} secret(s) still not on the current key (written concurrently?). Run again.`
      );
    })
    .catch((err) => {
      console.error(err instanceof Error ? err.message : err);
      process.exitCode = 1;
    })
    .finally(() => pool.end());
}
