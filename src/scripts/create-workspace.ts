/**
 * Bootstraps a workspace and its first API key. Use that key with the API to create more
 * keys (/v1/api-keys), ingest sources (/v1/ingest-sources) and destinations.
 *
 *   DATABASE_URL=... npm run create-workspace -- --name "Acme" [--retention-days 30]
 *
 * This is a CLI on purpose: creating workspaces needs no network-facing admin endpoint.
 */
import { Pool } from "pg";
import { ApiKeyService } from "../security/api-keys.service";

export async function createWorkspace(
  pool: Pool,
  input: { name: string; retentionDays?: number }
): Promise<{ workspaceId: string; apiKey: string; apiKeyId: string }> {
  const name = input.name.trim();
  if (!name) throw new Error("Workspace name is required.");
  const retentionDays = input.retentionDays ?? 30;
  if (!Number.isInteger(retentionDays) || retentionDays < 1 || retentionDays > 3650) {
    throw new Error("--retention-days must be a whole number from 1 to 3650.");
  }

  const ws = await pool.query<{ id: string }>(
    `INSERT INTO workspaces (name, retention_days) VALUES ($1, $2) RETURNING id::text`,
    [name, retentionDays]
  );
  const workspaceId = ws.rows[0].id;
  const key = await new ApiKeyService(pool).createKey(workspaceId, "Initial key");
  return { workspaceId, apiKey: key.apiKey, apiKeyId: key.id };
}

export function parseArgs(argv: string[]): { name: string; retentionDays?: number } {
  const get = (flag: string) => {
    const i = argv.indexOf(flag);
    return i >= 0 ? argv[i + 1] : undefined;
  };
  const name = get("--name");
  if (!name) throw new Error('Usage: npm run create-workspace -- --name "Acme" [--retention-days 30]');
  const days = get("--retention-days");
  return { name, retentionDays: days === undefined ? undefined : Number(days) };
}

if (require.main === module) {
  const databaseUrl = process.env.DATABASE_URL;
  if (!databaseUrl) {
    console.error("DATABASE_URL is required.");
    process.exit(1);
  }
  const pool = new Pool({ connectionString: databaseUrl });
  Promise.resolve()
    .then(() => createWorkspace(pool, parseArgs(process.argv.slice(2))))
    .then((created) => {
      console.log(`Workspace ${created.workspaceId} created.`);
      console.log(`API key (shown once, store it now): ${created.apiKey}`);
    })
    .catch((err) => {
      console.error(err instanceof Error ? err.message : err);
      process.exitCode = 1;
    })
    .finally(() => pool.end());
}
