import { Pool } from "pg";
import { eventTypeContainsPattern, eventTypeContainsSql } from "./filters";

export interface BatchReplayRequest {
  workspaceId: string;
  destinationId?: string;
  deliveryIds?: string[];
  eventType?: string;
  lastHttpStatus?: number;
  deadLetteredAfter?: string;
  deadLetteredBefore?: string;
  limit?: number;
  paceDelayMs?: number;
}

export interface BatchReplayResult {
  batchId: string;
  requestedCount: number;
  paceDelayMs: number;
}

export type ReplayBatchLifecycleState = "QUEUED" | "RUNNING" | "COMPLETED";

export interface ReplayBatchStatusDto {
  batchId: string;
  destinationId: string | null;
  status: ReplayBatchLifecycleState;
  requestedCount: number;
  completedCount: number;
  succeededCount: number;
  failedCount: number;
  pendingCount: number;
  createdAt: string;
}

export class ReplayService {
  constructor(private readonly pool: Pool) {}

  async replaySingle(workspaceId: string, deliveryId: string): Promise<{
    deliveryId: string;
    state: "REPLAY_QUEUED";
    nextAttemptAt: string;
  } | null> {
    const res = await this.pool.query<{
      id: string;
      next_attempt_at: Date;
    }>(
      `
      UPDATE event_deliveries
      SET state = 'REPLAY_QUEUED',
          replay_batch_id = NULL,
          next_attempt_at = now(),
          locked_until = NULL,
          locked_by = NULL,
          updated_at = now()
      WHERE id = $1
        AND workspace_id = $2
        AND state IN ('DEAD_LETTERED', 'DISCARDED')
      RETURNING id, next_attempt_at
      `,
      [deliveryId, workspaceId]
    );

    const row = res.rows[0];
    if (!row) return null;

    return {
      deliveryId: row.id,
      state: "REPLAY_QUEUED",
      nextAttemptAt: row.next_attempt_at.toISOString(),
    };
  }

