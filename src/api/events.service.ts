import { Pool } from "pg";
import { eventTypeContainsPattern, eventTypeContainsSql } from "./filters";

export interface ListEventsQuery {
  workspaceId: string;
  state?: string;
  destinationId?: string;
  eventType?: string;
  lastHttpStatus?: number;
  deadLetteredAfter?: string;
  deadLetteredBefore?: string;
  limit?: number;
}

export interface DlqDeliveryItemDto {
  deliveryId: string;
  eventId: string;
  destinationId: string;
  destinationUrl: string;
  eventType: string | null;
  providerEventId: string | null;
  state: string;
  attemptCount: number;
  lastHttpStatus: number | null;
  lastError: string | null;
  deadLetteredAt: string | null;
  receivedAt: string;
}

export interface EventDetailDto {
  eventId: string;
  deliveryId: string;
  eventType: string | null;
  providerEventId: string | null;
  receivedAt: string;
  requestHeaders: Record<string, string>;
  rawBody: string;
  payloadJson: Record<string, unknown> | null;
  attempts: Array<{
    id: string;
    triggerType: "INITIAL" | "AUTO_RETRY" | "MANUAL_REPLAY" | "BATCH_REPLAY";
    attemptNumber: number;
    startedAt: string;
    durationMs: number | null;
    httpStatus: number | null;
    responseSnippet: string | null;
    errorMessage: string | null;
    succeeded: boolean;
  }>;
}

export class EventsService {
  constructor(private readonly pool: Pool) {}

  async listEvents(query: ListEventsQuery): Promise<{
    items: DlqDeliveryItemDto[];
    totalEstimate: number;
  }> {
    const limit = Math.min(Math.max(query.limit ?? 50, 1), 200);
    const conditions: string[] = ["d.workspace_id = $1"];
    const params: unknown[] = [query.workspaceId];
    let idx = 2;

    if (query.state) {
      conditions.push(`d.state = $${idx++}`);
      params.push(query.state);
    }
    if (query.destinationId) {
      conditions.push(`d.destination_id = $${idx++}`);
      params.push(query.destinationId);
    }
    if (query.eventType) {
      conditions.push(eventTypeContainsSql("e.event_type", idx++));
      params.push(eventTypeContainsPattern(query.eventType));
    }
    if (typeof query.lastHttpStatus === "number") {
      conditions.push(`d.last_http_status = $${idx++}`);
      params.push(query.lastHttpStatus);
    }
    if (query.deadLetteredAfter) {
      conditions.push(`d.dead_lettered_at >= $${idx++}::timestamptz`);
      params.push(query.deadLetteredAfter);
    }
    if (query.deadLetteredBefore) {
      conditions.push(`d.dead_lettered_at <= $${idx++}::timestamptz`);
      params.push(query.deadLetteredBefore);
    }

    const whereClause = conditions.join(" AND ");

    const countRes = await this.pool.query<{ count: string }>(
      `
      SELECT COUNT(*)::text AS count
      FROM event_deliveries d
      JOIN webhook_events e ON e.id = d.event_id
      WHERE ${whereClause}
      `,
      params
    );

    const listParams = [...params, limit];
    const rowsRes = await this.pool.query<{
      delivery_id: string;
      event_id: string;
      destination_id: string;
      target_url: string;
      event_type: string | null;
      provider_event_id: string | null;
      state: string;
      attempt_count: number;
      last_http_status: number | null;
      last_error: string | null;
      dead_lettered_at: Date | null;
      received_at: Date;
    }>(
      `
      SELECT
        d.id AS delivery_id,
        e.id AS event_id,
        d.destination_id,
        dest.target_url,
        e.event_type,
        e.provider_event_id,
        d.state,
        d.attempt_count,
        d.last_http_status,
        d.last_error,
        d.dead_lettered_at,
        e.received_at
      FROM event_deliveries d
      JOIN webhook_events e ON e.id = d.event_id
      JOIN destinations dest ON dest.id = d.destination_id
      WHERE ${whereClause}
      ORDER BY d.dead_lettered_at DESC NULLS LAST, e.received_at DESC
      LIMIT $${idx}
      `,
      listParams
    );

    return {
      totalEstimate: Number(countRes.rows[0]?.count ?? 0),
      items: rowsRes.rows.map((r) => ({
        deliveryId: r.delivery_id,
        eventId: r.event_id,
        destinationId: r.destination_id,
        destinationUrl: r.target_url,
        eventType: r.event_type,
        providerEventId: r.provider_event_id,
        state: r.state,
        attemptCount: r.attempt_count,
        lastHttpStatus: r.last_http_status,
        lastError: r.last_error,
        deadLetteredAt: r.dead_lettered_at ? r.dead_lettered_at.toISOString() : null,
        receivedAt: r.received_at.toISOString(),
      })),
    };
  }

  async getEventDetail(
    workspaceId: string,
    eventId: string,
    deliveryIdFilter?: string
  ): Promise<EventDetailDto | null> {
    const deliveryClause = deliveryIdFilter ? "AND d.id = $3" : "";
    const params: unknown[] = deliveryIdFilter
      ? [eventId, workspaceId, deliveryIdFilter]
      : [eventId, workspaceId];

    const eventRes = await this.pool.query<{
      event_id: string;
      delivery_id: string;
      event_type: string | null;
      provider_event_id: string | null;
      received_at: Date;
      request_headers: Record<string, string>;
      raw_body: string;
      payload_json: Record<string, unknown> | null;
    }>(
      `
      SELECT
        e.id AS event_id,
        d.id AS delivery_id,
        e.event_type,
        e.provider_event_id,
        e.received_at,
        e.request_headers,
        e.raw_body,
        e.payload_json
      FROM webhook_events e
      JOIN event_deliveries d ON d.event_id = e.id
      WHERE e.id = $1
        AND e.workspace_id = $2
        ${deliveryClause}
      ORDER BY d.id ASC
      LIMIT 1
      `,
      params
    );

    const ev = eventRes.rows[0];
    if (!ev) return null;

    const attemptsRes = await this.pool.query<{
      id: string;
      trigger_type: "INITIAL" | "AUTO_RETRY" | "MANUAL_REPLAY" | "BATCH_REPLAY";
      attempt_number: number;
      started_at: Date;
      duration_ms: number | null;
      http_status: number | null;
      response_snippet: string | null;
      error_message: string | null;
      succeeded: boolean;
    }>(
      `
      SELECT
        id,
        trigger_type,
        attempt_number,
        started_at,
        duration_ms,
        http_status,
        response_snippet,
        error_message,
        succeeded
      FROM delivery_attempts
      WHERE delivery_id = $1
      ORDER BY attempt_number ASC, started_at ASC
      `,
      [ev.delivery_id]
    );

    return {
      eventId: ev.event_id,
      deliveryId: ev.delivery_id,
      eventType: ev.event_type,
      providerEventId: ev.provider_event_id,
      receivedAt: ev.received_at.toISOString(),
      requestHeaders: ev.request_headers ?? {},
      rawBody: ev.raw_body,
      payloadJson: ev.payload_json ?? null,
      attempts: attemptsRes.rows.map((a) => ({
        id: a.id,
        triggerType: a.trigger_type,
        attemptNumber: a.attempt_number,
        startedAt: a.started_at.toISOString(),
        durationMs: a.duration_ms,
        httpStatus: a.http_status,
        responseSnippet: a.response_snippet,
        errorMessage: a.error_message,
        succeeded: a.succeeded,
      })),
    };
  }
}
