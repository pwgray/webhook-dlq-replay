import crypto from "node:crypto";
import { Pool, PoolClient } from "pg";
import { buildOutboundHeaders } from "./signing";
import { computeNextRetryAt, isTransientHttpStatus } from "./backoff";
import { assertSafeDestinationUrl, DestinationUrlError } from "../security/ssrf-guard";

interface ClaimedDeliveryRow {
  delivery_id: string;
  event_id: string;
  destination_id: string;
  workspace_id: string;
  state: string;
  attempt_count: number;
  raw_body: string;
  provider_event_id: string | null;
  event_type: string | null;
  target_url: string;
  hmac_secret: string;
  timeout_ms: number;
  max_retries: number;
  backoff_base_sec: number;
  destination_status: "ACTIVE" | "PAUSED" | "CIRCUIT_OPEN";
  consecutive_fails: number;
  active_replay_batch_id: string | null;
}

export class WebhookDeliveryWorker {
  private running = false;

  constructor(
    private readonly pool: Pool,
    private readonly workerId: string,
    private readonly pollIntervalMs = 1000,
    private readonly batchSize = 25,
    private readonly circuitBreakerThreshold = 15,
    private readonly allowHttpDestinations = false,
    private readonly allowLoopbackDestinations = false
  ) {}

  async start(): Promise<void> {
    this.running = true;
    while (this.running) {
      const processed = await this.tick();
      if (processed === 0) {
        await sleep(this.pollIntervalMs);
      }
    }
  }

  stop(): void {
    this.running = false;
  }

  async tick(): Promise<number> {
    const client = await this.pool.connect();
    let rows: ClaimedDeliveryRow[] = [];

    try {
      await client.query("BEGIN");
      const res = await client.query<ClaimedDeliveryRow>(
        `
        WITH due AS (
          SELECT d.id
          FROM event_deliveries d
          JOIN destinations dest ON dest.id = d.destination_id
          WHERE d.state IN ('QUEUED', 'RETRY_SCHEDULED', 'REPLAY_QUEUED')
            AND d.next_attempt_at <= now()
            AND (d.locked_until IS NULL OR d.locked_until < now())
            AND dest.status = 'ACTIVE'
          ORDER BY d.next_attempt_at ASC, d.id ASC
          LIMIT $1
          FOR UPDATE OF d SKIP LOCKED
        ),
        claimed AS (
          UPDATE event_deliveries d
          SET state = 'DELIVERING',
              locked_until = now() + interval '60 seconds',
              locked_by = $2,
              updated_at = now()
          FROM due
          WHERE d.id = due.id
          RETURNING d.*
        )
        SELECT
          c.id AS delivery_id,
          c.event_id,
          c.destination_id,
          c.workspace_id,
          c.state,
          c.attempt_count,
          e.raw_body,
          e.provider_event_id,
          e.event_type,
          dest.target_url,
          dest.hmac_secret,
          dest.timeout_ms,
          dest.max_retries,
          dest.backoff_base_sec,
          dest.status AS destination_status,
          dest.consecutive_fails,
          rb.id AS active_replay_batch_id
        FROM claimed c
        JOIN webhook_events e ON e.id = c.event_id
        JOIN destinations dest ON dest.id = c.destination_id
        LEFT JOIN LATERAL (
          SELECT id
          FROM replay_batches
          WHERE workspace_id = c.workspace_id
            AND (destination_id IS NULL OR destination_id = c.destination_id)
          ORDER BY created_at DESC
          LIMIT 1
        ) rb ON c.state = 'REPLAY_QUEUED'
        `,
        [this.batchSize, this.workerId]
      );
      rows = res.rows;
      await client.query("COMMIT");
    } catch (err) {
      await client.query("ROLLBACK");
      throw err;
    } finally {
      client.release();
    }

    await Promise.allSettled(rows.map((row) => this.processDelivery(row)));
    return rows.length;
  }

