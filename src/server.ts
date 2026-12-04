import os from "node:os";
import Fastify, { type FastifyInstance } from "fastify";
import { Pool } from "pg";
import { IngestService } from "./api/ingest.service";
import { ingestRoutes } from "./api/ingest.routes";
import { EventsService } from "./api/events.service";
import { eventsRoutes } from "./api/events.routes";
import { DestinationsService } from "./api/destinations.service";
import { destinationsRoutes } from "./api/destinations.routes";
import { ReplayService } from "./api/replay.service";
import { replayRoutes } from "./api/replay.routes";
import { ApiKeyService, extractBearerOrHeaderKey } from "./security/api-keys.service";
import { WebhookDeliveryWorker } from "./workers/worker";
import { CircuitBreakerRecoveryJob } from "./workers/circuit-recovery.job";
import { MaintenanceJob } from "./workers/maintenance.job";
import fs from "node:fs";
import path from "node:path";
import fastifyStatic from "@fastify/static";
import { SecretBox } from "./security/secret-box";
import { apiKeysRoutes } from "./api/api-keys.routes";
import { ingestSourcesRoutes } from "./api/ingest-sources.routes";
import { IngestSourcesService } from "./api/ingest-sources.service";

export interface AppConfig {
  port: number;
  host: string;
  databaseUrl: string;
  allowHttpDestinations: boolean;
  slackWebhookUrl: string | null;
  workerConcurrency: number;
  secretBox: SecretBox;
  /** Request logging; on by default, off in tests. */
  logger?: boolean;
  /** Built web UI (web/dist) to serve at "/". Null or missing: API only. */
  webDistDir?: string | null;
}

export function loadConfig(): AppConfig {
  const databaseUrl = process.env.DATABASE_URL;
  if (!databaseUrl) {
    throw new Error("MISSING_DATABASE_URL");
  }

  const parsedConcurrency = Number(process.env.WORKER_CONCURRENCY ?? 2);

  const secretBox = SecretBox.fromEnv();
  if (!secretBox.encrypts && process.env.NODE_ENV === "production") {
    throw new Error(
      "MISSING_SECRETS_ENCRYPTION_KEY: set SECRETS_ENCRYPTION_KEY (openssl rand -base64 32) so signing secrets are encrypted at rest."
    );
  }

  return {
    webDistDir: process.env.WEB_DIST_DIR ?? path.resolve(__dirname, "../web/dist"),
    port: Number(process.env.PORT ?? 3000),
    host: process.env.HOST ?? "0.0.0.0",
    databaseUrl,
    allowHttpDestinations: process.env.ALLOW_HTTP_DESTINATIONS === "true",
    slackWebhookUrl: process.env.SLACK_WEBHOOK_URL ?? null,
    workerConcurrency: Number.isFinite(parsedConcurrency) ? Math.max(0, parsedConcurrency) : 2,
    secretBox,
  };
}

export async function buildServer(pool: Pool, config: AppConfig): Promise<FastifyInstance> {
  const fastify = Fastify({
    logger: config.logger ?? true,
  });

  const ingestService = new IngestService(pool, config.secretBox);
  const eventsService = new EventsService(pool);
  const destinationsService = new DestinationsService(
    pool,
    config.allowHttpDestinations,
    config.secretBox
  );
  const replayService = new ReplayService(pool);
  const apiKeyService = new ApiKeyService(pool);
  const ingestSourcesService = new IngestSourcesService(pool, config.secretBox);

  await fastify.register(ingestRoutes, { ingestService });

  await fastify.register(async (authedScope) => {
    authedScope.addHook("preHandler", async (request, reply) => {
      const rawKey = extractBearerOrHeaderKey(
        request.headers.authorization,
        request.headers["x-api-key"]
      );

      const workspaceId = rawKey ? await apiKeyService.authenticateKey(rawKey) : null;

      if (!workspaceId) {
        return reply.code(401).send({
          error: "UNAUTHORIZED",
          message: "Valid workspace API key required.",
        });
      }

      request.workspaceId = workspaceId;
    });

    await authedScope.register(eventsRoutes, { eventsService });
    await authedScope.register(destinationsRoutes, { destinationsService });
    await authedScope.register(replayRoutes, { replayService });
    await authedScope.register(apiKeysRoutes, { apiKeyService });
    await authedScope.register(ingestSourcesRoutes, { ingestSourcesService });
  });

  // Serve the DLQ console from the same origin as the API, so the browser needs no CORS and
  // the UI calls /v1/... directly. Skipped when the UI hasn't been built.
  const webDir = config.webDistDir;
  if (webDir && fs.existsSync(path.join(webDir, "index.html"))) {
    await fastify.register(fastifyStatic, { root: webDir, prefix: "/", index: ["index.html"] });
  }

  fastify.get("/healthz", async (_request, reply) => {
    await pool.query("SELECT 1");
    return reply.code(200).send({ status: "ok" });
  });

  return fastify;
}

export async function main(): Promise<void> {
  const config = loadConfig();
  const pool = new Pool({
    connectionString: config.databaseUrl,
    max: 20,
  });

  const server = await buildServer(pool, config);
  const baseWorkerId = `${os.hostname()}-${process.pid}`;

  const workers = Array.from({ length: config.workerConcurrency }, (_, idx) => {
    return new WebhookDeliveryWorker(
      pool,
      `${baseWorkerId}-w${idx}`,
      1000,
      25,
      15,
      config.allowHttpDestinations,
      config.allowHttpDestinations,
      config.secretBox
    );
  });

  const circuitRecoveryJob = new CircuitBreakerRecoveryJob(pool, {
    pollIntervalMs: 15_000,
    requeueCircuitDeadLetters: true,
    maxRequeuePerRecovery: 250,
  });

  const maintenanceJob = new MaintenanceJob(pool, config.slackWebhookUrl, {
    pollIntervalMs: 60_000,
    retentionBatchSize: 1000,
    alertWindowMinutes: 5,
    dlqSpikeThreshold: 10,
    alertCooldownMinutes: 30,
  });

  let workerRuns: Promise<void>[] = [];
  let shuttingDown = false;
  const shutdown = async (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    server.log.info(`Received ${signal}, shutting down gracefully...`);

    if (config.workerConcurrency > 0) {
      maintenanceJob.stop();
      circuitRecoveryJob.stop();
      for (const worker of workers) {
        worker.stop();
      }
      // Let in-flight deliveries record their outcomes before the pool closes, so they
      // aren't left half-done in DELIVERING.
      await Promise.all(workerRuns);
    }

    await server.close();
    await pool.end();
    process.exit(0);
  };

  process.on("SIGINT", () => void shutdown("SIGINT"));
  process.on("SIGTERM", () => void shutdown("SIGTERM"));

  await server.listen({ port: config.port, host: config.host });

  if (config.workerConcurrency > 0) {
    circuitRecoveryJob.start();
    maintenanceJob.start();
    workerRuns = workers.map((worker) => worker.start());
  }
}

if (require.main === module) {
  void main().catch((err) => {
    console.error("Fatal startup error:", err);
    process.exit(1);
  });
}
