/**
 * Path for one event's detail, scoped to a specific delivery.
 *
 * An event fans out to one delivery per destination. Without `delivery_id` the API returns
 * the event's first delivery, so the inspector would show (and replay) the wrong one.
 */
export function eventDetailPath(eventId: string, deliveryId: string): string {
  const params = new URLSearchParams({ delivery_id: deliveryId });
  return `/v1/events/${encodeURIComponent(eventId)}?${params.toString()}`;
}
