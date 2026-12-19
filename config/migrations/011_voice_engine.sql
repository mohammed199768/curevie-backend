-- Voice engine (R-013 phase 1c): what a live voice conversation needs on top of the 1b session log.
-- A visitor starts a session from the site (POST /assistant/sessions); the voice worker claims it once,
-- builds the order in `draft` through the backend tools, and reports usage and the transcript when it ends.

ALTER TABLE assistant_sessions ADD COLUMN IF NOT EXISTS room VARCHAR(64);
-- The visitor agreed to the consent text before the microphone opened (study §7.2).
ALTER TABLE assistant_sessions ADD COLUMN IF NOT EXISTS consent_at TIMESTAMPTZ;
ALTER TABLE assistant_sessions ADD COLUMN IF NOT EXISTS language VARCHAR(5);
-- Set once, when a voice worker takes the session: a second worker is refused (one worker per session).
ALTER TABLE assistant_sessions ADD COLUMN IF NOT EXISTS claimed_at TIMESTAMPTZ;
-- The order being built by voice. Proof tokens (phone code, ID photo) stay here and are never sent to the model.
ALTER TABLE assistant_sessions ADD COLUMN IF NOT EXISTS draft JSONB NOT NULL DEFAULT '{}'::jsonb;
-- The last order summary given to the visitor: { hash, at }. Sending needs the same hash (confirm guard).
ALTER TABLE assistant_sessions ADD COLUMN IF NOT EXISTS summary JSONB;
-- What was said, kept 30 days (study §7). Cleared by the session start code after that.
ALTER TABLE assistant_sessions ADD COLUMN IF NOT EXISTS transcript JSONB;
ALTER TABLE assistant_sessions ADD COLUMN IF NOT EXISTS tool_calls INTEGER NOT NULL DEFAULT 0;

CREATE UNIQUE INDEX IF NOT EXISTS idx_assistant_sessions_room ON assistant_sessions(room) WHERE room IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_assistant_sessions_ip ON assistant_sessions(ip_hash, started_at DESC);
