-- WhatsApp channels: the company number linked by QR code, and the official WhatsApp (Meta) account.
-- The admin picks which one sends first; if it fails, the other one tries.

CREATE TABLE IF NOT EXISTS whatsapp_channels (
  provider VARCHAR(20) PRIMARY KEY CHECK (provider IN ('QR', 'OFFICIAL')),
  status VARCHAR(20) NOT NULL DEFAULT 'DISCONNECTED'
    CHECK (status IN ('DISCONNECTED', 'CONNECTING', 'CONNECTED', 'ERROR')),
  phone_number VARCHAR(30),
  account_name VARCHAR(150),
  -- OFFICIAL: phone_number_id, waba_id, template names, language, and the access token sealed
  -- with AES-256-GCM (utils/whatsapp/secrets.js). QR keeps its session files on disk, not here.
  config JSONB NOT NULL DEFAULT '{}'::jsonb,
  last_error VARCHAR(200),
  last_connected_at TIMESTAMPTZ,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

INSERT INTO whatsapp_channels (provider) VALUES ('QR'), ('OFFICIAL') ON CONFLICT (provider) DO NOTHING;

INSERT INTO app_settings (key, value) VALUES ('whatsapp.primary', '{"provider": "QR"}'::jsonb)
ON CONFLICT (key) DO NOTHING;

-- Message log: which WhatsApp channel sent it, and delivery receipts (delivered / read).
ALTER TABLE outbound_messages ADD COLUMN IF NOT EXISTS provider VARCHAR(20);
ALTER TABLE outbound_messages ADD COLUMN IF NOT EXISTS status_updated_at TIMESTAMPTZ;
ALTER TABLE outbound_messages DROP CONSTRAINT IF EXISTS outbound_messages_status_check;
ALTER TABLE outbound_messages ADD CONSTRAINT outbound_messages_status_check
  CHECK (status IN ('SENT', 'DELIVERED', 'READ', 'FAILED', 'LOGGED'));
CREATE INDEX IF NOT EXISTS idx_outbound_messages_provider_id ON outbound_messages(provider_message_id)
  WHERE provider_message_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_outbound_messages_created ON outbound_messages(created_at DESC);
