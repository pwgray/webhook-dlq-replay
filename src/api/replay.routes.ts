import { FastifyInstance, FastifyPluginAsync } from "fastify";
import { ReplayService } from "./replay.service";

interface SingleReplayParams {
  id: string;
}

interface BatchReplayBody {
  destinationId?: string;
  deliveryIds?: string[];
  eventType?: string;
  lastHttpStatus?: number;
  deadLetteredAfter?: string;
  deadLetteredBefore?: string;
  limit?: number;
  paceDelayMs?: number;
}

interface BatchStatusParams {
  batchId: string;
}

declare module "fastify" {
  interface FastifyRequest {
    workspaceId: string;
  }
}

export const replayRoutes: FastifyPluginAsync<{ replayService: ReplayService }> = async (
  fastify: FastifyInstance,
  opts
) => {
  const { replayService } = opts;

  fastify.post<{ Params: SingleReplayParams }>(
    "/v1/deliveries/:id/replay",
    {
      schema: {
        params: {
          type: "object",
          required: ["id"],
          properties: {
            id: { type: "string", pattern: "^[0-9]+$" },
          },
        },
      },
    },
    async (request, reply) => {
      const result = await replayService.replaySingle(
        request.workspaceId,
        request.params.id
      );

      if (!result) {
        return reply.code(404).send({
          error: "NOT_ELIGIBLE",
          message: "Delivery not found or not in DEAD_LETTERED / DISCARDED state.",
        });
      }

      return reply.code(202).send(result);
    }
  );

  fastify.post<{ Body: BatchReplayBody }>(
    "/v1/replays/batch",
    {
      schema: {
        body: {
          type: "object",
          additionalProperties: false,
          properties: {
            destinationId: { type: "string", pattern: "^[0-9]+$" },
            deliveryIds: {
              type: "array",
              maxItems: 5000,
              items: { type: "string", pattern: "^[0-9]+$" },
            },
            eventType: { type: "string", minLength: 1, maxLength: 200 },
            lastHttpStatus: { type: "integer", minimum: 100, maximum: 599 },
            deadLetteredAfter: { type: "string", format: "date-time" },
            deadLetteredBefore: { type: "string", format: "date-time" },
            limit: { type: "integer", minimum: 1, maximum: 5000 },
            paceDelayMs: { type: "integer", minimum: 0, maximum: 5000 },
          },
        },
      },
    },
    async (request, reply) => {
      const result = await replayService.replayBatch({
        workspaceId: request.workspaceId,
        ...request.body,
      });

      return reply.code(202).send(result);
    }
  );

  fastify.get<{ Params: BatchStatusParams }>(
    "/v1/replays/:batchId",
    {
      schema: {
        params: {
          type: "object",
          required: ["batchId"],
          properties: {
            batchId: { type: "string", pattern: "^[0-9]+$" },
          },
        },
      },
    },
    async (request, reply) => {
      const status = await replayService.getBatchStatus(
        request.workspaceId,
        request.params.batchId
      );

      if (!status) {
        return reply.code(404).send({
          error: "BATCH_NOT_FOUND",
          message: "Replay batch not found in this workspace.",
        });
      }

      return reply.code(200).send(status);
    }
  );
};
