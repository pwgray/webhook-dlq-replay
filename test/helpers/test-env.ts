import crypto from "node:crypto";
import fs from "node:fs";
import http, { type IncomingMessage, type ServerResponse } from "node:http";
import path from "node:path";
import { Pool } from "pg";

export interface RecordedRequest {
  method: string;
  url: string;
  headers: Record<string, string | string[] | undefined>;
  rawBody: string;
  receivedAtMs: number;
}

/**
 * Local HTTP receiver on an ephemeral port. Records every request and returns
 * scripted status codes so tests can drive success, transient and permanent failures.
 */
export class MockWebhookReceiver {
  private server: http.Server | null = null;
  public readonly requests: RecordedRequest[] = [];
  private responseQueue: Array<{ status: number; body: string; delayMs: number }> = [];
  private defaultResponse = { status: 200, body: '{"ok":true}', delayMs: 0 };

  setDefaultResponse(status: number, body = '{"ok":true}', delayMs = 0): void {
    this.defaultResponse = { status, body, delayMs };
  }

  enqueueResponses(...responses: Array<{ status: number; body?: string; delayMs?: number }>): void {
    for (const r of responses) {
      this.responseQueue.push({ status: r.status, body: r.body ?? "", delayMs: r.delayMs ?? 0 });
    }
  }

  reset(): void {
    this.requests.length = 0;
    this.responseQueue.length = 0;
    this.defaultResponse = { status: 200, body: '{"ok":true}', delayMs: 0 };
  }

  /** Resolves once at least `count` requests have arrived. */
  async waitForRequests(count: number, timeoutMs = 5000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (this.requests.length < count) {
      if (Date.now() > deadline) throw new Error(`Timed out waiting for ${count} request(s)`);
      await new Promise((r) => setTimeout(r, 10));
    }
  }

  async start(): Promise<string> {
    this.server = http.createServer((req: IncomingMessage, res: ServerResponse) => {
      const chunks: Buffer[] = [];
      req.on("data", (chunk: Buffer) => chunks.push(chunk));
      req.on("end", () => {
        this.requests.push({
          method: req.method ?? "POST",
          url: req.url ?? "/",
          headers: req.headers,
          rawBody: Buffer.concat(chunks).toString("utf8"),
          receivedAtMs: Date.now(),
        });

        const next = this.responseQueue.shift() ?? this.defaultResponse;
        setTimeout(() => {
          res.writeHead(next.status, { "Content-Type": "application/json" });
          res.end(next.body);
        }, next.delayMs);
      });
    });

    await new Promise<void>((resolve) => {
      this.server!.listen(0, "127.0.0.1", () => resolve());
    });

    const addr = this.server.address();
    if (!addr || typeof addr === "string") {
      throw new Error("Failed to bind mock receiver");
    }
    return `http://127.0.0.1:${addr.port}`;
  }

  async stop(): Promise<void> {
    if (!this.server) return;
    const server = this.server;
    this.server = null;
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) => {
      server.close((err) => (err ? reject(err) : resolve()));
    });
  }
}

/** Verifies the `t=<ts>,v1=<hex>` X-Webhook-Signature-256 header the worker sends. */
export function verifyOutboundHmac(
  secret: string,
  rawBody: string,
  sigHeader: string | string[] | undefined
): boolean {
  if (typeof sigHeader !== "string") return false;
  const parts = Object.fromEntries(
    sigHeader.split(",").map((kv) => {
      const [k, v] = kv.split("=");
      return [k?.trim(), v?.trim()];
    })
  );
  if (!parts.t || !parts.v1) return false;

  const expected = Buffer.from(
    crypto.createHmac("sha256", secret).update(`${parts.t}.${rawBody}`, "utf8").digest("hex"),
    "hex"
  );
  const actual = Buffer.from(parts.v1, "hex");
  return expected.length === actual.length && crypto.timingSafeEqual(expected, actual);
}

export async function applySchemaAndReset(pool: Pool): Promise<void> {
  const schemaPath = path.resolve(__dirname, "../../sql/schema.sql");
  await pool.query(fs.readFileSync(schemaPath, "utf8"));
  await pool.query(`
    TRUNCATE TABLE
      delivery_attempts,
      event_deliveries,
      replay_batches,
      webhook_events,
      destinations,
      ingest_sources,
      workspace_api_keys,
      workspaces,
      alert_cooldowns
    RESTART IDENTITY CASCADE
  `);
}

