-- Additive identity schema. Do not execute against production without approval.
BEGIN;
CREATE TABLE IF NOT EXISTS public.clearflow_schema_migrations (
  version TEXT PRIMARY KEY, applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE TABLE IF NOT EXISTS public.clearflow_identity (
  id UUID PRIMARY KEY, email TEXT UNIQUE NOT NULL,
  role TEXT NOT NULL DEFAULT 'customer', disabled BOOLEAN NOT NULL DEFAULT FALSE
);
CREATE TABLE IF NOT EXISTS public.clearflow_login_challenges (
  email TEXT PRIMARY KEY, digest TEXT NOT NULL, expires TIMESTAMPTZ NOT NULL,
  attempts INT NOT NULL DEFAULT 0, created TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE TABLE IF NOT EXISTS public.clearflow_login_sessions (
  digest TEXT PRIMARY KEY, user_id UUID REFERENCES public.clearflow_identity(id),
  expires TIMESTAMPTZ NOT NULL, revoked BOOLEAN NOT NULL DEFAULT FALSE
);
INSERT INTO public.clearflow_schema_migrations(version)
VALUES ('004_auth_identity_and_sessions') ON CONFLICT(version) DO NOTHING;
COMMIT;
