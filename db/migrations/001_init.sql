-- Schema for the sample-collection app (PostgreSQL / Neon).
-- Run once: psql "$DATABASE_URL" -f db/migrations/001_init.sql

CREATE TABLE IF NOT EXISTS users (
  id              text PRIMARY KEY,                    -- unique key of the writer, e.g. "k7f3q2x9mb"
  provider        text NOT NULL,                       -- 'hf' (Hugging Face) or 'code' (invitation link)
  subject         text NOT NULL,                       -- stable id at the provider
  username        text,                                -- Hugging Face user name
  first_name      text,
  writer_id       text UNIQUE,                         -- "<first name>-<key>", the folder in the dataset
  consent_version text,
  consent_at      timestamptz,
  recovery_hash   text UNIQUE,                         -- SHA-256 of the personal code (code sign-in)
  hf_token_enc    text,                                -- encrypted access token for the writer's own dataset
  hf_token_exp    timestamptz,
  hf_dataset      text,                                -- "<user>/<name>" once it exists
  card_synced_at  timestamptz,                         -- writers/<writer_id>.json is in the dataset
  sync_error      text,
  is_admin        boolean NOT NULL DEFAULT false,
  created_at      timestamptz NOT NULL DEFAULT now(),
  deleted_at      timestamptz,
  UNIQUE (provider, subject)
);

CREATE TABLE IF NOT EXISTS sessions (
  token_hash  text PRIMARY KEY,                        -- SHA-256 of the cookie value
  user_id     text NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  created_at  timestamptz NOT NULL DEFAULT now(),
  expires_at  timestamptz NOT NULL
);
CREATE INDEX IF NOT EXISTS sessions_user ON sessions (user_id);

-- One written line. `record` is the hwline/v1 JSON exactly as it goes into the dataset.
-- A line counts as received once its row exists; the dataset copies follow.
CREATE TABLE IF NOT EXISTS lines (
  id               uuid PRIMARY KEY,
  user_id          text NOT NULL REFERENCES users (id),
  path             text NOT NULL,                      -- raw/v1/<writer_id>/<session>/<prompt>__<id>.json
  prompt_id        text NOT NULL,
  text             text NOT NULL,
  status           text NOT NULL,
  n_strokes        integer NOT NULL,
  n_points         integer NOT NULL,
  record           text,                               -- NULL once a deleted line is gone everywhere
  written_at       timestamptz NOT NULL,
  received_at      timestamptz NOT NULL DEFAULT now(),
  deleted_at       timestamptz,
  owner_claim      timestamptz,                        -- a sync run is working on it
  owner_synced_at  timestamptz,                        -- in the collection dataset
  owner_removed_at timestamptz,                        -- removed from it again (after a delete)
  user_claim       timestamptz,
  user_synced_at   timestamptz,                        -- in the writer's own dataset
  user_removed_at  timestamptz
);
CREATE INDEX IF NOT EXISTS lines_user ON lines (user_id, received_at);
CREATE INDEX IF NOT EXISTS lines_owner_pending ON lines (received_at) WHERE owner_synced_at IS NULL AND deleted_at IS NULL;

CREATE TABLE IF NOT EXISTS auth_attempts (
  ip_hash text NOT NULL,
  at      timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS auth_attempts_ip ON auth_attempts (ip_hash, at);
