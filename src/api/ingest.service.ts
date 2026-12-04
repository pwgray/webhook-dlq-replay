import crypto from "node:crypto";
import type { IncomingHttpHeaders } from "node:http";
import { Pool } from "pg";
import { SecretBox } from "../security/secret-box";
import {
  extractEventMetadata,
  sanitizeHeaders,
  verifyWebhookSignature,
} from "./ingest-verify";

export interface IngestOutcome {
  status: "accepted" | "duplicate" | "not_found" | "invalid_signature";
  eventId?: string;
  queuedCount?: number;
  /** Queued for a paused or circuit-open destination; delivered once it is ACTIVE again. */
  heldCount?: number;
}

interface SourceRow {
  id: string;
  workspace_id: string;
  provider: string | null;
  signing_secret: string;
  allow_untimestamped_signatures: boolean;
}

export class IngestService {
  constructor(
    private readonly pool: Pool,
    private readonly secretBox: SecretBox = SecretBox.plaintext()
  ) {}

  async handleIngest(
    sourceSlug: string,
    rawBody: Buffer,
    headers: IncomingHttpHeaders
  ): Promise<IngestOutcome> {
    const sourceRes = await this.pool.query<SourceRow>(
      `
      SELECT id, workspace_id, provider, signing_secret, allow_untimestamped_signatures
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
      this.secretBox.open(source.signing_secret, "ingest_sources.signing_secret"),
      rawBody,
      headers,
      { allowUntimestampedCustom: source.allow_untimestamped_signatures }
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

      // Every destination gets a QUEUED delivery, whatever its status. The worker only claims
      // deliveries for ACTIVE destinations, so for a paused or circuit-open destination these
      // wait and go out once it is active again. (Dead-lettering them here used to strand them.)
      const deliveriesRes = await client.query<{ held: boolean }>(
        `
        WITH inserted AS (
          INSERT INTO event_deliveries (event_id, destination_id, workspace_id, state, next_attempt_at)
          SELECT $1, d.id, $2, 'QUEUED', now()
          FROM destinations d
          WHERE d.ingest_source_id = $3
          ON CONFLICT (event_id, destination_id) DO NOTHING
          RETURNING destination_id
        )
        SELECT dest.status <> 'ACTIVE' AS held
        FROM inserted i
        JOIN destinations dest ON dest.id = i.destination_id
        `,
        [eventId, source.workspace_id, source.id]
      );

      await client.query("COMMIT");

      const heldCount = deliveriesRes.rows.filter((r) => r.held).length;
      return {
        status: "accepted",
        eventId,
        queuedCount: deliveriesRes.rows.length - heldCount,
        heldCount,
      };
    } catch (err) {
      await client.query("ROLLBACK");
      throw err;
    } finally {
      client.release();
    }
  }
}
