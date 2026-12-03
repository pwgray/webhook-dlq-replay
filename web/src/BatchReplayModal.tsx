import React, { useEffect, useState } from "react";
import type {
  BatchReplayPayload,
  BatchReplayResponse,
  DlqFilters,
  ReplayBatchStatus,
} from "./useDlqApi";

interface BatchReplayModalProps {
  isOpen: boolean;
  mode: "selected" | "filtered";
  selectedIds: string[];
  filters: DlqFilters;
  onClose: () => void;
  onSubmitBatch: (payload: BatchReplayPayload) => Promise<BatchReplayResponse>;
  onPollBatch: (batchId: string) => Promise<ReplayBatchStatus>;
  onBatchComplete: () => Promise<void>;
}

export const BatchReplayModal: React.FC<BatchReplayModalProps> = ({
  isOpen,
  mode,
  selectedIds,
  filters,
  onClose,
  onSubmitBatch,
  onPollBatch,
  onBatchComplete,
}) => {
  const [limit, setLimit] = useState<number>(mode === "selected" ? selectedIds.length || 50 : 250);
  const [paceDelayMs, setPaceDelayMs] = useState<number>(50);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [batchStatus, setBatchStatus] = useState<ReplayBatchStatus | null>(null);

  useEffect(() => {
    setBatchStatus(null);
    setError(null);
    if (mode === "selected" && selectedIds.length > 0) {
      setLimit(selectedIds.length);
    }
  }, [isOpen, mode, selectedIds.length]);

  useEffect(() => {
    if (!batchStatus) return;
    if (batchStatus.completedCount >= batchStatus.requestedCount && batchStatus.requestedCount > 0) {
      void onBatchComplete();
      return;
    }

    const timer = window.setInterval(() => {
      void onPollBatch(batchStatus.batchId).then((next) => {
        setBatchStatus(next);
      });
    }, 1500);

    return () => window.clearInterval(timer);
  }, [batchStatus, onPollBatch, onBatchComplete]);

  if (!isOpen) return null;

  const handleConfirm = async (e: React.FormEvent) => {
    e.preventDefault();
    setSubmitting(true);
    setError(null);

    try {
      const payload: BatchReplayPayload =
        mode === "selected"
          ? { deliveryIds: selectedIds, limit, paceDelayMs }
          : {
              destinationId: filters.destinationId,
              eventType: filters.eventType,
              lastHttpStatus: filters.lastHttpStatus ? Number(filters.lastHttpStatus) : undefined,
              deadLetteredAfter: filters.deadLetteredAfter,
              deadLetteredBefore: filters.deadLetteredBefore,
              limit,
              paceDelayMs,
            };

      const created = await onSubmitBatch(payload);
      setBatchStatus({
        batchId: created.batchId,
        requestedCount: created.requestedCount,
        completedCount: 0,
        createdAt: new Date().toISOString(),
      });
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to start batch replay");
    } finally {
      setSubmitting(false);
    }
  };

  const progressPct =
    batchStatus && batchStatus.requestedCount > 0
      ? Math.min(100, Math.round((batchStatus.completedCount / batchStatus.requestedCount) * 100))
      : 0;

  return (
    <div className="modal-backdrop" role="dialog" aria-modal="true" aria-label="Batch Replay Modal">
      <div className="modal-card">
        <h3>Paced Batch Replay</h3>

        {!batchStatus ? (
          <form onSubmit={(e) => void handleConfirm(e)}>
            <p>
              {mode === "selected"
                ? `Replay ${selectedIds.length} selected dead-lettered deliveries.`
                : "Replay dead-lettered deliveries matching your active filters."}
            </p>

            <label>
              Max events to replay
              <input
                type="number"
                min={1}
                max={5000}
                value={limit}
                onChange={(e) => setLimit(Number(e.target.value))}
                required
              />
            </label>

            <label>
              Pacing delay between deliveries (ms)
              <input
                type="number"
                min={0}
                max={5000}
                step={10}
                value={paceDelayMs}
                onChange={(e) => setPaceDelayMs(Number(e.target.value))}
                required
              />
            </label>

            {error && <div role="alert" className="dlq-error">{error}</div>}

            <div className="modal-actions">
              <button type="button" onClick={onClose} disabled={submitting}>
                Cancel
              </button>
              <button type="submit" disabled={submitting}>
                {submitting ? "Queueing Batch..." : "Start Paced Replay"}
              </button>
            </div>
          </form>
        ) : (
          <div className="batch-progress">
            <p>
              Batch #{batchStatus.batchId}: <strong>{batchStatus.completedCount}</strong> of{" "}
              <strong>{batchStatus.requestedCount}</strong> processed ({progressPct}%)
            </p>
            <progress max={Math.max(1, batchStatus.requestedCount)} value={batchStatus.completedCount} />
            <div className="modal-actions">
              <button type="button" onClick={onClose}>
                Done
              </button>
            </div>
          </div>
        )}
      </div>
    </div>
  );
};
