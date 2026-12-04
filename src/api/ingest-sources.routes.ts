import { FastifyInstance, FastifyPluginAsync } from "fastify";
import {
  INGEST_PROVIDERS,
  IngestProvider,
  IngestSourceError,
  IngestSourcesService,
  SLUG_PATTERN,
} from "./ingest-sources.service";

const ID_PARAMS = {
  type: "object",
  required: ["id"],
  properties: { id: { type: "string", pattern: "^[0-9]+$" } },
} as const;

export const ingestSourcesRoutes: FastifyPluginAsync<{ ingestSourcesService: IngestSourcesService }> = async (
  fastify: FastifyInstance,
  opts
) => {
  const { ingestSourcesService } = opts;

  const sendError = (reply: import("fastify").FastifyReply, err: IngestSourceError) =>
    reply.code(err.code === "SLUG_TAKEN" ? 409 : 400).send({ error: err.code, message: err.message });

  fastify.get("/v1/ingest-sources", async (request) => ({
    items: await ingestSourcesService.list(request.workspaceId),
  }));

  fastify.post<{
    Body: { slug: string; provider: IngestProvider; signingSecret?: string; allowUntimestampedSignatures?: boolean };
  }>(
    "/v1/ingest-sources",
    {
      schema: {
        body: {
          type: "object",
          required: ["slug", "provider"],
          additionalProperties: false,
          properties: {
            slug: { type: "string", pattern: SLUG_PATTERN },
            provider: { type: "string", enum: [...INGEST_PROVIDERS] },
            signingSecret: { type: "string", minLength: 16, maxLength: 512 },
            allowUntimestampedSignatures: { type: "boolean" },
          },
        },
      },
    },
    async (request, reply) => {
      try {
        const created = await ingestSourcesService.create({ workspaceId: request.workspaceId, ...request.body });
        return reply.code(201).send(created);
      } catch (err) {
        if (err instanceof IngestSourceError) return sendError(reply, err);
        throw err;
      }
    }
  );

  fastify.patch<{
    Params: { id: string };
    Body: { signingSecret?: string; active?: boolean; allowUntimestampedSignatures?: boolean };
  }>(
    "/v1/ingest-sources/:id",
    {
      schema: {
        params: ID_PARAMS,
        body: {
          type: "object",
          additionalProperties: false,
          minProperties: 1,
          properties: {
            signingSecret: { type: "string", minLength: 16, maxLength: 512 },
            active: { type: "boolean" },
            allowUntimestampedSignatures: { type: "boolean" },
          },
        },
      },
    },
    async (request, reply) => {
      const updated = await ingestSourcesService.update({
        workspaceId: request.workspaceId,
        id: request.params.id,
        ...request.body,
      });
      if (!updated) {
        return reply.code(404).send({ error: "SOURCE_NOT_FOUND", message: "Ingest source not found in this workspace." });
      }
      return reply.send(updated);
    }
  );
};
