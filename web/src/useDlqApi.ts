import { useCallback, useEffect, useRef, useState } from "react";
import type { DlqClient, DlqDeliveryItem, DlqFilters } from "./dlqClient";

export * from "./dlqClient";

export function useDlqEvents(
  client: DlqClient,
  filters: DlqFilters
) {
  const [items, setItems] = useState<DlqDeliveryItem[]>([]);
  const [totalEstimate, setTotalEstimate] = useState(0);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  // Typing in a filter starts a request per keystroke, and responses can arrive out of order.
  // Only the latest request may update the table.
  const latestRequest = useRef(0);

  const refresh = useCallback(async () => {
    const requestId = ++latestRequest.current;
    setLoading(true);
    setError(null);
    try {
      const data = await client.listDlq(filters);
      if (requestId !== latestRequest.current) return;
      setItems(data.items);
      setTotalEstimate(data.totalEstimate);
    } catch (err) {
      if (requestId !== latestRequest.current) return;
      setError(err instanceof Error ? err.message : "Unable to load events");
    } finally {
      if (requestId === latestRequest.current) setLoading(false);
    }
  }, [client, filters]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  return { items, totalEstimate, loading, error, refresh };
}
