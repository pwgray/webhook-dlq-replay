import crypto from "node:crypto";
import type { IncomingHttpHeaders } from "node:http";
import { Pool } from "pg";
import {
  extractEventMetadata,
  sanitizeHeaders,
  verifyWebhookSignature,
} from "./ingest-verify";

export interface IngestOutcome {
  status: "accepted" | "duplicate" | "not_found" | "invalid_signature";
  eventId?: string;
  queuedCount?: number;
  deadLetteredCount?: number;
}

interface SourceRow {
  id: string;
  workspace_id: string;
  provider: string | null;
  signing_secret: string;
}

export class IngestService {
  constructor(private readonly pool: Pool) {}

  async handleIngest(
    sourceSlug: string,
    rawBody: Buffer,
    headers: IncomingHttpHeaders
  ): Promise<IngestOutcome> {
    const sourceRes = await this.pool.query<SourceRow>(
      `
      SELECT id, workspace_id, provider, signing_secret
      FROM ingest_sources
      WHERE slug = $1 AND active = TRUE
      LIMIT 1
      `,
      [sourceSlug]
    );

    const source = sourceRes.rows[0];
    if (!source) {
      return { status: "not_found" };
    }

    const isValid = verifyWebhookSignature(
      source.provider,
      source.signing_secret,
      rawBody,
      headers
    );
    if (!isValid) {
      return { status: "invalid_signature" };
    }

    const rawText = rawBody.toString("utf8");
    const contentSha256 = crypto.createHash("sha256").update(rawBody).digest("hex");

    let parsedJson: Record<string, unknown> | null = null;
    try {
      const candidate = JSON.parse(rawText);
      if (candidate && typeof candidate === "object" && !Array.isArray(candidate)) {
        parsedJson = candidate as Record<string, unknown>;
      }
    } catch {
      // Preserve malformed payloads verbatim in raw_body
    }

    const { providerEventId, eventType } = extractEventMetadata(
      source.provider,
      headers,
      parsedJson
    );
    const storedHeaders = sanitizeHeaders(headers);

    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");

      const insertEventRes = await client.query<{ id: string }>(
        `
        INSERT INTO webhook_events (
          workspace_id, ingest_source_id, provider_event_id, event_type,
          request_headers, raw_body, payload_json, content_sha256
        )
        VALUES ($1, $2, $3, $4, $5::jsonb, $6, $7::jsonb, $8)
        ON CONFLICT (ingest_source_id, provider_event_id) DO NOTHING
        RETURNING id
        `,
        [
          source.workspace_id,
          source.id,
          providerEventId,
          eventType,
          JSON.stringify(storedHeaders),
          rawText,
          parsedJson ? JSON.stringify(parsedJson) : null,
          contentSha256,
        ]
      );

      if (insertEventRes.rowCount === 0 && providerEventId) {
        const existingRes = await client.query<{ id: string }>(
          `
          SELECT id
          FROM webhook_events
          WHERE ingest_source_id = $1 AND provider_event_id = $2
          LIMIT 1
          `,
          [source.id, providerEventId]
        );
        await client.query("COMMIT");
        return {
          status: "duplicate",
          eventId: existingRes.rows[0]?.id,
        };
      }

      const eventId = insertEventRes.rows[0].id;

      const deliveriesRes = await client.query<{ state: string }>(
        `
        INSERT INTO event_deliveries (
          event_id, destination_id, workspace_id, state,
          last_error, next_attempt_at, dead_lettered_at
        )
        SELECT
          $1,
          d.id,
          $2,
          CASE WHEN d.status = 'ACTIVE' THEN 'QUEUED' ELSE 'DEAD_LETTERED' END,
          CASE WHEN d.status = 'ACTIVE' THEN NULL ELSE 'Destination ' || lower(d.status) || ' at ingest' END,
          now(),
          CASE WHEN d.status = 'ACTIVE' THEN NULL ELSE now() END
        FROM destinations d
        WHERE d.ingest_source_id = $3
        ON CONFLICT (event_id, destination_id) DO NOTHING
        RETURNING state
        `,
        [eventId, source.workspace_id, source.id]
      );

      await client.query("COMMIT");

      let queuedCount = 0;
      let deadLetteredCount = 0;
      for (const row of deliveriesRes.rows) {
        if (row.state === "QUEUED") queuedCount++;
        if (row.state === "DEAD_LETTERED") deadLetteredCount++;
      }

      return {
        status: "accepted",
        eventId,
        queuedCount,
        deadLetteredCount,
      };
    } catch (err) {
      await client.query("ROLLBACK");
      throw err;
    } finally {
      client.release();
    }
  }
}
