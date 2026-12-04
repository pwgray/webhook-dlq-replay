import crypto from "node:crypto";
import { Pool, PoolClient } from "pg";
import { buildOutboundHeaders } from "./signing";
import { computeNextRetryAt, isTransientHttpStatus } from "./backoff";
import { assertSafeDestinationUrl, DestinationUrlError } from "../security/ssrf-guard";
import { guardedPost } from "./http-post";
import { SecretBox, SecretDecryptionError } from "../security/secret-box";

interface ClaimedDeliveryRow {
  delivery_id: string;
  event_id: string;
  destination_id: string;
  workspace_id: string;
  state: string;
  prior_state: string;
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

/** How long a claim lasts. A DELIVERING row whose lock has expired is reclaimed. */
const CLAIM_LOCK_SECONDS = 60;

export class WebhookDeliveryWorker {
  private running = false;

  constructor(
    private readonly pool: Pool,
    private readonly workerId: string,
    private readonly pollIntervalMs = 1000,
    private readonly batchSize = 25,
    private readonly circuitBreakerThreshold = 15,
    private readonly allowHttpDestinations = false,
    private readonly allowLoopbackDestinations = false,
    private readonly secretBox: SecretBox = SecretBox.plaintext()
  ) {}

  /**
   * Runs until stop() is called. Resolves only after the in-flight tick has finished and
   * recorded its outcomes, so callers can await it before closing the database pool.
   * Never rejects: a failed tick (e.g. a database blip) is logged and retried after a pause.
   */
  async start(): Promise<void> {
    this.running = true;
    while (this.running) {
      let processed = 0;
      try {
        processed = await this.tick();
      } catch (err) {
        console.error(`[worker ${this.workerId}] tick failed:`, err);
      }
      if (processed === 0 && this.running) {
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
          SELECT d.id, d.state AS prior_state
          FROM event_deliveries d
          JOIN destinations dest ON dest.id = d.destination_id
          WHERE (
              (d.state IN ('QUEUED', 'RETRY_SCHEDULED', 'REPLAY_QUEUED') AND d.next_attempt_at <= now())
              -- A worker claimed this row but died (or was shut down) before recording an
              -- outcome. Its lock has expired, so pick it up again (at-least-once delivery).
              OR (d.state = 'DELIVERING' AND d.locked_until < now())
            )
            AND (d.locked_until IS NULL OR d.locked_until < now())
            AND dest.status = 'ACTIVE'
          ORDER BY d.next_attempt_at ASC, d.id ASC
          LIMIT $1
          FOR UPDATE OF d SKIP LOCKED
        ),
        claimed AS (
          UPDATE event_deliveries d
          SET state = 'DELIVERING',
              locked_until = now() + make_interval(secs => $3),
              locked_by = $2,
              updated_at = now()
          FROM due
          WHERE d.id = due.id
          RETURNING d.*, due.prior_state
        )
        SELECT
          c.id AS delivery_id,
          c.event_id,
          c.destination_id,
          c.workspace_id,
          c.state,
          c.prior_state,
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
          -- replay_batch_id is cleared once the batch has counted this delivery, so a set value
          -- on a reclaimed DELIVERING row means the batch attempt never finished.
          CASE WHEN c.prior_state IN ('REPLAY_QUEUED', 'DELIVERING') THEN c.replay_batch_id END
            AS active_replay_batch_id
        FROM claimed c
        JOIN webhook_events e ON e.id = c.event_id
        JOIN destinations dest ON dest.id = c.destination_id
        `,
        [this.batchSize, this.workerId, CLAIM_LOCK_SECONDS]
      );
      rows = res.rows;
      await client.query("COMMIT");
    } catch (err) {
      await client.query("ROLLBACK");
      throw err;
    } finally {
      client.release();
    }

    const results = await Promise.allSettled(rows.map((row) => this.processDelivery(row)));
    results.forEach((result, i) => {
      if (result.status === "rejected") {
        // The row stays DELIVERING and is reclaimed once its lock expires.
        console.error(
          `[worker ${this.workerId}] failed to record outcome for delivery ${rows[i].delivery_id}:`,
          result.reason
        );
      }
    });
    return rows.length;
  }

  private async processDelivery(row: ClaimedDeliveryRow): Promise<void> {
    const nextAttemptNumber = row.attempt_count + 1;
    const triggerType = row.active_replay_batch_id
      ? "BATCH_REPLAY"
      : row.prior_state === "REPLAY_QUEUED"
        ? "MANUAL_REPLAY"
        : row.attempt_count === 0
        ? "INITIAL"
        : "AUTO_RETRY";

    const attemptId = crypto.randomUUID();
    const startedAt = new Date();
    const startMs = Date.now();
    let httpStatus: number | null = null;
    let responseSnippet: string | null = null;
    let errorMessage: string | null = null;
    let succeeded = false;
    let forceDeadLetter = false;

    try {
      const headers = buildOutboundHeaders({
        hmacSecret: this.secretBox.open(row.hmac_secret, "destinations.hmac_secret"),
        rawBody: row.raw_body,
        attemptId,
        eventId: row.event_id,
        providerEventId: row.provider_event_id,
        eventType: row.event_type,
        triggerType,
        replayBatchId: row.active_replay_batch_id,
      });

      // Checks protocol, credentials and literal IPs. Hostnames are checked by guardedPost at
      // connect time, against the exact addresses it connects to (no DNS-rebinding window).
      const safeUrl = await assertSafeDestinationUrl(row.target_url, {
        allowHttp: this.allowHttpDestinations,
        allowLoopback: this.allowLoopbackDestinations,
        resolveHostnames: false,
      });

      const response = await guardedPost(safeUrl, {
        headers,
        body: row.raw_body,
        timeoutMs: row.timeout_ms,
        allowLoopback: this.allowLoopbackDestinations,
        maxResponseBytes: 2048,
      });

      httpStatus = response.status;
      responseSnippet = response.bodySnippet;
      succeeded = response.status >= 200 && response.status < 300;
      if (!succeeded) {
        errorMessage = `HTTP ${response.status}`;
      }
    } catch (err) {
      if (err instanceof DestinationUrlError && err.code === "BLOCKED_DESTINATION_HOST") {
        forceDeadLetter = true;
        errorMessage = `SSRF_BLOCKED: ${err.message}`;
      } else if (err instanceof SecretDecryptionError) {
        // Retrying can't help until the key is fixed; dead-letter so it can be replayed then.
        forceDeadLetter = true;
        errorMessage = `SECRET_DECRYPT_FAILED: ${err.message}`;
      } else {
        errorMessage = err instanceof Error ? err.message : "Unknown delivery error";
      }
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

        // Increment in SQL, not from the claimed snapshot: deliveries to one destination are
        // processed in parallel, and snapshot+1 would make every one of them write the same value.
        // Only an ACTIVE destination trips; a PAUSED one stays paused.
        await client.query(
          `
          UPDATE destinations
          SET consecutive_fails = consecutive_fails + 1,
              status = CASE
                WHEN status = 'ACTIVE' AND consecutive_fails + 1 >= $2 THEN 'CIRCUIT_OPEN'
                ELSE status
              END,
              circuit_open_until = CASE
                WHEN status = 'ACTIVE' AND consecutive_fails + 1 >= $2 THEN now() + interval '5 minutes'
                ELSE circuit_open_until
              END
          WHERE id = $1
          `,
          [row.destination_id, this.circuitBreakerThreshold]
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
        // Counted once; a later retry or reclaim of this row must not count it again.
        await client.query(`UPDATE event_deliveries SET replay_batch_id = NULL WHERE id = $1`, [
          row.delivery_id,
        ]);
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
