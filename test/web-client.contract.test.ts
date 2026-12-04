/**
 * Contract test: runs the web UI's real API client (web/src/dlqClient.ts) against the real
 * server over HTTP, so the UI and API can't drift apart unnoticed.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, beforeEach, describe, it } from "node:test";
import type { FastifyInstance } from "fastify";
import { Pool } from "pg";
import { createWorkspace } from "../src/scripts/create-workspace";
import { SecretBox } from "../src/security/secret-box";
import { buildServer } from "../src/server";
import { WebhookDeliveryWorker } from "../src/workers/worker";
import { createDlqClient } from "../web/src/dlqClient";
import { applySchemaAndReset, insertQueuedEvent, MockWebhookReceiver } from "./helpers/test-env";

const DATABASE_URL =
  process.env.TEST_DATABASE_URL ??
  process.env.DATABASE_URL ??
  "postgres://webhook_app:local_dev_password@127.0.0.1:5432/webhook_replay";

describe("web UI client against the real API", () => {
  let pool: Pool;
  let app: FastifyInstance;
  let baseUrl: string;
  let receiver: MockWebhookReceiver;
  let receiverUrl: string;

  before(async () => {
    pool = new Pool({ connectionString: DATABASE_URL, max: 10 });
    app = await buildServer(pool, {
      port: 0,
      host: "127.0.0.1",
      databaseUrl: DATABASE_URL,
      allowHttpDestinations: true,
      slackWebhookUrl: null,
      workerConcurrency: 0,
      secretBox: SecretBox.plaintext(),
      logger: false,
    });
    baseUrl = await app.listen({ port: 0, host: "127.0.0.1" });
    receiver = new MockWebhookReceiver();
    receiverUrl = await receiver.start();
  });
  beforeEach(async () => {
    receiver.reset();
    await applySchemaAndReset(pool);
  });
  after(async () => {
    await receiver.stop();
    await app.close();
    await pool.end();
  });

  async function seed() {
    const { workspaceId, apiKey } = await createWorkspace(pool, { name: "UI" });
    const src = await pool.query<{ id: string }>(
      `INSERT INTO ingest_sources (workspace_id, slug, provider, signing_secret)
       VALUES ($1, 'ui-src', 'custom', 'ui_signing_secret_123') RETURNING id::text`,
      [workspaceId]
    );
    const dest = await pool.query<{ id: string }>(
      `INSERT INTO destinations (workspace_id, ingest_source_id, target_url, hmac_secret)
       VALUES ($1, $2, $3, 'ui_dest_secret_123456') RETURNING id::text`,
      [workspaceId, src.rows[0].id, `${receiverUrl}/hooks/ui`]
    );
    const fx = { workspaceId, sourceId: src.rows[0].id, destinationId: dest.rows[0].id };
    const deliveries = [];
    for (const [i, eventType] of ["invoice.paid", "invoice.voided", "order.created"].entries()) {
      deliveries.push(
        await insertQueuedEvent(pool, {
          ...fx,
          providerEventId: `evt_ui_${i}`,
          eventType,
          payload: { i },
          state: "DEAD_LETTERED",
          lastHttpStatus: 503,
          lastError: "HTTP 503",
        })
      );
    }
    return { apiKey, fx, deliveries, client: createDlqClient(baseUrl, apiKey) };
  }

  it("lists dead letters with the fields the table renders", async () => {
    const { client, fx } = await seed();
    const page = await client.listDlq({ eventType: "invoice", limit: 50 });
    assert.equal(page.totalEstimate, 2);
    assert.equal(page.items.length, 2);
    const item = page.items[0];
    for (const key of [
      "deliveryId", "eventId", "destinationId", "destinationUrl", "eventType",
      "providerEventId", "state", "attemptCount", "lastHttpStatus", "lastError",
      "deadLetteredAt", "receivedAt",
    ] as const) {
      assert.ok(key in item, `list item is missing "${key}"`);
    }
    assert.equal(item.state, "DEAD_LETTERED");
    assert.equal(item.destinationId, fx.destinationId);
    assert.equal(item.lastHttpStatus, 503);
  });

  it("loads event detail for the clicked delivery", async () => {
    const { client, deliveries } = await seed();
    const detail = await client.getEventDetail(deliveries[1].eventId, deliveries[1].deliveryId);
    assert.equal(detail.deliveryId, deliveries[1].deliveryId);
    assert.equal(detail.eventType, "invoice.voided");
    assert.equal(detail.rawBody, JSON.stringify({ i: 1 }));
    assert.ok(Array.isArray(detail.attempts));
    assert.equal(typeof detail.requestHeaders, "object");
  });

  it("replays a single delivery (Replay button)", async () => {
    const { client, deliveries } = await seed();
    const res = await client.replaySingle(deliveries[0].deliveryId);
    assert.equal(res.deliveryId, deliveries[0].deliveryId);
    assert.equal(res.state, "REPLAY_QUEUED");
  });

  it("runs a filtered batch replay and reports progress until complete", async () => {
    const { client, fx } = await seed();
    const batch = await client.replayBatch({ eventType: "invoice", limit: 250, paceDelayMs: 0 });
    assert.equal(batch.requestedCount, 2);

    const before = await client.getBatchStatus(batch.batchId);
    assert.equal(before.requestedCount, 2);
    assert.equal(before.completedCount, 0);

    await new WebhookDeliveryWorker(pool, "ui-worker", 20, 25, 15, true, true).tick();
    const afterTick = await client.getBatchStatus(batch.batchId);
    assert.equal(afterTick.completedCount, 2);
    assert.equal(receiver.requests.length, 2);

    const remaining = await client.listDlq({ destinationId: fx.destinationId });
    assert.equal(remaining.items.length, 1);
  });

  it("replays selected rows", async () => {
    const { client, deliveries } = await seed();
    const ids = deliveries.slice(0, 2).map((d) => d.deliveryId);
    const batch = await client.replayBatch({ deliveryIds: ids, limit: ids.length, paceDelayMs: 50 });
    assert.equal(batch.requestedCount, 2);
  });

  it("reports a bad API key as an error", async () => {
    await seed();
    const bad = createDlqClient(baseUrl, "wh_live_not_a_real_key");
    await assert.rejects(bad.listDlq({}), /401/);
  });
});

describe("serving the web UI from the API", () => {
  async function serverWith(webDistDir: string | null) {
    const pool = new Pool({ connectionString: DATABASE_URL, max: 2 });
    const app = await buildServer(pool, {
      port: 0,
      host: "127.0.0.1",
      databaseUrl: DATABASE_URL,
      allowHttpDestinations: false,
      slackWebhookUrl: null,
      workerConcurrency: 0,
      secretBox: SecretBox.plaintext(),
      logger: false,
      webDistDir,
    });
    return { app, close: async () => { await app.close(); await pool.end(); } };
  }

  it("serves the built UI at / and keeps the API working", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "web-dist-"));
    fs.writeFileSync(path.join(dir, "index.html"), "<!doctype html><title>Webhook DLQ Console</title>");
    fs.mkdirSync(path.join(dir, "assets"));
    fs.writeFileSync(path.join(dir, "assets", "app.js"), "console.log('ui')");
    const { app, close } = await serverWith(dir);
    try {
      const index = await app.inject({ method: "GET", url: "/" });
      assert.equal(index.statusCode, 200);
      assert.match(index.headers["content-type"] as string, /text\/html/);
      assert.match(index.body, /Webhook DLQ Console/);
      assert.equal((await app.inject({ method: "GET", url: "/assets/app.js" })).statusCode, 200);
      assert.equal((await app.inject({ method: "GET", url: "/v1/events" })).statusCode, 401);
      assert.equal((await app.inject({ method: "GET", url: "/healthz" })).statusCode, 200);
    } finally {
      await close();
    }
  });

  it("runs API-only when the UI isn't built", async () => {
    const { app, close } = await serverWith(path.join(os.tmpdir(), "does-not-exist"));
    try {
      assert.equal((await app.inject({ method: "GET", url: "/" })).statusCode, 404);
      assert.equal((await app.inject({ method: "GET", url: "/healthz" })).statusCode, 200);
    } finally {
      await close();
    }
  });
});
