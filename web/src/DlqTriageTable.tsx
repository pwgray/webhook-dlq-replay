import React, { useCallback, useEffect, useState } from "react";

/** Wait this long after the last keystroke before filtering (one request, not one per key). */
export const FILTER_DEBOUNCE_MS = 300;
import type { DlqDeliveryItem, DlqFilters } from "./useDlqApi";

interface DlqTriageTableProps {
  items: DlqDeliveryItem[];
  totalEstimate: number;
  loading: boolean;
  error: string | null;
  filters: DlqFilters;
  selectedIds: string[];
  onFiltersChange: (next: DlqFilters) => void;
  onToggleSelect: (deliveryId: string) => void;
  onToggleSelectAll: () => void;
  onInspectEvent: (eventId: string, deliveryId: string) => void;
  onReplaySingle: (deliveryId: string) => Promise<void>;
  onOpenBatchModal: (mode: "selected" | "filtered") => void;
}

export const DlqTriageTable: React.FC<DlqTriageTableProps> = ({
  items,
  totalEstimate,
  loading,
  error,
  filters,
  selectedIds,
  onFiltersChange,
  onToggleSelect,
  onToggleSelectAll,
  onInspectEvent,
  onReplaySingle,
  onOpenBatchModal,
}) => {
  const [replayingId, setReplayingId] = useState<string | null>(null);
  // What's in the box. The table only owns this filter, so no syncing back from props.
  const [eventTypeDraft, setEventTypeDraft] = useState(filters.eventType ?? "");

  const commitEventType = useCallback(
    (value: string) => {
      const next = value || undefined;
      if (next !== filters.eventType) onFiltersChange({ ...filters, eventType: next });
    },
    [filters, onFiltersChange]
  );

  useEffect(() => {
    const timer = window.setTimeout(() => commitEventType(eventTypeDraft), FILTER_DEBOUNCE_MS);
    return () => window.clearTimeout(timer);
  }, [eventTypeDraft, commitEventType]);

  const allChecked = items.length > 0 && items.every((i) => selectedIds.includes(i.deliveryId));

  const handleSingleClick = async (deliveryId: string) => {
    setReplayingId(deliveryId);
    try {
      await onReplaySingle(deliveryId);
    } finally {
      setReplayingId(null);
    }
  };

  return (
    <section className="dlq-panel">
      <header className="dlq-toolbar">
        <div className="dlq-filters">
          <input
            type="text"
            placeholder="Filter event type (e.g. invoice.payment_failed)"
            value={eventTypeDraft}
            onChange={(e) => setEventTypeDraft(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") commitEventType(eventTypeDraft);
            }}
          />
          <select
            value={filters.lastHttpStatus ?? ""}
            onChange={(e) =>
              onFiltersChange({ ...filters, lastHttpStatus: e.target.value || undefined })
            }
          >
            <option value="">All HTTP statuses</option>
            <option value="500">500 Internal Server Error</option>
            <option value="502">502 Bad Gateway</option>
            <option value="503">503 Service Unavailable</option>
            <option value="504">504 Gateway Timeout</option>
            <option value="429">429 Too Many Requests</option>
          </select>
        </div>

        <div className="dlq-batch-actions">
          <span className="dlq-count-label">
            {totalEstimate} dead-lettered • {selectedIds.length} selected
          </span>
          {selectedIds.length > 0 && (
            <button type="button" onClick={() => onOpenBatchModal("selected")}>
              Replay Selected ({selectedIds.length})
            </button>
          )}
          <button
            type="button"
            onClick={() => {
              // Apply what's typed now, so the batch matches the box even mid-debounce.
              commitEventType(eventTypeDraft);
              onOpenBatchModal("filtered");
            }}
          >
            Batch Replay Matching Filter
          </button>
        </div>
      </header>

      {error && <div role="alert" className="dlq-error">{error}</div>}

      <div className="dlq-table-wrap">
        <table>
          <thead>
            <tr>
              <th>
                <input
                  type="checkbox"
                  checked={allChecked}
                  onChange={onToggleSelectAll}
                  aria-label="Select all visible dead-lettered events"
                />
              </th>
              <th>Event</th>
              <th>Destination</th>
              <th>Last Status / Error</th>
              <th>Attempts</th>
              <th>Dead-Lettered At</th>
              <th>Actions</th>
            </tr>
          </thead>
          <tbody>
            {loading ? (
              <tr>
                <td colSpan={7}>Loading dead-lettered webhooks...</td>
              </tr>
            ) : items.length === 0 ? (
              <tr>
                <td colSpan={7}>No dead-lettered webhooks match the current filter.</td>
              </tr>
            ) : (
              items.map((item) => {
                const isSelected = selectedIds.includes(item.deliveryId);
                return (
                  <tr key={item.deliveryId} className={isSelected ? "is-selected" : undefined}>
                    <td>
                      <input
                        type="checkbox"
                        checked={isSelected}
                        onChange={() => onToggleSelect(item.deliveryId)}
                        aria-label={`Select delivery ${item.deliveryId}`}
                      />
                    </td>
                    <td>
                      <div className="event-primary">{item.eventType ?? "unknown.event"}</div>
                      <div className="event-sub">{item.providerEventId ?? `evt_${item.eventId}`}</div>
                    </td>
                    <td title={item.destinationUrl}>{item.destinationUrl}</td>
                    <td>
                      <span className="status-badge">
                        {item.lastHttpStatus ? `HTTP ${item.lastHttpStatus}` : "Error"}
                      </span>
                      {/* Skip the text when it just repeats the badge ("HTTP 503"). */}
                      {item.lastError !== `HTTP ${item.lastHttpStatus}` && (
                        <span className="error-snippet">{item.lastError ?? "Timeout / failed"}</span>
                      )}
                    </td>
                    <td>{item.attemptCount}</td>
                    <td>
                      {item.deadLetteredAt
                        ? new Date(item.deadLetteredAt).toLocaleString()
                        : "—"}
                    </td>
                    <td className="row-actions">
                      <button type="button" onClick={() => onInspectEvent(item.eventId, item.deliveryId)}>
                        Inspect
                      </button>
                      <button
                        type="button"
                        disabled={replayingId === item.deliveryId}
                        onClick={() => void handleSingleClick(item.deliveryId)}
                      >
                        {replayingId === item.deliveryId ? "Queuing..." : "Replay"}
                      </button>
                    </td>
                  </tr>
                );
              })
            )}
          </tbody>
        </table>
      </div>
    </section>
  );
};
