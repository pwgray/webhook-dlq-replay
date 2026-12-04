import { Pool } from "pg";

export interface MaintenanceJobOptions {
  pollIntervalMs?: number;
  retentionBatchSize?: number;
  alertWindowMinutes?: number;
  dlqSpikeThreshold?: number;
  alertCooldownMinutes?: number;
}

interface WorkspaceRetentionRow {
  id: string;
  name: string;
  retention_days: number;
}

interface DlqSpikeRow {
  workspace_id: string;
  workspace_name: string;
  destination_id: string;
  target_url: string;
  dead_letter_count: string;
  latest_http_status: number | null;
  latest_error: string | null;
}

export class MaintenanceJob {
  private timer: NodeJS.Timeout | null = null;
  private isTickRunning = false;

  private readonly pollIntervalMs: number;
  private readonly retentionBatchSize: number;
  private readonly alertWindowMinutes: number;
  private readonly dlqSpikeThreshold: number;
  private readonly alertCooldownMs: number;

  constructor(
    private readonly pool: Pool,
    private readonly slackWebhookUrl: string | null,
    options: MaintenanceJobOptions = {}
  ) {
    this.pollIntervalMs = options.pollIntervalMs ?? 60_000;
    this.retentionBatchSize = options.retentionBatchSize ?? 1000;
    this.alertWindowMinutes = options.alertWindowMinutes ?? 5;
    this.dlqSpikeThreshold = options.dlqSpikeThreshold ?? 10;
    this.alertCooldownMs = (options.alertCooldownMinutes ?? 30) * 60_000;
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
      console.error("[maintenance] tick failed:", err);
    }
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  async runTick(): Promise<{ deletedEvents: number; alertsSent: number }> {
    if (this.isTickRunning) {
      return { deletedEvents: 0, alertsSent: 0 };
    }
    this.isTickRunning = true;

    try {
      const deletedEvents = await this.pruneExpiredEvents();
      const alertsSent = await this.checkAndSendDlqSpikeAlerts();
      return { deletedEvents, alertsSent };
    } finally {
      this.isTickRunning = false;
    }
  }

  async pruneExpiredEvents(): Promise<number> {
    const workspacesRes = await this.pool.query<WorkspaceRetentionRow>(
      `
      SELECT id, name, retention_days
      FROM workspaces
      WHERE retention_days > 0
      `
    );

    let totalDeleted = 0;

    for (const ws of workspacesRes.rows) {
      let deletedForWorkspace = 0;

      while (true) {
        const res = await this.pool.query<{ deleted_count: string }>(
          `
          WITH expired AS (
            SELECT id
            FROM webhook_events
            WHERE workspace_id = $1
              AND received_at < now() - ($2::int * interval '1 day')
            ORDER BY received_at ASC, id ASC
            LIMIT $3
          ),
          deleted AS (
            DELETE FROM webhook_events we
            USING expired e
            WHERE we.id = e.id
            RETURNING we.id
          )
          SELECT COUNT(*)::text AS deleted_count FROM deleted
          `,
          [ws.id, ws.retention_days, this.retentionBatchSize]
        );

        const batchDeleted = Number(res.rows[0]?.deleted_count ?? 0);
        deletedForWorkspace += batchDeleted;
        totalDeleted += batchDeleted;

        if (batchDeleted < this.retentionBatchSize) {
          break;
        }
      }

      if (deletedForWorkspace > 0) {
        console.info(
          `[retention] workspace=${ws.id} (${ws.name}) pruned ${deletedForWorkspace} events older than ${ws.retention_days}d`
        );
      }
    }

    return totalDeleted;
  }

