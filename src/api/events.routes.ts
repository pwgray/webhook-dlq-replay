import { FastifyInstance, FastifyPluginAsync } from "fastify";
import { EventsService } from "./events.service";

interface ListEventsQuerystring {
  state?: string;
  destination_id?: string;
  event_type?: string;
  last_http_status?: number;
  dead_lettered_after?: string;
  dead_lettered_before?: string;
  limit?: number;
}

interface EventDetailParams {
  id: string;
}

interface EventDetailQuerystring {
  delivery_id?: string;
}

export const eventsRoutes: FastifyPluginAsync<{ eventsService: EventsService }> = async (
  fastify: FastifyInstance,
  opts
) => {
  const { eventsService } = opts;

  fastify.get<{ Querystring: ListEventsQuerystring }>(
    "/v1/events",
    {
      schema: {
        querystring: {
          type: "object",
          additionalProperties: false,
          properties: {
            state: {
              type: "string",
              enum: [
                "QUEUED",
                "DELIVERING",
                "DELIVERED",
                "RETRY_SCHEDULED",
                "DEAD_LETTERED",
                "REPLAY_QUEUED",
                "DISCARDED",
              ],
            },
            destination_id: { type: "string", pattern: "^[0-9]+$" },
            event_type: { type: "string", minLength: 1, maxLength: 200 },
            last_http_status: { type: "integer", minimum: 100, maximum: 599 },
            dead_lettered_after: { type: "string", format: "date-time" },
            dead_lettered_before: { type: "string", format: "date-time" },
            limit: { type: "integer", minimum: 1, maximum: 200 },
          },
        },
      },
    },
    async (request, reply) => {
      const result = await eventsService.listEvents({
        workspaceId: request.workspaceId,
        state: request.query.state,
        destinationId: request.query.destination_id,
        eventType: request.query.event_type,
        lastHttpStatus: request.query.last_http_status,
        deadLetteredAfter: request.query.dead_lettered_after,
        deadLetteredBefore: request.query.dead_lettered_before,
        limit: request.query.limit,
      });

      return reply.code(200).send(result);
    }
  );

  fastify.get<{ Params: EventDetailParams; Querystring: EventDetailQuerystring }>(
    "/v1/events/:id",
    {
      schema: {
        params: {
          type: "object",
          required: ["id"],
          properties: {
            id: { type: "string", pattern: "^[0-9]+$" },
          },
        },
        querystring: {
          type: "object",
          additionalProperties: false,
          properties: {
            delivery_id: { type: "string", pattern: "^[0-9]+$" },
          },
        },
      },
    },
    async (request, reply) => {
      const detail = await eventsService.getEventDetail(
        request.workspaceId,
        request.params.id,
        request.query.delivery_id
      );

      if (!detail) {
        return reply.code(404).send({
          error: "EVENT_NOT_FOUND",
          message: "Webhook event not found in this workspace.",
        });
      }

      return reply.code(200).send(detail);
    }
  );
};