  async replayBatch(input: BatchReplayRequest): Promise<BatchReplayResult> {
    const limit = Math.min(Math.max(input.limit ?? 500, 1), 5000);
    const paceDelayMs = Math.min(Math.max(input.paceDelayMs ?? 50, 0), 5000);

    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");

      const conditions: string[] = [
        "d.workspace_id = $1",
        "d.state = 'DEAD_LETTERED'",
      ];
      const params: unknown[] = [input.workspaceId];
      let idx = 2;

      if (input.destinationId) {
        conditions.push(`d.destination_id = $${idx++}`);
        params.push(input.destinationId);
      }
      if (input.deliveryIds && input.deliveryIds.length > 0) {
        conditions.push(`d.id = ANY($${idx++}::bigint[])`);
        params.push(input.deliveryIds);
      }
      if (input.eventType) {
        conditions.push(eventTypeContainsSql("e.event_type", idx++));
        params.push(eventTypeContainsPattern(input.eventType));
      }
      if (typeof input.lastHttpStatus === "number") {
        conditions.push(`d.last_http_status = $${idx++}`);
        params.push(input.lastHttpStatus);
      }
      if (input.deadLetteredAfter) {
        conditions.push(`d.dead_lettered_at >= $${idx++}::timestamptz`);
        params.push(input.deadLetteredAfter);
      }
      if (input.deadLetteredBefore) {
        conditions.push(`d.dead_lettered_at <= $${idx++}::timestamptz`);
        params.push(input.deadLetteredBefore);
      }

      const limitParamIndex = idx++;
      params.push(limit);

      const paceParamIndex = idx++;
      params.push(paceDelayMs);

      const whereClause = conditions.join(" AND ");

      const batchRes = await client.query<{ id: string }>(
        `
        INSERT INTO replay_batches (workspace_id, destination_id, filter_criteria, requested_count)
        VALUES ($1, $2, $3::jsonb, 0)
        RETURNING id
        `,
        [
          input.workspaceId,
          input.destinationId ?? null,
          JSON.stringify({
            deliveryIds: input.deliveryIds ?? null,
            eventType: input.eventType ?? null,
            lastHttpStatus: input.lastHttpStatus ?? null,
            deadLetteredAfter: input.deadLetteredAfter ?? null,
            deadLetteredBefore: input.deadLetteredBefore ?? null,
            limit,
            paceDelayMs,
          }),
        ]
      );
      const batchId = batchRes.rows[0].id;

      const batchParamIndex = idx++;
      params.push(batchId);

      const updatedRes = await client.query<{ id: string }>(
        `
        WITH locked AS (
          -- Postgres forbids FOR UPDATE alongside window functions, so lock first...
          SELECT d.id, d.dead_lettered_at
          FROM event_deliveries d
          JOIN webhook_events e ON e.id = d.event_id
          WHERE ${whereClause}
          ORDER BY d.dead_lettered_at ASC NULLS LAST, d.id ASC
          LIMIT $${limitParamIndex}
          FOR UPDATE OF d SKIP LOCKED
        ),
        candidates AS (
          -- ...then number the locked rows to compute each one's pacing offset.
          SELECT
            id,
            ROW_NUMBER() OVER (ORDER BY dead_lettered_at ASC NULLS LAST, id ASC) - 1 AS seq_idx
          FROM locked
        )
        UPDATE event_deliveries d
        SET state = 'REPLAY_QUEUED',
            replay_batch_id = $${batchParamIndex},
            next_attempt_at = now() + ((c.seq_idx * $${paceParamIndex}::bigint) * interval '1 millisecond'),
            locked_until = NULL,
            locked_by = NULL,
            updated_at = now()
        FROM candidates c
        WHERE d.id = c.id
        RETURNING d.id
        `,
        params
      );

      const requestedCount = updatedRes.rowCount ?? 0;

      await client.query(
        `
        UPDATE replay_batches
        SET requested_count = $2
        WHERE id = $1
        `,
        [batchId, requestedCount]
      );

      await client.query("COMMIT");

      return {
        batchId,
        requestedCount,
        paceDelayMs,
      };
    } catch (err) {
      await client.query("ROLLBACK");
      throw err;
    } finally {
      client.release();
    }
  }

  async getBatchStatus(
    workspaceId: string,
    batchId: string
  ): Promise<ReplayBatchStatusDto | null> {
    const res = await this.pool.query<{
      id: string;
      destination_id: string | null;
      requested_count: number;
      completed_count: number;
      created_at: Date;
      succeeded_count: string;
      failed_count: string;
      pending_count: string;
    }>(
      `
      WITH latest_batch_attempts AS (
        SELECT DISTINCT ON (da.delivery_id)
          da.delivery_id,
          da.succeeded
        FROM delivery_attempts da
        WHERE da.replay_batch_id = $1
        ORDER BY da.delivery_id, da.attempt_number DESC, da.started_at DESC
      ),
      attempt_summary AS (
        SELECT
          COUNT(*) FILTER (WHERE succeeded IS TRUE)::text AS succeeded_count,
          COUNT(*) FILTER (WHERE succeeded IS FALSE)::text AS failed_count
        FROM latest_batch_attempts
      ),
      pending_summary AS (
        SELECT
          COUNT(*)::text AS pending_count
        FROM event_deliveries d
        WHERE d.workspace_id = $2
          AND d.state = 'REPLAY_QUEUED'
      )
      SELECT
        rb.id,
        rb.destination_id,
        rb.requested_count,
        rb.completed_count,
        rb.created_at,
        COALESCE(a.succeeded_count, '0') AS succeeded_count,
        COALESCE(a.failed_count, '0') AS failed_count,
        COALESCE(p.pending_count, '0') AS pending_count
      FROM replay_batches rb
      CROSS JOIN attempt_summary a
      CROSS JOIN pending_summary p
      WHERE rb.id = $1
        AND rb.workspace_id = $2
      LIMIT 1
      `,
      [batchId, workspaceId]
    );

    const row = res.rows[0];
    if (!row) return null;

    const requestedCount = row.requested_count;
    const completedCount = row.completed_count;
    const succeededCount = Number(row.succeeded_count);
    const failedCount = Number(row.failed_count);
    const pendingCount = Math.max(0, requestedCount - completedCount);

    let status: ReplayBatchLifecycleState = "QUEUED";
    if (requestedCount === 0 || completedCount >= requestedCount) {
      status = "COMPLETED";
    } else if (completedCount > 0 || Number(row.pending_count) < requestedCount) {
      status = "RUNNING";
    }

    return {
      batchId: row.id,
      destinationId: row.destination_id,
      status,
      requestedCount,
      completedCount,
      succeededCount,
      failedCount,
      pendingCount,
      createdAt: row.created_at.toISOString(),
    };
  }
}
