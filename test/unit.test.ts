import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  assertSafeDestinationUrl,
  DestinationUrlError,
  isBlockedIpAddress,
} from "../src/security/ssrf-guard";
import { computeNextRetryAt, isTransientHttpStatus } from "../src/workers/backoff";
import { buildOutboundHeaders } from "../src/workers/signing";
import { verifyOutboundHmac } from "./helpers/test-env";

describe("ssrf-guard: isBlockedIpAddress", () => {
  const blocked = [
    "10.0.0.1",
    "172.16.0.1",
    "172.31.255.255",
    "192.168.1.1",
    "169.254.169.254",
    "100.64.0.1",
    "0.0.0.0",
    "224.0.0.1",
    "::ffff:10.0.0.1",
    "fd00::1",
    "fe80::1",
    "not-an-ip",
  ];
  for (const ip of blocked) {
    it(`blocks ${ip}`, () => assert.equal(isBlockedIpAddress(ip), true));
  }

  const allowed = ["8.8.8.8", "172.32.0.1", "1.1.1.1", "2606:4700:4700::1111"];
  for (const ip of allowed) {
    it(`allows ${ip}`, () => assert.equal(isBlockedIpAddress(ip), false));
  }

  it("blocks loopback unless explicitly allowed", () => {
    assert.equal(isBlockedIpAddress("127.0.0.1"), true);
    assert.equal(isBlockedIpAddress("127.0.0.1", true), false);
    assert.equal(isBlockedIpAddress("::1"), true);
    assert.equal(isBlockedIpAddress("::1", true), false);
  });
});

describe("ssrf-guard: assertSafeDestinationUrl", () => {
  async function rejectsWith(url: string, code: DestinationUrlError["code"], opts = {}) {
    await assert.rejects(
      assertSafeDestinationUrl(url, opts),
      (err: unknown) => err instanceof DestinationUrlError && err.code === code
    );
  }

  it("rejects malformed URLs", () => rejectsWith("not a url", "INVALID_TARGET_URL"));
  it("rejects embedded credentials", () =>
    rejectsWith("https://user:pass@8.8.8.8/hook", "INVALID_TARGET_URL"));
  it("rejects http:// by default", () => rejectsWith("http://8.8.8.8/hook", "UNSUPPORTED_URL_PROTOCOL"));
  it("rejects non-http protocols even when http is allowed", () =>
    rejectsWith("file:///etc/passwd", "UNSUPPORTED_URL_PROTOCOL", { allowHttp: true }));
  it("rejects localhost", () => rejectsWith("https://localhost/hook", "BLOCKED_DESTINATION_HOST"));
  it("rejects the metadata IP", () =>
    rejectsWith("https://169.254.169.254/latest", "BLOCKED_DESTINATION_HOST"));
  it("rejects bracketed private IPv6", () => rejectsWith("https://[fd00::1]/hook", "BLOCKED_DESTINATION_HOST"));

  it("accepts a public IP over https", async () => {
    const url = await assertSafeDestinationUrl("https://8.8.8.8/hook");
    assert.equal(url.hostname, "8.8.8.8");
  });

  it("accepts loopback http only when both flags are set", async () => {
    const url = await assertSafeDestinationUrl("http://127.0.0.1:9999/hook", {
      allowHttp: true,
      allowLoopback: true,
    });
    assert.equal(url.port, "9999");
  });
});

describe("backoff", () => {
  it("treats network errors, 408, 429 and 5xx as transient", () => {
    for (const s of [null, 408, 429, 500, 502, 503, 599]) {
      assert.equal(isTransientHttpStatus(s), true, String(s));
    }
  });

  it("treats other 4xx and 3xx as permanent", () => {
    for (const s of [301, 400, 401, 403, 404, 410, 422]) {
      assert.equal(isTransientHttpStatus(s), false, String(s));
    }
  });

  it("grows exponentially with jitter and stays within bounds", () => {
    for (let attempt = 1; attempt <= 6; attempt++) {
      const ceilingSec = 10 * 2 ** (attempt - 1);
      for (let i = 0; i < 50; i++) {
        const before = Date.now();
        const delayMs = computeNextRetryAt({ baseDelaySec: 10, attemptNumber: attempt }).getTime() - before;
        assert.ok(delayMs >= ceilingSec * 0.2 * 1000 - 5, `attempt ${attempt}: ${delayMs}ms too short`);
        assert.ok(delayMs <= ceilingSec * 1000 + 5, `attempt ${attempt}: ${delayMs}ms too long`);
      }
    }
  });

  it("caps the delay at maxDelaySec", () => {
    const delayMs = computeNextRetryAt({ baseDelaySec: 30, attemptNumber: 20, maxDelaySec: 60 }).getTime() - Date.now();
    assert.ok(delayMs <= 60_000 + 5);
  });
});

describe("signing: buildOutboundHeaders", () => {
  const base = {
    hmacSecret: "secret",
    rawBody: '{"a":1}',
    attemptId: "att-1",
    eventId: "42",
    providerEventId: "evt_1",
    eventType: "invoice.paid",
    triggerType: "INITIAL" as const,
    replayBatchId: null,
    timestampSec: 1_700_000_000,
  };

  it("signs `${timestamp}.${body}` and the signature verifies", () => {
    const h = buildOutboundHeaders(base);
    assert.equal(h["X-Webhook-Timestamp"], "1700000000");
    assert.match(h["X-Webhook-Signature-256"], /^t=1700000000,v1=[0-9a-f]{64}$/);
    assert.equal(verifyOutboundHmac("secret", base.rawBody, h["X-Webhook-Signature-256"]), true);
  });

  it("signature fails if the body is tampered with", () => {
    const h = buildOutboundHeaders(base);
    assert.equal(verifyOutboundHmac("secret", '{"a":2}', h["X-Webhook-Signature-256"]), false);
  });

  it("includes optional headers only when present", () => {
    const withAll = buildOutboundHeaders({ ...base, replayBatchId: "7", triggerType: "BATCH_REPLAY" });
    assert.equal(withAll["X-Replay-Batch-Id"], "7");
    assert.equal(withAll["X-Delivery-Trigger"], "BATCH_REPLAY");

    const bare = buildOutboundHeaders({ ...base, providerEventId: null, eventType: null });
    assert.equal(bare["X-Provider-Event-Id"], undefined);
    assert.equal(bare["X-Webhook-Event-Type"], undefined);
    assert.equal(bare["X-Replay-Batch-Id"], undefined);
  });
});
