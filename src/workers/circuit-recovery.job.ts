import { Pool, PoolClient } from "pg";

/** last_error written by older versions when ingest dead-lettered for a non-ACTIVE destination. */
export const LEGACY_INGEST_DEAD_LETTER_PATTERN = "Destination % at ingest";

export interface CircuitRecoveryOptions {
  pollIntervalMs?: number;
  requeueCircuitDeadLetters?: boolean;
  maxRequeuePerRecovery?: number;
}

export class CircuitBreakerRecoveryJob {
  private timer: NodeJS.Timeout | null = null;
  private isTickRunning = false;
  private readonly pollIntervalMs: number;
  private readonly requeueCircuitDeadLetters: boolean;
  private readonly maxRequeuePerRecovery: number;

  constructor(
    private readonly pool: Pool,
    options: CircuitRecoveryOptions = {}
  ) {
    this.pollIntervalMs = options.pollIntervalMs ?? 15000;
    this.requeueCircuitDeadLetters = options.requeueCircuitDeadLetters ?? true;
    this.maxRequeuePerRecovery = options.maxRequeuePerRecovery ?? 250;
  }

  start(): void {
    if (this.timer) return;
    void this.safeTick();
    this.timer = setInterval(() => {
      void this.safeTick();
    }, this.pollIntervalMs);
  }

  /**
   * Runs one tick from the timer. Errors are logged, never rethrown: an unhandled rejection
   * here (Slack down, a database blip) would crash the whole process on Node 15+.
   */
  private async safeTick(): Promise<void> {
    try {
      await this.runTick();
    } catch (err) {
      console.error("[circuit-recovery] tick failed:", err);
    }
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  async runTick(): Promise<number> {
    if (this.isTickRunning) return 0;
    this.isTickRunning = true;

    let client: PoolClient | null = null;
    try {
      // Connecting inside the try ensures isTickRunning is reset if the pool is unavailable;
      // otherwise one failed connect would stop this job for the life of the process.
      client = await this.pool.connect();
      await client.query("BEGIN");

      const recoveredRes = await client.query<{
        id: string;
        workspace_id: string;
        target_url: string;
      }>(
        `
        WITH expired_circuits AS (
          SELECT id
          FROM destinations
          WHERE status = 'CIRCUIT_OPEN'
            AND circuit_open_until IS NOT NULL
            AND circuit_open_until <= now()
          FOR UPDATE SKIP LOCKED
        )
        UPDATE destinations d
        SET status = 'ACTIVE',
            consecutive_fails = 0,
            circuit_open_until = NULL
        FROM expired_circuits ec
        WHERE d.id = ec.id
        RETURNING d.id, d.workspace_id, d.target_url
        `
      );

      const recovered = recoveredRes.rows;
      await client.query("COMMIT");

      if (this.requeueCircuitDeadLetters) {
        await this.requeueLegacyIngestDeadLetters(client);
      }

      return recovered.length;
    } catch (err) {
      await client?.query("ROLLBACK").catch(() => {}); // no-op if nothing is open
      throw err;
    } finally {
      client?.release();
      this.isTickRunning = false;
    }
  }

  /**
   * Older versions dead-lettered deliveries at ingest when a destination was paused or its
   * circuit was open ("Destination <status> at ingest"), and only requeued 250 of them once,
   * in no particular order, when the circuit closed. The rest were stranded.
   *
   * Every tick, requeue up to maxRequeuePerRecovery of those rows for ACTIVE destinations,
   * oldest first and paced per destination, so any backlog drains over successive ticks.
   */
  async requeueLegacyIngestDeadLetters(client: PoolClient): Promise<number> {
    const res = await client.query(
      `
      WITH locked AS (
        SELECT d.id, d.destination_id, d.dead_lettered_at
        FROM event_deliveries d
        JOIN destinations dest ON dest.id = d.destination_id
        WHERE dest.status = 'ACTIVE'
          AND d.state = 'DEAD_LETTERED'
          AND d.last_error LIKE $2
        ORDER BY d.dead_lettered_at ASC NULLS LAST, d.id ASC
        LIMIT $1
        FOR UPDATE OF d SKIP LOCKED
      ),
      paced AS (
        SELECT id,
               ROW_NUMBER() OVER (
                 PARTITION BY destination_id ORDER BY dead_lettered_at ASC NULLS LAST, id ASC
               ) - 1 AS seq_idx
        FROM locked
      )
      UPDATE event_deliveries ed
      SET state = 'REPLAY_QUEUED',
          replay_batch_id = NULL,
          next_attempt_at = now() + ((p.seq_idx * 100::bigint) * interval '1 millisecond'),
          locked_until = NULL,
          locked_by = NULL,
          updated_at = now()
      FROM paced p
      WHERE ed.id = p.id
      `,
      [this.maxRequeuePerRecovery, LEGACY_INGEST_DEAD_LETTER_PATTERN]
    );
    return res.rowCount ?? 0;
  }
}
