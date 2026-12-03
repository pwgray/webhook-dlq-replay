import crypto from "node:crypto";
import type { IncomingHttpHeaders } from "node:http";

export type SupportedProvider = "stripe" | "github" | "shopify" | "custom";

export interface VerifiedMetadata {
  providerEventId: string | null;
  eventType: string | null;
}

function safeCompare(expected: Buffer, actual: Buffer): boolean {
  if (expected.length !== actual.length) return false;
  return crypto.timingSafeEqual(expected, actual);
}

function getHeader(headers: IncomingHttpHeaders, name: string): string | null {
  const val = headers[name.toLowerCase()];
  if (Array.isArray(val)) return val[0] ?? null;
  return typeof val === "string" ? val : null;
}

export function verifyWebhookSignature(
  provider: string | null,
  secret: string,
  rawBody: Buffer,
  headers: IncomingHttpHeaders,
  toleranceSec = 300
): boolean {
  const normalized = (provider ?? "custom").toLowerCase() as SupportedProvider;

  switch (normalized) {
    case "stripe": {
      const sigHeader = getHeader(headers, "stripe-signature");
      if (!sigHeader) return false;

      const parts = Object.fromEntries(
        sigHeader.split(",").map((kv) => {
          const [k, v] = kv.split("=");
          return [k?.trim(), v?.trim()];
        })
      );
      const timestamp = Number(parts.t);
      const v1 = parts.v1;
      if (!Number.isFinite(timestamp) || !v1) return false;

      const ageSec = Math.abs(Math.floor(Date.now() / 1000) - timestamp);
      if (ageSec > toleranceSec) return false;

      const signedPayload = Buffer.concat([
        Buffer.from(`${timestamp}.`, "utf8"),
        rawBody,
      ]);
      const expected = crypto.createHmac("sha256", secret).update(signedPayload).digest();
      const actual = Buffer.from(v1, "hex");
      return safeCompare(expected, actual);
    }

    case "github": {
      const sigHeader = getHeader(headers, "x-hub-signature-256");
      if (!sigHeader || !sigHeader.startsWith("sha256=")) return false;

      const expected = crypto.createHmac("sha256", secret).update(rawBody).digest();
      const actual = Buffer.from(sigHeader.slice("sha256=".length), "hex");
      return safeCompare(expected, actual);
    }

    case "shopify": {
      const sigHeader = getHeader(headers, "x-shopify-hmac-sha256");
      if (!sigHeader) return false;

      const expected = crypto.createHmac("sha256", secret).update(rawBody).digest();
      const actual = Buffer.from(sigHeader, "base64");
      return safeCompare(expected, actual);
    }

    case "custom":
    default: {
      const sigHeader = getHeader(headers, "x-webhook-signature-256");
      if (!sigHeader) return false;

      if (sigHeader.includes("t=") && sigHeader.includes("v1=")) {
        const parts = Object.fromEntries(
          sigHeader.split(",").map((kv) => {
            const [k, v] = kv.split("=");
            return [k?.trim(), v?.trim()];
          })
        );
        const timestamp = Number(parts.t);
        if (!Number.isFinite(timestamp) || !parts.v1) return false;
        const ageSec = Math.abs(Math.floor(Date.now() / 1000) - timestamp);
        if (ageSec > toleranceSec) return false;

        const signedPayload = Buffer.concat([
          Buffer.from(`${timestamp}.`, "utf8"),
          rawBody,
        ]);
        const expected = crypto.createHmac("sha256", secret).update(signedPayload).digest();
        return safeCompare(expected, Buffer.from(parts.v1, "hex"));
      }

      const expected = crypto.createHmac("sha256", secret).update(rawBody).digest();
      return safeCompare(expected, Buffer.from(sigHeader.replace(/^sha256=/, ""), "hex"));
    }
  }
}

export function extractEventMetadata(
  provider: string | null,
  headers: IncomingHttpHeaders,
  parsedJson: Record<string, unknown> | null
): VerifiedMetadata {
  const normalized = (provider ?? "custom").toLowerCase();

  if (normalized === "stripe") {
    return {
      providerEventId: typeof parsedJson?.id === "string" ? parsedJson.id : null,
      eventType: typeof parsedJson?.type === "string" ? parsedJson.type : null,
    };
  }
  if (normalized === "github") {
    return {
      providerEventId: getHeader(headers, "x-github-delivery"),
      eventType: getHeader(headers, "x-github-event"),
    };
  }
  if (normalized === "shopify") {
    return {
      providerEventId: getHeader(headers, "x-shopify-webhook-id"),
      eventType: getHeader(headers, "x-shopify-topic"),
    };
  }

  return {
    providerEventId:
      getHeader(headers, "x-event-id") ??
      getHeader(headers, "x-idempotency-key") ??
      (typeof parsedJson?.id === "string" ? parsedJson.id : null),
    eventType:
      getHeader(headers, "x-webhook-event-type") ??
      (typeof parsedJson?.type === "string" ? parsedJson.type : null),
  };
}

export function sanitizeHeaders(headers: IncomingHttpHeaders): Record<string, string> {
  const redacted = new Set(["authorization", "cookie", "proxy-authorization"]);
  const out: Record<string, string> = {};
  for (const [key, val] of Object.entries(headers)) {
    if (val === undefined) continue;
    const lower = key.toLowerCase();
    out[lower] = redacted.has(lower)
      ? "[REDACTED]"
      : Array.isArray(val)
        ? val.join(", ")
        : val;
  }
  return out;
}
