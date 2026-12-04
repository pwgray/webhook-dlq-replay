/**
 * Integration tests (real Postgres) for the review's high-severity fixes:
 * stuck DELIVERING rows, graceful shutdown, circuit-breaker counting,
 * returning the generated destination secret, and delivery-scoped event detail.
 */
import assert from "node:assert/strict";
import { after, before, beforeEach, describe, it } from "node:test";
import { Pool } from "pg";
import { DestinationsService } from "../src/api/destinations.service";
import { EventsService } from "../src/api/events.service";
import { ReplayService } from "../src/api/replay.service";
import { WebhookDeliveryWorker } from "../src/workers/worker";
import {
  applySchemaAndReset,
  getDelivery,
  insertQueuedEvent,
  MockWebhookReceiver,
  seedWorkspaceFixture,
} from "./helpers/test-env";

const DATABASE_URL =
  process.env.TEST_DATABASE_URL ??
  process.env.DATABASE_URL ??
  "postgres://webhook_app:local_dev_password@127.0.0.1:5432/webhook_replay";

function makeWorker(pool: Pool, id: string, circuitThreshold = 15): WebhookDeliveryWorker {
  return new WebhookDeliveryWorker(pool, id, 20, 25, circuitThreshold, true, true);
}

describe("high-severity fixes (integration)", () => {
  let pool: Pool;
  let receiver: MockWebhookReceiver;
  let baseUrl: string;

  before(async () => {
    pool = new Pool({ connectionString: DATABASE_URL, max: 10 });
    receiver = new MockWebhookReceiver();
    baseUrl = await receiver.start();
  });

  beforeEach(async () => {
    receiver.reset();
    await applySchemaAndReset(pool);
  });

  after(async () => {
    await receiver.stop();
    await pool.end();
  });

  describe("stuck DELIVERING rows", () => {
    it("reclaims a delivery whose worker died mid-flight once its lock expires", async () => {
      const fx = await seedWorkspaceFixture(pool, { targetUrl: `${baseUrl}/hooks/stuck` });
      const { deliveryId } = await insertQueuedEvent(pool, {
        ...fx,
        providerEventId: "evt_stuck",
        eventType: "order.created",
        payload: { id: "evt_stuck" },
      });
      // What a crashed worker leaves behind: claimed, lock expired, no outcome recorded.
      await pool.query(
        `UPDATE event_deliveries
         SET state = 'DELIVERING', locked_by = 'dead-worker', locked_until = now() - interval '1 second'
         WHERE id = $1`,
        [deliveryId]
      );

      assert.equal(await makeWorker(pool, "rescuer").tick(), 1);

      const row = await getDelivery(pool, deliveryId);
      assert.equal(row.state, "DELIVERED");
      assert.equal(row.attempt_count, 1);
      assert.equal(receiver.requests.length, 1);
    });

    it("leaves a delivery alone while another worker's lock is still live", async () => {
      const fx = await seedWorkspaceFixture(pool, { targetUrl: `${baseUrl}/hooks/busy` });
      const { deliveryId } = await insertQueuedEvent(pool, {
        ...fx,
        providerEventId: "evt_busy",
        eventType: "order.created",
        payload: { id: "evt_busy" },
      });
      await pool.query(
        `UPDATE event_deliveries
         SET state = 'DELIVERING', locked_by = 'live-worker', locked_until = now() + interval '1 minute'
         WHERE id = $1`,
        [deliveryId]
      );

      assert.equal(await makeWorker(pool, "other").tick(), 0);
      assert.equal((await getDelivery(pool, deliveryId)).state, "DELIVERING");
      assert.equal(receiver.requests.length, 0);
    });

    it("counts a reclaimed batch-replay delivery toward its batch exactly once", async () => {
      const fx = await seedWorkspaceFixture(pool, { targetUrl: `${baseUrl}/hooks/batch-crash` });
      const { deliveryId } = await insertQueuedEvent(pool, {
        ...fx,
        providerEventId: "evt_batch_crash",
        eventType: "a.type",
        payload: { id: 1 },
        state: "DEAD_LETTERED",
      });
      const replayService = new ReplayService(pool);
      const batch = await replayService.replayBatch({ workspaceId: fx.workspaceId, deliveryIds: [deliveryId] });

      // The worker claimed it for the batch, then died.
      await pool.query(
        `UPDATE event_deliveries SET state = 'DELIVERING', locked_until = now() - interval '1 second' WHERE id = $1`,
        [deliveryId]
      );
      await makeWorker(pool, "rescuer").tick();

      assert.equal(receiver.requests[0].headers["x-delivery-trigger"], "BATCH_REPLAY");
      const status = await replayService.getBatchStatus(fx.workspaceId, batch.batchId);
      assert.ok(status);
      assert.equal(status.completedCount, 1);
      assert.equal(status.status, "COMPLETED");
    });

    it("start() resolves only after the in-flight delivery is recorded (graceful shutdown)", async () => {
      receiver.setDefaultResponse(200, '{"ok":true}', 300); // slow receiver
      const fx = await seedWorkspaceFixture(pool, { targetUrl: `${baseUrl}/hooks/slow` });
      const { deliveryId } = await insertQueuedEvent(pool, {
        ...fx,
        providerEventId: "evt_slow",
        eventType: "order.created",
        payload: { id: "evt_slow" },
      });

      const worker = makeWorker(pool, "draining");
      const run = worker.start();
      await receiver.waitForRequests(1);
      worker.stop(); // like SIGTERM arriving mid-delivery
      await run;

      // The shutdown path closes the pool right after this; the outcome must already be saved.
      assert.equal((await getDelivery(pool, deliveryId)).state, "DELIVERED");
    });
  });

  describe("circuit breaker", () => {
    it("counts every failure when a destination's deliveries fail in parallel", async () => {
      receiver.setDefaultResponse(503, '{"error":"down"}');
      const fx = await seedWorkspaceFixture(pool, { targetUrl: `${baseUrl}/hooks/down`, maxRetries: 5 });
      for (let i = 0; i < 5; i++) {
        await insertQueuedEvent(pool, {
          ...fx,
          providerEventId: `evt_down_${i}`,
          eventType: "order.created",
          payload: { i },
        });
      }

      // All five are claimed in one tick and fail concurrently.
      assert.equal(await makeWorker(pool, "cb", 3).tick(), 5);

      const dest = await pool.query(
        `SELECT consecutive_fails, status, circuit_open_until IS NOT NULL AS has_until
         FROM destinations WHERE id = $1`,
        [fx.destinationId]
      );
      // Before the fix every parallel failure wrote snapshot + 1, i.e. 1, and the circuit stayed closed.
      assert.equal(dest.rows[0].consecutive_fails, 5);
      assert.equal(dest.rows[0].status, "CIRCUIT_OPEN");
      assert.equal(dest.rows[0].has_until, true);
    });

    it("does not override a PAUSED destination when an in-flight delivery fails", async () => {
      receiver.setDefaultResponse(503, '{"error":"down"}', 200);
      const fx = await seedWorkspaceFixture(pool, { targetUrl: `${baseUrl}/hooks/pause`, maxRetries: 5 });
      await insertQueuedEvent(pool, {
        ...fx,
        providerEventId: "evt_pause",
        eventType: "order.created",
        payload: {},
      });

      const tick = makeWorker(pool, "cb-pause", 1).tick();
      await receiver.waitForRequests(1);
      await pool.query(`UPDATE destinations SET status = 'PAUSED' WHERE id = $1`, [fx.destinationId]);
      await tick;

      const dest = await pool.query(`SELECT status FROM destinations WHERE id = $1`, [fx.destinationId]);
      assert.equal(dest.rows[0].status, "PAUSED");
    });
  });

  describe("destination secrets", () => {
    it("returns the generated secret when creating a destination without one", async () => {
      const fx = await seedWorkspaceFixture(pool, { targetUrl: "https://8.8.8.8/hook" });
      const service = new DestinationsService(pool, false);

      const created = await service.createDestination({
        workspaceId: fx.workspaceId,
        ingestSourceId: fx.sourceId,
        targetUrl: "https://8.8.4.4/webhooks",
      });
      assert.notEqual(created, "SOURCE_NOT_FOUND");
      if (created === "SOURCE_NOT_FOUND") return;

      assert.match(created.hmacSecret, /^[0-9a-f]{64}$/);
      const stored = await pool.query(`SELECT hmac_secret FROM destinations WHERE id = $1`, [created.id]);
      assert.equal(stored.rows[0].hmac_secret, created.hmacSecret);
    });

    it("echoes a caller-supplied secret, and never returns it from update", async () => {
      const fx = await seedWorkspaceFixture(pool, { targetUrl: "https://8.8.8.8/hook" });
      const service = new DestinationsService(pool, false);
      const created = await service.createDestination({
        workspaceId: fx.workspaceId,
        ingestSourceId: fx.sourceId,
        targetUrl: "https://8.8.4.4/webhooks",
        hmacSecret: "my_own_secret_value_123",
      });
      assert.notEqual(created, "SOURCE_NOT_FOUND");
      if (created === "SOURCE_NOT_FOUND") return;
      assert.equal(created.hmacSecret, "my_own_secret_value_123");

      const updated = await service.updateDestination({
        workspaceId: fx.workspaceId,
        destinationId: created.id,
        timeoutMs: 3000,
      });
      assert.ok(updated);
      assert.equal("hmacSecret" in updated, false);
    });
  });

  describe("event detail for a fanned-out event", () => {
    it("returns the requested delivery and its attempts, not the event's first delivery", async () => {
      const fx = await seedWorkspaceFixture(pool, { targetUrl: `${baseUrl}/hooks/first` });
      const second = await pool.query<{ id: string }>(
        `INSERT INTO destinations (workspace_id, ingest_source_id, target_url, hmac_secret, max_retries)
         VALUES ($1, $2, $3, 'second_secret_123456', 0) RETURNING id::text`,
        [fx.workspaceId, fx.sourceId, "http://127.0.0.1:1/hooks/second"]
      );
      const secondDestinationId = second.rows[0].id;

      const { eventId, deliveryId: firstDeliveryId } = await insertQueuedEvent(pool, {
        ...fx,
        providerEventId: "evt_fanout",
        eventType: "order.created",
        payload: { id: "evt_fanout" },
      });
      const secondDelivery = await pool.query<{ id: string }>(
        `INSERT INTO event_deliveries (event_id, destination_id, workspace_id) VALUES ($1, $2, $3) RETURNING id::text`,
        [eventId, secondDestinationId, fx.workspaceId]
      );
      const secondDeliveryId = secondDelivery.rows[0].id;

      // First destination succeeds; second refuses the connection and is dead-lettered.
      await makeWorker(pool, "fanout").tick();
      assert.equal((await getDelivery(pool, secondDeliveryId)).state, "DEAD_LETTERED");

      const events = new EventsService(pool);
      const detail = await events.getEventDetail(fx.workspaceId, eventId, secondDeliveryId);
      assert.ok(detail);
      assert.equal(detail.deliveryId, secondDeliveryId);
      assert.equal(detail.attempts.length, 1);
      assert.equal(detail.attempts[0].httpStatus, null);
      assert.ok(detail.attempts[0].errorMessage);

      // Without delivery_id (what the UI used to send) you get the first, delivered one.
      const unscoped = await events.getEventDetail(fx.workspaceId, eventId);
      assert.equal(unscoped?.deliveryId, firstDeliveryId);
    });
  });
});
