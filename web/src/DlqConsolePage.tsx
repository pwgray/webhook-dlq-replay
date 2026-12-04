import React, { useCallback, useMemo, useState } from "react";
import {
  createDlqClient,
  useDlqEvents,
  type DlqFilters,
} from "./useDlqApi";
import { DlqTriageTable } from "./DlqTriageTable";
import { PayloadInspectorDrawer } from "./PayloadInspectorDrawer";
import { BatchReplayModal } from "./BatchReplayModal";

export const DlqConsolePage: React.FC<{ apiBaseUrl: string; apiKey: string }> = ({
  apiBaseUrl,
  apiKey,
}) => {
  const client = useMemo(() => createDlqClient(apiBaseUrl, apiKey), [apiBaseUrl, apiKey]);
  const [filters, setFilters] = useState<DlqFilters>({ limit: 50 });
  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const [inspected, setInspected] = useState<{ eventId: string; deliveryId: string } | null>(null);
  const [batchModal, setBatchModal] = useState<{ open: boolean; mode: "selected" | "filtered" }>({
    open: false,
    mode: "filtered",
  });

  const { items, totalEstimate, loading, error, refresh } = useDlqEvents(client, filters);
  const [actionError, setActionError] = useState<string | null>(null);

  const toggleSelect = (deliveryId: string) => {
    setSelectedIds((prev) =>
      prev.includes(deliveryId) ? prev.filter((id) => id !== deliveryId) : [...prev, deliveryId]
    );
  };

  const toggleSelectAll = () => {
    const visibleIds = items.map((i) => i.deliveryId);
    const allSelected = visibleIds.length > 0 && visibleIds.every((id) => selectedIds.includes(id));
    setSelectedIds(allSelected ? [] : visibleIds);
  };

  // Throws on failure; each caller decides how to show the error.
  const replayDelivery = useCallback(
    async (deliveryId: string) => {
      await client.replaySingle(deliveryId);
      setSelectedIds((prev) => prev.filter((id) => id !== deliveryId));
      await refresh();
    },
    [client, refresh]
  );

  const replayFromTable = useCallback(
    async (deliveryId: string) => {
      setActionError(null);
      try {
        await replayDelivery(deliveryId);
      } catch (err) {
        setActionError(err instanceof Error ? err.message : "Replay failed");
      }
    },
    [replayDelivery]
  );

  // Stable callbacks: the drawer and modal run effects keyed on these, so new functions on
  // every render made them refetch, and made a finished batch refresh the list in a loop.
  const loadDetail = useCallback(
    (eventId: string, deliveryId: string) => client.getEventDetail(eventId, deliveryId),
    [client]
  );
  const submitBatch = useCallback(
    (payload: Parameters<typeof client.replayBatch>[0]) => client.replayBatch(payload),
    [client]
  );
  const pollBatch = useCallback((batchId: string) => client.getBatchStatus(batchId), [client]);
  const onBatchComplete = useCallback(async () => {
    setSelectedIds([]);
    await refresh();
  }, [refresh]);
  const closeInspector = useCallback(() => setInspected(null), []);
  const closeBatchModal = useCallback(() => setBatchModal((prev) => ({ ...prev, open: false })), []);

  return (
    <main className="dlq-console">
      {actionError && (
        <div role="alert" className="dlq-error">
          {actionError}
        </div>
      )}
      <DlqTriageTable
        items={items}
        totalEstimate={totalEstimate}
        loading={loading}
        error={error}
        filters={filters}
        selectedIds={selectedIds}
        onFiltersChange={(next) => {
          setSelectedIds([]);
          setFilters(next);
        }}
        onToggleSelect={toggleSelect}
        onToggleSelectAll={toggleSelectAll}
        onInspectEvent={(eventId, deliveryId) => setInspected({ eventId, deliveryId })}
        onReplaySingle={replayFromTable}
        onOpenBatchModal={(mode) => setBatchModal({ open: true, mode })}
      />

      <PayloadInspectorDrawer
        eventId={inspected?.eventId ?? null}
        deliveryId={inspected?.deliveryId ?? null}
        loadDetail={loadDetail}
        onClose={closeInspector}
        onReplayDelivery={replayDelivery}
      />

      <BatchReplayModal
        isOpen={batchModal.open}
        mode={batchModal.mode}
        selectedIds={selectedIds}
        filters={filters}
        onClose={closeBatchModal}
        onSubmitBatch={submitBatch}
        onPollBatch={pollBatch}
        onBatchComplete={onBatchComplete}
      />
    </main>
  );
};
