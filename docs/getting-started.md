# Getting started

Everything below works through the CLI and the API, with no hand-written SQL.

## 1. Create a workspace

```sh
DATABASE_URL=... npm run create-workspace -- --name "Acme" --retention-days 30
```

This prints the workspace's first API key **once**. Store it in your secret manager.
Send it on every API call as `Authorization: Bearer <key>`.

## 2. Create an ingest source

An ingest source is the URL a provider sends webhooks to.

```sh
curl -X POST $API/v1/ingest-sources -H "Authorization: Bearer $KEY" \
  -H "Content-Type: application/json" \
  -d '{"slug": "stripe-prod", "provider": "stripe", "signingSecret": "whsec_..."}'
```

- `provider` is one of `stripe`, `github`, `shopify` or `custom`.
- For Stripe, GitHub and Shopify, pass the signing secret from the provider's dashboard.
- For `custom`, leave `signingSecret` out to have one generated. The response returns it
  **once**. Senders sign `t=<unix seconds>,v1=<hex HMAC-SHA256 of "<t>.<body>">` in the
  `X-Webhook-Signature-256` header.
- Point the provider at the `ingestPath` in the response (`/v1/ingest/<slug>`).

`PATCH /v1/ingest-sources/:id` rotates `signingSecret`, pauses the source (`"active": false`),
or toggles `allowUntimestampedSignatures` (custom sources only).

## 3. Add destinations

```sh
curl -X POST $API/v1/destinations -H "Authorization: Bearer $KEY" \
  -H "Content-Type: application/json" \
  -d '{"ingestSourceId": "1", "targetUrl": "https://your-service.example.com/webhooks"}'
```

The response includes `hmacSecret` **once**. Your service uses it to verify the
`X-Webhook-Signature-256` header on every delivery.

## Managing API keys

| Call | What it does |
|------|--------------|
| `GET /v1/api-keys` | Lists keys (prefix, last used, revoked). Never shows the full key. |
| `POST /v1/api-keys` `{"name": "CI"}` | Creates a key and returns it once. |
| `DELETE /v1/api-keys/:id` | Revokes a key immediately. You can't revoke the workspace's last active key. |

To rotate a key: create the new one, switch your clients over, then revoke the old one.
