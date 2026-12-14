-- Writing typed text in a trained hand. Safe to run again.
--
-- The page is off for everyone until the person who runs the app turns it on for them.
-- Which models exist is read from the model repository; this database only keeps who may
-- use which one, which one is chosen by default, and what was written.
--
-- users.handle: the user name inside model names.
-- users.default_model: one of the person's models, or NULL when they have none.
-- model_grants.model_id: the model's folder name in the repository.

ALTER TABLE users ADD COLUMN IF NOT EXISTS write_enabled boolean NOT NULL DEFAULT false;
ALTER TABLE users ADD COLUMN IF NOT EXISTS handle text;
ALTER TABLE users ADD COLUMN IF NOT EXISTS default_model text;

CREATE UNIQUE INDEX IF NOT EXISTS users_handle ON users (lower(handle)) WHERE handle IS NOT NULL AND deleted_at IS NULL;

CREATE TABLE IF NOT EXISTS model_grants (
  user_id    text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  model_id   text NOT NULL,
  granted_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, model_id)
);

CREATE TABLE IF NOT EXISTS write_log (
  id         bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  user_id    text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  model_id   text,
  mode       text,
  text       text NOT NULL,
  options    text,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS write_log_user ON write_log (user_id, id DESC);
