/** Integration tests (real Postgres) for the review's medium-severity fixes. */
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { after, before, beforeEach, describe, it } from "node:test";
import { Pool } from "pg";
import { DestinationsService } from "../src/api/destinations.service";
import { EventsService } from "../src/api/events.service";
import { IngestService } from "../src/api/ingest.service";
import { ReplayService } from "../src/api/replay.service";
import { countSecretsNeedingReseal, encryptExistingSecrets } from "../src/scripts/encrypt-secrets";
import { SecretBox } from "../src/security/secret-box";
import { CircuitBreakerRecoveryJob } from "../src/workers/circuit-recovery.job";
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

const INGEST_SECRET = "whsec_ingest_secret_1234567890"; // matches seedWorkspaceFixture

function signCustom(secret: string, body: Buffer, t = Math.floor(Date.now() / 1000)): string {
  const v1 = crypto.createHmac("sha256", secret).update(`${t}.`).update(body).digest("hex");
  return `t=${t},v1=${v1}`;
}

describe("medium-severity fixes (integration)", () => {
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

  const worker = (box?: SecretBox) =>
    new WebhookDeliveryWorker(pool, "w", 20, 25, 15, true, true, box);

  describe("events for paused or circuit-open destinations", () => {
    it("are held at ingest and delivered once the destination is active again", async () => {
      const fx = await seedWorkspaceFixture(pool, { targetUrl: `${baseUrl}/hooks/active` });
      await pool.query(`UPDATE ingest_sources SET provider = 'custom' WHERE id = $1`, [fx.sourceId]);
      const paused = await pool.query<{ id: string }>(
        `INSERT INTO destinations (workspace_id, ingest_source_id, target_url, hmac_secret, status)
         VALUES ($1, $2, $3, 'paused_dest_secret', 'PAUSED') RETURNING id::text`,
        [fx.workspaceId, fx.sourceId, `${baseUrl}/hooks/paused`]
      );

      const body = Buffer.from('{"id":"evt_held","type":"order.created"}');
      const outcome = await new IngestService(pool).handleIngest("stripe-prod", body, {
        "x-webhook-signature-256": signCustom(INGEST_SECRET, body),
      });
      assert.equal(outcome.status, "accepted");
      assert.equal(outcome.queuedCount, 1);
      assert.equal(outcome.heldCount, 1);

      const states = await pool.query(
        `SELECT destination_id::text, state FROM event_deliveries ORDER BY destination_id`
      );
      // Before the fix the paused destination's delivery was DEAD_LETTERED here.
      assert.deepEqual(states.rows.map((r) => r.state), ["QUEUED", "QUEUED"]);

      await worker().tick();
      assert.deepEqual(receiver.requests.map((r) => r.url), ["/hooks/active"]);

      await pool.query(`UPDATE destinations SET status = 'ACTIVE' WHERE id = $1`, [paused.rows[0].id]);
      await worker().tick();
      assert.deepEqual(receiver.requests.map((r) => r.url), ["/hooks/active", "/hooks/paused"]);
    });

    it("drains legacy ingest dead letters oldest-first across ticks, not just 250 once", async () => {
      const fx = await seedWorkspaceFixture(pool, { targetUrl: `${baseUrl}/hooks/legacy` });
      const ids: string[] = [];
      for (let i = 0; i < 5; i++) {
        const { deliveryId } = await insertQueuedEvent(pool, {
          ...fx,
          providerEventId: `evt_legacy_${i}`,
          eventType: "order.created",
          payload: { i },
          state: "DEAD_LETTERED",
          lastError: i % 2 ? "Destination paused at ingest" : "Destination circuit_open at ingest",
        });
        await pool.query(
          `UPDATE event_deliveries SET dead_lettered_at = now() - make_interval(mins => $2) WHERE id = $1`,
          [deliveryId, 60 - i] // ids[0] is the oldest
        );
        ids.push(deliveryId);
      }
      const unrelated = await insertQueuedEvent(pool, {
        ...fx,
        providerEventId: "evt_real_failure",
        eventType: "order.created",
        payload: {},
        state: "DEAD_LETTERED",
        lastError: "HTTP 500",
      });

      const job = new CircuitBreakerRecoveryJob(pool, { maxRequeuePerRecovery: 2 });
      const requeued = async () =>
        (await pool.query(`SELECT id::text FROM event_deliveries WHERE state = 'REPLAY_QUEUED' ORDER BY id`))
          .rows.map((r) => r.id);

      await job.runTick();
      assert.deepEqual(await requeued(), [ids[0], ids[1]]);
      await job.runTick();
      await job.runTick();
      assert.deepEqual(await requeued(), ids);
      assert.equal((await getDelivery(pool, unrelated.deliveryId)).state, "DEAD_LETTERED");
    });

    it("leaves legacy dead letters alone while the destination is still paused", async () => {
      const fx = await seedWorkspaceFixture(pool, { targetUrl: `${baseUrl}/hooks/legacy` });
      const { deliveryId } = await insertQueuedEvent(pool, {
        ...fx,
        providerEventId: "evt_wait",
        eventType: "order.created",
        payload: {},
        state: "DEAD_LETTERED",
        lastError: "Destination paused at ingest",
      });
      await pool.query(`UPDATE destinations SET status = 'PAUSED' WHERE id = $1`, [fx.destinationId]);
      await new CircuitBreakerRecoveryJob(pool).runTick();
      assert.equal((await getDelivery(pool, deliveryId)).state, "DEAD_LETTERED");
    });
  });

  describe("event-type filter", () => {
    it("batch replay replays exactly the rows the list shows", async () => {
      const fx = await seedWorkspaceFixture(pool, { targetUrl: `${baseUrl}/hooks/f` });
      const types = ["invoice.paid", "INVOICE.voided", "order.created", "promo.100%_off", "promo.100xyoff"];
      for (const [i, eventType] of types.entries()) {
        await insertQueuedEvent(pool, {
          ...fx,
          providerEventId: `evt_f_${i}`,
          eventType,
          payload: { i },
          state: "DEAD_LETTERED",
        });
      }
      const events = new EventsService(pool);
      const replay = new ReplayService(pool);

      for (const filter of ["invoice", "100%_off"]) {
        const listed = await events.listEvents({
          workspaceId: fx.workspaceId,
          state: "DEAD_LETTERED",
          eventType: filter,
        });
        const batch = await replay.replayBatch({ workspaceId: fx.workspaceId, eventType: filter });
        const replayed = await pool.query(
          `SELECT id::text FROM event_deliveries WHERE replay_batch_id = $1 ORDER BY id`,
          [batch.batchId]
        );
        // Before the fix, "invoice" listed 2 rows but batch replay (exact match) replayed 0.
        assert.deepEqual(
          replayed.rows.map((r) => r.id),
          listed.items.map((i) => i.deliveryId).sort((a, b) => Number(a) - Number(b)),
          `filter "${filter}"`
        );
      }

      const promo = await pool.query(
        `SELECT e.event_type FROM event_deliveries d JOIN webhook_events e ON e.id = d.event_id
         WHERE d.state = 'REPLAY_QUEUED' AND e.event_type LIKE 'promo%'`
      );
      // "%" and "_" matched literally: promo.100xyoff was not swept in.
      assert.deepEqual(promo.rows.map((r) => r.event_type), ["promo.100%_off"]);
    });
  });

  describe("custom-provider signatures at ingest", () => {
    it("rejects an untimestamped signature unless the source allows it", async () => {
      const fx = await seedWorkspaceFixture(pool, { targetUrl: `${baseUrl}/hooks/x` });
      await pool.query(`UPDATE ingest_sources SET provider = 'custom' WHERE id = $1`, [fx.sourceId]);
      const body = Buffer.from('{"id":"evt_bare"}');
      const bare = `sha256=${crypto.createHmac("sha256", INGEST_SECRET).update(body).digest("hex")}`;
      const ingest = new IngestService(pool);

      const rejected = await ingest.handleIngest("stripe-prod", body, { "x-webhook-signature-256": bare });
      assert.equal(rejected.status, "invalid_signature");

      await pool.query(`UPDATE ingest_sources SET allow_untimestamped_signatures = TRUE WHERE id = $1`, [
        fx.sourceId,
      ]);
      const accepted = await ingest.handleIngest("stripe-prod", body, { "x-webhook-signature-256": bare });
      assert.equal(accepted.status, "accepted");
    });
  });

  describe("secrets encrypted at rest", () => {
    const oldKeyBase64 = crypto.randomBytes(32).toString("base64");
    const box = SecretBox.fromBase64Key(oldKeyBase64);

    it("stores destination secrets encrypted and still signs deliveries correctly", async () => {
      const fx = await seedWorkspaceFixture(pool, { targetUrl: `${baseUrl}/hooks/seed` });
      const created = await new DestinationsService(pool, true, box).createDestination({
        workspaceId: fx.workspaceId,
        ingestSourceId: fx.sourceId,
        targetUrl: `${baseUrl}/hooks/enc`,
      });
      assert.notEqual(created, "SOURCE_NOT_FOUND");
      if (created === "SOURCE_NOT_FOUND") return;

      const stored = await pool.query(`SELECT hmac_secret FROM destinations WHERE id = $1`, [created.id]);
      assert.match(stored.rows[0].hmac_secret, /^enc:v1:[0-9a-f]{8}:/);
      assert.equal(stored.rows[0].hmac_secret.includes(created.hmacSecret), false);

      await pool.query(`DELETE FROM destinations WHERE id = $1`, [fx.destinationId]);
      await insertQueuedEvent(pool, {
        ...fx,
        destinationId: created.id,
        providerEventId: "evt_enc",
        eventType: "order.created",
        payload: { id: "evt_enc" },
      });
      await worker(box).tick();

      assert.equal(receiver.requests.length, 1);
      const req = receiver.requests[0];
      assert.equal(verifyOutboundHmac(created.hmacSecret, req.rawBody, req.headers["x-webhook-signature-256"]), true);
    });

    it("dead-letters (doesn't crash or retry) when the worker has the wrong key", async () => {
      const fx = await seedWorkspaceFixture(pool, { targetUrl: `${baseUrl}/hooks/k` });
      await pool.query(`UPDATE destinations SET hmac_secret = $2 WHERE id = $1`, [
        fx.destinationId,
        box.seal("dest_secret", "destinations.hmac_secret"),
      ]);
      const { deliveryId } = await insertQueuedEvent(pool, {
        ...fx,
        providerEventId: "evt_wrongkey",
        eventType: "order.created",
        payload: {},
      });

      const wrongKey = SecretBox.fromBase64Key(crypto.randomBytes(32).toString("base64"));
      await worker(wrongKey).tick();

      const row = await getDelivery(pool, deliveryId);
      assert.equal(row.state, "DEAD_LETTERED");
      assert.match(row.last_error ?? "", /^SECRET_DECRYPT_FAILED:/);
      assert.equal(receiver.requests.length, 0);
    });

    it("encrypt-secrets migrates plaintext rows, is idempotent, and ingest still verifies", async () => {
      const fx = await seedWorkspaceFixture(pool, { targetUrl: `${baseUrl}/hooks/m` });
      await pool.query(`UPDATE ingest_sources SET provider = 'custom' WHERE id = $1`, [fx.sourceId]);

      assert.deepEqual(await encryptExistingSecrets(pool, box), {
        "ingest_sources.signing_secret": 1,
        "destinations.hmac_secret": 1,
      });
      assert.deepEqual(await encryptExistingSecrets(pool, box), {
        "ingest_sources.signing_secret": 0,
        "destinations.hmac_secret": 0,
      });

      const src = await pool.query(`SELECT signing_secret FROM ingest_sources WHERE id = $1`, [fx.sourceId]);
      assert.match(src.rows[0].signing_secret, /^enc:v1:[0-9a-f]{8}:/);

      const body = Buffer.from('{"id":"evt_after_migration"}');
      const outcome = await new IngestService(pool, box).handleIngest("stripe-prod", body, {
        "x-webhook-signature-256": signCustom(INGEST_SECRET, body),
      });
      assert.equal(outcome.status, "accepted");

      await worker(box).tick();
      const req = receiver.requests[0];
      assert.equal(verifyOutboundHmac(fx.hmacSecret, req.rawBody, req.headers["x-webhook-signature-256"]), true);
    });

    it("rotates to a new key with no downtime, then works with only the new key", async () => {
      const oldBox = box;
      const newKey = crypto.randomBytes(32).toString("base64");
      // Step 1 of a rotation: deploy with the new key as current and the old one as previous.
      const rotatingBox = SecretBox.fromBase64Keys(newKey, [oldKeyBase64]);
      const newOnlyBox = SecretBox.fromBase64Key(newKey);

      const fx = await seedWorkspaceFixture(pool, { targetUrl: `${baseUrl}/hooks/rot` });
      await pool.query(`UPDATE ingest_sources SET provider = 'custom' WHERE id = $1`, [fx.sourceId]);
      // Two extra destinations, so the batched re-encryption has more than one batch to do.
      for (let i = 0; i < 2; i++) {
        await pool.query(
          `INSERT INTO destinations (workspace_id, ingest_source_id, target_url, hmac_secret, status)
           VALUES ($1, $2, $3, $4, 'PAUSED')`,
          [fx.workspaceId, fx.sourceId, `${baseUrl}/hooks/extra${i}`, `extra_secret_${i}_abcdef`]
        );
      }
      await encryptExistingSecrets(pool, oldBox); // everything starts on the old key

      // While rotating, the app still delivers and verifies with old-key values...
      await insertQueuedEvent(pool, {
        ...fx,
        providerEventId: "evt_rot_1",
        eventType: "order.created",
        payload: { n: 1 },
      });
      await worker(rotatingBox).tick();
      assert.equal(
        verifyOutboundHmac(fx.hmacSecret, receiver.requests[0].rawBody, receiver.requests[0].headers["x-webhook-signature-256"]),
        true
      );

      // Step 2: re-encrypt everything onto the new key (batch size 1 to exercise batching).
      assert.deepEqual(await countSecretsNeedingReseal(pool, rotatingBox), {
        "ingest_sources.signing_secret": 1,
        "destinations.hmac_secret": 3,
      });
      assert.deepEqual(await encryptExistingSecrets(pool, rotatingBox, 1), {
        "ingest_sources.signing_secret": 1,
        "destinations.hmac_secret": 3,
      });
      assert.deepEqual(await countSecretsNeedingReseal(pool, rotatingBox), {
        "ingest_sources.signing_secret": 0,
        "destinations.hmac_secret": 0,
      });

      // Step 3: drop the old key. Ingest and delivery still work.
      const body = Buffer.from('{"id":"evt_rot_2"}');
      const outcome = await new IngestService(pool, newOnlyBox).handleIngest("stripe-prod", body, {
        "x-webhook-signature-256": signCustom(INGEST_SECRET, body),
      });
      assert.equal(outcome.status, "accepted");
      await worker(newOnlyBox).tick();
      const last = receiver.requests[receiver.requests.length - 1];
      assert.equal(last.rawBody, body.toString());
      assert.equal(verifyOutboundHmac(fx.hmacSecret, last.rawBody, last.headers["x-webhook-signature-256"]), true);
    });

    it("refuses to run the migration without a key", async () => {
      await assert.rejects(encryptExistingSecrets(pool, SecretBox.plaintext()), /SECRETS_ENCRYPTION_KEY/);
    });
  });
});