  async checkAndSendDlqSpikeAlerts(): Promise<number> {
    const spikesRes = await this.pool.query<DlqSpikeRow>(
      `
      SELECT
        d.workspace_id,
        w.name AS workspace_name,
        d.destination_id,
        dest.target_url,
        COUNT(*)::text AS dead_letter_count,
        (ARRAY_AGG(d.last_http_status ORDER BY d.dead_lettered_at DESC NULLS LAST))[1] AS latest_http_status,
        (ARRAY_AGG(d.last_error ORDER BY d.dead_lettered_at DESC NULLS LAST))[1] AS latest_error
      FROM event_deliveries d
      JOIN workspaces w ON w.id = d.workspace_id
      JOIN destinations dest ON dest.id = d.destination_id
      WHERE d.state = 'DEAD_LETTERED'
        AND d.dead_lettered_at >= now() - ($1::int * interval '1 minute')
      GROUP BY d.workspace_id, w.name, d.destination_id, dest.target_url
      HAVING COUNT(*) >= $2
      `,
      [this.alertWindowMinutes, this.dlqSpikeThreshold]
    );

    let alertsSent = 0;

    for (const row of spikesRes.rows) {
      const alertKey = `dlq-spike:${row.workspace_id}:${row.destination_id}`;
      if (!(await this.claimAlert(alertKey))) {
        continue; // sent recently, by this or another instance
      }

      try {
        await this.postSlackSpikeAlert(row);
      } catch (err) {
        await this.releaseAlert(alertKey); // let the next tick try again
        throw err;
      }
      alertsSent++;
    }

    return alertsSent;
  }

  /**
   * Atomically claims the right to send an alert. The cooldown lives in Postgres rather than
   * in memory, so with several worker instances (or after a restart) each alert goes out once
   * per cooldown instead of once per process.
   */
  private async claimAlert(alertKey: string): Promise<boolean> {
    const res = await this.pool.query(
      `
      INSERT INTO alert_cooldowns (alert_key, last_sent_at)
      VALUES ($1, now())
      ON CONFLICT (alert_key) DO UPDATE
        SET last_sent_at = now()
        WHERE alert_cooldowns.last_sent_at <= now() - make_interval(secs => $2::double precision)
      RETURNING alert_key
      `,
      [alertKey, this.alertCooldownMs / 1000]
    );
    return (res.rowCount ?? 0) > 0;
  }

  private async releaseAlert(alertKey: string): Promise<void> {
    await this.pool
      .query(`UPDATE alert_cooldowns SET last_sent_at = 'epoch' WHERE alert_key = $1`, [alertKey])
      .catch(() => {});
  }

  private async postSlackSpikeAlert(row: DlqSpikeRow): Promise<void> {
    const count = Number(row.dead_letter_count);
    const statusText = row.latest_http_status ? `HTTP ${row.latest_http_status}` : "Network / Timeout";
    const summaryText =
      `DLQ Spike (${count} dead-lettered in ${this.alertWindowMinutes}m) on ${row.target_url} ` +
      `[Workspace: ${row.workspace_name}, Latest: ${statusText}]`;

    if (!this.slackWebhookUrl) {
      console.warn(`[dlq-alert] Slack webhook not configured; ${summaryText}`);
      return;
    }

    const payload = {
      text: summaryText,
      blocks: [
        {
          type: "section",
          text: {
            type: "mrkdwn",
            text:
              `*Webhook Dead-Letter Spike Detected*\n` +
              `*Workspace:* ${row.workspace_name} (\`${row.workspace_id}\`)\n` +
              `*Destination:* \`${row.target_url}\` (\`#${row.destination_id}\`)\n` +
              `*Dead-Lettered:* *${count}* events in the last *${this.alertWindowMinutes} minutes*\n` +
              `*Latest Failure:* \`${statusText}\` — ${row.latest_error ?? "Delivery failed"}`,
          },
        },
      ],
    };

    const res = await fetch(this.slackWebhookUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });

    if (!res.ok) {
      const body = await res.text().catch(() => "");
      throw new Error(`Slack webhook failed (${res.status}): ${body.slice(0, 200)}`);
    }
  }
}
