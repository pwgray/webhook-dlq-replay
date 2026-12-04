import { FastifyInstance, FastifyPluginAsync } from "fastify";
import { ApiKeyService } from "../security/api-keys.service";

export const apiKeysRoutes: FastifyPluginAsync<{ apiKeyService: ApiKeyService }> = async (
  fastify: FastifyInstance,
  opts
) => {
  const { apiKeyService } = opts;

  fastify.get("/v1/api-keys", async (request) => ({
    items: await apiKeyService.listKeys(request.workspaceId),
  }));

  // The full key is in this response only; afterwards only its prefix is visible.
  fastify.post<{ Body: { name: string } }>(
    "/v1/api-keys",
    {
      schema: {
        body: {
          type: "object",
          required: ["name"],
          additionalProperties: false,
          properties: { name: { type: "string", minLength: 1, maxLength: 100 } },
        },
      },
    },
    async (request, reply) => {
      const created = await apiKeyService.createKey(request.workspaceId, request.body.name);
      return reply.code(201).send(created);
    }
  );

  fastify.delete<{ Params: { id: string } }>(
    "/v1/api-keys/:id",
    {
      schema: {
        params: {
          type: "object",
          required: ["id"],
          properties: { id: { type: "string", pattern: "^[0-9]+$" } },
        },
      },
    },
    async (request, reply) => {
      const outcome = await apiKeyService.revokeKey(request.workspaceId, request.params.id);
      switch (outcome) {
        case "REVOKED":
          return reply.code(204).send();
        case "NOT_FOUND":
          return reply.code(404).send({ error: "API_KEY_NOT_FOUND", message: "API key not found." });
        case "ALREADY_REVOKED":
          return reply.code(409).send({ error: "ALREADY_REVOKED", message: "API key is already revoked." });
        case "LAST_ACTIVE_KEY":
          return reply.code(409).send({
            error: "LAST_ACTIVE_KEY",
            message: "Create another API key before revoking this workspace's last active one.",
          });
      }
    }
  );
};
