/**
 * Integration tests (real Postgres, real HTTP routes via fastify.inject) for the review's
 * low-severity findings: the setup API, deduplicated Slack alerts, and batch-modal polling.
 */
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { after, before, beforeEach, describe, it } from "node:test";
import type { FastifyInstance } from "fastify";
import { Pool } from "pg";
import { createWorkspace, parseArgs } from "../src/scripts/create-workspace";
import { SecretBox } from "../src/security/secret-box";
import { buildServer } from "../src/server";
import { MaintenanceJob } from "../src/workers/maintenance.job";
import { batchPhase } from "../web/src/batchProgress";
import { applySchemaAndReset, insertQueuedEvent, MockWebhookReceiver, seedWorkspaceFixture } from "./helpers/test-env";

const DATABASE_URL =
  process.env.TEST_DATABASE_URL ??
  process.env.DATABASE_URL ??
  "postgres://webhook_app:local_dev_password@127.0.0.1:5432/webhook_replay";

describe("low-severity fixes (integration)", () => {
  let pool: Pool;
  let app: FastifyInstance;
  const box = SecretBox.fromBase64Key(crypto.randomBytes(32).toString("base64"));

  before(async () => {
    pool = new Pool({ connectionString: DATABASE_URL, max: 10 });
    app = await buildServer(pool, {
      port: 0,
      host: "127.0.0.1",
      databaseUrl: DATABASE_URL,
      allowHttpDestinations: true,
      slackWebhookUrl: null,
      workerConcurrency: 0,
      secretBox: box,
      logger: false,
    });
  });
  beforeEach(() => applySchemaAndReset(pool));
  after(async () => {
    await app.close();
    await pool.end();
  });

  const call = (method: "GET" | "POST" | "PATCH" | "DELETE", url: string, apiKey: string, payload?: object) =>
    app.inject({ method, url, payload, headers: { authorization: `Bearer ${apiKey}` } });

  describe("setup without SQL", () => {
    it("bootstraps a workspace whose key works against the API", async () => {
      const { workspaceId, apiKey } = await createWorkspace(pool, { name: "Acme", retentionDays: 14 });
      assert.match(apiKey, /^wh_live_/);

      const res = await call("GET", "/v1/api-keys", apiKey);
      assert.equal(res.statusCode, 200);
      const items = res.json().items;
      assert.equal(items.length, 1);
      assert.equal(items[0].name, "Initial key");
      assert.equal(JSON.stringify(items).includes(apiKey), false, "full key must never be listed");

      const ws = await pool.query(`SELECT name, retention_days FROM workspaces WHERE id = $1`, [workspaceId]);
      assert.deepEqual(ws.rows[0], { name: "Acme", retention_days: 14 });
    });

    it("validates create-workspace arguments", async () => {
      assert.deepEqual(parseArgs(["--name", "Acme", "--retention-days", "7"]), { name: "Acme", retentionDays: 7 });
      assert.throws(() => parseArgs([]), /Usage/);
      await assert.rejects(createWorkspace(pool, { name: "  " }), /name is required/);
      await assert.rejects(createWorkspace(pool, { name: "X", retentionDays: 0 }), /retention-days/);
    });

    it("creates, lists and revokes API keys, but never the last active one", async () => {
      const { apiKey: first, apiKeyId: firstId } = await createWorkspace(pool, { name: "Keys" });

      // Revoking the only key would lock the workspace out.
      const lockout = await call("DELETE", `/v1/api-keys/${firstId}`, first);
      assert.equal(lockout.statusCode, 409);
      assert.equal(lockout.json().error, "LAST_ACTIVE_KEY");

      const created = await call("POST", "/v1/api-keys", first, { name: "CI" });
      assert.equal(created.statusCode, 201);
      const second = created.json();
      assert.match(second.apiKey, /^wh_live_/);

      // Now the first key can be revoked, and stops working immediately.
      assert.equal((await call("DELETE", `/v1/api-keys/${firstId}`, second.apiKey)).statusCode, 204);
      assert.equal((await call("GET", "/v1/api-keys", first)).statusCode, 401);
      assert.equal((await call("DELETE", `/v1/api-keys/${firstId}`, second.apiKey)).statusCode, 409);

      const listed = (await call("GET", "/v1/api-keys", second.apiKey)).json().items;
      assert.deepEqual(
        listed.map((k: { name: string; revokedAt: string | null }) => [k.name, k.revokedAt !== null]),
        [["Initial key", true], ["CI", false]]
      );
    });

    it("keeps API keys scoped to their workspace", async () => {
      const a = await createWorkspace(pool, { name: "A" });
      const b = await createWorkspace(pool, { name: "B" });
      await call("POST", "/v1/api-keys", a.apiKey, { name: "A2" });
      assert.equal((await call("DELETE", `/v1/api-keys/${a.apiKeyId}`, b.apiKey)).statusCode, 404);
      assert.equal((await call("GET", "/v1/api-keys", b.apiKey)).json().items.length, 1);
    });

    it("creates an ingest source that verifies signed webhooks end to end", async () => {
      const { apiKey } = await createWorkspace(pool, { name: "Sources" });
      const res = await call("POST", "/v1/ingest-sources", apiKey, { slug: "orders-app", provider: "custom" });
      assert.equal(res.statusCode, 201);
      const source = res.json();
      assert.match(source.signingSecret, /^[0-9a-f]{64}$/);
      assert.equal(source.ingestPath, "/v1/ingest/orders-app");

      // Stored encrypted, and never listed.
      const stored = await pool.query(`SELECT signing_secret FROM ingest_sources WHERE id = $1`, [source.id]);
      assert.match(stored.rows[0].signing_secret, /^enc:v1:/);
      const listed = (await call("GET", "/v1/ingest-sources", apiKey)).json().items;
      assert.equal(listed.length, 1);
      assert.equal("signingSecret" in listed[0], false);

      // A webhook signed with the returned secret is accepted at the public ingest URL.
      const body = '{"id":"evt_setup_1","type":"order.created"}';
      const t = Math.floor(Date.now() / 1000);
      const v1 = crypto.createHmac("sha256", source.signingSecret).update(`${t}.${body}`).digest("hex");
      const ingest = await app.inject({
        method: "POST",
        url: source.ingestPath,
        payload: body,
        headers: { "content-type": "application/json", "x-webhook-signature-256": `t=${t},v1=${v1}` },
      });
      assert.equal(ingest.statusCode, 202);
    });

    it("requires the provider's secret for Stripe/GitHub/Shopify and rejects duplicate slugs", async () => {
      const { apiKey } = await createWorkspace(pool, { name: "Stripe" });
      const missing = await call("POST", "/v1/ingest-sources", apiKey, { slug: "stripe-prod", provider: "stripe" });
      assert.equal(missing.statusCode, 400);
      assert.equal(missing.json().error, "SIGNING_SECRET_REQUIRED");

      const ok = await call("POST", "/v1/ingest-sources", apiKey, {
        slug: "stripe-prod",
        provider: "stripe",
        signingSecret: "whsec_from_stripe_dashboard",
      });
      assert.equal(ok.statusCode, 201);
      assert.equal(ok.json().signingSecret, "whsec_from_stripe_dashboard");

      const dup = await call("POST", "/v1/ingest-sources", apiKey, {
        slug: "stripe-prod",
        provider: "custom",
      });
      assert.equal(dup.statusCode, 409);
      assert.equal(dup.json().error, "SLUG_TAKEN");

      const badSlug = await call("POST", "/v1/ingest-sources", apiKey, { slug: "Has Spaces", provider: "custom" });
      assert.equal(badSlug.statusCode, 400);

      const notCustom = await call("POST", "/v1/ingest-sources", apiKey, {
        slug: "gh",
        provider: "github",
        signingSecret: "github_secret_value_123",
        allowUntimestampedSignatures: true,
      });
      assert.equal(notCustom.json().error, "NOT_SUPPORTED_FOR_PROVIDER");
    });

    it("rotates a source's secret and pauses it", async () => {
      const { apiKey } = await createWorkspace(pool, { name: "Rotate" });
      const source = (await call("POST", "/v1/ingest-sources", apiKey, { slug: "rot", provider: "custom" })).json();

      const patched = await call("PATCH", `/v1/ingest-sources/${source.id}`, apiKey, {
        signingSecret: "brand_new_secret_value_123",
        active: false,
      });
      assert.equal(patched.statusCode, 200);
      assert.equal(patched.json().active, false);
      assert.equal("signingSecret" in patched.json(), false);

      const stored = await pool.query(`SELECT signing_secret FROM ingest_sources WHERE id = $1`, [source.id]);
      assert.equal(box.open(stored.rows[0].signing_secret, "ingest_sources.signing_secret"), "brand_new_secret_value_123");

      const other = await createWorkspace(pool, { name: "Other" });
      assert.equal((await call("PATCH", `/v1/ingest-sources/${source.id}`, other.apiKey, { active: true })).statusCode, 404);
    });
  });

  describe("Slack spike alerts with several worker instances", () => {
    let slack: MockWebhookReceiver;
    let slackUrl: string;
    before(async () => {
      slack = new MockWebhookReceiver();
      slackUrl = await slack.start();
    });
    beforeEach(() => slack.reset());
    after(() => slack.stop());

    async function seedSpike() {
      const fx = await seedWorkspaceFixture(pool, { targetUrl: "https://example.com/hook" });
      for (let i = 0; i < 3; i++) {
        await insertQueuedEvent(pool, {
          ...fx,
          providerEventId: `evt_spike_${i}`,
          eventType: "order.created",
          payload: { i },
          state: "DEAD_LETTERED",
          lastHttpStatus: 500,
          lastError: "HTTP 500",
        });
      }
    }
    const job = () => new MaintenanceJob(pool, slackUrl, { dlqSpikeThreshold: 3, alertCooldownMinutes: 30 });

    it("sends one alert even when several instances check at the same moment", async () => {
      await seedSpike();
      // Before the fix each instance kept its own cooldown, so three instances sent three alerts.
      const results = await Promise.all([job().runTick(), job().runTick(), job().runTick()]);
      assert.equal(results.reduce((n, r) => n + r.alertsSent, 0), 1);
      assert.equal(slack.requests.length, 1);
    });

    it("respects the cooldown across restarts", async () => {
      await seedSpike();
      await job().runTick();
      await job().runTick(); // a freshly started instance
      assert.equal(slack.requests.length, 1);
    });

    it("lets the next tick retry when Slack fails", async () => {
      await seedSpike();
      slack.enqueueResponses({ status: 500, body: "slack down" });
      await assert.rejects(job().runTick(), /Slack webhook failed/);
      assert.equal((await job().runTick()).alertsSent, 1);
      assert.equal(slack.requests.length, 2);
    });
  });

  describe("batch replay modal", () => {
    it("treats a batch that matched nothing as finished instead of polling forever", () => {
      assert.equal(batchPhase({ requestedCount: 0, completedCount: 0 }), "empty");
      assert.equal(batchPhase({ requestedCount: 3, completedCount: 1 }), "running");
      assert.equal(batchPhase({ requestedCount: 3, completedCount: 3 }), "done");
    });
  });
});
