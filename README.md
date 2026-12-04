# webhook-dlq-replay

Receives webhooks from providers (Stripe, GitHub, Shopify, or your own signed senders),
delivers them to your services with retries and backoff, and keeps failures in a
dead-letter queue (DLQ) that you can inspect and replay from a web console.

- **API** (`src/`): Fastify + PostgreSQL. Ingest, delivery workers, circuit breaker, SSRF
  protection, replay (single, selected or by filter, with pacing), Slack alerts on DLQ spikes.
- **Web console** (`web/`): React + Vite. Browse dead letters, inspect payloads, headers
  and attempts, and replay them. The API serves it at `/` in production.

## Quick start (Docker)

```sh
cp .env.example .env
# Set POSTGRES_PASSWORD and SECRETS_ENCRYPTION_KEY (openssl rand -base64 32) in .env
docker compose up -d --build
docker compose exec api node dist/scripts/create-workspace.js --name "Acme"
```

Open http://localhost:3000 and sign in with the API key it printed.
Then follow [docs/getting-started.md](docs/getting-started.md) to add an ingest source and
destinations.

## Local development

```sh
npm install && (cd web && npm install)
docker compose up -d postgres          # or point DATABASE_URL at your own Postgres

# API on :3000
DATABASE_URL=postgres://webhook_app:<password>@localhost:5432/webhook_replay \
  ALLOW_HTTP_DESTINATIONS=true npm run build && npm start

# Console on :5173, proxying /v1 to the API
cd web && npm run dev
```

## Tests

```sh
npm test                 # API: unit + integration (needs Postgres; see TEST_DATABASE_URL)
npm run typecheck
cd web && npm test       # console: component tests (Vitest + Testing Library)
```

The integration tests **empty every table** in the database they use. Never point
`TEST_DATABASE_URL` at a database whose data you need.

CI runs the API tests against Postgres 16, the console's tests and build, and builds the
Docker image.

## Docs

- [Getting started](docs/getting-started.md): workspaces, API keys, ingest sources, destinations
- [Rotating the secrets encryption key](docs/secret-key-rotation.md)
