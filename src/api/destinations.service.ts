import crypto from "node:crypto";
import { Pool } from "pg";
import { assertSafeDestinationUrl, DestinationUrlError } from "../security/ssrf-guard";
import { LEGACY_INGEST_DEAD_LETTER_PATTERN } from "../workers/circuit-recovery.job";
import { SecretBox } from "../security/secret-box";

export type DestinationStatus = "ACTIVE" | "PAUSED" | "CIRCUIT_OPEN";

export interface CreateDestinationInput {
  workspaceId: string;
  ingestSourceId: string;
  targetUrl: string;
  hmacSecret?: string;
  timeoutMs?: number;
  maxRetries?: number;
  backoffBaseSec?: number;
}

export interface UpdateDestinationInput {
  workspaceId: string;
  destinationId: string;
  targetUrl?: string;
  hmacSecret?: string;
  timeoutMs?: number;
  maxRetries?: number;
  backoffBaseSec?: number;
  status?: "ACTIVE" | "PAUSED";
  requeueOpenCircuitDeadLetters?: boolean;
}

export interface DestinationDto {
  id: string;
  workspaceId: string;
  ingestSourceId: string;
  targetUrl: string;
  timeoutMs: number;
  maxRetries: number;
  backoffBaseSec: number;
  status: DestinationStatus;
  consecutiveFails: number;
  circuitOpenUntil: string | null;
  createdAt: string;
}

export interface CreatedDestinationDto extends DestinationDto {
  hmacSecret: string;
}

export class DestinationsService {
  constructor(
    private readonly pool: Pool,
    private readonly allowHttp = false,
    private readonly secretBox: SecretBox = SecretBox.plaintext()
  ) {}

  /**
   * Creates a destination. The response includes `hmacSecret` (generated if not supplied):
   * this is the only time it is returned, so the receiver can be configured to verify signatures.
   */
  async createDestination(
    input: CreateDestinationInput
  ): Promise<CreatedDestinationDto | "SOURCE_NOT_FOUND"> {
    await assertSafeDestinationUrl(input.targetUrl, {
      allowHttp: this.allowHttp,
      allowLoopback: this.allowHttp,
    });

    const sourceCheck = await this.pool.query<{ id: string }>(
      `
      SELECT id
      FROM ingest_sources
      WHERE id = $1 AND workspace_id = $2
      LIMIT 1
      `,
      [input.ingestSourceId, input.workspaceId]
    );
    if (!sourceCheck.rows[0]) {
      return "SOURCE_NOT_FOUND";
    }

    const secret = input.hmacSecret ?? crypto.randomBytes(32).toString("hex");
    const timeoutMs = input.timeoutMs ?? 5000;
    const maxRetries = input.maxRetries ?? 6;
    const backoffBaseSec = input.backoffBaseSec ?? 30;

    const res = await this.pool.query<{
      id: string;
      workspace_id: string;
      ingest_source_id: string;
      target_url: string;
      timeout_ms: number;
      max_retries: number;
      backoff_base_sec: number;
      status: DestinationStatus;
      consecutive_fails: number;
      circuit_open_until: Date | null;
      created_at: Date;
    }>(
      `
      INSERT INTO destinations (
        workspace_id, ingest_source_id, target_url, hmac_secret,
        timeout_ms, max_retries, backoff_base_sec, status, consecutive_fails
      )
      VALUES ($1, $2, $3, $4, $5, $6, $7, 'ACTIVE', 0)
      RETURNING
        id, workspace_id, ingest_source_id, target_url,
        timeout_ms, max_retries, backoff_base_sec, status,
        consecutive_fails, circuit_open_until, created_at
      `,
      [
        input.workspaceId,
        input.ingestSourceId,
        input.targetUrl,
        this.secretBox.seal(secret, "destinations.hmac_secret"),
        timeoutMs,
        maxRetries,
        backoffBaseSec,
      ]
    );

    return { ...this.toDto(res.rows[0]), hmacSecret: secret };
  }