export async function seedWorkspaceFixture(
  pool: Pool,
  options: {
    targetUrl: string;
    hmacSecret?: string;
    maxRetries?: number;
    backoffBaseSec?: number;
  }
): Promise<{
  workspaceId: string;
  sourceId: string;
  destinationId: string;
  hmacSecret: string;
}> {
  const hmacSecret = options.hmacSecret ?? "whsec_test_secret_1234567890abcdef";
  const wsRes = await pool.query<{ id: string }>(
    `INSERT INTO workspaces (name, retention_days) VALUES ('Integration Test WS', 14) RETURNING id::text`
  );
  const workspaceId = wsRes.rows[0].id;

  const srcRes = await pool.query<{ id: string }>(
    `
    INSERT INTO ingest_sources (workspace_id, slug, provider, signing_secret)
    VALUES ($1, 'stripe-prod', 'stripe', 'whsec_ingest_secret_1234567890')
    RETURNING id::text
    `,
    [workspaceId]
  );
  const sourceId = srcRes.rows[0].id;

  const destRes = await pool.query<{ id: string }>(
    `
    INSERT INTO destinations (
      workspace_id, ingest_source_id, target_url, hmac_secret,
      timeout_ms, max_retries, backoff_base_sec, status
    )
    VALUES ($1, $2, $3, $4, 2000, $5, $6, 'ACTIVE')
    RETURNING id::text
    `,
    [
      workspaceId,
      sourceId,
      options.targetUrl,
      hmacSecret,
      options.maxRetries ?? 2,
      options.backoffBaseSec ?? 1,
    ]
  );

  return { workspaceId, sourceId, destinationId: destRes.rows[0].id, hmacSecret };
}

export async function insertQueuedEvent(
  pool: Pool,
  input: {
    workspaceId: string;
    sourceId: string;
    destinationId: string;
    providerEventId: string;
    eventType: string;
    payload: Record<string, unknown>;
    state?: "QUEUED" | "DEAD_LETTERED";
    lastHttpStatus?: number | null;
    lastError?: string | null;
  }
): Promise<{ eventId: string; deliveryId: string }> {
  const rawBody = JSON.stringify(input.payload);
  const sha = crypto.createHash("sha256").update(rawBody).digest("hex");

  const evRes = await pool.query<{ id: string }>(
    `
    INSERT INTO webhook_events (
      workspace_id, ingest_source_id, provider_event_id, event_type,
      request_headers, raw_body, payload_json, content_sha256
    )
    VALUES ($1, $2, $3, $4, '{"content-type":"application/json"}'::jsonb, $5, $6::jsonb, $7)
    RETURNING id::text
    `,
    [input.workspaceId, input.sourceId, input.providerEventId, input.eventType, rawBody, rawBody, sha]
  );
  const eventId = evRes.rows[0].id;

  const state = input.state ?? "QUEUED";
  const delRes = await pool.query<{ id: string }>(
    `
    INSERT INTO event_deliveries (
      event_id, destination_id, workspace_id, state,
      last_http_status, last_error, next_attempt_at, dead_lettered_at
    )
    VALUES (
      $1, $2, $3, $4::text,
      $5, $6, now(),
      CASE WHEN $4::text = 'DEAD_LETTERED' THEN now() ELSE NULL END
    )
    RETURNING id::text
    `,
    [
      eventId,
      input.destinationId,
      input.workspaceId,
      state,
      input.lastHttpStatus ?? null,
      input.lastError ?? null,
    ]
  );

  return { eventId, deliveryId: delRes.rows[0].id };
}

export async function getDelivery(
  pool: Pool,
  deliveryId: string
): Promise<{ state: string; attempt_count: number; last_http_status: number | null; last_error: string | null }> {
  const res = await pool.query(
    `SELECT state, attempt_count, last_http_status, last_error FROM event_deliveries WHERE id = $1`,
    [deliveryId]
  );
  return res.rows[0];
}
