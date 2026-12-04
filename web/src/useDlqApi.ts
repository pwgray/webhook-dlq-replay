import { useCallback, useEffect, useState } from "react";
import { eventDetailPath } from "./dlqUrls";

export type DeliveryState =
  | "QUEUED"
  | "DELIVERING"
  | "DELIVERED"
  | "RETRY_SCHEDULED"
  | "DEAD_LETTERED"
  | "REPLAY_QUEUED"
  | "DISCARDED";

export interface DlqDeliveryItem {
  deliveryId: string;
  eventId: string;
  destinationId: string;
  destinationUrl: string;
  eventType: string | null;
  providerEventId: string | null;
  state: DeliveryState;
  attemptCount: number;
  lastHttpStatus: number | null;
  lastError: string | null;
  deadLetteredAt: string | null;
  receivedAt: string;
}

export interface DeliveryAttemptDetail {
  id: string;
  triggerType: "INITIAL" | "AUTO_RETRY" | "MANUAL_REPLAY" | "BATCH_REPLAY";
  attemptNumber: number;
  startedAt: string;
  durationMs: number | null;
  httpStatus: number | null;
  responseSnippet: string | null;
  errorMessage: string | null;
  succeeded: boolean;
}

export interface EventDetailResponse {
  eventId: string;
  deliveryId: string;
  eventType: string | null;
  providerEventId: string | null;
  receivedAt: string;
  requestHeaders: Record<string, string>;
  rawBody: string;
  payloadJson: Record<string, unknown> | null;
  attempts: DeliveryAttemptDetail[];
}

export interface DlqFilters {
  destinationId?: string;
  eventType?: string;
  lastHttpStatus?: string;
  deadLetteredAfter?: string;
  deadLetteredBefore?: string;
  limit?: number;
}

export interface BatchReplayPayload {
  destinationId?: string;
  deliveryIds?: string[];
  eventType?: string;
  lastHttpStatus?: number;
  deadLetteredAfter?: string;
  deadLetteredBefore?: string;
  limit?: number;
  paceDelayMs?: number;
}

export interface BatchReplayResponse {
  batchId: string;
  requestedCount: number;
  paceDelayMs: number;
}

export interface ReplayBatchStatus {
  batchId: string;
  requestedCount: number;
  completedCount: number;
  createdAt: string;
}

export function createDlqClient(baseUrl: string, apiKey: string) {
  const headers: HeadersInit = {
    "Content-Type": "application/json",
    Authorization: `Bearer ${apiKey}`,
  };

  return {
    async listDlq(filters: DlqFilters): Promise<{ items: DlqDeliveryItem[]; totalEstimate: number }> {
      const params = new URLSearchParams({ state: "DEAD_LETTERED" });
      if (filters.destinationId) params.set("destination_id", filters.destinationId);
      if (filters.eventType) params.set("event_type", filters.eventType);
      if (filters.lastHttpStatus) params.set("last_http_status", filters.lastHttpStatus);
      if (filters.deadLetteredAfter) params.set("dead_lettered_after", filters.deadLetteredAfter);
      if (filters.deadLetteredBefore) params.set("dead_lettered_before", filters.deadLetteredBefore);
      params.set("limit", String(filters.limit ?? 50));

      const res = await fetch(`${baseUrl}/v1/events?${params.toString()}`, { headers });
      if (!res.ok) throw new Error(`Failed to load DLQ events (${res.status})`);
      return res.json();
    },

    async getEventDetail(eventId: string, deliveryId: string): Promise<EventDetailResponse> {
      const res = await fetch(`${baseUrl}${eventDetailPath(eventId, deliveryId)}`, { headers });
      if (!res.ok) throw new Error(`Failed to load event detail (${res.status})`);
      return res.json();
    },

    async replaySingle(deliveryId: string): Promise<{ deliveryId: string; state: string; nextAttemptAt: string }> {
      const res = await fetch(`${baseUrl}/v1/deliveries/${deliveryId}/replay`, {
        method: "POST",
        headers,
      });
      if (!res.ok) throw new Error(`Replay failed (${res.status})`);
      return res.json();
    },

    async replayBatch(payload: BatchReplayPayload): Promise<BatchReplayResponse> {
      const res = await fetch(`${baseUrl}/v1/replays/batch`, {
        method: "POST",
        headers,
        body: JSON.stringify(payload),
      });
      if (!res.ok) throw new Error(`Batch replay failed (${res.status})`);
      return res.json();
    },

    async getBatchStatus(batchId: string): Promise<ReplayBatchStatus> {
      const res = await fetch(`${baseUrl}/v1/replays/${batchId}`, { headers });
      if (!res.ok) throw new Error(`Batch status check failed (${res.status})`);
      return res.json();
    },
  };
}

export function useDlqEvents(
  client: ReturnType<typeof createDlqClient>,
  filters: DlqFilters
) {
  const [items, setItems] = useState<DlqDeliveryItem[]>([]);
  const [totalEstimate, setTotalEstimate] = useState(0);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const data = await client.listDlq(filters);
      setItems(data.items);
      setTotalEstimate(data.totalEstimate);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Unable to load events");
    } finally {
      setLoading(false);
    }
  }, [client, filters]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  return { items, totalEstimate, loading, error, refresh };
}
