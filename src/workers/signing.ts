import crypto from "node:crypto";

export interface OutboundHeadersInput {
  hmacSecret: string;
  rawBody: string;
  attemptId: string;
  eventId: string;
  providerEventId: string | null;
  eventType: string | null;
  triggerType: "INITIAL" | "AUTO_RETRY" | "MANUAL_REPLAY" | "BATCH_REPLAY";
  replayBatchId: string | null;
  timestampSec?: number;
}

export function buildOutboundHeaders(input: OutboundHeadersInput): Record<string, string> {
  const timestamp = String(input.timestampSec ?? Math.floor(Date.now() / 1000));
  const signedPayload = `${timestamp}.${input.rawBody}`;
  const signature = crypto
    .createHmac("sha256", input.hmacSecret)
    .update(signedPayload, "utf8")
    .digest("hex");

  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    "X-Webhook-Timestamp": timestamp,
    "X-Webhook-Signature-256": `t=${timestamp},v1=${signature}`,
    "X-Delivery-Attempt-Id": input.attemptId,
    "X-Event-Id": input.eventId,
    "X-Delivery-Trigger": input.triggerType,
  };

  if (input.providerEventId) {
    headers["X-Provider-Event-Id"] = input.providerEventId;
  }
  if (input.eventType) {
    headers["X-Webhook-Event-Type"] = input.eventType;
  }
  if (input.replayBatchId) {
    headers["X-Replay-Batch-Id"] = input.replayBatchId;
  }

  return headers;
}
