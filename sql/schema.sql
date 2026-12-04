CREATE TABLE IF NOT EXISTS workspaces (
  id             BIGSERIAL PRIMARY KEY,
  name           TEXT NOT NULL,
  retention_days INT NOT NULL DEFAULT 30,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS workspace_api_keys (
  id            BIGSERIAL PRIMARY KEY,
  workspace_id  BIGINT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  name          TEXT NOT NULL,
  key_prefix    TEXT NOT NULL,
  key_hash      TEXT NOT NULL UNIQUE,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_used_at  TIMESTAMPTZ,
  revoked_at    TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS idx_api_keys_active_hash
  ON workspace_api_keys (key_hash)
  WHERE revoked_at IS NULL;

CREATE TABLE IF NOT EXISTS ingest_sources (
  id             BIGSERIAL PRIMARY KEY,
  workspace_id   BIGINT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  slug           TEXT NOT NULL UNIQUE,
  provider       TEXT,
  signing_secret TEXT NOT NULL,
  active         BOOLEAN NOT NULL DEFAULT TRUE,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Custom sources only: accept a bare `sha256=` signature with no timestamp (replayable).
-- Off by default; turn on per source only for senders that can't sign a timestamp.
ALTER TABLE ingest_sources
  ADD COLUMN IF NOT EXISTS allow_untimestamped_signatures BOOLEAN NOT NULL DEFAULT FALSE;

CREATE TABLE IF NOT EXISTS destinations (
  id                 BIGSERIAL PRIMARY KEY,
  workspace_id       BIGINT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  ingest_source_id   BIGINT NOT NULL REFERENCES ingest_sources(id) ON DELETE CASCADE,
  target_url         TEXT NOT NULL,
  hmac_secret        TEXT NOT NULL,
  timeout_ms         INT NOT NULL DEFAULT 5000,
  max_retries        INT NOT NULL DEFAULT 6,
  backoff_base_sec   INT NOT NULL DEFAULT 30,
  status             TEXT NOT NULL DEFAULT 'ACTIVE',
  consecutive_fails  INT NOT NULL DEFAULT 0,
  circuit_open_until TIMESTAMPTZ,
  created_at         TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS webhook_events (
  id                BIGSERIAL PRIMARY KEY,
  workspace_id      BIGINT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  ingest_source_id  BIGINT NOT NULL REFERENCES ingest_sources(id) ON DELETE CASCADE,
  provider_event_id TEXT,
  event_type        TEXT,
  request_headers   JSONB NOT NULL DEFAULT '{}'::jsonb,
  raw_body          TEXT NOT NULL,
  payload_json      JSONB,
  content_sha256    TEXT NOT NULL,
  received_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (ingest_source_id, provider_event_id)
);

CREATE TABLE IF NOT EXISTS replay_batches (
  id              BIGSERIAL PRIMARY KEY,
  workspace_id    BIGINT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  destination_id  BIGINT REFERENCES destinations(id) ON DELETE SET NULL,
  filter_criteria JSONB NOT NULL DEFAULT '{}'::jsonb,
  requested_count INT NOT NULL DEFAULT 0,
  completed_count INT NOT NULL DEFAULT 0,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS event_deliveries (
  id               BIGSERIAL PRIMARY KEY,
  event_id         BIGINT NOT NULL REFERENCES webhook_events(id) ON DELETE CASCADE,
  destination_id   BIGINT NOT NULL REFERENCES destinations(id) ON DELETE CASCADE,
  workspace_id     BIGINT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  state            TEXT NOT NULL DEFAULT 'QUEUED',
  attempt_count    INT NOT NULL DEFAULT 0,
  last_http_status INT,
  last_error       TEXT,
  next_attempt_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  locked_until     TIMESTAMPTZ,
  locked_by        TEXT,
  delivered_at     TIMESTAMPTZ,
  dead_lettered_at TIMESTAMPTZ,
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (event_id, destination_id)
);

-- Which replay batch (if any) queued this delivery. Set by batch replay, cleared by other requeues.
ALTER TABLE event_deliveries
  ADD COLUMN IF NOT EXISTS replay_batch_id BIGINT REFERENCES replay_batches(id) ON DELETE SET NULL;

CREATE INDEX IF NOT EXISTS idx_deliveries_due
  ON event_deliveries (next_attempt_at ASC, id ASC)
  WHERE state IN ('QUEUED', 'RETRY_SCHEDULED', 'REPLAY_QUEUED');

-- Lets the worker find claimed rows whose lock expired (crashed or interrupted worker).
CREATE INDEX IF NOT EXISTS idx_deliveries_stale_claims
  ON event_deliveries (locked_until)
  WHERE state = 'DELIVERING';

CREATE INDEX IF NOT EXISTS idx_deliveries_dlq
  ON event_deliveries (workspace_id, dead_lettered_at DESC NULLS LAST)
  WHERE state = 'DEAD_LETTERED';

CREATE TABLE IF NOT EXISTS delivery_attempts (
  id               BIGSERIAL PRIMARY KEY,
  delivery_id      BIGINT NOT NULL REFERENCES event_deliveries(id) ON DELETE CASCADE,
  replay_batch_id  BIGINT REFERENCES replay_batches(id) ON DELETE SET NULL,
  trigger_type     TEXT NOT NULL,
  attempt_number   INT NOT NULL,
  started_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  finished_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  duration_ms      INT,
  http_status      INT,
  response_snippet TEXT,
  error_message    TEXT,
  succeeded        BOOLEAN NOT NULL DEFAULT FALSE
);

-- When each alert was last sent, shared by all worker instances so an alert goes out once
-- per cooldown no matter how many workers are running (or restart).
CREATE TABLE IF NOT EXISTS alert_cooldowns (
  alert_key    TEXT PRIMARY KEY,
  last_sent_at TIMESTAMPTZ NOT NULL
);
