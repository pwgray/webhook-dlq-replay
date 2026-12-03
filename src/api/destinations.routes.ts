import { FastifyInstance, FastifyPluginAsync } from "fastify";
import { DestinationsService, DestinationUrlError } from "./destinations.service";

interface CreateDestinationBody {
  ingestSourceId: string;
  targetUrl: string;
  hmacSecret?: string;
  timeoutMs?: number;
  maxRetries?: number;
  backoffBaseSec?: number;
}

interface DestinationParams {
  id: string;
}

interface UpdateDestinationBody {
  targetUrl?: string;
  hmacSecret?: string;
  timeoutMs?: number;
  maxRetries?: number;
  backoffBaseSec?: number;
  status?: "ACTIVE" | "PAUSED";
  requeueOpenCircuitDeadLetters?: boolean;
}

export const destinationsRoutes: FastifyPluginAsync<{
  destinationsService: DestinationsService;
}> = async (fastify: FastifyInstance, opts) => {
  const { destinationsService } = opts;

  fastify.post<{ Body: CreateDestinationBody }>(
    "/v1/destinations",
    {
      schema: {
        body: {
          type: "object",
          required: ["ingestSourceId", "targetUrl"],
          additionalProperties: false,
          properties: {
            ingestSourceId: { type: "string", pattern: "^[0-9]+$" },
            targetUrl: { type: "string", minLength: 8, maxLength: 2048 },
            hmacSecret: { type: "string", minLength: 16, maxLength: 256 },
            timeoutMs: { type: "integer", minimum: 500, maximum: 30000 },
            maxRetries: { type: "integer", minimum: 0, maximum: 20 },
            backoffBaseSec: { type: "integer", minimum: 1, maximum: 3600 },
          },
        },
      },
    },
    async (request, reply) => {
      try {
        const created = await destinationsService.createDestination({
          workspaceId: request.workspaceId,
          ...request.body,
        });

        if (created === "SOURCE_NOT_FOUND") {
          return reply.code(404).send({
            error: "SOURCE_NOT_FOUND",
            message: "Ingest source not found in this workspace.",
          });
        }

        return reply.code(201).send(created);
      } catch (err) {
        if (err instanceof DestinationUrlError) {
          return reply.code(400).send({
            error: err.code,
            message: err.message,
          });
        }
        throw err;
      }
    }
  );

  fastify.patch<{ Params: DestinationParams; Body: UpdateDestinationBody }>(
    "/v1/destinations/:id",
    {
      schema: {
        params: {
          type: "object",
          required: ["id"],
          properties: {
            id: { type: "string", pattern: "^[0-9]+$" },
          },
        },
        body: {
          type: "object",
          additionalProperties: false,
          properties: {
            targetUrl: { type: "string", minLength: 8, maxLength: 2048 },
            hmacSecret: { type: "string", minLength: 16, maxLength: 256 },
            timeoutMs: { type: "integer", minimum: 500, maximum: 30000 },
            maxRetries: { type: "integer", minimum: 0, maximum: 20 },
            backoffBaseSec: { type: "integer", minimum: 1, maximum: 3600 },
            status: { type: "string", enum: ["ACTIVE", "PAUSED"] },
            requeueOpenCircuitDeadLetters: { type: "boolean" },
          },
        },
      },
    },
    async (request, reply) => {
      try {
        const updated = await destinationsService.updateDestination({
          workspaceId: request.workspaceId,
          destinationId: request.params.id,
          ...request.body,
        });

        if (!updated) {
          return reply.code(404).send({
            error: "DESTINATION_NOT_FOUND",
            message: "Destination not found in this workspace.",
          });
        }

        return reply.code(200).send(updated);
      } catch (err) {
        if (err instanceof DestinationUrlError) {
          return reply.code(400).send({
            error: err.code,
            message: err.message,
          });
        }
        throw err;
      }
    }
  );
};
