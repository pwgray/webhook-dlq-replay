/** After this many failed polls in a row, stop polling and tell the user. */
export const MAX_CONSECUTIVE_POLL_FAILURES = 5;

export type BatchPhase = "empty" | "running" | "done";

/**
 * Where a batch replay stands. "empty" means nothing matched, so there is nothing to wait
 * for: the modal used to keep polling such a batch forever.
 */
export function batchPhase(status: { requestedCount: number; completedCount: number }): BatchPhase {
  if (status.requestedCount === 0) return "empty";
  if (status.completedCount >= status.requestedCount) return "done";
  return "running";
}
