import React, { useMemo, useState } from "react";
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

  const handleReplaySingle = async (deliveryId: string) => {
    await client.replaySingle(deliveryId);
    setSelectedIds((prev) => prev.filter((id) => id !== deliveryId));
    await refresh();
  };

  return (
    <main className="dlq-console">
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
        onReplaySingle={handleReplaySingle}
        onOpenBatchModal={(mode) => setBatchModal({ open: true, mode })}
      />

      <PayloadInspectorDrawer
        eventId={inspected?.eventId ?? null}
        deliveryId={inspected?.deliveryId ?? null}
        loadDetail={(eventId, deliveryId) => client.getEventDetail(eventId, deliveryId)}
        onClose={() => setInspected(null)}
        onReplayDelivery={handleReplaySingle}
      />

      <BatchReplayModal
        isOpen={batchModal.open}
        mode={batchModal.mode}
        selectedIds={selectedIds}
        filters={filters}
        onClose={() => setBatchModal((prev) => ({ ...prev, open: false }))}
        onSubmitBatch={(payload) => client.replayBatch(payload)}
        onPollBatch={(batchId) => client.getBatchStatus(batchId)}
        onBatchComplete={async () => {
          setSelectedIds([]);
          await refresh();
        }}
      />
    </main>
  );
};
