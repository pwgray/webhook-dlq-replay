/**
 * Tests for the review's high-severity fixes that don't need a database:
 * background-job crash safety, DNS-rebinding protection, response size cap,
 * the inspector's delivery-scoped URL, and the Docker build stages.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { after, afterEach, before, beforeEach, describe, it, mock } from "node:test";
import type { Pool } from "pg";
import {
  assertSafeDestinationUrl,
  DestinationUrlError,
  type LookupLike,
} from "../src/security/ssrf-guard";
import { CircuitBreakerRecoveryJob } from "../src/workers/circuit-recovery.job";
import { guardedPost } from "../src/workers/http-post";
import { MaintenanceJob } from "../src/workers/maintenance.job";
import { WebhookDeliveryWorker } from "../src/workers/worker";
import { eventDetailPath } from "../web/src/dlqUrls";
import { MockWebhookReceiver } from "./helpers/test-env";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Collects unhandled rejections raised while a test runs (they'd crash a real process). */
function trackUnhandledRejections() {
  const seen: unknown[] = [];
  const handler = (reason: unknown) => seen.push(reason);
  process.on("unhandledRejection", handler);
  return { seen, stop: () => process.off("unhandledRejection", handler) };
}

function failingPool(): Pool {
  const fail = async () => {
    throw new Error("database unavailable");
  };
  return { query: fail, connect: fail } as unknown as Pool;
}

describe("background jobs survive errors (fix: unhandled rejections crashed the process)", () => {
  beforeEach(() => mock.method(console, "error", () => {}));
  afterEach(() => mock.restoreAll());

  it("MaintenanceJob logs a failing tick instead of rejecting", async () => {
    const tracker = trackUnhandledRejections();
    const job = new MaintenanceJob(failingPool(), null, { pollIntervalMs: 10 });
    job.start();
    await sleep(60);
    job.stop();
    tracker.stop();
    assert.deepEqual(tracker.seen, []);
    assert.ok((console.error as unknown as { mock: { callCount(): number } }).mock.callCount() >= 2);
  });

  it("CircuitBreakerRecoveryJob logs a failing tick instead of rejecting", async () => {
    const tracker = trackUnhandledRejections();
    const job = new CircuitBreakerRecoveryJob(failingPool(), { pollIntervalMs: 10 });
    job.start();
    await sleep(60);
    job.stop();
    tracker.stop();
    assert.deepEqual(tracker.seen, []);
  });

  it("CircuitBreakerRecoveryJob keeps running after the pool fails to connect", async () => {
    let connects = 0;
    const fakeClient = {
      query: async () => ({ rows: [] }),
      release: () => {},
    };
    const pool = {
      connect: async () => {
        connects++;
        if (connects === 1) throw new Error("too many clients");
        return fakeClient;
      },
    } as unknown as Pool;

    const job = new CircuitBreakerRecoveryJob(pool);
    await assert.rejects(job.runTick(), /too many clients/);
    // Before the fix the "tick running" flag stayed set, so every later tick returned 0
    // without doing anything, forever.
    assert.equal(await job.runTick(), 0);
    assert.equal(connects, 2);
  });

  it("WebhookDeliveryWorker.start() survives failing ticks and resolves on stop()", async () => {
    const tracker = trackUnhandledRejections();
    let connects = 0;
    const pool = {
      connect: async () => {
        connects++;
        throw new Error("database unavailable");
      },
    } as unknown as Pool;

    const worker = new WebhookDeliveryWorker(pool, "crash-test", 10);
    const run = worker.start();
    await sleep(80);
    worker.stop();
    await run; // must resolve, not reject
    tracker.stop();

    assert.ok(connects >= 2, `expected the worker to keep polling, saw ${connects} attempt(s)`);
    assert.deepEqual(tracker.seen, []);
  });
});

