import assert from "node:assert/strict";
import { after, before, beforeEach, describe, it } from "node:test";
import { Pool } from "pg";
import { DestinationsService, DestinationUrlError } from "../src/api/destinations.service";
import { ReplayService } from "../src/api/replay.service";
import { WebhookDeliveryWorker } from "../src/workers/worker";
import {
  applySchemaAndReset,
  getDelivery,
  insertQueuedEvent,
  MockWebhookReceiver,
  seedWorkspaceFixture,
  verifyOutboundHmac,
} from "./helpers/test-env";

const DATABASE_URL =
  process.env.TEST_DATABASE_URL ??
  process.env.DATABASE_URL ??
  "postgres://webhook_app:local_dev_password@127.0.0.1:5432/webhook_replay";

// Lenient worker: allows http:// and loopback so it can reach the local mock receiver.
function makeWorker(pool: Pool, id: string): WebhookDeliveryWorker {
  return new WebhookDeliveryWorker(pool, id, 100, 10, 15, true, true);
}

describe("WebhookDeliveryWorker, SSRF & dead-letter replay (integration)", () => {
  let pool: Pool;
  let receiver: MockWebhookReceiver;
  let receiverBaseUrl: string;

  before(async () => {
    pool = new Pool({ connectionString: DATABASE_URL, max: 10 });
    receiver = new MockWebhookReceiver();
    receiverBaseUrl = await receiver.start();
  });

  beforeEach(async () => {
    receiver.reset();
    await applySchemaAndReset(pool);
  });

  after(async () => {
    await receiver.stop();
    await pool.end();
  });

  it("delivers a queued webhook with a valid HMAC signature and records the attempt", async () => {
    const fixture = await seedWorkspaceFixture(pool, { targetUrl: `${receiverBaseUrl}/hooks/billing` });
    const { deliveryId } = await insertQueuedEvent(pool, {
      ...fixture,
      providerEventId: "evt_001",
      eventType: "invoice.paid",
      payload: { id: "evt_001", amount: 4900 },
    });

    const claimed = await makeWorker(pool, "test-worker-1").tick();
    assert.equal(claimed, 1);

    assert.equal(receiver.requests.length, 1);
    const req = receiver.requests[0];
    assert.equal(req.url, "/hooks/billing");
    assert.equal(req.rawBody, JSON.stringify({ id: "evt_001", amount: 4900 }));
    assert.equal(req.headers["x-delivery-trigger"], "INITIAL");
    assert.equal(req.headers["x-provider-event-id"], "evt_001");
    assert.equal(req.headers["x-webhook-event-type"], "invoice.paid");
    assert.equal(
      verifyOutboundHmac(fixture.hmacSecret, req.rawBody, req.headers["x-webhook-signature-256"]),
      true
    );
    assert.equal(
      verifyOutboundHmac("wrong_secret", req.rawBody, req.headers["x-webhook-signature-256"]),
      false
    );

    const row = await getDelivery(pool, deliveryId);
    assert.equal(row.state, "DELIVERED");
    assert.equal(row.attempt_count, 1);
    assert.equal(row.last_http_status, 200);

    const attempts = await pool.query(
      `SELECT trigger_type, attempt_number, succeeded FROM delivery_attempts WHERE delivery_id = $1`,
      [deliveryId]
    );
    assert.deepEqual(attempts.rows, [{ trigger_type: "INITIAL", attempt_number: 1, succeeded: true }]);
  });

  it("retries transient 503s up to max_retries, then dead-letters with an audit trail", async () => {
    receiver.setDefaultResponse(503, '{"error":"upstream unavailable"}');
    const fixture = await seedWorkspaceFixture(pool, {
      targetUrl: `${receiverBaseUrl}/hooks/flaky`,
      maxRetries: 2, // 1 initial + 2 retries = 3 attempts
      backoffBaseSec: 1,
    });
    const { deliveryId } = await insertQueuedEvent(pool, {
      ...fixture,
      providerEventId: "evt_flaky_1",
      eventType: "order.created",
      payload: { id: "evt_flaky_1" },
    });
    const worker = makeWorker(pool, "test-worker-2");

    const expected = ["RETRY_SCHEDULED", "RETRY_SCHEDULED", "DEAD_LETTERED"];
    for (let i = 0; i < expected.length; i++) {
      // Make the row due now instead of waiting out the backoff timer.
      await pool.query(`UPDATE event_deliveries SET next_attempt_at = now() WHERE id = $1`, [deliveryId]);
      await worker.tick();
      const row = await getDelivery(pool, deliveryId);
      assert.equal(row.state, expected[i], `after attempt ${i + 1}`);
      assert.equal(row.attempt_count, i + 1);
      assert.equal(row.last_http_status, 503);
    }
    assert.equal(receiver.requests.length, 3);
    assert.deepEqual(
      receiver.requests.map((r) => r.headers["x-delivery-trigger"]),
      ["INITIAL", "AUTO_RETRY", "AUTO_RETRY"]
    );

    const attempts = await pool.query(
      `SELECT attempt_number, http_status, succeeded FROM delivery_attempts
       WHERE delivery_id = $1 ORDER BY attempt_number`,
      [deliveryId]
    );
    assert.deepEqual(attempts.rows, [
      { attempt_number: 1, http_status: 503, succeeded: false },
      { attempt_number: 2, http_status: 503, succeeded: false },
      { attempt_number: 3, http_status: 503, succeeded: false },
    ]);
  });

  it("dead-letters immediately on a non-retriable 422", async () => {
    receiver.setDefaultResponse(422, '{"error":"unprocessable"}');
    const fixture = await seedWorkspaceFixture(pool, {
      targetUrl: `${receiverBaseUrl}/hooks/strict`,
      maxRetries: 5,
    });
    const { deliveryId } = await insertQueuedEvent(pool, {
      ...fixture,
      providerEventId: "evt_422",
      eventType: "customer.updated",
      payload: { id: "evt_422" },
    });

    await makeWorker(pool, "test-worker-422").tick();

    const row = await getDelivery(pool, deliveryId);
    assert.equal(row.state, "DEAD_LETTERED");
    assert.equal(row.attempt_count, 1);
    assert.equal(row.last_http_status, 422);
    assert.equal(row.last_error, "HTTP 422");
    assert.equal(receiver.requests.length, 1);
  });

  it("blocks private/metadata SSRF targets at registration and at worker dispatch", async () => {
    const fixture = await seedWorkspaceFixture(pool, { targetUrl: "https://example.com/webhooks" });

    // 1. Registration-time guard rejects the cloud metadata IP.
    const destinationsService = new DestinationsService(pool, false);
    await assert.rejects(
      destinationsService.createDestination({
        workspaceId: fixture.workspaceId,
        ingestSourceId: fixture.sourceId,
        targetUrl: "https://169.254.169.254/latest/meta-data/",
      }),
      (err: unknown) => err instanceof DestinationUrlError && err.code === "BLOCKED_DESTINATION_HOST"
    );

    // 2. Dispatch-time guard catches a private IP written straight to the DB, without retrying.
    await pool.query(`UPDATE destinations SET target_url = $1 WHERE id = $2`, [
      "https://10.255.0.1/internal-admin",
      fixture.destinationId,
    ]);
    const { deliveryId } = await insertQueuedEvent(pool, {
      ...fixture,
      providerEventId: "evt_ssrf_1",
      eventType: "user.updated",
      payload: { id: "evt_ssrf_1" },
    });

    const strictWorker = new WebhookDeliveryWorker(pool, "test-worker-ssrf", 100, 10, 15, false, false);
    await strictWorker.tick();

    const row = await getDelivery(pool, deliveryId);
    assert.equal(row.state, "DEAD_LETTERED");
    assert.equal(row.attempt_count, 1);
    assert.match(row.last_error ?? "", /^SSRF_BLOCKED:/);
  });

  it("replays a single dead-lettered event and marks it DELIVERED", async () => {
    const fixture = await seedWorkspaceFixture(pool, { targetUrl: `${receiverBaseUrl}/hooks/recover` });
    const { deliveryId } = await insertQueuedEvent(pool, {
      ...fixture,
      providerEventId: "evt_dlq_single",
      eventType: "payment.failed",
      payload: { id: "evt_dlq_single" },
      state: "DEAD_LETTERED",
      lastHttpStatus: 500,
      lastError: "HTTP 500",
    });

    const replayService = new ReplayService(pool);
    const queued = await replayService.replaySingle(fixture.workspaceId, deliveryId);
    assert.ok(queued);
    assert.equal(queued.state, "REPLAY_QUEUED");

    // A delivery that isn't dead-lettered can't be replayed again.
    assert.equal(await replayService.replaySingle(fixture.workspaceId, deliveryId), null);
    // Another workspace can't replay it.
    assert.equal(await replayService.replaySingle("999999", deliveryId), null);

    receiver.setDefaultResponse(200, '{"recovered":true}');
    await makeWorker(pool, "test-worker-replay").tick();

    const row = await getDelivery(pool, deliveryId);
    assert.equal(row.state, "DELIVERED");
    assert.equal(row.last_error, null);
    assert.equal(receiver.requests.length, 1);
    assert.equal(receiver.requests[0].headers["x-delivery-trigger"], "MANUAL_REPLAY");
  });

  it("does not attribute a single replay to an unrelated, earlier batch", async () => {
    const fixture = await seedWorkspaceFixture(pool, { targetUrl: `${receiverBaseUrl}/hooks/mixed` });
    const batched = await insertQueuedEvent(pool, {
      ...fixture,
      providerEventId: "evt_batched",
      eventType: "a.type",
      payload: { b: 1 },
      state: "DEAD_LETTERED",
    });
    const single = await insertQueuedEvent(pool, {
      ...fixture,
      providerEventId: "evt_single",
      eventType: "b.type",
      payload: { s: 1 },
      state: "DEAD_LETTERED",
    });

    const replayService = new ReplayService(pool);
    const batch = await replayService.replayBatch({
      workspaceId: fixture.workspaceId,
      deliveryIds: [batched.deliveryId],
    });
    assert.equal(batch.requestedCount, 1);
    assert.ok(await replayService.replaySingle(fixture.workspaceId, single.deliveryId));

    await makeWorker(pool, "test-worker-mixed").tick();

    const byEvent = new Map(receiver.requests.map((r) => [r.headers["x-provider-event-id"], r.headers]));
    assert.equal(byEvent.get("evt_batched")?.["x-delivery-trigger"], "BATCH_REPLAY");
    assert.equal(byEvent.get("evt_batched")?.["x-replay-batch-id"], batch.batchId);
    assert.equal(byEvent.get("evt_single")?.["x-delivery-trigger"], "MANUAL_REPLAY");
    assert.equal(byEvent.get("evt_single")?.["x-replay-batch-id"], undefined);

    const status = await replayService.getBatchStatus(fixture.workspaceId, batch.batchId);
    assert.ok(status);
    assert.equal(status.completedCount, 1);
    assert.equal(status.succeededCount, 1);
  });

  it("queues a paced batch replay, staggers next_attempt_at, and tracks batch progress", async () => {
    const fixture = await seedWorkspaceFixture(pool, { targetUrl: `${receiverBaseUrl}/hooks/batch` });

    const ids: string[] = [];
    for (let i = 1; i <= 3; i++) {
      const inserted = await insertQueuedEvent(pool, {
        ...fixture,
        providerEventId: `evt_batch_${i}`,
        eventType: "subscription.renewed",
        payload: { seq: i },
        state: "DEAD_LETTERED",
        lastHttpStatus: 502,
        lastError: "HTTP 502",
      });
      ids.push(inserted.deliveryId);
    }
    // A dead letter with a different event type must be left alone by the filter.
    const other = await insertQueuedEvent(pool, {
      ...fixture,
      providerEventId: "evt_other",
      eventType: "invoice.voided",
      payload: { other: true },
      state: "DEAD_LETTERED",
    });

    const replayService = new ReplayService(pool);
    const batch = await replayService.replayBatch({
      workspaceId: fixture.workspaceId,
      destinationId: fixture.destinationId,
      eventType: "subscription.renewed",
      paceDelayMs: 200,
      limit: 10,
    });
    assert.equal(batch.requestedCount, 3);
    assert.equal(batch.paceDelayMs, 200);
    assert.equal((await getDelivery(pool, other.deliveryId)).state, "DEAD_LETTERED");

    const initial = await replayService.getBatchStatus(fixture.workspaceId, batch.batchId);
    assert.ok(initial);
    assert.equal(initial.status, "QUEUED");
    assert.equal(initial.pendingCount, 3);

    // Rows are scheduled 0ms, 200ms, 400ms after the batch was created.
    const schedule = await pool.query<{ next_attempt_at: Date }>(
      `SELECT next_attempt_at FROM event_deliveries WHERE id = ANY($1::bigint[]) ORDER BY next_attempt_at`,
      [ids]
    );
    const times = schedule.rows.map((r) => r.next_attempt_at.getTime());
    assert.equal(times[1] - times[0], 200);
    assert.equal(times[2] - times[1], 200);

    // Make every paced row due now so one worker tick handles the whole batch.
    await pool.query(`UPDATE event_deliveries SET next_attempt_at = now() WHERE id = ANY($1::bigint[])`, [ids]);
    await makeWorker(pool, "test-worker-batch").tick();

    assert.equal(receiver.requests.length, 3);
    for (const req of receiver.requests) {
      assert.equal(req.headers["x-delivery-trigger"], "BATCH_REPLAY");
      assert.equal(req.headers["x-replay-batch-id"], batch.batchId);
    }

    const status = await replayService.getBatchStatus(fixture.workspaceId, batch.batchId);
    assert.ok(status);
    assert.equal(status.status, "COMPLETED");
    assert.equal(status.requestedCount, 3);
    assert.equal(status.completedCount, 3);
    assert.equal(status.succeededCount, 3);
    assert.equal(status.failedCount, 0);
    assert.equal(status.pendingCount, 0);
  });
});