  private async processDelivery(row: ClaimedDeliveryRow): Promise<void> {
    const nextAttemptNumber = row.attempt_count + 1;
    const triggerType = row.active_replay_batch_id
      ? "BATCH_REPLAY"
      : row.attempt_count === 0
        ? "INITIAL"
        : "AUTO_RETRY";

    const attemptId = crypto.randomUUID();
    const headers = buildOutboundHeaders({
      hmacSecret: row.hmac_secret,
      rawBody: row.raw_body,
      attemptId,
      eventId: row.event_id,
      providerEventId: row.provider_event_id,
      eventType: row.event_type,
      triggerType,
      replayBatchId: row.active_replay_batch_id,
    });

    const startedAt = new Date();
    const startMs = Date.now();
    let httpStatus: number | null = null;
    let responseSnippet: string | null = null;
    let errorMessage: string | null = null;
    let succeeded = false;
    let forceDeadLetter = false;

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), row.timeout_ms);

    try {
      const safeUrl = await assertSafeDestinationUrl(row.target_url, {
        allowHttp: this.allowHttpDestinations,
        allowLoopback: this.allowLoopbackDestinations,
      });

      const response = await fetch(safeUrl.toString(), {
        method: "POST",
        headers,
        body: row.raw_body,
        signal: controller.signal,
        redirect: "manual",
      });

      httpStatus = response.status;
      const text = await response.text();
      responseSnippet = text.slice(0, 2048);
      succeeded = response.status >= 200 && response.status < 300;
      if (!succeeded) {
        errorMessage = `HTTP ${response.status}`;
      }
    } catch (err) {
      if (err instanceof DestinationUrlError && err.code === "BLOCKED_DESTINATION_HOST") {
        forceDeadLetter = true;
        errorMessage = `SSRF_BLOCKED: ${err.message}`;
      } else {
        errorMessage = err instanceof Error ? err.message : "Unknown delivery error";
      }
    } finally {
      clearTimeout(timer);
    }

    const finishedAt = new Date();
    const durationMs = Date.now() - startMs;

    await this.recordOutcome(row, {
      attemptNumber: nextAttemptNumber,
      triggerType,
      startedAt,
      finishedAt,
      durationMs,
      httpStatus,
      responseSnippet,
      errorMessage,
      succeeded,
      forceDeadLetter,
    });
  }

  private async recordOutcome(
    row: ClaimedDeliveryRow,
    outcome: {
      attemptNumber: number;
      triggerType: "INITIAL" | "AUTO_RETRY" | "MANUAL_REPLAY" | "BATCH_REPLAY";
      startedAt: Date;
      finishedAt: Date;
      durationMs: number;
      httpStatus: number | null;
      responseSnippet: string | null;
      errorMessage: string | null;
      succeeded: boolean;
      forceDeadLetter: boolean;
    }
  ): Promise<void> {
    const client: PoolClient = await this.pool.connect();
    try {
      await client.query("BEGIN");

      await client.query(
        `
        INSERT INTO delivery_attempts (
          delivery_id, replay_batch_id, trigger_type, attempt_number,
          started_at, finished_at, duration_ms, http_status,
          response_snippet, error_message, succeeded
        )
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
        `,
        [
          row.delivery_id,
          row.active_replay_batch_id,
          outcome.triggerType,
          outcome.attemptNumber,
          outcome.startedAt,
          outcome.finishedAt,
          outcome.durationMs,
          outcome.httpStatus,
          outcome.responseSnippet,
          outcome.errorMessage,
          outcome.succeeded,
        ]
      );

      if (outcome.succeeded) {
        await client.query(
          `
          UPDATE event_deliveries
          SET state = 'DELIVERED',
              attempt_count = $2,
              last_http_status = $3,
              last_error = NULL,
              locked_until = NULL,
              locked_by = NULL,
              delivered_at = $4,
              updated_at = now()
          WHERE id = $1
          `,
          [row.delivery_id, outcome.attemptNumber, outcome.httpStatus, outcome.finishedAt]
        );

        await client.query(
          `
          UPDATE destinations
          SET consecutive_fails = 0
          WHERE id = $1
          `,
          [row.destination_id]
        );
      } else {
        const shouldRetry =
          !outcome.forceDeadLetter &&
          isTransientHttpStatus(outcome.httpStatus) &&
          outcome.attemptNumber <= row.max_retries;

        if (shouldRetry) {
          const nextAttemptAt = computeNextRetryAt({
            baseDelaySec: row.backoff_base_sec,
            attemptNumber: outcome.attemptNumber,
          });

          await client.query(
            `
            UPDATE event_deliveries
            SET state = 'RETRY_SCHEDULED',
                attempt_count = $2,
                last_http_status = $3,
                last_error = $4,
                next_attempt_at = $5,
                locked_until = NULL,
                locked_by = NULL,
                updated_at = now()
            WHERE id = $1
            `,
            [
              row.delivery_id,
              outcome.attemptNumber,
              outcome.httpStatus,
              outcome.errorMessage,
              nextAttemptAt,
            ]
          );
        } else {
          await client.query(
            `
            UPDATE event_deliveries
            SET state = 'DEAD_LETTERED',
                attempt_count = $2,
                last_http_status = $3,
                last_error = $4,
                locked_until = NULL,
                locked_by = NULL,
                dead_lettered_at = $5,
                updated_at = now()
            WHERE id = $1
            `,
            [
              row.delivery_id,
              outcome.attemptNumber,
              outcome.httpStatus,
              outcome.errorMessage,
              outcome.finishedAt,
            ]
          );
        }

        const nextFails = row.consecutive_fails + 1;
        const tripCircuit = nextFails >= this.circuitBreakerThreshold;
        await client.query(
          `
          UPDATE destinations
          SET consecutive_fails = $2,
              status = CASE WHEN $3 THEN 'CIRCUIT_OPEN' ELSE status END,
              circuit_open_until = CASE WHEN $3 THEN now() + interval '5 minutes' ELSE circuit_open_until END
          WHERE id = $1
          `,
          [row.destination_id, nextFails, tripCircuit]
        );
      }

      if (row.active_replay_batch_id) {
        await client.query(
          `
          UPDATE replay_batches
          SET completed_count = completed_count + 1
          WHERE id = $1
          `,
          [row.active_replay_batch_id]
        );
      }

      await client.query("COMMIT");
    } catch (err) {
      await client.query("ROLLBACK");
      throw err;
    } finally {
      client.release();
    }
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