describe("SSRF: hostnames are checked at connect time (fix: DNS rebinding)", () => {
  let receiver: MockWebhookReceiver;
  let port: string;

  before(async () => {
    receiver = new MockWebhookReceiver();
    port = new URL(await receiver.start()).port;
  });
  beforeEach(() => receiver.reset());
  after(() => receiver.stop());

  it("blocks a hostname that passes a pre-check but resolves to the metadata IP on connect", async () => {
    // Simulates rebinding: a public answer first, then the metadata address.
    const answers = ["93.184.216.34", "169.254.169.254"];
    let calls = 0;
    const rebindingResolver: LookupLike = (_host, _opts, cb) => {
      const address = answers[Math.min(calls++, answers.length - 1)];
      cb(null, [{ address, family: 4 }]);
    };
    // The old code resolved once to check and again to connect; burn the "public" answer the
    // way that pre-check did, then show the connect-time lookup still catches the private one.
    rebindingResolver("rebind.example", { all: true }, () => {});

    const url = await assertSafeDestinationUrl(`https://rebind.example:${port}/hook`, {
      resolveHostnames: false,
    });
    await assert.rejects(
      guardedPost(url, {
        headers: {},
        body: "{}",
        timeoutMs: 2000,
        allowLoopback: false,
        resolver: rebindingResolver,
      }),
      (err: unknown) => err instanceof DestinationUrlError && err.code === "BLOCKED_DESTINATION_HOST"
    );
    assert.equal(receiver.requests.length, 0);
  });

  it("blocks if any resolved address is private, even when another is public", async () => {
    const resolver: LookupLike = (_h, _o, cb) =>
      cb(null, [
        { address: "93.184.216.34", family: 4 },
        { address: "10.0.0.5", family: 4 },
      ]);
    await assert.rejects(
      guardedPost(new URL(`http://mixed.example:${port}/`), {
        headers: {},
        body: "{}",
        timeoutMs: 2000,
        allowLoopback: false,
        resolver,
      }),
      (err: unknown) => err instanceof DestinationUrlError && err.code === "BLOCKED_DESTINATION_HOST"
    );
  });

  it("connects to exactly the address the guard approved", async () => {
    // A made-up hostname reaches the local receiver only if the socket uses the checked answer.
    const resolver: LookupLike = (_h, _o, cb) => cb(null, [{ address: "127.0.0.1", family: 4 }]);
    const res = await guardedPost(new URL(`http://approved.invalid:${port}/hook`), {
      headers: { "Content-Type": "application/json" },
      body: '{"hello":"world"}',
      timeoutMs: 2000,
      allowLoopback: true,
      resolver,
    });
    assert.equal(res.status, 200);
    assert.equal(receiver.requests.length, 1);
    assert.equal(receiver.requests[0].headers.host, `approved.invalid:${port}`);
    assert.equal(receiver.requests[0].rawBody, '{"hello":"world"}');
  });

  it("does not follow redirects", async () => {
    const server = http.createServer((_req, res) => {
      res.writeHead(302, { Location: "http://169.254.169.254/latest/meta-data/" });
      res.end();
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
    const { port: redirectPort } = server.address() as { port: number };
    try {
      const res = await guardedPost(new URL(`http://127.0.0.1:${redirectPort}/`), {
        headers: {},
        body: "{}",
        timeoutMs: 2000,
        allowLoopback: true,
      });
      assert.equal(res.status, 302);
    } finally {
      server.close();
    }
  });

  it("reads at most maxResponseBytes of the response", async () => {
    receiver.setDefaultResponse(200, "x".repeat(5 * 1024 * 1024));
    const res = await guardedPost(new URL(`http://127.0.0.1:${port}/big`), {
      headers: {},
      body: "{}",
      timeoutMs: 5000,
      allowLoopback: true,
      maxResponseBytes: 2048,
    });
    assert.equal(res.status, 200);
    assert.equal(res.bodySnippet.length, 2048);
  });

  it("times out a slow destination", async () => {
    receiver.setDefaultResponse(200, "{}", 1000);
    await assert.rejects(
      guardedPost(new URL(`http://127.0.0.1:${port}/slow`), {
        headers: {},
        body: "{}",
        timeoutMs: 100,
        allowLoopback: true,
      }),
      /timed out/
    );
  });
});

describe("web UI: inspector requests the clicked delivery (fix: wrong delivery replayed)", () => {
  it("includes delivery_id in the event detail path", () => {
    assert.equal(eventDetailPath("42", "7"), "/v1/events/42?delivery_id=7");
  });
});

describe("Dockerfile (fix: image build failed)", () => {
  const dockerfile = fs.readFileSync(path.resolve(__dirname, "../Dockerfile"), "utf8");

  it("does not set NODE_ENV=production before the build stage installs TypeScript", () => {
    const runtimeStageAt = dockerfile.indexOf("AS runtime");
    const nodeEnvAt = dockerfile.indexOf("NODE_ENV=production");
    assert.ok(runtimeStageAt > 0, "runtime stage missing");
    assert.ok(nodeEnvAt > runtimeStageAt, "NODE_ENV=production must only be set in the runtime stage");
  });
});