  async updateDestination(input: UpdateDestinationInput): Promise<DestinationDto | null> {
    if (input.targetUrl !== undefined) {
      await assertSafeDestinationUrl(input.targetUrl, {
        allowHttp: this.allowHttp,
        allowLoopback: this.allowHttp,
      });
    }

    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");

      const sets: string[] = [];
      const params: unknown[] = [input.destinationId, input.workspaceId];
      let idx = 3;

      if (input.targetUrl !== undefined) {
        sets.push(`target_url = $${idx++}`);
        params.push(input.targetUrl);
      }
      if (input.hmacSecret !== undefined) {
        sets.push(`hmac_secret = $${idx++}`);
        params.push(this.secretBox.seal(input.hmacSecret, "destinations.hmac_secret"));
      }
      if (input.timeoutMs !== undefined) {
        sets.push(`timeout_ms = $${idx++}`);
        params.push(input.timeoutMs);
      }
      if (input.maxRetries !== undefined) {
        sets.push(`max_retries = $${idx++}`);
        params.push(input.maxRetries);
      }
      if (input.backoffBaseSec !== undefined) {
        sets.push(`backoff_base_sec = $${idx++}`);
        params.push(input.backoffBaseSec);
      }
      if (input.status !== undefined) {
        sets.push(`status = $${idx++}`);
        params.push(input.status);
        if (input.status === "ACTIVE") {
          sets.push("consecutive_fails = 0");
          sets.push("circuit_open_until = NULL");
        }
      }

      if (sets.length === 0) {
        const existing = await client.query<{
          id: string;
          workspace_id: string;
          ingest_source_id: string;
          target_url: string;
          timeout_ms: number;
          max_retries: number;
          backoff_base_sec: number;
          status: DestinationStatus;
          consecutive_fails: number;
          circuit_open_until: Date | null;
          created_at: Date;
        }>(
          `
          SELECT
            id, workspace_id, ingest_source_id, target_url,
            timeout_ms, max_retries, backoff_base_sec, status,
            consecutive_fails, circuit_open_until, created_at
          FROM destinations
          WHERE id = $1 AND workspace_id = $2
          LIMIT 1
          `,
          [input.destinationId, input.workspaceId]
        );
        await client.query("COMMIT");
        return existing.rows[0] ? this.toDto(existing.rows[0]) : null;
      }

      const res = await client.query<{
        id: string;
        workspace_id: string;
        ingest_source_id: string;
        target_url: string;
        timeout_ms: number;
        max_retries: number;
        backoff_base_sec: number;
        status: DestinationStatus;
        consecutive_fails: number;
        circuit_open_until: Date | null;
        created_at: Date;
      }>(
        `
        UPDATE destinations
        SET ${sets.join(", ")}
        WHERE id = $1 AND workspace_id = $2
        RETURNING
          id, workspace_id, ingest_source_id, target_url,
          timeout_ms, max_retries, backoff_base_sec, status,
          consecutive_fails, circuit_open_until, created_at
        `,
        params
      );

      const updated = res.rows[0];
      if (!updated) {
        await client.query("ROLLBACK");
        return null;
      }

      if (input.status === "ACTIVE" && input.requeueOpenCircuitDeadLetters) {
        await client.query(
          `
          UPDATE event_deliveries
          SET state = 'REPLAY_QUEUED',
              replay_batch_id = NULL,
              next_attempt_at = now(),
              locked_until = NULL,
              locked_by = NULL,
              updated_at = now()
          WHERE destination_id = $1
            AND workspace_id = $2
            AND state = 'DEAD_LETTERED'
            AND last_error LIKE $3
          `,
          [input.destinationId, input.workspaceId, LEGACY_INGEST_DEAD_LETTER_PATTERN]
        );
      }

      await client.query("COMMIT");
      return this.toDto(updated);
    } catch (err) {
      await client.query("ROLLBACK");
      throw err;
    } finally {
      client.release();
    }
  }

  private toDto(row: {
    id: string;
    workspace_id: string;
    ingest_source_id: string;
    target_url: string;
    timeout_ms: number;
    max_retries: number;
    backoff_base_sec: number;
    status: DestinationStatus;
    consecutive_fails: number;
    circuit_open_until: Date | null;
    created_at: Date;
  }): DestinationDto {
    return {
      id: row.id,
      workspaceId: row.workspace_id,
      ingestSourceId: row.ingest_source_id,
      targetUrl: row.target_url,
      timeoutMs: row.timeout_ms,
      maxRetries: row.max_retries,
      backoffBaseSec: row.backoff_base_sec,
      status: row.status,
      consecutiveFails: row.consecutive_fails,
      circuitOpenUntil: row.circuit_open_until ? row.circuit_open_until.toISOString() : null,
      createdAt: row.created_at.toISOString(),
    };
  }
}

export { DestinationUrlError };
