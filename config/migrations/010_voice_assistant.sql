-- Voice assistant (R-013 phase 1b): provider keys entered by the admin, visitor sessions and their costs.
-- The non-secret settings (providers, models, voice, persona, limits, on/off) live in app_settings under
-- 'assistant.config' and are written only by the assistant routes.

-- One key per provider, sealed with AES-256-GCM (utils/sealed-secret.js). The key itself never leaves the
-- server: the admin sees only whether it is set, its last 4 characters and the last test result.
CREATE TABLE IF NOT EXISTS assistant_provider_keys (
  provider VARCHAR(20) PRIMARY KEY
    CHECK (provider IN ('SONIOX', 'ELEVENLABS', 'ANTHROPIC', 'OPENAI', 'GOOGLE', 'LIVEKIT')),
  sealed_secret TEXT NOT NULL,
  hint VARCHAR(8),
  -- Not secret: LIVEKIT keeps its server URL and API key id here.
  extra JSONB NOT NULL DEFAULT '{}'::jsonb,
  status VARCHAR(10) NOT NULL DEFAULT 'UNTESTED' CHECK (status IN ('UNTESTED', 'OK', 'FAILED')),
  -- Which of our allow-listed models the key could reach at the last test: { "<model id>": true | false }.
  models JSONB NOT NULL DEFAULT '{}'::jsonb,
  last_tested_at TIMESTAMPTZ,
  last_error VARCHAR(200),
  updated_by UUID REFERENCES admins(id) ON DELETE SET NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- One row per voice conversation. Written by the voice engine (phase 1c); the admin page reads it.
CREATE TABLE IF NOT EXISTS assistant_sessions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  patient_id UUID REFERENCES patients(id) ON DELETE SET NULL,
  page VARCHAR(200),
  status VARCHAR(20) NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE', 'ENDED', 'FAILED')),
  end_reason VARCHAR(40),
  -- The providers and models stamped when the session started: a running call keeps them.
  providers JSONB NOT NULL DEFAULT '{}'::jsonb,
  -- The case created by voice, if the visitor ordered.
  case_id UUID REFERENCES cases(id) ON DELETE SET NULL,
  ip_hash VARCHAR(64),
  started_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  ended_at TIMESTAMPTZ,
  duration_seconds INTEGER,
  cost_usd NUMERIC(12, 6) NOT NULL DEFAULT 0
);

CREATE INDEX IF NOT EXISTS idx_assistant_sessions_started ON assistant_sessions(started_at DESC);
CREATE INDEX IF NOT EXISTS idx_assistant_sessions_active ON assistant_sessions(status) WHERE status = 'ACTIVE';

-- Metered usage, priced in US dollars when recorded. The daily and monthly caps add these up.
CREATE TABLE IF NOT EXISTS assistant_usage (
  id BIGSERIAL PRIMARY KEY,
  session_id UUID REFERENCES assistant_sessions(id) ON DELETE CASCADE,
  provider VARCHAR(20) NOT NULL,
  kind VARCHAR(10) NOT NULL CHECK (kind IN ('STT', 'LLM', 'TTS', 'ROOM')),
  model VARCHAR(80),
  quantity NUMERIC(16, 3) NOT NULL CHECK (quantity >= 0),
  unit VARCHAR(20) NOT NULL
    CHECK (unit IN ('SECONDS', 'INPUT_TOKENS', 'OUTPUT_TOKENS', 'CACHED_TOKENS', 'CHARACTERS', 'MINUTES')),
  cost_usd NUMERIC(12, 6) NOT NULL CHECK (cost_usd >= 0),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_assistant_usage_created ON assistant_usage(created_at);
CREATE INDEX IF NOT EXISTS idx_assistant_usage_session ON assistant_usage(session_id);
