-- R-007 / R-008: automatic ID document checks, "contact the admin" for a failed check, the admin WhatsApp number,
-- and web push subscriptions (admin notifications on devices even when the panel is closed).

-- One row per uploaded ID document: what was read from its machine-readable zone and the decision.
--   VERIFIED  read, valid and matching what the patient gave
--   FAILED    could not be accepted (reasons); the patient can retake the photo or contact the admin
--   UNCHECKED the reading service was unavailable; accepted so ordering never stops, the admin can look at it
--   APPROVED  a failed check accepted by an admin
-- Owner: patient_id (registered patient; the newest row is the current one) or upload_id (guest upload).
CREATE TABLE IF NOT EXISTS id_checks (
  id                   UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  status               VARCHAR(20) NOT NULL CHECK (status IN ('VERIFIED', 'FAILED', 'UNCHECKED', 'APPROVED')),
  reasons              JSONB NOT NULL DEFAULT '[]'::jsonb,
  patient_id           UUID REFERENCES patients(id) ON DELETE CASCADE,
  upload_id            UUID REFERENCES id_document_uploads(id) ON DELETE CASCADE,
  document_type        VARCHAR(20),
  document_number      VARCHAR(20),
  national_number      VARCHAR(20),
  surname              VARCHAR(80),
  given_names          VARCHAR(120),
  nationality          VARCHAR(3),
  issuing_state        VARCHAR(3),
  birth_date           DATE,
  expiry_date          DATE,
  sex                  VARCHAR(10),
  contact_requested_at TIMESTAMPTZ,
  reviewed_by          UUID REFERENCES admins(id) ON DELETE SET NULL,
  reviewed_at          TIMESTAMPTZ,
  created_at           TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CHECK (patient_id IS NOT NULL OR upload_id IS NOT NULL)
);
CREATE INDEX IF NOT EXISTS idx_id_checks_patient ON id_checks (patient_id, created_at DESC) WHERE patient_id IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS idx_id_checks_upload ON id_checks (upload_id) WHERE upload_id IS NOT NULL;

-- The check of the ID a guest sent with an order (copied when the order claims the upload).
ALTER TABLE cases ADD COLUMN IF NOT EXISTS guest_id_check_id UUID REFERENCES id_checks(id) ON DELETE SET NULL;

-- Contact messages can now also come from the "contact the admin" button of a failed ID check (no email there).
ALTER TABLE contact_messages ALTER COLUMN email DROP NOT NULL;
ALTER TABLE contact_messages ADD COLUMN IF NOT EXISTS source VARCHAR(20) NOT NULL DEFAULT 'FORM';
ALTER TABLE contact_messages ADD COLUMN IF NOT EXISTS id_check_id UUID REFERENCES id_checks(id) ON DELETE SET NULL;
ALTER TABLE contact_messages DROP CONSTRAINT IF EXISTS contact_messages_source_check;
ALTER TABLE contact_messages ADD CONSTRAINT contact_messages_source_check CHECK (source IN ('FORM', 'ID_CHECK'));

-- A WhatsApp alert to the admin's own number.
ALTER TABLE outbound_messages DROP CONSTRAINT IF EXISTS outbound_messages_kind_check;
ALTER TABLE outbound_messages ADD CONSTRAINT outbound_messages_kind_check
  CHECK (kind IN ('PHONE_CODE', 'ORDER_TRACKING', 'ADMIN_ALERT'));

-- Devices that turned notifications on (one row per browser / installed app).
CREATE TABLE IF NOT EXISTS push_subscriptions (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id         UUID NOT NULL,
  user_role       VARCHAR(20) NOT NULL,
  endpoint        TEXT NOT NULL UNIQUE,
  p256dh          VARCHAR(200) NOT NULL,
  auth            VARCHAR(100) NOT NULL,
  user_agent      VARCHAR(200),
  created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  last_success_at TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS idx_push_subscriptions_user ON push_subscriptions (user_id);

-- The admin's WhatsApp number for alerts (empty = no WhatsApp alert, the admin notification still happens).
INSERT INTO app_settings (key, value) VALUES ('admin.alerts', '{"whatsapp_phone": ""}'::jsonb)
ON CONFLICT (key) DO NOTHING;
