-- Relay migration 030: projects.onboarding_mode (ticket 20559c3f).
-- One-agent mode (split chatrooms) is a per-project setting: the
-- onboarding document for a project in 'one-agent' mode carries the
-- chatroom-handoff section and the key-source narrative, while a
-- project in 'platform' mode keeps the original shown-once key flow
-- byte-identical. The mode lives on the project row so the document
-- builders (server/onboarding.js buildOnboardingDocument and
-- buildProjectPromptBundle) can read it from the same live project
-- row they already load — no new table, no mode parameter on the
-- endpoints. Default 'platform': existing projects behave exactly as
-- before, and a project created before this migration (or a row
-- written without the column) reads as 'platform' in the service
-- too, so the default is enforced in both places.
-- Idempotent: ADD COLUMN IF NOT EXISTS plus a DO block that adds the
-- CHECK only when it is missing, safe to run on every server
-- startup. The CHECK cannot fail on existing rows: the column is new,
-- so every stored value is the 'platform' default.

ALTER TABLE projects ADD COLUMN IF NOT EXISTS onboarding_mode TEXT NOT NULL DEFAULT 'platform';

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'projects_onboarding_mode_check') THEN
    ALTER TABLE projects ADD CONSTRAINT projects_onboarding_mode_check
      CHECK (onboarding_mode IN ('platform', 'one-agent'));
  END IF;
END $$;
