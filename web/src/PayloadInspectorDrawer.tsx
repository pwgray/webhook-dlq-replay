import React, { useEffect, useState } from "react";
import type { EventDetailResponse } from "./useDlqApi";

interface PayloadInspectorDrawerProps {
  eventId: string | null;
  /** The delivery (row) the user clicked. Detail, attempts and Replay all apply to this one. */
  deliveryId: string | null;
  loadDetail: (eventId: string, deliveryId: string) => Promise<EventDetailResponse>;
  onClose: () => void;
  onReplayDelivery: (deliveryId: string) => Promise<void>;
}

export const PayloadInspectorDrawer: React.FC<PayloadInspectorDrawerProps> = ({
  eventId,
  deliveryId,
  loadDetail,
  onClose,
  onReplayDelivery,
}) => {
  const [detail, setDetail] = useState<EventDetailResponse | null>(null);
  const [activeTab, setActiveTab] = useState<"payload" | "headers" | "attempts">("payload");
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [replaying, setReplaying] = useState(false);

  useEffect(() => {
    if (!eventId || !deliveryId) {
      setDetail(null);
      return;
    }
    let cancelled = false;
    setLoading(true);
    setError(null);

    loadDetail(eventId, deliveryId)
      .then((data) => {
        if (!cancelled) setDetail(data);
      })
      .catch((err) => {
        if (!cancelled) {
          setError(err instanceof Error ? err.message : "Failed to load event");
        }
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });

    return () => {
      cancelled = true;
    };
  }, [eventId, deliveryId, loadDetail]);

  if (!eventId) return null;

  const formattedPayload = detail?.payloadJson
    ? JSON.stringify(detail.payloadJson, null, 2)
    : detail?.rawBody ?? "";

  const handleReplay = async () => {
    if (!detail) return;
    setReplaying(true);
    setError(null);
    try {
      await onReplayDelivery(detail.deliveryId);
      const refreshed = await loadDetail(detail.eventId, detail.deliveryId);
      setDetail(refreshed);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Replay failed");
    } finally {
      setReplaying(false);
    }
  };

  return (
    <aside className="inspector-drawer" aria-label="Webhook Event Inspector">
      <div className="inspector-header">
        <div>
          <h3>{detail?.eventType ?? "Webhook Event"}</h3>
          <p>{detail?.providerEventId ?? `Event #${eventId}`}</p>
        </div>
        <div className="inspector-header-actions">
          {detail && (
            <button
              type="button"
              disabled={replaying}
              onClick={() => void handleReplay()}
            >
              {replaying ? "Replaying..." : "Replay Event"}
            </button>
          )}
          <button type="button" onClick={onClose} aria-label="Close inspector">
            Close
          </button>
        </div>
      </div>

      <div className="inspector-tabs" role="tablist">
        <button
          type="button"
          role="tab"
          aria-selected={activeTab === "payload"}
          onClick={() => setActiveTab("payload")}
        >
          Payload
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={activeTab === "headers"}
          onClick={() => setActiveTab("headers")}
        >
          Headers
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={activeTab === "attempts"}
          onClick={() => setActiveTab("attempts")}
        >
          Attempts ({detail?.attempts.length ?? 0})
        </button>
      </div>

      <div className="inspector-body">
        {loading && <p>Loading event details...</p>}
        {error && <div role="alert" className="dlq-error">{error}</div>}

        {!loading && detail && activeTab === "payload" && (
          <pre className="code-block">
            <code>{formattedPayload}</code>
          </pre>
        )}

        {!loading && detail && activeTab === "headers" && (
          <pre className="code-block">
            <code>{JSON.stringify(detail.requestHeaders, null, 2)}</code>
          </pre>
        )}

        {!loading && detail && activeTab === "attempts" && (
          <ul className="attempt-list">
            {detail.attempts.map((att) => (
              <li key={att.id} className={att.succeeded ? "attempt-ok" : "attempt-fail"}>
                <div className="attempt-meta">
                  <strong>Attempt #{att.attemptNumber}</strong> ({att.triggerType}) •{" "}
                  <span>{att.httpStatus ? `HTTP ${att.httpStatus}` : "Network Error"}</span> •{" "}
                  <span>{att.durationMs ?? 0} ms</span>
                </div>
                {att.errorMessage && <div className="attempt-error">{att.errorMessage}</div>}
                {att.responseSnippet && (
                  <pre className="code-block-sm">
                    <code>{att.responseSnippet}</code>
                  </pre>
                )}
              </li>
            ))}
          </ul>
        )}
      </div>
    </aside>
  );
};
