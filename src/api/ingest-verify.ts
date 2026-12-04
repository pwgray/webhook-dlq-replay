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

/**
 * Parses a `t=<unix seconds>,v1=<hex>[,v1=<hex>...]` header. Every v1 is kept: Stripe sends one
 * per active secret while you roll a signing secret, and the matching one can be in any position.
 */
export function parseTimestampedSignature(header: string): { timestamp: number; v1: string[] } | null {
  let timestamp = NaN;
  const v1: string[] = [];
  for (const part of header.split(",")) {
    const eq = part.indexOf("=");
    if (eq < 0) continue;
    const key = part.slice(0, eq).trim();
    const value = part.slice(eq + 1).trim();
    if (key === "t") timestamp = Number(value);
    else if (key === "v1" && value) v1.push(value);
  }
  if (!Number.isFinite(timestamp) || v1.length === 0) return null;
  return { timestamp, v1 };
}

function verifyTimestamped(
  secret: string,
  rawBody: Buffer,
  header: string,
  toleranceSec: number
): boolean {
  const parsed = parseTimestampedSignature(header);
  if (!parsed) return false;

  const ageSec = Math.abs(Math.floor(Date.now() / 1000) - parsed.timestamp);
  if (ageSec > toleranceSec) return false;

  const expected = crypto
    .createHmac("sha256", secret)
    .update(Buffer.concat([Buffer.from(`${parsed.timestamp}.`, "utf8"), rawBody]))
    .digest();
  // Check every candidate (no early exit) so timing doesn't reveal which position matched.
  let matched = false;
  for (const candidate of parsed.v1) {
    if (safeCompare(expected, Buffer.from(candidate, "hex"))) matched = true;
  }
  return matched;
}

export interface VerifyOptions {
  /** Maximum allowed clock skew / age for timestamped signatures. */
  toleranceSec?: number;
  /**
   * `custom` sources only: also accept a bare `sha256=<hex>` signature with no timestamp.
   * Off by default, because without a timestamp a captured request can be replayed forever.
   */
  allowUntimestampedCustom?: boolean;
}

export function verifyWebhookSignature(
  provider: string | null,
  secret: string,
  rawBody: Buffer,
  headers: IncomingHttpHeaders,
  options: VerifyOptions = {}
): boolean {
  const toleranceSec = options.toleranceSec ?? 300;
  const normalized = (provider ?? "custom").toLowerCase() as SupportedProvider;

  switch (normalized) {
    case "stripe": {
      const sigHeader = getHeader(headers, "stripe-signature");
      return sigHeader ? verifyTimestamped(secret, rawBody, sigHeader, toleranceSec) : false;
    }

    // GitHub and Shopify don't sign a timestamp. Replays of their requests are absorbed by
    // de-duplication on the provider's delivery/webhook id (see extractEventMetadata).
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
        return verifyTimestamped(secret, rawBody, sigHeader, toleranceSec);
      }

      if (!options.allowUntimestampedCustom) return false;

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
