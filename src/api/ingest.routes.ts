import { FastifyInstance, FastifyPluginAsync } from "fastify";
import { IngestService } from "./ingest.service";

interface IngestParams {
  sourceSlug: string;
}

const MAX_WEBHOOK_BYTES = 1024 * 1024;

export const ingestRoutes: FastifyPluginAsync<{ ingestService: IngestService }> = async (
  fastify: FastifyInstance,
  opts
) => {
  const { ingestService } = opts;

  fastify.removeAllContentTypeParsers();
  fastify.addContentTypeParser(
    "*",
    { parseAs: "buffer", bodyLimit: MAX_WEBHOOK_BYTES },
    (_req, body, done) => {
      done(null, body);
    }
  );

  fastify.post<{ Params: IngestParams; Body: Buffer }>(
    "/v1/ingest/:sourceSlug",
    {
      schema: {
        params: {
          type: "object",
          required: ["sourceSlug"],
          properties: {
            sourceSlug: {
              type: "string",
              minLength: 4,
              maxLength: 100,
              pattern: "^[a-zA-Z0-9_-]+$",
            },
          },
        },
      },
    },
    async (request, reply) => {
      const rawBody = Buffer.isBuffer(request.body)
        ? request.body
        : Buffer.from(request.body ?? "");

      const outcome = await ingestService.handleIngest(
        request.params.sourceSlug,
        rawBody,
        request.headers
      );

      switch (outcome.status) {
        case "not_found":
          return reply.code(404).send({ error: "SOURCE_NOT_FOUND" });

        case "invalid_signature":
          return reply.code(401).send({ error: "INVALID_SIGNATURE" });

        case "duplicate":
          return reply.code(200).send({
            received: true,
            duplicate: true,
            eventId: outcome.eventId,
          });

        case "accepted":
          return reply.code(202).send({
            received: true,
            eventId: outcome.eventId,
            queued: outcome.queuedCount ?? 0,
            held: outcome.heldCount ?? 0,
            deadLettered: 0, // kept for API compatibility; ingest no longer dead-letters

          });
      }
    }
  );
};
