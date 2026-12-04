import crypto from "node:crypto";
import { Pool } from "pg";

export const API_KEY_PREFIX = "wh_live_";

export function hashApiKey(rawKey: string): string {
  return crypto.createHash("sha256").update(rawKey, "utf8").digest("hex");
}

export function generateWorkspaceApiKey(): {
  rawKey: string;
  keyPrefix: string;
  keyHash: string;
} {
  const randomPart = crypto.randomBytes(24).toString("base64url");
  const rawKey = `${API_KEY_PREFIX}${randomPart}`;
  const keyPrefix = rawKey.slice(0, API_KEY_PREFIX.length + 8);
  return {
    rawKey,
    keyPrefix,
    keyHash: hashApiKey(rawKey),
  };
}

export function extractBearerOrHeaderKey(
  authorizationHeader: string | undefined,
  apiKeyHeader: string | string[] | undefined
): string | null {
  if (typeof authorizationHeader === "string" && authorizationHeader.trim().length > 0) {
    const match = authorizationHeader.trim().match(/^Bearer\s+(.+)$/i);
    if (match?.[1]) return match[1].trim();
  }

  if (typeof apiKeyHeader === "string" && apiKeyHeader.trim().length > 0) {
    return apiKeyHeader.trim();
  }

  return null;
}

export class ApiKeyService {
  constructor(private readonly pool: Pool) {}

  async createKey(workspaceId: string, name: string): Promise<{
    id: string;
    name: string;
    keyPrefix: string;
    apiKey: string;
    createdAt: string;
  }> {
    const generated = generateWorkspaceApiKey();
    const res = await this.pool.query<{
      id: string;
      name: string;
      key_prefix: string;
      created_at: Date;
    }>(
      `
      INSERT INTO workspace_api_keys (workspace_id, name, key_prefix, key_hash)
      VALUES ($1, $2, $3, $4)
      RETURNING id::text, name, key_prefix, created_at
      `,
      [workspaceId, name, generated.keyPrefix, generated.keyHash]
    );

    const row = res.rows[0];
    return {
      id: row.id,
      name: row.name,
      keyPrefix: row.key_prefix,
      apiKey: generated.rawKey,
      createdAt: row.created_at.toISOString(),
    };
  }

  async authenticateKey(rawKey: string): Promise<string | null> {
    return (await this.authenticate(rawKey))?.workspaceId ?? null;
  }

  /** Returns the workspace and the key's own id (needed to stop a key revoking access entirely). */
  async authenticate(rawKey: string): Promise<{ workspaceId: string; keyId: string } | null> {
    if (!rawKey.startsWith(API_KEY_PREFIX)) {
      return null;
    }

    const digest = hashApiKey(rawKey);
    const res = await this.pool.query<{
      key_id: string;
      workspace_id: string;
      key_hash: string;
    }>(
      `
      SELECT id::text AS key_id, workspace_id::text AS workspace_id, key_hash
      FROM workspace_api_keys
      WHERE key_hash = $1
        AND revoked_at IS NULL
      LIMIT 1
      `,
      [digest]
    );

    const row = res.rows[0];
    if (!row) return null;

    const expectedBuf = Buffer.from(row.key_hash, "utf8");
    const actualBuf = Buffer.from(digest, "utf8");
    if (
      expectedBuf.length !== actualBuf.length ||
      !crypto.timingSafeEqual(expectedBuf, actualBuf)
    ) {
      return null;
    }

    void this.pool
      .query(
        `UPDATE workspace_api_keys SET last_used_at = now() WHERE id = $1`,
        [row.key_id]
      )
      .catch(() => {});

    return { workspaceId: row.workspace_id, keyId: row.key_id };
  }

  async listKeys(workspaceId: string): Promise<ApiKeyDto[]> {
    const res = await this.pool.query(
      `
      SELECT id::text, name, key_prefix, created_at, last_used_at, revoked_at
      FROM workspace_api_keys
      WHERE workspace_id = $1
      ORDER BY id ASC
      `,
      [workspaceId]
    );
    return res.rows.map((r) => ({
      id: r.id,
      name: r.name,
      keyPrefix: r.key_prefix,
      createdAt: r.created_at.toISOString(),
      lastUsedAt: r.last_used_at?.toISOString() ?? null,
      revokedAt: r.revoked_at?.toISOString() ?? null,
    }));
  }

  /**
   * Revokes a key. Refuses to revoke the workspace's last active key, which would lock
   * everyone out with no way back in except raw SQL.
   */
  async revokeKey(
    workspaceId: string,
    keyId: string
  ): Promise<"REVOKED" | "NOT_FOUND" | "ALREADY_REVOKED" | "LAST_ACTIVE_KEY"> {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      // Lock the workspace's keys so two concurrent revokes can't both pass the "last key" check.
      const keys = await client.query<{ id: string; revoked: boolean }>(
        `SELECT id::text, revoked_at IS NOT NULL AS revoked
         FROM workspace_api_keys WHERE workspace_id = $1 FOR UPDATE`,
        [workspaceId]
      );
      const target = keys.rows.find((k) => k.id === keyId);
      let outcome: "REVOKED" | "NOT_FOUND" | "ALREADY_REVOKED" | "LAST_ACTIVE_KEY";
      if (!target) outcome = "NOT_FOUND";
      else if (target.revoked) outcome = "ALREADY_REVOKED";
      else if (keys.rows.filter((k) => !k.revoked).length <= 1) outcome = "LAST_ACTIVE_KEY";
      else {
        await client.query(`UPDATE workspace_api_keys SET revoked_at = now() WHERE id = $1`, [keyId]);
        outcome = "REVOKED";
      }
      await client.query("COMMIT");
      return outcome;
    } catch (err) {
      await client.query("ROLLBACK");
      throw err;
    } finally {
      client.release();
    }
  }
}

export interface ApiKeyDto {
  id: string;
  name: string;
  keyPrefix: string;
  createdAt: string;
  lastUsedAt: string | null;
  revokedAt: string | null;
}
